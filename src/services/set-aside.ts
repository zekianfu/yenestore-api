/**
 * Pieces put aside for an auction or for people in a group. They count in `held` like any piece an
 * order waits for, so they can't be sold twice, and in `set_aside`, so that they don't make the item
 * look busy to everyone else. Every step is one conditional UPDATE: never read first, then write.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db";
import { variantStock } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { defaultBranchId } from "./shops";

const at = (shopId: ShopId, variantId: number, branchId: number) =>
  inShop(
    variantStock.shopId,
    shopId,
    eq(variantStock.variantId, variantId),
    eq(variantStock.branchId, branchId),
  );

/** Puts pieces aside. False when there aren't enough free ones. */
export async function putAside(tx: Tx, shopId: ShopId, variantId: number, qty: number): Promise<boolean> {
  const rows = await tx
    .update(variantStock)
    .set({
      held: sql`${variantStock.held} + ${qty}`,
      setAside: sql`${variantStock.setAside} + ${qty}`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        at(shopId, variantId, await defaultBranchId(shopId, tx)),
        sql`${variantStock.onHand} - ${variantStock.held} >= ${qty}`,
      ),
    )
    .returning({ id: variantStock.variantId });
  return rows.length > 0;
}

/** Gives pieces back to the shelf. */
export async function giveBack(tx: Tx, shopId: ShopId, variantId: number, qty: number) {
  await tx
    .update(variantStock)
    .set({
      held: sql`greatest(0, ${variantStock.held} - ${qty})`,
      setAside: sql`greatest(0, ${variantStock.setAside} - ${qty})`,
      updatedAt: sql`now()`,
    })
    .where(at(shopId, variantId, await defaultBranchId(shopId, tx)));
}

/** Hands pieces over to an order: they stay held, by the order from now on. */
export async function handOver(tx: Tx, shopId: ShopId, variantId: number, qty: number): Promise<boolean> {
  const rows = await tx
    .update(variantStock)
    .set({ setAside: sql`${variantStock.setAside} - ${qty}`, updatedAt: sql`now()` })
    .where(
      and(
        at(shopId, variantId, await defaultBranchId(shopId, tx)),
        sql`${variantStock.setAside} >= ${qty} and ${variantStock.held} >= ${qty}`,
      ),
    )
    .returning({ id: variantStock.variantId });
  return rows.length > 0;
}
