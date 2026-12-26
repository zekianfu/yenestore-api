import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, buyerBlocks, orders } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { lockShopBlocks, REFUSALS } from "./orders";

/**
 * A shop's own buyer blocks (plan section 7): "The shop can … block a buyer. After 3 refusals at
 * the same shop, the buyer is blocked there automatically." Here the shop's owner and managers see
 * those blocks, lift one, and block the buyer of an order themselves.
 *
 * Only rows of this shop are ever read or changed. A block by Yene Store on all shops
 * (shop_id null) is not shown here and can't be lifted from here.
 */

const sameBuyer = (userId: number, phone: string | null) =>
  phone ? or(eq(buyerBlocks.userId, userId), eq(buyerBlocks.phone, phone)) : eq(buyerBlocks.userId, userId);

export async function listShopBlocks(shopId: ShopId) {
  // The buyer's orders at this shop, matched the way a block is: by account or by phone.
  const theirs = sql`o.shop_id = ${shopId} and (o.buyer_id = ${buyerBlocks.userId} or (o.phone <> '' and o.phone = ${buyerBlocks.phone}))`;
  const rows = await db
    .select({
      id: buyerBlocks.id,
      reason: buyerBlocks.reason,
      phone: buyerBlocks.phone,
      createdAt: buyerBlocks.createdAt,
      // The name and number the shop already has from the buyer's orders, never more.
      name: sql<
        string | null
      >`(select o.buyer_name from orders o where ${theirs} order by o.id desc limit 1)`,
      orders: sql<number>`(select count(*)::int from orders o where ${theirs})`,
      refused: sql<number>`(select count(*)::int from orders o where ${theirs} and o.status = 'cancelled' and ${inArray(sql`o.cancel_reason`, [...REFUSALS])})`,
    })
    .from(buyerBlocks)
    .where(eq(buyerBlocks.shopId, shopId))
    .orderBy(desc(buyerBlocks.id))
    .limit(200);
  return {
    blocks: rows.map((r) => ({
      ...r,
      // "refusals": blocked automatically after 3 refused orders. Anything else: by the shop.
      reason: r.reason === "refusals" ? ("refusals" as const) : ("shop" as const),
    })),
  };
}

/** The shop's block on an order's buyer, if there is one (shown on the order page). */
export async function orderBuyerBlock(shopId: ShopId, number: number): Promise<number | null> {
  const [order] = await db
    .select({ buyerId: orders.buyerId, phone: orders.phone })
    .from(orders)
    .where(inShop(orders.shopId, shopId, eq(orders.number, number)));
  if (!order) return null;
  const [block] = await db
    .select({ id: buyerBlocks.id })
    .from(buyerBlocks)
    .where(and(eq(buyerBlocks.shopId, shopId), sameBuyer(order.buyerId, order.phone)))
    .limit(1);
  return block?.id ?? null;
}

/** Blocks the buyer of one of the shop's orders, by account and phone. Twice does nothing. */
export async function blockOrderBuyer(
  shopId: ShopId,
  actorId: number,
  number: number,
): Promise<{ blockId: number }> {
  return db.transaction(async (tx) => {
    // The order row is locked so two taps on it make one block; the shop's block lock covers a
    // block from another order of the same buyer, or a third refusal landing there now.
    const [order] = await tx
      .select({ id: orders.id, buyerId: orders.buyerId, phone: orders.phone })
      .from(orders)
      .where(inShop(orders.shopId, shopId, eq(orders.number, number)))
      .for("update");
    if (!order) throw new ApiError(404, "not_found", "Order not found.");
    await lockShopBlocks(tx, shopId);
    const [existing] = await tx
      .select({ id: buyerBlocks.id })
      .from(buyerBlocks)
      .where(and(eq(buyerBlocks.shopId, shopId), sameBuyer(order.buyerId, order.phone || null)))
      .limit(1);
    if (existing) return { blockId: existing.id };
    const [made] = await tx
      .insert(buyerBlocks)
      .values({
        shopId,
        userId: order.buyerId,
        phone: order.phone || null,
        reason: "shop",
        createdBy: actorId,
      })
      .returning({ id: buyerBlocks.id });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "shop.block",
      data: { blockId: made!.id, orderNumber: number, buyerId: order.buyerId },
    });
    return { blockId: made!.id };
  });
}

/** Lifts one of the shop's own blocks. The buyer can order again; a new refusal can block again. */
export async function removeShopBlock(shopId: ShopId, actorId: number, blockId: number) {
  await db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(buyerBlocks)
      .where(and(eq(buyerBlocks.id, blockId), eq(buyerBlocks.shopId, shopId)))
      .returning({ userId: buyerBlocks.userId, reason: buyerBlocks.reason });
    if (!gone) throw new ApiError(404, "not_found", "This block was already removed.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "shop.block_remove",
      data: { blockId, buyerId: gone.userId, reason: gone.reason },
    });
  });
  return listShopBlocks(shopId);
}
