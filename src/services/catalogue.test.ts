import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { products, variantStock, variants } from "../db/schema";
import { trustedShopId } from "../db/scope";
import { makeShop, makeUser, resetDb } from "../test/fixtures";
import { getProduct, listProducts, priceCart, productSearchText } from "./catalogue";
import { keyBelongsTo, mediaUrl, paperBelongsTo, receiptBelongsTo } from "./storage";

beforeEach(resetDb);

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("catalogue", () => {
  it("lists only active products of this shop, with stock as in/out, never the count", async () => {
    const owner = await makeUser();
    const s = await makeShop("cat-shop", owner, [
      { name: "iPhone 13", priceSantim: 100_00, stock: 5 },
      { name: "Galaxy S24", priceSantim: 200_00, stock: 0 },
      { name: "Hidden phone", priceSantim: 300_00, stock: 9 },
    ]);
    await makeShop("other-shop", owner, [{ name: "Other iPhone", priceSantim: 1, stock: 1 }]);
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, s.productPublicIds[2]!));
    const { items } = await listProducts(s.shopId);
    expect(items.map((i) => [i.name, i.inStock])).toEqual([
      ["iPhone 13", true],
      ["Galaxy S24", false],
    ]);
    expect(JSON.stringify(items)).not.toMatch(/"available"|"onHand"|"held"/);
  });

  it("search matches part of a word, ignores LIKE wildcards typed by the buyer", async () => {
    const owner = await makeUser();
    const s = await makeShop("search-shop", owner, [
      { name: "iPhone 13 Pro", priceSantim: 1, stock: 1 },
      { name: "100% cotton shirt", priceSantim: 1, stock: 1 },
    ]);
    expect((await listProducts(s.shopId, { q: "phone" })).items.map((i) => i.name)).toEqual([
      "iPhone 13 Pro",
    ]);
    expect((await listProducts(s.shopId, { q: "%" })).items.map((i) => i.name)).toEqual([
      "100% cotton shirt",
    ]);
    expect((await listProducts(s.shopId, { q: "_" })).items).toHaveLength(0);
  });

  it("pages plain lists with a cursor, and caps the page size", async () => {
    const owner = await makeUser();
    const items = Array.from({ length: 5 }, (_, i) => ({ name: `P${i}`, priceSantim: 1, stock: 1 }));
    const s = await makeShop("page-shop", owner, items);
    const first = await listProducts(s.shopId, { limit: 2 });
    expect(first.items.map((i) => i.name)).toEqual(["P0", "P1"]);
    const second = await listProducts(s.shopId, { limit: 2, after: first.nextAfter! });
    expect(second.items.map((i) => i.name)).toEqual(["P2", "P3"]);
    const newest = await listProducts(s.shopId, { newest: true, limit: 2 });
    expect(newest.items.map((i) => i.name)).toEqual(["P4", "P3"]);
    expect(newest.nextAfter).toBeNull();
    expect((await listProducts(s.shopId, { limit: 1000 })).items).toHaveLength(5);
    expect((await listProducts(s.shopId, { limit: 0 })).items).toHaveLength(1);
  });

  it("never returns more than 60 products in one page", async () => {
    const owner = await makeUser();
    const items = Array.from({ length: 61 }, (_, i) => ({ name: `Q${i}`, priceSantim: 1, stock: 1 }));
    const s = await makeShop("big-shop", owner, items);
    const page = await listProducts(s.shopId, { limit: 1000 });
    expect(page.items).toHaveLength(60);
    expect(page.nextAfter).not.toBeNull();
  });

  it("a product page shows 'only N left' up to 3 and hides larger counts; held stock counts as gone", async () => {
    const owner = await makeUser();
    const s = await makeShop("prod-shop", owner, [{ name: "Phone", priceSantim: 1, stock: 10 }]);
    const v = s.variants[0]!;
    expect((await getProduct(s.shopId, s.productPublicIds[0]!)).variants[0]).toMatchObject({
      left: null,
      inStock: true,
    });
    await db.update(variantStock).set({ held: 6 }).where(eq(variantStock.variantId, v));
    expect((await getProduct(s.shopId, s.productPublicIds[0]!)).variants[0]).toMatchObject({ left: null });
    await db.update(variantStock).set({ held: 7 }).where(eq(variantStock.variantId, v));
    expect((await getProduct(s.shopId, s.productPublicIds[0]!)).variants[0]).toMatchObject({ left: 3 });
    expect((await priceCart(s.shopId, [v]))[0]).toMatchObject({ left: 3, inStock: true });
    await db.update(variantStock).set({ held: 6 }).where(eq(variantStock.variantId, v));
    expect((await priceCart(s.shopId, [v]))[0]).toMatchObject({ left: null, inStock: true });
    await db.update(variantStock).set({ held: 8 }).where(eq(variantStock.variantId, v));
    expect((await getProduct(s.shopId, s.productPublicIds[0]!)).variants[0]).toMatchObject({
      left: 2,
      inStock: true,
    });
    await db.update(variantStock).set({ held: 10 }).where(eq(variantStock.variantId, v));
    expect((await getProduct(s.shopId, s.productPublicIds[0]!)).variants[0]).toMatchObject({
      left: 0,
      inStock: false,
    });
  });

  it("a hidden product, a product of another shop, or one with no active version is 'no longer available'", async () => {
    const owner = await makeUser();
    const a = await makeShop("pa-shop", owner, [
      { name: "A", priceSantim: 1, stock: 1 },
      { name: "B", priceSantim: 1, stock: 1 },
    ]);
    const b = await makeShop("pb-shop", owner, [{ name: "C", priceSantim: 1, stock: 1 }]);
    await expect(getProduct(a.shopId, b.productPublicIds[0]!)).rejects.toMatchObject({ status: 404 });
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, a.productPublicIds[0]!));
    await expect(getProduct(a.shopId, a.productPublicIds[0]!)).rejects.toMatchObject({ status: 404 });
    await db.update(variants).set({ active: false }).where(eq(variants.id, a.variants[1]!));
    await expect(getProduct(a.shopId, a.productPublicIds[1]!)).rejects.toMatchObject({ status: 404 });
  });

  it("the cart check prices only this shop's items for sale, at most 50 lines", async () => {
    const owner = await makeUser();
    const a = await makeShop("ca-shop", owner, [
      { name: "A", priceSantim: 500, stock: 2 },
      { name: "B", priceSantim: 1, stock: 1 },
    ]);
    const b = await makeShop("cb-shop", owner, [{ name: "C", priceSantim: 1, stock: 1 }]);
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, a.productPublicIds[1]!));
    const lines = await priceCart(a.shopId, [a.variants[0]!, a.variants[1]!, b.variants[0]!]);
    expect(lines).toEqual([
      expect.objectContaining({ variantId: a.variants[0], priceSantim: 500, left: 2, inStock: true }),
    ]);
    expect(await priceCart(a.shopId, [])).toEqual([]);
    await db.update(variants).set({ active: false }).where(eq(variants.id, a.variants[0]!));
    expect(await priceCart(a.shopId, [a.variants[0]!])).toEqual([]);
    expect(await priceCart(trustedShopId(999999), [a.variants[0]!])).toEqual([]);
  });

  it("search words fold Amharic letter families and include brand and model", () => {
    expect(productSearchText("ሐበሻ ቀሚስ", { brand: "Habesha", model: "X1" })).toBe(
      productSearchText("ሀበሻ ቀሚስ habesha x1"),
    );
  });
});

describe("storage keys", () => {
  it("a photo key must be this shop's, of this kind, in the exact format", () => {
    expect(keyBelongsTo(`s/5/p/${UUID}.jpg`, trustedShopId(5), "product")).toBe(true);
    expect(keyBelongsTo(`s/5/logo/${UUID}.png`, trustedShopId(5), "logo")).toBe(true);
    expect(keyBelongsTo(`s/5/p/${UUID}.jpg`, trustedShopId(6), "product")).toBe(false);
    expect(keyBelongsTo(`s/5/p/${UUID}.jpg`, trustedShopId(5), "logo")).toBe(false);
    expect(keyBelongsTo(`s/5/p/../../a/1/licence/${UUID}.jpg`, trustedShopId(5), "product")).toBe(false);
    expect(keyBelongsTo(`s/5/p/${UUID}.svg`, trustedShopId(5), "product")).toBe(false);
  });

  it("papers and receipts only match their own application or shop", () => {
    expect(paperBelongsTo(`a/9/licence/${UUID}.jpg`, 9, "licence")).toBe(true);
    expect(paperBelongsTo(`a/9/licence/${UUID}.jpg`, 9, "id")).toBe(false);
    expect(paperBelongsTo(`a/90/licence/${UUID}.jpg`, 9, "licence")).toBe(false);
    expect(receiptBelongsTo(`b/3/${UUID}.webp`, 3)).toBe(true);
    expect(receiptBelongsTo(`b/3/${UUID}.webp`, 33)).toBe(false);
    expect(receiptBelongsTo(`s/3/p/${UUID}.webp`, 3)).toBe(false);
  });

  it("photo addresses: none without a public address set, old full addresses pass through", () => {
    expect(mediaUrl(null)).toBeNull();
    expect(mediaUrl(`s/5/p/${UUID}.jpg`)).toBeNull(); // tests run with no S3_PUBLIC_URL
    expect(mediaUrl("https://cdn.example/x.jpg")).toBe("https://cdn.example/x.jpg");
  });
});
