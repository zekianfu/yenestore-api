import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import {
  dealDays,
  dealItems,
  dealPrices,
  orderItems,
  orders,
  priceHistory,
  variants,
  variantStock,
  wholesale,
} from "../db/schema";
import { makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { addDiscount } from "./discounts";
import { cancelByBuyer, changeStatus, placeOrder } from "./orders";
import { liveDeals, priceLines, stepFor } from "./prices";
import { giveBack, putAside } from "./set-aside";
import { setSwitch } from "./switches";
import type { User } from "./users";

let s: TestShop, owner: User, buyer: User;
beforeEach(async () => {
  await resetDb();
  owner = await makeUser();
  buyer = await makeUser();
  s = await makeShop("hana-bags", owner, [
    { name: "Tote", priceSantim: 120_000, stock: 200 },
    { name: "Purse", priceSantim: 50_000, stock: 5 },
  ]);
});

const productOf = async (variantId: number) =>
  (await db.select({ p: variants.productId }).from(variants).where(eq(variants.id, variantId)))[0]!.p;

async function deal(variantId: number, priceSantim: number, opts: { starts?: string; ends?: string } = {}) {
  const [d] = await db
    .insert(dealDays)
    .values({
      nameEn: "Genna deals",
      nameAm: "የገና ቅናሽ",
      startsAt: sql`now() + ${opts.starts ?? "-1 hour"}::interval`,
      endsAt: sql`now() + ${opts.ends ?? "5 hours"}::interval`,
      minPercent: 15,
      maxItems: 5,
      createdBy: owner.id,
    })
    .returning();
  const [i] = await db
    .insert(dealItems)
    .values({
      dealId: d!.id,
      shopId: s.shopId,
      productId: await productOf(variantId),
      status: "approved",
      sentBy: owner.id,
    })
    .returning();
  await db
    .insert(dealPrices)
    .values({ dealItemId: i!.id, shopId: s.shopId, variantId, priceSantim, fromSantim: 120_000 });
  return i!.id;
}
const steps = async (variantId: number, extra: Partial<typeof wholesale.$inferInsert> = {}) =>
  db.insert(wholesale).values({
    productId: await productOf(variantId),
    shopId: s.shopId,
    steps: [
      { qty: 10, offSantim: 15_000 },
      { qty: 50, offSantim: 30_000 },
    ],
    ...extra,
  });
const line = async (qty: number) =>
  (await priceLines(s.shopId, [{ variantId: s.variants[0]!, qty }])).get(s.variants[0]!)!;
const order = (items: Array<{ variantId: number; qty: number; priceSantim: number }>, extra = {}) =>
  placeOrder(s.shop, s.shopId, buyer, { items, fulfilment: "pickup", ...extra });

describe("prices", () => {
  it("finds the step a number of pieces reaches", () => {
    const list = [
      { qty: 10, offSantim: 1 },
      { qty: 50, offSantim: 2 },
    ];
    expect(stepFor(list, 9)).toBeNull();
    expect(stepFor(list, 10)!.offSantim).toBe(1);
    expect(stepFor(list, 50)!.offSantim).toBe(2);
  });

  it("gives the normal price, then each wholesale step, and says what the next one is", async () => {
    await steps(s.variants[0]!);
    expect(await line(9)).toMatchObject({
      unitSantim: 120_000,
      kind: null,
      next: { qty: 10, unitSantim: 105_000 },
    });
    expect(await line(45)).toMatchObject({
      unitSantim: 105_000,
      kind: "wholesale",
      next: { qty: 50, unitSantim: 90_000 },
    });
    expect(await line(50)).toMatchObject({ unitSantim: 90_000, next: null });
  });

  it("counts colours together only when the shop says so", async () => {
    const productId = await productOf(s.variants[0]!);
    const [grey] = await db
      .insert(variants)
      .values({ shopId: s.shopId, productId, priceSantim: 120_000 })
      .returning();
    await db
      .insert(variantStock)
      .values({ shopId: s.shopId, variantId: grey!.id, branchId: s.branchId, onHand: 20 });
    await steps(s.variants[0]!);
    const both = [
      { variantId: s.variants[0]!, qty: 6 },
      { variantId: grey!.id, qty: 4 },
    ];
    expect((await priceLines(s.shopId, both)).get(grey!.id)!.unitSantim).toBe(105_000);
    await db.update(wholesale).set({ together: false });
    expect((await priceLines(s.shopId, both)).get(grey!.id)!.unitSantim).toBe(120_000);
  });

  it("takes the lower of a deal and a step, never both, and only while the day runs", async () => {
    await steps(s.variants[0]!);
    await deal(s.variants[0]!, 96_000);
    expect(await line(1)).toMatchObject({ unitSantim: 96_000, kind: "deal" });
    expect(await line(10)).toMatchObject({ unitSantim: 96_000, kind: "deal" });
    expect(await line(50)).toMatchObject({ unitSantim: 90_000, kind: "wholesale" });
    await db.update(dealDays).set({ endsAt: sql`now()` });
    expect(await line(1)).toMatchObject({ unitSantim: 120_000, kind: null });
    await db
      .update(dealDays)
      .set({ startsAt: sql`now() + interval '1 hour'`, endsAt: sql`now() + interval '2 hours'` });
    expect((await liveDeals([s.variants[0]!])).size).toBe(0);
  });

  it("goes back to the normal price when the switch is off or the shop is now cheaper", async () => {
    await deal(s.variants[0]!, 96_000);
    await setSwitch(owner.id, "deals", false, null);
    expect(await line(1)).toMatchObject({ unitSantim: 120_000, kind: null });
    await setSwitch(owner.id, "deals", true, null);
    await db.update(variants).set({ priceSantim: 90_000 }).where(eq(variants.id, s.variants[0]!));
    expect(await line(1)).toMatchObject({ unitSantim: 90_000, kind: null });
  });

  it("keeps every price the shop has had", async () => {
    await db.update(variants).set({ priceSantim: 110_000 }).where(eq(variants.id, s.variants[0]!));
    await db.update(variants).set({ sort: 3 }).where(eq(variants.id, s.variants[0]!));
    const kept = await db
      .select()
      .from(priceHistory)
      .where(eq(priceHistory.variantId, s.variants[0]!))
      .orderBy(priceHistory.id);
    expect(kept.map((k) => k.priceSantim)).toEqual([120_000, 110_000]);
  });
});

describe("ordering at a special price", () => {
  it("charges the deal and keeps the normal price beside it", async () => {
    const item = await deal(s.variants[0]!, 96_000);
    await expect(order([{ variantId: s.variants[0]!, qty: 1, priceSantim: 120_000 }])).rejects.toMatchObject({
      code: "price_changed",
      fields: { changed: [{ variantId: s.variants[0]!, priceSantim: 96_000 }] },
    });
    const o = await order([{ variantId: s.variants[0]!, qty: 2, priceSantim: 96_000 }]);
    expect(o).toMatchObject({ subtotalSantim: 192_000, totalSantim: 192_000, source: "cart" });
    const [l] = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
    expect(l).toMatchObject({
      unitPriceSantim: 96_000,
      normalPriceSantim: 120_000,
      priceKind: "deal",
      dealItemId: item,
    });
  });

  it("sells wholesale above the usual limit, and nothing else", async () => {
    await expect(order([{ variantId: s.variants[0]!, qty: 50, priceSantim: 120_000 }])).rejects.toMatchObject(
      {
        code: "validation_failed",
      },
    );
    await steps(s.variants[0]!);
    const o = await order([{ variantId: s.variants[0]!, qty: 50, priceSantim: 90_000 }]);
    expect(o.totalSantim).toBe(4_500_000);
  });

  it("refuses fewer than the first step when the item is wholesale only", async () => {
    await steps(s.variants[0]!, { only: true });
    await expect(order([{ variantId: s.variants[0]!, qty: 9, priceSantim: 120_000 }])).rejects.toMatchObject({
      message: "The shop sells this from 10 pieces.",
    });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 200, held: 0 });
  });

  it("takes a discount code off items at the normal price only", async () => {
    await deal(s.variants[0]!, 96_000);
    await addDiscount(s.shopId, owner.id, {
      code: "HANA10",
      percent: 10,
      amountSantim: null,
      minSantim: 0,
      maxUses: null,
      oncePerBuyer: false,
      endsAt: null,
    });
    await expect(
      order([{ variantId: s.variants[0]!, qty: 1, priceSantim: 96_000 }], {
        discountCode: "HANA10",
        discountSantim: 9_600,
      }),
    ).rejects.toMatchObject({ fields: { discountCode: "Special" } });
    const o = await order(
      [
        { variantId: s.variants[0]!, qty: 1, priceSantim: 96_000 },
        { variantId: s.variants[1]!, qty: 1, priceSantim: 50_000 },
      ],
      { discountCode: "HANA10", discountSantim: 5_000 },
    );
    expect(o.totalSantim).toBe(96_000 + 50_000 - 5_000);
  });
});

describe("pieces put aside", () => {
  const won = (qty = 1) =>
    db.transaction((tx) =>
      placeOrder(
        s.shop,
        s.shopId,
        buyer,
        { items: [{ variantId: s.variants[1]!, qty, priceSantim: 1 }], fulfilment: "pickup" },
        {
          source: "auction",
          variantId: s.variants[1]!,
          qty,
          unitPriceSantim: 30_000,
          normalPriceSantim: 50_000,
          tx,
        },
      ),
    );

  it("can't be sold twice, don't make the item look busy, and can be given back", async () => {
    const v = s.variants[1]!;
    expect(await db.transaction((tx) => putAside(tx, s.shopId, v, 4))).toBe(true);
    expect(await db.transaction((tx) => putAside(tx, s.shopId, v, 2))).toBe(false);
    const o = await order([{ variantId: v, qty: 1, priceSantim: 50_000 }]);
    expect(o.status).toBe("new");
    await expect(order([{ variantId: v, qty: 1, priceSantim: 50_000 }])).rejects.toMatchObject({
      code: "out_of_stock",
    });
    await db.transaction((tx) => giveBack(tx, s.shopId, v, 4));
    expect(await stockOf(v)).toEqual({ onHand: 5, held: 1 });
  });

  it("become an order at the price that was won, held until it ends", async () => {
    const v = s.variants[1]!;
    await expect(won()).rejects.toMatchObject({ code: "out_of_stock" });
    await db.transaction((tx) => putAside(tx, s.shopId, v, 1));
    const o = await won();
    expect(o).toMatchObject({ source: "auction", totalSantim: 30_000, stockState: "held" });
    const [l] = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
    expect(l).toMatchObject({ unitPriceSantim: 30_000, normalPriceSantim: 50_000, priceKind: "auction" });
    const [aside] = await db.select().from(variantStock).where(eq(variantStock.variantId, v));
    expect(aside).toMatchObject({ held: 1, setAside: 0 });
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff", userId: owner.id });
    expect(await stockOf(v)).toEqual({ onHand: 4, held: 0 });
  });

  it("skip the limit of open orders, and a cancel is a mark", async () => {
    const v = s.variants[1]!;
    for (let i = 0; i < 3; i++) await order([{ variantId: s.variants[0]!, qty: 1, priceSantim: 120_000 }]);
    await db.transaction((tx) => putAside(tx, s.shopId, v, 1));
    const o = await won();
    await cancelByBuyer(s.shop, s.shopId, buyer.id, o.publicId);
    expect(await stockOf(v)).toEqual({ onHand: 5, held: 0 });
    const marks = await db.execute(sql`select status, why, about from strikes`);
    expect([...marks]).toEqual([{ status: "counts", why: "cancelled", about: `order:${o.id}` }]);
    expect((await db.select().from(orders)).length).toBe(4);
  });
});
