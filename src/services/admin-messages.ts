/**
 * Messages from Yene Store to shop owners (step 3d-4c): a super admin writes one message and the
 * bot sends it to every owner (or every owner and manager) of the shops chosen.
 *
 * Each person gets it once, even if they run several shops. The messages are spaced out, 4 a
 * second, so order alerts queued at the same time are never stuck behind them.
 */
import { and, count, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, broadcasts, outbox, shopMembers, shops, users } from "../db/schema";
import { ApiError } from "../lib/errors";
import { both, pick } from "../lib/say";
import { languagesOf } from "./queue";

export const AUDIENCES = ["open", "owners", "teams"] as const;
export type Audience = (typeof AUDIENCES)[number];

const SPACING_MS = 250;
const MAX_TEXT = 1000;
/** One message a minute at most, so a double tap or a mistake can't send twice. */
const MIN_GAP_SECONDS = 60;

/** Who a message reaches: open shops' owners, all owners, or owners and managers. Closed shops never. */
function audienceWhere(audience: Audience) {
  return and(
    audience === "open" ? eq(shops.status, "open") : ne(shops.status, "closed"),
    audience === "teams" ? inArray(shopMembers.role, ["owner", "manager"]) : eq(shopMembers.role, "owner"),
  );
}

type Db = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** People the bot can reach: never blocked it, and allowed it to write to them. */
const reachable = () => and(isNull(users.unreachableAt), eq(users.canMessage, true));

async function recipients(audience: Audience, q: Db = db): Promise<number[]> {
  const rows = await q
    .selectDistinct({ userId: shopMembers.userId })
    .from(shopMembers)
    .innerJoin(shops, eq(shops.id, shopMembers.shopId))
    .innerJoin(users, eq(users.id, shopMembers.userId))
    .where(and(audienceWhere(audience), reachable()));
  return rows.map((r) => r.userId);
}

async function recipientCount(audience: Audience): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${shopMembers.userId})::int` })
    .from(shopMembers)
    .innerJoin(shops, eq(shops.id, shopMembers.shopId))
    .innerJoin(users, eq(users.id, shopMembers.userId))
    .where(and(audienceWhere(audience), reachable()));
  return row?.n ?? 0;
}

export async function listBroadcasts() {
  const [counts, recent] = await Promise.all([
    Promise.all(AUDIENCES.map(async (a) => [a, await recipientCount(a)] as const)),
    db
      .select({
        id: broadcasts.id,
        text: broadcasts.text,
        audience: broadcasts.audience,
        recipients: broadcasts.recipients,
        createdAt: broadcasts.createdAt,
        byFirst: users.firstName,
        byLast: users.lastName,
      })
      .from(broadcasts)
      .leftJoin(users, eq(users.id, broadcasts.sentBy))
      .orderBy(desc(broadcasts.id))
      .limit(20),
  ]);
  return {
    counts: Object.fromEntries(counts) as Record<Audience, number>,
    recent: recent.map((r) => ({
      id: r.id,
      text: r.text,
      audience: r.audience,
      recipients: r.recipients,
      createdAt: r.createdAt.toISOString(),
      sentBy: [r.byFirst, r.byLast].filter(Boolean).join(" ") || null,
    })),
  };
}

export async function sendBroadcast(actorId: number, text: string, audience: Audience) {
  const body = text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (body.length < 5) throw new ApiError(422, "validation_failed", "Write the message first.");
  if (body.length > MAX_TEXT)
    throw new ApiError(422, "validation_failed", `Keep it under ${MAX_TEXT} characters.`);

  await db.transaction(async (tx) => {
    // One at a time, platform-wide: the gap check and the send can't race.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:broadcast'))`);
    const [last] = await tx
      .select({ n: count() })
      .from(broadcasts)
      .where(sql`${broadcasts.createdAt} > now() - make_interval(secs => ${MIN_GAP_SECONDS})`);
    if ((last?.n ?? 0) > 0)
      throw new ApiError(
        429,
        "rate_limited",
        "A message was just sent. Wait a minute before sending another.",
      );

    const people = await recipients(audience, tx);
    if (people.length === 0) throw new ApiError(422, "validation_failed", "Nobody to send this to yet.");
    const [made] = await tx
      .insert(broadcasts)
      .values({ text: body, audience, recipients: people.length, sentBy: actorId })
      .returning({ id: broadcasts.id });
    // The words typed go out exactly as written; only the signature is in each person's language.
    const full = both(`${body}\n\n— Yene Store`, `${body}\n\n— የኔ ስቶር`);
    // Start after the last message of an earlier one still being sent, so two never add up
    // to a faster rate than Telegram allows.
    const [queued] = await tx
      .select({ last: sql<string | null>`max(${outbox.nextAttemptAt})` })
      .from(outbox)
      // Only messages not tried yet: a retry pushed far out by a network error mustn't delay this one.
      .where(and(eq(outbox.status, "pending"), eq(outbox.attempts, 0), sql`${outbox.dedupeKey} like 'bc%'`));
    const start = Math.max(Date.now(), queued?.last ? new Date(queued.last).getTime() + SPACING_MS : 0);
    for (let i = 0; i < people.length; i += 500) {
      const batch = people.slice(i, i + 500);
      const langs = await languagesOf(tx, batch);
      await tx.insert(outbox).values(
        batch.map((chatId, j) => ({
          chatId,
          method: "sendMessage",
          payload: {
            text: pick(full, langs.get(chatId) ?? "en"),
            link_preview_options: { is_disabled: true },
          },
          dedupeKey: `bc${made!.id}:${chatId}`,
          nextAttemptAt: new Date(start + (i + j) * SPACING_MS),
        })),
      );
    }
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.broadcast",
      target: `broadcast:${made!.id}`,
      data: { audience, recipients: people.length },
    });
  });
  return listBroadcasts();
}
