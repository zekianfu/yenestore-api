import { and, eq, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * Shop separation in code (plan section 9). A `ShopId` can only be made here, by resolving a
 * shop from its code or by a role check. Every service function that touches shop-owned rows
 * takes a `ShopId` and filters with `inShop`, so a plain number from a request can never be
 * used to reach another shop's rows by mistake. The database checks the same thing again with
 * (shop_id, id) foreign keys (see schema).
 */
declare const shopIdBrand: unique symbol;
export type ShopId = number & { readonly [shopIdBrand]: true };

/** Only for ids read from the database (a resolved shop row or a membership). */
export function trustedShopId(id: number): ShopId {
  return id as ShopId;
}

/** `shop_id = $shop AND …` for any shop-owned table. */
export function inShop(column: PgColumn, shop: ShopId, ...more: (SQL | undefined)[]): SQL {
  return and(eq(column, shop), ...more)!;
}
