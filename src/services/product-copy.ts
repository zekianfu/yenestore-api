/**
 * "Copy this product" (2 Jan 2027): a new, hidden product with the same words, options, prices and
 * photos. Its stock is 0, and reviews, costs and special prices stay with the first one.
 */
import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import { products, productPhotos } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { createProduct, manageProduct } from "./manage-catalogue";
import type { Shop } from "./shops";
import { keyBelongsTo, readPublicImage, savePhoto } from "./storage";
import { requireOn } from "./switches";

export async function copyProduct(shop: Shop, shopId: ShopId, actorId: number, publicId: string) {
  await requireOn("products");
  await requireOn("uploads");
  const p = await manageProduct(shopId, publicId);
  // A copy would bring back what was taken off.
  if (p.hiddenByYeneStore)
    throw new ApiError(403, "forbidden", "Yene Store hid this product, so it can't be copied.");
  const [more] = await db
    .select({
      nameAm: products.nameAm,
      findCategory: products.findCategory,
      findWords: products.findWords,
    })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId)));
  const from = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .innerJoin(products, eq(products.id, productPhotos.productId))
    .where(inShop(productPhotos.shopId, shopId, eq(products.publicId, publicId)))
    .orderBy(asc(productPhotos.sort));
  // One photo file belongs to one product (removing it there deletes the file), so each is copied.
  const photos: string[] = [];
  let missing = 0;
  for (const { url } of from) {
    const bytes = keyBelongsTo(url, shopId, "product") ? await readPublicImage(url) : null;
    if (bytes) photos.push(await savePhoto(shopId, bytes, url));
    else missing++;
  }
  const made = await createProduct(
    shop,
    shopId,
    actorId,
    {
      name: p.name,
      categoryId: p.categoryId,
      description: p.description,
      facts: p.facts,
      optionNames: p.optionNames,
      priceUnit: p.priceUnit as "item" | "day" | "month",
      variants: p.variants.map((v) => ({
        options: v.options,
        priceSantim: v.priceSantim,
        wasPriceSantim: v.wasPriceSantim,
        onHand: 0,
      })),
      photos,
      status: "hidden",
    },
    {
      known: new Set(photos),
      then: async (tx, id) => {
        await tx.update(products).set(more!).where(eq(products.id, id));
      },
    },
  );
  return { publicId: made.publicId, missing };
}
