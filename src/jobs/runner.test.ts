import { eq, sql } from "drizzle-orm";
import { GrammyError, type Api } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db";
import { featureSwitches, jobs, outbox } from "../db/schema";
import { clearSwitchCache } from "../services/switches";
import { makeUser, resetDb } from "../test/fixtures";
import { getUser } from "../services/users";
import { alert } from "../lib/alerts";
import { runJobs, sendOutbox, watchBacklog } from "./runner";

// The runner sends only when the bot is online; the test token is offline, so pretend it isn't.
vi.mock("../env", async (load) => ({ ...(await load<typeof import("../env")>()), telegramOnline: true }));
vi.mock("../lib/alerts", async (load) => ({
  ...(await load<typeof import("../lib/alerts")>()),
  alert: vi.fn(async () => true),
}));

beforeEach(resetDb);

const tgError = (code: number, description: string, parameters: Record<string, unknown> = {}) =>
  new GrammyError("Call failed", { ok: false, error_code: code, description, parameters }, "sendMessage", {});

/** A pretend Telegram that records every message and can be told to fail. */
function fakeApi(fail?: (chatId: number) => Error | undefined) {
  const sent: Array<{ chatId: number; text: string }> = [];
  const api = {
    sendMessage: vi.fn(async (chatId: number, text: string) => {
      const err = fail?.(chatId);
      if (err) throw err;
      sent.push({ chatId, text });
      return {};
    }),
  } as unknown as Api;
  return { api, sent };
}

async function queue(chatId: number, extra: Partial<typeof outbox.$inferInsert> = {}) {
  const [row] = await db
    .insert(outbox)
    .values({ chatId, method: "sendMessage", payload: { text: `hi ${chatId}` }, ...extra })
    .returning();
  return row!;
}
const rowOf = async (id: number) => (await db.select().from(outbox).where(eq(outbox.id, id)))[0]!;

describe("bot messages", () => {
  it("sends each message once, even when the runner runs again", async () => {
    const r = await queue(1);
    const { api, sent } = fakeApi();
    await sendOutbox(api);
    await sendOutbox(api);
    expect(sent).toEqual([{ chatId: 1, text: "hi 1" }]);
    expect(await rowOf(r.id)).toMatchObject({ status: "sent", lockedUntil: null });
  });

  it("someone who blocked the bot (403) or a chat that doesn't exist: stop at once and mark them unreachable", async () => {
    const blocked = await makeUser();
    const gone = await makeUser();
    const a = await queue(blocked.id);
    const b = await queue(gone.id);
    const { api } = fakeApi((chat) =>
      chat === blocked.id
        ? tgError(403, "Forbidden: bot was blocked by the user")
        : tgError(400, "Bad Request: chat not found"),
    );
    await sendOutbox(api);
    expect(await rowOf(a.id)).toMatchObject({ status: "dead", attempts: 1 });
    expect(await rowOf(b.id)).toMatchObject({ status: "dead", attempts: 1 });
    expect((await getUser(blocked.id))!.unreachableAt).not.toBeNull();
    expect((await getUser(gone.id))!.canMessage).toBe(false);
  });

  it("Telegram says 'too many' (429): wait exactly as told, without using up a try", async () => {
    const r = await queue(2);
    const { api } = fakeApi(() => tgError(429, "Too Many Requests", { retry_after: 7 }));
    const before = Date.now();
    await sendOutbox(api);
    const row = await rowOf(r.id);
    expect(row).toMatchObject({ status: "pending", attempts: 0, lockedUntil: null });
    const waitMs = row.nextAttemptAt.getTime() - before;
    expect(waitMs).toBeGreaterThanOrEqual(6_500);
    expect(waitMs).toBeLessThan(9_000);
  });

  it("other errors try again later, longer each time, and give up after 8 tries", async () => {
    const r = await queue(3);
    const late = await queue(4, { attempts: 7 });
    const { api } = fakeApi(() => new Error("network down"));
    const before = Date.now();
    await sendOutbox(api);
    const row = await rowOf(r.id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "Error: network down" });
    expect(row.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(29_000); // 30 s after the first try
    expect(await rowOf(late.id)).toMatchObject({ status: "dead", attempts: 8 });
  });

  it("a message stopped on purpose while it was being sent keeps its reason when the send fails", async () => {
    // The last try: had the failure overwritten the reason, the row would look like a real give-up
    // and could be listed on the failed-work page and sent again to a removed team member.
    const r = await queue(10, { attempts: 7 });
    const api = {
      sendMessage: vi.fn(async () => {
        await db
          .update(outbox)
          .set({ status: "dead", lastError: "removed from the team" })
          .where(eq(outbox.id, r.id));
        throw new Error("network down");
      }),
    } as unknown as Api;
    await sendOutbox(api);
    expect(await rowOf(r.id)).toMatchObject({ status: "dead", lastError: "removed from the team" });
  });

  it("never takes a row another server copy holds, or one already sent or given up", async () => {
    // Margins of minutes: the database clock (Docker) and this clock can differ by seconds.
    const held = await queue(5, { lockedUntil: new Date(Date.now() + 10 * 60_000) });
    const expired = await queue(6, { lockedUntil: new Date(Date.now() - 10 * 60_000), attempts: 1 });
    await queue(7, { status: "sent" });
    await queue(8, { status: "dead" });
    await queue(9, { nextAttemptAt: new Date(Date.now() + 10 * 60_000) });
    const { api, sent } = fakeApi();
    await sendOutbox(api);
    // Only the row whose holder stopped (lease ran out) is taken over.
    expect(sent.map((s) => s.chatId)).toEqual([6]);
    expect(await rowOf(held.id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(await rowOf(expired.id)).toMatchObject({ status: "sent" });
  });

  it("a row another copy has locked right now is skipped, never waited for or sent twice", async () => {
    const r = await queue(30);
    await queue(31);
    let release!: () => void;
    const holding = new Promise<void>((res) => (release = res));
    let locked!: () => void;
    const isLocked = new Promise<void>((res) => (locked = res));
    // Another copy is in the middle of claiming row 30: its row lock is held, its lease not yet written.
    const other = db.transaction(async (tx) => {
      await tx.execute(sql`select id from outbox where id = ${r.id} for update`);
      locked();
      await holding;
    });
    await isLocked;
    const { api, sent } = fakeApi();
    await sendOutbox(api);
    release();
    await other;
    expect(sent.map((s) => s.chatId)).toEqual([31]);
    expect(await rowOf(r.id)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("keeps one second between two messages to the same person", async () => {
    await queue(40);
    await queue(40, { payload: { text: "second" } });
    const times: number[] = [];
    const api = {
      sendMessage: vi.fn(async () => {
        times.push(Date.now());
        return {};
      }),
    } as unknown as Api;
    await sendOutbox(api);
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950);
  });

  it("two server copies sending at the same moment send each message once", async () => {
    for (let chat = 10; chat < 20; chat++) await queue(chat);
    const one = fakeApi();
    const two = fakeApi();
    await Promise.all([sendOutbox(one.api), sendOutbox(two.api)]);
    const all = [...one.sent, ...two.sent].map((s) => s.chatId).sort((a, b) => a - b);
    expect(all).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
});

describe("timed jobs", () => {
  const job = async (extra: Partial<typeof jobs.$inferInsert> = {}) => {
    const [row] = await db
      .insert(jobs)
      .values({ kind: "no.such.kind", runAt: new Date(Date.now() - 10 * 60_000), ...extra })
      .returning();
    return row!;
  };
  const jobOf = async (id: number) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

  it("a job that fails waits longer each time, and is marked failed after 5 tries", async () => {
    const fresh = await job();
    const last = await job({ attempts: 4 });
    const before = Date.now();
    await runJobs();
    const row = await jobOf(fresh.id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lockedUntil: null });
    expect(row.lastError).toMatch(/no\.such\.kind/);
    expect(row.runAt.getTime() - before).toBeGreaterThanOrEqual(59_000); // attempts × 1 minute
    expect(await jobOf(last.id)).toMatchObject({ status: "failed", attempts: 5 });
  });

  it("takes over a job whose server copy stopped, never one still being worked on", async () => {
    const stuck = await job({
      kind: "order.release_hold",
      payload: { shopId: 1, orderId: 1 },
      status: "running",
      lockedUntil: new Date(Date.now() - 10 * 60_000),
    });
    const busy = await job({ status: "running", lockedUntil: new Date(Date.now() + 10 * 60_000) });
    const later = await job({ runAt: new Date(Date.now() + 10 * 60_000) });
    await runJobs();
    expect((await jobOf(stuck.id)).status).toBe("done");
    expect(await jobOf(busy.id)).toMatchObject({ status: "running", attempts: 0 });
    expect(await jobOf(later.id)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("two server copies running jobs at once run each job once", async () => {
    for (let i = 0; i < 10; i++)
      await job({ kind: "order.release_hold", payload: { shopId: 1, orderId: 999 + i } });
    const [a, b] = await Promise.all([runJobs(), runJobs()]);
    expect(a + b).toBe(10);
    const rows = await db.execute<{ attempts: number }>(sql`select attempts from jobs`);
    expect(rows.every((r) => Number(r.attempts) === 1)).toBe(true);
  });

  it("alerts when 50 or more messages are over 10 minutes late, not before (R7)", async () => {
    vi.mocked(alert).mockClear();
    const late = new Date(Date.now() - 20 * 60_000);
    await db.insert(outbox).values(
      Array.from({ length: 49 }, (_, i) => ({
        chatId: 500 + i,
        method: "sendMessage",
        payload: { text: "x" },
        nextAttemptAt: late,
      })),
    );
    expect(await watchBacklog()).toEqual({ messages: 49, jobs: 0 });
    expect(alert).not.toHaveBeenCalled();
    await db
      .insert(outbox)
      .values({ chatId: 999, method: "sendMessage", payload: { text: "x" }, nextAttemptAt: late });
    expect((await watchBacklog()).messages).toBe(50);
    expect(alert).toHaveBeenCalledWith("watch:backlog", expect.stringContaining("50 bot messages"), {
      windowMs: 3_600_000,
    });
  });
});

describe("messages to a shop's followers", () => {
  const followerRow = (i: number) => ({
    chatId: 50_000 + i,
    method: "sendMessage",
    payload: { text: `news ${i}` },
    dedupeKey: `f7:${50_000 + i}:2026-12-26`,
  });

  it("never hold up an order alert: it is sent in the first batch even behind many follower messages", async () => {
    await db.insert(outbox).values(Array.from({ length: 40 }, (_, i) => followerRow(i)));
    const alertRow = await queue(1, { payload: { text: "New order #12" } });
    const { api, sent } = fakeApi();
    await sendOutbox(api, 20);
    expect(sent[0]).toEqual({ chatId: 1, text: "New order #12" });
    expect(await rowOf(alertRow.id)).toMatchObject({ status: "sent" });
    // Follower messages go too, in their own places after it.
    expect(sent.length).toBe(1 + 20);
    expect(sent[1]!.text).toBe("news 0");
  });

  it("queued ones are not sent once following shops is switched off", async () => {
    const [row] = await db.insert(outbox).values(followerRow(1)).returning();
    await db.insert(featureSwitches).values({ key: "follows", enabled: false });
    clearSwitchCache();
    const { api, sent } = fakeApi();
    await sendOutbox(api);
    expect(sent).toEqual([]);
    expect(await rowOf(row!.id)).toMatchObject({ status: "dead" });
    clearSwitchCache();
  });

  it("a post whose photo Telegram refuses still goes, as words", async () => {
    const [row] = await db
      .insert(outbox)
      .values({
        chatId: 60_001,
        method: "sendPhoto",
        payload: { photo: "https://example.test/p.webp", caption: "📣 Bole Mobile\nNew stock" },
        dedupeKey: "f7:60001:2026-12-26",
      })
      .returning();
    const { api, sent } = fakeApi();
    (api as unknown as { sendPhoto: unknown }).sendPhoto = vi.fn(async () => {
      throw tgError(400, "Bad Request: wrong type of the web page content");
    });
    await sendOutbox(api);
    expect(sent).toEqual([{ chatId: 60_001, text: "📣 Bole Mobile\nNew stock" }]);
    expect(await rowOf(row!.id)).toMatchObject({ status: "sent" });
  });
});
