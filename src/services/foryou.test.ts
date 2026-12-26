import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { interestEvents, interestHides, orders, shopFollows, users } from "../db/schema";
import { removeOldRows } from "../jobs/cleanup";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { fairOrder } from "./ads";
import { diversify } from "./foryou";
import { placeOrder } from "./orders";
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

type Item = { name: string; publicId: string; shop: { code: string }; why: { kind: string; term?: string } };
type List = {
  items: Item[];
  because: { term: string | null; searched: boolean; follow: string | null } | null;
  personalised: boolean;
  paused: boolean;
};
const list = async (u: User) => json<List>(await call("/v1/market/foryou", as(u)));
const open = (u: User, s: TestShop, i: number, code: string) =>
  call(`/v1/shops/${code}/products/${s.productPublicIds[i]}`, as(u));
const events = async (u: User) =>
  (await db.select().from(interestEvents).where(eq(interestEvents.userId, u.id))).length;

let owner: User, other: User, buyer: User, admin: User;
let bole: TestShop, piassa: TestShop, kemis: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, other, buyer, admin] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Other owner" }),
    makeUser({ name: "Hana Tesfaye" }),
    makeUser({ name: "Zeki" }),
  ]);
  bole = await makeShop(
    "bole-mobile",
    owner,
    [
      { name: "iPhone 13", priceSantim: 7_250_000, stock: 3 },
      { name: "Phone case", priceSantim: 50_000, stock: 9 },
    ],
    { name: "Bole Mobile" },
  );
  piassa = await makeShop(
    "piassa-phones",
    other,
    [
      { name: "iPhone 14 Pro", priceSantim: 9_600_000, stock: 1 },
      { name: "Galaxy S23", priceSantim: 8_400_000, stock: 2 },
    ],
    { name: "Piassa Phones" },
  );
  kemis = await makeShop(
    "merkato-style",
    other,
    [
      { name: "Habesha kemis", priceSantim: 450_000, stock: 4 },
      { name: "Netela scarf", priceSantim: 120_000, stock: 6 },
    ],
    { name: "Merkato Style", type: "clothes" },
  );
});

describe("For you", () => {
  it("someone new sees popular items, never their own shop's", async () => {
    const fresh = await list(buyer);
    expect(fresh.because).toBeNull();
    expect(fresh.items.length).toBe(6);
    expect(fresh.items.every((i) => i.why.kind === "popular")).toBe(true);
    const mine = await list(owner);
    expect(mine.items.map((i) => i.shop.code)).not.toContain("bole-mobile");
  });

  it("learns from opened items and searches, and says why", async () => {
    expect((await open(buyer, bole, 0, "bole-mobile")).status).toBe(200);
    expect((await call("/v1/market/search?q=iphone", as(buyer))).status).toBe(200);
    expect(await events(buyer)).toBe(2);
    // The same item opened again soon counts once.
    await open(buyer, bole, 0, "bole-mobile");
    expect(await events(buyer)).toBe(2);

    const mine = await list(buyer);
    expect(mine.because?.term).toBe("iphone");
    // The iPhone at another shop comes first; clothes come last.
    expect(mine.items[0]!.name).toBe("iPhone 14 Pro");
    expect(mine.items[0]!.why).toMatchObject({ kind: "viewed", term: "iphone" });
    const names = mine.items.map((i) => i.name);
    expect(names.indexOf("iPhone 14 Pro")).toBeLessThan(names.indexOf("Habesha kemis"));
  });

  it("a shop's own team teaches it nothing by opening their items", async () => {
    await open(owner, bole, 0, "bole-mobile");
    expect(await events(owner)).toBe(0);
  });

  it("follows count, and Not interested / Show fewer take effect", async () => {
    await db.insert(shopFollows).values({ shopId: kemis.shopId, userId: buyer.id });
    let mine = await list(buyer);
    expect(mine.because?.follow).toBe("Merkato Style");
    expect(mine.items[0]!.shop.code).toBe("merkato-style");
    expect(mine.items[0]!.why).toMatchObject({ kind: "follow" });

    const first = mine.items[0]!;
    expect(
      (
        await call(
          "/v1/market/foryou/hide",
          as(buyer, "POST", { kind: "item", shop: first.shop.code, item: first.publicId }),
        )
      ).status,
    ).toBe(200);
    mine = await list(buyer);
    expect(mine.items.map((i) => i.publicId)).not.toContain(first.publicId);

    await call("/v1/market/foryou/hide", as(buyer, "POST", { kind: "shop", shop: "merkato-style" }));
    mine = await list(buyer);
    expect(mine.items[0]!.shop.code).not.toBe("merkato-style");
    // Saying it twice keeps one record.
    await call("/v1/market/foryou/hide", as(buyer, "POST", { kind: "shop", shop: "merkato-style" }));
    expect((await db.select().from(interestHides).where(eq(interestHides.userId, buyer.id))).length).toBe(2);
  });

  it("with Personalised off, or the switch off, nothing is learned and popular items show", async () => {
    expect((await call("/v1/me/foryou", as(buyer, "PUT", { personalised: false }))).status).toBe(200);
    await open(buyer, bole, 0, "bole-mobile");
    await call("/v1/market/search?q=iphone", as(buyer));
    expect(await events(buyer)).toBe(0);
    const off = await list(buyer);
    expect(off.personalised).toBe(false);
    expect(off.items.every((i) => i.why.kind === "popular")).toBe(true);
    expect((await json<{ personalised: boolean }>(await call("/v1/me", as(buyer)))).personalised).toBe(false);

    await call("/v1/me/foryou", as(buyer, "PUT", { personalised: true }));
    await setSwitch(admin.id, "foryou", false, null);
    await open(buyer, bole, 0, "bole-mobile");
    expect(await events(buyer)).toBe(0);
    expect((await list(buyer)).personalised).toBe(false);
    await setSwitch(admin.id, "foryou", true, null);
  });

  it("Clear my history forgets what was opened, hidden and followed before", async () => {
    await open(buyer, piassa, 0, "piassa-phones");
    await db.insert(shopFollows).values({ shopId: kemis.shopId, userId: buyer.id });
    await call("/v1/market/foryou/hide", as(buyer, "POST", { kind: "shop", shop: "bole-mobile" }));
    expect((await call("/v1/me/foryou/history", as(buyer, "DELETE"))).status).toBe(200);
    expect(await events(buyer)).toBe(0);
    expect((await db.select().from(interestHides).where(eq(interestHides.userId, buyer.id))).length).toBe(0);
    const after = await list(buyer);
    expect(after.because).toBeNull();
    expect(after.items.every((i) => i.why.kind === "popular")).toBe(true);
  });

  it("the Yene Store home has a For you row of four", async () => {
    await open(buyer, piassa, 0, "piassa-phones");
    const home = await json<{ forYou: List }>(await call("/v1/market", as(buyer)));
    // A few spare, so the row still has four after some "Not interested" taps.
    expect(home.forYou.items.length).toBeGreaterThanOrEqual(4);
    expect(home.forYou.items[0]!.name).toMatch(/iPhone/);
  });

  it("deleting the account and the 90-day cleaner both remove what was learned", async () => {
    await open(buyer, piassa, 0, "piassa-phones");
    await call("/v1/market/foryou/hide", as(buyer, "POST", { kind: "shop", shop: "bole-mobile" }));
    await db.execute(sql`update interest_events set created_at = now() - interval '91 days'`);
    await db.execute(sql`update interest_hides set created_at = now() - interval '91 days'`);
    await open(admin, piassa, 1, "piassa-phones");
    await removeOldRows();
    expect(await events(buyer)).toBe(0);
    expect(await events(admin)).toBe(1);
    expect((await db.select().from(interestHides)).length).toBe(0);

    await open(buyer, piassa, 1, "piassa-phones");
    expect((await call("/v1/me", as(buyer, "DELETE", { confirm: "delete" }))).status).toBe(200);
    expect(await events(buyer)).toBe(0);
    const [u] = await db.select().from(users).where(eq(users.id, buyer.id));
    expect(u!.personalised).toBe(true);
  });
});

describe("one shop never fills the list", () => {
  it("typing a search letter by letter is kept as one search", async () => {
    for (const q of ["ip", "iph", "iphone"]) await call(`/v1/market/search?q=${q}`, as(buyer));
    const rows = await db
      .select({ words: interestEvents.words })
      .from(interestEvents)
      .where(eq(interestEvents.userId, buyer.id));
    expect(rows.map((r) => r.words)).toEqual(["iphone"]);
    const mine = await list(buyer);
    expect(mine.because).toMatchObject({ term: "iphone", searched: true });
  });

  it("a shop's team searching their own shop is not recorded", async () => {
    await call(`/v1/shops/bole-mobile/products?q=iphone`, as(owner));
    expect(await events(owner)).toBe(0);
    await call(`/v1/shops/bole-mobile/products?q=iphone`, as(buyer));
    expect(await events(buyer)).toBe(1);
  });

  it("a cancelled order teaches nothing", async () => {
    const o = await placeOrder(piassa.shop, piassa.shopId, buyer, {
      // The Galaxy (2 in stock), so the held one doesn't empty it.
      items: [{ variantId: piassa.variants[1]!, qty: 1, priceSantim: 8_400_000 }],
      fulfilment: "pickup",
    });
    await db.update(orders).set({ status: "cancelled", cancelReason: "other" }).where(eq(orders.id, o.id));
    const mine = await list(buyer);
    expect(mine.items.every((i) => i.why.kind === "popular")).toBe(true);
    expect(mine.items.map((i) => i.name)).toContain("Galaxy S23");
  });

  it("Not interested works from the first tap, before anything is learned", async () => {
    const before = await list(buyer);
    const gone = before.items[0]!;
    const r = await call(
      "/v1/market/foryou/hide",
      as(buyer, "POST", { kind: "item", shop: gone.shop.code, item: gone.publicId }),
    );
    expect(await json(r)).toEqual({ hidden: true });
    const after = await list(buyer);
    expect(after.items.map((i) => i.publicId + i.shop.code)).not.toContain(gone.publicId + gone.shop.code);
  });

  it("while off, a hide is not stored and the list says when staff paused it", async () => {
    await call("/v1/me/foryou", as(buyer, "PUT", { personalised: false }));
    const item = (await list(buyer)).items[0]!;
    const r = await call("/v1/market/foryou/hide", as(buyer, "POST", { kind: "shop", shop: item.shop.code }));
    expect(await json(r)).toEqual({ hidden: false });
    expect(await db.select().from(interestHides).where(eq(interestHides.userId, buyer.id))).toHaveLength(0);
    expect((await list(buyer)).paused).toBe(false);
    await setSwitch(admin.id, "foryou", false, null);
    expect((await list(admin)).paused).toBe(true);
  });

  it("ordering from your own shop teaches nothing, not even the item's words", async () => {
    await placeOrder(bole.shop, bole.shopId, owner, {
      items: [{ variantId: bole.variants[1]!, qty: 1, priceSantim: 50_000 }],
      fulfilment: "pickup",
    });
    const mine = await list(owner);
    expect(mine.because).toBeNull();
    expect(mine.items.every((i) => i.why.kind === "popular" && i.shop.code !== "bole-mobile")).toBe(true);
  });

  it("the cleaner removes anything left from before a Clear my history", async () => {
    await db
      .update(users)
      .set({ interestClearedAt: sql`now()` })
      .where(eq(users.id, buyer.id));
    await db.insert(interestEvents).values({
      userId: buyer.id,
      kind: "search",
      words: "iphone",
      createdAt: sql`now() - interval '1 minute'`,
    });
    await db.insert(interestEvents).values({ userId: buyer.id, kind: "search", words: "galaxy" });
    await removeOldRows();
    const left = await db
      .select({ words: interestEvents.words })
      .from(interestEvents)
      .where(eq(interestEvents.userId, buyer.id));
    expect(left.map((r) => r.words)).toEqual(["galaxy"]);
  });

  it("each further item from a shop counts a little less", () => {
    const rows = [
      { id: 1, shopId: 1, score: 10 },
      { id: 2, shopId: 1, score: 9 },
      { id: 3, shopId: 1, score: 8 },
      { id: 4, shopId: 2, score: 7 },
    ];
    expect(diversify(rows, 3).map((r) => r.id)).toEqual([1, 4, 2]);
  });
});

describe("ads that fit, fairly", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  const ad = (id: number, shopId: number, seen: number) => ({
    id,
    shopId,
    shopType: "phones",
    seen,
    startsAt: new Date(now - 10 * 3_600_000),
  });
  it("an ad behind its share goes first; then the closest to the person's interests", () => {
    const rows = [ad(1, 1, 100), ad(2, 2, 100), ad(3, 3, 10)];
    const liked = (a: { shopId: number | null }) => (a.shopId === 2 ? 5 : 0);
    expect(fairOrder(rows, liked, now).map((r) => r.id)).toEqual([3, 2, 1]);
    // Without interest (personalised off) the order is left as it was.
    expect(fairOrder(rows, undefined, now).map((r) => r.id)).toEqual([1, 2, 3]);
  });
});
