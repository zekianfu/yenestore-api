/**
 * What something costs now. Everything that shows or charges a price asks here.
 *
 * The normal price is `variants.price_santim`. On top of it there can be a deal (Deals day) or a
 * wholesale step, never both: the buyer pays the lower one. Neither is ever written into the
 * variant, so they start and stop by themselves and nothing else thinks the shop changed a price.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db, type Conn } from "../db";
import {
  dealDays,
  dealItems,
  dealPrices,
  plans,
  products,
  shops,
  variants,
  wholesale,
  type PaidTool,
  type Step,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { getBilling, planAllows } from "./billing";
import { isOn } from "./switches";

/** The most pieces of one item in an order when the item has wholesale prices. */
export const MAX_WHOLESALE_QTY = 1000;

export type Deal = {
  dealId: number;
  dealItemId: number;
  variantId: number;
  priceSantim: number;
  fromSantim: number;
  endsAt: Date;
};

/** Live deals of these variants: an approved item of a day that is running, by the database clock. */
export async function liveDeals(variantIds: number[], conn: Conn = db): Promise<Map<number, Deal>> {
  const out = new Map<number, Deal>();
  if (!variantIds.length || !(await isOn("deals", conn))) return out;
  const rows = await conn
    .select({
      dealId: dealDays.id,
      dealItemId: dealItems.id,
      variantId: dealPrices.variantId,
      priceSantim: dealPrices.priceSantim,
      fromSantim: dealPrices.fromSantim,
      endsAt: dealDays.endsAt,
    })
    .from(dealPrices)
    .innerJoin(dealItems, eq(dealItems.id, dealPrices.dealItemId))
    .innerJoin(dealDays, eq(dealDays.id, dealItems.dealId))
    .innerJoin(variants, eq(variants.id, dealPrices.variantId))
    .where(
      and(
        inArray(dealPrices.variantId, variantIds),
        eq(dealItems.status, "approved"),
        sql`${dealDays.cancelledAt} is null`,
        sql`${dealDays.startsAt} <= clock_timestamp() and ${dealDays.endsAt} > clock_timestamp()`,
        // The shop may have lowered its normal price since: then there is no deal to speak of.
        sql`${dealPrices.priceSantim} < ${variants.priceSantim}`,
      ),
    );
  for (const r of rows) {
    const old = out.get(r.variantId);
    if (!old || r.priceSantim < old.priceSantim) out.set(r.variantId, r);
  }
  return out;
}

/** Wholesale prices of these items, when the shop may use them now. */
export async function stepsOf(shopId: ShopId, productIds: number[], conn: Conn = db) {
  const out = new Map<number, { steps: Step[]; together: boolean; only: boolean }>();
  if (!productIds.length || !(await isOn("wholesale", conn))) return out;
  const rows = await conn
    .select()
    .from(wholesale)
    .where(inShop(wholesale.shopId, shopId, inArray(wholesale.productId, productIds)));
  if (!rows.length || !(await planAllows(shopId, "wholesale", conn))) return out;
  for (const r of rows) out.set(r.productId, { steps: r.steps, together: r.together, only: r.only });
  return out;
}

/** No step may bring one piece below this. */
const LEAST_UNIT = 100;

/**
 * The steps that still make sense for something that costs this much. The shop may have lowered its
 * normal price since it set them, or a size may cost less than the others.
 */
export const stepsAt = (steps: Step[], priceSantim: number): Step[] =>
  steps.filter((s) => priceSantim - s.offSantim >= LEAST_UNIT);

/** The step a number of pieces reaches, or none. */
export function stepFor(steps: Step[], pieces: number): Step | null {
  let best: Step | null = null;
  for (const s of steps) if (pieces >= s.qty && (!best || s.qty > best.qty)) best = s;
  return best;
}

export type PricedLine = {
  variantId: number;
  productId: number;
  qty: number;
  /** What one costs the buyer now. */
  unitSantim: number;
  normalSantim: number;
  kind: "deal" | "wholesale" | null;
  dealItemId: number | null;
  /** The fewest pieces of this item the shop sells, when it is "wholesale only". */
  atLeast: number | null;
  /** Pieces that count toward a step (the colours and sizes together, if the shop says so). */
  pieces: number;
  /** The next wholesale step, for "add 5 and pay less". */
  next: { qty: number; unitSantim: number } | null;
  maxQty: number | null;
};

/**
 * Prices the lines of one shop's cart. Lines whose variant isn't the shop's are left out: the
 * caller has already told the buyer, or is about to.
 */
export async function priceLines(
  shopId: ShopId,
  lines: Array<{ variantId: number; qty: number }>,
  conn: Conn = db,
): Promise<Map<number, PricedLine>> {
  const ids = [...new Set(lines.map((l) => l.variantId))];
  const out = new Map<number, PricedLine>();
  if (!ids.length) return out;
  const rows = await conn
    .select({ id: variants.id, productId: variants.productId, priceSantim: variants.priceSantim })
    .from(variants)
    .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
    .where(inShop(variants.shopId, shopId, inArray(variants.id, ids)));
  const [deals, steps] = [
    await liveDeals(ids, conn),
    await stepsOf(shopId, [...new Set(rows.map((r) => r.productId))], conn),
  ];
  const qty = new Map<number, number>();
  for (const l of lines) qty.set(l.variantId, (qty.get(l.variantId) ?? 0) + l.qty);
  const ofProduct = new Map<number, number>();
  for (const r of rows) ofProduct.set(r.productId, (ofProduct.get(r.productId) ?? 0) + (qty.get(r.id) ?? 0));

  for (const r of rows) {
    const n = qty.get(r.id) ?? 0;
    const w = steps.get(r.productId);
    const pieces = w?.together === false ? n : (ofProduct.get(r.productId) ?? n);
    const usable = w ? stepsAt(w.steps, r.priceSantim) : [];
    const step = stepFor(usable, pieces);
    const stepPrice = step ? r.priceSantim - step.offSantim : null;
    const deal = deals.get(r.id);
    let unit = r.priceSantim;
    let kind: PricedLine["kind"] = null;
    if (deal && deal.priceSantim < unit) [unit, kind] = [deal.priceSantim, "deal"];
    if (stepPrice !== null && stepPrice < unit) [unit, kind] = [stepPrice, "wholesale"];
    const further = usable.find((s) => s.qty > pieces && r.priceSantim - s.offSantim < unit);
    out.set(r.id, {
      variantId: r.id,
      productId: r.productId,
      qty: n,
      unitSantim: unit,
      normalSantim: r.priceSantim,
      kind,
      dealItemId: kind === "deal" ? deal!.dealItemId : null,
      atLeast: w?.only ? w.steps[0]!.qty : null,
      pieces,
      next: further ? { qty: further.qty, unitSantim: r.priceSantim - further.offSantim } : null,
      maxQty: w ? MAX_WHOLESALE_QTY : null,
    });
  }
  return out;
}

/** planAllows for a list of many shops: a condition on `shops`, or none when every shop may use it. */
export async function shopsWith(tool: PaidTool, conn: Conn = db): Promise<SQL | undefined> {
  const s = await getBilling(conn);
  if (!s.enabled || s.freeTools.includes(tool)) return undefined;
  return sql`(${shops.planId} is null or exists (select 1 from ${plans}
    where ${plans.id} = ${shops.planId} and ${tool} = any(${plans.tools})))`;
}

/** What a deal is shown against: the lowest price of the 30 days before, or today's if that is lower. */
export const dealWas = (normalSantim: number, deal: Pick<Deal, "fromSantim">) =>
  Math.min(normalSantim, deal.fromSantim);

export const percentOff = (was: number, now: number) => Math.floor(((was - now) * 100) / was);

type CardPrice = {
  priceFrom: number;
  priceTo: number;
  wasFrom: number | null;
  salePct: number | null;
};

/**
 * Item cards with what buyers pay now: a running deal, or the first step of an item sold only in
 * larger amounts. Everything that lists items for buyers ends here (catalogue.ts, marketplace.ts).
 */
export async function pricedNow<T extends CardPrice & { id: number }>(
  cards: T[],
): Promise<Array<T & { dealEndsAt: string | null; atLeast: number | null }>> {
  const plain = cards.map((c) => ({
    ...c,
    dealEndsAt: null as string | null,
    atLeast: null as number | null,
  }));
  const ids = cards.map((c) => c.id);
  if (!ids.length) return plain;
  const inDeal = (await isOn("deals"))
    ? await db
        .select({ id: dealItems.productId })
        .from(dealItems)
        .innerJoin(dealDays, eq(dealDays.id, dealItems.dealId))
        .where(
          and(
            inArray(dealItems.productId, ids),
            eq(dealItems.status, "approved"),
            sql`${dealDays.cancelledAt} is null and ${dealDays.startsAt} <= now() and ${dealDays.endsAt} > now()`,
          ),
        )
    : [];
  const onlyMany = (await isOn("wholesale"))
    ? await db
        .select({ id: wholesale.productId, steps: wholesale.steps })
        .from(wholesale)
        .innerJoin(shops, eq(shops.id, wholesale.shopId))
        .where(and(inArray(wholesale.productId, ids), eq(wholesale.only, true), await shopsWith("wholesale")))
    : [];
  const special = [...new Set([...inDeal, ...onlyMany].map((r) => r.id))];
  if (!special.length) return plain;
  const rows = await db
    .select({ id: variants.id, productId: variants.productId, priceSantim: variants.priceSantim })
    .from(variants)
    .where(and(inArray(variants.productId, special), eq(variants.active, true)))
    .orderBy(variants.priceSantim, variants.id);
  const deals = await liveDeals(inDeal.length ? rows.map((r) => r.id) : []);
  const firstStep = new Map(onlyMany.map((w) => [w.id, w.steps[0]!]));
  return plain.map((c) => {
    const first = firstStep.get(c.id);
    const now = rows
      .filter((r) => r.productId === c.id)
      .map((r) => {
        const deal = deals.get(r.id);
        const step =
          first && stepsAt([first], r.priceSantim).length ? r.priceSantim - first.offSantim : r.priceSantim;
        return deal && deal.priceSantim < step
          ? { price: deal.priceSantim, was: dealWas(r.priceSantim, deal), ends: deal.endsAt }
          : { price: step, was: null, ends: null };
      })
      .sort((a, b) => a.price - b.price);
    const best = now[0];
    // Nothing special about it: its own crossed-out price, if it has one, stays.
    if (!best || (!first && !now.some((n) => n.ends))) return c;
    const pct = best.was === null ? null : percentOff(best.was, best.price) || null;
    return {
      ...c,
      priceFrom: best.price,
      priceTo: now[now.length - 1]!.price,
      wasFrom: pct === null ? null : best.was,
      salePct: pct,
      dealEndsAt: best.ends?.toISOString() ?? null,
      atLeast: first?.qty ?? null,
    };
  });
}
