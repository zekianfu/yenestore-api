import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db, type Tx } from "../db";
import {
  auctions,
  ads,
  auditLog,
  categories,
  productPhotos,
  products,
  shops,
  variantStock,
  variants,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { newProductPublicId } from "../lib/ids";
import {
  cleanFacts,
  MAX_OPTION_VALUES,
  MAX_VARIANTS,
  type KindRules,
  optionNamesAllowed,
} from "../lib/shop-types";
import { reindex } from "./find-index";
import { hasTopPlace, leaveDeals } from "./deals";
import { kindOf, publicKind } from "./kinds";
import { normalizeSearch } from "../lib/text";
import { planLimits } from "./billing";
import { anySalePct, productSearchText } from "./catalogue";
import { defaultBranchId, type Shop } from "./shops";
import { deleteObjects, keyBelongsTo, mediaUrl, objectExists } from "./storage";
import { requireOn } from "./switches";

/**
 * Owner and manager tools for the catalogue (plan step 2). Every read and write is filtered by
 * the caller's ShopId; ids sent by the app are only trusted after they are found inside that shop.
 */

export const MAX_PHOTOS = 8;
export const MAX_CATEGORIES = 30;

export interface VariantInput {
  /** Present for a variant that already exists; absent for a new combination. */
  id?: number;
  options: string[];
  priceSantim: number;
  /** The price before a discount, to show crossed out; null or absent = no discount. */
  wasPriceSantim?: number | null;
  /** What one costs the shop; absent = leave as it is (people who may not see it never send it). */
  costSantim?: number | null;
  /** Stock on hand in the shop's main branch. */
  onHand: number;
  /** The on-hand number the editor showed; stock is only overwritten if it is still that. */
  onHandSeen?: number;
}

export interface ProductInput {
  name: string;
  categoryId: number | null;
  description: string | null;
  facts: Record<string, string>;
  optionNames: string[];
  variants: VariantInput[];
  /** Storage keys in display order; the first is the main photo. */
  photos: string[];
  status: "draft" | "active" | "hidden";
  /** What the price is for: one item, or per day / per month (rentals). Default: the kind's first. */
  priceUnit?: "item" | "day" | "month";
  /** The product's version when the editor loaded it (from manageProduct); required to update. */
  version?: string;
}

/** Exact text of updated_at (microseconds), so any save in between is noticed. */
const versionOf = sql<string>`to_char(${products.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

/** Two saves attached the same photo at the same moment: the database refused the second. */
const photoClash = (err: unknown) =>
  isUniqueViolation(err, "product_photos_shop_url_key")
    ? invalid("photos", "A photo is already used by another product.")
    : err;

/** Checks everything that doesn't need the database, and tidies the text. */
function cleanInput(
  kind: KindRules,
  input: ProductInput,
): ProductInput & { priceUnit: "item" | "day" | "month" } {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2) throw invalid("name", "Give the product a name.");
  const optionNames = input.optionNames.map((n) => n.trim()).filter(Boolean);
  if (!optionNamesAllowed(kind, optionNames))
    throw invalid("optionNames", "These options can't be used here.");
  if (input.variants.length < 1) throw invalid("variants", "Add a price.");
  if (input.variants.length > MAX_VARIANTS)
    throw invalid("variants", `At most ${MAX_VARIANTS} combinations per product.`);
  if (optionNames.length === 0 && input.variants.length !== 1)
    throw invalid("variants", "A product without options has one price.");
  const priceUnit = input.priceUnit ?? kind.units[0] ?? "item";
  if (!kind.units.includes(priceUnit)) throw invalid("priceUnit", "Choose what the price is for.");

  const ids = input.variants.flatMap((v) => (v.id === undefined ? [] : [v.id]));
  if (new Set(ids).size !== ids.length) throw invalid("variants", "A combination is listed twice.");
  if (input.variants.some((v) => v.wasPriceSantim != null && v.wasPriceSantim <= v.priceSantim))
    throw invalid("variants", "The price before discount must be more than the price.");

  const seen = new Set<string>();
  const perOption = optionNames.map(() => new Set<string>());
  const cleanVariants = input.variants.map((v) => {
    const options = v.options.map((o) => o.trim().replace(/\s+/g, " "));
    if (options.length !== optionNames.length || options.some((o) => o.length === 0 || o.length > 40))
      throw invalid("variants", "Every combination needs a value for each option.");
    const key = options.map((o) => o.toLowerCase()).join("\u0001");
    if (seen.has(key)) throw invalid("variants", `"${options.join(" · ")}" is listed twice.`);
    seen.add(key);
    options.forEach((o, i) => perOption[i]!.add(o.toLowerCase()));
    return { ...v, options };
  });
  if (perOption.some((s) => s.size > MAX_OPTION_VALUES))
    throw invalid("variants", `At most ${MAX_OPTION_VALUES} values per option.`);

  const photos = input.photos;
  if (photos.length > MAX_PHOTOS) throw invalid("photos", `At most ${MAX_PHOTOS} photos.`);
  if (new Set(photos).size !== photos.length) throw invalid("photos", "A photo is listed twice.");

  return {
    ...input,
    name,
    description: input.description?.trim() || null,
    facts: cleanFacts(kind, input.facts),
    optionNames,
    priceUnit,
    // "Ask the seller" items aren't counted out of stock: one listing is one thing on offer.
    variants: kind.mode === "ask" ? cleanVariants.map((v) => ({ ...v, onHand: 1 })) : cleanVariants,
    photos,
  };
}

/**
 * Category and photos must belong to this shop, a photo belongs to one product only (removing it
 * deletes the file), and new photos must really have been uploaded.
 */
async function checkReferences(
  shopId: ShopId,
  input: ProductInput,
  alreadyAttached: ReadonlySet<string>,
  productId: number | null,
) {
  if (input.categoryId !== null) {
    const [cat] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(inShop(categories.shopId, shopId, eq(categories.id, input.categoryId)));
    if (!cat) throw invalid("categoryId", "Pick a category from the list.");
  }
  for (const key of input.photos) {
    if (!keyBelongsTo(key, shopId, "product")) throw invalid("photos", "A photo isn't from this shop.");
  }
  if (input.photos.length > 0) {
    const elsewhere = await db
      .select({ url: productPhotos.url })
      .from(productPhotos)
      .where(
        inShop(
          productPhotos.shopId,
          shopId,
          inArray(productPhotos.url, input.photos),
          productId === null ? undefined : sql`${productPhotos.productId} <> ${productId}`,
        ),
      );
    if (elsewhere.length > 0) throw invalid("photos", "A photo is already used by another product.");
  }
  const fresh = input.photos.filter((k) => !alreadyAttached.has(k));
  const exists = await Promise.all(fresh.map(objectExists));
  if (exists.some((ok) => !ok)) throw invalid("photos", "A photo didn't finish uploading. Add it again.");
}

async function insertPhotos(tx: Tx, shopId: ShopId, productId: number, keys: string[]) {
  if (keys.length === 0) return;
  await tx.insert(productPhotos).values(keys.map((url, sort) => ({ shopId, productId, url, sort })));
}

async function insertVariant(
  tx: Tx,
  shopId: ShopId,
  productId: number,
  branchId: number,
  v: VariantInput,
  sort: number,
) {
  const [row] = await tx
    .insert(variants)
    .values({
      shopId,
      productId,
      options: v.options,
      priceSantim: v.priceSantim,
      wasPriceSantim: v.wasPriceSantim ?? null,
      costSantim: v.costSantim ?? null,
      discountSince: v.wasPriceSantim != null ? sql`now()` : null,
      sort,
    })
    .returning({ id: variants.id });
  await tx.insert(variantStock).values({ shopId, variantId: row!.id, branchId, onHand: v.onHand });
}

/** The most products one shop can hold, hidden ones and drafts included. */
export const MAX_PRODUCTS_PER_SHOP = 5000;
/** Every product row a shop ever made, deleted ones included: stops endless delete-and-add. */
export const MAX_PRODUCT_ROWS_PER_SHOP = 20_000;

/** For a product made from something the server kept (an item from a post, services/posts.ts). */
export interface MadeFrom {
  /** Photos already checked and kept for it, however long ago they came. */
  known: ReadonlySet<string>;
  /** Runs inside the save, so both happen or neither. */
  then: (tx: Tx, productId: number) => Promise<void>;
}

export async function createProduct(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  raw: ProductInput,
  from?: MadeFrom,
) {
  await requireOn("products");
  const input = cleanInput(await kindOf(shop.type), raw);
  if (input.variants.some((v) => v.id !== undefined))
    throw invalid("variants", "A new product can't reuse existing combinations.");
  await checkReferences(shopId, input, from?.known ?? new Set(), null);

  for (let attempt = 0; ; attempt++) {
    try {
      const made = await db.transaction(async (tx) => {
        // The type decides the fields. It may only change while a shop has no products (Look
        // page), so hold it steady while this first product is saved.
        const [now] = await tx
          .select({ type: shops.type })
          .from(shops)
          .where(eq(shops.id, shopId))
          .for("share");
        if (now?.type !== shop.type)
          throw new ApiError(409, "conflict", "Your shop type just changed. Reload and try again.");
        if (input.status === "active") await checkProductLimit(tx, shopId);
        // A ceiling for every shop, whatever its plan: shown, hidden and drafts together. Deleted
        // products don't count, but every row ever made has a far higher cap of its own.
        const [all] = await tx
          .select({
            kept: count(sql`case when ${products.deletedAt} is null then 1 end`),
            ever: count(),
          })
          .from(products)
          .where(eq(products.shopId, shopId));
        if ((all?.kept ?? 0) >= MAX_PRODUCTS_PER_SHOP)
          throw new ApiError(
            409,
            "conflict",
            `A shop can have up to ${MAX_PRODUCTS_PER_SHOP.toLocaleString("en-US")} products. Ask Yene Store if you need more.`,
          );
        if ((all?.ever ?? 0) >= MAX_PRODUCT_ROWS_PER_SHOP)
          throw new ApiError(
            409,
            "conflict",
            "This shop has added and deleted too many products to add more. Ask Yene Store for help.",
          );
        const branchId = await defaultBranchId(shopId, tx);
        const [p] = await tx
          .insert(products)
          .values({
            shopId,
            publicId: newProductPublicId(),
            name: input.name,
            categoryId: input.categoryId,
            description: input.description,
            facts: input.facts,
            optionNames: input.optionNames,
            priceUnit: input.priceUnit,
            searchText: productSearchText(input.name, input.facts),
            status: input.status,
            publishedAt: input.status === "active" ? sql`now()` : null,
          })
          .returning({ id: products.id, publicId: products.publicId });
        for (const [i, v] of input.variants.entries()) await insertVariant(tx, shopId, p!.id, branchId, v, i);
        await insertPhotos(tx, shopId, p!.id, input.photos);
        await tx
          .insert(auditLog)
          .values({ shopId, actorUserId: actorId, action: "product.create", target: p!.publicId });
        await from?.then(tx, p!.id);
        return p!;
      });
      // Buyers find it at once, not after the search's next round.
      await reindex(made.id);
      return { publicId: made.publicId };
    } catch (err) {
      // Two products drew the same random link id: draw again (once is plenty at 3·10^10).
      if (attempt === 0 && isUniqueViolation(err, "products_publicId_unique")) continue;
      throw photoClash(err);
    }
  }
}

/**
 * Paywall: the plan limits how many products buyers can see. Drafts and hidden products don't
 * count, so an owner over the limit (say after a smaller plan) can hide old ones to show new ones.
 * A product deleted while shown still counts until the 1st of the next month (limitHeldUntil).
 * Counted one product at a time per shop.
 */
export async function checkProductLimit(tx: Tx, shopId: ShopId, exceptId?: number) {
  const limits = await planLimits(shopId, tx);
  if (limits?.maxProducts == null) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yenestore:products:${shopId}`}))`);
  const [have] = await tx
    .select({ n: count() })
    .from(products)
    .where(
      and(
        eq(products.shopId, shopId),
        or(eq(products.status, "active"), sql`${products.limitHeldUntil} > now()`),
        exceptId === undefined ? undefined : ne(products.id, exceptId),
      ),
    );
  if ((have?.n ?? 0) >= limits.maxProducts)
    throw new ApiError(
      422,
      "plan_limit",
      `Your ${limits.name} plan shows up to ${limits.maxProducts} products, and products deleted this month still count. Hide one, or choose a bigger plan.`,
    );
}

export async function updateProduct(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  publicId: string,
  raw: ProductInput,
) {
  const kind = await kindOf(shop.type);
  const input = cleanInput(kind, raw);
  if (!input.version) throw invalid("version", "This product changed. Reload it and try again.");
  const [current] = await db
    .select({ id: products.id, facts: products.facts })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)));
  if (!current) throw new ApiError(404, "not_found", "Product not found.");
  // Fields the super admin hid keep what was typed before, so showing them again brings it back.
  input.facts = cleanFacts(kind, raw.facts, current.facts);
  const attached = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .where(inShop(productPhotos.shopId, shopId, eq(productPhotos.productId, current.id)));
  await checkReferences(shopId, input, new Set(attached.map((a) => a.url)), current.id);

  const removedPhotos = await db
    .transaction(async (tx) => {
      // One editor at a time per product, and only on top of the version the editor loaded:
      // otherwise a second editor would silently undo the first one's changes (and photos).
      const [p] = await tx
        .select({
          id: products.id,
          version: versionOf,
          status: products.status,
          staffHidden: products.platformHiddenAt,
        })
        .from(products)
        // Not if it was deleted while this edit was on its way.
        .where(inShop(products.shopId, shopId, eq(products.id, current.id), isNull(products.deletedAt)))
        .for("update");
      if (!p) throw new ApiError(404, "not_found", "Product not found.");
      if (p.version !== input.version) {
        throw new ApiError(
          409,
          "conflict",
          "Someone else saved this product while you were editing. Reload it to see their changes.",
        );
      }

      if (input.status === "active" && p.staffHidden)
        throw new ApiError(
          409,
          "conflict",
          "Yene Store hid this item after a report, so it can't be shown. To ask about it, write to Yene Store.",
        );
      if (input.status === "active" && p.status !== "active") await checkProductLimit(tx, shopId, p.id);

      const existing = await tx
        .select({ id: variants.id })
        .from(variants)
        .where(inShop(variants.shopId, shopId, eq(variants.productId, p.id)));
      const existingIds = new Set(existing.map((v) => v.id));
      for (const v of input.variants) {
        if (v.id !== undefined && !existingIds.has(v.id))
          throw invalid("variants", "This product changed. Reload it and try again.");
      }

      await tx
        .update(products)
        .set({
          name: input.name,
          categoryId: input.categoryId,
          description: input.description,
          facts: input.facts,
          optionNames: input.optionNames,
          priceUnit: input.priceUnit,
          searchText: productSearchText(input.name, input.facts),
          status: input.status,
          // The first time it's shown counts as new; hiding and showing again doesn't.
          publishedAt:
            input.status === "active"
              ? sql`coalesce(${products.publishedAt}, now())`
              : sql`${products.publishedAt}`,
          updatedAt: sql`now()`,
        })
        .where(inShop(products.shopId, shopId, eq(products.id, p.id)));

      // Variants are switched off, never deleted: old orders point at them.
      const keep = input.variants.flatMap((v) => (v.id === undefined ? [] : [v.id]));
      const off = [...existingIds].filter((id) => !keep.includes(id));
      if (off.length > 0) {
        await tx
          .update(variants)
          .set({ active: false })
          .where(inShop(variants.shopId, shopId, inArray(variants.id, off)));
      }

      const branchId = await defaultBranchId(shopId, tx);
      for (const [i, v] of input.variants.entries()) {
        if (v.id === undefined) {
          await insertVariant(tx, shopId, p.id, branchId, v, i);
          continue;
        }
        await tx
          .update(variants)
          .set({
            options: v.options,
            priceSantim: v.priceSantim,
            wasPriceSantim: v.wasPriceSantim ?? null,
            ...(v.costSantim === undefined ? {} : { costSantim: v.costSantim }),
            // A new discount, or a lower price on one, is news; the same discount saved again isn't.
            discountSince:
              v.wasPriceSantim == null
                ? null
                : sql`case when ${variants.wasPriceSantim} is null or ${variants.priceSantim} > ${v.priceSantim}
                    then now() else ${variants.discountSince} end`,
            active: true,
            sort: i,
          })
          .where(inShop(variants.shopId, shopId, eq(variants.id, v.id)));
      }
      // Stock rows in variant-id order, the same order orders lock them in, so they can't deadlock.
      const byId = input.variants.filter((v) => v.id !== undefined).sort((a, b) => a.id! - b.id!);
      for (const v of byId) await setStock(tx, shopId, branchId, v);

      const before = attached.map((a) => a.url);
      await tx
        .delete(productPhotos)
        .where(inShop(productPhotos.shopId, shopId, eq(productPhotos.productId, p.id)));
      await insertPhotos(tx, shopId, p.id, input.photos);
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: actorId,
        action: "product.update",
        target: publicId,
        data: off.length ? { variantsOff: off } : undefined,
      });
      return before.filter((k) => !input.photos.includes(k) && keyBelongsTo(k, shopId, "product"));
    })
    .catch((err: unknown) => {
      throw photoClash(err);
    });

  // After the save is safe: remove photos that are no longer used. Checked again now, so a photo
  // another product took over in the meantime is usually kept (a split-second window remains, and
  // only a hand-made request by this shop's own editors could use it: the app never sends old keys).
  await deleteObjects(await stillUnused(shopId, removedPhotos));
  await reindex(current.id);
  return { publicId };
}

/**
 * Deleting a product (owner, 27 Dec): buyers and the shop no longer see it, and it can't be
 * brought back. It stays in the database (hidden, with deletedAt) only so past orders, receipts
 * and reviews still show its name, price and photo. One shown to buyers when deleted keeps its
 * place in the plan's limit until the 1st of the next month, Addis Ababa time.
 */
/** 00:00 on the 1st of the month after `at`, Addis Ababa time, as a moment. */
export const addisNextMonthStart = (at: SQL = sql`now()`) =>
  sql`(date_trunc('month', ${at} at time zone 'Africa/Addis_Ababa') + interval '1 month') at time zone 'Africa/Addis_Ababa'`;

export async function deleteProduct(shopId: ShopId, actorId: number, publicId: string) {
  const gone = await db.transaction(async (tx) => {
    const [p] = await tx
      .select({ id: products.id, status: products.status })
      .from(products)
      .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)))
      .for("update");
    if (!p) throw new ApiError(404, "not_found", "Product not found.");
    // Paid ad time can't be given back once the item is gone: wait until its ads end. An approved
    // ad counts until the end sweep has closed it (endToldAt), because while ads are switched off
    // an ad whose end has passed is still owed time.
    const [ad] = await tx
      .select({ id: ads.id })
      .from(ads)
      .where(
        and(
          eq(ads.shopId, shopId),
          eq(ads.productId, p.id),
          or(eq(ads.status, "waiting"), and(eq(ads.status, "approved"), isNull(ads.endToldAt))),
        ),
      )
      .limit(1);
    if (ad)
      throw new ApiError(
        409,
        "conflict",
        "This item has an ad that is waiting, booked or running. You can delete it once the ad ends.",
      );
    if (await hasTopPlace(tx, p.id))
      throw new ApiError(
        409,
        "conflict",
        "This item has a paid top place on Deals day. Take it out of the day first.",
      );
    const [auction] = await tx
      .select({ id: auctions.id })
      .from(auctions)
      .where(
        inShop(
          auctions.shopId,
          shopId,
          eq(auctions.productId, p.id),
          inArray(auctions.status, ["paying", "open", "checking", "won", "lapsed"]),
        ),
      )
      .limit(1);
    if (auction)
      throw new ApiError(
        409,
        "conflict",
        "This item has an auction that isn't finished. You can delete it once the auction is over.",
      );
    await leaveDeals(tx, shopId, actorId, "The shop deleted the item.", p.id);
    await tx
      .update(products)
      .set({
        status: "hidden",
        deletedAt: sql`now()`,
        limitHeldUntil: p.status === "active" ? addisNextMonthStart() : null,
        updatedAt: sql`now()`,
      })
      .where(eq(products.id, p.id));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "product.delete",
      target: publicId,
      data: { wasShown: p.status === "active" },
    });
    return p.id;
  });
  await reindex(gone);
}

/** Of these photo keys, the ones no product of the shop uses any more. */
async function stillUnused(shopId: ShopId, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const used = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .where(inShop(productPhotos.shopId, shopId, inArray(productPhotos.url, keys)));
  const inUse = new Set(used.map((u) => u.url));
  return keys.filter((k) => !inUse.has(k));
}

/**
 * Sets stock on hand, only if it is still what the editor showed (an order confirmed meanwhile
 * changes it) and never below what unconfirmed orders hold.
 */
export async function setStock(tx: Tx, shopId: ShopId, branchId: number, v: VariantInput & { id?: number }) {
  if (v.id === undefined) return;
  if (v.onHandSeen === undefined) throw invalid("variants", "This product changed. Reload it and try again.");
  if (v.onHand === v.onHandSeen) return;
  const where = inShop(
    variantStock.shopId,
    shopId,
    eq(variantStock.variantId, v.id),
    eq(variantStock.branchId, branchId),
  );
  const done = await tx
    .update(variantStock)
    .set({ onHand: v.onHand, updatedAt: sql`now()` })
    .where(and(where, eq(variantStock.onHand, v.onHandSeen), sql`${variantStock.held} <= ${v.onHand}`))
    .returning({ variantId: variantStock.variantId });
  if (done.length > 0) return;

  const [row] = await tx.select().from(variantStock).where(where);
  if (!row) {
    // No stock row yet in this branch (not made by this app, but harmless to repair).
    await tx.insert(variantStock).values({ shopId, variantId: v.id, branchId, onHand: v.onHand });
    return;
  }
  if (row.onHand !== v.onHandSeen) {
    throw new ApiError(
      409,
      "stock_changed",
      "Stock changed while you were editing (an order came in). Check it and save again.",
      {
        variantId: v.id,
        onHand: row.onHand,
      },
    );
  }
  throw new ApiError(
    409,
    "stock_held",
    row.held === 1
      ? "1 of these is held by a new order. Stock can't go below 1."
      : `${row.held} of these are held by new orders. Stock can't go below ${row.held}.`,
    {
      variantId: v.id,
      held: row.held,
    },
  );
}

// ── Reads for the editor ─────────────────────────────────────

const activeVariants = (shopId: ShopId) =>
  and(
    eq(variants.shopId, products.shopId),
    eq(variants.productId, products.id),
    eq(variants.active, true),
    eq(variants.shopId, shopId),
  );

/**
 * Every product of the shop (any status) with price range, stock and running-low counts.
 * Low and sold-out counts are per stock row: correct while each shop has one branch (until step 6).
 */
export async function manageProducts(
  shop: Shop,
  shopId: ShopId,
  query: { q?: string; status?: "active" | "hidden" | "draft" } = {},
) {
  const words = query.q ? normalizeSearch(query.q).slice(0, 60) : "";
  // Never below 0 for one version, so it can't pull the product's total down.
  const left = sql`greatest(coalesce(${variantStock.onHand} - ${variantStock.held}, 0), 0)`;
  const rows = await db
    .select({
      publicId: products.publicId,
      name: products.name,
      status: products.status,
      hiddenByYeneStore: sql<boolean>`${products.platformHiddenAt} is not null`,
      categoryId: products.categoryId,
      updatedAt: products.updatedAt,
      priceFrom: sql<number | null>`min(${variants.priceSantim})`.mapWith((v) =>
        v === null ? null : Number(v),
      ),
      priceTo: sql<number | null>`max(${variants.priceSantim})`.mapWith((v) =>
        v === null ? null : Number(v),
      ),
      salePct: anySalePct,
      variantCount: sql<number>`count(distinct ${variants.id})::int`,
      available: sql<number>`coalesce(sum(${left}), 0)::int`,
      lowCount: sql<number>`count(distinct ${variants.id}) filter (where ${left} > 0 and ${left} <= ${shop.lowStockAt})::int`,
      soldOutCount: sql<number>`count(distinct ${variants.id}) filter (where ${left} <= 0)::int`,
      photo: sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
        where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`,
    })
    .from(products)
    .leftJoin(variants, activeVariants(shopId))
    .leftJoin(
      variantStock,
      and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
    )
    .where(
      inShop(
        products.shopId,
        shopId,
        isNull(products.deletedAt),
        query.status ? eq(products.status, query.status) : undefined,
        words ? ilike(products.searchText, `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : undefined,
      ),
    )
    .groupBy(products.id)
    .orderBy(desc(products.updatedAt), desc(products.id))
    .limit(200);
  // "Ask the seller" items (cars, houses) have no stock to run low or sell out.
  const ask = (await kindOf(shop.type)).mode === "ask";
  return rows.map((r) => ({
    ...r,
    photo: mediaUrl(r.photo),
    ...(ask ? { lowCount: 0, soldOutCount: 0 } : {}),
  }));
}

/** One product as the editor needs it: exact stock and what new orders hold. */
export async function manageProduct(shopId: ShopId, publicId: string, withCost = false) {
  // The version is read with the product itself, so it always matches what the editor shows.
  const [p] = await db
    .select({ ...getTableColumns(products), version: versionOf })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)));
  if (!p) throw new ApiError(404, "not_found", "Product not found.");
  const [photos, rows] = await Promise.all([
    db
      .select({ url: productPhotos.url })
      .from(productPhotos)
      .where(inShop(productPhotos.shopId, shopId, eq(productPhotos.productId, p.id)))
      .orderBy(asc(productPhotos.sort)),
    db
      .select({
        id: variants.id,
        options: variants.options,
        priceSantim: variants.priceSantim,
        wasPriceSantim: variants.wasPriceSantim,
        ...(withCost ? { costSantim: variants.costSantim } : {}),
        onHand: sql<number>`coalesce(sum(${variantStock.onHand}), 0)::int`,
        held: sql<number>`coalesce(sum(${variantStock.held}), 0)::int`,
      })
      .from(variants)
      .leftJoin(
        variantStock,
        and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
      )
      .where(inShop(variants.shopId, shopId, eq(variants.productId, p.id), eq(variants.active, true)))
      .groupBy(variants.id)
      .orderBy(asc(variants.sort), asc(variants.id)),
  ]);
  return {
    publicId: p.publicId,
    version: p.version,
    name: p.name,
    categoryId: p.categoryId,
    description: p.description,
    facts: p.facts,
    optionNames: p.optionNames,
    priceUnit: p.priceUnit,
    status: p.status,
    hiddenByYeneStore: p.platformHiddenAt !== null,
    hiddenReason: p.platformHiddenReason,
    photos: photos.map((ph) => ({ key: ph.url, url: mediaUrl(ph.url) })),
    variants: rows,
  };
}

/** Variants of visible products that have run low or out (picture 3, "Running low"). */
export async function runningLow(shop: Shop, shopId: ShopId) {
  if ((await kindOf(shop.type)).mode === "ask") return [];
  const left = sql<number>`coalesce(sum(${variantStock.onHand} - ${variantStock.held}), 0)::int`;
  const rows = await db
    .select({
      publicId: products.publicId,
      productName: products.name,
      options: variants.options,
      left,
    })
    .from(variants)
    .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
    .leftJoin(
      variantStock,
      and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
    )
    .where(inShop(variants.shopId, shopId, eq(variants.active, true), eq(products.status, "active")))
    .groupBy(variants.id, products.id)
    .having(sql`${left} <= ${shop.lowStockAt}`)
    .orderBy(left, asc(products.name))
    .limit(20);
  return rows;
}

/** What the editor needs to know about this shop's type, and its categories. */
export async function catalogueSetup(shop: Shop, shopId: ShopId) {
  const cats = await db
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(inShop(categories.shopId, shopId))
    .orderBy(asc(categories.sort), asc(categories.id));
  const kind = publicKind(await kindOf(shop.type));
  return {
    type: shop.type,
    kind,
    fields: kind.fields,
    options: kind.options,
    suggestions: kind.suggestions,
    categories: cats,
    maxPhotos: MAX_PHOTOS,
  };
}

export async function createCategory(shopId: ShopId, actorId: number, rawName: string) {
  const name = rawName.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) throw invalid("name", "Use 2 to 60 characters.");
  return db.transaction(async (tx) => {
    // Serialise category changes per shop, so the limit and the name check hold.
    await tx.execute(sql`select pg_advisory_xact_lock(${shopId}, 1)`);
    const existing = await tx
      .select({ id: categories.id, name: categories.name })
      .from(categories)
      .where(inShop(categories.shopId, shopId));
    if (existing.some((c) => c.name.toLowerCase() === name.toLowerCase()))
      throw invalid("name", "There is already a category with this name.");
    if (existing.length >= MAX_CATEGORIES) throw invalid("name", `At most ${MAX_CATEGORIES} categories.`);
    const [row] = await tx
      .insert(categories)
      .values({ shopId, name, sort: existing.length })
      .returning({ id: categories.id, name: categories.name });
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "category.create", target: String(row!.id) });
    return row!;
  });
}
