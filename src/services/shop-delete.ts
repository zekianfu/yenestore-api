import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, type Tx } from "../db";
import {
  ads,
  applications,
  auditLog,
  branches,
  creditPeople,
  discountCodes,
  entryRepeats,
  orders,
  payments,
  platformSettings,
  products,
  reports,
  requests,
  shopCodes,
  shopFollowState,
  shopFollows,
  shopInvites,
  shopMembers,
  shopPages,
  shopPosts,
  shops,
  verifyRequests,
} from "../db/schema";
import { inShop, trustedShopId } from "../db/scope";
import { isLockConflict } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { dropShopChannels } from "./channels";
import { dropShopLooks } from "./photo-search";
import { dropShopPosts } from "./posts";
import { lockAdsView } from "./ads";
import { changeStatus } from "./orders";
import { leaveDeals } from "./deals";
import { shopLeavesEarn } from "./earn";
import { closeShopProblems } from "./order-problems";
import { refuseOwnShop } from "./own-shop";
import { ADS_HIDDEN_KEY } from "./switches";
import { dropShopQuestions } from "./questions";
import { queueMessage } from "./queue";

/**
 * Yene Store deletes a shop, or one product of any shop (owner, 27 Dec). Only the super admin.
 *
 * A deleted shop is gone for good, but its records stay: past orders, payments and receipts keep
 * pointing at it, shown as "Deleted shop". Its name, logo, settings, team, followers, posts and
 * products are wiped; its link and old links are freed for a new shop. Orders still in progress are
 * cancelled and each buyer is told (cash on delivery: nothing to refund). Receipts not yet checked
 * go to Refunds for staff to decide; running or booked ads stop; confirmed plan or ad time is not
 * refunded automatically, as when staff stop an ad.
 */

export const DELETED_SHOP_NAME = "Deleted shop";
const OPEN_ORDERS = ["new", "confirmed", "out_for_delivery", "ready_for_pickup"] as const;

/** Shop names compared as people type them: case, outer and repeated spaces ignored. */
const sameName = (a: string, b: string) => {
  const n = (s: string) => s.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return n(a) === n(b);
};

function cleanReason(note: string) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason for the owner.", { note: "Needed" });
  return reason;
}

/**
 * Stops the shop's ads (or one product's), inside the caller's transaction. Waiting ads are
 * refused; booked or running ones end now. Confirmed time isn't given back (as with stopping an
 * ad); their receipts not yet checked are moved to Refunds by the caller.
 */
async function endAds(tx: Tx, shopId: number, staffId: number, reason: string, productId?: number) {
  await lockAdsView(tx);
  const mine =
    productId === undefined
      ? eq(ads.shopId, shopId)
      : and(eq(ads.shopId, shopId), eq(ads.productId, productId));
  const refused = await tx
    .update(ads)
    .set({
      status: "rejected",
      note: reason,
      decidedBy: staffId,
      decidedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(and(mine, eq(ads.status, "waiting")))
    .returning({ id: ads.id });
  const stopped = await tx
    .update(ads)
    .set({
      status: "stopped",
      note: reason,
      startsAt: sql`least(${ads.startsAt}, now())`,
      endsAt: sql`least(${ads.endsAt}, now())`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        mine,
        eq(ads.status, "approved"),
        or(
          sql`${ads.endsAt} > now()`,
          isNull(ads.endsAt),
          // Not yet told it ended: a whole shop's team is gone, so nobody would be told; and while
          // ads are switched off, one still running when they went off is owed time (switches.ts),
          // so it would come back to life when they return.
          and(
            isNull(ads.endToldAt),
            productId === undefined
              ? sql`true`
              : sql`exists (select 1 from ${platformSettings} where ${platformSettings.key} = ${ADS_HIDDEN_KEY}
                  and ${ads.endsAt} > (${platformSettings.value} #>> '{}')::timestamptz)`,
          ),
        ),
      ),
    )
    .returning({ id: ads.id, startsAt: ads.startsAt, endsAt: ads.endsAt });
  for (const s of stopped)
    await tx
      .update(payments)
      .set({ coveredFrom: s.startsAt, coveredUntil: s.endsAt, updatedAt: sql`now()` })
      .where(and(eq(payments.adId, s.id), eq(payments.status, "confirmed")));
  return { refused: refused.map((r) => r.id), stopped: stopped.length };
}

/** Receipts not yet checked go to Refunds, for staff to send back or reject by hand. */
async function waitingToRefund(tx: Tx, rows: { id: number }[], staffId: number, reason: string) {
  if (rows.length === 0) return 0;
  const moved = await tx
    .update(payments)
    .set({
      status: "to_refund",
      decidedBy: staffId,
      decidedAt: sql`now()`,
      note: reason,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        inArray(
          payments.id,
          rows.map((r) => r.id),
        ),
        eq(payments.status, "waiting"),
      ),
    )
    .returning({ id: payments.id });
  return moved.length;
}

/** Two changes that waited for each other: Postgres cancelled this one, so ask to try again. */
async function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isLockConflict(err))
      throw new ApiError(409, "conflict", "Something else changed this shop at the same moment. Try again.");
    throw err;
  }
}

export async function deleteShop(id: number, actorId: number, confirmName: string, note: string) {
  const reason = cleanReason(note);
  return oneAtATime(() =>
    db.transaction(async (tx) => {
      // Placing an order reads this row FOR SHARE and checks it is open, so no order slips in.
      const [shop] = await tx.select().from(shops).where(eq(shops.id, id)).for("update");
      if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
      if (shop.deletedAt) throw new ApiError(409, "conflict", "This shop was already deleted.");
      if (!sameName(confirmName, shop.name))
        throw new ApiError(422, "validation_failed", "Type the shop's name exactly to delete it.", {
          confirmName: "Doesn't match",
        });
      await refuseOwnShop(
        tx,
        shop.id,
        actorId,
        "Another staff member must delete a shop you work or worked for.",
      );
      const shopId = trustedShopId(shop.id);
      // Its new code: deleted-<id>, unless an old shop already took that (codes were free before).
      let gone = `deleted-${shop.id}`;
      for (let n = 2; ; n++) {
        const [taken] = await tx
          .select({ id: shopCodes.shopId })
          .from(shopCodes)
          .where(eq(shopCodes.code, gone));
        if (!taken || taken.id === shop.id) break;
        gone = `deleted-${shop.id}-${n}`;
      }
      const team = await tx
        .select({ userId: shopMembers.userId, role: shopMembers.role })
        .from(shopMembers)
        .where(inShop(shopMembers.shopId, shopId))
        .orderBy(shopMembers.userId);

      // 1. Orders in progress: cancelled, and each buyer told why.
      const open = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(inShop(orders.shopId, shopId, inArray(orders.status, [...OPEN_ORDERS])))
        .orderBy(orders.id)
        .for("update");
      // The buyer's "View order" button must use the code the shop keeps after this.
      const leaving = { ...shop, code: gone };
      for (const o of open)
        await changeStatus(
          leaving,
          shopId,
          o.id,
          "cancelled",
          { kind: "platform", userId: actorId },
          { reason: "shop_deleted" },
          tx,
        );

      // 2. Money: ads end, receipts not yet checked go to Refunds.
      const adsEnded = await endAds(tx, shop.id, actorId, reason);
      const waiting = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.status, "waiting"),
            or(
              eq(payments.shopId, shop.id),
              inArray(
                payments.applicationId,
                tx.select({ id: applications.id }).from(applications).where(eq(applications.shopId, shop.id)),
              ),
            ),
          ),
        )
        .for("update");
      const refunds = await waitingToRefund(tx, waiting, actorId, reason);
      await leaveDeals(tx, shop.id, actorId, reason);
      await shopLeavesEarn(tx, shop.id);

      // 3. Things still waiting on the shop are closed.
      await tx
        .update(requests)
        .set({ status: "handled", handledAt: sql`now()`, handledBy: actorId })
        .where(inShop(requests.shopId, shopId, eq(requests.status, "new")));
      await tx
        .update(reports)
        .set({
          status: "closed",
          outcome: "Shop deleted by Yene Store.",
          closedBy: actorId,
          closedAt: sql`now()`,
        })
        .where(and(eq(reports.shopId, shop.id), eq(reports.status, "open")));
      await tx
        .update(verifyRequests)
        .set({ status: "declined", decidedAt: sql`now()`, decidedBy: actorId, decisionNote: "Shop deleted." })
        .where(and(eq(verifyRequests.shopId, shop.id), eq(verifyRequests.status, "pending")));

      // 4. The owner hears it before the team is removed.
      const owners = await tx
        .select({ userId: shopMembers.userId })
        .from(shopMembers)
        .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.role, "owner")));
      for (const o of owners)
        await queueMessage(tx, {
          chatId: o.userId,
          dedupeKey: `shop${shop.id}:deleted:${o.userId}`,
          text: both(
            `Yene Store has deleted your shop ${shop.name}.\n\nReason: ${reason}\n\n` +
              `Orders still in progress were cancelled and the buyers were told. For questions, open ☰ → Help in the app.`,
            `የኔ ስቶር ሱቅዎን ${shop.name} ሰርዞታል።\n\nምክንያት፦ ${reason}\n\n` +
              `በሂደት ላይ የነበሩ ትዕዛዞች ተሰርዘዋል፤ ገዢዎቹም ተነግሯቸዋል። ጥያቄ ካለዎት በመተግበሪያው ውስጥ ☰ → እገዛ ይክፈቱ።`,
          ),
        });

      // 5. Wiped: team, invites, followers, posts, products, links. Products stay as rows (hidden and
      // deleted) because past orders point at them and show their photos.
      await tx.delete(shopInvites).where(inShop(shopInvites.shopId, shopId));
      await tx.delete(shopMembers).where(inShop(shopMembers.shopId, shopId));
      await tx.delete(shopFollows).where(inShop(shopFollows.shopId, shopId));
      await dropShopQuestions(tx, shop.id);
      await closeShopProblems(tx, shop.id, actorId);
      await tx.delete(shopFollowState).where(inShop(shopFollowState.shopId, shopId));
      await tx.delete(shopPosts).where(inShop(shopPosts.shopId, shopId));
      await dropShopChannels(tx, shopId);
      await dropShopPosts(tx, shopId);
      await dropShopLooks(tx, shopId);
      await tx.delete(shopPages).where(eq(shopPages.shopId, shop.id));
      await tx
        .update(discountCodes)
        .set({ active: false, removedAt: sql`coalesce(${discountCodes.removedAt}, now())` })
        .where(inShop(discountCodes.shopId, shopId));
      // Its own books stay, without the names and phones of the people in its credit book.
      await tx
        .update(creditPeople)
        .set({ name: "Deleted", phone: null })
        .where(inShop(creditPeople.shopId, shopId));
      await tx
        .update(entryRepeats)
        .set({ stoppedAt: sql`now()` })
        .where(inShop(entryRepeats.shopId, shopId, isNull(entryRepeats.stoppedAt)));
      await tx.update(branches).set({ address: null }).where(inShop(branches.shopId, shopId));
      await tx.delete(shopCodes).where(eq(shopCodes.shopId, shop.id));
      // Buyers still open their past orders through it (routes find shops by their codes).
      await tx.insert(shopCodes).values({ code: gone, shopId });
      await tx
        .update(products)
        .set({ status: "hidden", deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(inShop(products.shopId, shopId, isNull(products.deletedAt)));
      await tx
        .update(shops)
        .set({
          // No shop can choose a code starting with deleted- (isValidShopCode), so it never clashes.
          code: gone,
          name: DELETED_SHOP_NAME,
          logoUrl: null,
          welcomeText: null,
          phone: null,
          city: null,
          area: null,
          pickupAddress: null,
          pickupHours: null,
          hoursText: null,
          policyText: null,
          deliveryTimeText: null,
          status: "closed",
          statusBy: "platform",
          statusNote: reason,
          pausedUntil: null,
          searchListed: false,
          verifiedAt: null,
          verifyWarnedAt: null,
          deletedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(eq(shops.id, shop.id));

      await tx.insert(auditLog).values({
        shopId: shop.id,
        actorUserId: actorId,
        action: "platform.shop_delete",
        data: {
          note: reason,
          from: shop.status,
          name: shop.name,
          code: shop.code,
          ordersCancelled: open.length,
          adsRefused: adsEnded.refused.length,
          adsStopped: adsEnded.stopped,
          receiptsToRefund: refunds,
          team,
        },
      });
      return { ordersCancelled: open.length, receiptsToRefund: refunds, adsStopped: adsEnded.stopped };
    }),
  );
}

/**
 * The super admin deletes one product of any shop: as when the owner deletes it (gone for buyers,
 * kept for past orders), and its ads end. The owner is told why.
 */
export async function platformDeleteProduct(id: number, publicId: string, actorId: number, note: string) {
  const reason = cleanReason(note);
  await oneAtATime(() =>
    db.transaction(async (tx) => {
      // FOR SHARE: a shop delete running at the same time waits, or this waits for it.
      const [shop] = await tx
        .select({ id: shops.id, name: shops.name, deletedAt: shops.deletedAt })
        .from(shops)
        .where(eq(shops.id, id))
        .for("share");
      if (!shop || shop.deletedAt) throw new ApiError(404, "not_found", "Shop not found.");
      await refuseOwnShop(
        tx,
        shop.id,
        actorId,
        "Another staff member must delete products of a shop you work or worked for.",
      );
      const shopId = trustedShopId(shop.id);
      const [p] = await tx
        .select({ id: products.id, name: products.name, status: products.status })
        .from(products)
        .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)))
        .for("update");
      if (!p) throw new ApiError(404, "not_found", "Product not found.");
      const adsEnded = await endAds(tx, shop.id, actorId, reason, p.id);
      const waiting =
        adsEnded.refused.length === 0
          ? []
          : await tx
              .select({ id: payments.id })
              .from(payments)
              .where(and(inArray(payments.adId, adsEnded.refused), eq(payments.status, "waiting")))
              .for("update");
      const refunds = await waitingToRefund(tx, waiting, actorId, reason);
      await leaveDeals(tx, shop.id, actorId, reason, p.id);
      await tx
        .update(requests)
        .set({ status: "handled", handledAt: sql`now()`, handledBy: actorId })
        .where(inShop(requests.shopId, shopId, eq(requests.productId, p.id), eq(requests.status, "new")));
      await tx
        .update(reports)
        .set({
          status: "closed",
          outcome: "Product deleted by Yene Store.",
          closedBy: actorId,
          closedAt: sql`now()`,
        })
        .where(and(eq(reports.shopId, shop.id), eq(reports.productId, p.id), eq(reports.status, "open")));
      await tx
        .update(products)
        .set({ status: "hidden", deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(products.id, p.id));
      await tx.insert(auditLog).values({
        shopId: shop.id,
        actorUserId: actorId,
        action: "platform.product_delete",
        target: publicId,
        data: {
          note: reason,
          name: p.name,
          wasShown: p.status === "active",
          adsStopped: adsEnded.stopped,
          receiptsToRefund: refunds,
        },
      });
      const owners = await tx
        .select({ userId: shopMembers.userId })
        .from(shopMembers)
        .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.role, "owner")));
      for (const o of owners)
        await queueMessage(tx, {
          chatId: o.userId,
          dedupeKey: `product${p.id}:platform_delete:${o.userId}`,
          text: both(
            `Yene Store has deleted "${p.name}" from ${shop.name}.\n\nReason: ${reason}`,
            `የኔ ስቶር "${p.name}"ን ከ${shop.name} ሰርዞታል።\n\nምክንያት፦ ${reason}`,
          ),
        });
    }),
  );
}
