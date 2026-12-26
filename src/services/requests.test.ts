import { eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { buyerBlocks, outbox, products, requests, users } from "../db/schema";
import { parseStartParam } from "../lib/start-param";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { addisToday, MAX_REQUESTS_PER_DAY } from "./requests";
import { setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const json = async <T = Record<string, unknown>>(r: Response) => (await r.json()) as T;

const DAY = 86_400_000;
const day = (plus: number) =>
  new Date(Date.parse(`${addisToday()}T00:00:00Z`) + plus * DAY).toISOString().slice(0, 10);

let owner: User, staff: User, buyer: User, admin: User;
let cars: TestShop, rental: TestShop, houses: TestShop, phones: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, staff, buyer, admin] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Staff" }),
    makeUser({ name: "Hana Tesfaye" }),
    makeUser({ name: "Zeki" }),
  ]);
  cars = await makeShop(
    "peace-cars",
    owner,
    [{ name: "Toyota Vitz 2015", priceSantim: 120_000_000, stock: 1 }],
    {
      type: "cars",
      name: "Peace Cars",
    },
  );
  rental = await makeShop("bole-rent", owner, [{ name: "Corolla", priceSantim: 250_000, stock: 1 }], {
    type: "car_rental",
    name: "Bole Rent",
  });
  await db.update(products).set({ priceUnit: "day" }).where(eq(products.shopId, rental.shopId));
  houses = await makeShop(
    "cmc-homes",
    owner,
    [{ name: "2-bed flat, CMC", priceSantim: 3_000_000, stock: 1 }],
    {
      type: "houses",
      name: "CMC Homes",
    },
  );
  phones = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 5_800_000, stock: 3 }]);
  void staff;
  void admin;
});

const ask = (u: User, shop: TestShop, code: string, data: Record<string, unknown>) =>
  call(`/v1/shops/${code}/products/${shop.productPublicIds[0]}/request`, as(u, "POST", data));

describe("ask the seller", () => {
  it("a car: the request reaches the team with the buyer's name and phone, and an Open button", async () => {
    const r = await ask(buyer, cars, "peace-cars", { message: "Is it still available?" });
    expect(r.status).toBe(201);
    const made = await json<{ status: string; productName: string; message: string }>(r);
    expect(made).toMatchObject({
      status: "new",
      productName: "Toyota Vitz 2015",
      message: "Is it still available?",
    });

    const msgs = await db.select().from(outbox).where(like(outbox.dedupeKey, "rq%"));
    expect(msgs.map((m) => m.chatId)).toEqual([owner.id]);
    const p = msgs[0]!.payload as {
      text: string;
      reply_markup: { inline_keyboard: Array<Array<{ text: string; url: string }>> };
    };
    expect(p.text).toContain("New request at Peace Cars");
    expect(p.text).toContain("Hana T. asks about Toyota Vitz 2015 (1,200,000 ETB)");
    expect(p.text).toContain(buyer.phone!);
    expect(p.text).toContain("“Is it still available?”");
    const url = p.reply_markup.inline_keyboard[0]![0]!.url;
    expect(parseStartParam(new URL(url).searchParams.get("startapp")!)).toEqual({
      kind: "manage",
      code: "peace-cars",
      page: "requests",
    });
  });

  it("an owner who chose Amharic gets it in Amharic", async () => {
    await db.update(users).set({ language: "am" }).where(eq(users.id, owner.id));
    await ask(buyer, cars, "peace-cars", {});
    const [m] = await db.select().from(outbox).where(like(outbox.dedupeKey, "rq%"));
    const p = m!.payload as { text: string };
    expect(p.text).toContain("አዲስ ጥያቄ በPeace Cars");
    expect(p.text).not.toContain("New request");
  });

  it("a rental needs its dates, and counts the days and total", async () => {
    expect((await ask(buyer, rental, "bole-rent", {})).status).toBe(422);
    expect((await ask(buyer, rental, "bole-rent", { from: day(-1), to: day(2) })).status).toBe(422);
    expect((await ask(buyer, rental, "bole-rent", { from: day(3), to: day(2) })).status).toBe(422);
    expect((await ask(buyer, rental, "bole-rent", { from: day(1), to: day(91) })).status).toBe(422);
    expect((await ask(buyer, rental, "bole-rent", { from: "2027-02-30", to: "2027-03-02" })).status).toBe(
      422,
    );
    const r = await ask(buyer, rental, "bole-rent", { from: day(1), to: day(4) });
    expect(r.status).toBe(201);
    const made = await json<{
      days: number;
      totalSantim: number;
      priceUnit: string;
      from: string;
      to: string;
    }>(r);
    expect(made).toMatchObject({
      days: 4,
      totalSantim: 1_000_000,
      priceUnit: "day",
      from: day(1),
      to: day(4),
    });
    const [m] = await db.select().from(outbox).where(like(outbox.dedupeKey, "rq%"));
    expect((m!.payload as { text: string }).text).toMatch(/\(4 days\) · 10,000 ETB/);
  });

  it("a house needs a visit day within 60 days", async () => {
    expect((await ask(buyer, houses, "cmc-homes", {})).status).toBe(422);
    expect((await ask(buyer, houses, "cmc-homes", { visit: day(61) })).status).toBe(422);
    const r = await ask(buyer, houses, "cmc-homes", { visit: day(0) });
    expect(r.status).toBe(201);
    expect((await json<{ visit: string; totalSantim: number | null }>(r)).visit).toBe(day(0));
  });

  it("the same item twice while it waits is refused, and there's a daily limit", async () => {
    expect((await ask(buyer, cars, "peace-cars", {})).status).toBe(201);
    expect((await ask(buyer, cars, "peace-cars", {})).status).toBe(409);
    // Filling up the day's limit straight in the database.
    const [p] = await db.select().from(products).where(eq(products.shopId, houses.shopId));
    await db.insert(requests).values(
      Array.from({ length: MAX_REQUESTS_PER_DAY - 1 }, () => ({
        shopId: houses.shopId,
        productId: p!.id,
        buyerUserId: buyer.id,
        productName: "x",
        priceSantim: 1,
        priceUnit: "item" as const,
        status: "handled" as const,
      })),
    );
    expect((await ask(buyer, houses, "cmc-homes", { visit: day(1) })).status).toBe(429);
  });

  it("refused: no phone, blocked, shop paused, ordering switched off, not an ask shop", async () => {
    const nophone = await makeUser({ phone: null });
    expect((await ask(nophone, cars, "peace-cars", {})).status).toBe(422);

    await db.insert(buyerBlocks).values({ shopId: cars.shopId, userId: buyer.id, reason: "test" });
    expect((await ask(buyer, cars, "peace-cars", {})).status).toBe(403);
    await db.delete(buyerBlocks);

    await setSwitch(admin.id, "ordering", false, null);
    expect((await ask(buyer, cars, "peace-cars", {})).status).toBe(503);
    await setSwitch(admin.id, "ordering", true, null);

    expect((await ask(buyer, phones, "bole-mobile", {})).status).toBe(409);
  });

  it("an ask shop's items never show as running low or sold out", async () => {
    const { products: list } = await json<{ products: Array<{ lowCount: number; soldOutCount: number }> }>(
      await call("/v1/manage/peace-cars/products", as(owner)),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ lowCount: 0, soldOutCount: 0 });
    const low = await json<{ items: unknown[] }>(await call("/v1/manage/peace-cars/low-stock", as(owner)));
    expect(low.items).toEqual([]);
  });

  it("a cart order at an ask shop is refused", async () => {
    const r = await call(
      "/v1/shops/peace-cars/orders",
      as(buyer, "POST", {
        items: [{ variantId: cars.variants[0], qty: 1, priceSantim: 120_000_000 }],
        fulfilment: "pickup",
      }),
    );
    expect(r.status).toBe(409);
  });

  it("the shop lists them, marks one handled; others can't see or touch them", async () => {
    await ask(buyer, cars, "peace-cars", { message: "Price?" });
    const list = await json<{
      waiting: number;
      requests: Array<{ id: number; buyer: { name: string; phone: string } }>;
    }>(await call("/v1/manage/peace-cars/requests", as(owner)));
    expect(list.waiting).toBe(1);
    expect(list.requests[0]!.buyer).toEqual({ name: "Hana T.", phone: buyer.phone });
    const id = list.requests[0]!.id;

    expect((await call("/v1/manage/peace-cars/requests", as(buyer))).status).toBe(403);
    expect((await call(`/v1/manage/peace-cars/requests/${id}/handled`, as(buyer, "POST"))).status).toBe(403);
    // Another shop of the same owner can't reach it by id.
    expect((await call(`/v1/manage/cmc-homes/requests/${id}/handled`, as(owner, "POST"))).status).toBe(404);

    const done = await call(`/v1/manage/peace-cars/requests/${id}/handled`, as(owner, "POST"));
    expect(done.status).toBe(200);
    expect((await json<{ status: string }>(done)).status).toBe("handled");
    const after = await json<{ waiting: number; requests: unknown[] }>(
      await call("/v1/manage/peace-cars/requests?status=handled", as(owner)),
    );
    expect(after).toMatchObject({ waiting: 0 });
    expect(after.requests).toHaveLength(1);

    // The buyer sees their own; another buyer sees none.
    const mine = await json<{ requests: Array<{ status: string }> }>(
      await call("/v1/shops/peace-cars/requests", as(buyer)),
    );
    expect(mine.requests.map((r) => r.status)).toEqual(["handled"]);
    const someone = await makeUser();
    expect(
      (await json<{ requests: unknown[] }>(await call("/v1/shops/peace-cars/requests", as(someone))))
        .requests,
    ).toEqual([]);
  });

  it("the shop sees the name and phone from when the buyer asked, not a later change", async () => {
    await ask(buyer, cars, "peace-cars", { message: "Price?" });
    await db
      .update(users)
      .set({ phone: "+251900000999", firstName: "Someone" })
      .where(eq(users.id, buyer.id));
    const list = await json<{ requests: Array<{ buyer: { name: string; phone: string } }> }>(
      await call("/v1/manage/peace-cars/requests", as(owner)),
    );
    expect(list.requests[0]!.buyer).toEqual({ name: "Hana T.", phone: buyer.phone });
  });

  it("deleting the account clears the buyer's words and the shop's message about it", async () => {
    await ask(buyer, cars, "peace-cars", { message: "Call me after 6" });
    const del = await call("/v1/me", as(buyer, "DELETE", { confirm: "delete" }));
    expect(del.status).toBe(200);
    const [r] = await db.select().from(requests);
    expect(r!.message).toBeNull();
    const [m] = await db.select().from(outbox).where(like(outbox.dedupeKey, "rq%"));
    expect(JSON.stringify(m!.payload)).not.toContain("Call me after 6");
    const list = await json<{ requests: Array<{ buyer: { name: string | null; phone: string | null } }> }>(
      await call("/v1/manage/peace-cars/requests", as(owner)),
    );
    expect(list.requests[0]!.buyer).toEqual({ name: null, phone: null });
  });

  it("a buyer who deleted their account and came back starts fresh, and is shown on new requests", async () => {
    await ask(buyer, cars, "peace-cars", { message: "First time" });
    expect((await call("/v1/me", as(buyer, "DELETE", { confirm: "delete" }))).status).toBe(200);
    // They come back: name and a confirmed phone again (forgotten_at stays as it was).
    await new Promise((r) => setTimeout(r, 5));
    await db
      .update(users)
      .set({ firstName: "Hana", lastName: "Tesfaye", phone: buyer.phone, phoneVerifiedAt: new Date() })
      .where(eq(users.id, buyer.id));
    // The old request, still "new", doesn't block asking about the same car again.
    const again = await ask(buyer, cars, "peace-cars", { message: "Back again" });
    expect(again.status).toBe(201);
    const mine = await json<{ requests: Array<{ message: string | null }> }>(
      await call("/v1/shops/peace-cars/requests", as(buyer)),
    );
    expect(mine.requests.map((r) => r.message)).toEqual(["Back again"]);
    const list = await json<{
      requests: Array<{ message: string | null; buyer: { name: string | null; phone: string | null } }>;
    }>(await call("/v1/manage/peace-cars/requests", as(owner)));
    expect(list.requests[0]).toMatchObject({
      message: "Back again",
      buyer: { name: "Hana T.", phone: buyer.phone },
    });
    expect(list.requests[1]!.buyer).toEqual({ name: null, phone: null });
  });

  it("deleting the account doesn't reset the daily request limit", async () => {
    expect((await ask(buyer, cars, "peace-cars", { message: "One" })).status).toBe(201);
    const [first] = await db.select().from(requests).where(eq(requests.buyerUserId, buyer.id));
    const { id: _id, createdAt: _c, ...copy } = first!;
    await db
      .insert(requests)
      .values(
        Array.from({ length: MAX_REQUESTS_PER_DAY - 1 }, () => ({ ...copy, status: "handled" as const })),
      );
    expect((await call("/v1/me", as(buyer, "DELETE", { confirm: "delete" }))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    await db
      .update(users)
      .set({ firstName: "Hana", phone: buyer.phone, phoneVerifiedAt: new Date() })
      .where(eq(users.id, buyer.id));
    expect((await ask(buyer, cars, "peace-cars", { message: "Again" })).status).toBe(429);
  });
});
