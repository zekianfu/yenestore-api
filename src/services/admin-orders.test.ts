import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, buyerBlocks, orders, platformStaff, users } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder } from "./orders";
import { setVerifiedPhone } from "./users";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const post = (path: string, user: User, data: unknown = {}) =>
  call(path, user, { method: "POST", body: JSON.stringify(data) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let admin: User, reviewer: User, support: User, owner: User, buyer: User, other: User;
let A: TestShop, B: TestShop;

const order = (shop: TestShop, who: User, qty = 1) =>
  placeOrder(shop.shop, shop.shopId, who, {
    items: [{ variantId: shop.variants[0]!, qty, priceSantim: 100_000 }],
    fulfilment: "pickup",
  });

beforeEach(async () => {
  await resetDb();
  [admin, reviewer, support, owner, buyer, other] = await Promise.all([
    makeUser({ name: "Zeki" }),
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser({ name: "Abebe" }),
    makeUser({ name: "Sara" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
  A = await makeShop("bole-mobile", owner!, [{ name: "Phone case", priceSantim: 100_000, stock: 500 }], {
    name: "Bole Mobile",
  });
  B = await makeShop("merkato", owner!, [{ name: "Scarf", priceSantim: 100_000, stock: 50 }], {
    name: "Merkato Style",
  });
});

describe("buyer names for each staff role", () => {
  it("the buyers list and the shops page count each buyer's and shop's own orders", async () => {
    await order(A, buyer);
    await order(A, buyer);
    await order(B, buyer);
    await order(A, other);
    // A Yene Store-wide block on the buyer's phone.
    await db
      .insert(buyerBlocks)
      .values({ shopId: null, userId: null, phone: buyer.phone, reason: "test", createdBy: admin.id });
    const list = (await json(call("/v1/admin/buyers", admin))).buyers as Array<{
      id: number;
      orders: number;
      shops: number;
      blocked: boolean;
    }>;
    const row = (u: User) => list.find((b) => b.id === u.id)!;
    expect(row(buyer)).toMatchObject({ orders: 3, shops: 2, blocked: true });
    expect(row(other)).toMatchObject({ orders: 1, shops: 1, blocked: false });
    const shopsPage = (await json(call("/v1/admin/shops", admin))).shops as Array<{
      id: number;
      ordersMonth: number;
    }>;
    expect(shopsPage.find((s) => s.id === A.shopId)?.ordersMonth).toBe(3);
    expect(shopsPage.find((s) => s.id === B.shopId)?.ordersMonth).toBe(1);
  });

  it('only the super admin sees full names and usernames; other staff see "Hana T."', async () => {
    await db
      .update(users)
      .set({ firstName: "Hana Tesfaye", lastName: null, username: "hanat" })
      .where(eq(users.id, buyer.id));
    const o = await order(A, { ...buyer, firstName: "Hana Tesfaye", lastName: null, username: "hanat" });
    await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders every day" });
    const seen = async (u: User) => ({
      list: (await json(call("/v1/admin/orders", u))).orders[0].buyerName,
      order: (await json(call(`/v1/admin/orders/${o.id}`, u))).buyerName,
      buyers: (await json(call("/v1/admin/buyers", u))).buyers.find((b: { id: number }) => b.id === buyer.id),
      buyer: await json(call(`/v1/admin/buyers/${buyer.id}`, u)),
      block: (await json(call("/v1/admin/blocks", u))).blocks[0],
    });
    const full = await seen(admin);
    expect([full.list, full.order, full.buyers.firstName, full.buyer.username, full.block.firstName]).toEqual(
      ["Hana Tesfaye", "Hana Tesfaye", "Hana Tesfaye", "hanat", "Hana Tesfaye"],
    );
    for (const u of [support, reviewer]) {
      const s = await seen(u);
      expect([s.list, s.order, s.buyers.firstName, s.buyer.firstName, s.block.firstName]).toEqual(
        Array(5).fill("Hana T."),
      );
      expect([s.buyers.username, s.buyer.username, s.buyer.lastName]).toEqual([null, null, null]);
      expect(JSON.stringify(s)).not.toContain("Tesfaye");
    }
  });

  it("other staff can't find a buyer by the surname or username they aren't shown", async () => {
    await db
      .update(users)
      .set({ firstName: "Hana Tesfaye", lastName: null, username: "hanat" })
      .where(eq(users.id, buyer.id));
    await order(A, { ...buyer, firstName: "Hana Tesfaye", lastName: null, username: "hanat" });
    const found = async (u: User, q: string) => ({
      orders: (await json(call(`/v1/admin/orders?q=${encodeURIComponent(q)}`, u))).orders.length,
      buyers: (await json(call(`/v1/admin/buyers?q=${encodeURIComponent(q)}`, u))).buyers.length,
    });
    expect(await found(admin, "Tesfaye")).toEqual({ orders: 1, buyers: 1 });
    expect((await found(admin, "@hanat")).buyers).toBe(1);
    for (const u of [support, reviewer]) {
      expect(await found(u, "Tesfaye")).toEqual({ orders: 0, buyers: 0 });
      expect((await found(u, "@hanat")).buyers).toBe(0);
      expect(await found(u, "Hana")).toEqual({ orders: 1, buyers: 1 });
    }
    // A no-break space or a leading space splits words just as the shown "Hana T." does.
    for (const name of ["Hana\u00a0Tesfaye", "  Hana\tTesfaye", "Hana\u3000Tesfaye"]) {
      await db.update(users).set({ firstName: name }).where(eq(users.id, buyer.id));
      await db.update(orders).set({ buyerName: name });
      for (const u of [support, reviewer]) {
        expect(await found(u, "Tesf"), JSON.stringify(name)).toEqual({ orders: 0, buyers: 0 });
        expect(await found(u, "Hana"), JSON.stringify(name)).toEqual({ orders: 1, buyers: 1 });
      }
    }
  });

  it('a deleted buyer reads "Deleted user" for every role, not "Deleted u."', async () => {
    const o = await order(A, buyer);
    await db.update(orders).set({ buyerName: "Deleted user" }).where(eq(orders.id, o.id));
    await db.update(users).set({ firstName: "Deleted user", lastName: null }).where(eq(users.id, buyer.id));
    for (const u of [admin, support, reviewer]) {
      expect((await json(call(`/v1/admin/orders/${o.id}`, u))).buyerName).toBe("Deleted user");
      expect((await json(call(`/v1/admin/buyers/${buyer.id}`, u))).firstName).toBe("Deleted user");
    }
  });
});

describe("who can see and change", () => {
  it("lets every staff role look, and only the super admin block", async () => {
    const o = await order(A, buyer);
    for (const path of [
      "/v1/admin/orders",
      `/v1/admin/orders/${o.id}`,
      "/v1/admin/buyers",
      `/v1/admin/buyers/${buyer.id}`,
      "/v1/admin/blocks",
    ]) {
      expect((await call(path, owner)).status, path).toBe(403);
      expect((await call(path, buyer)).status, path).toBe(403);
      for (const u of [admin, reviewer, support]) expect((await call(path, u)).status, path).toBe(200);
    }
    for (const u of [reviewer, support, owner]) {
      expect(
        (await post(`/v1/admin/buyers/${buyer.id}/block`, u, { note: "Fake orders every day" })).status,
      ).toBe(403);
      expect(
        (await post("/v1/admin/blocks", u, { phone: "0911000999", note: "Fake orders every day" })).status,
      ).toBe(403);
    }
    expect(await db.select().from(buyerBlocks)).toHaveLength(0);
  });

  it("shows support staff phone numbers in part only, everywhere", async () => {
    const o = await order(A, buyer);
    const full = await json(call(`/v1/admin/orders/${o.id}`, admin));
    expect(full.phone).toBe(buyer.phone);
    const part = await json(call(`/v1/admin/orders/${o.id}`, support));
    expect(part.phone).toContain("••");
    const b = await json(call(`/v1/admin/buyers/${buyer.id}`, support));
    expect(b.phone).toContain("••");
    expect(b.canChange).toBe(false);
    expect(JSON.stringify(await json(call("/v1/admin/orders", support)))).not.toContain(buyer.phone!);
    expect(JSON.stringify(await json(call("/v1/admin/buyers", support)))).not.toContain(buyer.phone!);
    expect(JSON.stringify(b)).not.toContain(buyer.phone!);
    // Lists show the number in part to everyone; the full number is on the order page.
    expect(JSON.stringify(await json(call("/v1/admin/orders", admin)))).not.toContain(buyer.phone!);
  });

  it("answers 404 for orders and buyers that don't exist", async () => {
    expect((await call("/v1/admin/orders/999999", admin)).status).toBe(404);
    expect((await call("/v1/admin/orders/abc", admin)).status).toBe(404);
    expect((await call("/v1/admin/buyers/1", admin)).status).toBe(404);
  });
});

describe("all orders", () => {
  it("lists every shop's orders, filters by status and finds by number, phone, name or shop", async () => {
    const o1 = await order(A, buyer);
    const o2 = await order(B, other);
    await changeStatus(B.shop, B.shopId, o2.id, "confirmed", { kind: "staff", userId: owner.id });
    const all = await json(call("/v1/admin/orders", admin));
    expect(all.orders.map((o: { id: number }) => o.id)).toEqual([o2.id, o1.id]);
    expect(all.orders[0]).toMatchObject({
      shopName: "Merkato Style",
      number: 1,
      itemCount: 1,
      status: "confirmed",
    });
    expect(
      (await json(call("/v1/admin/orders?status=new", admin))).orders.map((o: { id: number }) => o.id),
    ).toEqual([o1.id]);
    expect(
      (await json(call("/v1/admin/orders?status=active", admin))).orders.map((o: { id: number }) => o.id),
    ).toEqual([o2.id]);
    expect((await json(call("/v1/admin/orders?status=delivered", admin))).orders).toHaveLength(0);
    const local = `0${buyer.phone!.slice(4)}`;
    expect(
      (await json(call(`/v1/admin/orders?q=${local}`, admin))).orders.map((o: { id: number }) => o.id),
    ).toEqual([o1.id]);
    expect(
      (await json(call("/v1/admin/orders?q=abebe", admin))).orders.map((o: { id: number }) => o.id),
    ).toEqual([o1.id]);
    expect(
      (await json(call("/v1/admin/orders?q=merkato", admin))).orders.map((o: { id: number }) => o.id),
    ).toEqual([o2.id]);
    // "#1" is order number 1 at any shop.
    expect((await json(call("/v1/admin/orders?q=%231", admin))).orders).toHaveLength(2);
    expect((await json(call("/v1/admin/orders?q=%25", admin))).orders).toHaveLength(0);
  });

  it("pages through older orders", async () => {
    // Each one is confirmed (stock taken) and marked delivered, so the open-order and hold limits don't apply.
    for (let i = 0; i < 52; i++) {
      const o = await order(A, i % 2 ? buyer : other);
      await changeStatus(A.shop, A.shopId, o.id, "confirmed", { kind: "staff", userId: owner.id });
      await db.update(orders).set({ status: "delivered" }).where(eq(orders.id, o.id));
    }
    const first = await json(call("/v1/admin/orders", admin));
    expect(first.orders).toHaveLength(50);
    expect(first.nextBefore).toBe(first.orders[49].id);
    const second = await json(call(`/v1/admin/orders?before=${first.nextBefore}`, admin));
    expect(second.orders).toHaveLength(2);
    expect(second.nextBefore).toBeNull();
  });

  it("opens one order read-only, with its shop and buyer", async () => {
    const o = await order(A, buyer, 2);
    const d = await json(call(`/v1/admin/orders/${o.id}`, admin));
    expect(d).toMatchObject({
      number: 1,
      status: "new",
      totalSantim: 200_000,
      buyerId: buyer.id,
      blockedEverywhere: false,
    });
    expect(d.shop).toMatchObject({ id: A.shopId, name: "Bole Mobile", code: "bole-mobile" });
    expect(d.items[0]).toMatchObject({ productName: "Phone case", qty: 2 });
    expect(d).not.toHaveProperty("next");
    expect(d).not.toHaveProperty("canCancel");
  });
});

describe("buyers and blocks", () => {
  it("lists people who ordered, newest first, and finds them by name or phone", async () => {
    await order(A, buyer);
    await order(B, other);
    await order(A, other);
    const list = await json(call("/v1/admin/buyers", admin));
    expect(list.buyers.map((b: { id: number }) => b.id)).toEqual([other.id, buyer.id]);
    expect(list.buyers[0]).toMatchObject({ orders: 2, shops: 2, blocked: false });
    expect(
      (await json(call("/v1/admin/buyers?q=ABEBE", admin))).buyers.map((b: { id: number }) => b.id),
    ).toEqual([buyer.id]);
    const local = `0${other.phone!.slice(4)}`;
    expect(
      (await json(call(`/v1/admin/buyers?q=${local}`, admin))).buyers.map((b: { id: number }) => b.id),
    ).toEqual([other.id]);
    // Staff who never ordered aren't buyers.
    expect(list.buyers.map((b: { id: number }) => b.id)).not.toContain(admin.id);
  });

  it("lists everyone who joined today or this month, newest first, ordered or not", async () => {
    // One person joined last year: never in either list.
    await db
      .update(users)
      .set({ createdAt: new Date("2025-01-15T12:00:00Z") })
      .where(eq(users.id, other.id));
    await order(A, buyer);
    const today = (await json(call("/v1/admin/buyers?joined=today", admin))).buyers;
    const ids = today.map((b: { id: number }) => b.id);
    expect(ids).toContain(admin.id); // joined today, never ordered
    expect(ids).toContain(buyer.id);
    expect(ids).not.toContain(other.id);
    const times = today.map((b: { joinedAt: string }) => Date.parse(b.joinedAt));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    expect(today.find((b: { id: number }) => b.id === admin.id).lastOrderAt).toBeNull();
    const month = (await json(call("/v1/admin/buyers?joined=month", admin))).buyers;
    expect(month.map((b: { id: number }) => b.id)).not.toContain(other.id);
    // Anything else is the normal buyers list.
    const plain = (await json(call("/v1/admin/buyers?joined=year", admin))).buyers;
    expect(plain.map((b: { id: number }) => b.id)).toEqual([buyer.id]);
  });

  it("blocks the account and every number it used, on all shops, and unblocks", async () => {
    const o = await order(A, buyer);
    // An older order with another number the buyer used before.
    await db.update(orders).set({ phone: "+251922000111" }).where(eq(orders.id, o.id));
    expect((await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "no" })).status).toBe(422);
    const res = await post(`/v1/admin/buyers/${buyer.id}/block`, admin, {
      note: "Fake orders on many shops",
    });
    expect(res.status).toBe(200);
    const d = await json(res);
    expect(d.blockedEverywhere).toBe(true);
    expect(d.otherPhones).toEqual(["+251922000111"]);
    const rows = await db.select().from(buyerBlocks).where(isNull(buyerBlocks.shopId));
    expect(rows.map((r) => r.phone).sort()).toEqual([buyer.phone, "+251922000111"].sort());
    expect(rows.find((r) => r.phone === buyer.phone)!.userId).toBe(buyer.id);

    // Ordering is refused at every shop.
    await expect(order(B, buyer)).rejects.toMatchObject({ status: 403 });
    await expect(order(A, buyer)).rejects.toMatchObject({ status: 403 });
    // A new account with the old number is refused too.
    const again = await makeUser({ phone: "+251922000111" });
    await expect(order(B, again)).rejects.toMatchObject({ status: 403 });
    // Others still order.
    await expect(order(B, other)).resolves.toBeTruthy();

    expect(
      (await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" })).status,
    ).toBe(409);
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "platform.block"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: admin.id, target: `user:${buyer.id}` });

    const un = await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin);
    expect(un.status).toBe(200);
    expect((await json(un)).blockedEverywhere).toBe(false);
    await expect(order(B, buyer)).resolves.toBeTruthy();
    expect((await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin)).status).toBe(409);
  });

  it("keeps a shop's own block when the platform block is removed", async () => {
    await order(A, buyer);
    await db
      .insert(buyerBlocks)
      .values({ shopId: A.shopId, userId: buyer.id, phone: buyer.phone, reason: "refusals" });
    await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" });
    await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin);
    const left = await db.select().from(buyerBlocks);
    expect(left).toHaveLength(1);
    expect(left[0]!.shopId).toBe(A.shopId);
    const d = await json(call(`/v1/admin/buyers/${buyer.id}`, admin));
    expect(d.blocks).toEqual([
      expect.objectContaining({ everywhere: false, shopName: "Bole Mobile", reason: "refusals" }),
    ]);
  });

  it("blocks a phone number nobody used yet, and removes that block", async () => {
    expect((await post("/v1/admin/blocks", admin, { phone: "12345", note: "Reported scammer" })).status).toBe(
      422,
    );
    const res = await post("/v1/admin/blocks", admin, { phone: "0933 111 222", note: "Reported scammer" });
    expect(res.status).toBe(200);
    const list = await json(res);
    expect(list.blocks).toHaveLength(1);
    expect(list.blocks[0].phone).toBe("+251933111222");
    expect(
      (await post("/v1/admin/blocks", admin, { phone: "+251933111222", note: "Reported scammer" })).status,
    ).toBe(409);
    const newcomer = await makeUser({ phone: "+251933111222" });
    await expect(order(A, newcomer)).rejects.toMatchObject({ status: 403 });
    expect((await json(call("/v1/admin/blocks", support))).blocks[0].phone).toContain("••");
    expect((await call(`/v1/admin/blocks/${list.blocks[0].id}`, support, { method: "DELETE" })).status).toBe(
      403,
    );
    expect((await call(`/v1/admin/blocks/${list.blocks[0].id}`, admin, { method: "DELETE" })).status).toBe(
      200,
    );
    await expect(order(A, newcomer)).resolves.toBeTruthy();
  });

  it("a super admin can lift a shop's own block (there is no other way out), and it is recorded", async () => {
    const [row] = await db
      .insert(buyerBlocks)
      .values({ shopId: A.shopId, userId: buyer.id, phone: buyer.phone, reason: "refusals" })
      .returning();
    await expect(order(A, buyer)).rejects.toMatchObject({ status: 403 });
    expect((await call(`/v1/admin/blocks/${row!.id}`, support, { method: "DELETE" })).status).toBe(403);
    expect(
      await db
        .select()
        .from(buyerBlocks)
        .where(and(eq(buyerBlocks.id, row!.id))),
    ).toHaveLength(1);
    expect((await call(`/v1/admin/blocks/${row!.id}`, admin, { method: "DELETE" })).status).toBe(200);
    await expect(order(A, buyer)).resolves.toBeTruthy();
    const [log] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.target, `block:${row!.id}`));
    expect(log).toMatchObject({ action: "platform.unblock", data: { shopId: A.shopId } });
    expect((await call(`/v1/admin/blocks/${row!.id}`, admin, { method: "DELETE" })).status).toBe(404);
  });

  it("makes one set of blocks when two staff press Block at the same moment", async () => {
    await order(A, buyer);
    const codes = await Promise.all([
      post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" }),
      post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" }),
    ]).then((r) => r.map((x) => x.status).sort());
    expect(codes).toEqual([200, 409]);
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);
  });

  it("unblocking one person never frees another person or a number blocked on its own", async () => {
    // A ordered with number X, then checked a new number Y. B has number X and is blocked.
    const X = buyer.phone!;
    await order(A, buyer);
    await setVerifiedPhone(buyer.id, "+251955000111");
    const sharer = await makeUser({ phone: X });
    await order(B, sharer);
    expect(
      (await post(`/v1/admin/buyers/${sharer.id}/block`, admin, { note: "Fake orders on many shops" }))
        .status,
    ).toBe(200);
    // A number blocked on its own as well.
    await post("/v1/admin/blocks", admin, { phone: "+251955000111", note: "Reported by a shop" });

    // A's page: A can't order (their current number is blocked on its own), but A wasn't
    // blocked with "Block on all shops", so there is nothing of A's to remove.
    const a = await json(call(`/v1/admin/buyers/${buyer.id}`, admin));
    expect(a).toMatchObject({ blockedEverywhere: true, blockedByUs: false, oldNumberBlocked: true });
    expect((await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin)).status).toBe(409);
    // B and the separate number are still blocked.
    const sharerFresh = (await db.select().from(users).where(eq(users.id, sharer.id)))[0]!;
    await expect(order(A, sharerFresh)).rejects.toMatchObject({ status: 403 });
    expect((await db.select().from(buyerBlocks).where(isNull(buyerBlocks.shopId))).length).toBe(2);

    // Blocking A and then unblocking A removes only A's rows.
    expect(
      (await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" })).status,
    ).toBe(200);
    expect((await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin)).status).toBe(200);
    const left = await db.select().from(buyerBlocks).where(isNull(buyerBlocks.shopId));
    expect(left.map((r) => [r.userId, r.phone]).sort()).toEqual(
      [
        [sharer.id, X],
        [null, "+251955000111"],
      ].sort(),
    );
  });

  it("shows 'not blocked' when only an old number of the buyer is blocked, and still lets you block", async () => {
    await order(A, buyer);
    const X = buyer.phone!;
    await setVerifiedPhone(buyer.id, "+251955000222");
    await post("/v1/admin/blocks", admin, { phone: X, note: "Reported by a shop" });
    const fresh = (await db.select().from(users).where(eq(users.id, buyer.id)))[0]!;
    await expect(order(B, fresh)).resolves.toBeTruthy();
    const d = await json(call(`/v1/admin/buyers/${buyer.id}`, admin));
    expect(d).toMatchObject({ blockedEverywhere: false, blockedByUs: false, oldNumberBlocked: true });
    const o = await json(
      call(
        `/v1/admin/orders/${(await db.select().from(orders).where(eq(orders.shopId, A.shopId)))[0]!.id}`,
        admin,
      ),
    );
    expect(o.blockedEverywhere).toBe(false);
    expect(
      (await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" })).status,
    ).toBe(200);
  });

  it("blocks a new number a blocked person checks later", async () => {
    await order(A, buyer);
    await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" });
    await setVerifiedPhone(buyer.id, "+251966000333");
    // The number can't be carried to a fresh Telegram account.
    const fresh = await makeUser({ phone: "+251966000333" });
    await expect(order(A, fresh)).rejects.toMatchObject({ status: 403 });
    // Checking the same number again adds nothing twice.
    await setVerifiedPhone(buyer.id, "+251966000333");
    expect(await db.select().from(buyerBlocks).where(eq(buyerBlocks.phone, "+251966000333"))).toHaveLength(1);
    // A person who isn't blocked gets no rows from checking a number.
    await setVerifiedPhone(other.id, "+251966000444");
    expect(await db.select().from(buyerBlocks).where(eq(buyerBlocks.phone, "+251966000444"))).toHaveLength(0);
  });

  it("keeps a number added on its own after the person who used it is unblocked", async () => {
    await order(A, buyer);
    const N = buyer.phone!;
    await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" });
    expect((await post("/v1/admin/blocks", admin, { phone: N, note: "Reported by a shop" })).status).toBe(
      200,
    );
    await post(`/v1/admin/buyers/${buyer.id}/unblock`, admin);
    const left = await db.select().from(buyerBlocks).where(isNull(buyerBlocks.shopId));
    expect(left.map((r) => [r.userId, r.phone])).toEqual([[null, N]]);
  });

  it("doesn't put back a number the super admin freed when the person shares it again", async () => {
    await order(A, buyer);
    await post(`/v1/admin/buyers/${buyer.id}/block`, admin, { note: "Fake orders on many shops" });
    await setVerifiedPhone(buyer.id, "+251977000555");
    const [row] = await db.select().from(buyerBlocks).where(eq(buyerBlocks.phone, "+251977000555"));
    await call(`/v1/admin/blocks/${row!.id}`, admin, { method: "DELETE" });
    await setVerifiedPhone(buyer.id, "+251977000555");
    expect(await db.select().from(buyerBlocks).where(eq(buyerBlocks.phone, "+251977000555"))).toHaveLength(0);
  });

  it("answers 404, not an error, for ids beyond a database int", async () => {
    expect((await call("/v1/admin/orders/3000000000", admin)).status).toBe(404);
    expect((await call("/v1/admin/orders?before=3000000000", admin)).status).toBe(200);
    expect((await call("/v1/admin/blocks/3000000000", admin, { method: "DELETE" })).status).toBe(404);
  });

  it("doesn't let support find people by a full phone number", async () => {
    await order(A, buyer);
    const local = `0${buyer.phone!.slice(4)}`;
    expect((await json(call(`/v1/admin/orders?q=${local}`, support))).orders).toHaveLength(0);
    expect((await json(call(`/v1/admin/buyers?q=${local}`, support))).buyers).toHaveLength(0);
    expect((await json(call(`/v1/admin/orders?q=${local}`, reviewer))).orders).toHaveLength(1);
  });

  it("shows blocked numbers in full only to the super admin", async () => {
    await post("/v1/admin/blocks", admin, { phone: "0933111222", note: "Reported scammer" });
    expect((await json(call("/v1/admin/blocks", admin))).blocks[0].phone).toBe("+251933111222");
    expect((await json(call("/v1/admin/blocks", reviewer))).blocks[0].phone).toContain("••");
  });

  it("won't let a super admin block themself", async () => {
    await order(A, admin);
    expect((await post(`/v1/admin/buyers/${admin.id}/block`, admin, { note: "testing myself" })).status).toBe(
      409,
    );
    expect(await db.select().from(users).where(eq(users.id, admin.id))).toHaveLength(1);
  });
});
