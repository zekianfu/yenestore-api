/**
 * What the public web pages at the short-link address show (owner, 27 Dec: SEO and AI search).
 *
 * Only what buyers can already see in the app: open shops, and items on sale in them. Nothing
 * private ever reaches a page: no phone numbers, no buyers, no review authors, no stock counts.
 * A shop whose owner turned off "Show my shop on Google" still has its page for people with the
 * link, but the page asks search engines not to list it and the sitemap leaves it out.
 */
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, productPhotos, products, shopCodes, shops, type Step, variants } from "../db/schema";
import { trustedShopId, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { adsShowing, homeBanners, listingAds } from "./ads";
import { dayNow, dealCards } from "./deals";
import { getProduct, listProducts } from "./catalogue";
import { allKinds, kindOf } from "./kinds";
import { bestCards, productCards } from "./marketplace";
import { stepsAt } from "./prices";
import { ratingOf } from "./reviews";
import { mediaUrl } from "./storage";
import { isOn } from "./switches";

export interface WebShop {
  id: ShopId;
  code: string;
  type: string;
  name: string;
  logo: string | null;
  /** The stored logo key, for the share picture's address. */
  logoKey: string | null;
  area: string | null;
  city: string | null;
  welcome: string | null;
  rating: { count: number; average: number | null };
  verified: boolean;
  listed: boolean;
  /** "order": cart and cash on delivery. "ask": the buyer asks the seller (cars, rentals, houses). */
  mode: "order" | "ask";
  kindName: { en: string; am: string };
  fields: { key: string; label: string; labelAm: string }[];
  updatedAt: Date;
}

/** An open shop by its code, or null for anything buyers can't see (or that doesn't exist). */
export async function webShop(code: string): Promise<WebShop | null> {
  const [s] = await db
    .select()
    .from(shops)
    .where(and(eq(shops.code, code), eq(shops.status, "open")));
  if (!s) return null;
  const [kind, seals] = await Promise.all([kindOf(s.type), isOn("verified")]);
  return {
    id: trustedShopId(s.id),
    code: s.code,
    type: s.type,
    name: s.name,
    logo: mediaUrl(s.logoUrl),
    logoKey: s.logoUrl,
    area: s.area,
    city: s.city,
    welcome: s.welcomeText,
    rating: ratingOf(s),
    // Only while the "verified" switch is on, as in the app.
    verified: seals && s.verifiedAt !== null,
    listed: s.searchListed,
    mode: kind.mode,
    kindName: { en: kind.nameEn, am: kind.nameAm },
    fields: kind.fields
      .filter((f) => !f.hidden)
      .map((f) => ({ key: f.key, label: f.label, labelAm: f.labelAm })),
    updatedAt: s.updatedAt,
  };
}

/** The shop page's items: the first 48 on sale, as the app lists them. */
export async function webShopItems(shop: WebShop) {
  const { items, nextAfter } = await listProducts(shop.id, { limit: 48, shopType: shop.type });
  return { items, more: nextAfter !== null };
}

/** One item on sale in an open shop, or null. */
export async function webItem(shop: WebShop, publicId: string) {
  try {
    const p = await getProduct(shop.id, publicId, shop.type);
    // Sold from so many pieces only: the price is the one for that many.
    const w = p.wholesale;
    // Money off counts from the normal price, never from a deal's: the cheaper of the two is paid.
    const at = (v: (typeof p.variants)[number], step?: Step) =>
      step && stepsAt([step], v.normalSantim).length
        ? Math.min(v.priceSantim, v.normalSantim - step.offSantim)
        : v.priceSantim;
    const first = w?.only ? w.steps[0]! : undefined;
    const prices = p.variants.map((v) => at(v, first));
    const cheapest = p.variants.reduce((a, b) => (b.priceSantim < a.priceSantim ? b : a));
    // "Storage: 128 GB · 256 GB": each choice once, in the shop's order.
    const choices = p.optionNames
      .map((name, i) => ({
        name,
        values: [...new Set(p.variants.map((v) => v.options[i]).filter((o): o is string => !!o))],
      }))
      .filter((c) => c.name && c.values.length > 0);
    const facts = shop.fields
      .filter((f) => p.facts[f.key])
      .map((f) => ({ label: f.label, labelAm: f.labelAm, value: p.facts[f.key]! }));
    return {
      publicId: p.publicId,
      name: p.name,
      description: p.description,
      photos: p.photos,
      priceUnit: p.priceUnit,
      low: Math.min(...prices),
      high: Math.max(...prices),
      was: first ? null : cheapest.wasPriceSantim,
      dealEndsAt: p.dealEndsAt,
      steps: stepsAt(w?.steps ?? [], cheapest.normalSantim).map((x) => ({
        qty: x.qty,
        priceSantim: at(cheapest, x),
      })),
      atLeast: first?.qty ?? null,
      inStock: p.variants.some((v) => v.inStock),
      choices,
      facts,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}
export type WebItem = NonNullable<Awaited<ReturnType<typeof webItem>>>;

/** A few open, listed shops for the Yene Store home page: best rated first. None while the marketplace is off. */
export async function webFeaturedShops(limit = 12) {
  if (!(await isOn("marketplace"))) return [];
  const rows = await db
    .select({
      code: shops.code,
      name: shops.name,
      logoUrl: shops.logoUrl,
      area: shops.area,
      city: shops.city,
      ratingCount: shops.ratingCount,
      ratingTotal: shops.ratingTotal,
    })
    .from(shops)
    .where(listedOpen)
    .orderBy(desc(shops.ratingCount), desc(shops.id))
    .limit(limit);
  return rows.map((s) => ({
    code: s.code,
    name: s.name,
    logo: mediaUrl(s.logoUrl),
    area: s.area,
    city: s.city,
    rating: ratingOf(s),
  }));
}

/** The home page's newest items in stock, from open, listed shops. None while the marketplace is off. */
export async function webNewItems(limit = 8) {
  if (!(await isOn("marketplace"))) return [];
  const cards = await bestCards(
    and(eq(shops.searchListed, true), notInArray(shops.code, OWN_PAGES))!,
    { newest: true },
    limit,
    true,
  );
  return cards.map((c) => ({ ...c, shop: { code: c.shop.code, name: c.shop.name } }));
}
export type WebNewItem = Awaited<ReturnType<typeof webNewItems>>[number];

/** The kinds of shop anyone can open, in the admin's order (English and Amharic names). */
export async function webKinds() {
  return (await allKinds()).filter((k) => k.signup).map((k) => ({ en: k.nameEn, am: k.nameAm }));
}

/** Real counts for the home page: open listed shops and their items on sale. Null while the marketplace is off. */
export async function webStats() {
  if (!(await isOn("marketplace"))) return null;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(shops)
    .where(listedOpen);
  return { shops: row?.n ?? 0, items: await sitemapItemCount() };
}

// ── Products and Shops pages (owner, 1 Jan: website-2027-01-01) ─

export const WEB_PRODUCTS_PER_PAGE = 48;
export const WEB_SHOPS_PER_PAGE = 30;

export interface WebKind {
  key: string;
  /** Its place in the address: car_rental → /products/car-rental. */
  slug: string;
  en: string;
  am: string;
  mode: "order" | "ask";
  shops: number;
  items: number;
}

/** Each kind with its open, listed shops and items on sale, in the admin's order. Empty while the marketplace is off. */
export async function webKindCounts(): Promise<WebKind[]> {
  if (!(await isOn("marketplace"))) return [];
  const [kinds, shopRows, itemRows] = await Promise.all([
    allKinds(),
    db
      .select({ type: shops.type, n: sql<number>`count(*)::int` })
      .from(shops)
      .where(listedOpen)
      .groupBy(shops.type),
    db
      .select({ type: shops.type, n: sql<number>`count(*)::int` })
      .from(products)
      .innerJoin(shops, eq(shops.id, products.shopId))
      .where(and(listedOpen, eq(products.status, "active"), onSale))
      .groupBy(shops.type),
  ]);
  const count = (rows: { type: string; n: number }[], key: string) =>
    rows.find((r) => r.type === key)?.n ?? 0;
  return kinds.map((k) => ({
    key: k.key,
    slug: k.key.replaceAll("_", "-"),
    en: k.nameEn,
    am: k.nameAm,
    mode: k.mode,
    shops: count(shopRows, k.key),
    items: count(itemRows, k.key),
  }));
}

/** The Deals day for the website: only listed shops, like every list here. */
export async function webDeals() {
  const d = await dayNow();
  if (!d) return { day: null, items: [] };
  const { items } = d.running ? await dealCards(d.id, { limit: 200, listed: true }) : { items: [] };
  return {
    day: {
      nameEn: d.nameEn,
      nameAm: d.nameAm,
      startsAt: d.startsAt.toISOString(),
      endsAt: d.endsAt.toISOString(),
      running: d.running,
    },
    items,
  };
}

/** One page of items on sale in open, listed shops, newest first. */
export async function webProducts(type: string | null, page: number) {
  if (!(await isOn("marketplace"))) return [];
  const ids = await db
    .select({ id: products.id })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(and(listedOpen, eq(products.status, "active"), onSale, type ? eq(shops.type, type) : undefined))
    .orderBy(desc(products.id))
    .limit(WEB_PRODUCTS_PER_PAGE)
    .offset((page - 1) * WEB_PRODUCTS_PER_PAGE);
  if (ids.length === 0) return [];
  return productCards(
    inArray(
      products.id,
      ids.map((r) => r.id),
    ),
    [desc(products.id)],
    WEB_PRODUCTS_PER_PAGE,
  );
}

/** One page of open, listed shops, most reviewed first, each with up to three of its newest photos. */
export async function webShops(type: string | null, page: number) {
  if (!(await isOn("marketplace"))) return [];
  const rows = await db
    .select({
      code: shops.code,
      name: shops.name,
      type: shops.type,
      logoUrl: shops.logoUrl,
      area: shops.area,
      city: shops.city,
      ratingCount: shops.ratingCount,
      ratingTotal: shops.ratingTotal,
      verifiedAt: shops.verifiedAt,
      // "shops"."id" written out: in a query on one table a column goes in as plain "id", which
      // inside here would be the product's.
      photos: sql<string[]>`array(
        select f.url from ${products} p
        cross join lateral (select ph.url from ${productPhotos} ph
          where ph.shop_id = p.shop_id and ph.product_id = p.id order by ph.sort, ph.id limit 1) f
        where p.shop_id = "shops"."id" and p.status = 'active'
        order by p.id desc limit 3)`,
    })
    .from(shops)
    .where(and(listedOpen, type ? eq(shops.type, type) : undefined))
    .orderBy(desc(shops.ratingCount), desc(shops.id))
    .limit(WEB_SHOPS_PER_PAGE)
    .offset((page - 1) * WEB_SHOPS_PER_PAGE);
  const [kinds, seals] = await Promise.all([allKinds(), isOn("verified")]);
  return rows.map((s) => {
    const kind = kinds.find((k) => k.key === s.type);
    return {
      code: s.code,
      name: s.name,
      logo: mediaUrl(s.logoUrl),
      area: s.area,
      city: s.city,
      rating: ratingOf(s),
      verified: seals && s.verifiedAt !== null,
      kindName: { en: kind?.nameEn ?? "", am: kind?.nameAm ?? "" },
      photos: s.photos.map((u) => mediaUrl(u)).filter((u): u is string => u !== null),
    };
  });
}

/**
 * The home banners running now, for the website too: only while ads show in the app, and only of
 * shops that let search engines list them. Nobody is signed in here, so nothing is counted: a
 * shop's "Saw it" stays people in the app.
 */
export async function webBanners() {
  if (!(await adsShowing())) return [];
  const rows = await homeBanners();
  const codes = rows.map((r) => r.shopCode).filter((c): c is string => c !== null);
  const listed = codes.length
    ? await db
        .select({ code: shops.code })
        .from(shops)
        .where(and(listedOpen, inArray(shops.code, codes)))
    : [];
  return rows.filter((r) => r.pictureUrl && (!r.shopCode || listed.some((l) => l.code === r.shopCode)));
}

/** One paid card for the top of the Products page (of this kind, when one is picked), or null. */
export async function webListingAd(type: string | null) {
  if (!(await adsShowing())) return null;
  for (const ad of await listingAds()) {
    if (!ad.shopId || (type && ad.shopType !== type)) continue;
    const [card] = await bestCards(
      and(
        listedOpen,
        ad.productPublicId ? eq(products.publicId, ad.productPublicId) : eq(products.shopId, ad.shopId),
      ),
      { newest: true },
      1,
      true,
    );
    if (card) return card;
  }
  return null;
}

/**
 * A code an open shop used before it changed its code: the shop's code now (null: not an old
 * code of an open shop). Old links then move to the new address instead of breaking.
 */
export async function currentCode(oldCode: string): Promise<string | null> {
  const [row] = await db
    .select({ code: shops.code })
    .from(shopCodes)
    .innerJoin(shops, eq(shops.id, shopCodes.shopId))
    .where(and(eq(shopCodes.code, oldCode), eq(shops.status, "open")));
  return row && row.code !== oldCode && !OWN_PAGES.includes(row.code) ? row.code : null;
}

// ── Sitemap ─────────────────────────────────────────────────

/** Items per sitemap file: each is listed twice (English and Amharic), so 40,000 addresses, under the 50,000 a sitemap may hold. */
export const SITEMAP_PAGE = 20_000;

const onSale = sql`exists (select 1 from ${variants} v
  where v.shop_id = ${products.shopId} and v.product_id = ${products.id} and v.active)`;
/** Codes whose address is one of our own pages (/about, /health, ...): never listed as a shop. */
const OWN_PAGES = ["about", "apply", "deals", "health", "products", "search", "shops", "telegram", "thing"];
const listedOpen = and(
  eq(shops.status, "open"),
  eq(shops.searchListed, true),
  notInArray(shops.code, OWN_PAGES),
);

export async function sitemapShops() {
  // With the marketplace switch off, Yene Store lists no shops anywhere, the sitemap included.
  if (!(await isOn("marketplace"))) return [];
  return db
    .select({ code: shops.code, updatedAt: shops.updatedAt })
    .from(shops)
    .where(listedOpen)
    .orderBy(asc(shops.id));
}

export async function sitemapItemCount(): Promise<number> {
  if (!(await isOn("marketplace"))) return 0;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(and(listedOpen, eq(products.status, "active"), onSale));
  return row?.n ?? 0;
}

/** Page `page` (from 1) of items in listed open shops, in a fixed order so pages never overlap. */
export async function sitemapItems(page: number) {
  if (!(await isOn("marketplace"))) return [];
  return db
    .select({ code: shops.code, publicId: products.publicId, updatedAt: products.updatedAt })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(and(listedOpen, eq(products.status, "active"), onSale))
    .orderBy(asc(products.id))
    .limit(SITEMAP_PAGE)
    .offset((page - 1) * SITEMAP_PAGE);
}

/** The stored key of an item's first photo, for its share picture's address (null: none). */
export async function itemPhotoKey(shopId: ShopId, publicId: string) {
  const [ph] = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .innerJoin(
      products,
      and(eq(products.shopId, productPhotos.shopId), eq(products.id, productPhotos.productId)),
    )
    .where(and(eq(productPhotos.shopId, shopId), eq(products.publicId, publicId)))
    .orderBy(asc(productPhotos.sort), asc(productPhotos.id))
    .limit(1);
  return ph?.url ?? null;
}

// ── "Show my shop on Google" (owner) ────────────────────────

export async function getSearchListing(shopId: ShopId) {
  const [s] = await db.select({ listed: shops.searchListed }).from(shops).where(eq(shops.id, shopId));
  return { listed: s?.listed ?? true };
}

export async function setSearchListing(shopId: ShopId, actorId: number, listed: boolean) {
  await db.transaction(async (tx) => {
    await tx
      .update(shops)
      .set({ searchListed: listed, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId));
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "shop.search_listing", data: { listed } });
  });
  return getSearchListing(shopId);
}
