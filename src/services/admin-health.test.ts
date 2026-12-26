import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, jobs, outbox, platformStaff, shopMembers } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb } from "../test/fixtures";
import { about, kindOf } from "./admin-health";
import { placeOrder } from "./orders";
import type { User } from "./users";

const app = createApp();
const call = (path: string, u: User, method = "GET") => app.request(path, { method, headers: bearer(u) });

type Stuck = {
  messageCount: number;
  jobCount: number;
  messages: Array<{ id: number; about: string; error: string } & Record<string, unknown>>;
  jobs: Array<{ id: number; kind: string; error: string }>;
};

let boss: User, support: User, buyer: User;
const ids: Record<string, number> = {};

async function message(key: string, set: Partial<typeof outbox.$inferInsert>) {
  const [row] = await db
    .insert(outbox)
    .values({
      chatId: buyer.id,
      method: "sendMessage",
      payload: { text: "Your order from Hana +251911000099" },
      dedupeKey: key,
      status: "dead",
      attempts: 8,
      lastError: "500 Internal Server Error",
      ...set,
    })
    .returning({ id: outbox.id });
  return row!.id;
}

beforeEach(async () => {
  await resetDb();
  [boss, support, buyer] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  await db.insert(platformStaff).values([
    { userId: boss.id, role: "super_admin" },
    { userId: support.id, role: "support" },
  ]);
  ids.failed = await message("o12:confirmed:buyer", {});
  // Normal stops that must not be listed.
  ids.blocked = await message("o13:confirmed:buyer", {
    lastError: "403 Forbidden: bot was blocked by the user",
  });
  ids.unknown = await message("o14:confirmed:buyer", { lastError: "400 Bad Request: chat not found" });
  ids.unfollowed = await message("f1:daily", { attempts: 0, lastError: "stopped following or muted" });
  ids.deleted = await message("o15:confirmed:buyer", { payload: { text: "(removed)" } });
  ids.sent = await message("o16:confirmed:buyer", { status: "sent", lastError: null });
  ids.old = await message("o17:confirmed:buyer", {});
  await db.execute(sql`update outbox set created_at = now() - interval '8 days' where id = ${ids.old}`);

  const [j] = await db
    .insert(jobs)
    .values({ kind: "order.remind", runAt: new Date(), status: "failed", attempts: 6, lastError: "boom" })
    .returning({ id: jobs.id });
  ids.job = j!.id;
  await db.insert(jobs).values({ kind: "order.remind", runAt: new Date(), status: "pending", attempts: 2 });
});

describe("staff page for messages and jobs that gave up", () => {
  it("lists only real give-ups from the last 7 days, without who or what", async () => {
    const res = await call("/v1/admin/stuck", support);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Stuck;
    expect(body.messageCount).toBe(1);
    expect(body.messages.map((m) => m.id)).toEqual([ids.failed]);
    expect(body.messages[0]!.about).toBe("o12:confirmed");
    expect(JSON.stringify(body)).not.toContain("+251911000099");
    expect(JSON.stringify(body)).not.toContain(String(buyer.id));
    expect(body.jobCount).toBe(1);
    expect(body.jobs.map((j) => [j.id, j.kind, j.error])).toEqual([[ids.job, "order.remind", "boom"]]);

    const dash = (await (await call("/v1/admin/dashboard", support)).json()) as { stuck: number };
    expect(dash.stuck).toBe(2);
    expect((await call("/v1/admin/stuck", buyer)).status).toBe(403);
  });

  it("only a super admin can try again, it is recorded, and only once", async () => {
    expect((await call(`/v1/admin/stuck/messages/${ids.failed}/retry`, support, "POST")).status).toBe(403);
    expect((await call(`/v1/admin/stuck/messages/${ids.failed}/retry`, boss, "POST")).status).toBe(200);
    const [m] = await db.select().from(outbox).where(eq(outbox.id, ids.failed));
    expect([m!.status, m!.attempts, m!.lastError]).toEqual(["pending", 0, null]);
    expect((await call(`/v1/admin/stuck/messages/${ids.failed}/retry`, boss, "POST")).status).toBe(404);

    expect((await call(`/v1/admin/stuck/jobs/${ids.job}/retry`, boss, "POST")).status).toBe(200);
    const [j] = await db.select().from(jobs).where(eq(jobs.id, ids.job));
    expect([j!.status, j!.attempts]).toEqual(["pending", 0]);

    const actions = (await db.select().from(auditLog)).map((a) => [a.action, a.target, a.actorUserId]);
    expect(actions).toEqual(
      expect.arrayContaining([
        ["system.retry_message", `outbox:${ids.failed}`, boss.id],
        ["system.retry_job", `job:${ids.job}`, boss.id],
      ]),
    );
  });

  it("refuses to resend normal stops (blocked bot, deleted account, unfollow) and unlisted old ones", async () => {
    for (const id of [ids.blocked, ids.unknown, ids.unfollowed, ids.deleted, ids.sent, ids.old])
      expect((await call(`/v1/admin/stuck/messages/${id}/retry`, boss, "POST")).status).toBe(404);
    expect((await call(`/v1/admin/stuck/messages/abc/retry`, boss, "POST")).status).toBe(404);
  });

  it("never shows a person's id in what the message was about", () => {
    expect(about("o12:confirmed:buyer")).toBe("o12:confirmed");
    expect(about("f7:50001:daily")).toBe("f7:daily");
    expect(about("bc12:9000001")).toBe("bc12");
    expect(about("report:9000001")).toBe("report");
    expect(about("o12:staff:55:new")).toBe("o12:staff");
    expect(about(null)).toBe("");
    expect(
      [
        "o3:buyer:confirmed",
        "o3:staff:9:new",
        "o3:review_ask",
        "f7:5:2026-12-26",
        "pay2:staff:4",
        "shop5:opened",
        "shop5:kit:9:123",
        "shop5:gift:1700000000:9",
        "shop5:billoff:1:2:9",
        "shop5:paused:1:9",
        "x:1",
        null,
      ].map(kindOf),
    ).toEqual([
      "order_buyer",
      "order_shop",
      "review_ask",
      "follow",
      "payment_staff",
      "share_kit",
      "share_kit",
      "plan",
      "plan",
      "shop",
      "other",
      "other",
    ]);
  });

  it("a failed order alert to someone later removed from the team is not listed or sent again", async () => {
    const owner = await makeUser();
    const manager = await makeUser();
    const shop = await makeShop("bole", owner, [{ name: "Phone", priceSantim: 100_000, stock: 5 }]);
    await db.insert(shopMembers).values({ shopId: shop.shopId, userId: manager.id, role: "manager" });
    const order = await placeOrder(shop.shop, shop.shopId, buyer, {
      items: [{ variantId: shop.variants[0]!, qty: 1, priceSantim: 100_000 }],
      fulfilment: "pickup",
    });
    // The real alert placing the order queued for the manager, failed after every try.
    const [failed] = await db
      .update(outbox)
      .set({ status: "dead", attempts: 8, lastError: "500 Internal Server Error" })
      .where(eq(outbox.dedupeKey, `o${order.id}:staff:${manager.id}:new`))
      .returning({ id: outbox.id });
    const id = failed!.id;
    const listed = async () =>
      ((await (await call("/v1/admin/stuck", boss)).json()) as Stuck).messages.map((m) => m.id);
    expect(await listed()).toContain(id);
    const row = ((await (await call("/v1/admin/stuck", support)).json()) as Stuck).messages.find(
      (m) => m.id === id,
    );
    expect([row?.kind, row?.order]).toEqual(["order_shop", { number: order.number, shop: "bole" }]);

    const removed = await app.request(`/v1/manage/bole/team/members/${manager.id}`, {
      method: "DELETE",
      headers: bearer(owner),
    });
    expect(removed.status).toBe(200);
    expect(await listed()).not.toContain(id);
    expect((await call(`/v1/admin/stuck/messages/${id}/retry`, boss, "POST")).status).toBe(404);
  });
});
