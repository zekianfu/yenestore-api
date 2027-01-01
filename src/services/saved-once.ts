/**
 * Pressing Save again after a lost answer: the phone sends the same key with the same form, and the
 * second time nothing is written. Keys are kept two days (jobs/cleanup.ts).
 */
import { eq } from "drizzle-orm";
import type { Tx } from "../db";
import { savedKeys } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";

/** What the first save made, or null when this is the first. A second save waits for the first. */
export async function savedBefore(
  tx: Tx,
  shopId: ShopId,
  key: string | undefined,
): Promise<{ id: number | null } | null> {
  if (!key) return null;
  const mine = await tx
    .insert(savedKeys)
    .values({ shopId, key })
    .onConflictDoNothing()
    .returning({ key: savedKeys.key });
  if (mine.length) return null;
  const [was] = await tx
    .select({ id: savedKeys.madeId })
    .from(savedKeys)
    .where(inShop(savedKeys.shopId, shopId, eq(savedKeys.key, key)));
  return { id: was?.id ?? null };
}

/** Remembers what was made, so the second answer is the same as the first. */
export async function keepSaved(tx: Tx, shopId: ShopId, key: string | undefined, madeId: number) {
  if (!key) return;
  await tx
    .update(savedKeys)
    .set({ madeId })
    .where(inShop(savedKeys.shopId, shopId, eq(savedKeys.key, key)));
}
