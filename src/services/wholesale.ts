/**
 * Wholesale prices (pictures: 5-wholesale.png). Up to four steps for an item: from this many pieces,
 * this much less for each. A step is kept as an amount off, so it stays below the normal price when
 * the owner changes that, and one rule works when sizes cost differently. What a cart costs is
 * worked out in prices.ts; here are the owner's page, the cart's quote and the public list.
 */
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db";
import {
  auditLog,
  productPhotos,
  products,
  shops,
  variants,
  variantStock,
  wholesale,
  type Step,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { planAllows } from "./billing";
import { kindOf } from "./kinds";
import { productCards } from "./marketplace";
import { MAX_WHOLESALE_QTY, priceLines, shopsWith } from "./prices";
import type { Shop } from "./shops";
import { mediaUrl } from "./storage";
import { isOn, requireOn } from "./switches";

export const MAX_STEPS = 4;
const invalid = (message: string, field: string) =>
  new ApiError(422, "validation_failed", message, { [field]: "Invalid" });

// ── The owner's page ─────────────────────────────────────────

async function itemOf(shopId: ShopId, publicId: string) {
  const [p] = await db
    .select({
      id: products.id,
      publicId: products.publicId,
      name: products.name,
      priceUnit: products.priceUnit,
      photo: sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
        where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`,
    })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)));
  if (!p) throw new ApiError(404, "not_found", "Product not found.");
  return p;
}

/** `profit`: whether this person may see what items cost the shop. */
export async function manageWholesale(shop: Shop, shopId: ShopId, publicId: string, profit: boolean) {
  const p = await itemOf(shopId, publicId);
  const [vs, [w], on, allowed, kind] = [
    await db
      .select({
        options: variants.options,
        priceSantim: variants.priceSantim,
        costSantim: variants.costSantim,
      })
      .from(variants)
      .where(inShop(variants.shopId, shopId, eq(variants.productId, p.id), eq(variants.active, true)))
      .orderBy(asc(variants.sort), asc(variants.id)),
    await db
      .select()
      .from(wholesale)
      .where(inShop(wholesale.shopId, shopId, eq(wholesale.productId, p.id))),
    await isOn("wholesale"),
    await planAllows(shopId, "wholesale"),
    await kindOf(shop.type),
  ];
  const prices = vs.map((v) => v.priceSantim);
  const costs = profit ? vs.map((v) => v.costSantim) : [];
  const known = costs.length > 0 && costs.every((c) => c !== null);
  return {
    item: { publicId: p.publicId, name: p.name, photo: mediaUrl(p.photo) },
    lowSantim: prices.length ? Math.min(...prices) : 0,
    highSantim: prices.length ? Math.max(...prices) : 0,
    versions: vs.length,
    /** What it cost, when every version cost the same, and the least the shop keeps of any of them. */
    costSantim: known && new Set(costs).size === 1 ? costs[0]! : null,
    keepSantim: known ? Math.min(...vs.map((v) => v.priceSantim - v.costSantim!)) : null,
    steps: w?.steps ?? [],
    together: w?.together ?? true,
    only: w?.only ?? false,
    maxQty: MAX_WHOLESALE_QTY,
    on,
    allowed,
    /** Cars, rentals and houses take requests, not orders. */
    takesOrders: kind.mode !== "ask" && p.priceUnit === "item",
  };
}

export interface WholesaleInput {
  /** None takes wholesale prices off the item. */
  steps: Step[];
  together: boolean;
  only: boolean;
  /** The lowest normal price the owner saw: typed prices become amounts off from it. */
  lowSantim: number;
}

export async function saveWholesale(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  publicId: string,
  input: WholesaleInput,
) {
  const p = await itemOf(shopId, publicId);
  const off = input.steps.length === 0;
  // Taking it off never needs the switch or the plan.
  if (!off) {
    await requireOn("wholesale");
    if (!(await planAllows(shopId, "wholesale")))
      throw new ApiError(409, "plan_limit", "Wholesale prices come with a bigger plan.");
    if ((await kindOf(shop.type)).mode === "ask" || p.priceUnit !== "item")
      throw new ApiError(409, "conflict", "This shop takes requests, not orders.");
    if (input.steps.length > MAX_STEPS) throw invalid("At most 4 steps.", "steps");
  }
  await db.transaction(async (tx) => {
    // The item first, as its editor does: prices can't change between the check and the save.
    const [locked] = await tx
      .select({ id: products.id })
      .from(products)
      .where(inShop(products.shopId, shopId, eq(products.id, p.id), isNull(products.deletedAt)))
      .for("update");
    if (!locked) throw new ApiError(404, "not_found", "Product not found.");
    if (off) {
      const gone = await tx
        .delete(wholesale)
        .where(inShop(wholesale.shopId, shopId, eq(wholesale.productId, p.id)))
        .returning({ id: wholesale.productId });
      if (!gone.length) return;
    } else {
      const [low] = await tx
        .select({
          price: sql<number | null>`min(${variants.priceSantim})`.mapWith((v) =>
            v === null ? null : Number(v),
          ),
        })
        .from(variants)
        .where(inShop(variants.shopId, shopId, eq(variants.productId, p.id), eq(variants.active, true)));
      if (low?.price == null) throw new ApiError(404, "not_found", "Product not found.");
      if (low.price !== input.lowSantim)
        throw new ApiError(
          409,
          "conflict",
          "The price of this item changed. Check the steps and save again.",
          {
            lowSantim: low.price,
          },
        );
      let before: Step = { qty: 1, offSantim: 0 };
      for (const s of input.steps) {
        if (s.qty <= before.qty)
          throw invalid(
            before.qty === 1
              ? "The first step starts at 2 pieces or more."
              : "Each step needs a bigger number than the one before.",
            "steps",
          );
        if (s.qty > MAX_WHOLESALE_QTY) throw invalid("A step can start at 1,000 pieces at most.", "steps");
        if (s.offSantim <= before.offSantim)
          throw invalid("A bigger number must always have a lower price.", "steps");
        before = s;
      }
      // The cheapest version still costs something at the last step.
      if (before.offSantim > low.price - 100)
        throw invalid("The price must stay above 0 for every version.", "steps");
      const values = { steps: input.steps, together: input.together, only: input.only };
      await tx
        .insert(wholesale)
        .values({ productId: p.id, shopId, ...values })
        .onConflictDoUpdate({ target: wholesale.productId, set: { ...values, updatedAt: sql`now()` } });
    }
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "product.wholesale",
      target: publicId,
      data: { steps: input.steps, only: input.only, together: input.together },
    });
  });
}

// ── The cart ─────────────────────────────────────────────────

/** What a cart of one shop costs now, line by line: normal, deal or wholesale. */
export async function quote(shop: Shop, shopId: ShopId, lines: Array<{ variantId: number; qty: number }>) {
  const priced = await priceLines(shopId, lines);
  const ids = [...priced.keys()];
  const rows = ids.length
    ? await db
        .select({
          variantId: variants.id,
          options: variants.options,
          productName: products.name,
          productPublicId: products.publicId,
          left: sql<number>`coalesce(sum(${variantStock.onHand} - ${variantStock.held}), 0)::int`,
        })
        .from(variants)
        .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
        .leftJoin(
          variantStock,
          and(eq(variantStock.shopId, variants.shopId), eq(variantStock.variantId, variants.id)),
        )
        // What isn't for sale is simply missing, and the app shows that line as no longer available.
        .where(
          inShop(
            variants.shopId,
            shopId,
            inArray(variants.id, ids),
            eq(variants.active, true),
            eq(products.status, "active"),
          ),
        )
        .groupBy(variants.id, products.id)
    : [];
  const shown = rows.map(({ left, ...r }) => {
    const l = priced.get(r.variantId)!;
    return {
      ...r,
      qty: l.qty,
      inStock: left > 0,
      // Exact stock stays the shop's business, as on the item page.
      left: left <= 0 ? 0 : left <= 3 ? left : null,
      unitSantim: l.unitSantim,
      normalSantim: l.normalSantim,
      kind: l.kind,
      next: l.next,
      atLeast: l.atLeast,
      pieces: l.pieces,
      maxQty: Math.max(shop.maxQtyPerItem, l.maxQty ?? 0),
    };
  });
  return {
    lines: shown,
    subtotalSantim: shown.reduce((n, l) => n + l.unitSantim * l.qty, 0),
    /** Discount codes work on lines at the normal price only. */
    codeSantim: shown.reduce((n, l) => (l.kind === null ? n + l.unitSantim * l.qty : n), 0),
  };
}

// ── The public list ──────────────────────────────────────────

const PAGE = 30;

/** Items with wholesale prices from open shops, newest first, each at its lowest step. */
export async function wholesaleList(opts: { type?: string; before?: number }) {
  await requireOn("marketplace");
  if (!(await isOn("wholesale"))) return { on: false, items: [], types: [], nextBefore: null };
  const open = and(
    eq(shops.status, "open"),
    eq(shops.searchListed, true),
    eq(products.status, "active"),
    sql`exists (select 1 from ${variants} where ${variants.productId} = ${products.id} and ${variants.active})`,
    await shopsWith("wholesale"),
  );
  const from = db
    .select({ id: products.id, publicId: products.publicId, steps: wholesale.steps })
    .from(wholesale)
    .innerJoin(products, eq(products.id, wholesale.productId))
    .innerJoin(shops, eq(shops.id, wholesale.shopId))
    .where(
      and(
        open,
        opts.type ? eq(shops.type, opts.type) : undefined,
        opts.before ? lt(products.id, opts.before) : undefined,
      ),
    )
    .orderBy(desc(products.id))
    .limit(PAGE + 1);
  const [rows, types] = [
    await from,
    await db
      .select({ type: shops.type, n: sql<number>`count(*)::int` })
      .from(wholesale)
      .innerJoin(products, eq(products.id, wholesale.productId))
      .innerJoin(shops, eq(shops.id, wholesale.shopId))
      .where(open)
      .groupBy(shops.type)
      .orderBy(desc(sql`count(*)`), asc(shops.type)),
  ];
  const page = rows.slice(0, PAGE);
  const cards = page.length
    ? await productCards(
        inArray(
          products.id,
          page.map((r) => r.id),
        ),
        [desc(products.id)],
        PAGE,
      )
    : [];
  const lows = page.length
    ? await db
        .select({ id: variants.productId, low: sql<number>`min(${variants.priceSantim})`.mapWith(Number) })
        .from(variants)
        .where(
          and(
            inArray(
              variants.productId,
              page.map((r) => r.id),
            ),
            eq(variants.active, true),
          ),
        )
        .groupBy(variants.productId)
    : [];
  return {
    on: true,
    items: cards.flatMap((c) => {
      const w = page.find((r) => r.publicId === c.publicId);
      const low = w && lows.find((l) => l.id === w.id)?.low;
      if (!w || low === undefined) return [];
      return [
        {
          ...c,
          // From how many pieces, and what one then costs at the least.
          steps: w.steps
            .filter((s) => s.offSantim < low)
            .map((s) => ({ qty: s.qty, unitSantim: low - s.offSantim })),
        },
      ];
    }),
    types,
    nextBefore: rows.length > PAGE ? page[page.length - 1]!.id : null,
  };
}
