import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { countAdOrder } from "./ads";
import { db, type Tx } from "../db";
import {
  buyerBlocks,
  deliveryZones,
  orderCounters,
  orderEvents,
  orderItems,
  orders,
  products,
  shops,
  variantStock,
  users,
  variants,
  auctions,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { newOrderPublicId } from "../lib/ids";
import { both } from "../lib/say";
import { maskPhone } from "../lib/text";
import { keepOrderCosts, moneySettings } from "./money";
import { deliveryFee } from "./manage-delivery";
import { postBehindOrder } from "./channels";
import { addFlag, addStrike } from "./bans";
import { heldFor } from "./deposit-wallet";
import { noteEarnings } from "./earn";
import { useDiscount } from "./discounts";
import { priceLines } from "./prices";
import { handOver } from "./set-aside";
import * as msg from "./messages";
import { cancelJobs, queueMessage, scheduleJob } from "./queue";
import { alertRecipients, defaultBranchId, stockRecipients, type Shop } from "./shops";
import { mediaUrl } from "./storage";
import { sinceForgotten } from "./account";
import type { User } from "./users";
import { canReview, reviewForOrder, worksAt } from "./reviews";
import { kindOf } from "./kinds";
import { isOn, requireOn } from "./switches";

/** Plan sections 7 and 8. Changing these changes the rules for every shop. */
export const RULES = {
  maxOpenOrdersPerShop: 3,
  maxLinesPerOrder: 20,
  holdMinutes: 120,
  remindAfterMinutes: [15, 60],
  autoCancelAfterHours: 24,
  refusalsBeforeBlock: 3,
  /** A buyer who cancels this many of their own orders at a shop in 24 hours waits until next day. */
  buyerCancelsPerDay: 3,
} as const;

export type OrderStatus = (typeof orders.$inferSelect)["status"];
type Order = typeof orders.$inferSelect;
export type StaffCancelReason = "buyer_refused" | "no_answer" | "out_of_stock" | "buyer_asked" | "other";
export const REFUSALS: readonly string[] = ["buyer_refused", "no_answer"];
const OPEN: OrderStatus[] = ["new", "confirmed", "out_for_delivery", "ready_for_pickup"];

export interface PlaceOrderInput {
  items: Array<{ variantId: number; qty: number; priceSantim: number }>;
  fulfilment: "delivery" | "pickup";
  zoneId?: number;
  address?: string;
  lat?: number;
  lng?: number;
  note?: string;
  /** The delivery fee the cart showed. If the shop's fee is different now, the order is refused (409). */
  deliveryFeeSantim?: number;
  /** A discount code, and what the cart showed it takes off: refused if it's different now. */
  discountCode?: string;
  discountSantim?: number;
  /** Made once per checkout by the app: sending the same order again gives back the first one. */
  clientKey?: string;
  /** Remember this delivery address for the buyer's next checkout, in any shop. */
  saveAddress?: boolean;
}

/**
 * An order the server makes itself, from a full group or an auction that was won: one line at a
 * price fixed when the person joined or won, and a piece already put aside for them. The limits for
 * carts (open orders, cancels in a day, pieces of one item, blocks by this shop's "busy" rule) and
 * discount codes don't apply. Its piece stays held until the shop confirms or the order is cancelled.
 */
export interface SpecialOrder {
  source: "group" | "auction";
  variantId: number;
  qty: number;
  unitPriceSantim: number;
  normalPriceSantim: number;
  /** The transaction that also closes the group or the auction. */
  tx: Tx;
}

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

// ── Placing an order ─────────────────────────────────────────

/** The order a checkout key already made for this buyer, if any. */
export async function orderForKey(buyerId: number, clientKey: string) {
  const [same] = await db
    .select({ id: orders.id, shopId: orders.shopId, publicId: orders.publicId })
    .from(orders)
    .where(and(eq(orders.buyerId, buyerId), eq(orders.clientKey, clientKey), sinceForgotten(buyerId)));
  return same ?? null;
}

/** The delivery area of the buyer's most recent delivery order at this shop, if any. */
export async function lastDeliveryZone(shopId: ShopId, buyerId: number): Promise<number | null> {
  const [row] = await db
    .select({ zoneId: orders.zoneId })
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        eq(orders.buyerId, buyerId),
        eq(orders.fulfilment, "delivery"),
        isNotNull(orders.zoneId),
        sinceForgotten(buyerId),
      ),
    )
    // A buyer has few orders: orders_buyer_idx (buyer, created) finds them at once.
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(1);
  return row?.zoneId ?? null;
}

export async function placeOrder(
  shop: Shop,
  shopId: ShopId,
  buyer: User,
  input: PlaceOrderInput,
  special?: SpecialOrder,
) {
  // A checkout sent again after its answer was lost gets its order back before any other check,
  // so a shop paused or a limit changed in between can't turn a placed order into an error.
  if (input.clientKey && !special) {
    const [same] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.buyerId, buyer.id), eq(orders.clientKey, input.clientKey)));
    if (same) {
      if (same.shopId !== shopId)
        throw new ApiError(422, "validation_failed", "Please open your cart again.");
      return same;
    }
  }
  if (shop.status !== "open")
    throw new ApiError(409, "shop_closed", "This shop isn't taking orders right now.");
  // Cars, rentals and houses are asked about, never put in a cart (kinds.png).
  if ((await kindOf(shop.type)).mode === "ask")
    throw new ApiError(409, "conflict", "This shop takes requests, not orders. Ask about the item instead.");
  await requireOn("ordering", special?.tx ?? db);
  const phone = buyer.phone;
  if (!phone || !buyer.phoneVerifiedAt) {
    throw new ApiError(422, "phone_required", "Share your phone number so the shop can reach you.");
  }
  if (input.fulfilment === "delivery") await requireOn("delivery", special?.tx ?? db);
  // A first order anywhere on Yene Store counts as a new buyer.
  if (!special && !(await isOn("new_buyers"))) {
    const [before] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.buyerId, buyer.id), sinceForgotten(buyer.id)))
      .limit(1);
    if (!before) await requireOn("new_buyers");
  }

  // One line per variant; quantities of repeated lines are added together.
  const wanted = new Map<number, { qty: number; priceSantim: number }>();
  for (const item of input.items) {
    const prev = wanted.get(item.variantId);
    wanted.set(item.variantId, { qty: (prev?.qty ?? 0) + item.qty, priceSantim: item.priceSantim });
  }
  if (wanted.size === 0) throw new ApiError(422, "validation_failed", "Your cart is empty.");
  if (wanted.size > RULES.maxLinesPerOrder) {
    throw new ApiError(
      422,
      "validation_failed",
      `At most ${RULES.maxLinesPerOrder} different items per order.`,
    );
  }
  // Above the shop's usual limit only what has wholesale prices can go (checked again below).
  if (!special && [...wanted.values()].some((w) => w.qty > shop.maxQtyPerItem)) {
    const lines = [...wanted].map(([variantId, w]) => ({ variantId, qty: w.qty }));
    const most = await priceLines(shopId, lines);
    for (const [variantId, w] of wanted)
      if (w.qty > Math.max(shop.maxQtyPerItem, most.get(variantId)?.maxQty ?? 0))
        throw new ApiError(422, "validation_failed", `At most ${shop.maxQtyPerItem} of one item.`, {
          variantId,
        });
  }

  const attempt = () =>
    (special?.tx ?? db).transaction(async (tx) => {
      // One buyer's orders are placed one at a time, so sending several at once can't get past
      // the open-orders limit below (the count would otherwise not see the other, uncommitted ones).
      // "No key" update: it still makes this buyer's orders wait for each other, but doesn't make a
      // row that points at the buyer (a block being added) wait, which could deadlock with a cancel.
      const [now] = await tx.execute<{ phone: string | null; forgotten: Date | null }>(
        sql`select phone, forgotten_at as forgotten from users where id = ${buyer.id} for no key update`,
      );
      // The account changed while this waited (deleted, or a new phone): its details are stale.
      const forgotten = now?.forgotten ? new Date(now.forgotten).getTime() : null;
      if (!now || now.phone !== buyer.phone || forgotten !== (buyer.forgottenAt?.getTime() ?? null))
        throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
      // The same checkout sent again (a lost answer, a double tap): give back the order it made.
      // The lock above makes this buyer's orders wait for each other, so this check sees them all.
      if (input.clientKey) {
        const [same] = await tx
          .select()
          .from(orders)
          .where(and(eq(orders.buyerId, buyer.id), eq(orders.clientKey, input.clientKey)));
        if (same) {
          if (same.shopId !== shopId)
            throw new ApiError(422, "validation_failed", "Please open your cart again.");
          return same;
        }
      }
      await assertNotBlocked(tx, shopId, buyer);
      const [open] = await tx
        .select({ n: count() })
        .from(orders)
        .where(inShop(orders.shopId, shopId, eq(orders.buyerId, buyer.id), inArray(orders.status, OPEN)));
      if (!special && (open?.n ?? 0) >= RULES.maxOpenOrdersPerShop) {
        throw new ApiError(
          409,
          "too_many_open_orders",
          `You already have ${RULES.maxOpenOrdersPerShop} open orders at this shop. Wait until one is delivered.`,
        );
      }
      // Ordering and cancelling again and again would keep items held for nobody.
      const [cancels] = await tx
        .select({ n: count() })
        .from(orders)
        .where(
          inShop(
            orders.shopId,
            shopId,
            eq(orders.buyerId, buyer.id),
            eq(orders.cancelReason, "buyer_cancelled"),
            sql`${orders.cancelledAt} > now() - interval '24 hours'`,
          ),
        );
      if (!special && (cancels?.n ?? 0) >= RULES.buyerCancelsPerDay) {
        throw new ApiError(
          429,
          "too_many_cancels",
          "You cancelled several orders at this shop today. Please try again tomorrow.",
        );
      }

      // Current prices and names, from this shop only.
      const ids = [...wanted.keys()].sort((a, b) => a - b);
      const rows = await tx
        .select({
          variantId: variants.id,
          priceSantim: variants.priceSantim,
          options: variants.options,
          active: variants.active,
          productId: products.id,
          productName: products.name,
          productStatus: products.status,
          deletedAt: products.deletedAt,
        })
        .from(variants)
        .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
        .where(inShop(variants.shopId, shopId, inArray(variants.id, ids)));
      const byId = new Map(rows.map((r) => [r.variantId, r]));

      const gone = ids.filter((id) => {
        const r = byId.get(id);
        // What was won or joined is sold even if the shop has hidden the item since.
        return !r || (!special && (!r.active || r.productStatus !== "active")) || r.deletedAt !== null;
      });
      if (gone.length) {
        throw new ApiError(409, "out_of_stock", "Some items are no longer available.", { variantIds: gone });
      }
      // What each costs now: the normal price, or a deal or a wholesale step (services/prices.ts).
      const priced = special
        ? null
        : await priceLines(
            shopId,
            ids.map((id) => ({ variantId: id, qty: wanted.get(id)!.qty })),
            tx,
          );
      for (const line of priced?.values() ?? []) {
        // Items with wholesale prices can be bought in larger amounts than the shop's usual limit.
        const most = Math.max(shop.maxQtyPerItem, line.maxQty ?? 0);
        if (line.qty > most)
          throw new ApiError(422, "validation_failed", `At most ${most} of one item.`, {
            variantId: line.variantId,
          });
        if (line.atLeast !== null && line.pieces < line.atLeast)
          throw new ApiError(422, "validation_failed", `The shop sells this from ${line.atLeast} pieces.`, {
            variantId: line.variantId,
            atLeast: line.atLeast,
          });
      }
      const unit = (id: number) => priced?.get(id)?.unitSantim ?? special!.unitPriceSantim;
      const changed = ids
        .filter((id) => !special && unit(id) !== wanted.get(id)!.priceSantim)
        .map((id) => ({ variantId: id, priceSantim: unit(id) }));
      if (changed.length) {
        throw new ApiError(409, "price_changed", "Some prices changed. Please check your cart.", { changed });
      }

      const subtotal = ids.reduce((sum, id) => sum + unit(id) * wanted.get(id)!.qty, 0);
      // A code works on items at their normal price only, never on top of a deal or a step.
      const forCode = ids.reduce(
        (sum, id) => (priced?.get(id)?.kind === null ? sum + unit(id) * wanted.get(id)!.qty : sum),
        0,
      );
      if (input.discountCode && !special && forCode === 0)
        throw new ApiError(
          422,
          "validation_failed",
          "Discount codes don't work on items with a special price.",
          {
            discountCode: "Special",
          },
        );
      // Before any stock is held, so the code's row is always waited for first.
      const discount =
        input.discountCode && !special
          ? await useDiscount(tx, shopId, buyer.id, input.discountCode, forCode, true)
          : null;
      if (discount && discount.discountSantim !== input.discountSantim)
        throw new ApiError(409, "price_changed", "The discount changed. Please check your cart.", {
          discountSantim: discount.discountSantim,
        });

      // Delivery or pickup, by the shop's settings as they are now (the owner may have just
      // changed them since this request loaded the shop).
      const [ways] = await tx
        .select({
          status: shops.status,
          deliveryEnabled: shops.deliveryEnabled,
          pickupEnabled: shops.pickupEnabled,
          freeDeliveryAboveSantim: shops.freeDeliveryAboveSantim,
        })
        .from(shops)
        .where(eq(shops.id, shopId))
        // A delivery save locks this row, so the settings and the area fee below come from the same save.
        .for("share");
      if (!ways) throw new ApiError(404, "not_found", "Shop not found.");
      // Checked again here: staff may have paused or closed the shop while this request waited.
      if (ways.status !== "open")
        throw new ApiError(409, "shop_closed", "This shop isn't taking orders right now.");
      let zone: { id: number; name: string; feeSantim: number } | undefined;
      if (input.fulfilment === "delivery") {
        if (!ways.deliveryEnabled) throw new ApiError(422, "validation_failed", "This shop doesn't deliver.");
        if (!input.zoneId || !input.address?.trim()) {
          throw new ApiError(422, "validation_failed", "Choose your area and type the address.");
        }
        [zone] = await tx
          .select({ id: deliveryZones.id, name: deliveryZones.name, feeSantim: deliveryZones.feeSantim })
          .from(deliveryZones)
          .where(
            inShop(
              deliveryZones.shopId,
              shopId,
              eq(deliveryZones.id, input.zoneId),
              eq(deliveryZones.active, true),
            ),
          );
        if (!zone) throw new ApiError(422, "validation_failed", "The shop doesn't deliver to that area.");
      } else if (!ways.pickupEnabled) {
        throw new ApiError(422, "validation_failed", "This shop doesn't offer pickup.");
      }

      // Stock: one statement per variant that only succeeds if enough is left, in id order so
      // two orders can never wait on each other (plan section 7). Unconfirmed orders together
      // hold at most `maxHeldPerVariant` of one variant, unless nothing else is held yet.
      const branchId = await defaultBranchId(shopId, tx);
      const short: Array<{ variantId: number; left: number; busy: boolean }> = [];
      if (special && !(await handOver(tx, shopId, special.variantId, special.qty)))
        throw new ApiError(409, "out_of_stock", "Some items are no longer available.", { variantIds: ids });
      for (const id of special ? [] : ids) {
        const qty = wanted.get(id)!.qty;
        const updated = await tx
          .update(variantStock)
          .set({ held: sql`${variantStock.held} + ${qty}`, updatedAt: sql`now()` })
          .where(
            and(
              inShop(
                variantStock.shopId,
                shopId,
                eq(variantStock.variantId, id),
                eq(variantStock.branchId, branchId),
              ),
              sql`${variantStock.onHand} - ${variantStock.held} >= ${qty}`,
              // Unconfirmed orders may hold the shop's limit or half of what's on the shelf,
              // whichever is more: a few waiting orders must not close a well-stocked item.
              // Pieces put aside for an auction or a group aren't orders, so they don't count.
              sql`(${variantStock.held} - ${variantStock.setAside} <= 0
                or ${variantStock.held} - ${variantStock.setAside} + ${qty} <=
                greatest(${shop.maxHeldPerVariant}, ceil(${variantStock.onHand} / 2.0)))`,
            ),
          )
          .returning({ variantId: variantStock.variantId });
        if (updated.length === 0) {
          const [s] = await tx
            .select({ left: sql<number>`${variantStock.onHand} - ${variantStock.held}` })
            .from(variantStock)
            .where(
              inShop(
                variantStock.shopId,
                shopId,
                eq(variantStock.variantId, id),
                eq(variantStock.branchId, branchId),
              ),
            );
          const left = Math.max(0, Number(s?.left ?? 0));
          // Enough is there, but other unconfirmed orders already hold the shop's limit.
          short.push({ variantId: id, left, busy: left >= qty });
        }
      }
      if (short.length) {
        const allBusy = short.every((x) => x.busy);
        throw new ApiError(
          409,
          "out_of_stock",
          allBusy
            ? "Many people are ordering this right now. Please try again in a little while."
            : "Not enough left of some items.",
          { short },
        );
      }

      // Per-shop order number, in the same transaction (#1, #2, …).
      const [counter] = await tx
        .insert(orderCounters)
        .values({ shopId, next: 2 })
        .onConflictDoUpdate({ target: orderCounters.shopId, set: { next: sql`${orderCounters.next} + 1` } })
        .returning({ next: orderCounters.next });
      const number = counter!.next - 1;

      const lines = ids.map((id) => {
        const r = byId.get(id)!;
        const qty = wanted.get(id)!.qty;
        return {
          variantId: id,
          productName: r.productName,
          options: r.options,
          unitPriceSantim: unit(id),
          qty,
          normalPriceSantim: special
            ? special.normalPriceSantim
            : priced!.get(id)!.kind
              ? r.priceSantim
              : null,
          priceKind: special?.source ?? priced!.get(id)!.kind,
          dealItemId: priced?.get(id)?.dealItemId ?? null,
        };
      });
      const fee = zone ? deliveryFee(zone.feeSantim, subtotal, ways.freeDeliveryAboveSantim) : 0;
      // Like prices: the buyer pays the fee they saw, or is asked to look again.
      if (input.deliveryFeeSantim !== undefined && input.deliveryFeeSantim !== fee) {
        throw new ApiError(409, "delivery_changed", "The delivery fee changed. Please check your cart.", {
          deliveryFeeSantim: fee,
        });
      }

      const [order] = await tx
        .insert(orders)
        .values({
          shopId,
          number,
          publicId: newOrderPublicId(),
          buyerId: buyer.id,
          branchId,
          fulfilment: input.fulfilment,
          zoneId: zone?.id ?? null,
          zoneName: zone?.name ?? null,
          address: input.fulfilment === "delivery" ? input.address!.trim() : null,
          lat: input.fulfilment === "delivery" ? (input.lat ?? null) : null,
          lng: input.fulfilment === "delivery" ? (input.lng ?? null) : null,
          phone,
          buyerName: [buyer.firstName, buyer.lastName].filter(Boolean).join(" "),
          note: input.note?.trim() || null,
          language: buyer.language ?? "en",
          subtotalSantim: subtotal,
          discountSantim: discount?.discountSantim ?? 0,
          discountId: discount?.id ?? null,
          discountCode: discount?.code ?? null,
          deliveryFeeSantim: fee,
          totalSantim: subtotal - (discount?.discountSantim ?? 0) + fee,
          stockState: "held",
          holdExpiresAt: minutes(special ? RULES.autoCancelAfterHours * 60 : RULES.holdMinutes),
          clientKey: input.clientKey ?? null,
          source: special?.source ?? "cart",
          channelPostId: await postBehindOrder(tx, shopId, buyer.id),
        })
        .returning();
      await tx
        .update(users)
        .set({
          lastOrderAt: sql`now()`,
          // Saved with the order it came from: an order that fails saves nothing.
          ...(input.saveAddress && order!.address ? { savedAddress: order!.address } : {}),
        })
        .where(eq(users.id, buyer.id));
      // "Ordered after tapping" on the owner's My ads (an ad this buyer tapped in the last 7 days).
      await countAdOrder(tx, buyer.id, shopId);
      await tx.insert(orderItems).values(
        lines.map((l) => ({
          ...l,
          shopId,
          orderId: order!.id,
          lineTotalSantim: l.unitPriceSantim * l.qty,
        })),
      );
      // Share and earn: who shared what is bought here, and what they earn (services/earn.ts).
      if (!special)
        await noteEarnings(tx, {
          shopId,
          orderId: order!.id,
          buyer: { id: buyer.id, phone },
          address: order!.address,
          lines: lines.map((l) => ({
            productId: byId.get(l.variantId)!.productId,
            paidSantim: l.unitPriceSantim * l.qty,
            withCode: l.priceKind === null,
          })),
          discountSantim: order!.discountSantim,
        });
      await tx.insert(orderEvents).values({
        shopId,
        orderId: order!.id,
        fromStatus: null,
        toStatus: "new",
        actorKind: "buyer",
        actorUserId: buyer.id,
      });

      // Messages and timed work, saved with the order.
      const info = orderInfo(order!, lines);
      await queueMessage(tx, msg.buyerOrderPlaced(buyer.id, shopInfo(shop), info));
      // With bot order alerts off, owners and staff see new orders in the app only.
      if (await isOn("order_alerts", tx)) {
        for (const staffId of await alertRecipients(shopId, tx)) {
          await queueMessage(tx, msg.staffNewOrder(staffId, shopInfo(shop), info));
        }
      }
      const payload = { shopId, orderId: order!.id };
      // What was won or joined stays held until the order ends one way or the other.
      if (!special)
        await scheduleJob(tx, {
          kind: "order.release_hold",
          runAt: order!.holdExpiresAt!,
          payload,
          dedupeKey: `o${order!.id}:release_hold`,
        });
      for (const m of RULES.remindAfterMinutes) {
        await scheduleJob(tx, {
          kind: "order.remind",
          runAt: minutes(m),
          payload: { ...payload, step: `${m}m` },
          dedupeKey: `o${order!.id}:remind:${m}m`,
        });
      }
      await scheduleJob(tx, {
        kind: "order.auto_cancel",
        runAt: minutes(RULES.autoCancelAfterHours * 60),
        payload,
        dedupeKey: `o${order!.id}:auto_cancel`,
      });
      return order!;
    });

  // A clash of the random public id is astronomically rare; try once more if it happens.
  try {
    return await attempt();
  } catch (err) {
    if (isUniqueViolation(err, "orders_publicId_unique")) return attempt();
    throw err;
  }
}

/** `shopId` null: only whether Yene Store itself blocked them. */
export async function assertNotBlocked(tx: Tx | typeof db, shopId: ShopId | null, buyer: User) {
  const who = buyer.phone
    ? or(eq(buyerBlocks.userId, buyer.id), eq(buyerBlocks.phone, buyer.phone))
    : eq(buyerBlocks.userId, buyer.id);
  const [block] = await tx
    .select({ id: buyerBlocks.id })
    .from(buyerBlocks)
    .where(
      and(
        shopId === null
          ? isNull(buyerBlocks.shopId)
          : or(eq(buyerBlocks.shopId, shopId), isNull(buyerBlocks.shopId)),
        who,
      ),
    )
    .limit(1);
  if (block)
    throw new ApiError(
      403,
      "blocked",
      shopId === null
        ? "You can't write to people right now. Please contact Yene Store."
        : "You can't order from this shop. Please contact the shop.",
    );
}

// ── Changing an order's status ───────────────────────────────

type Actor = { kind: "staff" | "buyer" | "system" | "platform"; userId?: number };

/** The one next step staff can take from each status (plan section 8). */
export function nextStatus(order: Pick<Order, "status" | "fulfilment">): OrderStatus | null {
  switch (order.status) {
    case "new":
      return "confirmed";
    case "confirmed":
      return order.fulfilment === "delivery" ? "out_for_delivery" : "ready_for_pickup";
    case "out_for_delivery":
    case "ready_for_pickup":
      return "delivered";
    default:
      return null;
  }
}

/**
 * Moves an order one step forward or cancels it, with its stock, history, messages and timed
 * work in one transaction. The order row is locked first, then stock rows in id order.
 */
export async function changeStatus(
  shop: Shop,
  shopId: ShopId,
  orderId: number,
  to: OrderStatus,
  actor: Actor,
  cancel?: { reason: string; note?: string },
  // Inside the caller's transaction (Yene Store deleting a shop cancels its orders with it).
  outer?: Tx,
) {
  return (outer ?? db).transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(inShop(orders.shopId, shopId, eq(orders.id, orderId)))
      .for("update");
    if (!order) throw new ApiError(404, "not_found", "Order not found.");

    if (to === "cancelled") {
      // Buyers, and the 24-hour automatic cancel, may only cancel an order nobody has confirmed.
      // Checked here, under the row lock, so a confirm that lands first always wins.
      const allowed =
        actor.kind === "staff" || actor.kind === "platform"
          ? OPEN.includes(order.status)
          : order.status === "new";
      if (!allowed) {
        throw new ApiError(
          409,
          "invalid_transition",
          actor.kind !== "staff" && actor.kind !== "platform"
            ? "This order is already confirmed. Please call the shop to change it."
            : "This order can't be cancelled any more.",
        );
      }
    } else if (nextStatus(order) !== to) {
      throw new ApiError(409, "invalid_transition", "This order has already moved on. Refresh to see it.");
    }

    const lines = await tx
      .select({
        variantId: orderItems.variantId,
        qty: orderItems.qty,
        productName: orderItems.productName,
        options: orderItems.options,
        unitPriceSantim: orderItems.unitPriceSantim,
      })
      .from(orderItems)
      .where(inShop(orderItems.shopId, shopId, eq(orderItems.orderId, order.id)))
      .orderBy(asc(orderItems.variantId));

    let stockState = order.stockState;
    let low: LowLine[] = [];
    if (to === "confirmed") {
      low = await takeStock(tx, shopId, order, lines, shop.lowStockAt);
      stockState = "taken";
    } else if (to === "cancelled") {
      stockState = await returnStock(tx, shopId, order, lines);
    }

    const now = new Date();
    const [updated] = await tx
      .update(orders)
      .set({
        status: to,
        stockState,
        holdExpiresAt: stockState === "held" ? order.holdExpiresAt : null,
        updatedAt: now,
        ...(to === "confirmed" ? { confirmedAt: now } : {}),
        ...(to === "delivered" ? { deliveredAt: now } : {}),
        ...(to === "cancelled"
          ? {
              cancelledAt: now,
              cancelReason: cancel?.reason ?? "other",
              cancelNote: cancel?.note?.trim() || null,
            }
          : {}),
      })
      .where(eq(orders.id, order.id))
      .returning();
    await tx.insert(orderEvents).values({
      shopId,
      orderId: order.id,
      fromStatus: order.status,
      toStatus: to,
      actorKind: actor.kind,
      actorUserId: actor.userId ?? null,
      note: to === "cancelled" ? (cancel?.reason ?? null) : null,
    });

    // The sale happens now: keep what each item cost the shop today, for its profit.
    if (to === "delivered") await keepOrderCosts(tx, shopId, order.id);

    // Timed work that no longer applies.
    if (to !== "new") {
      await cancelJobs(tx, [
        ...RULES.remindAfterMinutes.map((m) => `o${order.id}:remind:${m}m`),
        `o${order.id}:auto_cancel`,
        ...(stockState !== "held" ? [`o${order.id}:release_hold`] : []),
      ]);
    }

    const info = orderInfo(updated!, lines);
    const si = shopInfo(shop);
    if (actor.kind !== "buyer") {
      const note =
        to === "cancelled" && actor.kind === "platform"
          ? both(
              "The shop has left Yene Store, so this order was cancelled. Nothing was charged.",
              "ሱቁ ከየኔ ስቶር ስለወጣ ይህ ትዕዛዝ ተሰርዟል። ምንም ክፍያ አልተወሰደም።",
            )
          : to === "cancelled" && actor.kind === "system"
            ? both(
                "The shop didn't confirm it in time. Nothing was charged.",
                "ሱቁ በጊዜው አላረጋገጠም። ምንም ክፍያ አልተወሰደም።",
              )
            : to === "cancelled"
              ? both("If you have questions, please contact the shop.", "ጥያቄ ካለዎት እባክዎ ሱቁን ያነጋግሩ።")
              : undefined;
      await queueMessage(tx, msg.buyerStatusChanged(order.buyerId, si, info, note));
    } else {
      for (const staffId of await alertRecipients(shopId, tx)) {
        await queueMessage(tx, msg.staffBuyerCancelled(staffId, si, info));
      }
    }

    // These two follow the "bot order alerts" switch, like new-order alerts and reminders.
    const autoCancelled = to === "cancelled" && actor.kind === "system";
    if ((autoCancelled || low.length > 0) && (await isOn("order_alerts", tx))) {
      // The whole team got the new-order alert and the reminders, so all of it hears the end.
      if (autoCancelled) {
        // Whether the buyer's own message above can arrive: they may have blocked the bot.
        const [buyer] = await tx
          .select({ canMessage: users.canMessage, unreachableAt: users.unreachableAt })
          .from(users)
          .where(eq(users.id, order.buyerId));
        const reachable = buyer?.canMessage === true && buyer.unreachableAt === null;
        for (const staffId of await alertRecipients(shopId, tx)) {
          await queueMessage(
            tx,
            msg.staffAutoCancelled(staffId, si, info, RULES.autoCancelAfterHours, reachable),
          );
        }
      }
      // Running low: only those who can restock, in one message however many items it is.
      const items = await lowItems(tx, shopId, low);
      if (items.length > 0 && (await moneySettings(shopId, tx)).lowStockAlerts) {
        for (const editorId of await stockRecipients(shopId, tx)) {
          await queueMessage(tx, msg.staffLowStock(editorId, si, info, items));
        }
      }
    }

    // Reviews: the bot asks the buyer to rate the order a day after it is delivered.
    if (to === "delivered") {
      await scheduleJob(tx, {
        kind: "review.ask",
        runAt: new Date(now.getTime() + 24 * 60 * 60_000),
        payload: { shopId, orderId: order.id },
        dedupeKey: `o${order.id}:review_ask`,
      });
    }

    // A refusal counts even if the buyer said they got the order (owner, 25 Dec): otherwise a buyer
    // could tap "I got it" and then refuse at the door for free. Staff see the claim beside the
    // refusal as a dispute, and the buyer's review stays open, so a shop that lies can be answered.
    if (to === "cancelled" && cancel && REFUSALS.includes(cancel.reason)) {
      await blockAfterRefusals(tx, shopId, order);
    }
    // Won an auction or joined a group, and then didn't buy. What the buyer did themselves counts;
    // a refusal is the shop's word, so the team looks at it first (services/bans.ts).
    if (to === "cancelled" && order.source !== "cart") {
      const why =
        actor.kind === "buyer"
          ? "cancelled"
          : cancel?.reason === "buyer_refused"
            ? "refused"
            : cancel?.reason === "no_answer"
              ? "no_answer"
              : null;
      if (why)
        await addStrike(tx, {
          userId: order.buyerId,
          shopId,
          about: `order:${order.id}`,
          why,
          counts: why === "cancelled",
          depositSantim:
            order.source === "auction" ? await heldFor(tx, order.buyerId, `order:${order.id}`) : 0,
        });
      // The shop's own doing, or it never answered: the team sees it, as when it stops an auction.
      else if (order.source === "auction") {
        const [a] = await tx
          .select({ id: auctions.id, price: auctions.winSantim })
          .from(auctions)
          .where(inShop(auctions.shopId, shopId, eq(auctions.orderId, order.id)));
        if (a)
          await addFlag(tx, {
            area: "auction",
            kind: "sale_cancelled",
            about: `auction:${a.id}`,
            shopId,
            data: { price: a.price, never: actor.kind === "system" },
          });
      }
    }
    return updated!;
  });
}

/** The buyer cancels their own order (only while it is new). Someone else's order → 404. */
export async function cancelByBuyer(shop: Shop, shopId: ShopId, buyerId: number, publicId: string) {
  const [row] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        eq(orders.publicId, publicId),
        eq(orders.buyerId, buyerId),
        sinceForgotten(buyerId),
      ),
    );
  if (!row) throw new ApiError(404, "not_found", "Order not found.");
  return changeStatus(
    shop,
    shopId,
    row.id,
    "cancelled",
    { kind: "buyer", userId: buyerId },
    { reason: "buyer_cancelled" },
  );
}

/** A version that confirming an order left at or under the shop's "running low" number. */
export interface LowLine {
  variantId: number;
  /** In stock after the confirm. */
  left: number;
  /** How many of those are held for other orders not confirmed yet. */
  held: number;
}

/**
 * Takes an order's items out of stock, and says which of them that left low.
 *
 * "Low" is counted on what is in stock after the confirm (holds of other unconfirmed orders are
 * not taken off: they may still be cancelled). A version is reported once as its count crosses the
 * shop's number, and once more when the last one goes, so a shop is never told twice about the
 * same level. The count comes back from the same statement that changed it, under its row lock,
 * so two orders confirmed at the same moment can't both see the crossing.
 */
async function takeStock(
  tx: Tx,
  shopId: ShopId,
  order: Order,
  lines: Array<{ variantId: number; qty: number }>,
  lowAt: number,
): Promise<LowLine[]> {
  const stillHeld = order.stockState === "held";
  const low: LowLine[] = [];
  for (const l of lines) {
    const updated = await tx
      .update(variantStock)
      .set(
        stillHeld
          ? {
              onHand: sql`${variantStock.onHand} - ${l.qty}`,
              held: sql`${variantStock.held} - ${l.qty}`,
              updatedAt: sql`now()`,
            }
          : { onHand: sql`${variantStock.onHand} - ${l.qty}`, updatedAt: sql`now()` },
      )
      .where(
        and(
          inShop(
            variantStock.shopId,
            shopId,
            eq(variantStock.variantId, l.variantId),
            eq(variantStock.branchId, order.branchId),
          ),
          stillHeld
            ? sql`${variantStock.held} >= ${l.qty}`
            : // The hold ran out (plan section 7): check the stock again now.
              sql`${variantStock.onHand} - ${variantStock.held} >= ${l.qty}`,
        ),
      )
      .returning({ onHand: variantStock.onHand, held: variantStock.held });
    if (updated.length === 0) {
      throw new ApiError(409, "out_of_stock", "Not enough stock left to confirm this order.", {
        variantId: l.variantId,
      });
    }
    const { onHand: left, held } = updated[0]!;
    if (left === 0 || (left <= lowAt && left + l.qty > lowAt)) {
      low.push({ variantId: l.variantId, left, held });
    }
  }
  return low;
}

/**
 * The names to put in a "running low" message: the product's name and choices as they are today.
 * Like the owner's "Running low" list, it leaves out hidden products and removed versions.
 */
export async function lowItems(tx: Tx, shopId: ShopId, low: LowLine[]): Promise<msg.LowItem[]> {
  if (low.length === 0) return [];
  const rows = await tx
    .select({ variantId: variants.id, name: products.name, options: variants.options })
    .from(variants)
    .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
    .where(
      inShop(
        variants.shopId,
        shopId,
        inArray(
          variants.id,
          low.map((l) => l.variantId),
        ),
        eq(variants.active, true),
        eq(products.status, "active"),
      ),
    );
  const byId = new Map(rows.map((r) => [r.variantId, r]));
  return low.flatMap((l) => {
    const r = byId.get(l.variantId);
    return r ? [{ name: r.name, options: r.options, left: l.left, held: l.held }] : [];
  });
}

async function returnStock(
  tx: Tx,
  shopId: ShopId,
  order: Order,
  lines: Array<{ variantId: number; qty: number }>,
): Promise<"returned" | "released"> {
  if (order.stockState === "released" || order.stockState === "returned") return order.stockState;
  for (const l of lines) {
    await tx
      .update(variantStock)
      .set(
        order.stockState === "held"
          ? { held: sql`${variantStock.held} - ${l.qty}`, updatedAt: sql`now()` }
          : { onHand: sql`${variantStock.onHand} + ${l.qty}`, updatedAt: sql`now()` },
      )
      .where(
        inShop(
          variantStock.shopId,
          shopId,
          eq(variantStock.variantId, l.variantId),
          eq(variantStock.branchId, order.branchId),
        ),
      );
  }
  return "returned";
}

/**
 * One at a time per shop for "is this buyer blocked? if not, block". Without it a block from the
 * order page and a third refusal on another order of the same buyer (each holding its own order
 * row) could both find no block and both add one.
 */
export const lockShopBlocks = (tx: Tx, shopId: ShopId) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yenestore:blocks:${shopId}`}))`);

/** After 3 refusals at the same shop the buyer is blocked there, by account and phone (plan section 7). */
async function blockAfterRefusals(tx: Tx, shopId: ShopId, order: Order) {
  // The lock comes before the count: two refusals of one buyer landing together would otherwise
  // each count without the other and neither would block.
  await lockShopBlocks(tx, shopId);
  const [row] = await tx
    .select({ n: count() })
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        order.phone
          ? or(eq(orders.buyerId, order.buyerId), eq(orders.phone, order.phone))
          : eq(orders.buyerId, order.buyerId),
        eq(orders.status, "cancelled"),
        inArray(orders.cancelReason, REFUSALS as string[]),
      ),
    );
  if ((row?.n ?? 0) < RULES.refusalsBeforeBlock) return;
  const [existing] = await tx
    .select({ id: buyerBlocks.id })
    .from(buyerBlocks)
    .where(
      and(
        eq(buyerBlocks.shopId, shopId),
        or(eq(buyerBlocks.userId, order.buyerId), eq(buyerBlocks.phone, order.phone)),
      ),
    )
    .limit(1);
  if (!existing) {
    await tx
      .insert(buyerBlocks)
      .values({ shopId, userId: order.buyerId, phone: order.phone, reason: "refusals" });
  }
}

/** Timed job: an unconfirmed order's hold ran out, so its stock is free for others again. */
export async function releaseHold(shopId: ShopId, orderId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(inShop(orders.shopId, shopId, eq(orders.id, orderId)))
      .for("update");
    if (!order || order.stockState !== "held" || order.status !== "new") return false;
    // Judged by the database clock, the same one that made the job due.
    const [wait] = await tx
      .select({ yes: sql<boolean>`coalesce(${orders.holdExpiresAt} > now(), false)` })
      .from(orders)
      .where(eq(orders.id, order.id));
    if (wait?.yes) return false;
    const lines = await tx
      .select({ variantId: orderItems.variantId, qty: orderItems.qty })
      .from(orderItems)
      .where(inShop(orderItems.shopId, shopId, eq(orderItems.orderId, order.id)))
      .orderBy(asc(orderItems.variantId));
    for (const l of lines) {
      await tx
        .update(variantStock)
        .set({ held: sql`${variantStock.held} - ${l.qty}`, updatedAt: sql`now()` })
        .where(
          inShop(
            variantStock.shopId,
            shopId,
            eq(variantStock.variantId, l.variantId),
            eq(variantStock.branchId, order.branchId),
          ),
        );
    }
    await tx
      .update(orders)
      .set({ stockState: "released", holdExpiresAt: null, updatedAt: new Date() })
      .where(eq(orders.id, order.id));
    return true;
  });
}

// ── Reading orders ───────────────────────────────────────────

/**
 * The photo shown beside an ordered item: the product's first photo as it is today. An order keeps
 * its own copy of the name, choices and price, but not of the picture; an item whose version was
 * since removed has none.
 */
const itemPhoto = sql<string | null>`(select pp.url from product_photos pp
  join variants v on v.shop_id = pp.shop_id and v.product_id = pp.product_id
  where v.shop_id = "order_items"."shop_id" and v.id = "order_items"."variant_id"
  order by pp.sort, pp.id limit 1)`;

type ItemRow = typeof orderItems.$inferSelect & { photo: string | null };

function byOrder(rows: { item: typeof orderItems.$inferSelect; photo: string | null }[]) {
  const map = new Map<number, ItemRow[]>();
  for (const r of rows)
    map.set(r.item.orderId, [...(map.get(r.item.orderId) ?? []), { ...r.item, photo: r.photo }]);
  return map;
}

async function itemsOf(shopId: ShopId, orderIds: number[]) {
  if (orderIds.length === 0) return new Map<number, ItemRow[]>();
  return byOrder(
    await db
      .select({ item: orderItems, photo: itemPhoto })
      .from(orderItems)
      .where(inShop(orderItems.shopId, shopId, inArray(orderItems.orderId, orderIds)))
      .orderBy(asc(orderItems.id)),
  );
}

function itemView(i: ItemRow) {
  return {
    variantId: i.variantId,
    productName: i.productName,
    options: i.options,
    unitPriceSantim: i.unitPriceSantim,
    qty: i.qty,
    lineTotalSantim: i.lineTotalSantim,
    photo: mediaUrl(i.photo),
  };
}

/** What a row in a list of orders shows: its first item with its photo, and how many more. */
function rowItems(items: ItemRow[] | undefined) {
  const list = items ?? [];
  return {
    firstItem: list[0]?.productName ?? null,
    firstPhoto: mediaUrl(list[0]?.photo ?? null),
    /** Other items in the order, besides the first. */
    moreItems: Math.max(0, list.length - 1),
    /** Units in all. */
    itemCount: list.reduce((n, i) => n + i.qty, 0),
  };
}

/**
 * The same for orders of any shop (the buyer's orders across Yene Store). The caller has already
 * limited the orders to the ones this person may see.
 */
export async function rowItemsOf(orderIds: number[]) {
  const items =
    orderIds.length === 0
      ? new Map<number, ItemRow[]>()
      : byOrder(
          await db
            .select({ item: orderItems, photo: itemPhoto })
            .from(orderItems)
            .where(inArray(orderItems.orderId, orderIds))
            .orderBy(asc(orderItems.id)),
        );
  return (orderId: number) => rowItems(items.get(orderId));
}

/** The buyer's own order, found by its random public id. Someone else's order → 404. */
export async function buyerOrder(shopId: ShopId, buyerId: number, publicId: string) {
  const [order] = await db
    .select()
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        eq(orders.publicId, publicId),
        eq(orders.buyerId, buyerId),
        sinceForgotten(buyerId),
      ),
    );
  if (!order) throw new ApiError(404, "not_found", "Order not found.");
  const [items, events, review] = await Promise.all([
    itemsOf(shopId, [order.id]),
    timeline(shopId, order.id),
    reviewForOrder(order.id),
  ]);
  return {
    ...buyerView(order),
    items: (items.get(order.id) ?? []).map(itemView),
    events,
    review,
    canReview:
      canReview(order, review !== null) &&
      !(await shopDeleted(order.shopId)) &&
      (await isOn("reviews")) &&
      !(await worksAt(order.shopId, order.buyerId)),
  };
}

async function shopDeleted(shopId: number) {
  const [s] = await db.select({ at: shops.deletedAt }).from(shops).where(eq(shops.id, shopId));
  return !!s?.at;
}

export async function buyerOrders(shopId: ShopId, buyerId: number) {
  const rows = await db
    .select()
    .from(orders)
    .where(inShop(orders.shopId, shopId, eq(orders.buyerId, buyerId), sinceForgotten(buyerId)))
    .orderBy(desc(orders.id))
    .limit(30);
  const items = await itemsOf(
    shopId,
    rows.map((o) => o.id),
  );
  return rows.map((o) => ({ ...buyerView(o), items: (items.get(o.id) ?? []).map(itemView) }));
}

/**
 * Statuses in which the buyer may say "I got my order" (R8): only once it is on its way or waiting
 * to be picked up. Allowing it right after the shop confirms would let a buyer tap it on every
 * order and then refuse at the door without the refusal ever counting.
 */
const RECEIVABLE = ["out_for_delivery", "ready_for_pickup"] as const;

function buyerView(o: Order) {
  return {
    publicId: o.publicId,
    number: o.number,
    status: o.status,
    fulfilment: o.fulfilment,
    zoneName: o.zoneName,
    address: o.address,
    note: o.note,
    subtotalSantim: o.subtotalSantim,
    discountSantim: o.discountSantim,
    discountCode: o.discountCode,
    deliveryFeeSantim: o.deliveryFeeSantim,
    totalSantim: o.totalSantim,
    canCancel: o.status === "new",
    received: o.buyerReceivedAt !== null,
    canSayReceived: (RECEIVABLE as readonly string[]).includes(o.status) && o.buyerReceivedAt === null,
    createdAt: o.createdAt,
  };
}

/**
 * The buyer taps "I got my order" (R8). It doesn't change the order's status (only the shop marks
 * it delivered, when the cash is in) but it opens the review and tells the shop's team.
 */
export async function markReceivedByBuyer(shop: Shop, shopId: ShopId, buyerId: number, publicId: string) {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(
        inShop(
          orders.shopId,
          shopId,
          eq(orders.publicId, publicId),
          eq(orders.buyerId, buyerId),
          sinceForgotten(buyerId),
        ),
      )
      .for("update");
    if (!order) throw new ApiError(404, "not_found", "Order not found.");
    if (order.buyerReceivedAt) return;
    if (!(RECEIVABLE as readonly string[]).includes(order.status))
      throw new ApiError(
        409,
        "conflict",
        "You can say you got it once the order is on its way or ready to pick up.",
      );
    await tx
      .update(orders)
      .set({ buyerReceivedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(orders.id, order.id));
    // The message names the order only, so its lines aren't needed.
    const info = orderInfo(order, []);
    for (const staffId of await alertRecipients(shopId, tx)) {
      await queueMessage(tx, msg.staffBuyerReceived(staffId, shopInfo(shop), info));
    }
  });
}

async function timeline(shopId: ShopId, orderId: number) {
  return db
    .select({ status: orderEvents.toStatus, at: orderEvents.createdAt })
    .from(orderEvents)
    .where(inShop(orderEvents.shopId, shopId, eq(orderEvents.orderId, orderId)))
    .orderBy(asc(orderEvents.id));
}

/** Staff list: newest first, phone shown in part (plan section 9). */
/**
 * What an owner's order search matches, over every status: "#12" or "12" is an order number,
 * 4 or more digits are part of the buyer's phone (full number, "09…" or "+2519…"), and any
 * text is part of the buyer's name.
 */
function orderSearch(q: string): SQL | undefined {
  const text = q.trim().slice(0, 60);
  if (!text) return undefined;
  const parts: SQL[] = [];
  const num = /^#?\s*(\d{1,9})$/.exec(text);
  if (num) parts.push(eq(orders.number, Number(num[1])));
  const digits = text.replace(/\D/g, "");
  if (digits.length >= 4) {
    // Numbers are kept as +2519…: "0911…" is searched without its leading 0.
    const tail = digits.startsWith("0") ? digits.slice(1) : digits;
    parts.push(sql`regexp_replace(${orders.phone}, '[^0-9]', '', 'g') like ${"%" + tail + "%"}`);
  }
  if (/\p{L}/u.test(text)) {
    const like = "%" + text.replace(/[\\%_]/g, (m) => "\\" + m) + "%";
    parts.push(sql`${orders.buyerName} ilike ${like}`);
  }
  return parts.length ? or(...parts) : sql`false`;
}

export async function staffOrders(
  shopId: ShopId,
  filter: { status?: OrderStatus[]; limit?: number; q?: string; before?: number } = {},
) {
  // A search looks through every status, so an order is found whichever tab it is in.
  const search = filter.q ? orderSearch(filter.q) : undefined;
  const rows = await db
    .select()
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        search ?? (filter.status?.length ? inArray(orders.status, filter.status) : undefined),
        // "Show older": the page after the last order id shown.
        filter.before ? lt(orders.id, filter.before) : undefined,
      ),
    )
    .orderBy(desc(orders.id))
    .limit(Math.min(filter.limit ?? 50, 100));
  const items = await itemsOf(
    shopId,
    rows.map((o) => o.id),
  );
  return rows.map((o) => ({
    id: o.id,
    number: o.number,
    status: o.status,
    fulfilment: o.fulfilment,
    buyerName: o.buyerName,
    phone: o.phone ? maskPhone(o.phone) : "",
    zoneName: o.zoneName,
    totalSantim: o.totalSantim,
    ...rowItems(items.get(o.id)),
    createdAt: o.createdAt,
  }));
}

/** One order for staff, by its shop number, with the full phone (plan section 9). */
export async function staffOrder(shopId: ShopId, number: number) {
  const [order] = await db
    .select()
    .from(orders)
    .where(inShop(orders.shopId, shopId, eq(orders.number, number)));
  if (!order) throw new ApiError(404, "not_found", "Order not found.");
  const [items, events] = await Promise.all([itemsOf(shopId, [order.id]), timeline(shopId, order.id)]);
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    next: nextStatus(order),
    canCancel: OPEN.includes(order.status),
    fulfilment: order.fulfilment,
    buyerName: order.buyerName,
    phone: order.phone,
    zoneName: order.zoneName,
    address: order.address,
    lat: order.lat,
    lng: order.lng,
    note: order.note,
    subtotalSantim: order.subtotalSantim,
    discountSantim: order.discountSantim,
    discountCode: order.discountCode,
    deliveryFeeSantim: order.deliveryFeeSantim,
    totalSantim: order.totalSantim,
    stockHeldUntil: order.stockState === "held" ? order.holdExpiresAt : null,
    cancelReason: order.cancelReason,
    /** When the buyer tapped "I got my order"; beside a refusal it shows the two disagree. */
    buyerSaidReceivedAt: order.buyerReceivedAt,
    createdAt: order.createdAt,
    items: (items.get(order.id) ?? []).map(itemView),
    events,
  };
}

/** Today's totals for the owner's orders page (Addis Ababa day, UTC+3). */
export async function todaySummary(shopId: ShopId) {
  const [row] = await db
    .select({
      newCount: sql<number>`count(*) filter (where ${orders.status} = 'new')::int`,
      // Picture 3, "Today so far": every order placed today (Addis Ababa), whatever its status.
      ordersToday: sql<number>`count(*) filter (where ${orders.createdAt}
        >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')::int`,
      openCount: sql<number>`count(*) filter (where ${orders.status} in ('confirmed','out_for_delivery','ready_for_pickup'))::int`,
      deliveredToday: sql<number>`count(*) filter (where ${orders.status} = 'delivered'
        and ${orders.deliveredAt} >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')::int`,
      cashToday: sql<number>`coalesce(sum(${orders.totalSantim}) filter (where ${orders.status} = 'delivered'
        and ${orders.deliveredAt} >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'), 0)::bigint`.mapWith(
        Number,
      ),
    })
    .from(orders)
    // Only the orders these numbers can count: still open, placed today, or delivered today.
    .where(
      inShop(
        orders.shopId,
        shopId,
        sql`(${orders.status} in ('new','confirmed','out_for_delivery','ready_for_pickup')
          or ${orders.createdAt} >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'
          or (${orders.status} = 'delivered'
            and ${orders.deliveredAt} >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'))`,
      ),
    );
  return row!;
}

// ── Helpers ──────────────────────────────────────────────────

export function shopInfo(shop: Shop): msg.ShopInfo {
  return { code: shop.code, name: shop.name, pickupAddress: shop.pickupAddress };
}

export function orderInfo(
  o: Order,
  lines: Array<{ productName: string; options: string[]; qty: number }>,
): msg.OrderInfo {
  const itemsLine = lines
    .map((l) => `${l.qty} × ${l.productName}${l.options.length ? ` (${l.options.join(", ")})` : ""}`)
    .join("\n");
  return {
    id: o.id,
    publicId: o.publicId,
    number: o.number,
    status: o.status,
    fulfilment: o.fulfilment,
    totalSantim: o.totalSantim,
    buyerName: o.buyerName,
    zoneName: o.zoneName,
    address: o.address,
    itemsLine,
  };
}
