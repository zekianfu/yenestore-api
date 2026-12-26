import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, buyerBlocks, shopMembers } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { ApiError } from "../lib/errors";
import { changeStatus, placeOrder } from "./orders";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const post = (path: string, user: User) => call(path, user, { method: "POST" });
const del = (path: string, user: User) => call(path, user, { method: "DELETE" });
// Test responses are read loosely; the assertions check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let owner: User, manager: User, staff: User, buyer: User, other: User;
let S: TestShop, T: TestShop;

const pickup = (shop: TestShop) => ({
  items: [{ variantId: shop.variants[0]!, qty: 1, priceSantim: 100_000 }],
  fulfilment: "pickup" as const,
});
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof ApiError ? err.code : String(err);
  }
}
/** An order by this buyer at shop S, cancelled by the shop for the given reason. */
async function cancelled(who: User, reason: string) {
  const o = await placeOrder(S.shop, S.shopId, who, pickup(S));
  await changeStatus(S.shop, S.shopId, o.id, "cancelled", { kind: "staff" }, { reason });
  return o;
}

beforeEach(async () => {
  await resetDb();
  [owner, manager, staff, buyer, other] = await Promise.all([
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser({ name: "Hana" }),
    makeUser(),
  ]);
  S = await makeShop("bole", owner!, [
    { name: "Phone", priceSantim: 100_000, stock: 50 },
    { name: "Case", priceSantim: 20_000, stock: 50 },
  ]);
  T = await makeShop("piassa", other!, [{ name: "Phone", priceSantim: 100_000, stock: 50 }]);
  await db.insert(shopMembers).values([
    { shopId: S.shopId, userId: manager!.id, role: "manager" },
    { shopId: S.shopId, userId: staff!.id, role: "staff" },
  ]);
});

describe("a shop's own buyer blocks", () => {
  it("lists the automatic block after 3 refusals, with what the shop already knows", async () => {
    for (const reason of ["buyer_refused", "no_answer", "buyer_refused"]) await cancelled(buyer, reason);
    const { blocks } = await json(call("/v1/manage/bole/blocks", owner));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ reason: "refusals", phone: buyer.phone, orders: 3, refused: 3 });
    expect(blocks[0].name).toBeTruthy();
    // Another shop sees nothing of it.
    expect((await json(call("/v1/manage/piassa/blocks", other))).blocks).toEqual([]);
  });

  it("lifting it lets the buyer order again, and one more refusal blocks again", async () => {
    for (let i = 0; i < 3; i++) await cancelled(buyer, "buyer_refused");
    const [{ id }] = (await json(call("/v1/manage/bole/blocks", owner))).blocks;
    expect(await codeOf(placeOrder(S.shop, S.shopId, buyer, pickup(S)))).toBe("blocked");

    const res = await del(`/v1/manage/bole/blocks/${id}`, manager);
    expect(res.status).toBe(200);
    expect((await json(res)).blocks).toEqual([]);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "shop.block_remove"));
    expect(audit).toMatchObject({ actorUserId: manager.id, data: { blockId: id, reason: "refusals" } });

    // Free to order; a fourth refusal puts the block back.
    await cancelled(buyer, "no_answer");
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);
    expect(await codeOf(placeOrder(S.shop, S.shopId, buyer, pickup(S)))).toBe("blocked");
    // Removing the same one twice says so.
    expect((await del(`/v1/manage/bole/blocks/${id}`, owner)).status).toBe(404);
  });

  it("an owner or manager can block the buyer of an order; twice makes one block", async () => {
    const o = await placeOrder(S.shop, S.shopId, buyer, pickup(S));
    expect((await json(call(`/v1/manage/bole/orders/${o.number}`, owner))).buyerBlockId).toBeNull();

    const first = await json(post(`/v1/manage/bole/orders/${o.number}/block`, manager));
    const again = await json(post(`/v1/manage/bole/orders/${o.number}/block`, owner));
    expect(again.blockId).toBe(first.blockId);
    const rows = await db.select().from(buyerBlocks);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      shopId: S.shop.id,
      userId: buyer.id,
      phone: buyer.phone,
      reason: "shop",
      createdBy: manager.id,
    });
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "shop.block"))).toHaveLength(1);

    // Shown on the order, blocks new orders here (also from another account with that phone), not elsewhere.
    expect((await json(call(`/v1/manage/bole/orders/${o.number}`, staff))).buyerBlockId).toBe(first.blockId);
    // Changing the order's status answers with the same page, block line included.
    const moved = await json(
      call(`/v1/manage/bole/orders/${o.number}/status`, owner, {
        method: "POST",
        body: JSON.stringify({ to: "confirmed" }),
      }),
    );
    expect(moved).toMatchObject({ status: "confirmed", buyerBlockId: first.blockId, shopType: S.shop.type });
    expect(await codeOf(placeOrder(S.shop, S.shopId, buyer, pickup(S)))).toBe("blocked");
    const samePhone = await makeUser({ phone: buyer.phone });
    expect(await codeOf(placeOrder(S.shop, S.shopId, samePhone, pickup(S)))).toBe("blocked");
    expect(await codeOf(placeOrder(T.shop, T.shopId, buyer, pickup(T)))).toBe("ok");
    const { blocks } = await json(call("/v1/manage/bole/blocks", owner));
    expect(blocks[0]).toMatchObject({ reason: "shop", refused: 0 });
  });

  it("blocked from two orders at once, or as the third refusal lands: still one block", async () => {
    const a = await placeOrder(S.shop, S.shopId, buyer, pickup(S));
    const b = await placeOrder(S.shop, S.shopId, buyer, pickup(S));
    const [one, two] = await Promise.all([
      json(post(`/v1/manage/bole/orders/${a.number}/block`, owner)),
      json(post(`/v1/manage/bole/orders/${b.number}/block`, manager)),
    ]);
    expect(one.blockId).toBe(two.blockId);
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);

    // Another buyer: two refusals so far, then the third lands while the owner blocks by hand.
    const late = await makeUser({ name: "Late" });
    await cancelled(late, "buyer_refused");
    await cancelled(late, "buyer_refused");
    const c = await placeOrder(S.shop, S.shopId, late, pickup(S));
    const d = await placeOrder(S.shop, S.shopId, late, pickup(S));
    await Promise.all([
      changeStatus(S.shop, S.shopId, c.id, "cancelled", { kind: "staff" }, { reason: "buyer_refused" }),
      post(`/v1/manage/bole/orders/${d.number}/block`, owner),
    ]);
    expect(await db.select().from(buyerBlocks).where(eq(buyerBlocks.userId, late.id))).toHaveLength(1);
  });

  it("the second and third refusal landing together still block", async () => {
    await cancelled(buyer, "buyer_refused");
    // Two orders for different items, so nothing but the block rule makes the two cancels wait.
    const a = await placeOrder(S.shop, S.shopId, buyer, pickup(S));
    const b = await placeOrder(S.shop, S.shopId, buyer, {
      items: [{ variantId: S.variants[1]!, qty: 1, priceSantim: 20_000 }],
      fulfilment: "pickup" as const,
    });
    await Promise.all(
      [a, b].map((o) =>
        changeStatus(S.shop, S.shopId, o.id, "cancelled", { kind: "staff" }, { reason: "buyer_refused" }),
      ),
    );
    const rows = await db.select().from(buyerBlocks).where(eq(buyerBlocks.userId, buyer.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("refusals");
  });

  it("only owners and managers of that shop: not staff, not buyers, not another shop", async () => {
    const o = await placeOrder(S.shop, S.shopId, buyer, pickup(S));
    const { blockId } = await json(post(`/v1/manage/bole/orders/${o.number}/block`, owner));
    for (const who of [staff, buyer, other]) {
      expect((await call("/v1/manage/bole/blocks", who)).status).toBe(403);
      expect((await post(`/v1/manage/bole/orders/${o.number}/block`, who)).status).toBe(403);
      expect((await del(`/v1/manage/bole/blocks/${blockId}`, who)).status).toBe(403);
    }
    // Another shop's owner can't lift it through their own shop either.
    expect((await del(`/v1/manage/piassa/blocks/${blockId}`, other)).status).toBe(404);
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);
  });

  it("a block by Yene Store on all shops is not shown and can't be lifted here", async () => {
    const [all] = await db
      .insert(buyerBlocks)
      .values({ shopId: null, userId: buyer.id, phone: buyer.phone, reason: "platform" })
      .returning();
    expect((await json(call("/v1/manage/bole/blocks", owner))).blocks).toEqual([]);
    expect((await del(`/v1/manage/bole/blocks/${all!.id}`, owner)).status).toBe(404);
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);
  });

  it("an order number of another shop, or a bad block id, is not found", async () => {
    const o = await placeOrder(T.shop, T.shopId, buyer, pickup(T));
    // Shop S has no order with that number.
    expect((await post(`/v1/manage/bole/orders/${o.number + 50}/block`, owner)).status).toBe(404);
    expect((await del("/v1/manage/bole/blocks/abc", owner)).status).toBe(404);
    expect((await del("/v1/manage/bole/blocks/99999999999", owner)).status).toBe(404);
  });
});
