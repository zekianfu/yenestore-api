/**
 * Who sells without a shop (owner, 1 January 2027): one photo of a kebele ID, Fayda or passport
 * the first time a person sells something, looked at by a super admin or a reviewer.
 *
 * - The photo is in the private bucket. It is only ever passed through this server, never cached,
 *   and each opening is written in the staff log.
 * - Once approved it isn't asked again, until the person has another phone number.
 * - It is removed when the team says no, when the account is deleted, and for an approved one 90 days
 *   after the person last had something for sale. "Checked on <date>" stays.
 */
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { auditLog, idChecks, users, type IdKind, type IdStatus } from "../db/schema";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { sellLink } from "../lib/start-param";
import { maskPhone } from "../lib/text";
import { requireNotBanned } from "./bans";
import { queueMessage } from "./queue";
import { shortName } from "./reviews";
import { createPersonUpload, deletePapers, paperExists, personKeyOk, readPaper } from "./storage";
import type { ImageType } from "./storage";
import { requireOn } from "./switches";
import { declineAllOf } from "./things";
import type { User } from "./users";

/** An approved photo goes this long after the person last had something for sale. */
export const KEEP_ID_DAYS = 90;
/** After a no, another ID can be sent this much later. */
export const ID_WAIT_DAYS = 30;

type Row = typeof idChecks.$inferSelect;

/** What the person sees. `none`: not sent yet, or checked with another number. */
export async function idOf(user: Pick<User, "id" | "phone">, conn: Conn = db) {
  const [row] = await conn.select().from(idChecks).where(eq(idChecks.userId, user.id));
  if (!row || row.phone === null || row.phone !== user.phone) return { status: "none" as const };
  return {
    status: row.status,
    kind: row.kind,
    note: row.note,
    checkedAt: row.status === "approved" ? row.decidedAt!.toISOString() : null,
    againAt:
      row.status === "declined"
        ? new Date(row.decidedAt!.getTime() + ID_WAIT_DAYS * 86_400_000).toISOString()
        : null,
  };
}

const mustHavePhone = (user: User) => {
  if (!user.phone || !user.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number first. Telegram checks it.");
};

export async function createIdUpload(user: User, contentType: ImageType) {
  await requireOn("sell_one");
  mustHavePhone(user);
  await requireNotBanned(user, "sell");
  return createPersonUpload(user.id, "id", contentType);
}

/** The person's row, locked: their things, their ID and deleting the account wait for each other. */
export async function lockPerson(tx: Tx, user: User) {
  const [now] = await tx.execute<{ phone: string | null; forgotten: Date | null }>(
    sql`select phone, forgotten_at as forgotten from users where id = ${user.id} for no key update`,
  );
  const forgotten = now?.forgotten ? new Date(now.forgotten).getTime() : null;
  if (!now || now.phone !== user.phone || forgotten !== (user.forgottenAt?.getTime() ?? null))
    throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
}

export async function sendId(user: User, input: { kind: IdKind; key: string }) {
  await requireOn("sell_one");
  mustHavePhone(user);
  if (!personKeyOk(input.key, "id", user.id) || !(await paperExists(input.key, true)))
    throw new ApiError(422, "validation_failed", "The photo didn't arrive. Add it again.", { id: "Missing" });
  const old = await db.transaction(async (tx) => {
    await lockPerson(tx, user);
    await requireNotBanned(user, "sell", tx);
    const [row] = await tx.select().from(idChecks).where(eq(idChecks.userId, user.id)).for("update");
    const sameNumber = row && row.phone === user.phone;
    if (sameNumber && row.status === "approved")
      throw new ApiError(409, "conflict", "Your ID is already checked.");
    // A no stays for 30 days: for the account, and for the number on any other account.
    const [no] = await tx
      .select({ id: idChecks.userId })
      .from(idChecks)
      .where(
        and(
          eq(idChecks.status, "declined"),
          sql`${idChecks.decidedAt} > now() - make_interval(days => ${ID_WAIT_DAYS})`,
          sql`(${idChecks.userId} = ${user.id} or ${idChecks.phone} = ${user.phone})`,
        ),
      )
      .limit(1);
    if (no)
      throw new ApiError(
        409,
        "conflict",
        "We couldn't accept your ID. You can send another one 30 days after the answer.",
      );
    const next = {
      phone: user.phone,
      kind: input.kind,
      photoKey: input.key,
      status: "waiting" as IdStatus,
      note: null,
      sentAt: sql`now()`,
      decidedBy: null,
      decidedAt: null,
    };
    await tx
      .insert(idChecks)
      .values({ userId: user.id, ...next })
      .onConflictDoUpdate({ target: idChecks.userId, set: next });
    return row?.photoKey && row.photoKey !== input.key ? row.photoKey : null;
  });
  if (old) await deletePapers([old]);
  return idOf(user);
}

// ── The team ─────────────────────────────────────────────────

export async function waitingIds() {
  const rows = await db
    .select({ c: idChecks, first: users.firstName, last: users.lastName })
    .from(idChecks)
    .innerJoin(users, eq(users.id, idChecks.userId))
    .where(eq(idChecks.status, "waiting"))
    .orderBy(asc(idChecks.sentAt))
    .limit(100);
  return rows.map(({ c, first, last }) => ({
    userId: c.userId,
    name: shortName(first, last),
    kind: c.kind,
    at: c.sentAt.toISOString(),
  }));
}

/** For the team's page about one person. Support staff never see it (checked by the route). */
export async function adminId(userId: number) {
  const [r] = await db
    .select({ c: idChecks, u: users })
    .from(idChecks)
    .innerJoin(users, eq(users.id, idChecks.userId))
    .where(eq(idChecks.userId, userId));
  if (!r) throw new ApiError(404, "not_found", "This person sent no ID.");
  const again = await db
    .select({ id: idChecks.userId })
    .from(idChecks)
    .where(and(eq(idChecks.phone, r.c.phone ?? "-"), ne(idChecks.userId, userId)));
  return {
    userId,
    // The whole name: it is compared with the one on the card.
    name: [r.u.firstName, r.u.lastName].filter(Boolean).join(" "),
    phone: r.c.phone ? maskPhone(r.c.phone) : null,
    joinedAt: r.u.createdAt.toISOString(),
    kind: r.c.kind,
    status: r.c.status,
    note: r.c.note,
    hasPhoto: r.c.photoKey !== null,
    sentAt: r.c.sentAt.toISOString(),
    decidedAt: r.c.decidedAt?.toISOString() ?? null,
    sameNumber: again.length,
  };
}

/** Passes the photo through, after writing down who opened it. */
export async function openIdPhoto(staffId: number, userId: number) {
  if (staffId === userId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
  const [row] = await db.select().from(idChecks).where(eq(idChecks.userId, userId));
  if (!row?.photoKey) throw new ApiError(404, "not_found", "Photo not found.");
  await db.insert(auditLog).values({
    actorUserId: staffId,
    action: "platform.id_open",
    target: `user:${userId}`,
  });
  return readPaper(row.photoKey);
}

export type IdDecision = "approve" | "ask" | "decline";

/**
 * `sentAt` is the photo the staff member looked at: if the person sent another one meanwhile, they
 * look again first.
 */
export async function decideId(
  staffId: number,
  userId: number,
  decision: IdDecision,
  sentAt: string,
  rawNote?: string | null,
) {
  const note = (rawNote ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || null;
  if (decision !== "approve" && (!note || note.length < 5))
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { note: "Needed" });
  if (staffId === userId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
  const gone = await db.transaction(async (tx) => {
    // The person first, as when they sell (lockPerson): the two never wait for each other in a circle.
    await tx.execute(sql`select 1 from users where id = ${userId} for no key update`);
    const [row] = await tx.select().from(idChecks).where(eq(idChecks.userId, userId)).for("update");
    if (!row) throw new ApiError(404, "not_found", "This person sent no ID.");
    if (row.status !== "waiting") throw new ApiError(409, "conflict", "Someone already decided this.");
    if (row.sentAt.toISOString() !== sentAt)
      throw new ApiError(409, "conflict", "They sent another photo. Look at it first.");
    const status: IdStatus = decision === "approve" ? "approved" : decision === "ask" ? "ask" : "declined";
    await tx
      .update(idChecks)
      .set({
        status,
        note,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        ...(decision === "approve" ? {} : { photoKey: null }),
      })
      .where(eq(idChecks.userId, userId));
    const refund = decision === "decline" && (await declineAllOf(tx, staffId, userId, note!));
    await tx.insert(auditLog).values({
      actorUserId: staffId,
      action: `platform.id_${decision}`,
      target: `user:${userId}`,
      data: { kind: row.kind, note, ...(refund ? { refund } : {}) },
    });
    await tell(tx, row, decision, note, refund);
    return decision === "approve" ? null : row.photoKey;
  });
  if (gone) await deletePapers([gone]);
}

async function tell(tx: Tx, row: Row, decision: IdDecision, note: string | null, refund: boolean) {
  const money = refund
    ? both("\n\nWe will send your fee back to you.", "\n\nየከፈሉትን ክፍያ መልሰን እንልክልዎታለን።")
    : both("", "");
  await queueMessage(tx, {
    chatId: row.userId,
    dedupeKey: `id${row.userId}:${decision}:${row.sentAt.getTime()}`,
    text:
      decision === "approve"
        ? both("Your ID is checked. We won't ask for it again.", "መታወቂያዎ ተረጋግጧል። እንደገና አንጠይቅም።")
        : decision === "ask"
          ? both(
              `We need another photo of your ID.\n\nWhy: ${note}\n\nThe first photo was removed.`,
              `የመታወቂያዎ ሌላ ፎቶ ያስፈልገናል።\n\nምክንያት፦ ${note}\n\nየመጀመሪያው ፎቶ ተሰርዟል።`,
            )
          : both(
              `We couldn't accept your ID, so you can't sell without a shop for now.\n\nWhy: ${note}\n\nThe photo was removed. You can send another ID after ${ID_WAIT_DAYS} days.${money.en}`,
              `መታወቂያዎን መቀበል አልቻልንም፤ ስለዚህ ለጊዜው ያለ ሱቅ መሸጥ አይችሉም።\n\nምክንያት፦ ${note}\n\nፎቶው ተሰርዟል። ከ${ID_WAIT_DAYS} ቀን በኋላ ሌላ መታወቂያ መላክ ይችላሉ።${money.am}`,
            ),
    buttons: [[{ text: both("Open", "ክፈት"), url: sellLink(env.TELEGRAM_BOT_USERNAME) }]],
  });
}

// ── Deleting and cleaning ────────────────────────────────────

/** The account is being deleted. The photo to remove after the commit. */
export async function forgetId(tx: Tx, userId: number): Promise<string[]> {
  const [row] = await tx.select().from(idChecks).where(eq(idChecks.userId, userId)).for("update");
  if (!row) return [];
  // A no stays, without the number, so deleting the account doesn't give another try at once.
  if (row.status === "declined")
    await tx
      .update(idChecks)
      .set({ phone: null, photoKey: null, note: null })
      .where(eq(idChecks.userId, userId));
  else await tx.delete(idChecks).where(eq(idChecks.userId, userId));
  return row.photoKey ? [row.photoKey] : [];
}

/** Hourly: approved photos nobody needs any more. */
export async function cleanIds() {
  const rows = await db.execute<{ key: string }>(sql`
    with old as (
      select user_id, photo_key from id_checks i
      where status = 'approved' and photo_key is not null
        and decided_at < now() - make_interval(days => ${KEEP_ID_DAYS})
        and not exists (
          select 1 from things t where t.seller_id = i.user_id
            and (t.status in ('unpaid', 'waiting', 'live')
                 or t.updated_at > now() - make_interval(days => ${KEEP_ID_DAYS})))
      for update skip locked limit 500)
    update id_checks i set photo_key = null from old where i.user_id = old.user_id
    returning old.photo_key as key`);
  await deletePapers(rows.map((r) => r.key));
  return rows.length;
}
