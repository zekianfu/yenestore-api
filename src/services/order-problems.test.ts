import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { orderProblems, orders, outbox, platformStaff, products, reviews, shopMembers } from "../db/schema";
import { removeUnusedFiles } from "../jobs/cleanup";
import { bucket, clearBucket, put, removed } from "../test/bucket";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import { placeOrder } from "./orders";
import { deleteShop } from "./shop-delete";
import { clearSwitchCache } from "./switches";
import type { User } from "./users";

vi.mock("./storage", async (actual) => (await import("../test/bucket")).fakeStorage(await actual()));

const app = createApp();
let admin: User, support: User, owner: User, staff: User, buyer: User, other: User;
let s: TestShop;
let order: string;
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const buy = async (who: User, variant = 0) => {
  const o = await placeOrder(s.shop, s.shopId, who, {
    clientKey: crypto.randomUUID(),
    items: [{ variantId: s.variants[variant]!, qty: 1, priceSantim: variant ? 20_000 : 100_000 }],
    fulfilment: "pickup",
  });
  return o.publicId;
};
const deliver = (publicId: string, days = 0) =>
  db
    .update(orders)
    .set({
      status: "delivered",
      confirmedAt: sql`now() - make_interval(days => ${days + 1})`,
      deliveredAt: sql`now() - make_interval(days => ${days})`,
    })
    .where(eq(orders.publicId, publicId));
beforeEach(async () => {
  await resetDb();
  clearBucket();
  clearSwitchCache();
  [admin, support, owner, staff, buyer, other] = [
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser({ name: "Liya Abebe" }),
    await makeUser({ name: "Sara Bekele" }),
  ];
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: support.id, role: "support" },
  ]);
  s = await makeShop("hana-bags", owner, [
    { name: "Tote", priceSantim: 100_000, stock: 9 },
    { name: "Belt", priceSantim: 20_000, stock: 9 },
  ]);
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: staff.id, role: "staff" });
  order = await buy(buyer);
});
const path = (id = order) => `/shops/hana-bags/orders/${id}/problem`;
const problem = async () => (await db.select().from(orderProblems))[0]!;
const broken = async (who = buyer) => ({
  reason: "broken",
  body: "The strap came off",
  photos: [await put(who, "problem")],
});
const sent = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id)))
    .map((m) => (m.payload as { text: string }).text)
    .join("\n");

describe("a problem with an order", () => {
  it("from told to solved, seen by both sides", async () => {
    await deliver(order);
    expect(await (await call(buyer, "GET", path())).json()).toEqual({ problem: null, canTell: true });
    expect((await call(buyer, "POST", path(), await broken())).status).toBe(201);
    expect(await sent(staff)).toContain("The strap came off");
    const list = (await (await call(staff, "GET", "/manage/hana-bags/problems")).json()) as {
      open: number;
      problems: { id: number; items: unknown[] }[];
    };
    expect(list).toMatchObject({
      open: 1,
      problems: [{ reason: "broken", items: [{ name: "Tote", qty: 1 }] }],
    });
    const answer = `/manage/hana-bags/problems/${list.problems[0]!.id}`;
    expect((await call(staff, "POST", answer, { answer: "refund" })).status).toBe(403);
    expect((await call(owner, "POST", answer, { answer: "explain" })).status).toBe(422);
    expect((await call(owner, "POST", answer, { answer: "replace", note: "Tomorrow" })).status).toBe(200);
    expect(await sent(buyer)).toContain("The shop will bring another one.");
    expect(await (await call(buyer, "GET", path())).json()).toMatchObject({
      canTell: false,
      problem: { status: "answered", answer: "replace", answerNote: "Tomorrow", photos: 1 },
    });
    // Changing the answer doesn't start the week again, and after it nothing changes any more.
    const first = (await problem()).answeredAt;
    expect((await call(owner, "POST", answer, { answer: "explain", note: "It was fine" })).status).toBe(200);
    expect((await problem()).answeredAt).toEqual(first);
    await db.update(orderProblems).set({ answeredAt: sql`now() - interval '8 days'` });
    expect((await call(owner, "POST", answer, { answer: "refund" })).status).toBe(409);
    expect((await call(buyer, "POST", `${path()}/solved`, {})).status).toBe(200);
    expect((await call(buyer, "POST", `${path()}/team`, {})).status).toBe(409);
    expect((await call(owner, "POST", answer, { answer: "refund" })).status).toBe(409);
  });

  it("when it can be told", async () => {
    expect((await call(buyer, "POST", path(), await broken())).status).toBe(409); // Not confirmed yet.
    await deliver(order, 8);
    expect((await call(buyer, "POST", path(), await broken())).status).toBe(409);
    await deliver(order, 6);
    expect((await call(buyer, "POST", path(), { reason: "other" })).status).toBe(422);
    const theirs = { reason: "broken", photos: [await put(other, "problem")] };
    expect((await call(buyer, "POST", path(), theirs)).status).toBe(422);
    const r = await Promise.all([broken(), broken()].map(async (b) => call(buyer, "POST", path(), await b)));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    await db.update(orders).set({ status: "cancelled" });
    const second = await buy(buyer, 1);
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.publicId, second));
    expect((await call(buyer, "POST", path(second), await broken())).status).toBe(409);
  });

  it("nobody else reads it or its photos", async () => {
    await deliver(order);
    await call(buyer, "POST", path(), await broken());
    const { id } = await problem();
    const shop2 = await makeUser();
    await makeShop("rival-bags", shop2, [{ name: "Sack", priceSantim: 50_000, stock: 5 }]);
    expect((await call(other, "GET", path())).status).toBe(404);
    expect((await call(other, "GET", `${path()}/photos/0`)).status).toBe(404);
    expect((await call(shop2, "GET", `/manage/hana-bags/problems/${id}/photos/0`)).status).toBe(403);
    expect((await call(shop2, "GET", `/manage/rival-bags/problems/${id}/photos/0`)).status).toBe(404);
    expect(
      (await call(shop2, "POST", `/manage/rival-bags/problems/${id}`, { answer: "refund" })).status,
    ).toBe(404);
    expect((await call(owner, "GET", `/admin/problems/${id}`)).status).toBe(403);
    for (const [who, p] of [
      [buyer, `${path()}/photos/0`],
      [staff, `/manage/hana-bags/problems/${id}/photos/0`],
      [support, `/admin/problems/${id}/photos/0`],
    ] as const) {
      const r = await call(who, "GET", p);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      await r.arrayBuffer();
    }
    expect((await call(buyer, "GET", `${path()}/photos/1`)).status).toBe(404);
  });

  it("the team looks after a day of silence, and decides; never about their own shop", async () => {
    await deliver(order);
    await call(buyer, "POST", path(), await broken());
    expect((await call(buyer, "POST", `${path()}/team`, {})).status).toBe(409);
    await db.update(orderProblems).set({ createdAt: sql`now() - interval '25 hours'` });
    expect((await call(buyer, "POST", `${path()}/team`, {})).status).toBe(200);
    expect(await sent(support)).toContain("asks Yene Store to look");
    const dash = (await (await call(support, "GET", "/admin/dashboard")).json()) as { problems: number };
    expect(dash.problems).toBe(1);
    const { id } = await problem();
    // The shop can still answer; it stays with the team.
    await call(owner, "POST", `/manage/hana-bags/problems/${id}`, { answer: "refund" });
    expect((await problem()).status).toBe("team");
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: support.id, role: "staff" });
    const close = { outcome: "The shop gives 1,000 ETB back by Friday." };
    expect((await call(support, "POST", `/admin/problems/${id}/close`, close)).status).toBe(403);
    expect((await call(admin, "POST", `/admin/problems/${id}/close`, close)).status).toBe(200);
    expect((await call(admin, "POST", `/admin/problems/${id}/close`, close)).status).toBe(409);
    for (const who of [buyer, owner]) expect(await sent(who)).toContain("by Friday");
  });

  it("deleting the account or the shop, and the photo cleaner", async () => {
    await deliver(order);
    await call(buyer, "POST", path(), await broken());
    await removeUnusedFiles();
    expect(bucket.size).toBe(1);
    await deleteAccount(buyer.id);
    expect(bucket.size).toBe(0);
    expect(await problem()).toMatchObject({ status: "closed", body: null, photos: [] });
    expect(await sent(owner)).not.toContain("strap");
    const second = await buy(other, 1);
    await deliver(second);
    await call(other, "POST", path(second), await broken(other));
    await deleteShop(s.shopId, admin.id, "hana-bags", "Closed for good");
    const all = await db.select().from(orderProblems);
    expect(all.every((p) => p.status === "closed")).toBe(true);
  });
});

describe("reviews of an item", () => {
  const review = (who: User, id: string, data: object) =>
    call(who, "POST", `/shops/hana-bags/orders/${id}/review`, data);
  const talk = async (name: string) => {
    const [p] = await db.select().from(products).where(eq(products.name, name));
    return (await (await call(other, "GET", `/shops/hana-bags/products/${p!.publicId}/talk`)).json()) as {
      count: number;
      average: number | null;
      reviews: { id: number; photos: string[]; name: string }[];
    };
  };
  it("stars and photos only from orders that had it, and hidden ones show neither", async () => {
    const belt = await buy(other, 1);
    await deliver(order);
    await deliver(belt);
    const photo = await put(buyer, "review");
    expect((await review(buyer, order, { rating: 5, photos: [await put(other, "review")] })).status).toBe(
      422,
    );
    expect((await review(buyer, order, { rating: 4, body: "Nice", photos: [photo] })).status).toBe(201);
    expect((await review(other, belt, { rating: 2 })).status).toBe(201);
    expect(await talk("Tote")).toMatchObject({
      count: 1,
      average: 4,
      reviews: [{ name: "Liya A.", photos: [`https://img.test/${photo}`] }],
    });
    expect(await talk("Belt")).toMatchObject({ count: 1, average: 2 });
    await removeUnusedFiles();
    expect(bucket.has(photo)).toBe(true);
    const { id } = (await db.select().from(reviews).where(eq(reviews.buyerId, buyer.id)))[0]!;
    expect((await call(admin, "POST", `/admin/reviews/${id}/hide`, { reason: "Rude words" })).status).toBe(
      200,
    );
    expect(await talk("Tote")).toMatchObject({ count: 0, average: null, reviews: [] });
  });

  it("deleting the account keeps the stars and removes the photos", async () => {
    await deliver(order);
    const photo = await put(buyer, "review");
    await review(buyer, order, { rating: 5, photos: [photo] });
    await deleteAccount(buyer.id);
    expect(removed).toEqual([photo]);
    expect(await talk("Tote")).toMatchObject({
      count: 1,
      average: 5,
      reviews: [{ name: "Deleted user", photos: [] }],
    });
  });
});
