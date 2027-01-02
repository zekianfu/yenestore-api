/**
 * One cart for all shops (2 Jan 2027, design-renders-2027-01-01-search/4-buy.png).
 *
 * The cart itself stays on the buyer's phone, one part for each shop. This says what each part costs
 * now and how each shop delivers. Every shop still gets its own order, placed the usual way
 * (orders.ts), so nothing about an order changes.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { orderItems, orders, products, productPhotos } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { sinceForgotten } from "./account";
import { hasDiscounts } from "./discounts";
import { kindOf } from "./kinds";
import { lastDeliveryZone } from "./orders";
import { activeZones, publicShop, resolveVisibleShop } from "./shops";
import { mediaUrl } from "./storage";
import { isOn } from "./switches";
import { quote } from "./wholesale";

type Line = { variantId: number; qty: number };

/** The first photo of each of these items. */
async function photosOf(shopId: ShopId, publicIds: string[]) {
  if (!publicIds.length) return new Map<string, string | null>();
  const rows = await db
    .selectDistinctOn([products.id], { publicId: products.publicId, url: productPhotos.url })
    .from(products)
    .innerJoin(productPhotos, eq(productPhotos.productId, products.id))
    .where(inShop(products.shopId, shopId, inArray(products.publicId, publicIds)))
    .orderBy(products.id, productPhotos.sort);
  return new Map(rows.map((r) => [r.publicId, mediaUrl(r.url)]));
}

async function part(userId: number, code: string, lines: Line[], seals: boolean) {
  const found = await resolveVisibleShop(code).catch((err: unknown) => {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  });
  // A shop that closed: the app takes its part out and says so.
  if (!found) return { code, gone: true as const };
  const { shop, shopId } = found;
  const [priced, zones, last, hasCodes, kind] = await Promise.all([
    quote(shop, shopId, lines),
    activeZones(shopId),
    lastDeliveryZone(shopId, userId),
    hasDiscounts(shopId),
    kindOf(shop.type),
  ]);
  // Cars, rentals and houses take requests, not orders.
  if (kind.mode === "ask") return { code, gone: true as const };
  const photos = await photosOf(shopId, [...new Set(priced.lines.map((l) => l.productPublicId))]);
  return {
    code,
    gone: false as const,
    shop: publicShop(shop, seals),
    zones,
    myZoneId: zones.some((z) => z.id === last) ? last : null,
    hasCodes,
    quote: {
      ...priced,
      lines: priced.lines.map((l) => ({ ...l, photo: photos.get(l.productPublicId) ?? null })),
    },
  };
}

export async function basket(userId: number, parts: Array<{ code: string; lines: Line[] }>) {
  const seals = await isOn("verified");
  const shops: Array<Awaited<ReturnType<typeof part>>> = [];
  // A few at a time: one cart must not take every database connection.
  for (let i = 0; i < parts.length; i += 4)
    shops.push(
      ...(await Promise.all(parts.slice(i, i + 4).map((p) => part(userId, p.code, p.lines, seals)))),
    );
  return { shops };
}

/** "Order again": what of an old order can be bought now, at today's price. Nothing is ordered yet. */
export async function orderAgain(userId: number, code: string, publicId: string) {
  const { shop, shopId } = await resolveVisibleShop(code);
  const [order] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        and(eq(orders.publicId, publicId), eq(orders.buyerId, userId), sinceForgotten(userId)),
      ),
    );
  if (!order) throw new ApiError(404, "not_found", "Order not found.");
  const items = await db
    .select({ variantId: orderItems.variantId, qty: orderItems.qty, name: orderItems.productName })
    .from(orderItems)
    .where(inShop(orderItems.shopId, shopId, eq(orderItems.orderId, order.id)));
  const wanted = new Map<number, { qty: number; name: string }>();
  for (const i of items)
    wanted.set(i.variantId, { name: i.name, qty: (wanted.get(i.variantId)?.qty ?? 0) + i.qty });
  const priced = await quote(
    shop,
    shopId,
    [...wanted].map(([variantId, w]) => ({ variantId, qty: w.qty })),
  );
  const lines = priced.lines
    .filter((l) => l.inStock)
    .map((l) => ({
      variantId: l.variantId,
      qty: Math.min(l.qty, l.maxQty, l.left ?? Infinity),
      priceSantim: l.unitSantim,
      productName: l.productName,
      productPublicId: l.productPublicId,
      options: l.options,
    }));
  const have = new Set(lines.map((l) => l.variantId));
  return {
    lines,
    missing: [...wanted].filter(([id]) => !have.has(id)).map(([, w]) => w.name),
  };
}
