/** A shop's own categories (2 Jan 2027): renaming and removing them. Making one: manage-catalogue.ts. */
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, categories, postItems, products } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { indexProducts } from "./find-index";

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });
const gone = () => new ApiError(404, "not_found", "This category isn't there any more.");

/** With how many items each has, hidden ones too. */
export async function categoryList(shopId: ShopId) {
  return db
    .select({
      id: categories.id,
      name: categories.name,
      items: sql<number>`count(${products.id})::int`,
    })
    .from(categories)
    .leftJoin(
      products,
      and(
        eq(products.shopId, categories.shopId),
        eq(products.categoryId, categories.id),
        isNull(products.deletedAt),
      ),
    )
    .where(inShop(categories.shopId, shopId))
    .groupBy(categories.id)
    .orderBy(asc(categories.sort), asc(categories.id));
}

/** The category's name is among the words its items are found by. */
async function findAgain(ids: number[]) {
  try {
    await indexProducts(ids);
  } catch (err) {
    log.warn("search: not updated after a category changed", { err });
  }
}
const itemsIn = async (shopId: ShopId, id: number) =>
  (
    await db
      .select({ id: products.id })
      .from(products)
      .where(inShop(products.shopId, shopId, eq(products.categoryId, id), isNull(products.deletedAt)))
  ).map((p) => p.id);

export async function renameCategory(shopId: ShopId, actorId: number, id: number, rawName: string) {
  const name = rawName.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) throw invalid("name", "Use 2 to 60 characters.");
  await db.transaction(async (tx) => {
    // The same lock as making one, so two can't end up with the same name.
    await tx.execute(sql`select pg_advisory_xact_lock(${shopId}, 1)`);
    const [same] = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(
        inShop(
          categories.shopId,
          shopId,
          sql`lower(${categories.name}) = lower(${name})`,
          ne(categories.id, id),
        ),
      );
    if (same) throw invalid("name", "There is already a category with this name.");
    const [done] = await tx
      .update(categories)
      .set({ name })
      .where(inShop(categories.shopId, shopId, eq(categories.id, id)))
      .returning({ id: categories.id });
    if (!done) throw gone();
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "category.rename",
      target: String(id),
      data: { name },
    });
  });
  await findAgain(await itemsIn(shopId, id));
}

/** Its items stay as they are, in another category or in none. */
export async function removeCategory(shopId: ShopId, actorId: number, id: number, moveTo: number | null) {
  if (moveTo === id) throw invalid("moveTo", "Pick a category from the list.");
  const moved = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${shopId}, 1)`);
    // Held until the end: a product being saved into it waits, and then finds it gone.
    const [cat] = await tx
      .select({ name: categories.name })
      .from(categories)
      .where(inShop(categories.shopId, shopId, eq(categories.id, id)))
      .for("update");
    if (!cat) throw gone();
    if (moveTo !== null) {
      const [to] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(inShop(categories.shopId, shopId, eq(categories.id, moveTo)));
      if (!to) throw invalid("moveTo", "Pick a category from the list.");
    }
    // Not a new version of the products: someone editing one isn't sent back. Deleted ones too,
    // because their rows stay.
    const items = await tx
      .update(products)
      .set({ categoryId: moveTo })
      .where(inShop(products.shopId, shopId, eq(products.categoryId, id)))
      .returning({ id: products.id });
    await tx
      .update(postItems)
      .set({ categoryId: moveTo })
      .where(inShop(postItems.shopId, shopId, eq(postItems.categoryId, id)));
    await tx.delete(categories).where(inShop(categories.shopId, shopId, eq(categories.id, id)));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "category.remove",
      target: String(id),
      data: { name: cat.name, items: items.length, moveTo },
    });
    return items.map((p) => p.id);
  });
  await findAgain(moved);
}
