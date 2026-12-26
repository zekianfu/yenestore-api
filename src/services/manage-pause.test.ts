import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, outbox, shopMembers, shops } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { setShopStatus } from "./admin-shops";
import { pauseSweep } from "./manage-pause";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const post = (path: string, user: User, data?: unknown) =>
  call(path, user, { method: "POST", ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
// Test responses are read loosely; the assertions check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let owner: User, manager: User, buyer: User, admin: User;
let S: TestShop;

const shopRow = async () => (await db.select().from(shops).where(eq(shops.id, S.shopId)))[0]!;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

beforeEach(async () => {
  await resetDb();
  [owner, manager, buyer, admin] = await Promise.all([
    makeUser(),
    makeUser(),
    makeUser({ phone: "+251911000077" }),
    makeUser(),
  ]);
  S = await makeShop("bole", owner!, [{ name: "Phone", priceSantim: 100_000, stock: 5 }]);
  await db.insert(shopMembers).values({ shopId: S.shopId, userId: manager!.id, role: "manager" });
});

describe("the owner's own pause", () => {
  it("pauses an open shop until a date; buyers see it closed and can't order", async () => {
    const until = inDays(3);
    const res = await post("/v1/manage/bole/pause", owner, { until });
    expect(res.status).toBe(200);
    const v = await json(res);
    expect(v).toMatchObject({ status: "paused", by: "owner", canPause: true, canResume: true });
    expect(new Date(v.until).toISOString()).toBe(until);

    const row = await shopRow();
    expect(row).toMatchObject({ status: "paused", statusBy: "owner", statusNote: null });
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "shop.pause"));
    expect(audit).toMatchObject({ actorUserId: owner.id, data: { until } });

    // Still visible, with the date, and an order is refused.
    const page = await json(call("/v1/shops/bole", buyer));
    expect(page.shop).toMatchObject({ status: "paused" });
    expect(new Date(page.shop.pausedUntil).toISOString()).toBe(until);
    const order = await post("/v1/shops/bole/orders", buyer, {
      items: [{ variantId: S.variants[0], qty: 1, priceSantim: 100_000 }],
      fulfilment: "pickup",
    });
    expect(order.status).toBe(409);
    expect((await json(order)).error.code).toBe("shop_closed");
  });

  it("without a date it lasts until the owner opens again; opening twice does nothing", async () => {
    expect((await json(post("/v1/manage/bole/pause", owner, { until: null }))).until).toBeNull();
    expect(await pauseSweep()).toBe(0);
    expect((await shopRow()).status).toBe("paused");

    const v = await json(post("/v1/manage/bole/resume", owner));
    expect(v).toMatchObject({ status: "open", by: null, until: null, canPause: true, canResume: false });
    expect((await post("/v1/manage/bole/resume", owner)).status).toBe(200);
    const resumes = await db.select().from(auditLog).where(eq(auditLog.action, "shop.resume"));
    expect(resumes).toHaveLength(1);
    expect(await shopRow()).toMatchObject({ status: "open", statusBy: null, pausedUntil: null });
  });

  it("the date can be changed while paused", async () => {
    await post("/v1/manage/bole/pause", owner, { until: inDays(2) });
    const later = inDays(9);
    const v = await json(post("/v1/manage/bole/pause", owner, { until: later }));
    expect(new Date(v.until).toISOString()).toBe(later);
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, "shop.pause"));
    expect(rows.map((r) => (r.data as { changed?: boolean }).changed ?? false).sort()).toEqual([false, true]);
  });

  it("refuses a date in the past, too soon, too far, or not a date", async () => {
    for (const until of [inDays(-1), new Date(Date.now() + 60_000).toISOString(), inDays(91), "soon"]) {
      const res = await post("/v1/manage/bole/pause", owner, { until });
      expect(res.status, until).toBe(422);
      expect((await json(res)).error.fields.until).toBeTruthy();
    }
    expect((await shopRow()).status).toBe("open");
  });

  it("only the owner can pause or open; any member can read the state", async () => {
    expect((await post("/v1/manage/bole/pause", manager, { until: null })).status).toBe(403);
    expect((await post("/v1/manage/bole/pause", buyer, { until: null })).status).toBe(403);
    await post("/v1/manage/bole/pause", owner, { until: null });
    expect((await post("/v1/manage/bole/resume", manager)).status).toBe(403);
    expect(await json(call("/v1/manage/bole/pause", manager))).toMatchObject({
      status: "paused",
      by: "owner",
    });
    expect((await call("/v1/manage/bole/pause", buyer)).status).toBe(403);
  });

  it("can't pause a shop still in setup, and can't open one Yene Store or billing paused", async () => {
    await db.update(shops).set({ status: "setup" }).where(eq(shops.id, S.shopId));
    expect((await post("/v1/manage/bole/pause", owner, { until: null })).status).toBe(409);

    await db.update(shops).set({ status: "open" }).where(eq(shops.id, S.shopId));
    await setShopStatus(S.shopId, admin.id, "pause", "Selling fakes, under review");
    const view = await json(call("/v1/manage/bole/pause", owner));
    expect(view).toMatchObject({
      status: "paused",
      by: "platform",
      until: null,
      canPause: false,
      canResume: false,
    });
    expect((await post("/v1/manage/bole/resume", owner)).status).toBe(409);
    expect((await post("/v1/manage/bole/pause", owner, { until: null })).status).toBe(409);
    expect(await shopRow()).toMatchObject({ status: "paused", statusBy: "platform" });

    await db
      .update(shops)
      .set({ statusBy: "billing", statusNote: "Your plan has ended" })
      .where(eq(shops.id, S.shopId));
    const res = await post("/v1/manage/bole/resume", owner);
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toMatch(/plan has ended/);
  });
});

describe("pauseSweep: a pause that reached its date opens by itself", () => {
  const backdate = () =>
    db
      .update(shops)
      .set({ pausedUntil: sql`now() - interval '1 minute'` })
      .where(eq(shops.id, S.shopId));

  it("opens the shop, records it, and tells each owner once", async () => {
    await post("/v1/manage/bole/pause", owner, { until: inDays(1) });
    expect(await pauseSweep()).toBe(0); // Not yet.
    await backdate();
    expect(await pauseSweep()).toBe(1);
    expect(await pauseSweep()).toBe(0);

    expect(await shopRow()).toMatchObject({ status: "open", statusBy: null, pausedUntil: null });
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "shop.resume"));
    expect(audit).toMatchObject({ actorUserId: null, data: { auto: true } });
    const msgs = await db.select().from(outbox).where(eq(outbox.chatId, owner.id));
    expect(msgs).toHaveLength(1);
    expect(JSON.stringify(msgs[0]!.payload)).toMatch(/open again/);
    expect(await db.select().from(outbox).where(eq(outbox.chatId, manager.id))).toHaveLength(0);

    // Buyers can order again.
    const order = await post("/v1/shops/bole/orders", buyer, {
      items: [{ variantId: S.variants[0], qty: 1, priceSantim: 100_000 }],
      fulfilment: "pickup",
    });
    expect(order.status).toBe(201);
  });

  it("never opens a shop paused by Yene Store or for billing, even with a past date", async () => {
    for (const by of ["platform", "billing"] as const) {
      await db
        .update(shops)
        .set({ status: "paused", statusBy: by, pausedUntil: sql`now() - interval '1 day'` })
        .where(eq(shops.id, S.shopId));
      expect(await pauseSweep()).toBe(0);
      expect(await shopRow()).toMatchObject({ status: "paused", statusBy: by });
    }
  });

  it("a shop closed by Yene Store during the owner's pause stays closed past the date", async () => {
    await post("/v1/manage/bole/pause", owner, { until: inDays(1) });
    await setShopStatus(S.shopId, admin.id, "close", "Closed while we check a complaint");
    await db
      .update(shops)
      .set({ pausedUntil: sql`now() - interval '1 minute'` })
      .where(eq(shops.id, S.shopId));
    expect(await pauseSweep()).toBe(0);
    expect((await shopRow()).status).toBe("closed");
  });
});
