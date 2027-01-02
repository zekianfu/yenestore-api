import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  buyerBlocks,
  dealDays,
  dealItems,
  orders,
  outbox,
  payments,
  platformStaff,
  priceHistory,
  products,
  searchDays,
  things,
  variants,
} from "../db/schema";
import { clearBucket, put } from "../test/bucket";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { confirmPayment, setBilling } from "./billing";
import { tellStarted } from "./deals";
import { noteShared } from "./earn";
import { find } from "./find";
import { indexProducts } from "./find-index";
import { clearLexicon } from "./find-lexicon";
import { clearSearchCounts, countSearch, flushSearches } from "./find-stats";
import { decideId, sendId } from "./id-check";
import { buyerSays, shopAnswers, tellProblem } from "./order-problems";
import { ask, answer } from "./questions";
import { webItem } from "./seo";
import { clearSwitchCache, setSwitch } from "./switches";
import { createThing, setSellSettings } from "./things";
import type { User } from "./users";

/** What the three reviews of 2 January 2027 found in the marketplace, each kept from coming back. */

vi.mock("./storage", async (actual) => (await import("../test/bucket")).fakeStorage(await actual()));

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
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
let admin: User, owner: User, buyer: User, sara: User, s: TestShop, item: string;
beforeEach(async () => {
  await resetDb();
  clearBucket();
  clearSwitchCache();
  clearSearchCounts();
  [admin, owner, buyer, sara] = [
    await makeUser({ name: "Zeki" }),
    await makeUser({ name: "Hana" }),
    await makeUser({ name: "Liya" }),
    await makeUser({ name: "Sara" }),
  ];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  s = await makeShop("hana-bags", owner, [{ name: "Tote", priceSantim: 100_000, stock: 500 }]);
  item = s.productPublicIds[0]!;
  await db.update(priceHistory).set({ at: sql`now() - interval '60 days'` });
  await setBilling(admin.id, { payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" } });
});

const steps = (list: Array<{ qty: number; offSantim: number }>) =>
  call(owner, "PUT", `/manage/hana-bags/products/${item}/wholesale`, {
    steps: list,
    together: true,
    only: false,
    lowSantim: 100_000,
  });
const priceOf = async (qty: number) =>
  (await call(buyer, "POST", "/shops/hana-bags/quote", { lines: [{ variantId: s.variants[0], qty }] })).body
    .lines[0].unitSantim as number;
const DAY = { nameEn: "Genna", nameAm: "ገና", minPercent: 15, maxItems: 5, topSantim: 50_000, topPlaces: 2 };
const deal = async (percent: number, approve = true) => {
  const day = { ...DAY, tell: true, startsAt: hours(24), endsAt: hours(48) };
  const { body } = await call(admin, "POST", "/admin/deals", day);
  const items = [{ publicId: item, percent }];
  expect((await call(owner, "POST", `/manage/hana-bags/deals/${body.id}/items`, { items })).status).toBe(200);
  const [i] = await db.select().from(dealItems);
  if (approve)
    expect((await call(admin, "POST", `/admin/deal-items/${i!.id}/decide`, { ok: true })).status).toBe(200);
  return { id: body.id as number, itemId: i!.id };
};
const startDay = () =>
  db
    .update(dealDays)
    .set({ startsAt: sql`now() - interval '1 hour'`, endsAt: sql`now() + interval '5 hours'` });
const web = () => webItem({ ...s.shop, id: s.shopId, fields: [] } as never, item);

describe("prices", () => {
  it("leaves out a wholesale step that would cost less than a birr after the price went down", async () => {
    await steps([
      { qty: 10, offSantim: 10_000 },
      { qty: 50, offSantim: 90_000 },
    ]);
    await db.update(variants).set({ priceSantim: 80_000 });
    expect([await priceOf(10), await priceOf(50)]).toEqual([70_000, 70_000]);
    await db.update(variants).set({ priceSantim: 90_050 });
    const bad = { items: [{ variantId: s.variants[0], qty: 50, priceSantim: 50 }], fulfilment: "pickup" };
    expect((await call(buyer, "POST", "/shops/hana-bags/orders", bad)).status).toBe(409);
  });

  it("shows the same wholesale prices on the website as in the cart, during a deal too", async () => {
    await steps([
      { qty: 10, offSantim: 30_000 },
      { qty: 50, offSantim: 60_000 },
    ]);
    await deal(50);
    await startDay();
    expect([await priceOf(1), await priceOf(10), await priceOf(50)]).toEqual([50_000, 50_000, 40_000]);
    const page = (await web())!;
    expect(page.low).toBe(50_000);
    expect(JSON.stringify(page.steps)).toContain("40000");
    expect(JSON.stringify(page.steps)).not.toContain("70000");
  });

  it("finds and sorts by the price of today during a deal", async () => {
    await indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
    clearLexicon();
    const under = async () => (await find({ q: "tote under 600", count: false })).items.length;
    expect(await under()).toBe(0);
    await deal(50);
    await startDay();
    expect(await under()).toBe(1);
  });

  it("takes a cart of more than 20 different items", async () => {
    const lines = Array.from({ length: 21 }, (_, i) => ({ variantId: i + 1, qty: 1 }));
    expect((await call(buyer, "POST", "/cart", { shops: [{ code: "hana-bags", lines }] })).status).toBe(200);
  });
});

describe("Deals day", () => {
  it("can't be made longer once shops have sent items, only shorter", async () => {
    const d = await deal(20);
    const startsAt = (await db.select().from(dealDays))[0]!.startsAt.toISOString();
    const change = (endsAt: string) =>
      call(admin, "PUT", `/admin/deals/${d.id}`, { ...DAY, tell: true, startsAt, endsAt });
    const longer = await change(hours(60));
    expect([longer.status, longer.body.error.fields]).toEqual([422, { endsAt: expect.anything() }]);
    expect((await change(hours(40))).status).toBe(200);
  });

  it("decides about the item before money for its top place is taken", async () => {
    const d = await deal(20, false);
    const key = `b/${s.shopId}/${crypto.randomUUID()}.jpg`;
    await db.insert(payments).values({
      kind: "deal",
      shopId: s.shopId,
      dealItemId: d.itemId,
      amountSantim: 50_000,
      method: "telebirr",
      reference: "FT00000001",
      receiptKey: key,
      submittedBy: owner.id,
    });
    const [p] = await db.select().from(payments);
    await expect(confirmPayment(p!.id, admin.id)).rejects.toMatchObject({ status: 409 });
    await call(admin, "POST", `/admin/deal-items/${d.itemId}/decide`, { ok: true });
    await confirmPayment(p!.id, admin.id);
  });

  it("doesn't write to followers while following shops is switched off", async () => {
    await call(buyer, "POST", "/shops/hana-bags/follow");
    await db.execute(sql`update users set can_message = true`);
    await deal(20);
    await startDay();
    await setSwitch(admin.id, "follows", false, null);
    await tellStarted();
    const told = (await db.select().from(outbox)).filter((m) => m.dedupeKey?.startsWith("many:deal"));
    expect(told).toHaveLength(0);
  });
});

it("pays nobody for a sale the shop gave the money back for", async () => {
  await call(owner, "PUT", "/manage/hana-bags/earn", {
    active: true,
    percent: 10,
    everything: true,
    items: [],
  });
  await call(sara, "PUT", "/me/payout", { telebirr: "0911223344" });
  const { code } = (await call(sara, "POST", `/shops/hana-bags/products/${item}/earn`)).body;
  await noteShared(buyer.id, "hana-bags", item, code);
  const o = (
    await call(buyer, "POST", "/shops/hana-bags/orders", {
      items: [{ variantId: s.variants[0], qty: 1, priceSantim: 100_000 }],
      fulfilment: "pickup",
    })
  ).body;
  await db.update(orders).set({ status: "delivered", deliveredAt: sql`now() - interval '8 days'` });
  const due = async () => (await call(sara, "GET", "/me/earnings")).body.toBePaidSantim as number;
  expect(await due()).toBe(10_000);
  await db.update(orders).set({ deliveredAt: sql`now() - interval '2 days'` });
  await tellProblem(buyer, s.shopId, o.publicId, { reason: "broken" });
  const [p] = await db.execute<{ id: number }>(sql`select id from order_problems`);
  await shopAnswers(s.shopId, owner.id, p!.id, { answer: "refund" });
  await buyerSays(buyer, s.shopId, o.publicId, "solved");
  await db.update(orders).set({ deliveredAt: sql`now() - interval '9 days'` });
  expect(await due()).toBe(0);
});

describe("words people type", () => {
  it("can be searched and counted whatever is in them", async () => {
    for (const q of ["bag\u0000", "👜 bag", "\ud83d bag", "👜".repeat(80)]) {
      await find({ q, count: false });
      countSearch({ words: q, person: buyer.id, total: 0, category: null, shops: [], ms: 5, inShop: false });
    }
    await flushSearches();
    expect((await db.select().from(searchDays)).length).toBeGreaterThan(0);
  });

  it("indexes the other items when one has half an emoji in it", async () => {
    const two = await makeShop("abel", sara, [
      { name: "Lamp", priceSantim: 5_000, stock: 1 },
      { name: "Chair", priceSantim: 5_000, stock: 1 },
    ]);
    await db.execute(
      sql`update products set facts = jsonb_build_object('brand', ${"👜".repeat(200)}::text) where public_id = ${two.productPublicIds[0]}`,
    );
    await indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
    clearLexicon();
    expect((await find({ q: "chair", count: false })).items).toHaveLength(1);
  });
});

describe("selling one thing and questions", () => {
  const phone = async (who: User) => ({
    name: "iPhone 12",
    priceSantim: 2_500_000,
    talks: true,
    category: "phones",
    condition: "good" as const,
    area: "bole",
    description: "Battery 86%.",
    showPhone: false,
    photos: [await put(who, "thing")],
    clientKey: "form-1-abc",
  });

  it("gives the fee back when the ID isn't accepted", async () => {
    await setSellSettings(admin.id, { free: 0, feeSantim: 10_000 });
    await sendId(buyer, { kind: "fayda", key: await put(buyer, "id") });
    await createThing(buyer, {
      ...(await phone(buyer)),
      fee: {
        method: "telebirr",
        reference: "FT123456",
        receiptKey: await put(buyer, "fee"),
        amountSantim: 10_000,
      },
    } as never);
    const [p] = await db.select().from(payments);
    await confirmPayment(p!.id, admin.id);
    const [c] = await db.execute<{ at: string }>(sql`select to_json(sent_at)#>>'{}' as at from id_checks`);
    await decideId(admin.id, buyer.id, "decline", new Date(c!.at).toISOString(), "This isn't your card");
    expect((await db.select().from(things))[0]!.status).toBe("declined");
    expect((await db.select().from(payments))[0]!.status).toBe("to_refund");
  });

  it("keeps someone who is blocked everywhere from writing, also as the seller", async () => {
    await sendId(sara, { kind: "fayda", key: await put(sara, "id") });
    await createThing(sara, await phone(sara));
    const [t] = await db.select().from(things);
    await db.update(things).set({ status: "live", endsAt: sql`now() + interval '9 days'` });
    const id = await ask(buyer, { kind: "thing", id: t!.publicId }, "Is it still there?");
    await db
      .insert(buyerBlocks)
      .values({ shopId: null, userId: sara.id, phone: sara.phone!, reason: "spam" });
    await expect(answer(sara, id, "Yes, call me")).rejects.toMatchObject({ status: 403 });
  });
});

it("takes a review photo only from the person who bought it", async () => {
  await call(buyer, "POST", "/shops/hana-bags/orders", {
    items: [{ variantId: s.variants[0], qty: 1, priceSantim: 100_000 }],
    fulfilment: "pickup",
  });
  const [o] = await db.select().from(orders);
  const path = `/shops/hana-bags/orders/${o!.publicId}/review-photo`;
  const ask = (who: User) => call(who, "POST", path, { contentType: "image/jpeg" });
  expect((await ask(buyer)).status).toBe(409);
  await db
    .update(orders)
    .set({ status: "delivered", deliveredAt: sql`now()` })
    .where(eq(orders.id, o!.id));
  expect((await ask(sara)).status).toBe(404);
  // Past the check; the tests have no picture store to make the address with.
  expect([200, 503]).toContain((await ask(buyer)).status);
});
