import { marketSweep } from "./market";
import { maybeBackup } from "./backup";
import { alert, errorWords } from "../lib/alerts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Api, GrammyError, InputFile } from "grammy";
import { db } from "../db";
import { jobs, orderItems, orders, outbox } from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env, telegramOnline } from "../env";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { pick } from "../lib/say";
import { photoFromTelegram } from "../bot/photo";
import { cleanup } from "./cleanup";
import { alertSweep } from "../services/alerts";
import { ChannelStopped, channelSweep, deliverChannel } from "../services/channels";
import { findSweep } from "../services/find-index";
import { followSweep } from "../services/follows";
import { stopModel } from "../services/photo-model";
import { photoSweep } from "../services/photo-search";
import { postSweep } from "../services/posts";
import { savePhoto } from "../services/storage";
import { verifySweep } from "../services/verify";
import { billingSweep } from "../services/billing";
import { adSweep } from "../services/ads";
import { pauseSweep } from "../services/manage-pause";
import { askForReview } from "../services/reviews";
import { platformRoleOf } from "../services/admin-shops";
import { parseRange, reportFile } from "../services/admin-reports";
import { repeatSweep } from "../services/money";
import { shopReportFile, summarySweep } from "../services/shop-report";
import { qrPng } from "../services/manage-setup";
import * as msg from "../services/messages";
import { changeStatus, orderInfo, releaseHold, RULES, shopInfo } from "../services/orders";
import { languagesOf, queueMessage } from "../services/queue";
import { alertRecipients, shopById } from "../services/shops";
import { isOn } from "../services/switches";
import { setCanMessage } from "../services/users";

/**
 * The job runner (plan section 8): sends queued bot messages and runs timed work.
 *
 * Rows are claimed with FOR UPDATE SKIP LOCKED and a short lease, so with two copies of the
 * server each row is handled by one copy only, and a copy that dies mid-way frees its rows when
 * the lease runs out. Each copy sends about 25 messages a second at most, and within one batch
 * waits a second between two messages to the same chat. Two copies, or two batches back to back,
 * can go past that; Telegram then answers "too many requests" and the message is tried again later.
 */
const LEASE_SECONDS = 60;
const SEND_WINDOW_MS = 40_000;
export const MAX_ATTEMPTS = 8;
/** An Excel report starts only early in a batch, gets a longer lease, and uploads with a longer timeout. */
const REPORT_START_WITHIN_MS = 10_000;
const REPORT_LEASE_SECONDS = 300;
let uploadApi: Api | null = null;
const reportApi = () => (uploadApi ??= new Api(env.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 120 }));

type OutboxRow = typeof outbox.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

/** Messages to all shops (step 3d-4c) carry a dedupe key starting "bc". */
const isBroadcast = (key: string | null | undefined) => !!key && key.startsWith("bc");
/** At most this many messages-to-all-shops go in one batch, so a batch stays short. */
const BROADCAST_PER_BATCH = 5;
/** Messages to a shop's followers ("f<shop>:<user>:<day>") and to many people ("many:…") have their own lane. */
const isFollow = (key: string | null | undefined) => !!key && /^(f[0-9]+|many):/.test(key);
/** They only share the slow lane: what someone bid on is their own business, followed or not. */
const isForFollowers = (key: string | null | undefined) => isFollow(key) && /^f[0-9]+:(?!auction)/.test(key!);
/** At most this many follower messages go in one batch, after every order alert waiting. */
const FOLLOW_PER_BATCH = 20;

/** Posts in the shops' own channels, and changes to them, carry "chan:…" and have a small lane too. */
const isChannelPost = (key: string | null | undefined) => !!key && key.startsWith("chan:");
const CHANNEL_PER_BATCH = 5;
/** A channel post can be two requests (picture refused, then words): longer than the normal lease. */
const CHANNEL_LEASE_SECONDS = 180;

/** Order alerts and other messages first, then channel posts, follower messages, messages to all shops. */
const lane = (key: string | null) => (isBroadcast(key) ? 3 : isFollow(key) ? 2 : isChannelPost(key) ? 1 : 0);

async function claimOutbox(limit: number): Promise<OutboxRow[]> {
  // Order alerts and other messages are claimed first; messages to all shops only fill a few
  // places, so a big one can never hold up a "new order" alert behind it.
  // Every condition sits on the locked rows themselves, so Postgres checks them again on the
  // newest copy of a row: a row another server copy just claimed or sent is never taken twice.
  const due = sql`status = 'pending' and next_attempt_at <= now() and (locked_until is null or locked_until < now())`;
  const rows = await db.execute<Record<string, unknown>>(sql`
    with normal as (
      select id from ${outbox} where ${due}
        and (dedupe_key is null or (dedupe_key not like 'bc%' and dedupe_key !~ '^(f[0-9]+|many):' and dedupe_key not like 'chan:%'))
      order by id limit ${limit} for update skip locked
    ),
    mass as (
      select id from ${outbox} where ${due} and dedupe_key like 'bc%'
      order by id limit ${BROADCAST_PER_BATCH} for update skip locked
    ),
    channels as (
      select id from ${outbox} where ${due} and dedupe_key like 'chan:%'
      order by id limit ${CHANNEL_PER_BATCH} for update skip locked
    ),
    followers as (
      select id from ${outbox} where ${due} and dedupe_key ~ '^(f[0-9]+|many):'
      order by id limit ${FOLLOW_PER_BATCH} for update skip locked
    )
    update ${outbox} set locked_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = attempts + 1
    where id in (select id from normal union all select id from mass union all select id from followers union all select id from channels)
    returning id, chat_id, method, payload, attempts, dedupe_key`);
  return rows
    .map((r) => ({
      id: Number(r.id),
      chatId: Number(r.chat_id),
      method: String(r.method),
      payload: r.payload as Record<string, unknown>,
      attempts: Number(r.attempts),
      dedupeKey: (r.dedupe_key as string | null) ?? null,
    }))
    .sort((a, b) => lane(a.dedupeKey) - lane(b.dedupeKey) || a.id - b.id) as OutboxRow[];
}

async function claimJobs(limit: number): Promise<JobRow[]> {
  const rows = await db.execute<Record<string, unknown>>(sql`
    update ${jobs} set status = 'running', locked_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = attempts + 1
    where id in (
      select id from ${jobs}
      where (status = 'pending' and run_at <= now()) or (status = 'running' and locked_until < now())
      order by run_at limit ${limit} for update skip locked
    )
    returning id, kind, payload, attempts`);
  return rows.map((r) => ({
    id: Number(r.id),
    kind: String(r.kind),
    payload: r.payload as Record<string, unknown>,
    attempts: Number(r.attempts),
  })) as JobRow[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Gives claimed rows back untouched, so they're sent in a later batch (by any server copy). */
async function release(ids: number[]) {
  if (!ids.length) return;
  await db
    .update(outbox)
    .set({ lockedUntil: null, attempts: sql`${outbox.attempts} - 1` })
    .where(and(inArray(outbox.id, ids), eq(outbox.status, "pending")));
}

/** Sends one batch. Returns how many rows were handled. */
export async function sendOutbox(api: Api | null, limit = 20): Promise<number> {
  const claimed = await claimOutbox(limit);
  const claimedAt = Date.now();
  // A report takes seconds to make and upload, so messages go first, at most one report goes
  // per batch, and the other reports wait for a later batch (given back at once, while the
  // lease is surely still ours).
  const reports = claimed.filter((r) => r.method === "sendReport");
  await release(reports.slice(1).map((r) => r.id));
  // "Following shops" switched off: messages to followers already queued are not sent either.
  const stopFollow = claimed.some((r) => isForFollowers(r.dedupeKey)) && !(await isOn("follows"));
  if (stopFollow) {
    const ids = claimed.filter((r) => isForFollowers(r.dedupeKey)).map((r) => r.id);
    await db
      .update(outbox)
      .set({ status: "dead", lockedUntil: null, lastError: "following shops is switched off" })
      .where(inArray(outbox.id, ids));
  }
  const rows = [
    ...claimed.filter((r) => r.method !== "sendReport" && !(stopFollow && isForFollowers(r.dedupeKey))),
    ...reports.slice(0, 1),
  ];
  const lastSentTo = new Map<number, number>();
  for (const [i, row] of rows.entries()) {
    // Stop well before the lease runs out, so another server copy can never take a row this
    // copy is still sending: 40 s + one request (at most 15 s) + spacing stays under 60 s.
    if (Date.now() - claimedAt > SEND_WINDOW_MS) {
      await release(rows.slice(i).map((r) => r.id));
      break;
    }
    if (row.method === "sendReport") {
      if (Date.now() - claimedAt > REPORT_START_WITHIN_MS) {
        await release([row.id]);
        break;
      }
      // Making and uploading the file can take longer than the normal lease.
      await db
        .update(outbox)
        .set({ lockedUntil: sql`now() + make_interval(secs => ${REPORT_LEASE_SECONDS})` })
        .where(eq(outbox.id, row.id));
    }
    const wait = (lastSentTo.get(row.chatId) ?? 0) + 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      if (row.method.startsWith("channel")) {
        // It can take three slow requests (picture, words, pin): never started late in a batch.
        if (Date.now() - claimedAt > REPORT_START_WITHIN_MS) {
          await release(rows.slice(i).map((r) => r.id));
          break;
        }
        await db
          .update(outbox)
          .set({ lockedUntil: sql`now() + make_interval(secs => ${CHANNEL_LEASE_SECONDS})` })
          .where(eq(outbox.id, row.id));
        await deliverChannel(api && telegramOnline ? api : null, {
          ...row,
          lastTry: row.attempts >= MAX_ATTEMPTS,
        });
      } else if (!api || !telegramOnline) {
        log.info("bot message (offline, not sent)", {
          chatId: row.chatId,
          method: row.method,
          text: String(row.payload.text ?? row.payload.caption).slice(0, 80),
        });
      } else if (row.method === "sendPhoto") {
        // A shop's post with its photo (the stored photo's public address).
        const { photo, caption, ...other } = row.payload as { photo: string; caption: string } & Record<
          string,
          unknown
        >;
        try {
          await api.sendPhoto(row.chatId, photo, { caption, ...other });
        } catch (err) {
          // Telegram refused the photo itself (its type or address): the words still go.
          if (
            !(err instanceof GrammyError) ||
            err.error_code !== 400 ||
            /chat not found/i.test(err.description)
          )
            throw err;
          log.warn("post photo refused, sent as text", { id: row.id, err: err.description });
          await api.sendMessage(row.chatId, caption, other);
        }
      } else if (row.method === "sendQrPhoto") {
        // The QR picture is made at send time from the link, so nothing is stored for it.
        const p = row.payload as { link: string; caption: string; fileName: string };
        await api.sendPhoto(row.chatId, new InputFile(await qrPng(p.link), p.fileName), {
          caption: p.caption,
        });
      } else if (row.method === "sendReport") {
        if (!(await sendReport(reportApi(), row.chatId, row.payload))) {
          await db
            .update(outbox)
            .set({ status: "dead", lockedUntil: null, lastError: "no longer allowed this file" })
            .where(eq(outbox.id, row.id));
          continue;
        }
      } else {
        const { text, ...other } = row.payload as { text: string } & Record<string, unknown>;
        await api.sendMessage(row.chatId, text, other);
      }
      await db
        .update(outbox)
        .set({ status: "sent", sentAt: new Date(), lockedUntil: null, lastError: null })
        .where(eq(outbox.id, row.id));
      lastSentTo.set(row.chatId, Date.now());
      await sleep(40);
    } catch (err) {
      await failOutbox(row, err);
    }
  }
  return rows.length;
}

/**
 * Makes the Excel report and sends it. The file is made now, for the person's role now: someone
 * removed from the staff since pressing the button gets nothing (returns false).
 */
export async function sendReport(
  api: Pick<Api, "sendDocument">,
  chatId: number,
  payload: Record<string, unknown>,
): Promise<boolean> {
  let file;
  if (typeof payload.shopId === "number") {
    // A shop's own money file (services/shop-report.ts), for its owner.
    file = await shopReportFile(payload.shopId, chatId, String(payload.from), String(payload.to));
    if (!file) return false;
  } else {
    const role = await platformRoleOf(chatId);
    if (!role) return false;
    file = await reportFile(parseRange(String(payload.from), String(payload.to)), role);
  }
  // The words under the file in the person's language; the file itself is the same for everyone.
  const lang = (await languagesOf(db, [chatId])).get(chatId) ?? "en";
  await api.sendDocument(chatId, new InputFile(file.data, file.fileName), {
    caption: pick(file.caption, lang),
  });
  return true;
}

async function failOutbox(row: OutboxRow, err: unknown) {
  // A channel post that can't or needn't go any more (services/channels.ts): nothing to retry.
  if (err instanceof ChannelStopped) {
    await db
      .update(outbox)
      .set({ status: "dead", attempts: 1, lockedUntil: null, lastError: err.message })
      .where(and(eq(outbox.id, row.id), eq(outbox.status, "pending")));
    return;
  }
  const tg = err instanceof GrammyError ? err : null;
  const error = (tg ? `${tg.error_code} ${tg.description}` : errorWords(err) || "unknown error").slice(
    0,
    300,
  );

  // 429: wait exactly as long as Telegram says, without using up an attempt.
  if (tg?.error_code === 429) {
    const retryAfter = Number(tg.parameters?.retry_after ?? 5);
    await db
      .update(outbox)
      .set({
        nextAttemptAt: new Date(Date.now() + retryAfter * 1000),
        attempts: sql`${outbox.attempts} - 1`,
        lockedUntil: null,
        lastError: error,
      })
      // Only while still pending: a message stopped on purpose during the send (a removed team
      // member, an unfollower) keeps its reason, so it can never be listed or retried.
      .where(and(eq(outbox.id, row.id), eq(outbox.status, "pending")));
    return;
  }
  // 403: the person blocked the bot (or never started it). Stop; retrying can't help.
  // 400 "chat not found" is the same for us.
  const final = tg?.error_code === 403 || (tg?.error_code === 400 && /chat not found/i.test(tg.description));
  if (final) await setCanMessage(row.chatId, false);
  const dead = final || row.attempts >= MAX_ATTEMPTS;
  const backoffSeconds = Math.min(30 * 2 ** (row.attempts - 1), 3600);
  await db
    .update(outbox)
    .set(
      dead
        ? { status: "dead", lockedUntil: null, lastError: error }
        : {
            nextAttemptAt: new Date(Date.now() + backoffSeconds * 1000),
            lockedUntil: null,
            lastError: error,
          },
    )
    .where(and(eq(outbox.id, row.id), eq(outbox.status, "pending")));
  // Blocked or unknown people are normal. A message given up after all its tries is not: alert.
  if (dead && !final)
    log.error("bot message failed for good", { id: row.id, attempts: row.attempts, err: error });
  else if (!final) log.warn("bot message failed", { id: row.id, attempts: row.attempts, error });
}

/** Runs one batch of due jobs. */
export async function runJobs(limit = 20): Promise<number> {
  const rows = await claimJobs(limit);
  for (const job of rows) {
    try {
      await runJob(job);
      await db
        .update(jobs)
        .set({ status: "done", doneAt: new Date(), lockedUntil: null })
        .where(eq(jobs.id, job.id));
    } catch (err) {
      const failed = job.attempts >= 5;
      await db
        .update(jobs)
        .set({
          status: failed ? "failed" : "pending",
          runAt: new Date(Date.now() + 60_000 * job.attempts),
          lockedUntil: null,
          lastError: (errorWords(err) || "unknown error").slice(0, 300),
        })
        .where(eq(jobs.id, job.id));
      // One failed try is retried; only the last one is an alert.
      (failed ? log.error : log.warn)("job failed", {
        id: job.id,
        kind: job.kind,
        attempts: job.attempts,
        err,
      });
    }
  }
  return rows.length;
}

/** Cancels an order nobody confirmed in time. Safe to repeat: true only when it cancelled it now. */
async function autoCancel(shopId: ShopId, orderId: number): Promise<boolean> {
  const [order] = await db
    .select({ status: orders.status })
    .from(orders)
    .where(inShop(orders.shopId, shopId, eq(orders.id, orderId)));
  if (!order || order.status !== "new") return false;
  const shop = await shopById(shopId);
  try {
    await changeStatus(shop, shopId, orderId, "cancelled", { kind: "system" }, { reason: "not_confirmed" });
  } catch (err) {
    // Staff confirmed it in the same moment: nothing to cancel.
    if (err instanceof ApiError && err.code === "invalid_transition") return false;
    throw err;
  }
  return true;
}

/**
 * A safety net under the two order jobs: a new order whose stock hold ran out, or that nobody
 * confirmed in time, is released or cancelled even if its job was lost or skipped. It waits 30
 * minutes past the time so the job itself goes first; both steps are safe to repeat.
 */
export async function overdueOrders(limit = 200): Promise<{ released: number; cancelled: number }> {
  const held = await db.execute<{ shop_id: number; id: number }>(sql`
    select shop_id, id from orders
    where status = 'new' and stock_state = 'held' and hold_expires_at < now() - interval '30 minutes'
    order by hold_expires_at limit ${limit}`);
  let released = 0;
  // One order that fails is logged and skipped, so it never holds up the others.
  const each = async (
    o: { shop_id: number; id: number },
    step: (s: ShopId, id: number) => Promise<boolean>,
  ) => {
    try {
      return await step(trustedShopId(o.shop_id), o.id);
    } catch (err) {
      log.warn("overdue order failed", { orderId: o.id, err });
      return false;
    }
  };
  for (const o of held) if (await each(o, releaseHold)) released++;
  const late = await db.execute<{ shop_id: number; id: number }>(sql`
    select shop_id, id from orders
    where status = 'new'
      and created_at < now() - make_interval(hours => ${RULES.autoCancelAfterHours}) - interval '30 minutes'
    order by created_at limit ${limit}`);
  let cancelled = 0;
  for (const o of late) if (await each(o, autoCancel)) cancelled++;
  return { released, cancelled };
}

async function runJob(job: JobRow) {
  const shopId = trustedShopId(Number(job.payload.shopId));
  const orderId = Number(job.payload.orderId);
  switch (job.kind) {
    case "order.release_hold":
      await releaseHold(shopId, orderId);
      return;
    case "order.remind": {
      const [order] = await db
        .select()
        .from(orders)
        .where(inShop(orders.shopId, shopId, eq(orders.id, orderId)));
      if (!order || order.status !== "new") return;
      if (!(await isOn("order_alerts"))) return;
      const lines = await db
        .select()
        .from(orderItems)
        .where(inShop(orderItems.shopId, shopId, eq(orderItems.orderId, orderId)));
      const shop = await shopById(shopId);
      await db.transaction(async (tx) => {
        for (const staffId of await alertRecipients(shopId, tx)) {
          await queueMessage(
            tx,
            msg.staffReminder(staffId, shopInfo(shop), orderInfo(order, lines), String(job.payload.step)),
          );
        }
      });
      return;
    }
    case "order.auto_cancel":
      await autoCancel(shopId, orderId);
      return;
    case "review.ask":
      await askForReview(shopId, orderId);
      return;
    default:
      throw new Error(`unknown job kind ${job.kind}`);
  }
}

let lastRoundAt: number | null = null;

/** Seconds since the runner last finished a round (null: not running in this copy). */
export function runnerSecondsAgo(): number | null {
  return lastRoundAt === null ? null : Math.round((Date.now() - lastRoundAt) / 1000);
}

/**
 * Messages or jobs more than 10 minutes late mean Telegram is refusing us or the runner is stuck:
 * tell the alert list, at most once an hour (R7).
 */
export async function watchBacklog(): Promise<{ messages: number; jobs: number }> {
  const [r] = await db.execute<{ messages: number; jobs: number }>(sql`
    select
      (select count(*) from outbox where status = 'pending' and next_attempt_at < now() - interval '10 minutes'
        and (dedupe_key is null or dedupe_key !~ '^(f[0-9]+|many):'))::int as messages,
      (select count(*) from jobs where status = 'pending' and run_at < now() - interval '10 minutes')::int as jobs`);
  const late = { messages: Number(r?.messages ?? 0), jobs: Number(r?.jobs ?? 0) };
  if (late.messages >= BACKLOG_ALERT || late.jobs >= BACKLOG_ALERT)
    await alert(
      "watch:backlog",
      `${late.messages} bot messages and ${late.jobs} timed jobs are more than 10 minutes late. Telegram may be refusing the bot, or the job runner is stuck.`,
      { windowMs: 60 * 60_000 },
    );
  return late;
}
const BACKLOG_ALERT = 50;

/** Starts the loop. Returns a stop function that waits for the current round to finish. */
export function startRunner(api: Api | null, everyMs = 2000): () => Promise<void> {
  let stopped = false;
  let current: Promise<void> = Promise.resolve();
  let lastCleanup = 0;
  let cleaning: Promise<void> | null = null;
  let lastBilling = 0;
  let billing: Promise<void> | null = null;
  let lastAds = 0;
  let adsTurn: Promise<void> | null = null;
  let lastAlerts = 0;
  let alerting: Promise<void> | null = null;
  let lastSummary = 0;
  let summing: Promise<void> | null = null;
  let lastResume = 0;
  let lastOverdue = 0;
  let overdue: Promise<void> | null = null;
  let resuming: Promise<void> | null = null;
  let lastWatch = 0;
  let lastFollow = 0;
  let following: Promise<void> | null = null;
  let posting: Promise<void> | null = null;
  let lastChannels = 0;
  let verifying: Promise<void> | null = null;
  let lastVerify = 0;
  let lastBackup = 0;
  let backingUp: Promise<void> | null = null;
  let lastFind = 0;
  let finding: Promise<void> | null = null;
  let lastPosts = 0;
  let reading: Promise<void> | null = null;
  let lastLooks = 0;
  let looking: Promise<void> | null = null;
  let lastMarket = 0;
  let marketing: Promise<void> | null = null;
  const tick = async () => {
    try {
      await runJobs();
      // Keep sending while there is a backlog, but end the round after about 10 seconds so
      // timed jobs (reminders, holds running out) never wait behind a long message queue.
      const until = Date.now() + 10_000;
      while (!stopped && Date.now() < until && (await sendOutbox(api)) > 0) {
        // next batch
      }
      // Housekeeping runs beside the rounds, never inside one, so alerts and reminders never
      // wait for it. Every 10 minutes a copy asks for the hour's turn; one copy gets it.
      if (!stopped && !cleaning && Date.now() - lastCleanup > 10 * 60_000) {
        lastCleanup = Date.now();
        cleaning = cleanup(() => stopped).finally(() => {
          cleaning = null;
        });
      }
      // Orders whose hold or confirm time passed without their job (lost or skipped jobs).
      if (!stopped && !overdue && Date.now() - lastOverdue > 10 * 60_000) {
        lastOverdue = Date.now();
        overdue = overdueOrders()
          .then(
            (n) => {
              if (n.released || n.cancelled) log.info("overdue orders handled", n);
            },
            (err: unknown) => log.warn("overdue orders failed", { err }),
          )
          .finally(() => {
            overdue = null;
          });
      }
      // Groups and auctions that ended, deals that start, and the rest of the marketplace round.
      if (!stopped && !marketing && Date.now() - lastMarket > 10_000) {
        lastMarket = Date.now();
        marketing = marketSweep(() => stopped).finally(() => {
          marketing = null;
        });
      }
      // Owners' own pauses ("closed until …") that have reached their date open again.
      if (!stopped && !resuming && Date.now() - lastResume > 60_000) {
        lastResume = Date.now();
        resuming = pauseSweep()
          .then(
            (n) => {
              if (n) log.info("shops reopened after their pause", { n });
            },
            (err: unknown) => log.warn("pause sweep failed", { err }),
          )
          .finally(() => {
            resuming = null;
          });
      }
      // Owners' money: this month's rent and other repeating expenses, and the evening and weekly
      // summaries. Every copy may run it: each is made or sent once by its key.
      if (!stopped && !summing && Date.now() - lastSummary > 5 * 60_000) {
        lastSummary = Date.now();
        summing = repeatSweep()
          .then(async (made) => {
            const sent = await summarySweep(new Date(), () => stopped);
            if (made || sent) log.info("owner money sweep", { made, sent });
          })
          .catch((err: unknown) => log.warn("owner money sweep failed", { err }))
          .finally(() => {
            summing = null;
          });
      }
      // Paid time (paywall): reminders before a plan ends, and the pause after the grace days.
      // Every copy may run it: reminders are sent once by their keys, a pause is checked under a lock.
      if (!stopped && !billing && Date.now() - lastBilling > 5 * 60_000) {
        lastBilling = Date.now();
        billing = billingSweep()
          .then(
            (r) => {
              if (r.paused || r.reminded) log.info("billing sweep", r);
            },
            (err: unknown) => log.warn("billing sweep failed", { err }),
          )
          .finally(() => {
            billing = null;
          });
      }
      // Ads: an owner hears when a booked ad starts and how an ad did when it ends, within a
      // minute. Every copy may run it: each message is sent once by its key.
      if (!stopped && !adsTurn && Date.now() - lastAds > 60_000) {
        lastAds = Date.now();
        adsTurn = adSweep()
          .then(
            (r) => {
              if (r.told || r.started) log.info("ad sweep", r);
            },
            (err: unknown) => log.warn("ad sweep failed", { err }),
          )
          .finally(() => {
            adsTurn = null;
          });
      }
      // Item alerts: what changed for buyers' saved searches, and the messages owed. One copy at a
      // time takes the turn (a lease in platform_settings), so a match is never told twice.
      if (!stopped && !alerting && Date.now() - lastAlerts > 2 * 60_000) {
        lastAlerts = Date.now();
        alerting = alertSweep(() => stopped)
          .then(
            (r) => {
              if (r && (r.matched || r.sent || r.asked || r.removed)) log.info("alert sweep", r);
            },
            (err: unknown) => log.warn("alert sweep failed", { err }),
          )
          .finally(() => {
            alerting = null;
          });
      }
      // Followed shops: "open again" notices, and the day's news after 18:00 (one copy at a time).
      if (!stopped && !following && Date.now() - lastFollow > 2 * 60_000) {
        lastFollow = Date.now();
        following = followSweep(() => stopped)
          .then(
            (r) => {
              if (r && (r.reopened || r.sent)) log.info("follow sweep", r);
            },
            (err: unknown) => log.warn("follow sweep failed", { err }),
          )
          .finally(() => {
            following = null;
          });
      }
      // The shops' own channels and groups: what they post by themselves (one copy at a time).
      if (!stopped && !posting && Date.now() - lastChannels > 2 * 60_000) {
        lastChannels = Date.now();
        posting = channelSweep(telegramOnline ? api : null, () => stopped)
          .then(
            (r) => {
              if (r && (r.made || r.changed)) log.info("channel sweep", r);
            },
            (err: unknown) => log.warn("channel sweep failed", { err }),
          )
          .finally(() => {
            posting = null;
          });
      }
      // Verified badge: the monthly check, from 09:00 Addis time on the 1st (shops locked one at a time).
      if (!stopped && !verifying && Date.now() - lastVerify > 10 * 60_000) {
        lastVerify = Date.now();
        verifying = verifySweep(() => stopped)
          .then(
            (r) => {
              if (r && r.checked) log.info("verify check", r);
            },
            (err: unknown) => log.warn("verify check failed", { err }),
          )
          .finally(() => {
            verifying = null;
          });
      }
      // The search: items whose words, price, stock or shop changed since the last look (one copy at
      // a time). A product saved in the app is there at once (reindex); this covers everything else.
      if (!stopped && !finding && Date.now() - lastFind > 20_000) {
        lastFind = Date.now();
        finding = findSweep(() => stopped)
          .then(
            (read) => {
              if (read && read > 50) log.info("search sweep", { read });
            },
            (err: unknown) => log.warn("search sweep failed", { err }),
          )
          .finally(() => {
            finding = null;
          });
      }
      // Posts sent to the bot, or new in a connected channel, become items (services/posts.ts).
      if (!stopped && !reading && api && telegramOnline && Date.now() - lastPosts > 3_000) {
        lastPosts = Date.now();
        const from = api;
        reading = postSweep(
          { photo: (fileId) => photoFromTelegram(from, fileId), save: savePhoto },
          () => stopped,
        )
          .then(
            (read) => {
              if (read) log.info("posts read", { read });
            },
            (err: unknown) => log.warn("post sweep failed", { err }),
          )
          .finally(() => {
            reading = null;
          });
      }
      // What the shops' photos look like, only while "Search with a photo" is on (services/photo-search.ts).
      if (!stopped && !looking && Date.now() - lastLooks > 10_000) {
        lastLooks = Date.now();
        looking = photoSweep(() => stopped)
          .then(
            (read) => {
              if (read) log.info("shop photos read for the photo search", { read });
            },
            (err: unknown) => log.warn("photo sweep failed", { err }),
          )
          .finally(() => {
            looking = null;
          });
      }
      // The daily backup (R7) runs beside the rounds too; one copy a day gets the turn.
      if (!stopped && !backingUp && Date.now() - lastBackup > 10 * 60_000) {
        lastBackup = Date.now();
        backingUp = maybeBackup().finally(() => {
          backingUp = null;
        });
      }
      if (!stopped && Date.now() - lastWatch > 5 * 60_000) {
        lastWatch = Date.now();
        void watchBacklog().catch((err: unknown) => log.warn("backlog watch failed", { err }));
      }
    } catch (err) {
      log.error("runner round failed", { err });
    }
    lastRoundAt = Date.now();
  };
  const loop = async () => {
    while (!stopped) {
      current = tick();
      await current;
      await sleep(everyMs);
    }
  };
  void loop();
  return async () => {
    stopped = true;
    await current;
    await cleaning;
    await billing;
    await adsTurn;
    await alerting;
    await resuming;
    await overdue;
    await following;
    await posting;
    await verifying;
    await finding;
    await marketing;
    await reading;
    await looking;
    stopModel();
  };
}
