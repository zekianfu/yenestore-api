import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, shopMembers, shops } from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { manageLink } from "../lib/start-param";
import { hasLiveAuction } from "./auctions";
import { hasLiveGroup } from "./groups";
import { queueMessage } from "./queue";

/**
 * The owner's own pause (plan section 5: "The owner can pause their shop any time, for example
 * on holiday. Buyers then see 'Closed until …'"). The shop stays visible and takes no orders.
 * It opens again when the owner says so, or by itself at the time the owner chose.
 *
 * Only an owner's pause is touched here: a pause or closure by Yene Store or for an unpaid plan
 * (status_by 'platform' / 'billing') is never lifted from this side.
 */

/** The longest an owner can set ahead; without a date the pause lasts until they open again. */
export const MAX_PAUSE_DAYS = 90;
const MIN_AHEAD_MS = 10 * 60_000;

export interface PauseView {
  status: "setup" | "open" | "paused" | "closed";
  /** Who paused or closed it; null while open or in setup. */
  by: "owner" | "platform" | "billing" | null;
  until: Date | null;
  canPause: boolean;
  canResume: boolean;
}

function view(shop: typeof shops.$inferSelect): PauseView {
  const own = shop.status === "paused" && shop.statusBy === "owner";
  return {
    status: shop.status,
    by: shop.status === "paused" || shop.status === "closed" ? (shop.statusBy ?? null) : null,
    until: own ? shop.pausedUntil : null,
    canPause: shop.status === "open" || own,
    canResume: own,
  };
}

export async function getPause(shopId: ShopId): Promise<PauseView> {
  const [shop] = await db.select().from(shops).where(eq(shops.id, shopId));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  return view(shop);
}

function cleanUntil(until: string | null): Date | null {
  if (until === null) return null;
  const at = new Date(until);
  const bad = (message: string) => new ApiError(422, "validation_failed", message, { until: message });
  if (Number.isNaN(at.getTime())) throw bad("Choose a date.");
  if (at.getTime() < Date.now() + MIN_AHEAD_MS) throw bad("Choose a later date.");
  if (at.getTime() > Date.now() + MAX_PAUSE_DAYS * 86_400_000)
    throw bad(`Choose a date within ${MAX_PAUSE_DAYS} days. For longer, leave the date empty.`);
  return at;
}

/** Pauses an open shop, or changes the end date of the owner's own pause. */
export async function pauseShop(shopId: ShopId, actorId: number, until: string | null): Promise<PauseView> {
  const at = cleanUntil(until);
  return db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    const own = shop.status === "paused" && shop.statusBy === "owner";
    if (shop.status !== "open" && !own)
      throw new ApiError(
        409,
        "conflict",
        shop.status === "setup"
          ? "This shop isn't open yet, so there is nothing to pause."
          : "This shop is already paused or closed by Yene Store.",
      );
    // People count on a running auction or group: the owner stops those first, with a reason.
    if (!own && (await hasLiveAuction(shopId, tx)))
      throw new ApiError(
        409,
        "conflict",
        "People are bidding in your auction. Wait until it ends, or stop it first.",
      );
    if (!own && (await hasLiveGroup(shopId, tx)))
      throw new ApiError(
        409,
        "conflict",
        "People are waiting in a group to buy together. Wait until it ends, or stop it first.",
      );
    const [next] = await tx
      .update(shops)
      .set({ status: "paused", statusBy: "owner", statusNote: null, pausedUntil: at, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId))
      .returning();
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "shop.pause",
      data: { until: at?.toISOString() ?? null, ...(own ? { changed: true } : {}) },
    });
    return view(next!);
  });
}

/** Opens a shop its owner had paused. Pressing twice does nothing. */
export async function resumeShop(shopId: ShopId, actorId: number): Promise<PauseView> {
  return db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    if (shop.status === "open") return view(shop);
    if (shop.status !== "paused" || shop.statusBy !== "owner")
      throw new ApiError(
        409,
        "conflict",
        shop.statusBy === "billing"
          ? "This shop is paused because its plan has ended. It opens when your payment is confirmed."
          : "Only Yene Store can open this shop again.",
      );
    const [next] = await tx
      .update(shops)
      .set({ status: "open", statusBy: null, statusNote: null, pausedUntil: null, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId))
      .returning();
    await tx.insert(auditLog).values({ shopId, actorUserId: actorId, action: "shop.resume", data: {} });
    return view(next!);
  });
}

/**
 * Opens the shops whose owner-chosen end time has passed, and tells their owners. Safe on several
 * server copies: each shop is opened by one conditional update, checked against the database clock.
 */
export async function pauseSweep(): Promise<number> {
  const due = await db
    .select({ id: shops.id, until: shops.pausedUntil })
    .from(shops)
    .where(and(eq(shops.status, "paused"), eq(shops.statusBy, "owner"), sql`${shops.pausedUntil} <= now()`))
    .limit(200);
  let opened = 0;
  for (const { id, until } of due) {
    opened += await db.transaction(async (tx) => {
      const [shop] = await tx
        .update(shops)
        .set({ status: "open", statusBy: null, statusNote: null, pausedUntil: null, updatedAt: sql`now()` })
        .where(
          and(
            eq(shops.id, id),
            eq(shops.status, "paused"),
            eq(shops.statusBy, "owner"),
            sql`${shops.pausedUntil} <= now()`,
          ),
        )
        .returning({ id: shops.id, name: shops.name, code: shops.code });
      if (!shop) return 0; // The owner opened it, or changed the date, in between.
      await tx.insert(auditLog).values({ shopId: id, action: "shop.resume", data: { auto: true } });
      const owners = await tx
        .select({ userId: shopMembers.userId })
        .from(shopMembers)
        .where(inShop(shopMembers.shopId, trustedShopId(id), eq(shopMembers.role, "owner")));
      for (const o of owners)
        await queueMessage(tx, {
          chatId: o.userId,
          // One message per owner for each pause that ran out.
          dedupeKey: `pause${id}:reopened:${until?.toISOString() ?? ""}:${o.userId}`,
          text: both(
            `${shop.name} is open again, as you set. Buyers can order now.`,
            `እርስዎ እንዳስቀመጡት ${shop.name} እንደገና ተከፍቷል። ገዢዎች አሁን ማዘዝ ይችላሉ።`,
          ),
          buttons: [
            [
              {
                text: both("Open my orders", "ትዕዛዞቼን ክፈት"),
                url: manageLink(env.TELEGRAM_BOT_USERNAME, shop.code),
              },
            ],
          ],
        });
      return 1;
    });
  }
  return opened;
}
