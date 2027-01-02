import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { categories, postItems, productPhotos, products, shopMembers, variants } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import type { User } from "./users";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("./storage", async (importActual) => {
  let n = 0;
  return {
    ...(await importActual<typeof import("./storage")>()),
    readPublicImage: async (key: string) => (files.has(key) ? Buffer.from(files.get(key)!) : null),
    savePhoto: async (shopId: number, bytes: Buffer, like: string) => {
      const key = `s/${shopId}/p/00000000-0000-4000-8000-${String(++n).padStart(12, "0")}${like.slice(like.lastIndexOf("."))}`;
      files.set(key, bytes.toString());
      return key;
    },
  };
});

const app = createApp();
const call = async (u: User, path: string, method = "GET", data?: unknown) => {
  const res = await app.request(`/v1/${path}`, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
};
let owner: User, staff: User, other: User;
let s: TestShop, t: TestShop;
let phones: number, covers: number;

beforeEach(async () => {
  await resetDb();
  files.clear();
  [owner, staff, other] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  s = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
    { name: "Galaxy A15", priceSantim: 1_850_000, stock: 2 },
  ]);
  t = await makeShop("merkato", other, [{ name: "Dress", priceSantim: 100_000, stock: 1 }], {
    type: "clothes",
  });
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: staff.id, role: "staff" });
  phones = (await db.select().from(categories).where(eq(categories.shopId, s.shopId)))[0]!.id;
  covers = (await call(owner, "manage/bole-mobile/categories", "POST", { name: "Covers" })).body.id;
});
const inCategory = async (id: number | null) =>
  (await db.select().from(products).where(eq(products.shopId, s.shopId))).filter((p) => p.categoryId === id)
    .length;

describe("a shop's categories", () => {
  it("are listed with their items", async () => {
    expect((await call(owner, "manage/bole-mobile/categories")).body.categories).toEqual([
      { id: phones, name: "Phones", items: 2 },
      { id: covers, name: "Covers", items: 0 },
    ]);
  });

  it("can be renamed, never to a name another has", async () => {
    const put = (id: number, name: string) =>
      call(owner, `manage/bole-mobile/categories/${id}`, "PUT", { name });
    expect((await put(phones, "  Smart   phones ")).status).toBe(200);
    expect((await put(phones, "COVERS")).body.error.message).toBe(
      "There is already a category with this name.",
    );
    expect((await put(phones, "smart phones")).status).toBe(200);
    expect((await put(phones, "x")).status).toBe(422);
    expect((await put(999_999, "New")).status).toBe(404);
    const shop = (await call(other, "shops/bole-mobile")).body;
    expect(shop.categories.map((c: { name: string }) => c.name)).toEqual(["smart phones", "Covers"]);
    expect(await inCategory(phones)).toBe(2);
  });

  it("can be removed: its items stay, without one or in another", async () => {
    await db.insert(postItems).values({ shopId: s.shopId, name: "Waiting", categoryId: phones });
    const remove = (id: number, moveTo: number | null) =>
      call(owner, `manage/bole-mobile/categories/${id}/remove`, "POST", { moveTo });
    expect((await remove(phones, phones)).status).toBe(422);
    const [theirs] = await db.select().from(categories).where(eq(categories.shopId, t.shopId));
    expect((await remove(phones, theirs!.id)).status).toBe(422);
    expect(await inCategory(phones)).toBe(2);
    expect((await remove(phones, covers)).status).toBe(200);
    expect(await inCategory(covers)).toBe(2);
    expect((await db.select().from(postItems))[0]!.categoryId).toBe(covers);
    expect((await remove(covers, null)).status).toBe(200);
    expect(await inCategory(null)).toBe(2);
    expect((await db.select().from(postItems))[0]!.categoryId).toBeNull();
    expect((await remove(covers, null)).status).toBe(404);
    // Still for sale.
    expect((await call(other, "shops/bole-mobile/products")).body.items).toHaveLength(2);
  });

  it("are changed only by the owner and managers of that shop", async () => {
    for (const u of [staff, other]) {
      expect((await call(u, "manage/bole-mobile/categories")).status).toBe(403);
      expect((await call(u, `manage/bole-mobile/categories/${phones}`, "PUT", { name: "Mine" })).status).toBe(
        403,
      );
      expect(
        (await call(u, `manage/bole-mobile/categories/${phones}/remove`, "POST", { moveTo: null })).status,
      ).toBe(403);
    }
    // Through one's own shop, another shop's category isn't there.
    expect((await call(other, `manage/merkato/categories/${phones}`, "PUT", { name: "Mine" })).status).toBe(
      404,
    );
    expect(
      (await call(other, `manage/merkato/categories/${phones}/remove`, "POST", { moveTo: null })).status,
    ).toBe(404);
  });
});

describe("copying a product", () => {
  it("copies the words, options, prices and photos, and starts hidden with nothing in stock", async () => {
    const from = s.productPublicIds[0]!;
    const [p] = await db.select().from(products).where(eq(products.publicId, from));
    await db
      .update(products)
      .set({ description: "Like new", nameAm: "አይፎን 13", findWords: ["apple"], facts: { brand: "Apple" } })
      .where(eq(products.id, p!.id));
    await db
      .update(variants)
      .set({ costSantim: 5_000_000, wasPriceSantim: 7_000_000 })
      .where(eq(variants.productId, p!.id));
    const key = (i: number, ext: string) => `s/${s.shopId}/p/10000000-0000-4000-8000-00000000000${i}.${ext}`;
    files.set(key(1, "webp"), "front");
    files.set(key(2, "jpg"), "back");
    await db.insert(productPhotos).values(
      [key(1, "webp"), key(2, "jpg"), key(3, "webp")].map((url, sort) => ({
        shopId: s.shopId,
        productId: p!.id,
        url,
        sort,
      })),
    );
    const r = await call(owner, `manage/bole-mobile/products/${from}/copy`, "POST");
    expect(r.status).toBe(201);
    // The third photo's file was lost long ago.
    expect(r.body.missing).toBe(1);
    const [c] = await db.select().from(products).where(eq(products.publicId, r.body.publicId));
    expect(c).toMatchObject({
      name: "iPhone 13",
      description: "Like new",
      nameAm: "አይፎን 13",
      findWords: ["apple"],
      facts: { brand: "Apple" },
      categoryId: phones,
      status: "hidden",
      publishedAt: null,
    });
    const [v] = await db.select().from(variants).where(eq(variants.productId, c!.id));
    expect(v).toMatchObject({ priceSantim: 6_500_000, wasPriceSantim: 7_000_000, costSantim: null });
    expect(await stockOf(v!.id)).toEqual({ onHand: 0, held: 0 });
    const photos = await db.select().from(productPhotos).where(eq(productPhotos.productId, c!.id));
    expect(photos.map((x) => files.get(x.url))).toEqual(["front", "back"]);
    expect(photos[1]!.url).toMatch(/\.jpg$/);
    // Files of their own: deleting one product's photo never empties the other's.
    expect(photos.every((x) => ![key(1, "webp"), key(2, "jpg")].includes(x.url))).toBe(true);
    // Buyers don't see it.
    expect((await call(other, "shops/bole-mobile/products")).body.items).toHaveLength(2);
  });

  it("is for the owner and managers, and only within the shop", async () => {
    const from = s.productPublicIds[0]!;
    expect((await call(staff, `manage/bole-mobile/products/${from}/copy`, "POST")).status).toBe(403);
    expect((await call(other, `manage/bole-mobile/products/${from}/copy`, "POST")).status).toBe(403);
    // Taken off by Yene Store: a copy would bring it back.
    await db.update(products).set({ platformHiddenAt: new Date() }).where(eq(products.publicId, from));
    expect((await call(owner, `manage/bole-mobile/products/${from}/copy`, "POST")).status).toBe(403);
    expect((await call(other, `manage/merkato/products/${from}/copy`, "POST")).status).toBe(404);
  });
});
