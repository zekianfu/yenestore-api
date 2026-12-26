import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { productPhotos, products, shops, variants } from "../db/schema";
import { YENE_CARD_JPEG } from "../lib/share-card";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { clearShareImageCache, prepareShare, shareImageCacheBytes, shareResult } from "./share";
import type { User } from "./users";

// Storage isn't running in tests: the shop's photos are made here.
const stored = new Map<string, Buffer>();
const reads: string[] = [];
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    readPublicImage: async (key: string) => {
      reads.push(key);
      return stored.get(key) ?? null;
    },
  };
});

const app = createApp();
const red = () =>
  sharp({ create: { width: 400, height: 300, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
    .webp()
    .toBuffer();
const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8;

let owner: User, buyer: User, bole: TestShop, photoKey: string;

beforeEach(async () => {
  await resetDb();
  stored.clear();
  reads.length = 0;
  clearShareImageCache();
  [owner, buyer] = await Promise.all([makeUser({ name: "Owner" }), makeUser({ name: "Hana" })]);
  bole = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
    { name: "Phone case", priceSantim: 50_000, stock: 9 },
  ]);
  await db
    .update(shops)
    .set({ name: "Peace phone", area: "Bole", city: "Addis Ababa" })
    .where(eq(shops.id, bole.shopId));
  const [p] = await db.select().from(products).where(eq(products.publicId, bole.productPublicIds[0]!));
  photoKey = `s/${bole.shopId}/p/00000000-0000-4000-8000-000000000001.webp`;
  await db.insert(productPhotos).values({ shopId: bole.shopId, productId: p!.id, url: photoKey, sort: 0 });
  stored.set(photoKey, await red());
});

describe("share cards", () => {
  it("an item's card: its photo, name, price, shop and an Open button to the item", async () => {
    const r = await shareResult(
      { kind: "product", code: "bole-mobile", productId: bole.productPublicIds[0]! },
      "en",
    );
    expect(r.type).toBe("photo");
    expect(r.photo_url).toMatch(
      new RegExp(`^http://localhost:4100/v1/share/img/p/${bole.productPublicIds[0]}\\.jpg\\?v=[0-9a-f]{10}$`),
    );
    expect(r.caption).toBe("iPhone 13\n65,000 ETB · Peace phone");
    expect(r.reply_markup!.inline_keyboard[0]![0]).toMatchObject({
      text: "Open",
      url: `https://t.me/yenestorebot?startapp=bole-mobile_p${bole.productPublicIds[0]}`,
    });
  });

  it("a shop's card in Amharic, and Yene Store's own card", async () => {
    const s = await shareResult({ kind: "shop", code: "bole-mobile" }, "am");
    expect(s.caption).toBe("Peace phone\nBole, Addis Ababa");
    expect(s.reply_markup!.inline_keyboard[0]![0]).toMatchObject({
      text: "ሱቁን ክፈት",
      url: "https://t.me/yenestorebot?startapp=bole-mobile",
    });
    const m = await shareResult({ kind: "market" }, "en");
    expect(m.photo_url).toContain("/v1/share/img/y/home.jpg");
    expect(m.reply_markup!.inline_keyboard[0]![0]).toMatchObject({
      url: "https://t.me/yenestorebot?startapp",
    });
  });

  it("nothing hidden gets a card: a closed shop or a hidden item is not found", async () => {
    await db
      .update(products)
      .set({ status: "hidden" })
      .where(eq(products.publicId, bole.productPublicIds[0]!));
    await expect(
      shareResult({ kind: "product", code: "bole-mobile", productId: bole.productPublicIds[0]! }, "en"),
    ).rejects.toMatchObject({ status: 404 });
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, bole.shopId));
    await expect(shareResult({ kind: "shop", code: "bole-mobile" }, "en")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("the picture Telegram fetches is a JPEG of the item's photo, with no sign-in", async () => {
    const r = await app.request(`/v1/share/img/p/${bole.productPublicIds[0]}.jpg`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    const body = Buffer.from(await r.arrayBuffer());
    expect(isJpeg(body)).toBe(true);
    expect(body.equals(YENE_CARD_JPEG)).toBe(false);
    const { width, height } = await sharp(body).metadata();
    expect([width, height]).toEqual([400, 300]);
  });

  it("a hidden item's photo is never served: the Yene Store card instead", async () => {
    await db
      .update(products)
      .set({ status: "hidden" })
      .where(eq(products.publicId, bole.productPublicIds[0]!));
    const hidden = Buffer.from(
      await (await app.request(`/v1/share/img/p/${bole.productPublicIds[0]}.jpg`)).arrayBuffer(),
    );
    expect(hidden.equals(YENE_CARD_JPEG)).toBe(true);
    const odd = await app.request(`/v1/share/img/x/whatever.jpg`);
    expect(odd.status).toBe(404);
    const home = Buffer.from(await (await app.request(`/v1/share/img/y/home.jpg`)).arrayBuffer());
    expect(home.equals(YENE_CARD_JPEG)).toBe(true);
  });

  it("versions switched off don't count: the price is from versions on sale, and none on sale means no card", async () => {
    const [p] = await db.select().from(products).where(eq(products.publicId, bole.productPublicIds[0]!));
    await db
      .insert(variants)
      .values({ shopId: bole.shopId, productId: p!.id, priceSantim: 5_000_000, active: false });
    const target = { kind: "product", code: "bole-mobile", productId: bole.productPublicIds[0]! } as const;
    expect((await shareResult(target, "en")).caption).toBe("iPhone 13\n65,000 ETB · Peace phone");

    await db.update(variants).set({ active: false }).where(eq(variants.productId, p!.id));
    await expect(shareResult(target, "en")).rejects.toMatchObject({ status: 404 });
    const img = await app.request(`/v1/share/img/p/${bole.productPublicIds[0]}.jpg`);
    expect(Buffer.from(await img.arrayBuffer()).equals(YENE_CARD_JPEG)).toBe(true);
    expect(img.headers.get("cache-control")).toBe("no-store");
  });

  it("each photo is converted once, whatever ?v= says, and kept for the next fetch", async () => {
    const url = `/v1/share/img/p/${bole.productPublicIds[0]}.jpg`;
    const a = Buffer.from(await (await app.request(`${url}?v=1`)).arrayBuffer());
    const b = Buffer.from(await (await app.request(`${url}?v=2`)).arrayBuffer());
    expect(a.equals(b)).toBe(true);
    expect(reads).toEqual([photoKey]);
  });

  it("two fetches of one photo at the same moment share one conversion, and it's counted once", async () => {
    const url = `/v1/share/img/p/${bole.productPublicIds[0]}.jpg`;
    const [a, b] = await Promise.all([app.request(url), app.request(url)]);
    const [ja, jb] = [Buffer.from(await a.arrayBuffer()), Buffer.from(await b.arrayBuffer())];
    expect(ja.equals(jb)).toBe(true);
    expect(reads).toEqual([photoKey]);
    expect(shareImageCacheBytes()).toBe(ja.length);
  });

  it("an item whose photo can't be read shows its shop's logo, not the Yene Store card", async () => {
    const logoKey = `s/${bole.shopId}/logo/00000000-0000-4000-8000-000000000002.png`;
    await db.update(shops).set({ logoUrl: logoKey }).where(eq(shops.id, bole.shopId));
    stored.delete(photoKey);
    stored.set(
      logoKey,
      await sharp({ create: { width: 200, height: 200, channels: 3, background: "#00ff00" } })
        .png()
        .toBuffer(),
    );
    const r = await app.request(`/v1/share/img/p/${bole.productPublicIds[0]}.jpg`);
    const body = Buffer.from(await r.arrayBuffer());
    expect(body.equals(YENE_CARD_JPEG)).toBe(false);
    expect((await sharp(body).metadata()).width).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("one address can't start endless conversions: past the limit it gets the Yene Store card", async () => {
    const shopsMade = [];
    for (let i = 0; i < 61; i++) {
      const key = `s/${bole.shopId}/logo/00000000-0000-4000-8000-${String(i).padStart(12, "0")}.png`;
      shopsMade.push(key);
      stored.set(key, await red());
    }
    let last: Response | null = null;
    for (const key of shopsMade) {
      await db.update(shops).set({ logoUrl: key }).where(eq(shops.id, bole.shopId));
      last = await app.request(`/v1/share/img/s/bole-mobile.jpg`, {
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
    }
    expect(Buffer.from(await last!.arrayBuffer()).equals(YENE_CARD_JPEG)).toBe(true);
    expect(reads.length).toBe(60);
  });

  it("making a card needs a signed-in person and a working bot", async () => {
    expect(
      (await app.request("/v1/share", { method: "POST", body: JSON.stringify({ kind: "market" }) })).status,
    ).toBe(401);
    const r = await app.request("/v1/share", {
      method: "POST",
      headers: bearer(buyer),
      body: JSON.stringify({ kind: "market" }),
    });
    expect(r.status).toBe(503); // tests have no bot
    await expect(prepareShare(buyer.id, { kind: "market" }, "en")).rejects.toMatchObject({ status: 503 });
  });
});
