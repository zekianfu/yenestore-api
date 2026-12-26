import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, orders, outbox, shopFollows, shopInvites, shopMembers, shops, users } from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/ids";
import { both } from "../lib/say";
import { joinLink, manageTeamLink } from "../lib/start-param";
import { dropWaiting } from "./follows";
import { queueMessage } from "./queue";
import { planLimits } from "./billing";
import type { Role } from "./shops";
import { mediaUrl } from "./storage";
import { requireOn } from "./switches";

/**
 * A shop's team (plan step 2d). Only the owner invites, changes roles and removes people.
 *
 *   manager  products, look, delivery and orders
 *   staff    orders only (sees everything else, changes nothing)
 *
 * A join link is t.me/<bot>?startapp=join_<16 characters>: single use, 48 hours, and only a
 * SHA-256 of it is stored. Roles are read on every request (requireMember), so a removed
 * person loses access at once.
 */
export type TeamRole = Exclude<Role, "owner">;

export const INVITE_HOURS = 48;
export const MAX_MEMBERS = 20;
export const MAX_OPEN_INVITES = 10;
const TOKEN_LENGTH = 16;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const ROLE_WORD: Record<Role, string> = { owner: "Owner", manager: "Manager", staff: "Staff" };
const ROLE_WORD_AM: Record<Role, string> = { owner: "ባለቤት", manager: "ሥራ አስኪያጅ", staff: "ሠራተኛ" };

function displayName(u: { firstName: string; lastName: string | null }) {
  return [u.firstName, u.lastName].filter(Boolean).join(" ");
}

export async function getTeam(shopId: ShopId) {
  const [members, invites] = await Promise.all([
    db
      .select({
        userId: shopMembers.userId,
        role: shopMembers.role,
        joinedAt: shopMembers.createdAt,
        firstName: users.firstName,
        lastName: users.lastName,
        username: users.username,
      })
      .from(shopMembers)
      .innerJoin(users, eq(users.id, shopMembers.userId))
      .where(inShop(shopMembers.shopId, shopId))
      .orderBy(sql`${shopMembers.role} = 'owner' desc`, asc(shopMembers.createdAt)),
    db
      .select({ id: shopInvites.id, role: shopInvites.role, expiresAt: shopInvites.expiresAt })
      .from(shopInvites)
      .where(openInvites(shopId))
      .orderBy(desc(shopInvites.createdAt)),
  ]);
  return {
    members: members.map((m) => ({
      userId: m.userId,
      name: displayName(m),
      username: m.username,
      role: m.role,
      joinedAt: m.joinedAt,
    })),
    invites,
    maxMembers: MAX_MEMBERS,
  };
}

function openInvites(shopId: ShopId) {
  return inShop(
    shopInvites.shopId,
    shopId,
    isNull(shopInvites.usedAt),
    isNull(shopInvites.revokedAt),
    gt(shopInvites.expiresAt, sql`now()`),
  );
}

/** A new join link. The token is returned once, here; it can't be read back later. */
export async function createInvite(shopId: ShopId, actorId: number, role: TeamRole) {
  await requireOn("team_invites");
  const token = randomId(TOKEN_LENGTH);
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 3600_000);
  const id = await db.transaction(async (tx) => {
    // One at a time per shop, so the limits below can't be passed by sending many at once.
    await tx.select({ id: shops.id }).from(shops).where(eq(shops.id, shopId)).for("update");
    const [[open], [members]] = await Promise.all([
      tx.select({ n: count() }).from(shopInvites).where(openInvites(shopId)),
      tx.select({ n: count() }).from(shopMembers).where(inShop(shopMembers.shopId, shopId)),
    ]);
    if (open!.n >= MAX_OPEN_INVITES)
      throw new ApiError(422, "validation_failed", "Too many invites waiting. Cancel one first.");
    if (members!.n + open!.n >= MAX_MEMBERS)
      throw new ApiError(422, "validation_failed", `A team can have up to ${MAX_MEMBERS} people.`);
    // Paywall: the plan's team size (owner included), only while the paywall is on.
    const limits = await planLimits(shopId, tx);
    if (limits?.maxTeam != null && members!.n + open!.n >= limits.maxTeam)
      throw new ApiError(
        422,
        "plan_limit",
        `Your ${limits.name} plan allows ${limits.maxTeam} people on the team. Choose a bigger plan to add more.`,
      );
    const [row] = await tx
      .insert(shopInvites)
      .values({ shopId, tokenHash: hashToken(token), role, createdBy: actorId, expiresAt })
      .returning({ id: shopInvites.id });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "team.invite",
      target: `invite:${row!.id}`,
      data: { role },
    });
    return row!.id;
  });
  return { id, role, expiresAt, link: joinLink(env.TELEGRAM_BOT_USERNAME, token) };
}

export async function cancelInvite(shopId: ShopId, actorId: number, inviteId: number) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(shopInvites)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(shopInvites.id, inviteId), openInvites(shopId)))
      .returning({ id: shopInvites.id });
    // Someone else's invite, a used one and a missing one all look the same.
    if (!row) throw new ApiError(404, "not_found", "That invite is no longer waiting.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "team.invite_cancel",
      target: `invite:${inviteId}`,
    });
  });
}

async function memberRow(shopId: ShopId, userId: number) {
  const [row] = await db
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.userId, userId)));
  return row ?? null;
}

export async function changeRole(shopId: ShopId, actorId: number, userId: number, role: TeamRole) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(shopMembers)
      .set({ role })
      .where(
        inShop(
          shopMembers.shopId,
          shopId,
          eq(shopMembers.userId, userId),
          sql`${shopMembers.role} <> 'owner'`,
        ),
      )
      .returning({ userId: shopMembers.userId });
    if (!row) throw new ApiError(404, "not_found", "That person isn't on the team.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "team.role",
      target: `user:${userId}`,
      data: { role },
    });
  });
}

export async function removeMember(shopId: ShopId, actorId: number, userId: number) {
  const before = await memberRow(shopId, userId);
  if (before?.role === "owner") throw new ApiError(422, "validation_failed", "The owner can't be removed.");
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(shopMembers)
      .where(
        inShop(
          shopMembers.shopId,
          shopId,
          eq(shopMembers.userId, userId),
          sql`${shopMembers.role} <> 'owner'`,
        ),
      )
      .returning({ role: shopMembers.role });
    if (!row) throw new ApiError(404, "not_found", "That person isn't on the team.");
    // Order alerts for this shop still waiting to go out to them are not sent any more (failed ones
    // too, so staff can't send one again from the failed messages page).
    await tx.execute(sql`
      update ${outbox} set status = 'dead', last_error = 'removed from the team'
      where status in ('pending', 'dead') and chat_id = ${userId}
        and dedupe_key ~ '^o[0-9]+:staff:'
        and substring(dedupe_key from '^o([0-9]+):')::bigint in (select id from ${orders} where shop_id = ${shopId})`);
    const [shop] = await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "team.remove",
      target: `user:${userId}`,
      data: { role: row.role },
    });
    await queueMessage(tx, {
      chatId: userId,
      text: both(`You are no longer on the team of ${shop!.name}.`, `ከእንግዲህ የ${shop!.name} ቡድን አባል አይደሉም።`),
    });
  });
}

/**
 * What an invited person sees before joining. An unknown link is a 404; a known one (used,
 * cancelled, expired or fine) shows the shop's public name, logo and the role, and a `state`.
 */
export async function previewInvite(userId: number, token: string) {
  await requireOn("team_invites");
  const invite = await inviteByToken(token);
  if (!invite) throw new ApiError(404, "not_found", "This invite link isn't valid.");
  const shopId = trustedShopId(invite.shopId);
  const member = await memberRow(shopId, userId);
  const state = member
    ? "member"
    : invite.usedAt || invite.revokedAt
      ? "used"
      : invite.expiresAt <= new Date()
        ? "expired"
        : invite.shopStatus === "closed"
          ? "closed"
          : "ok";
  return {
    state,
    role: invite.role,
    // The shop's public face only; nothing else about it until they have joined.
    shop: {
      code: invite.shopCode,
      name: invite.shopName,
      accentColor: invite.accentColor,
      logoUrl: invite.logoUrl ? mediaUrl(invite.logoUrl) : null,
    },
  };
}

async function inviteByToken(token: string) {
  const [row] = await db
    .select({
      id: shopInvites.id,
      shopId: shopInvites.shopId,
      role: shopInvites.role,
      expiresAt: shopInvites.expiresAt,
      usedAt: shopInvites.usedAt,
      revokedAt: shopInvites.revokedAt,
      shopCode: shops.code,
      shopName: shops.name,
      shopStatus: shops.status,
      accentColor: shops.accentColor,
      logoUrl: shops.logoUrl,
    })
    .from(shopInvites)
    .innerJoin(shops, eq(shops.id, shopInvites.shopId))
    .where(eq(shopInvites.tokenHash, hashToken(token)));
  return row ?? null;
}

/** Uses the link: the person joins with the invite's role, and the owner is told. */
export async function acceptInvite(
  user: { id: number; firstName: string; lastName: string | null; forgottenAt?: Date | null },
  token: string,
) {
  await requireOn("team_invites"); // Unused links stop working while invites are off.
  const invite = await inviteByToken(token);
  if (!invite) throw new ApiError(404, "not_found", "This invite link isn't valid.");
  const shopId = trustedShopId(invite.shopId);
  return db.transaction(async (tx) => {
    // Same lock as createInvite, so the team limit holds; the status is read under it too.
    const [locked] = await tx
      .select({ status: shops.status })
      .from(shops)
      .where(eq(shops.id, shopId))
      .for("update");
    if (locked!.status === "closed") throw new ApiError(409, "conflict", "This shop is closed.");
    // Waits for a deletion of this account that is under way, then refuses if one happened since sign-in.
    const [me] = await tx.execute<{ forgotten: Date | null }>(
      sql`select forgotten_at as forgotten from users where id = ${user.id} for share`,
    );
    const forgotten = me?.forgotten ? new Date(me.forgotten).getTime() : null;
    if (!me || forgotten !== (user.forgottenAt?.getTime() ?? null))
      throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
    const [already] = await tx
      .select({ role: shopMembers.role })
      .from(shopMembers)
      .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.userId, user.id)));
    if (already) throw new ApiError(409, "conflict", "You're already on this shop's team.");
    // Single use: only one person can turn a waiting invite into a used one.
    const [used] = await tx
      .update(shopInvites)
      .set({ usedAt: sql`now()`, usedBy: user.id })
      .where(and(eq(shopInvites.id, invite.id), openInvites(shopId)))
      .returning({ role: shopInvites.role });
    if (!used)
      throw new ApiError(
        409,
        "invite_used",
        "This invite was already used or has expired. Ask for a new link.",
      );
    const [members] = await tx
      .select({ n: count() })
      .from(shopMembers)
      .where(inShop(shopMembers.shopId, shopId));
    if (members!.n >= MAX_MEMBERS) throw new ApiError(409, "conflict", "This shop's team is full.");
    await tx.insert(shopMembers).values({ shopId, userId: user.id, role: used.role });
    // Someone who works at a shop doesn't follow it (they'd get its follower messages).
    await tx.delete(shopFollows).where(and(eq(shopFollows.shopId, shopId), eq(shopFollows.userId, user.id)));
    await dropWaiting(shopId, user.id, tx);
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: user.id,
      action: "team.join",
      target: `invite:${invite.id}`,
      data: { role: used.role },
    });
    const owners = await tx
      .select({ userId: shopMembers.userId })
      .from(shopMembers)
      .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.role, "owner")));
    for (const o of owners) {
      await queueMessage(tx, {
        chatId: o.userId,
        dedupeKey: `invite${invite.id}:joined:${o.userId}`,
        text: both(
          `${displayName(user)} joined ${invite.shopName} as ${ROLE_WORD[used.role]}.`,
          `${displayName(user)} የ${invite.shopName} ቡድንን እንደ ${ROLE_WORD_AM[used.role]} ተቀላቅለዋል።`,
        ),
        buttons: [
          [
            {
              text: both("Open team", "ቡድኑን ክፈት"),
              url: manageTeamLink(env.TELEGRAM_BOT_USERNAME, invite.shopCode),
            },
          ],
        ],
      });
    }
    return { code: invite.shopCode, role: used.role };
  });
}
