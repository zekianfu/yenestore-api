/**
 * Saved items (2 Jan 2027, design-renders-2027-01-01-search/4-buy.png): the heart on an item.
 *
 * What it cost when it was saved is kept, so the Saved page can say how much cheaper it is now.
 * "Tell me when it's back" sends one message when a sold-out item is in stock again, then it is off.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { products, savedItems, shops, variants, variantStock } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { productLink } from "../lib/start-param";
import { productCards } from "./marketplace";
import { queueMessage } from "./queue";
import { isOn, requireOn } from "./switches";

export const MAX_SAVED = 300;

const freeOf = sql`coalesce((select sum(s.on_hand - s.held) from ${variantStock} s
  join ${variants} v on v.shop_id = s.shop_id and v.id = s.variant_id
  where v.shop_id = ${savedItems.shopId} and v.product_id = ${savedItems.productId} and v.active), 0)`;

async function visible(shopId: ShopId, publicId: string) {
  const [p] = await db
    .select({ id: products.id })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), eq(products.status, "active")));
  if (!p) throw new ApiError(404, "not_found", "Product not found.");
  return p.id;
}

/** Saving twice keeps the first time and price. */
export async function saveItem(userId: number, shopId: ShopId, publicId: string) {
  await requireOn("saved");
  const productId = await visible(shopId, publicId);
  const [card] = await productCards(eq(products.id, productId), [desc(products.id)], 1, false, true);
  if (!card) throw new ApiError(404, "not_found", "Product not found.");
  await db.transaction(async (tx) => {
    // One person's saves one at a time, so the limit holds.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:saved:" + userId}))`);
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(savedItems)
      .where(eq(savedItems.userId, userId));
    if (n!.n >= MAX_SAVED)
      throw new ApiError(409, "conflict", `At most ${MAX_SAVED} saved items. Take one off first.`);
    await tx
      .insert(savedItems)
      .values({ userId, shopId, productId, priceSantim: card.priceFrom })
      .onConflictDoNothing();
  });
}

/** Works with the switch off too, and for an item no longer sold. */
export async function unsaveItem(userId: number, shopId: ShopId, publicId: string) {
  await db.delete(savedItems).where(
    and(
      eq(savedItems.userId, userId),
      eq(savedItems.shopId, shopId),
      sql`${savedItems.productId} in (select id from ${products}
          where shop_id = ${shopId} and public_id = ${publicId})`,
    ),
  );
}

/** "Tell me when it's back" for a saved item. */
export async function wantBack(userId: number, shopId: ShopId, publicId: string, on: boolean) {
  if (on) await requireOn("saved");
  const productId = await visible(shopId, publicId);
  const done = await db
    .update(savedItems)
    .set({ wantBack: on })
    .where(
      and(eq(savedItems.userId, userId), eq(savedItems.shopId, shopId), eq(savedItems.productId, productId)),
    )
    .returning({ id: savedItems.productId });
  if (!done.length) throw new ApiError(404, "not_found", "Save the item first.");
}

/** Which items have a full heart, as "shop code/item". */
export async function savedKeys(userId: number) {
  if (!(await isOn("saved"))) return { on: false, saved: [] as string[] };
  const rows = await db
    .select({ code: shops.code, id: products.publicId })
    .from(savedItems)
    .innerJoin(products, eq(products.id, savedItems.productId))
    .innerJoin(shops, eq(shops.id, savedItems.shopId))
    .where(eq(savedItems.userId, userId));
  return { on: true, saved: rows.map((r) => `${r.code}/${r.id}`) };
}

export async function savedList(userId: number) {
  if (!(await isOn("saved"))) return { on: false, items: [] };
  const rows = await db
    .select({
      productId: savedItems.productId,
      publicId: products.publicId,
      shop: shops.code,
      was: savedItems.priceSantim,
      wantBack: savedItems.wantBack,
      free: sql<number>`${freeOf}::int`,
      /** The version to put in the cart, when there is only one to choose. */
      only: sql<{ id: number; options: string[] } | null>`(select case when count(*) = 1
        then jsonb_build_object('id', min(v.id), 'options', (array_agg(v.options))[1]) end
        from ${variants} v where v.shop_id = ${savedItems.shopId}
        and v.product_id = ${savedItems.productId} and v.active)`,
    })
    .from(savedItems)
    .innerJoin(products, eq(products.id, savedItems.productId))
    .innerJoin(shops, eq(shops.id, savedItems.shopId))
    .where(eq(savedItems.userId, userId))
    .orderBy(desc(savedItems.createdAt), desc(savedItems.productId));
  if (!rows.length) return { on: true, items: [] };
  const cards = await productCards(
    inArray(
      products.id,
      rows.map((r) => r.productId),
    ),
    [desc(products.id)],
    MAX_SAVED,
    false,
    true,
  );
  const byKey = new Map(cards.map((c) => [`${c.shop.code}/${c.publicId}`, c]));
  return {
    on: true,
    // An item that is hidden or whose shop closed is left out until it is sold again.
    items: rows.flatMap((r) => {
      const card = byKey.get(`${r.shop}/${r.publicId}`);
      if (!card) return [];
      return [
        {
          ...card,
          wasSantim: r.was,
          // Exact stock stays the shop's business, as on the item page.
          left: r.free <= 0 ? 0 : r.free <= 3 ? r.free : null,
          only: r.only,
          wantBack: r.wantBack,
        },
      ];
    }),
  };
}

/** Sold-out saved items that are in stock again: each person who asked is told once. */
export async function savedSweep() {
  if (!(await isOn("saved"))) return;
  const due = await db
    .select({ userId: savedItems.userId, productId: savedItems.productId })
    .from(savedItems)
    .innerJoin(products, eq(products.id, savedItems.productId))
    .innerJoin(shops, eq(shops.id, savedItems.shopId))
    .where(
      and(savedItems.wantBack, eq(products.status, "active"), eq(shops.status, "open"), sql`${freeOf} > 0`),
    )
    .limit(200);
  for (const d of due)
    await db.transaction(async (tx) => {
      const [row] = await tx
        .update(savedItems)
        .set({ wantBack: false })
        .where(
          and(eq(savedItems.userId, d.userId), eq(savedItems.productId, d.productId), savedItems.wantBack),
        )
        .returning({ shopId: savedItems.shopId });
      if (!row) return;
      const [p] = await tx
        .select({ name: products.name, publicId: products.publicId, code: shops.code, shop: shops.name })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(eq(products.id, d.productId));
      await queueMessage(tx, {
        chatId: d.userId,
        text: both(`It's back: ${p!.name}\n${p!.shop}`, `ተመልሶ መጥቷል፦ ${p!.name}\n${p!.shop}`),
        buttons: [
          [
            {
              text: both("See the item", "ዕቃውን ይመልከቱ"),
              url: productLink(env.TELEGRAM_BOT_USERNAME, p!.code, p!.publicId),
            },
          ],
        ],
      });
    });
}
