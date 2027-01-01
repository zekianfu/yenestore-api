import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { moneyEntries, orderItems, outbox, shopMembers, shops, variants } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { addisToday } from "./admin-reports";
import { lateness } from "./credit";
import { nextMonth, periodOf, repeatSweep, totals } from "./money";
import { summarySweep, shopReportFile } from "./shop-report";
import type { User } from "./users";

const app = createApp();
let owner: User, manager: User, staff: User, buyer: User, s: TestShop;

const call = async (who: User, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const m = (path: string) => `/manage/kidus${path}`;
let key = 0;
const sale = (over: Record<string, unknown> = {}) => ({
  clientKey: `sale-key-${++key}`,
  items: [{ variantId: s.variants[0], qty: 2 }],
  discountSantim: 0,
  totalSantim: 200_000,
  cashSantim: 200_000,
  telebirrSantim: 0,
  creditSantim: 0,
  ...over,
});
/** A buyer's order, taken all the way to delivered. */
async function deliver(qty = 1) {
  const placed = await call(buyer, "POST", "/shops/kidus/orders", {
    clientKey: `order-key-${++key}-000000`,
    items: [{ variantId: s.variants[0], qty, priceSantim: 100_000 }],
    fulfilment: "pickup",
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const { body } = await call(owner, "GET", m("/orders"));
  const number = body.orders[0].number;
  for (const to of ["confirmed", "ready_for_pickup", "delivered"])
    expect((await call(owner, "POST", m(`/orders/${number}/status`), { to })).status).toBe(200);
  return number;
}

beforeEach(async () => {
  await resetDb();
  [owner, manager, staff, buyer] = [await makeUser(), await makeUser(), await makeUser(), await makeUser()];
  s = await makeShop("kidus", owner, [
    { name: "Dress", priceSantim: 100_000, stock: 10 },
    { name: "Shoes", priceSantim: 250_000, stock: 5 },
  ]);
  await db.insert(shopMembers).values([
    { shopId: s.shopId, userId: manager.id, role: "manager" },
    { shopId: s.shopId, userId: staff.id, role: "staff" },
  ]);
});

describe("selling in the shop", () => {
  it("takes the items out of stock, once, even when Save is pressed twice", async () => {
    const body = sale();
    const both = await Promise.all([
      call(staff, "POST", m("/sales"), body),
      call(staff, "POST", m("/sales"), body),
    ]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both[0].body.id).toBe(both[1].body.id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 8, held: 0 });
  });

  it("never sells what isn't there, or what a new order holds", async () => {
    await call(buyer, "POST", "/shops/kidus/orders", {
      clientKey: "hold-key-0000001",
      items: [{ variantId: s.variants[0], qty: 9, priceSantim: 100_000 }],
      fulfilment: "pickup",
    });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 9 });
    const r = await call(staff, "POST", m("/sales"), sale());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("out_of_stock");
    // And two sellers after the last ones: one gets them.
    const last = { items: [{ variantId: s.variants[1], qty: 3 }], totalSantim: 750_000, cashSantim: 750_000 };
    const two = await Promise.all([
      call(staff, "POST", m("/sales"), sale(last)),
      call(owner, "POST", m("/sales"), sale(last)),
    ]);
    expect(two.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 2, held: 0 });
  });

  it("refuses a changed price, a split that doesn't add up, and credit without a person", async () => {
    await db.update(variants).set({ priceSantim: 120_000 }).where(eq(variants.id, s.variants[0]!));
    expect((await call(staff, "POST", m("/sales"), sale())).body.error.code).toBe("price_changed");
    const t = { totalSantim: 240_000 };
    expect((await call(staff, "POST", m("/sales"), sale({ ...t, cashSantim: 1 }))).status).toBe(422);
    expect(
      (await call(staff, "POST", m("/sales"), sale({ ...t, cashSantim: 0, creditSantim: 240_000 }))).status,
    ).toBe(422);
    expect(
      (
        await call(
          staff,
          "POST",
          m("/sales"),
          sale({ discountSantim: 240_000, totalSantim: 0, cashSantim: 0 }),
        )
      ).status,
    ).toBe(422);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
  });

  it("taking a sale back returns the stock and the credit; staff only their own of today", async () => {
    const r = await call(owner, "POST", m("/sales"), {
      ...sale({ cashSantim: 50_000, creditSantim: 150_000 }),
      person: { name: "Abebe", phone: "0911000001" },
    });
    expect(r.status).toBe(201);
    expect((await call(staff, "DELETE", m(`/sales/${r.body.id}`))).status).toBe(403);
    expect((await call(manager, "DELETE", m(`/sales/${r.body.id}`))).status).toBe(200);
    expect((await call(manager, "DELETE", m(`/sales/${r.body.id}`))).status).toBe(409);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
    expect((await call(owner, "GET", m("/credit"))).body.owedSantim).toBe(0);
    expect((await totals(s.shopId, periodOf("today").range)).salesSantim).toBe(0);
  });

  it("another shop's items, sales and people can't be reached", async () => {
    const other = await makeUser();
    const o = await makeShop("selam", other, [{ name: "Bag", priceSantim: 100_000, stock: 3 }]);
    expect(
      (await call(owner, "POST", m("/sales"), sale({ items: [{ variantId: o.variants[0], qty: 2 }] })))
        .status,
    ).toBe(409);
    const mine = await call(owner, "POST", m("/sales"), {
      ...sale({ cashSantim: 0, creditSantim: 200_000 }),
      person: { name: "Abebe" },
    });
    expect((await call(other, "GET", `/manage/selam/sales/${mine.body.id}`)).status).toBe(404);
    const person = (await call(owner, "GET", m("/credit"))).body.people[0].id;
    expect((await call(other, "GET", `/manage/selam/credit/${person}`)).status).toBe(404);
    expect(
      (
        await call(other, "POST", `/manage/selam/credit/${person}/paid`, {
          amountSantim: 1,
          paidWith: "cash",
        })
      ).status,
    ).toBe(404);
    for (const path of ["/home", "/money", "/entries", "/credit", "/day", "/stock"])
      expect((await call(other, "GET", m(path))).status, path).toBe(403);
    expect((await call(buyer, "GET", m("/home"))).status).toBe(403);
  });
});

describe("profit", () => {
  it("is sales minus what the items cost minus expenses", async () => {
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 60_000 }],
    });
    await deliver(1);
    await call(staff, "POST", m("/sales"), sale());
    const today = addisToday();
    const entry = (over: object) => ({
      kind: "expense",
      category: "rent",
      amountSantim: 30_000,
      day: today,
      paidWith: "cash",
      ...over,
    });
    expect((await call(owner, "POST", m("/entries"), entry({}))).status).toBe(201);
    // A sale written in as an amount; and goods bought, which are not an expense.
    await call(owner, "POST", m("/entries"), entry({ kind: "sale", category: null, amountSantim: 50_000 }));
    await call(owner, "POST", m("/entries"), entry({ kind: "stock", category: null, amountSantim: 999_000 }));
    const { body } = await call(owner, "GET", m("/money?period=today"));
    expect(body.now).toMatchObject({
      ordersSantim: 100_000,
      shopSalesSantim: 250_000,
      salesSantim: 350_000,
      costSantim: 180_000,
      expensesSantim: 30_000,
      stockBoughtSantim: 999_000,
      itemsNoCost: 0,
      profitSantim: 140_000,
    });
    expect((await call(owner, "GET", m("/home"))).body.days.at(-1)).toEqual({ day: today, santim: 350_000 });
    const list = (await call(owner, "GET", m("/entries?period=today"))).body.entries;
    expect(list.map((e: { what: string }) => e.what).sort()).toEqual([
      "expense",
      "order",
      "sale",
      "shop_sale",
      "stock",
    ]);
    expect((await call(owner, "GET", m("/entries?period=today&only=out"))).body.entries).toHaveLength(2);
  });

  it("keeps the cost of the day it was sold, and counts items with no cost", async () => {
    await deliver(1);
    expect((await call(owner, "GET", m("/money?period=today"))).body.now).toMatchObject({
      costSantim: 0,
      itemsNoCost: 1,
    });
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 60_000 }],
    });
    // Filled in later: it counts for the earlier sale too.
    expect((await call(owner, "GET", m("/money?period=today"))).body.now.costSantim).toBe(60_000);
    await deliver(1);
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 80_000 }],
    });
    const rows = await db.select({ c: orderItems.unitCostSantim }).from(orderItems).orderBy(orderItems.id);
    expect(rows.map((r) => r.c)).toEqual([null, 60_000]);
    expect((await call(owner, "GET", m("/money?period=today"))).body.now.costSantim).toBe(140_000);
  });

  it("is the owner's: managers only when allowed, staff never, buyers never see a cost", async () => {
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 60_000 }],
    });
    await call(owner, "POST", m("/sales"), sale());
    await call(owner, "POST", m("/stock/arrived"), {
      variantId: s.variants[1],
      qty: 2,
      unitCostSantim: 90_000,
      paidWith: "cash",
    });
    const id = s.productPublicIds[0];
    const hidden = async (who: User) => {
      const all = JSON.stringify([
        (await call(who, "GET", m("/home"))).body,
        (await call(who, "GET", m("/money"))).body,
        (await call(who, "GET", m("/stock"))).body,
        (await call(who, "GET", m("/entries"))).body,
        (await call(who, "GET", m(`/products/${id}`))).body,
      ]);
      return !/costSantim|profitSantim|paidSantim|stockBought|"stock"/.test(all);
    };
    expect(await hidden(manager)).toBe(true);
    expect(await hidden(staff)).toBe(true);
    expect(await hidden(owner)).toBe(false);
    expect((await call(staff, "GET", m("/money"))).status).toBe(403);
    // Salaries and rent are not for a seller either.
    expect(Object.keys((await call(staff, "GET", m("/home"))).body.now).sort()).toEqual(
      ["orders", "ordersSantim", "salesSantim", "shopSales", "shopSalesSantim"].sort(),
    );
    expect((await call(staff, "POST", m("/entries"), {})).status).toBe(403);
    expect(
      (await call(manager, "PUT", m("/stock/costs"), { costs: [{ variantId: 1, costSantim: 1 }] })).status,
    ).toBe(403);
    expect((await call(manager, "POST", m("/money/excel"))).status).toBe(403);
    expect((await call(manager, "PUT", m("/money/settings"), { managersSeeProfit: true })).status).toBe(403);
    expect((await call(owner, "PUT", m("/money/settings"), { managersSeeProfit: true })).status).toBe(200);
    expect(await hidden(manager)).toBe(false);
    expect(await hidden(staff)).toBe(true);
    for (const path of [`/shops/kidus/products/${id}`, "/shops/kidus/products"])
      expect(JSON.stringify((await call(buyer, "GET", path)).body)).not.toMatch(/cost/i);
  });

  it("a manager who can't see costs saves a product without losing its cost", async () => {
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 60_000 }],
    });
    const id = s.productPublicIds[0];
    const p = (await call(manager, "GET", m(`/products/${id}`))).body;
    const body = (v: object) => ({
      name: "Dress new",
      categoryId: p.categoryId,
      description: null,
      facts: {},
      optionNames: [],
      photos: [],
      status: "active",
      version: p.version,
      variants: [
        { id: p.variants[0].id, options: [], priceSantim: 110_000, onHand: 10, onHandSeen: 10, ...v },
      ],
    });
    expect((await call(manager, "PUT", m(`/products/${id}`), body({ costSantim: 5 }))).status).toBe(403);
    expect((await call(manager, "PUT", m(`/products/${id}`), body({}))).status).toBe(200);
    expect((await call(owner, "GET", m(`/products/${id}`))).body.variants[0].costSantim).toBe(60_000);
  });
});

describe("stock arriving", () => {
  it("raises the stock, averages the cost and writes down what was paid; can be taken back", async () => {
    await call(owner, "PUT", m("/stock/costs"), {
      costs: [{ variantId: s.variants[0], costSantim: 100_000 }],
    });
    const r = await call(owner, "POST", m("/stock/arrived"), {
      variantId: s.variants[0],
      qty: 10,
      unitCostSantim: 120_000,
      paidWith: "telebirr",
    });
    expect(r.body).toEqual({ onHand: 20 });
    const [v] = await db.select().from(variants).where(eq(variants.id, s.variants[0]!));
    expect(v!.costSantim).toBe(110_000);
    const [e] = await db.select().from(moneyEntries);
    expect(e).toMatchObject({ kind: "stock", amountSantim: 1_200_000, qty: 10, paidWith: "telebirr" });
    expect((await call(owner, "DELETE", m(`/entries/${e!.id}`))).status).toBe(200);
    expect((await stockOf(s.variants[0]!)).onHand).toBe(10);
    const [back] = await db.select().from(variants).where(eq(variants.id, s.variants[0]!));
    expect(back!.costSantim).toBe(100_000);
    expect((await call(owner, "DELETE", m(`/entries/${e!.id}`))).status).toBe(404);
  });

  it("keeps the cost of goods that came later at the same price", async () => {
    const arrive = () =>
      call(owner, "POST", m("/stock/arrived"), {
        variantId: s.variants[0],
        qty: 10,
        unitCostSantim: 120_000,
        paidWith: "cash",
      });
    const cost = async () =>
      (await db.select().from(variants).where(eq(variants.id, s.variants[0]!)))[0]!.costSantim;
    await call(owner, "PUT", m("/stock/costs"), { costs: [{ variantId: s.variants[0], costSantim: null }] });
    await arrive();
    await arrive();
    const [first, second] = await db.select().from(moneyEntries).orderBy(moneyEntries.id);
    await call(owner, "DELETE", m(`/entries/${first!.id}`));
    expect(await cost()).toBe(120_000);
    await db
      .update(moneyEntries)
      .set({ voidedAt: null, voidedBy: null })
      .where(eq(moneyEntries.id, first!.id));
    // The other way round: the later goods go first, then the first ones with their cost.
    await call(owner, "DELETE", m(`/entries/${second!.id}`));
    expect(await cost()).toBe(120_000);
    await call(owner, "DELETE", m(`/entries/${first!.id}`));
    expect(await cost()).toBeNull();
  });
});

describe("saving again after a lost answer", () => {
  it("doesn't say a credit sale is saved when it stands on somebody else", async () => {
    const on = (person: object) =>
      call(owner, "POST", m("/sales"), {
        ...sale({ cashSantim: 0, creditSantim: 200_000, person }),
        clientKey: "credit-sale-key-1",
      });
    const first = await on({ name: "Hana  Tadesse" });
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    expect((await on({ name: "Hana Tadesse" })).body.id).toBe(first.body.id);
    expect((await on({ name: "Sara Kebede" })).status).toBe(409);
  });

  it("writes goods, an expense, a debt and a payment once", async () => {
    const twice = async (path: string, body: object) => {
      const same = { ...body, clientKey: `form-key-${++key}-00000000` };
      const both = await Promise.all([
        call(owner, "POST", m(path), same),
        call(owner, "POST", m(path), same),
      ]);
      expect(both[0].status, JSON.stringify(both[0].body)).toBeLessThan(300);
      expect(both[1].status).toBe(both[0].status);
      return both.map((r) => r.body);
    };
    await twice("/stock/arrived", {
      variantId: s.variants[0],
      qty: 10,
      unitCostSantim: 1000,
      paidWith: "cash",
    });
    expect((await stockOf(s.variants[0]!)).onHand).toBe(20);
    const [a, b] = await twice("/entries", {
      kind: "expense",
      category: "rent",
      day: addisToday(),
      amountSantim: 5_000,
      paidWith: "cash",
      everyMonth: true,
    });
    expect(a.id).toBe(b.id);
    expect(await db.select().from(moneyEntries)).toHaveLength(2);
    expect((await call(owner, "GET", m("/repeats"))).body.repeats).toHaveLength(1);
    const [p] = await twice("/credit", { person: { name: "Hana" }, amountSantim: 50_000 });
    await twice(`/credit/${p.id}/paid`, { amountSantim: 20_000, paidWith: "cash" });
    expect((await call(owner, "GET", m("/credit"))).body.owedSantim).toBe(30_000);
  });

  it("a sale changed after it was saved is refused, not reported as saved", async () => {
    const body = sale();
    expect((await call(staff, "POST", m("/sales"), body)).status).toBe(201);
    const changed = { ...body, cashSantim: 0, telebirrSantim: 200_000 };
    expect((await call(staff, "POST", m("/sales"), changed)).status).toBe(409);
  });

  it("refuses a day that doesn't exist", async () => {
    const r = await call(owner, "POST", m("/credit"), {
      person: { name: "Hana" },
      amountSantim: 50_000,
      dueDay: "2027-02-31",
    });
    expect(r.status).toBe(422);
  });
});

describe("the credit book", () => {
  it("payments settle the oldest debt first", () => {
    const given = [
      { santim: 100, due: "2027-01-01" },
      { santim: 200, due: "2027-01-10" },
      { santim: 50, due: null },
    ];
    expect(lateness(given, 0, "2027-01-05")).toEqual({
      lateSantim: 100,
      lateSince: "2027-01-01",
      nextDue: "2027-01-10",
    });
    expect(lateness(given, 150, "2027-01-20")).toMatchObject({ lateSantim: 150, lateSince: "2027-01-10" });
    // Due today is not late yet.
    expect(lateness(given, 100, "2027-01-10").lateSantim).toBe(0);
    expect(lateness(given, 350, "2027-02-10").lateSantim).toBe(0);
  });

  it("knows a person by phone, and never takes back more than is owed", async () => {
    const credit = { cashSantim: 0, creditSantim: 200_000 };
    for (const phone of ["0911000001", "+251 911 00 00 01"])
      expect(
        (await call(staff, "POST", m("/sales"), { ...sale(credit), person: { name: "Abebe", phone } }))
          .status,
      ).toBe(201);
    const { body } = await call(staff, "GET", m("/credit"));
    expect(body.people).toHaveLength(1);
    expect(body.owedSantim).toBe(400_000);
    const id = body.people[0].id;
    const pay = (amountSantim: number) =>
      call(staff, "POST", m(`/credit/${id}/paid`), { amountSantim, paidWith: "cash" });
    expect((await pay(400_001)).status).toBe(422);
    const at = await Promise.all([pay(300_000), pay(300_000)]);
    expect(at.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await call(staff, "GET", m(`/credit/${id}`))).body.owesSantim).toBe(100_000);
    // Money paid back is not a second sale.
    expect((await totals(s.shopId, periodOf("today").range)).salesSantim).toBe(400_000);
  });

  it("the bot reminds only a real buyer of this shop, at most every 3 days", async () => {
    const give = async (phone: string) =>
      (await call(owner, "POST", m("/credit"), { person: { name: "Buyer", phone }, amountSantim: 90_000 }))
        .body.id;
    const stranger = await makeUser();
    const a = await give(stranger.phone!);
    expect((await call(owner, "POST", m(`/credit/${a}/remind`))).status).toBe(409);
    await deliver(1);
    const b = await give(buyer.phone!);
    expect((await call(owner, "GET", m(`/credit/${b}`))).body.canRemind).toBe(true);
    expect((await call(owner, "POST", m(`/credit/${b}/remind`))).status).toBe(200);
    expect((await call(owner, "POST", m(`/credit/${b}/remind`))).status).toBe(409);
    const sent = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.dedupeKey} like 'credit%'`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chatId: buyer.id });
    expect(String(sent[0]!.payload.text)).toContain("900 ETB left to pay");
  });
});

describe("closing the day", () => {
  it("expects the drawer, the cash in and the cash out, and tells how far off the count is", async () => {
    await deliver(1); // +1,000 cash
    await call(staff, "POST", m("/sales"), sale({ cashSantim: 150_000, telebirrSantim: 50_000 })); // +1,500
    const c = await call(staff, "POST", m("/sales"), {
      ...sale({ cashSantim: 0, creditSantim: 200_000 }),
      person: { name: "Abebe" },
    });
    expect(c.status).toBe(201);
    const id = (await call(staff, "GET", m("/credit"))).body.people[0].id;
    await call(staff, "POST", m(`/credit/${id}/paid`), { amountSantim: 50_000, paidWith: "cash" }); // +500
    const day = addisToday();
    const out = { kind: "expense", category: "riders", day };
    await call(owner, "POST", m("/entries"), { ...out, amountSantim: 30_000, paidWith: "cash" }); // −300
    await call(owner, "POST", m("/entries"), { ...out, amountSantim: 99_000, paidWith: "telebirr" });
    const { now } = (await call(staff, "GET", m("/day"))).body;
    expect(now).toMatchObject({
      cashOrdersSantim: 100_000,
      cashSalesSantim: 150_000,
      cashCreditSantim: 50_000,
      paidOutSantim: 30_000,
    });
    const close = (over: object) =>
      call(staff, "POST", m("/day"), {
        openingSantim: 200_000,
        expectedSantim: 470_000,
        countedSantim: 465_000,
        note: "Change",
        ...over,
      });
    expect((await close({ expectedSantim: 1 })).status).toBe(409);
    expect((await close({})).body.closed).toMatchObject({ diffSantim: -5_000, note: "Change" });
    // Counted again the same day: the second count replaces the first.
    expect((await close({ countedSantim: 470_000 })).body.closed.diffSantim).toBe(0);
    expect((await call(owner, "GET", m("/home"))).body.closedToday).toEqual({ diffSantim: 0 });
  });

  it("an expense written in late, for a day already counted, leaves today's drawer alone", async () => {
    const spend = (day: string, amountSantim: number) =>
      call(owner, "POST", m("/entries"), {
        kind: "expense",
        category: "other",
        day,
        amountSantim,
        paidWith: "cash",
      });
    const ago = (n: number) => new Date(Date.parse(addisToday()) - n * 86_400_000).toISOString().slice(0, 10);
    const paidOut = async () => (await call(staff, "GET", m("/day"))).body.now.paidOutSantim;
    // Never closed before: only today counts.
    expect((await spend(ago(3), 5_000)).status).toBe(201);
    expect(await paidOut()).toBe(0);
    await call(staff, "POST", m("/day"), { openingSantim: 0, expectedSantim: 0, countedSantim: 0 });
    await db.execute(sql`update day_closings set day = day - 2, closed_at = closed_at - interval '2 days'`);
    // Before that count: gone already then. After it, and never counted: counts now.
    await spend(ago(3), 7_000);
    expect(await paidOut()).toBe(0);
    await spend(ago(1), 9_000);
    expect(await paidOut()).toBe(9_000);
    // On the counted day itself, written in days later: gone at that count too.
    await spend(ago(2), 4_000);
    expect(await paidOut()).toBe(9_000);
  });

  it("the next day starts from the last count, and days nobody closed are counted with it", async () => {
    const r = await call(staff, "POST", m("/sales"), sale());
    await call(staff, "POST", m("/day"), {
      openingSantim: 0,
      expectedSantim: 200_000,
      countedSantim: 200_000,
    });
    // As if that was two days ago, with a sale yesterday.
    await db.execute(sql`update day_closings set day = day - 2, closed_at = closed_at - interval '2 days'`);
    await db.execute(sql`update shop_sales set day = day - 2, created_at = created_at - interval '3 days'`);
    await call(staff, "POST", m("/sales"), sale());
    await db.execute(
      sql`update shop_sales set day = day - 1, created_at = created_at - interval '1 day' where id > ${r.body.id}`,
    );
    let now = (await call(staff, "GET", m("/day"))).body.now;
    expect(now).toMatchObject({ openingSantim: 200_000, cashSalesSantim: 200_000 });
    // The first sale, already counted, is taken back today: its cash leaves the drawer.
    await call(owner, "DELETE", m(`/sales/${r.body.id}`));
    now = (await call(staff, "GET", m("/day"))).body.now;
    expect(now.cashSalesSantim).toBe(0);
  });
});

describe("repeating expenses and summaries", () => {
  it("a 31st falls on the last day of shorter months", () => {
    expect(nextMonth("2027-01-31", 31)).toBe("2027-02-28");
    expect(nextMonth("2027-02-28", 31)).toBe("2027-03-31");
    expect(nextMonth("2027-12-05", 5)).toBe("2028-01-05");
  });

  it("this month is compared with the same days of last month", () => {
    const now = new Date("2027-03-31T10:00:00Z");
    expect(periodOf("month", undefined, undefined, now)).toEqual({
      range: { from: "2027-03-01", to: "2027-03-31" },
      before: { from: "2027-02-01", to: "2027-02-28" },
    });
  });

  it("each month's entry is made once, and stops when asked", async () => {
    const day = addisToday();
    await call(owner, "POST", m("/entries"), {
      kind: "expense",
      category: "rent",
      amountSantim: 1_200_000,
      day,
      paidWith: "bank",
      everyMonth: true,
    });
    const later = new Date(`${nextMonth(day, Number(day.slice(8)))}T09:00:00Z`);
    const made = await Promise.all([repeatSweep(later), repeatSweep(later)]);
    expect(made[0]! + made[1]!).toBe(1);
    expect(await repeatSweep(later)).toBe(0);
    const id = (await call(owner, "GET", m("/repeats"))).body.repeats[0].id;
    expect((await call(owner, "DELETE", m(`/repeats/${id}`))).status).toBe(200);
    expect(await repeatSweep(new Date(later.getTime() + 40 * 86_400_000))).toBe(0);
  });

  it("the evening summary goes once to the owner only, and not when switched off or nothing happened", async () => {
    const day = addisToday();
    const at = (h: string) => new Date(`${day}T${h}:00+03:00`);
    expect(await summarySweep(at("20:30"))).toBe(0);
    await call(owner, "POST", m("/sales"), sale());
    expect(await summarySweep(at("19:30"))).toBe(0);
    expect(await summarySweep(at("20:30"))).toBe(1);
    expect(await summarySweep(at("21:30"))).toBe(0);
    const sent = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.dedupeKey} like '%evening%'`);
    expect(sent.map((x) => x.chatId)).toEqual([owner.id]);
    expect(String(sent[0]!.payload.text)).toContain("Sales: 2,000 ETB");
    expect(String(sent[0]!.payload.text)).toContain("2 sold without a cost");
    await db.delete(outbox);
    await call(owner, "PUT", m("/money/settings"), { eveningSummary: false });
    expect(await summarySweep(at("20:30"))).toBe(0);
  });

  it("the Excel file is only for those who may see the profit when it is sent", async () => {
    await call(owner, "POST", m("/sales"), sale());
    expect((await call(owner, "POST", m("/money/excel?period=today"))).status).toBe(201);
    const day = addisToday();
    const file = await shopReportFile(s.shopId, owner.id, day, day);
    expect(file!.data.length).toBeGreaterThan(1000);
    expect(await shopReportFile(s.shopId, manager.id, day, day)).toBeNull();
    expect(await shopReportFile(s.shopId, buyer.id, day, day)).toBeNull();
    await db.delete(shopMembers).where(eq(shopMembers.userId, owner.id));
    expect(await shopReportFile(s.shopId, owner.id, day, day)).toBeNull();
    expect(await db.select().from(shops)).toHaveLength(1);
  });
});
