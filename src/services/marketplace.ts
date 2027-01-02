/**
 * The Yene Store marketplace (design-renders-2026-12-25/marketplace.png): every open shop in one
 * place. Home (top shops, new listings), search across shops, the shops list, similar items from
 * other shops, and a buyer's orders from every shop.
 *
 * Only OPEN shops and ACTIVE products ever show: paused, closed and setup shops never do. These
 * queries cross shops on purpose and read only what each shop already shows buyers.
 */
import { and, asc, desc, eq, ilike, inArray, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import {
  orderItems,
  orderProblems,
  orders,
  productPhotos,
  products,
  reviews,
  shops,
  shopMembers,
  variantStock,
  variants,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { normalizeSearch } from "../lib/text";
import {
  type AdInterest,
  adsShowing,
  getAdSettings,
  homeBanners,
  listingAds,
  recordSeen,
  searchAds,
} from "./ads";
import { log } from "../lib/logger";
import { adInterest, forYou, personalisedFor, profileFor, recordSearch } from "./foryou";
import { planLimits } from "./billing";
import { rowItemsOf } from "./orders";
import { saleCols } from "./catalogue";
import { pricedNow } from "./prices";
import { sinceForgotten } from "./account";
import { canTell } from "./order-problems";
import { canReview, ratingOf } from "./reviews";
import { mediaUrl } from "./storage";
import { isOn, requireOn } from "./switches";

/** A shop kind's key (shop_kinds.key): phones, clothes, cars, … or one the super admin added. */
export type ShopType = string;

const available = sql<number>`coalesce(sum(${variantStock.onHand} - ${variantStock.held}), 0)::int`;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function shopCard(
  s: {
    code: string;
    name: string;
    type: string;
    city: string | null;
    area: string | null;
    accentColor: string;
    logoUrl: string | null;
    ratingCount: number;
    ratingTotal: number;
    verifiedAt: Date | null;
  },
  seals: boolean,
) {
  return {
    code: s.code,
    name: s.name,
    type: s.type,
    city: s.city,
    area: s.area,
    accentColor: s.accentColor,
    logoUrl: mediaUrl(s.logoUrl),
    rating: ratingOf(s),
    // Only while the "verified" switch is on, so the seal never shows or leaks when it is off.
    verified: seals && s.verifiedAt !== null,
  };
}

export const shopCols = {
  code: shops.code,
  name: shops.name,
  type: shops.type,
  city: shops.city,
  area: shops.area,
  accentColor: shops.accentColor,
  logoUrl: shops.logoUrl,
  ratingCount: shops.ratingCount,
  ratingTotal: shops.ratingTotal,
  verifiedAt: shops.verifiedAt,
};

/**
 * Step one of a product list: the ids of at most `n` products from open shops, in `order`, read
 * from products and shops only. Prices and stock are then added for these few, so a common word
 * ("iphone", "model") never makes a query add up thousands of products (R4 load test).
 */
async function candidateIds(
  where: SQL | undefined,
  order: Order,
  n: number,
  inStockOnly: boolean,
): Promise<number[]> {
  // Closest names first: the ORDER BY must be the distance alone, so Postgres reads the GiST
  // trigram index in that order and stops after n rows (33 ms → 1.3 ms on 12,000 products).
  const distance = "closeTo" in order ? sql<number>`${products.searchText} <-> ${order.closeTo}` : null;
  const rows = await db
    .select({ id: products.id, distance: distance ?? sql<number>`0` })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(
      and(
        eq(shops.status, "open"),
        eq(products.status, "active"),
        // Only products the cards will show, so sold-out ones can't crowd the others out: a version
        // for sale, and (when asked) one with stock. Held never exceeds on hand on any row, so "some
        // row has stock left" is exactly the cards' "total left > 0".
        sql`exists (select 1 from ${variants} v ${inStockOnly ? sql`join ${variantStock} vs on vs.shop_id = v.shop_id and vs.variant_id = v.id and vs.on_hand - vs.held > 0` : sql``}
          where v.shop_id = ${products.shopId} and v.product_id = ${products.id} and v.active)`,
        where,
      ),
    )
    // Distance alone (no id after it), or Postgres stops reading the index in order and sorts every
    // match. Equal scores may then come in any order; the cards sort them by id.
    .orderBy(distance ?? desc(products.id))
    .limit(n);
  // Similarity above `above` (pg_trgm's % uses 0.3) is distance below 1 - above.
  const max = "closeTo" in order && order.above !== undefined ? 1 - order.above : Infinity;
  return rows.filter((r) => Number(r.distance) < max).map((r) => r.id);
}

type Order = { newest: true } | { closeTo: string; above?: number };

/**
 * Product cards for the best `limit` products. Candidates already have a version for sale (and
 * stock, when asked); twice the limit leaves room for stock sold between the two reads.
 */
export async function bestCards(where: SQL | undefined, order: Order, limit: number, inStockOnly = false) {
  const ids = await candidateIds(where, order, limit * 2, inStockOnly);
  if (ids.length === 0) return [];
  const sort =
    "closeTo" in order
      ? [desc(sql`similarity(${products.searchText}, ${order.closeTo})`), asc(products.id)]
      : [desc(products.id)];
  return productCards(inArray(products.id, ids), sort, limit, inStockOnly);
}

/** Product cards from open shops, each with its shop. */
export async function productCards(
  where: SQL | undefined,
  order: SQL[],
  limit: number,
  inStockOnly = false,
  /** A paused shop's items show only inside that shop, which says it is closed (services/find.ts). */
  alsoPaused = false,
) {
  const rows = await db
    .select({
      id: products.id,
      publicId: products.publicId,
      name: products.name,
      priceUnit: products.priceUnit,
      priceFrom: sql<number>`min(${variants.priceSantim})`.mapWith(Number),
      priceTo: sql<number>`max(${variants.priceSantim})`.mapWith(Number),
      ...saleCols,
      available,
      photo: sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
        where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`,
      firstOption: sql<string | null>`(array_agg(${variants.options}->>0
        order by ${variants.priceSantim}, ${variants.id}))[1]`,
      condition: sql<string | null>`nullif(${products.facts}->>'condition', '')`,
      shop: shopCols,
    })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .innerJoin(
      variants,
      and(
        eq(variants.shopId, products.shopId),
        eq(variants.productId, products.id),
        eq(variants.active, true),
      ),
    )
    .leftJoin(
      variantStock,
      and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
    )
    .where(
      and(
        alsoPaused ? inArray(shops.status, ["open", "paused"]) : eq(shops.status, "open"),
        eq(products.status, "active"),
        where,
      ),
    )
    .groupBy(products.id, shops.id)
    .having(inStockOnly ? sql`${available} > 0` : undefined)
    .orderBy(...order)
    .limit(limit);
  const seals = await isOn("verified");
  return (await pricedNow(rows)).map(
    ({ id: _id, available: left, photo, firstOption, condition, shop, ...rest }) => ({
      ...rest,
      photo: mediaUrl(photo),
      inStock: left > 0,
      meta: [firstOption, condition].filter(Boolean).join(" · ") || null,
      shop: shopCard(shop, seals),
    }),
  );
}

/**
 * Top first: orders delivered in the last 30 days, weighed by the rating (a shop with no reviews
 * counts as 3.5 stars), then the number of reviews, then the newest shop.
 */
const delivered30 = sql<number>`(select count(*) from ${orders} o
  where o.shop_id = ${shops.id} and o.status = 'delivered'
  and o.delivered_at > now() - interval '30 days')::int`;
const score = sql`${delivered30} * (case when ${shops.ratingCount} > 0
  then ${shops.ratingTotal}::float / ${shops.ratingCount} else 3.5 end)`;

async function shopList(opts: { type?: ShopType; q?: string; limit: number }) {
  const words = opts.q ? normalizeSearch(opts.q).slice(0, 40) : "";
  const open = and(eq(shops.status, "open"), opts.type ? eq(shops.type, opts.type) : undefined);
  // Names are matched the way products are: both sides through normalizeSearch, so "ሐበሻ" finds
  // "ሀበሻ" and the other way round (the database can't apply the same Amharic folding).
  let ids: number[] | null = null;
  if (words) {
    const names = await db.select({ id: shops.id, name: shops.name }).from(shops).where(open);
    ids = names.filter((s) => normalizeSearch(s.name).includes(words)).map((s) => s.id);
    if (ids.length === 0) return [];
  }
  const rows = await db
    .select(shopCols)
    .from(shops)
    .where(and(open, ids ? inArray(shops.id, ids) : undefined))
    .orderBy(desc(score), desc(shops.ratingCount), desc(shops.id))
    .limit(opts.limit);
  const seals = await isOn("verified");
  return rows.map((s) => shopCard(s, seals));
}

type Card = Awaited<ReturnType<typeof productCards>>[number] & { ad: number | null };

/**
 * Ads (ads.png) on the marketplace home: the banners, and paid cards among the new listings
 * (the first after one card, then one in every `every`). Each paid card is a product of its shop,
 * shown once; a paid card for the whole shop shows the shop's newest item in stock.
 */
async function withListingAds(
  items: Card[],
  type: ShopType | undefined,
  interest?: AdInterest,
): Promise<{ items: Card[]; adIds: number[] }> {
  const [running, s] = await Promise.all([listingAds(interest), getAdSettings()]);
  const adIds: number[] = [];
  // Each paid card is a different item: two ads of one shop never share (or hide) a card.
  const used: string[] = [];
  let out = items;
  let at = Math.min(1, out.length);
  for (const ad of running) {
    if (at > out.length) break;
    const [card] = await bestCards(
      and(
        ad.productId ? eq(products.id, ad.productId) : eq(products.shopId, ad.shopId!),
        type ? eq(shops.type, type) : undefined,
        used.length ? notInArray(products.publicId, used) : undefined,
      ),
      { newest: true },
      1,
      true,
    );
    if (!card) continue;
    used.push(card.publicId);
    out = out.filter((i) => i.publicId !== card.publicId);
    out.splice(Math.min(at, out.length), 0, { ...card, ad: ad.id });
    adIds.push(ad.id);
    at += s.listing.every;
  }
  return { items: out, adIds };
}

/** For you is extra: if it fails, the home loads without it. Logged by code only (no words). */
function forYouFailed(err: unknown): null {
  const code =
    typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : null;
  log.warn("for you: left out", { code });
  return null;
}

export async function marketHome(type?: ShopType, viewerId?: number, personalised?: boolean) {
  await requireOn("marketplace");
  const showAds = await adsShowing();
  // For you (foryou.png): learned once here, used for the For you row and to order the ads.
  const on = viewerId ? await personalisedFor(viewerId, personalised) : false;
  // Learned only when something here uses it: the For you row (whole home) or the ads.
  const profile =
    on && viewerId && (!type || showAds) ? await profileFor(viewerId).catch(forYouFailed) : null;
  const interest: AdInterest | undefined = profile ? (ad) => adInterest(profile, ad) : undefined;
  const [topShops, newItems, banners, adSettings, mine] = await Promise.all([
    shopList({ type, limit: 10 }),
    bestCards(type ? eq(shops.type, type) : undefined, { newest: true }, 20, true),
    showAds ? homeBanners(interest) : Promise.resolve([]),
    getAdSettings(),
    // Only on the whole home, not when one kind of shop is picked.
    // Asked for twice the row, so the app can still show 4 after a few "Not interested" taps.
    // A For you failure leaves the row out; the rest of the home still loads.
    type ? Promise.resolve(null) : forYou(viewerId, 8, { on, profile }).catch(forYouFailed),
  ]);
  const plain: Card[] = newItems.map((i) => ({ ...i, ad: null }));
  const listed = showAds ? await withListingAds(plain, type, interest) : { items: plain, adIds: [] };
  if (viewerId) await recordSeen([...banners.map((b) => b.adId), ...listed.adIds], viewerId);
  return {
    topShops,
    forYou: mine,
    newItems: listed.items,
    banners,
    // How long each banner shows and the pause after a touch, set by the super admin.
    bannerTiming: { everySeconds: adSettings.bannerEverySeconds, holdSeconds: adSettings.bannerHoldSeconds },
  };
}

export async function marketShops(opts: { type?: ShopType; q?: string }) {
  await requireOn("marketplace");
  return { shops: await shopList({ ...opts, limit: 100 }) };
}

/** One search across every open shop: products (best match first) and shops by name. */
export async function marketSearch(
  q: string,
  type?: ShopType,
  viewer?: { id: number; personalised: boolean },
) {
  await requireOn("marketplace");
  const words = normalizeSearch(q).slice(0, 60);
  if (!words) return { items: [], shops: [] };
  if (viewer) await recordSearch(viewer, words);
  const matches = and(
    ilike(products.searchText, `%${escapeLike(words)}%`),
    type ? eq(shops.type, type) : undefined,
  );
  const [found, shopRows, adsFor] = await Promise.all([
    bestCards(matches, { closeTo: words }, 30),
    shopList({ type, q: words, limit: 20 }),
    (async () => ((await adsShowing()) ? searchAds(words) : []))(),
  ]);
  let items: Card[] = found.map((i) => ({ ...i, ad: null }));
  // The paid result for these words goes first, marked "Ad", but only if it really matches the
  // search, the same way the normal results do: a shop can't buy a place for something it doesn't sell.
  // If one ad's shop has no match, the next ad for these words gets the place.
  for (const ad of adsFor) {
    const [card] = await bestCards(
      and(matches, ad.productId ? eq(products.id, ad.productId) : eq(products.shopId, ad.shopId!)),
      { closeTo: words },
      1,
    );
    if (!card) continue;
    items = [{ ...card, ad: ad.id }, ...items.filter((i) => i.publicId !== card.publicId)];
    if (viewer) await recordSeen([ad.id], viewer.id);
    break;
  }
  return { items, shops: shopRows };
}

/** Whether a shop's own pages may point to the marketplace and to other shops. */
export async function showsOtherShops(shopId: ShopId): Promise<boolean> {
  if (!(await isOn("marketplace"))) return false;
  return !(await planLimits(shopId))?.hideOtherShops;
}

/**
 * The same kind of item in OTHER open shops of the same type, closest name first. Inside a shop's
 * own link (from = "shop") none show when its plan hides other shops.
 */
export async function similarItems(shopId: ShopId, publicId: string, from: "shop" | "market") {
  if (!(await isOn("marketplace"))) return { items: [] };
  if (from === "shop" && !(await showsOtherShops(shopId))) return { items: [] };
  const [p] = await db
    .select({ searchText: products.searchText, type: shops.type })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), eq(products.status, "active")));
  if (!p) throw new ApiError(404, "not_found", "This item is no longer available.");
  if (!p.searchText) return { items: [] };
  const items = await bestCards(
    and(ne(products.shopId, shopId), eq(shops.type, p.type)),
    // Only names more than 0.3 alike (as pg_trgm's %), closest first.
    { closeTo: p.searchText, above: 0.3 },
    8,
    true,
  );
  return { items };
}

/** The buyer's orders from every shop, newest first (the marketplace's Orders tab). */
export async function buyerOrdersEverywhere(buyerId: number) {
  await requireOn("marketplace");
  const rows = await db
    .select({
      id: orders.id,
      publicId: orders.publicId,
      number: orders.number,
      status: orders.status,
      totalSantim: orders.totalSantim,
      createdAt: orders.createdAt,
      shop: shopCols,
      shopStatus: shops.status,
      deleted: sql<boolean>`${shops.deletedAt} is not null`,
      when: {
        status: orders.status,
        deliveredAt: orders.deliveredAt,
        buyerReceivedAt: orders.buyerReceivedAt,
        confirmedAt: orders.confirmedAt,
        cancelledAt: orders.cancelledAt,
      },
      /** What the buyer told about this order, if anything (services/order-problems.ts). */
      problem: orderProblems.status,
      reviewed: sql<boolean>`exists (select 1 from ${reviews} where ${reviews.orderId} = ${orders.id})`,
      works: sql<boolean>`exists (select 1 from ${shopMembers}
        where ${shopMembers.shopId} = ${orders.shopId} and ${shopMembers.userId} = ${buyerId})`,
      /** The first item, while it is still for sale: what a question to the shop is about. */
      askAbout: sql<string | null>`(select p.public_id from ${orderItems} i
        join ${variants} v on v.shop_id = i.shop_id and v.id = i.variant_id
        join ${products} p on p.shop_id = v.shop_id and p.id = v.product_id and p.status = 'active'
        where i.shop_id = ${orders.shopId} and i.order_id = ${orders.id} order by i.id limit 1)`,
    })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .leftJoin(orderProblems, eq(orderProblems.orderId, orders.id))
    .where(and(eq(orders.buyerId, buyerId), sinceForgotten(buyerId)))
    .orderBy(desc(orders.createdAt))
    .limit(50);
  // Each row shows what was ordered: the first item with its photo.
  const [items, seals, reviewsOn, questionsOn] = await Promise.all([
    rowItemsOf(rows.map((o) => o.id)),
    isOn("verified"),
    isOn("reviews"),
    isOn("questions"),
  ]);
  return {
    orders: rows.map(({ id, shop, shopStatus, deleted, when, reviewed, works, askAbout, ...o }) => {
      const open = shopStatus === "open" && !deleted;
      return {
        ...o,
        ...items(id),
        shop: shopCard(shop, seals),
        // What the buyer can do from the list. Each is checked again when they do it.
        canReview: reviewsOn && !deleted && !works && canReview(when, reviewed),
        canTell: !deleted && o.problem === null && canTell(when),
        canOrderAgain: open && ["delivered", "cancelled"].includes(o.status),
        askAbout: questionsOn && open && !works ? askAbout : null,
      };
    }),
  };
}
