import { desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, orders, outbox, platformStaff, shopCodes, shops } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder } from "./orders";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const status = (
  shopId: number,
  user: User,
  action: string,
  note: string | null = "Many buyer complaints this week.",
) =>
  call(`/v1/admin/shops/${shopId}/status`, user, { method: "POST", body: JSON.stringify({ action, note }) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let admin: User, reviewer: User, support: User, owner: User, buyer: User, nobody: User;
let A: TestShop, B: TestShop;

beforeEach(async () => {
  await resetDb();
  [admin, reviewer, support, owner, buyer, nobody] = await Promise.all([
    makeUser({ name: "Zeki" }),
    makeUser(),
    makeUser(),
    makeUser({ name: "Kidus" }),
    makeUser(),
    makeUser(),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
  A = await makeShop("bole-mobile", owner!, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }], {
    name: "Bole Mobile",
    phone: "+251911223344",
    openedAt: new Date(),
  });
  B = await makeShop("kidus", owner!, [], { name: "Kidus 100%", status: "setup" });
});

describe("who can see and change", () => {
  it("lets every staff role look, and only the super admin change", async () => {
    for (const path of ["/v1/admin/dashboard", "/v1/admin/shops", `/v1/admin/shops/${A.shopId}`]) {
      expect((await call(path, nobody)).status, path).toBe(403);
      expect((await call(path, owner)).status, path).toBe(403);
      for (const u of [admin, reviewer, support]) expect((await call(path, u)).status, path).toBe(200);
    }
    expect((await status(A.shopId, support, "pause")).status).toBe(403);
    expect((await status(A.shopId, reviewer, "pause")).status).toBe(403);
    expect((await status(A.shopId, owner, "pause")).status).toBe(403);
    expect((await db.select().from(shops).where(eq(shops.id, A.shopId)))[0]!.status).toBe("open");
  });

  it("shows support staff phone numbers in part only", async () => {
    const full = await json(call(`/v1/admin/shops/${A.shopId}`, admin));
    expect(full.phone).toBe("+251911223344");
    expect(full.owner.phone).toBe(owner.phone);
    expect(full.canChange).toBe(true);
    const part = await json(call(`/v1/admin/shops/${A.shopId}`, support));
    expect(part.phone).toBe("+251 9•• ••• •44");
    expect(part.owner.phone).not.toBe(owner.phone);
    expect(part.owner.phone).toContain("••");
    expect(part.canChange).toBe(false);
  });

  it("answers 404 for a shop that doesn't exist", async () => {
    expect((await call("/v1/admin/shops/999999", admin)).status).toBe(404);
    expect((await call("/v1/admin/shops/abc", admin)).status).toBe(404);
  });
});

describe("dashboard and lists", () => {
  it("counts today's orders, delivered sales and shops", async () => {
    const o1 = await placeOrder(A.shop, A.shopId, buyer, {
      items: [{ variantId: A.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });
    await placeOrder(A.shop, A.shopId, admin, {
      items: [{ variantId: A.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });
    await changeStatus(A.shop, A.shopId, o1.id, "confirmed", { kind: "staff", userId: owner.id });
    await changeStatus(A.shop, A.shopId, o1.id, "ready_for_pickup", { kind: "staff", userId: owner.id });
    await changeStatus(A.shop, A.shopId, o1.id, "delivered", { kind: "staff", userId: owner.id });
    const d = await json(call("/v1/admin/dashboard", admin));
    expect(d.today.orders).toBe(2);
    expect(d.today.salesSantim).toBe(6_500_000);
    expect(d.month.salesSantim).toBe(6_500_000);
    expect(d.ordersWaiting).toBe(1);
    expect(d.shops).toEqual({ setup: 1, open: 1, paused: 0, closed: 0 });
    expect(d.today.newPeople).toBe(6);
  });

  it("filters shops by status and finds them by name or link", async () => {
    const all = await json(call("/v1/admin/shops", admin));
    expect(all.shops.map((s: { code: string }) => s.code).sort()).toEqual(["bole-mobile", "kidus"]);
    const setup = await json(call("/v1/admin/shops?status=setup", admin));
    expect(setup.shops.map((s: { code: string }) => s.code)).toEqual(["kidus"]);
    expect((await json(call("/v1/admin/shops?q=BOLE", admin))).shops).toHaveLength(1);
    // % and _ typed in the search are plain letters, not wildcards.
    expect(
      (await json(call("/v1/admin/shops?q=%25", admin))).shops.map((s: { code: string }) => s.code),
    ).toEqual(["kidus"]);
    expect((await json(call("/v1/admin/shops?q=_", admin))).shops).toHaveLength(0);
  });
});

describe("pausing, closing and reopening", () => {
  it("pauses with a reason, tells the owner, stops orders, and reopens", async () => {
    expect((await status(A.shopId, admin, "pause", null)).status).toBe(422);
    expect((await status(A.shopId, admin, "pause", "bad")).status).toBe(422);
    const res = await status(A.shopId, admin, "pause");
    expect(res.status).toBe(200);
    expect((await json(res)).status).toBe("paused");
    const [s] = await db.select().from(shops).where(eq(shops.id, A.shopId));
    expect(s).toMatchObject({
      status: "paused",
      statusBy: "platform",
      statusNote: "Many buyer complaints this week.",
    });

    const told = await db.select().from(outbox).where(eq(outbox.chatId, owner.id));
    expect(String(told.at(-1)!.payload.text)).toContain("paused Bole Mobile");
    expect(String(told.at(-1)!.payload.text)).toContain("Many buyer complaints");

    // Buyers still see it as closed, but can't order.
    expect((await call("/v1/shops/bole-mobile", buyer)).status).toBe(200);
    await expect(
      placeOrder(s!, A.shopId, buyer, {
        items: [{ variantId: A.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
        fulfilment: "pickup",
      }),
    ).rejects.toMatchObject({ code: "shop_closed" });

    expect((await status(A.shopId, admin, "pause")).status).toBe(409);
    const back = await status(A.shopId, admin, "reopen", null);
    expect((await json(back)).status).toBe("open");
    expect((await db.select().from(shops).where(eq(shops.id, A.shopId)))[0]).toMatchObject({
      statusBy: null,
      statusNote: null,
    });
    const audits = (await db.select().from(auditLog).where(eq(auditLog.shopId, A.shopId))).map(
      (a) => a.action,
    );
    expect(audits).toEqual(expect.arrayContaining(["platform.shop_pause", "platform.shop_reopen"]));
  });

  it("closes a shop out of sight; a shop never opened goes back to setup", async () => {
    expect((await status(B.shopId, admin, "close")).status).toBe(200);
    expect((await call("/v1/shops/kidus", buyer)).status).toBe(404);
    // The owner can't open it while it is closed.
    expect((await call("/v1/manage/kidus/open", owner, { method: "POST" })).status).toBe(409);
    expect((await db.select().from(shops).where(eq(shops.id, B.shopId)))[0]!.status).toBe("closed");
    expect((await json(status(B.shopId, admin, "reopen", null))).status).toBe("setup");
  });

  it("doesn't undo a pause the owner made", async () => {
    await db.update(shops).set({ status: "paused", statusBy: "owner" }).where(eq(shops.id, A.shopId));
    expect((await status(A.shopId, admin, "reopen", null)).status).toBe(409);
  });

  it("gives an owner's pause back after Yene Store closes and reopens the shop", async () => {
    const until = new Date(Date.now() + 5 * 86_400_000);
    await db
      .update(shops)
      .set({ status: "paused", statusBy: "owner", statusNote: "Holiday", pausedUntil: until })
      .where(eq(shops.id, A.shopId));
    expect((await status(A.shopId, admin, "close")).status).toBe(200);
    expect((await db.select().from(shops).where(eq(shops.id, A.shopId)))[0]).toMatchObject({
      status: "closed",
      statusBy: "platform",
    });
    expect((await status(A.shopId, admin, "reopen", null)).status).toBe(200);
    const [s] = await db.select().from(shops).where(eq(shops.id, A.shopId));
    expect(s).toMatchObject({ status: "paused", statusBy: "owner", statusNote: "Holiday" });
    expect(s!.pausedUntil!.toISOString()).toBe(until.toISOString());
    // Staff still can't undo it.
    expect((await status(A.shopId, admin, "reopen", null)).status).toBe(409);
    const [last] = await db.select().from(outbox).orderBy(desc(outbox.id)).limit(1);
    expect(JSON.stringify(last!.payload)).toContain("stays paused");
  });

  it("simply reopens when the owner's own pause has already ended", async () => {
    await db
      .update(shops)
      .set({
        status: "paused",
        statusBy: "owner",
        statusNote: "Holiday",
        pausedUntil: new Date(Date.now() + 1000),
      })
      .where(eq(shops.id, A.shopId));
    await status(A.shopId, admin, "close");
    await new Promise((r) => setTimeout(r, 1100));
    expect((await status(A.shopId, admin, "reopen", null)).status).toBe(200);
    expect((await db.select().from(shops).where(eq(shops.id, A.shopId)))[0]).toMatchObject({
      status: "open",
      statusBy: null,
    });
  });

  it("refuses an order that waited while the shop was closed", async () => {
    const stale = A.shop; // loaded before the close, as a request in flight would have it
    await status(A.shopId, admin, "close");
    await expect(
      placeOrder(stale, A.shopId, buyer, {
        items: [{ variantId: A.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
        fulfilment: "pickup",
      }),
    ).rejects.toMatchObject({ status: 409, code: "shop_closed" });
    expect(await db.select().from(orders).where(eq(orders.shopId, A.shopId))).toHaveLength(0);
  });

  it("finds a shop by a link it had before", async () => {
    await db.insert(shopCodes).values({ code: "bole-phones", shopId: A.shopId });
    expect(
      (await json(call("/v1/admin/shops?q=bole-phones", admin))).shops.map((s: { code: string }) => s.code),
    ).toEqual(["bole-mobile"]);
  });

  it("changes a shop once when pressed twice at the same moment", async () => {
    const results = await Promise.all([status(A.shopId, admin, "pause"), status(A.shopId, admin, "pause")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const pauses = (await db.select().from(auditLog).where(eq(auditLog.action, "platform.shop_pause")))
      .length;
    expect(pauses).toBe(1);
  });

  it("leaves the shop's orders to its team while paused", async () => {
    const o = await placeOrder(A.shop, A.shopId, buyer, {
      items: [{ variantId: A.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });
    await status(A.shopId, admin, "pause");
    await changeStatus(A.shop, A.shopId, o.id, "confirmed", { kind: "staff", userId: owner.id });
    expect((await db.select().from(orders).where(eq(orders.id, o.id)))[0]!.status).toBe("confirmed");
  });
});
