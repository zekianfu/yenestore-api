/**
 * Products like a spreadsheet, on the computer: many prices, costs and stock numbers changed in
 * one go, and the shop's list taken out to Excel and brought back.
 */
import { asc, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, categories, products, variants } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { normalizeSearch } from "../lib/text";
import { buildXlsx } from "../lib/xlsx";
import { reindex } from "./find-index";
import { kindOf } from "./kinds";
import { checkProductLimit, createProduct, setStock, type VariantInput } from "./manage-catalogue";
import { stockPage } from "./money";
import { defaultBranchId, type Role, type Shop } from "./shops";

export const MAX_CHANGES = 200;
export const MAX_NEW = 100;

export interface SheetChange {
  variantId: number;
  priceSantim?: number;
  costSantim?: number | null;
  /** Undo only: the crossed-out price a mistaken price took away. */
  wasPriceSantim?: number;
  onHand?: number;
  /** The stock number the sheet showed: an order that came in meanwhile isn't overwritten. */
  onHandSeen?: number;
}

export async function productCount(shopId: ShopId): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(products)
    .where(inShop(products.shopId, shopId, isNull(products.deletedAt)));
  return r?.n ?? 0;
}

/** All of it is saved, or none of it. */
export async function saveSheet(shop: Shop, shopId: ShopId, actorId: number, changes: SheetChange[]) {
  const byId = [...changes].sort((a, b) => a.variantId - b.variantId);
  const ids = byId.map((c) => c.variantId);
  if (new Set(ids).size !== ids.length)
    throw new ApiError(422, "validation_failed", "An item is listed twice.");
  if (byId.some((c) => c.onHand !== undefined) && (await kindOf(shop.type)).mode === "ask")
    throw new ApiError(422, "validation_failed", "This shop's items aren't counted in stock.");
  const changed = await db.transaction(async (tx) => {
    // Products first, then their versions, then stock: the order the phone's editor locks them in.
    const own = await tx
      .select({ id: products.id })
      .from(products)
      .where(
        inShop(
          products.shopId,
          shopId,
          isNull(products.deletedAt),
          inArray(
            products.id,
            tx
              .select({ id: variants.productId })
              .from(variants)
              .where(inShop(variants.shopId, shopId, inArray(variants.id, ids))),
          ),
        ),
      )
      .orderBy(asc(products.id))
      .for("no key update");
    const rows = await tx
      .select({ id: variants.id, productId: variants.productId, active: variants.active })
      .from(variants)
      .where(inShop(variants.shopId, shopId, inArray(variants.id, ids)))
      .orderBy(asc(variants.id))
      .for("no key update");
    const live = new Set(own.map((p) => p.id));
    if (rows.length !== ids.length || rows.some((r) => !r.active || !live.has(r.productId)))
      throw new ApiError(404, "not_found", "One of these items is gone. Reload the page.");

    for (const c of byId) {
      const price = c.priceSantim;
      if (price === undefined && c.costSantim === undefined) continue;
      await tx
        .update(variants)
        .set({
          ...(c.costSantim === undefined ? {} : { costSantim: c.costSantim }),
          ...(price === undefined
            ? {}
            : {
                priceSantim: price,
                // A price at or over the crossed-out one is no discount any more; a lower price on
                // a discount is news to people who follow the shop, as in the phone's editor.
                wasPriceSantim:
                  c.wasPriceSantim ??
                  sql`case when ${variants.wasPriceSantim} > ${price} then ${variants.wasPriceSantim} end`,
                discountSince: sql`case when ${variants.wasPriceSantim} is null or ${variants.wasPriceSantim} <= ${price} then null
                  when ${variants.priceSantim} > ${price} then now() else ${variants.discountSince} end`,
              }),
        })
        .where(inShop(variants.shopId, shopId, eq(variants.id, c.variantId)));
    }
    const branchId = await defaultBranchId(shopId, tx);
    for (const c of byId)
      if (c.onHand !== undefined)
        await setStock(tx, shopId, branchId, {
          id: c.variantId,
          onHand: c.onHand,
          onHandSeen: c.onHandSeen,
        } as VariantInput & { id: number });
    // A phone with one of these open is told that it changed.
    await tx
      .update(products)
      .set({ updatedAt: sql`now()` })
      .where(inShop(products.shopId, shopId, inArray(products.id, [...live])));
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "product.sheet", data: { variants: ids } });
    return [...live];
  });
  await reindex(...changed);
}

/** Shows an item to buyers, or hides it. */
export async function showItem(shopId: ShopId, actorId: number, publicId: string, show: boolean) {
  const changed = await db.transaction(async (tx) => {
    const [p] = await tx
      .select({ id: products.id, status: products.status, hiddenBy: products.platformHiddenAt })
      .from(products)
      .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)))
      .for("no key update");
    if (!p) throw new ApiError(404, "not_found", "Product not found.");
    if ((p.status === "active") === show) return;
    if (show && p.hiddenBy)
      throw new ApiError(
        409,
        "conflict",
        "Yene Store hid this item after a report, so it can't be shown. To ask about it, write to Yene Store.",
      );
    if (show) await checkProductLimit(tx, shopId, p.id);
    await tx
      .update(products)
      .set({
        status: show ? "active" : "hidden",
        ...(show ? { publishedAt: sql`coalesce(${products.publishedAt}, now())` } : {}),
        updatedAt: sql`now()`,
      })
      .where(inShop(products.shopId, shopId, eq(products.id, p.id)));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: show ? "product.show" : "product.hide",
      target: publicId,
    });
    return p.id;
  });
  await reindex(changed);
}

// ── Excel ────────────────────────────────────────────────────

export interface NewItem {
  name: string;
  priceSantim: number;
  costSantim?: number | null;
  onHand: number;
  category?: string | null;
}

/**
 * Items from an Excel file that the shop doesn't have yet. Each is saved on its own as a draft
 * (photos still have to be added), so one bad row doesn't stop the rest. A name the shop already
 * has is left alone: bringing the same file in twice adds nothing twice.
 */
export async function addItems(shop: Shop, shopId: ShopId, actorId: number, items: NewItem[]) {
  const key = (s: string) => normalizeSearch(s);
  const [have, cats, kind] = await Promise.all([
    db
      .select({ name: products.name })
      .from(products)
      .where(inShop(products.shopId, shopId, isNull(products.deletedAt))),
    db
      .select({ id: categories.id, name: categories.name })
      .from(categories)
      .where(inShop(categories.shopId, shopId)),
    kindOf(shop.type),
  ]);
  const names = new Set(have.map((p) => key(p.name)));
  const categoryOf = new Map(cats.map((c) => [key(c.name), c.id]));
  const done: Array<{ name: string; state: "added" | "there" | "failed"; why?: string }> = [];
  for (const i of items) {
    if (names.has(key(i.name))) {
      done.push({ name: i.name, state: "there" });
      continue;
    }
    try {
      await createProduct(shop, shopId, actorId, {
        name: i.name,
        categoryId: categoryOf.get(key(i.category ?? "")) ?? null,
        description: null,
        facts: {},
        optionNames: [],
        variants: [
          {
            options: [],
            priceSantim: i.priceSantim,
            ...(i.costSantim === undefined ? {} : { costSantim: i.costSantim }),
            onHand: kind.mode === "ask" ? 1 : i.onHand,
          },
        ],
        photos: [],
        status: "draft",
      });
      names.add(key(i.name));
      done.push({ name: i.name, state: "added" });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      done.push({ name: i.name, state: "failed", why: err.message });
    }
  }
  return { done };
}

/** The shop's items as an Excel file: change the numbers there and bring it back. */
export async function itemsFile(shop: Shop, shopId: ShopId, role: Role) {
  const page = await stockPage(shop, shopId, role);
  const money = (santim: number) => santim / 100;
  return {
    fileName: `${shop.code}-items.xlsx`,
    data: await buildXlsx([
      {
        name: "Items",
        columns: [
          { title: "Number", width: 12, kind: "text" },
          { title: "Item", width: 38, kind: "text" },
          { title: "Options", width: 24, kind: "text" },
          { title: "Price", width: 12, kind: "money" },
          ...(page.seesProfit ? [{ title: "Costs you", width: 12, kind: "money" as const }] : []),
          { title: "In stock", width: 10, kind: "int" },
        ],
        rows: page.items.map((i) => [
          String(i.variantId),
          i.name,
          i.options.join(" · "),
          money(i.priceSantim),
          ...(page.seesProfit ? [i.costSantim == null ? null : money(i.costSantim)] : []),
          i.onHand,
        ]),
      },
    ]),
  };
}
