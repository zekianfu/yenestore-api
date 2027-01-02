import { and, eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auditLog,
  dealDays,
  dealItems,
  dealPrices,
  dealReminders,
  orderItems,
  outbox,
  payments,
  plans,
  platformStaff,
  priceHistory,
  productPhotos,
  products,
  shopFollows,
  shopMembers,
  shops,
  variants,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { confirmPayment, markRefunded, rejectPayment, setBilling } from "./billing";
import { cleanDeals, tellStarted } from "./deals";
import { setSwitch } from "./switches";
import type { User } from "./users";

// Storage is not running in tests: pretend uploaded keys exist.
const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => ({
  ...(await importActual<typeof import("./storage")>()),
  paperExists: async (key: string) => uploaded.has(key),
}));

const app = createApp();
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
let n = 0;
const receipt = (shopId: number) => {
  const k = `b/${shopId}/00000000-0000-4000-8000-${String(++n).padStart(12, "0")}.webp`;
  uploaded.add(k);
  return k;
};
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const DAY = {
  nameEn: "Genna deals",
  nameAm: "የገና ቅናሽ",
  minPercent: 15,
  maxItems: 2,
  topSantim: 50_000,
  topPlaces: 1,
  tell: true,
};

let admin: User, reviewer: User, support: User, owner: User, owner2: User, buyer: User;
let hana: TestShop, abel: TestShop;
beforeEach(async () => {
  await resetDb();
  uploaded.clear();
  [admin, reviewer, support, owner, owner2, buyer] = (await Promise.all(
    ["Zeki", "Rahel", "Sam", "Hana", "Abel", "Sara"].map((name) => makeUser({ name })),
  )) as [User, User, User, User, User, User];
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
    { userId: support.id, role: "support" },
  ]);
  hana = await makeShop("hana-bags", owner, [
    { name: "Tote", priceSantim: 120_000, stock: 60 },
    { name: "Purse", priceSantim: 50_000, stock: 5 },
    { name: "Belt", priceSantim: 30_000, stock: 5 },
  ]);
  abel = await makeShop("abel", owner2, [{ name: "Case", priceSantim: 40_000, stock: 9 }]);
  // The prices above are as old as the shops themselves would be.
  await db.update(priceHistory).set({ at: sql`now() - interval '60 days'` });
  await setBilling(admin.id, { payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" } });
});

const makeDay = async (extra: object = {}) =>
  call(admin, "POST", "/admin/deals", { ...DAY, startsAt: hours(24), endsAt: hours(48), ...extra });
const day = async (extra: object = {}) => (await makeDay(extra)).body.id as number;
const send = (who: User, s: TestShop, id: number, items: unknown[]) =>
  call(who, "POST", `/manage/${s.shop.code}/deals/${id}/items`, { items });
const tote = () => ({ publicId: hana.productPublicIds[0]!, percent: 20 });
const itemOf = async (s: TestShop, i = 0) =>
  (
    await db
      .select()
      .from(dealItems)
      .where(eq(dealItems.productId, sql`(select product_id from variants where id = ${s.variants[i]!})`))
  )[0]!;
const decide = (who: User, id: number, body: object = { ok: true }) =>
  call(who, "POST", `/admin/deal-items/${id}/decide`, body);
/** Moves a day so that it runs now. */
const start = (id: number) =>
  db
    .update(dealDays)
    .set({ startsAt: sql`now() - interval '1 hour'`, endsAt: sql`now() + interval '5 hours'` })
    .where(eq(dealDays.id, id));
const running = async () => {
  const id = await day();
  await send(owner, hana, id, [tote()]);
  await decide(reviewer, (await itemOf(hana)).id);
  await start(id);
  return id;
};
const top = (who: User, s: TestShop, itemId: number, extra: object = {}) =>
  call(who, "POST", `/manage/${s.shop.code}/deal-items/${itemId}/top`, {
    method: "telebirr",
    reference: `FT${String(++n).padStart(8, "0")}`,
    receiptKey: receipt(s.shopId),
    amountSantim: 50_000,
    ...extra,
  });

describe("choosing items", () => {
  it("shows each item with its own photo and its own number left", async () => {
    const id = await day();
    const [belt] = await db.select().from(products).where(eq(products.publicId, hana.productPublicIds[2]!));
    await db.insert(productPhotos).values({ shopId: hana.shopId, productId: belt!.id, url: "p/belt.jpg" });
    const { body } = await call(owner, "GET", `/manage/hana-bags/deals/${id}/choices`);
    expect(body.items.map((i: Json) => [i.name, i.left])).toEqual([
      ["Belt", 5],
      ["Purse", 5],
      ["Tote", 60],
    ]);
  });
});

describe("the team's days", () => {
  it("are made by the main admins only, logged, and never at the same time", async () => {
    expect((await makeDay()).status).toBe(200);
    expect(
      (await call(reviewer, "POST", "/admin/deals", { ...DAY, startsAt: hours(99), endsAt: hours(120) }))
        .status,
    ).toBe(403);
    expect((await call(owner, "GET", "/admin/deals")).status).toBe(403);
    expect((await call(support, "GET", "/admin/deals")).body).toMatchObject({ canChange: false });
    expect((await makeDay({ startsAt: hours(40), endsAt: hours(60) })).status).toBe(409);
    const two = await Promise.all([
      makeDay({ startsAt: hours(60), endsAt: hours(70) }),
      makeDay({ startsAt: hours(65), endsAt: hours(75) }),
    ]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await makeDay({ startsAt: hours(200), endsAt: hours(199) })).status).toBe(422);
    const logged = await db.select().from(auditLog).where(eq(auditLog.action, "platform.deal_make"));
    expect(logged).toHaveLength(2);
  });

  it("keep their start, and never ask for more discount, once shops have sent items", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    const d = (await call(admin, "GET", `/admin/deals/${id}`)).body.day;
    const put = (x: object) =>
      call(admin, "PUT", `/admin/deals/${id}`, { ...DAY, startsAt: d.startsAt, endsAt: d.endsAt, ...x });
    expect((await put({ startsAt: hours(30) })).status).toBe(422);
    expect((await put({ minPercent: 30 })).status).toBe(422);
    expect((await put({ minPercent: 10, nameEn: "New name" })).status).toBe(200);
  });
});

describe("what a shop sends", () => {
  it("must be below the lowest price of 30 days, with the price in force when they began", async () => {
    const id = await day();
    const v = hana.variants[0]!;
    // 100,000 until 20 days ago, then raised to 120,000: 100,000 is what counts.
    await db.delete(priceHistory).where(eq(priceHistory.variantId, v));
    await db.insert(priceHistory).values([
      { shopId: hana.shopId, variantId: v, priceSantim: 90_000, at: sql`now() - interval '90 days'` },
      { shopId: hana.shopId, variantId: v, priceSantim: 100_000, at: sql`now() - interval '40 days'` },
      { shopId: hana.shopId, variantId: v, priceSantim: 120_000, at: sql`now() - interval '20 days'` },
    ]);
    const choices = (await call(owner, "GET", `/manage/hana-bags/deals/${id}/choices?q=tote`)).body.items;
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({
      knownSince: null,
      variants: [{ priceSantim: 120_000, lowestSantim: 100_000, mostSantim: 85_000 }],
    });
    const price = (p: number) =>
      send(owner, hana, id, [
        { publicId: hana.productPublicIds[0]!, prices: [{ variantId: v, priceSantim: p }] },
      ]);
    const refused = await price(95_000);
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toContain("ETB 850 or less");
    expect((await price(85_000)).status).toBe(200);
    expect(await db.select().from(dealPrices)).toMatchObject([{ priceSantim: 85_000, fromSantim: 100_000 }]);
  });

  it("says since when prices are known for a new item", async () => {
    const id = await day();
    await db.update(priceHistory).set({ at: sql`now() - interval '4 days'` });
    const choices = (await call(owner, "GET", `/manage/hana-bags/deals/${id}/choices`)).body.items;
    expect(choices[0].knownSince).not.toBeNull();
    await send(owner, hana, id, [tote()]);
    const seen = (await call(reviewer, "GET", `/admin/deals/${id}`)).body.items;
    expect(seen[0].knownSince).not.toBeNull();
  });

  it("is at most the day's number of items, also when two people send at once", async () => {
    const id = await day();
    const one = (i: number) => [{ publicId: hana.productPublicIds[i]!, percent: 20 }];
    expect((await send(owner, hana, id, [...one(0), ...one(1), ...one(2)])).status).toBe(422);
    const all = await Promise.all([0, 1, 2].map((i) => send(owner, hana, id, one(i))));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 422]);
    expect(await db.select().from(dealItems)).toHaveLength(2);
  });

  it("needs the switch, the plan, an open shop, and someone who may sell", async () => {
    const id = await day();
    const helper = await makeUser();
    await db.insert(shopMembers).values({ shopId: hana.shopId, userId: helper.id, role: "staff" });
    expect((await send(helper, hana, id, [tote()])).status).toBe(403);
    expect((await send(owner2, hana, id, [tote()])).status).toBe(403);
    expect((await send(buyer, hana, id, [tote()])).status).toBe(403);
    // Another shop's item isn't found here.
    expect((await send(owner2, abel, id, [tote()])).status).toBe(422);
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, hana.shopId));
    expect((await send(owner, hana, id, [tote()])).status).toBe(409);
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, hana.shopId));
    await setSwitch(admin.id, "deals", false, null);
    expect((await send(owner, hana, id, [tote()])).status).toBe(503);
    await setSwitch(admin.id, "deals", true, null);
    await db.insert(plans).values({ name: "Small", monthlySantim: 10_000, tools: [] });
    await setBilling(admin.id, { enabled: true });
    await db.update(shops).set({ planId: sql`(select id from plans)` });
    expect((await send(owner, hana, id, [tote()])).body.error.code).toBe("plan_limit");
  });

  it("can be taken out until the day starts, and sent again after it was declined", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    const i = await itemOf(hana);
    expect((await decide(reviewer, i.id, { ok: false, note: "The photo is of another bag." })).status).toBe(
      200,
    );
    await send(owner, hana, id, [{ ...tote(), percent: 30 }]);
    expect(await itemOf(hana)).toMatchObject({ id: i.id, status: "waiting", note: null });
    const out = (who: User, s = hana) =>
      call(who, "POST", `/manage/${s.shop.code}/deal-items/${i.id}/withdraw`);
    expect((await out(owner2, abel)).status).toBe(404);
    expect((await out(owner)).status).toBe(200);
    expect((await out(owner)).status).toBe(409);
    await send(owner, hana, id, [tote()]);
    await decide(reviewer, i.id);
    await start(id);
    expect((await out(owner)).status).toBe(409);
  });
});

describe("the team's decision", () => {
  it("is made once, never by someone of the shop or by support", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    const i = await itemOf(hana);
    expect((await decide(support, i.id)).status).toBe(403);
    expect((await decide(owner, i.id)).status).toBe(403);
    await db.insert(shopMembers).values({ shopId: hana.shopId, userId: reviewer.id, role: "staff" });
    expect((await decide(reviewer, i.id)).status).toBe(403);
    const both = await Promise.all([decide(admin, i.id), decide(admin, i.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "platform.deal_approve"))).toHaveLength(
      1,
    );
    expect((await call(admin, "GET", "/admin/dashboard")).body.dealItems).toBe(0);
  });

  it("looks again at the price: a normal price lowered since makes the discount too small", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    await db.update(variants).set({ priceSantim: 100_000 }).where(eq(variants.id, hana.variants[0]!));
    expect((await decide(reviewer, (await itemOf(hana)).id)).status).toBe(409);
  });
});

describe("top places", () => {
  it("are paid by the owner, sold once when two shops want the last one, and come first", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    await send(owner2, abel, id, [{ publicId: abel.productPublicIds[0]!, percent: 20 }]);
    const [a, b] = [await itemOf(hana), await itemOf(abel)];
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: abel.shopId, userId: manager.id, role: "manager" });
    expect((await top(manager, abel, b.id)).status).toBe(403);
    expect((await top(owner2, abel, a.id)).status).toBe(404);
    expect((await top(owner2, abel, b.id, { amountSantim: 40_000 })).status).toBe(409);
    expect((await top(owner2, abel, b.id, { receiptKey: receipt(hana.shopId) })).status).toBe(422);
    const both = await Promise.all([top(owner, hana, a.id), top(owner2, abel, b.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const [pay] = await db.select().from(payments);
    expect(pay).toMatchObject({ kind: "deal", amountSantim: 50_000, status: "waiting" });
    // It is checked on the Payments page with the others.
    const list = (await call(reviewer, "GET", "/admin/payments?status=waiting")).body;
    expect(JSON.stringify(list)).toContain('"kind":"deal"');
    // First the item, then its top place: money isn't taken for something that may be refused.
    await expect(confirmPayment(pay!.id, reviewer.id)).rejects.toMatchObject({ status: 409 });
    for (const i of [a, b]) await decide(reviewer, i.id);
    const twice = await Promise.allSettled([
      confirmPayment(pay!.id, reviewer.id),
      confirmPayment(pay!.id, admin.id),
    ]);
    expect(twice.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await start(id);
    const page = (await call(buyer, "GET", "/market/deals")).body;
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({ top: true });
    expect(page.items[1]).toMatchObject({ top: false });
  });

  it("are paid back when the day is called off, and nothing stays cheaper", async () => {
    const id = await running();
    const i = await itemOf(hana);
    await top(owner, hana, i.id);
    const [pay] = await db.select().from(payments);
    await confirmPayment(pay!.id, reviewer.id);
    expect(
      (await call(reviewer, "POST", `/admin/deals/${id}/cancel`, { note: "A holiday moved" })).status,
    ).toBe(403);
    expect((await call(admin, "POST", `/admin/deals/${id}/cancel`, { note: "A holiday moved" })).status).toBe(
      200,
    );
    expect((await call(admin, "POST", `/admin/deals/${id}/cancel`, { note: "A holiday moved" })).status).toBe(
      409,
    );
    const [after] = await db.select().from(payments);
    expect(after!.status).toBe("to_refund");
    await markRefunded(pay!.id, reviewer.id);
    expect((await db.select().from(payments))[0]!.status).toBe("refunded");
    const p = (await call(buyer, "GET", `/shops/hana-bags/products/${hana.productPublicIds[0]}`)).body;
    expect(p).toMatchObject({ dealEndsAt: null });
    expect((await call(buyer, "GET", "/market/deals")).body.day).toBeNull();
  });

  it("are free again when the money never came", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    const i = await itemOf(hana);
    await top(owner, hana, i.id);
    expect((await top(owner, hana, i.id)).status).toBe(409);
    const [pay] = await db.select().from(payments);
    await rejectPayment(pay!.id, reviewer.id, "We can't find it");
    expect((await itemOf(hana)).top).toBe(false);
    expect((await top(owner, hana, i.id)).status).toBe(200);
  });
});

describe("buyers", () => {
  it("see a day ahead and can ask to be told, then see its prices and how many are sold", async () => {
    const id = await day();
    await send(owner, hana, id, [tote()]);
    await decide(reviewer, (await itemOf(hana)).id);
    const ahead = (await call(buyer, "GET", "/market/deals?home=1")).body;
    expect(ahead).toMatchObject({ day: { id, running: false }, items: [], reminded: false });
    expect(ahead.day).not.toHaveProperty("tell");
    await call(buyer, "PUT", `/market/deals/${id}/remind`, { on: true });
    await call(buyer, "PUT", `/market/deals/${id}/remind`, { on: true });
    expect((await call(buyer, "GET", "/market/deals")).body.reminded).toBe(true);
    await start(id);
    const made = await call(buyer, "POST", "/shops/hana-bags/orders", {
      items: [{ variantId: hana.variants[0]!, qty: 3, priceSantim: 96_000 }],
      fulfilment: "pickup",
    });
    expect(made.status).toBe(201);
    const [line] = await db.select().from(orderItems);
    expect(line).toMatchObject({
      unitPriceSantim: 96_000,
      priceKind: "deal",
      dealItemId: (await itemOf(hana)).id,
    });
    const page = (await call(buyer, "GET", "/market/deals?type=phones")).body;
    expect(page.items).toMatchObject([{ priceFrom: 96_000, wasFrom: 120_000, salePct: 20, sold: 3, of: 60 }]);
    expect(page.types).toEqual([{ type: "phones", n: 1 }]);
    expect((await call(buyer, "GET", "/market/deals?type=clothing")).body.items).toEqual([]);
  });

  it("don't see items of a paused shop, hidden items, or anything with the switch off", async () => {
    await running();
    const count = async () => (await call(buyer, "GET", "/market/deals")).body.items.length;
    expect(await count()).toBe(1);
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, hana.shopId));
    expect(await count()).toBe(0);
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, hana.shopId));
    await db
      .update(products)
      .set({ status: "hidden" })
      .where(eq(products.publicId, hana.productPublicIds[0]!));
    expect(await count()).toBe(0);
    await db.update(products).set({ status: "active" });
    await setSwitch(admin.id, "deals", false, null);
    expect((await call(buyer, "GET", "/market/deals")).body.day).toBeNull();
    await setSwitch(admin.id, "deals", true, null);
  });

  it("get one message at the start: who asked, and followers when the team turned it on", async () => {
    const follower = await makeUser();
    const muted = await makeUser();
    await db.insert(shopFollows).values([
      { shopId: hana.shopId, userId: follower.id },
      { shopId: hana.shopId, userId: buyer.id },
      { shopId: hana.shopId, userId: muted.id, mutedUntil: sql`now() + interval '1 day'` },
    ]);
    const id = await running();
    await db.insert(dealReminders).values({ dealId: id, userId: buyer.id });
    await Promise.all([tellStarted(), tellStarted(), tellStarted()]);
    const sent = await db
      .select()
      .from(outbox)
      .where(like(outbox.dedupeKey, `many:deal${id}:%`));
    expect(sent.map((m) => m.chatId).sort()).toEqual([follower.id, buyer.id].sort());
    await db.update(dealDays).set({
      startsAt: sql`now() - interval '3 days'`,
      endsAt: sql`now() - interval '2 days'`,
    });
    await cleanDeals();
    expect(await db.select().from(dealReminders)).toHaveLength(0);
  });

  it("who asked are told even when followers aren't", async () => {
    const follower = await makeUser();
    await db.insert(shopFollows).values({ shopId: hana.shopId, userId: follower.id });
    const id = await running();
    await db.update(dealDays).set({ tell: false });
    await db.insert(dealReminders).values({ dealId: id, userId: buyer.id });
    await tellStarted();
    const sent = await db
      .select()
      .from(outbox)
      .where(and(like(outbox.dedupeKey, `many:deal%`)));
    expect(sent.map((m) => m.chatId)).toEqual([buyer.id]);
  });
});
