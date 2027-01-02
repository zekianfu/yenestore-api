import { and, asc, desc, eq, gt, ilike, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { categories, productPhotos, products, shops, variantStock, variants } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { normalizeSearch } from "../lib/text";
import { kindOf } from "./kinds";
import { dealWas, liveDeals, MAX_WHOLESALE_QTY, pricedNow, stepsOf } from "./prices";
import { mediaUrl } from "./storage";

/** The product fields the shop's kind shows now: a field the super admin removed stays saved
 * (it comes back if shown again) but is not shown to buyers. */
async function shownFields(shopId: ShopId, shopType?: string): Promise<Set<string>> {
  // The routes already know the shop's kind; only other callers look it up.
  let type = shopType;
  if (type === undefined) {
    const [s] = await db.select({ type: shops.type }).from(shops).where(eq(shops.id, shopId));
    if (!s) return new Set();
    type = s.type;
  }
  return new Set((await kindOf(type)).fields.filter((f) => !f.hidden).map((f) => f.key));
}

/**
 * The discount a product card shows. `wasFrom` is the cheapest version's price before its
 * discount (crossed out beside "from" price), and `salePct` that same version's whole percent off
 * (the "-15%" label), so the label always belongs to the two prices beside it. Both null when
 * the cheapest version has no discount.
 */
export const saleCols = {
  wasFrom: sql<number | null>`(array_agg(${variants.wasPriceSantim}
    order by ${variants.priceSantim}, ${variants.id}))[1]`.mapWith((v) => (v === null ? null : Number(v))),
  salePct: sql<number | null>`nullif((array_agg(case when ${variants.wasPriceSantim} is not null then
    floor((${variants.wasPriceSantim} - ${variants.priceSantim}) * 100.0 / ${variants.wasPriceSantim}) end
    order by ${variants.priceSantim}, ${variants.id}))[1], 0)::int`,
};

/**
 * For the owner's own list: the biggest discount among the product's versions, so a sale on any
 * version shows there. (Buyers' cards use saleCols: the percent of the price they show.)
 */
export const anySalePct = sql<number | null>`nullif(max(case when ${variants.wasPriceSantim} is not null then
  floor((${variants.wasPriceSantim} - ${variants.priceSantim}) * 100.0 / ${variants.wasPriceSantim}) end), 0)::int`;

/** Stock buyers may still order: on hand minus what unconfirmed orders hold, in every branch. */
const available = sql<number>`coalesce(sum(${variantStock.onHand} - ${variantStock.held}), 0)::int`;

export async function listCategories(shopId: ShopId) {
  return db
    .select({ id: categories.id, name: categories.name, icon: categories.icon })
    .from(categories)
    .where(inShop(categories.shopId, shopId))
    .orderBy(asc(categories.sort), asc(categories.id));
}

export interface ListQuery {
  categoryId?: number;
  q?: string;
  /** Product id to continue after (plain lists are ordered by id). */
  after?: number;
  limit?: number;
  /** Newest first, one page only (the shop home's "New arrivals"). */
  newest?: boolean;
  /** Only these products, in this order, one page. */
  publicIds?: string[];
  /** The shop's kind, when the caller already has it (saves looking it up). */
  shopType?: string;
}

/** Active products with their lowest price, first photo and whether anything is in stock. */
export async function listProducts(shopId: ShopId, query: ListQuery = {}) {
  const limit = Math.min(Math.max(query.limit ?? 30, 1), 60);
  const words = query.q ? normalizeSearch(query.q).slice(0, 60) : "";
  const filters = [
    eq(products.status, "active"),
    query.categoryId ? eq(products.categoryId, query.categoryId) : undefined,
    // Partial words in any script; escape LIKE wildcards typed by the buyer.
    words ? ilike(products.searchText, `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : undefined,
    query.publicIds ? inArray(products.publicId, query.publicIds) : undefined,
    query.after && !query.newest ? gt(products.id, query.after) : undefined,
  ];

  const rows = await db
    .select({
      id: products.id,
      publicId: products.publicId,
      name: products.name,
      categoryId: products.categoryId,
      priceUnit: products.priceUnit,
      priceFrom: sql<number>`min(${variants.priceSantim})`.mapWith(Number),
      priceTo: sql<number>`max(${variants.priceSantim})`.mapWith(Number),
      ...saleCols,
      available,
      photo: sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
        where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`,
      // For the card's grey line, as "256 GB · New": the cheapest version's first choice
      // and the product's condition, when it has them.
      firstOption: sql<string | null>`(array_agg(${variants.options}->>0
        order by ${variants.priceSantim}, ${variants.id}))[1]`,
      condition: sql<string | null>`nullif(${products.facts}->>'condition', '')`,
    })
    .from(products)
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
    .where(inShop(products.shopId, shopId, ...filters))
    .groupBy(products.id)
    // Search: best match first. Plain lists: by id, which the "after" cursor follows.
    .orderBy(
      ...(words
        ? [desc(sql`similarity(${products.searchText}, ${words})`), asc(products.id)]
        : query.newest
          ? [desc(products.id)]
          : query.publicIds
            ? [
                sql`array_position(array[${sql.join(
                  query.publicIds.map((id) => sql`${id}`),
                  sql`, `,
                )}]::text[], ${products.publicId}::text)`,
              ]
            : [asc(products.id)]),
    )
    .limit(limit + 1);

  const more = rows.length > limit;
  const page = await pricedNow(rows.slice(0, limit));
  const showCondition = (await shownFields(shopId, query.shopType)).has("condition");
  return {
    items: page.map(({ id: _id, available: left, photo, firstOption, condition, ...rest }) => ({
      ...rest,
      photo: mediaUrl(photo),
      inStock: left > 0,
      meta: [firstOption, showCondition ? condition : null].filter(Boolean).join(" · ") || null,
    })),
    // Search results and "newest" are one page; plain lists continue after the last id.
    nextAfter: more && !words && !query.newest && !query.publicIds ? page[page.length - 1]!.id : null,
  };
}

/** One active product with every active variant and what can still be ordered of each. */
export async function getProduct(shopId: ShopId, publicId: string, shopType?: string) {
  const [product] = await db
    .select()
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), eq(products.status, "active")));
  if (!product) throw new ApiError(404, "not_found", "This item is no longer available.");

  const [photos, variantRows] = await Promise.all([
    db
      .select({ url: productPhotos.url })
      .from(productPhotos)
      .where(inShop(productPhotos.shopId, shopId, eq(productPhotos.productId, product.id)))
      .orderBy(asc(productPhotos.sort)),
    db
      .select({
        id: variants.id,
        options: variants.options,
        priceSantim: variants.priceSantim,
        wasPriceSantim: variants.wasPriceSantim,
        available,
      })
      .from(variants)
      .leftJoin(
        variantStock,
        and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
      )
      .where(inShop(variants.shopId, shopId, eq(variants.productId, product.id), eq(variants.active, true)))
      .groupBy(variants.id)
      .orderBy(asc(variants.sort), asc(variants.id)),
  ]);
  if (variantRows.length === 0) throw new ApiError(404, "not_found", "This item is no longer available.");
  const [shown, deals, steps] = [
    await shownFields(shopId, shopType),
    await liveDeals(variantRows.map((v) => v.id)),
    (await stepsOf(shopId, [product.id])).get(product.id),
  ];
  const ends = [...deals.values()].map((d) => d.endsAt.getTime());

  return {
    publicId: product.publicId,
    name: product.name,
    description: product.description,
    categoryId: product.categoryId,
    facts: Object.fromEntries(Object.entries(product.facts).filter(([k]) => shown.has(k))),
    optionNames: product.optionNames,
    priceUnit: product.priceUnit,
    photos: photos.flatMap((p) => mediaUrl(p.url) ?? []),
    /** Deals day: when the price goes back, with this server's time to count from. */
    dealEndsAt: ends.length ? new Date(Math.min(...ends)).toISOString() : null,
    now: new Date().toISOString(),
    /** Wholesale steps, each an amount off the normal price (services/wholesale.ts). */
    wholesale: steps ? { ...steps, maxQty: MAX_WHOLESALE_QTY } : null,
    variants: variantRows.map((v) => ({
      id: v.id,
      options: v.options,
      // What one costs now: a running deal, or the normal price.
      priceSantim: deals.get(v.id)?.priceSantim ?? v.priceSantim,
      wasPriceSantim: deals.has(v.id) ? dealWas(v.priceSantim, deals.get(v.id)!) : v.wasPriceSantim,
      normalSantim: v.priceSantim,
      // Exact counts are the shop's business; buyers see "in stock", "only N left" or "sold out".
      left: v.available <= 0 ? 0 : v.available <= 3 ? v.available : null,
      inStock: v.available > 0,
    })),
  };
}

/** Current price and names for a cart, so the app can show changes before checkout. */
export async function priceCart(shopId: ShopId, variantIds: number[]) {
  if (variantIds.length === 0) return [];
  const rows = await db
    .select({
      variantId: variants.id,
      priceSantim: variants.priceSantim,
      options: variants.options,
      productName: products.name,
      productPublicId: products.publicId,
      orderable: sql<boolean>`true`,
      available,
    })
    .from(variants)
    .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
    .leftJoin(
      variantStock,
      and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
    )
    // Hidden and draft products stay unseen: a variant id that isn't for sale is simply missing,
    // and the app shows that line as no longer available.
    .where(
      inShop(
        variants.shopId,
        shopId,
        inArray(variants.id, variantIds.slice(0, 50)),
        eq(variants.active, true),
        eq(products.status, "active"),
      ),
    )
    .groupBy(variants.id, products.id);
  const deals = await liveDeals(rows.map((r) => r.variantId));
  // Exact stock stays the shop's business, as on the product page.
  return rows.map(({ available: left, ...rest }) => ({
    ...rest,
    priceSantim: deals.get(rest.variantId)?.priceSantim ?? rest.priceSantim,
    inStock: left > 0,
    left: left <= 0 ? 0 : left <= 3 ? left : null,
  }));
}

/** Search words for a product, kept in products.search_text. */
export function productSearchText(name: string, facts: Record<string, string> = {}): string {
  return normalizeSearch([name, facts.brand, facts.model].filter(Boolean).join(" "));
}
