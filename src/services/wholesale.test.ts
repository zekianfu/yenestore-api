import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  orderItems,
  orders,
  plans,
  products,
  shopMembers,
  shops,
  variants,
  variantStock,
  wholesale,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { setBilling } from "./billing";
import { addDiscount } from "./discounts";
import { setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
let s: TestShop, owner: User, buyer: User, item: string;
beforeEach(async () => {
  await resetDb();
  owner = await makeUser();
  buyer = await makeUser();
  s = await makeShop("hana-bags", owner, [
    { name: "Tote", priceSantim: 120_000, stock: 200 },
    { name: "Purse", priceSantim: 50_000, stock: 5 },
  ]);
  item = s.productPublicIds[0]!;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const call = async (who: User, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
};
const path = () => `/manage/hana-bags/products/${item}/wholesale`;
const STEPS = [
  { qty: 10, offSantim: 15_000 },
  { qty: 50, offSantim: 30_000 },
];
const save = (who: User, extra: object = {}) =>
  call(who, "PUT", path(), { steps: STEPS, together: true, only: false, lowSantim: 120_000, ...extra });
const quote = (lines: Array<{ variantId: number; qty: number }>) =>
  call(buyer, "POST", "/shops/hana-bags/quote", { lines });

describe("the owner's page", () => {
  it("saves steps, says what is kept, and hides the cost from those who can't see it", async () => {
    await db.update(variants).set({ costSantim: 75_000 }).where(eq(variants.id, s.variants[0]!));
    const saved = await save(owner);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ steps: STEPS, keepSantim: 45_000, costSantim: 75_000, allowed: true });
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
    const seen = await call(manager, "GET", path());
    expect(seen.body).toMatchObject({ steps: STEPS, keepSantim: null, costSantim: null, canChange: true });
  });

  it("is for the owner and managers of this shop only", async () => {
    const helper = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: helper.id, role: "staff" });
    expect((await save(helper)).status).toBe(403);
    expect((await call(helper, "GET", path())).body.canChange).toBe(false);
    const other = await makeUser();
    await makeShop("abel", other, [{ name: "Case", priceSantim: 10_000, stock: 1 }]);
    expect((await save(other)).status).toBe(403);
    expect((await save(buyer)).status).toBe(403);
    expect(
      (
        await call(other, "PUT", `/manage/abel/products/${item}/wholesale`, {
          steps: STEPS,
          together: true,
          only: false,
          lowSantim: 1,
        })
      ).status,
    ).toBe(404);
  });

  it("refuses steps that don't make sense", async () => {
    const bad = async (steps: object[]) => (await save(owner, { steps })).body.error.message as string;
    expect(await bad([{ qty: 1, offSantim: 100 }])).toContain("2 pieces or more");
    expect(await bad([STEPS[0]!, { qty: 10, offSantim: 20_000 }])).toContain("bigger number than");
    expect(await bad([STEPS[0]!, { qty: 20, offSantim: 15_000 }])).toContain("always have a lower price");
    expect(await bad([{ qty: 10, offSantim: 120_000 }])).toContain("above 0");
    expect(await bad([2, 3, 4, 5, 6].map((q) => ({ qty: q, offSantim: q * 100 })))).toContain("At most 4");
    expect(await bad([{ qty: 1001, offSantim: 100 }])).toContain("1,000");
    expect(await db.select().from(wholesale)).toHaveLength(0);
  });

  it("refuses when the price changed meanwhile", async () => {
    await db.update(variants).set({ priceSantim: 130_000 }).where(eq(variants.id, s.variants[0]!));
    const r = await save(owner);
    expect(r.status).toBe(409);
    expect(r.body.error.fields).toEqual({ lowSantim: 130_000 });
  });

  it("needs the switch and the plan, but taking it off needs neither", async () => {
    await save(owner);
    const [plan] = await db
      .insert(plans)
      .values({ name: "Small", monthlySantim: 50_000, maxProducts: 10, maxTeam: 2, hideOtherShops: false })
      .returning();
    await setBilling(owner.id, { enabled: true, payTo: { telebirrNumber: "0911000000", telebirrName: "Y" } });
    await db.update(shops).set({ planId: plan!.id }).where(eq(shops.id, s.shopId));
    expect((await save(owner)).body.error.code).toBe("plan_limit");
    // Kept, but not used.
    const q = await quote([{ variantId: s.variants[0]!, qty: 10 }]);
    expect(q.body.lines[0]).toMatchObject({ unitSantim: 120_000, kind: null });
    expect((await call(buyer, "GET", "/market/wholesale")).body.items).toHaveLength(0);
    await setSwitch(owner.id, "wholesale", false, null);
    expect((await save(owner)).status).toBe(503);
    expect((await save(owner, { steps: [] })).body.steps).toEqual([]);
  });
});

describe("the quote", () => {
  it("adds colours together, says the next step, and what a code applies to", async () => {
    await save(owner);
    const [grey] = await db
      .insert(variants)
      .values({
        shopId: s.shopId,
        productId: (await db.select().from(wholesale))[0]!.productId,
        options: ["Grey"],
        priceSantim: 120_000,
      })
      .returning();
    await db
      .insert(variantStock)
      .values({ shopId: s.shopId, variantId: grey!.id, branchId: s.branchId, onHand: 50 });
    const q = await quote([
      { variantId: s.variants[0]!, qty: 30 },
      { variantId: grey!.id, qty: 15 },
      { variantId: s.variants[1]!, qty: 1 },
    ]);
    const of = (id: number) => q.body.lines.find((l: Json) => l.variantId === id);
    expect(of(grey!.id)).toMatchObject({
      unitSantim: 105_000,
      normalSantim: 120_000,
      kind: "wholesale",
      pieces: 45,
      next: { qty: 50, unitSantim: 90_000 },
      maxQty: 1000,
      left: null,
    });
    expect(of(s.variants[1]!)).toMatchObject({ kind: null, maxQty: 10 });
    expect(q.body).toMatchObject({ subtotalSantim: 45 * 105_000 + 50_000, codeSantim: 50_000 });
  });

  it("is what the order charges, and a code looks only at normal lines", async () => {
    await save(owner);
    await addDiscount(s.shopId, owner.id, {
      code: "TEN",
      percent: 10,
      amountSantim: null,
      minSantim: 0,
      endsAt: null,
      maxUses: null,
      oncePerBuyer: false,
    });
    const lines = [
      { variantId: s.variants[0]!, qty: 12 },
      { variantId: s.variants[1]!, qty: 2 },
    ];
    const q = await quote(lines);
    const made = await call(buyer, "POST", "/shops/hana-bags/orders", {
      items: q.body.lines.map((l: Json) => ({
        variantId: l.variantId,
        qty: l.qty,
        priceSantim: l.unitSantim,
      })),
      fulfilment: "pickup",
      discountCode: "TEN",
      discountSantim: 10_000,
    });
    expect(made.status).toBe(201);
    const [o] = await db.select().from(orders);
    expect(o).toMatchObject({ subtotalSantim: 12 * 105_000 + 100_000, discountSantim: 10_000 });
    const rows = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, o!.id))
      .orderBy(orderItems.id);
    expect(rows.map((r) => [r.priceKind, r.normalPriceSantim])).toEqual([
      ["wholesale", 120_000],
      [null, null],
    ]);
  });

  it("leaves out what isn't for sale and never shows exact stock", async () => {
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, item));
    const q = await quote([
      { variantId: s.variants[0]!, qty: 1 },
      { variantId: s.variants[1]!, qty: 1 },
    ]);
    expect(q.body.lines).toHaveLength(1);
    expect(q.body.lines[0].left).toBeNull();
  });
});

describe("what buyers see", () => {
  it("the item page has the steps, and a wholesale-only item shows its first step's price in lists", async () => {
    await save(owner, { only: true });
    const page = await call(buyer, "GET", `/shops/hana-bags/products/${item}`);
    expect(page.body.wholesale).toEqual({ steps: STEPS, together: true, only: true, maxQty: 1000 });
    const list = await call(buyer, "GET", "/shops/hana-bags/products");
    expect(list.body.items[0]).toMatchObject({ priceFrom: 105_000, atLeast: 10 });
    expect(list.body.items[1]).toMatchObject({ priceFrom: 50_000, atLeast: null });
    await setSwitch(owner.id, "wholesale", false, null);
    expect((await call(buyer, "GET", `/shops/hana-bags/products/${item}`)).body.wholesale).toBeNull();
    expect((await call(buyer, "GET", "/shops/hana-bags/products")).body.items[0].priceFrom).toBe(120_000);
  });

  it("the wholesale page lists open, listed shops, by kind", async () => {
    await save(owner);
    const all = await call(buyer, "GET", "/market/wholesale");
    expect(all.body.types).toEqual([{ type: "phones", n: 1 }]);
    expect(all.body.items[0]).toMatchObject({
      publicId: item,
      steps: [
        { qty: 10, unitSantim: 105_000 },
        { qty: 50, unitSantim: 90_000 },
      ],
    });
    expect((await call(buyer, "GET", "/market/wholesale?type=clothes")).body.items).toHaveLength(0);
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, s.shopId));
    expect((await call(buyer, "GET", "/market/wholesale")).body.items).toHaveLength(0);
    await db
      .update(shops)
      .set({ status: "open", searchListed: false })
      .where(sql`true`);
    expect((await call(buyer, "GET", "/market/wholesale")).body.items).toHaveLength(0);
  });
});
