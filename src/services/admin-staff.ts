import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, gt, isNull, lt, sql, type SQL } from "drizzle-orm";
import { db, type Conn } from "../db";
import {
  auditLog,
  outbox,
  platformInvites,
  platformStaff,
  shops,
  users,
  type PlatformRole,
} from "../db/schema";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/ids";
import { both } from "../lib/say";
import { staffJoinLink } from "../lib/start-param";
import { queueMessage } from "./queue";

/**
 * Yene Store's own staff (step 3d-4), managed by a super admin instead of a server command:
 *
 *   super_admin  everything, including staff, switches and blocking
 *   reviewer     shop requests, and looking at shops, orders, buyers and reports
 *   support      looks only, and sees phone numbers in part
 *
 * New people join with a one-time link (admin_s<16 characters>, 24 hours). Nobody can change
 * or remove themselves, so a super admin always remains; changes are made one at a time under
 * one lock and the person making them is checked again under it. Roles are read on every
 * request, so a removed person loses access at once.
 */

export const STAFF_INVITE_HOURS = 24;
export const MAX_STAFF = 50;
export const MAX_OPEN_STAFF_INVITES = 10;
const TOKEN_LENGTH = 16;

const ROLE_WORD: Record<PlatformRole, string> = {
  super_admin: "Super admin",
  reviewer: "Reviewer",
  support: "Support",
};
const ROLE_WORD_AM: Record<PlatformRole, string> = {
  super_admin: "ዋና አስተዳዳሪ",
  reviewer: "ገምጋሚ",
  support: "ድጋፍ",
};
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const fullName = (u: { firstName: string; lastName: string | null }) =>
  [u.firstName, u.lastName].filter(Boolean).join(" ");

export const lockStaff = (tx: Conn) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:platform-staff'))`);

/** Under the lock: the person making a change must still be a super admin. */
async function assertSuperAdmin(tx: Conn, actorId: number) {
  const [row] = await tx
    .select({ role: platformStaff.role })
    .from(platformStaff)
    .where(eq(platformStaff.userId, actorId));
  if (row?.role !== "super_admin")
    throw new ApiError(403, "forbidden", "Only a super admin can change the staff.");
}

const openInvites = () =>
  and(
    isNull(platformInvites.usedAt),
    isNull(platformInvites.revokedAt),
    gt(platformInvites.expiresAt, sql`now()`),
  );

export async function listStaff(viewerId: number) {
  const [people, invites] = await Promise.all([
    db
      .select({
        userId: platformStaff.userId,
        role: platformStaff.role,
        since: platformStaff.createdAt,
        firstName: users.firstName,
        lastName: users.lastName,
        username: users.username,
      })
      .from(platformStaff)
      .innerJoin(users, eq(users.id, platformStaff.userId))
      .orderBy(asc(platformStaff.createdAt), asc(platformStaff.userId)),
    db
      .select({
        id: platformInvites.id,
        role: platformInvites.role,
        createdAt: platformInvites.createdAt,
        expiresAt: platformInvites.expiresAt,
        byFirst: users.firstName,
        byLast: users.lastName,
      })
      .from(platformInvites)
      .innerJoin(users, eq(users.id, platformInvites.createdBy))
      .where(openInvites())
      .orderBy(desc(platformInvites.createdAt)),
  ]);
  return {
    people: people.map((p) => ({
      userId: p.userId,
      name: fullName(p),
      username: p.username,
      role: p.role,
      since: p.since,
      isYou: p.userId === viewerId,
    })),
    invites: invites.map((i) => ({
      id: i.id,
      role: i.role,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      by: fullName({ firstName: i.byFirst, lastName: i.byLast }),
    })),
  };
}

export async function createStaffInvite(actorId: number, role: PlatformRole) {
  const token = randomId(TOKEN_LENGTH);
  const expiresAt = new Date(Date.now() + STAFF_INVITE_HOURS * 3600_000);
  const id = await db.transaction(async (tx) => {
    await lockStaff(tx);
    await assertSuperAdmin(tx, actorId);
    const [[open], [staff]] = await Promise.all([
      tx.select({ n: count() }).from(platformInvites).where(openInvites()),
      tx.select({ n: count() }).from(platformStaff),
    ]);
    if (open!.n >= MAX_OPEN_STAFF_INVITES)
      throw new ApiError(422, "validation_failed", "Too many invites waiting. Cancel one first.");
    if (staff!.n + open!.n >= MAX_STAFF)
      throw new ApiError(422, "validation_failed", `Yene Store can have up to ${MAX_STAFF} staff.`);
    const [row] = await tx
      .insert(platformInvites)
      .values({ tokenHash: hashToken(token), role, createdBy: actorId, expiresAt })
      .returning({ id: platformInvites.id });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.staff_invite",
      target: `invite:${row!.id}`,
      data: { role },
    });
    return row!.id;
  });
  return { id, role, expiresAt, link: staffJoinLink(env.TELEGRAM_BOT_USERNAME, token) };
}

export async function cancelStaffInvite(actorId: number, inviteId: number) {
  await db.transaction(async (tx) => {
    await lockStaff(tx);
    await assertSuperAdmin(tx, actorId);
    const [row] = await tx
      .update(platformInvites)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(platformInvites.id, inviteId), openInvites()))
      .returning({ id: platformInvites.id });
    if (!row) throw new ApiError(404, "not_found", "That invite is no longer waiting.");
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.staff_invite_cancel",
      target: `invite:${inviteId}`,
    });
  });
}

async function inviteByToken(token: string) {
  const [row] = await db
    .select()
    .from(platformInvites)
    .where(eq(platformInvites.tokenHash, hashToken(token)));
  return row ?? null;
}

/** What the invited person sees before joining. An unknown link is a 404. */
export async function previewStaffInvite(userId: number, token: string) {
  const invite = await inviteByToken(token);
  if (!invite) throw new ApiError(404, "not_found", "This invite link isn't valid.");
  const [staff] = await db
    .select({ role: platformStaff.role })
    .from(platformStaff)
    .where(eq(platformStaff.userId, userId));
  const [maker] = await db
    .select({ role: platformStaff.role })
    .from(platformStaff)
    .where(eq(platformStaff.userId, invite.createdBy));
  const state = staff
    ? "member"
    : invite.usedAt || invite.revokedAt || maker?.role !== "super_admin"
      ? "used"
      : invite.expiresAt <= new Date()
        ? "expired"
        : "ok";
  return { state, role: invite.role, currentRole: staff?.role ?? null };
}

/** Uses the link: the person joins with its role, and the super admins are told. */
export async function acceptStaffInvite(
  user: { id: number; firstName: string; lastName: string | null },
  token: string,
) {
  const invite = await inviteByToken(token);
  if (!invite) throw new ApiError(404, "not_found", "This invite link isn't valid.");
  await db.transaction(async (tx) => {
    await lockStaff(tx);
    const [already] = await tx
      .select({ role: platformStaff.role })
      .from(platformStaff)
      .where(eq(platformStaff.userId, user.id));
    if (already) throw new ApiError(409, "conflict", "You're already Yene Store staff.");
    // A link only counts while the person who made it is still a super admin.
    const [maker] = await tx
      .select({ role: platformStaff.role })
      .from(platformStaff)
      .where(eq(platformStaff.userId, invite.createdBy));
    if (maker?.role !== "super_admin")
      throw new ApiError(
        409,
        "invite_used",
        "This invite was already used or has expired. Ask for a new link.",
      );
    const [used] = await tx
      .update(platformInvites)
      .set({ usedAt: sql`now()`, usedBy: user.id })
      .where(and(eq(platformInvites.id, invite.id), openInvites()))
      .returning({ role: platformInvites.role, createdBy: platformInvites.createdBy });
    if (!used)
      throw new ApiError(
        409,
        "invite_used",
        "This invite was already used or has expired. Ask for a new link.",
      );
    const [staff] = await tx.select({ n: count() }).from(platformStaff);
    if (staff!.n >= MAX_STAFF) throw new ApiError(409, "conflict", "Yene Store's staff is full.");
    await tx.insert(platformStaff).values({ userId: user.id, role: used.role });
    await tx.insert(auditLog).values({
      actorUserId: user.id,
      action: "platform.staff_join",
      target: `user:${user.id}`,
      data: { role: used.role, invite: invite.id },
    });
    const admins = await tx
      .select({ userId: platformStaff.userId })
      .from(platformStaff)
      .where(and(eq(platformStaff.role, "super_admin"), sql`${platformStaff.userId} <> ${user.id}`));
    for (const a of admins)
      await queueMessage(tx, {
        chatId: a.userId,
        dedupeKey: `staff-join:${invite.id}:${a.userId}`,
        text: both(
          `${fullName(user)} joined Yene Store staff as ${ROLE_WORD[used.role]}.`,
          `${fullName(user)} የየኔ ስቶር ሠራተኞችን እንደ ${ROLE_WORD_AM[used.role]} ተቀላቅለዋል።`,
        ),
      });
  });
  return { role: invite.role };
}

/** The person being changed, under the lock. Yourself, or someone not on the staff, is refused. */
async function otherStaff(tx: Conn, actorId: number, userId: number) {
  if (userId === actorId)
    throw new ApiError(409, "conflict", "You can't change or remove yourself. Ask another super admin.");
  const [row] = await tx
    .select({ role: platformStaff.role })
    .from(platformStaff)
    .where(eq(platformStaff.userId, userId));
  if (!row) throw new ApiError(404, "not_found", "That person isn't Yene Store staff.");
  return row.role;
}

/**
 * Staff bot messages still waiting for this person that their new role no longer gets: everything
 * when they leave; shop-request alerts and "joined the staff" notes for support; only the "joined
 * the staff" notes (super admins only) for a reviewer. Excel files stay for anyone still on staff.
 */
export async function dropStaffMessages(tx: Conn, userId: number, role: PlatformRole | null) {
  if (role === "super_admin") return;
  const which =
    role === null
      ? sql`((method = 'sendReport' and not payload ? 'shopId') or dedupe_key ~ '^app[0-9]+:staff:' or dedupe_key ~ '^staff-join:')`
      : role === "support"
        ? sql`(dedupe_key ~ '^app[0-9]+:staff:' or dedupe_key ~ '^staff-join:')`
        : sql`dedupe_key ~ '^staff-join:'`;
  await tx.execute(sql`
    update ${outbox} set status = 'dead', last_error = 'not for this staff role any more'
    where status in ('pending', 'dead') and chat_id = ${userId} and ${which}`);
}

/** Invite links someone made stop working once they are no longer a super admin. */
export async function revokeInvitesBy(tx: Conn, userId: number) {
  await tx
    .update(platformInvites)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(platformInvites.createdBy, userId), openInvites()));
}

export async function setStaffRole(actorId: number, userId: number, role: PlatformRole) {
  await db.transaction(async (tx) => {
    await lockStaff(tx);
    await assertSuperAdmin(tx, actorId);
    const before = await otherStaff(tx, actorId, userId);
    if (before === role) return;
    await tx.update(platformStaff).set({ role }).where(eq(platformStaff.userId, userId));
    await dropStaffMessages(tx, userId, role);
    if (before === "super_admin") await revokeInvitesBy(tx, userId);
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.staff_set",
      target: `user:${userId}`,
      data: { role, before },
    });
    await queueMessage(tx, {
      chatId: userId,
      text: both(
        `Your Yene Store staff role is now ${ROLE_WORD[role]}.`,
        `በየኔ ስቶር ሠራተኞች ውስጥ ያለዎት ሚና አሁን ${ROLE_WORD_AM[role]} ነው።`,
      ),
    });
  });
}

export async function removeStaff(actorId: number, userId: number) {
  await db.transaction(async (tx) => {
    await lockStaff(tx);
    await assertSuperAdmin(tx, actorId);
    const before = await otherStaff(tx, actorId, userId);
    await tx.delete(platformStaff).where(eq(platformStaff.userId, userId));
    await dropStaffMessages(tx, userId, null);
    await revokeInvitesBy(tx, userId);
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.staff_remove",
      target: `user:${userId}`,
      data: { role: before },
    });
    await queueMessage(tx, {
      chatId: userId,
      text: both("You are no longer Yene Store staff.", "ከእንግዲህ የየኔ ስቶር ሠራተኛ አይደሉም።"),
    });
  });
}

// ── The record: who did what (super admin only) ─────────────────

export type RecordFilter = "all" | "staff" | "shops";
const RECORD_PAGE = 50;

export async function listRecord({ filter, before }: { filter: RecordFilter; before?: number }) {
  const where: SQL[] = [];
  if (filter === "staff") where.push(sql`${auditLog.action} like 'platform.%'`);
  if (filter === "shops") where.push(sql`${auditLog.action} not like 'platform.%'`);
  if (before) where.push(lt(auditLog.id, before));
  const rows = await db
    .select({
      id: auditLog.id,
      action: auditLog.action,
      target: auditLog.target,
      data: auditLog.data,
      createdAt: auditLog.createdAt,
      actorId: auditLog.actorUserId,
      actorFirst: users.firstName,
      actorLast: users.lastName,
      shopId: auditLog.shopId,
      shopName: shops.name,
      // A person named in the target ("user:123"), so the line can say who.
      targetName: sql<string | null>`(
        select concat_ws(' ', t.first_name, t.last_name) from ${users} t
        where ${auditLog.target} ~ '^user:[0-9]{1,15}$' and t.id = substring(${auditLog.target} from 6)::bigint)`,
    })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorUserId))
    .leftJoin(shops, eq(shops.id, auditLog.shopId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(auditLog.id))
    .limit(RECORD_PAGE + 1);
  const page = rows.slice(0, RECORD_PAGE);
  return {
    rows: page.map((r) => ({
      id: r.id,
      action: r.action,
      createdAt: r.createdAt,
      actor: r.actorId
        ? {
            id: r.actorId,
            name: r.actorFirst ? fullName({ firstName: r.actorFirst, lastName: r.actorLast }) : null,
          }
        : null,
      shop: r.shopId ? { id: r.shopId, name: r.shopName } : null,
      targetName: r.targetName,
      // Only short, known parts of the details are shown.
      role: typeof r.data?.role === "string" ? r.data.role : null,
      note: typeof r.data?.note === "string" ? r.data.note.slice(0, 300) : null,
    })),
    nextBefore: rows.length > RECORD_PAGE ? page[page.length - 1]!.id : null,
  };
}
