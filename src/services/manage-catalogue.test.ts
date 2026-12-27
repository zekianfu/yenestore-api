import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { ads, auditLog, platformStaff, productPhotos, products, shopMembers, variants } from "../db/schema";
import { parseStartParam } from "../lib/start-param";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import type { User } from "./users";

// Storage is not running in tests: pretend these keys were uploaded, and record deletions.
const uploaded = new Set<string>();
const deleted: string[] = [];
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    objectExists: async (key: string) => uploaded.has(key),
    deleteObjects: async (keys: string[]) => void deleted.push(...keys),
    mediaUrl: (key: string | null | undefined) => (key ? `https://media.test/${key}` : null),
  };
});

const { createProduct, updateProduct, manageProduct, runningLow, createCategory, addisNextMonthStart } =
  await import("./manage-catalogue");
const { listProducts, getProduct } = await import("./catalogue");
const { placeOrder, buyerOrder, changeStatus } = await import("./orders");

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const key = (shopId: number, n: number) =>
  `s/${shopId}/p/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.webp`;

let owner: User, buyer: User, otherOwner: User;
let A: TestShop, B: TestShop;

const phone = (over: Partial<Parameters<typeof createProduct>[3]> = {}) => ({
  name: "  iPhone   14 ",
  categoryId: null,
  description: null,
  facts: { brand: "Apple", condition: "Used, like new", colourOfBox: "ignored" },
  optionNames: ["Storage", "Colour"],
  variants: [
    { options: ["128 GB", "Blue"], priceSantim: 7_000_000, onHand: 2 },
    { options: ["128 GB", "Black"], priceSantim: 7_000_000, onHand: 0 },
    { options: ["256 GB", "Blue"], priceSantim: 8_000_000, onHand: 1 },
  ],
  photos: [] as string[],
  status: "active" as const,
  ...over,
});

beforeEach(async () => {
  await resetDb();
  uploaded.clear();
  deleted.length = 0;
  [owner, buyer, otherOwner] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  A = await makeShop("bole-mobile", owner!, [{ name: "Charger", priceSantim: 100_000, stock: 9 }]);
  B = await makeShop("merkato-style", otherOwner!, [{ name: "Dress", priceSantim: 450_000, stock: 5 }], {
    type: "clothes",
  });
});

describe("orders show what was ordered", () => {
  it("each item carries its product's first photo, and each row its first item", async () => {
    uploaded.add(key(A.shopId, 3));
    uploaded.add(key(A.shopId, 4));
    const { publicId } = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({ photos: [key(A.shopId, 3), key(A.shopId, 4)] }),
    );
    const mine = await manageProduct(A.shopId, publicId);
    const first = `https://media.test/${key(A.shopId, 3)}`;
    // First an iPhone alone (it has photos), then two chargers (no photo) with an iPhone.
    const solo = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: mine.variants[0]!.id, qty: 1, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });
    const o = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [
        { variantId: mine.variants[0]!.id, qty: 1, priceSantim: 7_000_000 },
        { variantId: A.variants[0]!, qty: 2, priceSantim: 100_000 },
      ],
      fulfilment: "pickup",
    });
    const read = async (path: string, who: User) =>
      (await (await call(path, { headers: bearer(who) })).json()) as Record<string, unknown>;
    // A row shows the order's first item as its page lists them, with that item's photo.
    const soloRow = { firstItem: "iPhone 14", firstPhoto: first, moreItems: 0, itemCount: 1 };
    const mixedRow = { firstItem: "Charger", firstPhoto: null, moreItems: 1, itemCount: 3 };

    // The buyer: the order page, the shop's Orders tab, and the orders from every shop.
    const page = await buyerOrder(A.shopId, buyer!.id, o.publicId);
    expect(page.items.map((i) => [i.productName, i.photo])).toEqual([
      ["Charger", null],
      ["iPhone 14", first],
    ]);
    const tab = (await read(`/v1/shops/${A.shop.code}/orders`, buyer!)) as {
      orders: { publicId: string; items: { photo: string | null }[] }[];
    };
    expect(tab.orders.find((x) => x.publicId === solo.publicId)!.items[0]!.photo).toBe(first);
    const everywhere = (await read("/v1/market/orders", buyer!)) as {
      orders: ({ publicId: string } & Record<string, unknown>)[];
    };
    expect(everywhere.orders.find((x) => x.publicId === solo.publicId)).toMatchObject(soloRow);
    expect(everywhere.orders.find((x) => x.publicId === o.publicId)).toMatchObject(mixedRow);
    expect(everywhere.orders[0]).not.toHaveProperty("id");

    // The shop: its list and the order page.
    const list = (await read(`/v1/manage/${A.shop.code}/orders`, owner!)) as {
      orders: ({ number: number } & Record<string, unknown>)[];
    };
    expect(list.orders.find((x) => x.number === solo.number)).toMatchObject({
      ...soloRow,
      shopType: A.shop.type,
    });
    expect(list.orders.find((x) => x.number === o.number)).toMatchObject({
      ...mixedRow,
      shopType: A.shop.type,
    });
    const one = (await read(`/v1/manage/${A.shop.code}/orders/${o.number}`, owner!)) as {
      shopType: string;
      items: { photo: string | null }[];
    };
    expect(one.shopType).toBe(A.shop.type);
    expect(one.items.map((i) => i.photo)).toEqual([null, first]);

    // Yene Store staff: every shop's orders.
    await db.insert(platformStaff).values({ userId: otherOwner!.id, role: "super_admin" });
    const all = (await read("/v1/admin/orders", otherOwner!)) as {
      orders: ({ id: number } & Record<string, unknown>)[];
    };
    expect(all.orders.find((x) => x.id === solo.id)).toMatchObject({ ...soloRow, shopType: A.shop.type });
    expect(all.orders.find((x) => x.id === o.id)).toMatchObject({ ...mixedRow, shopType: A.shop.type });

    // Another shop's order never borrows this one's items.
    const other = await placeOrder(B.shop, B.shopId, buyer!, {
      items: [{ variantId: B.variants[0]!, qty: 1, priceSantim: 450_000 }],
      fulfilment: "pickup",
    });
    const both = (await read("/v1/market/orders", buyer!)) as {
      orders: { publicId: string; firstItem: string; firstPhoto: string | null; moreItems: number }[];
    };
    expect(both.orders.find((x) => x.publicId === other.publicId)).toMatchObject({
      firstItem: "Dress",
      firstPhoto: null,
      moreItems: 0,
    });
  });

  it("when the photo is changed, orders show the new first photo", async () => {
    uploaded.add(key(A.shopId, 5));
    uploaded.add(key(A.shopId, 6));
    const { publicId } = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({ photos: [key(A.shopId, 5)] }),
    );
    const mine = await manageProduct(A.shopId, publicId);
    const o = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: mine.variants[0]!.id, qty: 1, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });
    await db
      .update(productPhotos)
      .set({ sort: 1 })
      .where(eq(productPhotos.url, key(A.shopId, 5)));
    const [row] = await db.select({ id: products.id }).from(products).where(eq(products.publicId, publicId));
    await db
      .insert(productPhotos)
      .values({ shopId: A.shopId, productId: row!.id, url: key(A.shopId, 6), sort: 0 });
    const page = await buyerOrder(A.shopId, buyer!.id, o.publicId);
    expect(page.items[0]!.photo).toBe(`https://media.test/${key(A.shopId, 6)}`);
  });
});

describe("discounts", () => {
  const onSale = () =>
    phone({
      variants: [
        // The cheapest version is 20% off; the dearest 10% off; one has no discount.
        { options: ["128 GB", "Blue"], priceSantim: 6_000_000, wasPriceSantim: 7_500_000, onHand: 2 },
        { options: ["128 GB", "Black"], priceSantim: 7_000_000, onHand: 1 },
        { options: ["256 GB", "Blue"], priceSantim: 7_200_000, wasPriceSantim: 8_000_000, onHand: 1 },
      ],
    });

  it("shows the old price and the percent off on cards, the product page and the owner's list", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, onSale());
    const card = (await listProducts(A.shopId)).items.find((i) => i.publicId === publicId)!;
    expect(card).toMatchObject({ priceFrom: 6_000_000, wasFrom: 7_500_000, salePct: 20 });
    const plain = (await listProducts(A.shopId)).items.find((i) => i.name === "Charger")!;
    expect(plain).toMatchObject({ wasFrom: null, salePct: null });
    const page = await getProduct(A.shopId, publicId);
    expect(page.variants.map((v) => v.wasPriceSantim)).toEqual([7_500_000, null, 8_000_000]);
    const mine = await manageProduct(A.shopId, publicId);
    expect(mine.variants.map((v) => v.wasPriceSantim)).toEqual([7_500_000, null, 8_000_000]);
    const r = await call(`/v1/manage/${A.shop.code}/products`, { headers: bearer(owner!) });
    const list = (await r.json()) as { products: { publicId: string; salePct: number | null }[] };
    expect(list.products.find((x) => x.publicId === publicId)!.salePct).toBe(20);
    // The marketplace card carries the same.
    const market = (await (await call("/v1/market", { headers: bearer(buyer!) })).json()) as {
      newItems: { publicId: string; wasFrom: number | null; salePct: number | null }[];
    };
    expect(market.newItems.find((x) => x.publicId === publicId)).toMatchObject({
      wasFrom: 7_500_000,
      salePct: 20,
    });
  });

  it("the shop and each item carry their short link for the Share button", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, onSale());
    const shop = (await (await call(`/v1/shops/${A.shop.code}`, { headers: bearer(buyer!) })).json()) as {
      shop: { link: string };
    };
    expect(shop.shop.link).toBe(`http://localhost:4100/${A.shop.code}`);
    const item = (await (
      await call(`/v1/shops/${A.shop.code}/products/${publicId}`, { headers: bearer(buyer!) })
    ).json()) as { link: string; publicId: string };
    expect(item.link).toBe(`${shop.shop.link}/${publicId}`);
    // The short link's page leads people to that item in the bot (the same parser the app's start uses).
    const page = await (await call(new URL(item.link).pathname)).text();
    const to = /href="(tg:\/\/resolve\?domain=yenestorebot&amp;startapp=[^"]+)"/.exec(page)![1]!;
    expect(parseStartParam(to.split("startapp=")[1]!)).toMatchObject({
      kind: "product",
      code: A.shop.code,
      productId: publicId,
    });
  });

  it("the percent on a card belongs to the price beside it (the cheapest version's)", async () => {
    // The cheapest version is 10% off; a dearer one is half price.
    const mixed = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({
        variants: [
          { options: ["128 GB", "Blue"], priceSantim: 5_400_000, wasPriceSantim: 6_000_000, onHand: 2 },
          { options: ["256 GB", "Blue"], priceSantim: 6_000_000, wasPriceSantim: 12_000_000, onHand: 1 },
        ],
      }),
    );
    const card = (await listProducts(A.shopId)).items.find((i) => i.publicId === mixed.publicId)!;
    expect(card).toMatchObject({ priceFrom: 5_400_000, wasFrom: 6_000_000, salePct: 10 });
    // Only a dearer version is discounted: the card shows the cheapest price with no label.
    const dear = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({
        name: "Galaxy A55",
        variants: [
          { options: ["128 GB", "Blue"], priceSantim: 3_000_000, onHand: 2 },
          { options: ["256 GB", "Blue"], priceSantim: 3_500_000, wasPriceSantim: 4_000_000, onHand: 1 },
        ],
      }),
    );
    const plain = (await listProducts(A.shopId)).items.find((i) => i.publicId === dear.publicId)!;
    expect(plain).toMatchObject({ priceFrom: 3_000_000, wasFrom: null, salePct: null });
    // The owner's own list still marks both as on sale, with the biggest discount of any version.
    const r = await call(`/v1/manage/${A.shop.code}/products`, { headers: bearer(owner!) });
    const mine = (await r.json()) as { products: { publicId: string; salePct: number | null }[] };
    const pct = (id: string) => mine.products.find((x) => x.publicId === id)!.salePct;
    expect(pct(mixed.publicId)).toBe(50);
    expect(pct(dear.publicId)).toBe(12);
  });

  it("buyers pay the price, never the old price", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, onSale());
    const page = await getProduct(A.shopId, publicId);
    const v = page.variants[0]!;
    const order = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: v.id, qty: 1, priceSantim: v.priceSantim }],
      fulfilment: "pickup",
    });
    expect(order.totalSantim).toBe(6_000_000);
    // The old price is not accepted as the price to pay.
    await expect(
      placeOrder(A.shop, A.shopId, buyer!, {
        items: [{ variantId: v.id, qty: 1, priceSantim: v.wasPriceSantim! }],
        fulfilment: "pickup",
      }),
    ).rejects.toMatchObject({ code: "price_changed" });
  });

  it("refuses an old price that isn't more than the price, and a save without it removes the discount", async () => {
    const bad = onSale();
    bad.variants[0]!.wasPriceSantim = 6_000_000;
    await expect(createProduct(A.shop, A.shopId, owner!.id, bad)).rejects.toMatchObject({ status: 422 });
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, onSale());
    const before = await manageProduct(A.shopId, publicId);
    await updateProduct(A.shop, A.shopId, owner!.id, publicId, {
      ...onSale(),
      version: before.version,
      variants: before.variants.map((v) => ({
        id: v.id,
        options: v.options,
        priceSantim: v.priceSantim,
        onHand: v.onHand,
        onHandSeen: v.onHand,
      })),
    });
    const card = (await listProducts(A.shopId)).items.find((i) => i.publicId === publicId)!;
    expect(card).toMatchObject({ wasFrom: null, salePct: null });
    // The database refuses it too, whatever code writes the row.
    const [row] = await db.select().from(products).where(eq(products.publicId, publicId));
    await expect(
      db.update(variants).set({ wasPriceSantim: 1 }).where(eq(variants.productId, row!.id)),
    ).rejects.toThrow();
  });
});

describe("adding a product", () => {
  it("saves options, prices and stock, keeps only the type's fields, and shows it to buyers", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const p = await manageProduct(A.shopId, publicId);
    expect(p.name).toBe("iPhone 14");
    expect(p.facts).toEqual({ brand: "Apple", condition: "Used, like new" });
    expect(p.variants.map((v) => [v.options.join("/"), v.priceSantim, v.onHand])).toEqual([
      ["128 GB/Blue", 7_000_000, 2],
      ["128 GB/Black", 7_000_000, 0],
      ["256 GB/Blue", 8_000_000, 1],
    ]);
    const list = await listProducts(A.shopId, { q: "iphone" });
    expect(list.items.map((i) => i.publicId)).toContain(publicId);
    // The card's grey line: the cheapest version's first choice and the condition.
    expect(list.items.find((i) => i.publicId === publicId)?.meta).toBe("128 GB · Used, like new");
    // "New arrivals": newest first, one page, no cursor.
    const newest = await listProducts(A.shopId, { newest: true, limit: 1, after: 1 });
    expect(newest.items[0]?.publicId).toBe(publicId);
    expect(newest.nextAfter).toBeNull();
    const audit = await db.select().from(auditLog).where(eq(auditLog.target, publicId));
    expect(audit[0]?.action).toBe("product.create");
  });

  it("a draft or hidden product is not shown to buyers", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone({ status: "draft" }));
    expect((await listProducts(A.shopId)).items.map((i) => i.publicId)).not.toContain(publicId);
    await expect(getProduct(A.shopId, publicId)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses options the shop type doesn't have, repeated combinations and a missing name", async () => {
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ optionNames: ["Size", "Colour"] })),
    ).rejects.toMatchObject({ status: 422 });
    const twice = phone().variants;
    twice[1] = { ...twice[0]!, options: ["128 gb", "blue"] };
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ variants: twice })),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(createProduct(A.shop, A.shopId, owner!.id, phone({ name: " " }))).rejects.toMatchObject({
      status: 422,
    });
  });

  it("refuses another shop's category", async () => {
    const cat = await createCategory(B.shopId, otherOwner!.id, "Dresses");
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ categoryId: cat.id })),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("photos", () => {
  it("keeps the order, refuses another shop's photo or one that never finished uploading", async () => {
    uploaded.add(key(A.shopId, 1)).add(key(A.shopId, 2)).add(key(B.shopId, 3));
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ photos: [key(B.shopId, 3)] })),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ photos: [key(A.shopId, 9)] })),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ photos: ["https://evil.example/x.webp"] })),
    ).rejects.toMatchObject({ status: 422 });

    const { publicId } = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({ photos: [key(A.shopId, 2), key(A.shopId, 1)] }),
    );
    expect((await manageProduct(A.shopId, publicId)).photos.map((p) => p.key)).toEqual([
      key(A.shopId, 2),
      key(A.shopId, 1),
    ]);
    expect((await getProduct(A.shopId, publicId)).photos[0]).toBe(`https://media.test/${key(A.shopId, 2)}`);

    // Removing a photo deletes the file only after the save.
    const p = await manageProduct(A.shopId, publicId);
    await updateProduct(A.shop, A.shopId, owner!.id, publicId, {
      ...editable(p),
      photos: [key(A.shopId, 1)],
    });
    expect(deleted).toEqual([key(A.shopId, 2)]);
  });
});

/** The editor sends back what it loaded, with the stock it showed. */
function editable(p: Awaited<ReturnType<typeof manageProduct>>) {
  return {
    name: p.name,
    categoryId: p.categoryId,
    description: p.description,
    facts: p.facts,
    optionNames: p.optionNames,
    status: p.status,
    version: p.version,
    photos: p.photos.map((ph) => ph.key),
    variants: p.variants.map((v) => ({
      id: v.id,
      options: v.options,
      priceSantim: v.priceSantim,
      onHand: v.onHand,
      onHandSeen: v.onHand,
    })),
  };
}

describe("editing a product", () => {
  it("a removed combination is switched off, not deleted, and old orders keep working", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const p = await manageProduct(A.shopId, publicId);
    const blue128 = p.variants[0]!;
    const order = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: blue128.id, qty: 1, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });

    const next = editable(p);
    next.variants = next.variants.slice(1);
    next.variants[1]!.priceSantim = 7_900_000;
    await updateProduct(A.shop, A.shopId, owner!.id, publicId, next);

    const after = await manageProduct(A.shopId, publicId);
    expect(after.variants.map((v) => v.options.join("/"))).toEqual(["128 GB/Black", "256 GB/Blue"]);
    expect(after.variants[1]!.priceSantim).toBe(7_900_000);
    const [row] = await db.select().from(variants).where(eq(variants.id, blue128.id));
    expect(row!.active).toBe(false);
    expect((await getProduct(A.shopId, publicId)).variants.map((v) => v.id)).not.toContain(blue128.id);
    const old = await buyerOrder(A.shopId, buyer!.id, order.publicId);
    expect(old.items[0]!.options).toEqual(["128 GB", "Blue"]);
  });

  it("adds a new combination with its own stock", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const next = editable(await manageProduct(A.shopId, publicId));
    next.variants.push({ options: ["256 GB", "Black"], priceSantim: 8_000_000, onHand: 4 } as never);
    await updateProduct(A.shop, A.shopId, owner!.id, publicId, next);
    const after = await manageProduct(A.shopId, publicId);
    expect(after.variants.at(-1)).toMatchObject({ options: ["256 GB", "Black"], onHand: 4, held: 0 });
  });

  it("stock can't go below what new orders hold", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const p = await manageProduct(A.shopId, publicId);
    const v = p.variants[0]!; // 2 on hand
    await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: v.id, qty: 2, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });
    const next = editable(p);
    next.variants[0]!.onHand = 1;
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, next)).rejects.toMatchObject({
      status: 409,
      code: "stock_held",
    });
    expect(await stockOf(v.id)).toEqual({ onHand: 2, held: 2 });
  });

  it("stock that changed while the owner was editing (an order confirmed) is not overwritten", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const v = (await manageProduct(A.shopId, publicId)).variants[0]!; // 2 on hand
    const order = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: v.id, qty: 1, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });
    const open = editable(await manageProduct(A.shopId, publicId)); // shows 2
    // Meanwhile staff confirm the order: one unit leaves stock.
    await changeStatus(A.shop, A.shopId, order.id, "confirmed", { kind: "staff", userId: owner!.id });
    expect(await stockOf(v.id)).toEqual({ onHand: 1, held: 0 });

    open.variants[0]!.onHand = 3;
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, open)).rejects.toMatchObject({
      status: 409,
      code: "stock_changed",
    });
    expect((await stockOf(v.id)).onHand).toBe(1);
  });

  it("a second editor can't undo the first one's save, and the first one's photo stays", async () => {
    uploaded.add(key(A.shopId, 1));
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const e1 = editable(await manageProduct(A.shopId, publicId));
    const e2 = editable(await manageProduct(A.shopId, publicId));
    e1.photos = [key(A.shopId, 1)];
    e1.name = "iPhone 14 Pro";
    await updateProduct(A.shop, A.shopId, owner!.id, publicId, e1);

    e2.variants[0]!.priceSantim = 6_900_000;
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, e2)).rejects.toMatchObject({
      status: 409,
      code: "conflict",
    });
    const now = await manageProduct(A.shopId, publicId);
    expect(now.name).toBe("iPhone 14 Pro");
    expect(now.photos.map((p) => p.key)).toEqual([key(A.shopId, 1)]);
    expect(now.variants[0]!.priceSantim).toBe(7_000_000);
    expect(deleted).toEqual([]);
    // Without a version an update is refused too.
    await expect(
      updateProduct(A.shop, A.shopId, owner!.id, publicId, { ...editable(now), version: undefined }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses the same combination id twice, and a photo another product uses", async () => {
    uploaded.add(key(A.shopId, 5));
    const first = await createProduct(A.shop, A.shopId, owner!.id, phone({ photos: [key(A.shopId, 5)] }));
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const next = editable(await manageProduct(A.shopId, publicId));
    next.variants[1] = { ...next.variants[1]!, id: next.variants[0]!.id };
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, next)).rejects.toMatchObject({
      status: 422,
    });
    const other = editable(await manageProduct(A.shopId, publicId));
    other.photos = [key(A.shopId, 5)];
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, other)).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      createProduct(A.shop, A.shopId, owner!.id, phone({ photos: [key(A.shopId, 5)] })),
    ).rejects.toMatchObject({ status: 422 });
    expect((await manageProduct(A.shopId, first.publicId)).photos).toHaveLength(1);
  });

  it("the database itself refuses one photo on two products (two saves at the same moment)", async () => {
    uploaded.add(key(A.shopId, 8));
    const a = await createProduct(A.shop, A.shopId, owner!.id, phone({ photos: [key(A.shopId, 8)] }));
    const b = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const [row] = await db
      .select({ id: products.id })
      .from(products)
      .where(eq(products.publicId, b.publicId));
    await expect(
      db.insert(productPhotos).values({ shopId: A.shopId, productId: row!.id, url: key(A.shopId, 8) }),
    ).rejects.toThrow();
    expect((await manageProduct(A.shopId, a.publicId)).photos).toHaveLength(1);
  });

  it("a failed save deletes no photo files", async () => {
    uploaded.add(key(A.shopId, 7));
    const { publicId } = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({ photos: [key(A.shopId, 7)] }),
    );
    const p = await manageProduct(A.shopId, publicId);
    const v = p.variants[2]!; // 1 on hand
    await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: v.id, qty: 1, priceSantim: 8_000_000 }],
      fulfilment: "pickup",
    });
    const next = editable(p);
    next.photos = [];
    next.variants[2]!.onHand = 0; // below the held 1: refused
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, next)).rejects.toMatchObject({
      code: "stock_held",
    });
    expect(deleted).toEqual([]);
    expect((await manageProduct(A.shopId, publicId)).photos).toHaveLength(1);
  });

  it("refuses a variant id that belongs to another product or shop, and changes nothing", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const next = editable(await manageProduct(A.shopId, publicId));
    next.variants[0]!.id = B.variants[0]!; // shop B's dress
    next.variants[0]!.priceSantim = 1;
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, next)).rejects.toMatchObject({
      status: 422,
    });
    next.variants[0]!.id = A.variants[0]!; // shop A's charger, a different product
    await expect(updateProduct(A.shop, A.shopId, owner!.id, publicId, next)).rejects.toMatchObject({
      status: 422,
    });
    const [dress] = await db.select().from(variants).where(eq(variants.id, B.variants[0]!));
    expect(dress!.priceSantim).toBe(450_000);
    const [charger] = await db.select().from(variants).where(eq(variants.id, A.variants[0]!));
    expect(charger!.priceSantim).toBe(100_000);
    expect((await manageProduct(A.shopId, publicId)).variants[0]!.priceSantim).toBe(7_000_000);
  });
});

describe("running low", () => {
  it("lists visible variants at or below the shop's limit, and leaves hidden products out", async () => {
    await createProduct(A.shop, A.shopId, owner!.id, phone());
    await createProduct(A.shop, A.shopId, owner!.id, phone({ name: "Hidden phone", status: "hidden" }));
    const low = await runningLow(A.shop, A.shopId);
    expect(low.map((l) => [l.options.join("/"), l.left])).toEqual([
      ["128 GB/Black", 0],
      ["256 GB/Blue", 1],
    ]);
  });
});

describe("who may do what (through the API)", () => {
  it("staff can look but not change; other shops can't even look", async () => {
    const staff = await makeUser();
    await db.insert(shopMembers).values({ shopId: A.shopId, userId: staff.id, role: "staff" });
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const path = `/v1/manage/bole-mobile/products/${publicId}`;
    const p = await manageProduct(A.shopId, publicId);

    expect((await call(path, { headers: bearer(staff) })).status).toBe(200);
    const put = await call(path, {
      method: "PUT",
      headers: bearer(staff),
      body: JSON.stringify(editable(p)),
    });
    expect(put.status).toBe(403);
    const post = await call("/v1/manage/bole-mobile/products", {
      method: "POST",
      headers: bearer(staff),
      body: JSON.stringify(phone()),
    });
    expect(post.status).toBe(403);
    const upload = await call("/v1/manage/bole-mobile/uploads", {
      method: "POST",
      headers: bearer(staff),
      body: JSON.stringify({ kind: "product", contentType: "image/webp" }),
    });
    expect(upload.status).toBe(403);

    expect((await call(path, { headers: bearer(otherOwner!) })).status).toBe(403);
    expect((await call("/v1/manage/bole-mobile/products", { headers: bearer(otherOwner!) })).status).toBe(
      403,
    );
    // Asking your own shop for another shop's product: not found.
    const bProduct = `/v1/manage/merkato-style/products/${B.productPublicIds[0]}`;
    expect((await call(bProduct, { headers: bearer(owner!) })).status).toBe(403);
    expect(
      (await call(`/v1/manage/bole-mobile/products/${B.productPublicIds[0]}`, { headers: bearer(owner!) }))
        .status,
    ).toBe(404);
  });

  it("the owner saves through the API and gets the saved product back", async () => {
    const res = await call("/v1/manage/bole-mobile/products", {
      method: "POST",
      headers: bearer(owner!),
      body: JSON.stringify(phone()),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { publicId: string; variants: unknown[] };
    expect(body.variants).toHaveLength(3);
    // Photo uploads answer "not set up" when no bucket is configured (as in tests).
    const upload = await call("/v1/manage/bole-mobile/uploads", {
      method: "POST",
      headers: bearer(owner!),
      body: JSON.stringify({ kind: "product", contentType: "image/webp" }),
    });
    expect(upload.status).toBe(503);
  });

  it("categories: names are unique per shop", async () => {
    await createCategory(A.shopId, owner!.id, "Phones 2");
    await expect(createCategory(A.shopId, owner!.id, "phones 2")).rejects.toMatchObject({ status: 422 });
    // The same name in another shop is fine.
    await expect(createCategory(B.shopId, otherOwner!.id, "Phones 2")).resolves.toBeTruthy();
  });
});

describe("deleting a product", () => {
  const del = (u: User, publicId: string, code = "bole-mobile") =>
    call(`/v1/manage/${code}/products/${publicId}`, { method: "DELETE", headers: bearer(u) });

  it("gone for buyers and the shop, kept for past orders, and can't be deleted or saved again", async () => {
    uploaded.add(key(A.shopId, 7));
    const { publicId } = await createProduct(
      A.shop,
      A.shopId,
      owner!.id,
      phone({ photos: [key(A.shopId, 7)] }),
    );
    const mine = await manageProduct(A.shopId, publicId);
    const o = await placeOrder(A.shop, A.shopId, buyer!, {
      items: [{ variantId: mine.variants[0]!.id, qty: 1, priceSantim: 7_000_000 }],
      fulfilment: "pickup",
    });

    expect((await del(owner!, publicId)).status).toBe(200);

    // Buyers: not in the shop, no product page.
    expect((await listProducts(A.shopId)).items.map((i) => i.publicId)).not.toContain(publicId);
    await expect(getProduct(A.shopId, publicId)).rejects.toMatchObject({ status: 404 });
    // The shop: not in its list (nor under "hidden"), and the editor can't open or save it.
    for (const q of ["", "?status=hidden"]) {
      const list = (await (
        await call(`/v1/manage/bole-mobile/products${q}`, { headers: bearer(owner!) })
      ).json()) as { products: { publicId: string }[] };
      expect(list.products.map((p) => p.publicId)).not.toContain(publicId);
    }
    await expect(manageProduct(A.shopId, publicId)).rejects.toMatchObject({ status: 404 });
    await expect(
      updateProduct(A.shop, A.shopId, owner!.id, publicId, { ...editable(mine), status: "active" }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await del(owner!, publicId)).status).toBe(404);

    // The past order still shows what was bought, at the price paid, with its photo.
    const page = await buyerOrder(A.shopId, buyer!.id, o.publicId);
    expect(page.items.map((i) => [i.productName, i.unitPriceSantim, i.photo])).toEqual([
      ["iPhone 14", 7_000_000, `https://media.test/${key(A.shopId, 7)}`],
    ]);
    // The photo file is kept for that order.
    expect(deleted).toEqual([]);

    const [row] = await db.select().from(products).where(eq(products.publicId, publicId));
    expect(row!.status).toBe("hidden");
    expect(row!.deletedAt).not.toBeNull();
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "product.delete"));
    expect(audit).toMatchObject([{ shopId: A.shopId, actorUserId: owner!.id, target: publicId }]);
  });

  it("owners and managers may delete; staff and other shops may not", async () => {
    const [staff, manager] = await Promise.all([makeUser(), makeUser()]);
    await db.insert(shopMembers).values([
      { shopId: A.shopId, userId: staff.id, role: "staff" },
      { shopId: A.shopId, userId: manager.id, role: "manager" },
    ]);
    const id = A.productPublicIds[0]!;
    expect((await del(staff, id)).status).toBe(403);
    expect((await del(otherOwner!, id)).status).toBe(403);
    // Another shop's product through your own shop: not found, and it stays.
    expect((await del(owner!, B.productPublicIds[0]!)).status).toBe(404);
    expect((await listProducts(B.shopId)).items).toHaveLength(1);
    expect((await listProducts(A.shopId)).items).toHaveLength(1);
    expect((await del(manager, id)).status).toBe(200);
    expect((await listProducts(A.shopId)).items).toHaveLength(0);
  });

  it("a product deleted while shown keeps its place until the 1st of next month, Addis Ababa time", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const draft = await createProduct(A.shop, A.shopId, owner!.id, phone({ status: "draft" }));
    await del(owner!, publicId);
    await del(owner!, draft.publicId);
    const rows = await db
      .select({ publicId: products.publicId, held: products.limitHeldUntil })
      .from(products)
      .where(eq(products.shopId, A.shopId));
    const held = (id: string) => rows.find((r) => r.publicId === id)!.held;
    // 00:00 on the 1st of next month in Addis Ababa (UTC+3) is 21:00 UTC the day before.
    const now = new Date(Date.now() + 3 * 3600_000);
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 3 * 3600_000);
    expect(held(publicId)!.toISOString()).toBe(next.toISOString());
    // A draft never took a place, so it holds none.
    expect(held(draft.publicId)).toBeNull();
  });

  it("the month ends at midnight Addis Ababa time, not UTC", async () => {
    const at = async (iso: string) => {
      const [r] = await db.execute<{ t: Date }>(
        sql`select ${addisNextMonthStart(sql`${iso}::timestamptz`)} as t`,
      );
      return new Date(r!.t).toISOString();
    };
    // 31 Dec 23:59 in Addis Ababa (20:59 UTC) is still December: held until 1 Jan.
    expect(await at("2026-12-31T20:59:00Z")).toBe("2026-12-31T21:00:00.000Z");
    // 1 Jan 00:30 in Addis Ababa (31 Dec 21:30 UTC) is January: held until 1 Feb.
    expect(await at("2026-12-31T21:30:00Z")).toBe("2027-01-31T21:00:00.000Z");
    expect(await at("2027-02-14T09:00:00Z")).toBe("2027-02-28T21:00:00.000Z");
  });

  it("an item with an ad waiting, booked or running can't be deleted until the ad ends", async () => {
    const { publicId } = await createProduct(A.shop, A.shopId, owner!.id, phone());
    const [p] = await db.select({ id: products.id }).from(products).where(eq(products.publicId, publicId));
    const [ad] = await db
      .insert(ads)
      .values({
        place: "listing",
        shopId: A.shopId,
        productId: p!.id,
        minutes: 60,
        status: "approved",
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + 3_600_000),
        createdBy: owner!.id,
      })
      .returning();
    const res = await del(owner!, publicId);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "once the ad ends",
    );
    await db.update(ads).set({ status: "waiting", startsAt: null, endsAt: null }).where(eq(ads.id, ad!.id));
    expect((await del(owner!, publicId)).status).toBe(409);
    // Booked for later: still blocks.
    const at = (ms: number) => new Date(Date.now() + ms);
    await db
      .update(ads)
      .set({ status: "approved", startsAt: at(3_600_000), endsAt: at(7_200_000) })
      .where(eq(ads.id, ad!.id));
    expect((await del(owner!, publicId)).status).toBe(409);
    // Its end has passed but the end sweep hasn't closed it (while ads are switched off it may
    // still be owed time): still blocks.
    await db
      .update(ads)
      .set({ startsAt: at(-7_200_000), endsAt: at(-1000) })
      .where(eq(ads.id, ad!.id));
    expect((await del(owner!, publicId)).status).toBe(409);
    // Stopped or rejected ads don't block.
    for (const status of ["stopped", "rejected"] as const) {
      await db.update(ads).set({ status }).where(eq(ads.id, ad!.id));
      expect((await del(owner!, publicId)).status).toBe(200);
      await db
        .update(products)
        .set({ deletedAt: null, status: "active", limitHeldUntil: null })
        .where(eq(products.id, p!.id));
    }
    // Ended and closed by the sweep: the item can go.
    await db.update(ads).set({ status: "approved", endToldAt: new Date() }).where(eq(ads.id, ad!.id));
    expect((await del(owner!, publicId)).status).toBe(200);
  });

  it("deleted products don't count toward 5,000, but every product ever made is capped at 20,000", async () => {
    const fill = (n: number, deleted: boolean) =>
      db.execute(sql`
        insert into products (shop_id, public_id, name, search_text, status, deleted_at)
        select ${A.shopId}, ${deleted ? "d" : "k"} || lpad(g::text, 11, '0'), 'Filler', 'filler', 'draft',
               ${deleted ? sql`now()` : sql`null`}
        from generate_series(1, ${n}) g`);
    const draft = () => createProduct(A.shop, A.shopId, owner!.id, phone({ status: "draft" }));
    // The fixture's charger plus 4,999 drafts: 5,000 kept products, so a new one is refused.
    await fill(4999, false);
    await expect(draft()).rejects.toMatchObject({ message: expect.stringContaining("up to 5,000 products") });
    // Deleting them frees the room.
    await db.execute(
      sql`update products set deleted_at = now() where shop_id = ${A.shopId} and name = 'Filler'`,
    );
    await expect(draft()).resolves.toBeTruthy();
    // 20,000 rows ever made (deleted included) is the end, with its own message.
    await fill(20_000 - 5_001, true);
    await expect(draft()).rejects.toMatchObject({
      message: "This shop has added and deleted too many products to add more. Ask Yene Store for help.",
    });
  });
});
