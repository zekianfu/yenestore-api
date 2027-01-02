/**
 * What something costs now. Everything that shows or charges a price asks here.
 *
 * The normal price is `variants.price_santim`. On top of it there can be a deal (Deals day) or a
 * wholesale step, never both: the buyer pays the lower one. Neither is ever written into the
 * variant, so they start and stop by themselves and nothing else thinks the shop changed a price.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, type Conn } from "../db";
import { dealDays, dealItems, dealPrices, products, variants, wholesale, type Step } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { planAllows } from "./billing";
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
    const step = w ? stepFor(w.steps, pieces) : null;
    // A step can be wider than a cheap size costs: then that size has no step price.
    const stepPrice = step && step.offSantim < r.priceSantim ? r.priceSantim - step.offSantim : null;
    const deal = deals.get(r.id);
    let unit = r.priceSantim;
    let kind: PricedLine["kind"] = null;
    if (deal && deal.priceSantim < unit) [unit, kind] = [deal.priceSantim, "deal"];
    if (stepPrice !== null && stepPrice < unit) [unit, kind] = [stepPrice, "wholesale"];
    const further = w?.steps.find((s) => s.qty > pieces && r.priceSantim - s.offSantim < unit);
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
      next:
        further && further.offSantim < r.priceSantim
          ? { qty: further.qty, unitSantim: r.priceSantim - further.offSantim }
          : null,
      maxQty: w ? MAX_WHOLESALE_QTY : null,
    });
  }
  return out;
}
