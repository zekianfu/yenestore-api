import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, jobs, orders, outbox, shops } from "../db/schema";
import { ApiError } from "../lib/errors";
import { MAX_ATTEMPTS } from "../jobs/runner";

/**
 * Bot messages and timed jobs that gave up, so staff can see them instead of only the logs.
 *
 * A message counts only when it failed every try (8). Messages stopped on purpose (someone
 * unfollowed, deleted their account, left a team) and people who blocked the bot are normal and
 * are not listed. A job counts when it failed its last try (status "failed").
 */
const DAYS = 7;
const LIMIT = 50;

// Stopped on purpose: never listed, never sent again (the person left the team, unfollowed, …).
const ON_PURPOSE = [
  "account deleted",
  "removed from the team",
  "stopped following or muted",
  "not for this staff role any more",
  "following shops is switched off",
  "no longer platform staff",
];

const givenUp = sql`${outbox.status} = 'dead' and ${outbox.attempts} >= ${MAX_ATTEMPTS}
  and coalesce(${outbox.lastError}, '') not in (${sql.join(
    ON_PURPOSE.map((r) => sql`${r}`),
    sql`, `,
  )})
  and coalesce(${outbox.lastError}, '') !~ '^403 '
  and coalesce(${outbox.lastError}, '') !~* 'chat not found'
  and coalesce(${outbox.payload} ->> 'text', '') <> '(removed)'`;
const recentMessage = sql`${outbox.createdAt} >= now() - make_interval(days => ${DAYS})`;
const recentJob = sql`${jobs.createdAt} >= now() - make_interval(days => ${DAYS})`;

/**
 * What the message was about, from its dedupe key, without anyone's id: parts that are only a
 * number are people (e.g. "f7:50001:daily" → "f7:daily", "o12:buyer:confirmed" → "o12:buyer").
 */
export function about(key: string | null): string {
  if (!key) return "";
  const [first, ...rest] = key.split(":");
  return [first, ...rest.filter((p) => !/^\d+$/.test(p))].slice(0, 2).join(":").slice(0, 40);
}

/** What kind of message it was, from its key, as one word the app turns into words. */
const KINDS: Array<[RegExp, string]> = [
  [/^o\d+:buyer:/, "order_buyer"],
  [/^o\d+:staff:/, "order_shop"],
  [/^o\d+:review_ask/, "review_ask"],
  [/^alert:/, "item_alert"],
  [/^app\d+:staff:/, "request_staff"],
  [/^app\d+:/, "request"],
  [/^bc\d+:/, "broadcast"],
  [/^bill\d+:/, "plan"],
  [/^pay\d+:staff:/, "payment_staff"],
  [/^pay\d+:/, "payment"],
  [/^f\d+:/, "follow"],
  [/^invite\d+:/, "team"],
  [/^pause\d+:/, "reopened"],
  [/^report:/, "excel"],
  // The share kit and plan notes also start with "shop<id>:", so they come first.
  [/^shop\d+:(opened|kit)(:|$)/, "share_kit"],
  [/^shop\d+:(gift|billoff):/, "plan"],
  [/^shop\d+:/, "shop"],
  [/^chan\d*:/, "channel"],
  [/^staff-join:/, "staff"],
  [/^verify\d+:/, "badge"],
  [/^ad\d+:staff:/, "ad_staff"],
  [/^ad\d+:/, "ad"],
];
export function kindOf(key: string | null): string {
  return KINDS.find(([re]) => re.test(key ?? ""))?.[1] ?? "other";
}

/** The order a message or job was about, as staff know it: its number and shop. */
async function ordersById(ids: number[]) {
  const wanted = [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0 && n < 2_000_000_000))];
  if (wanted.length === 0) return new Map<number, { number: number; shop: string }>();
  const rows = await db
    .select({ id: orders.id, number: orders.number, shop: shops.name })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .where(inArray(orders.id, wanted));
  return new Map(rows.map((r) => [r.id, { number: r.number, shop: r.shop }]));
}
const orderIdOf = (key: string | null) => Number(/^o(\d{1,10}):/.exec(key ?? "")?.[1] ?? 0);

export async function stuckWork() {
  const [messages, failedJobs, [counts]] = await Promise.all([
    db
      .select({
        id: outbox.id,
        method: outbox.method,
        dedupeKey: outbox.dedupeKey,
        attempts: outbox.attempts,
        lastError: outbox.lastError,
        createdAt: outbox.createdAt,
      })
      .from(outbox)
      .where(and(givenUp, recentMessage))
      .orderBy(sql`${outbox.id} desc`)
      .limit(LIMIT),
    db
      .select({
        id: jobs.id,
        kind: jobs.kind,
        orderId: sql<string | null>`${jobs.payload} ->> 'orderId'`,
        attempts: jobs.attempts,
        lastError: jobs.lastError,
        createdAt: jobs.createdAt,
      })
      .from(jobs)
      .where(and(eq(jobs.status, "failed"), recentJob))
      .orderBy(sql`${jobs.id} desc`)
      .limit(LIMIT),
    db.execute<{ messages: string; jobs: string }>(sql`
      select (select count(*) from ${outbox} where ${givenUp} and ${recentMessage}) as messages,
             (select count(*) from ${jobs} where ${jobs.status} = 'failed' and ${recentJob}) as jobs`),
  ]);
  const byId = await ordersById([
    ...messages.map((m) => orderIdOf(m.dedupeKey)),
    ...failedJobs.map((j) => Number(j.orderId ?? 0)),
  ]);
  const orderOf = (id: number) => byId.get(id) ?? null;
  return {
    days: DAYS,
    messageCount: Number(counts?.messages ?? 0),
    jobCount: Number(counts?.jobs ?? 0),
    // No chat id and no message text: staff see what failed and why, not what it said or to whom.
    messages: messages.map((m) => ({
      id: m.id,
      method: m.method,
      kind: kindOf(m.dedupeKey),
      about: about(m.dedupeKey),
      order: orderOf(orderIdOf(m.dedupeKey)),
      attempts: m.attempts,
      error: m.lastError ?? "",
      createdAt: m.createdAt,
    })),
    jobs: failedJobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      order: orderOf(Number(j.orderId ?? 0)),
      attempts: j.attempts,
      error: j.lastError ?? "",
      createdAt: j.createdAt,
    })),
  };
}

/** Counts only, for the dashboard. */
export async function stuckCount(): Promise<number> {
  const [row] = await db.execute<{ n: string }>(sql`
    select (select count(*) from ${outbox} where ${givenUp} and ${recentMessage})
         + (select count(*) from ${jobs} where ${jobs.status} = 'failed' and ${recentJob}) as n`);
  return Number(row?.n ?? 0);
}

/** Super admin: send a given-up message again. Only one still listed can be retried. */
export async function retryMessage(actorId: number, id: number) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(outbox)
      .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), lockedUntil: null, lastError: null })
      .where(and(eq(outbox.id, id), givenUp, recentMessage))
      .returning({ id: outbox.id });
    if (!row) throw new ApiError(404, "not_found", "This message is no longer waiting to be tried again.");
    await tx
      .insert(auditLog)
      .values({ actorUserId: actorId, action: "system.retry_message", target: `outbox:${id}` });
  });
}

/** Super admin: run a failed job again. */
export async function retryJob(actorId: number, id: number) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(jobs)
      .set({ status: "pending", attempts: 0, runAt: new Date(), lockedUntil: null, lastError: null })
      .where(and(eq(jobs.id, id), eq(jobs.status, "failed"), recentJob))
      .returning({ id: jobs.id });
    if (!row) throw new ApiError(404, "not_found", "This job is no longer waiting to be tried again.");
    await tx
      .insert(auditLog)
      .values({ actorUserId: actorId, action: "system.retry_job", target: `job:${id}` });
  });
}
