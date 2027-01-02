/**
 * Deleting an account (26 December, owner's decision "remove the person, keep the records").
 *
 * What goes: name, username, phone, saved address, language, item alerts, sign-up requests (with
 * their papers), team places, and every bot message still waiting to be sent to them. Their past
 * orders stay in the shops' books but show "Deleted user" with no phone, address, map pin or note;
 * their reviews stay as "Deleted user". Bot messages already sent can't be taken back from
 * Telegram, but their text is cleared here.
 *
 * Refused while they own a shop, work for Yene Store, or have an order still in progress.
 *
 * Kept on purpose: shop and platform blocks (so deleting can't be used to get round a block), and
 * the reports they sent (staff records). The Telegram account id stays as the row's key: if they
 * open Yene Store again they start fresh, and orders and reviews from before are not shown as
 * theirs (users.forgotten_at).
 */
import { forgetMember, owesGroup } from "./groups";
import { forgetBidder, owesAuction } from "./auctions";
import { forgetInBans } from "./bans";
import { forgetDeposit, hasDeposit } from "./deposit-wallet";
import { forgetInEarn } from "./earn";
import { forgetPoster } from "./posts";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import {
  adSeen,
  adTaps,
  applications,
  auditLog,
  interestEvents,
  interestHides,
  computerLogins,
  dealReminders,
  savedItems,
  itemAlerts,
  jobs,
  orders,
  outbox,
  payments,
  platformStaff,
  channelConnects,
  channelVisits,
  shopFollows,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { forgetId } from "./id-check";
import { forgetProblems } from "./order-problems";
import { forgetQuestions } from "./questions";
import { forgetReviewPhotos } from "./reviews";
import { deleteObjects, deletePapers } from "./storage";
import { forgetThings } from "./things";

export const DELETED_NAME = "Deleted user";

/** A buyer's own pages show only orders made after they last deleted their account. */
export const sinceForgotten = (buyerId: number) =>
  sql`${orders.createdAt} > coalesce((select forgotten_at from ${users} where id = ${buyerId}), '-infinity'::timestamptz)`;
const IN_PROGRESS = ["new", "confirmed", "out_for_delivery", "ready_for_pickup"] as const;

export async function deleteAccount(userId: number): Promise<void> {
  const { papers, photos } = await db.transaction(async (tx) => {
    // "No key update": still waits for a checkout or team join of theirs, but not for rows that
    // merely point at them (blocks, reviews, payments), which would deadlock with a full lock.
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("no key update");
    if (!u) throw new ApiError(404, "not_found", "Account not found.");
    // Their sign-up requests first: an approval landing now waits for this, and then finds no
    // request (or this waits for it, and then sees the shop it made).
    await tx
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.userId, userId))
      .for("update");

    const [staff] = await tx.select().from(platformStaff).where(eq(platformStaff.userId, userId));
    if (staff)
      throw new ApiError(
        409,
        "conflict",
        "You work for Yene Store. Ask a super admin to take you off the staff first.",
      );
    // A closed shop's owner may go; the shop's records stay.
    const [owner] = await tx
      .select({ shopId: shopMembers.shopId })
      .from(shopMembers)
      .innerJoin(shops, eq(shops.id, shopMembers.shopId))
      .where(and(eq(shopMembers.userId, userId), eq(shopMembers.role, "owner"), ne(shops.status, "closed")))
      .limit(1);
    if (owner)
      throw new ApiError(
        409,
        "conflict",
        "You own a shop on Yene Store. Ask Yene Store to close it first, then you can delete your account.",
      );
    const [shopBusy] = await tx
      .select({ id: orders.id })
      .from(orders)
      .innerJoin(
        shopMembers,
        and(
          eq(shopMembers.shopId, orders.shopId),
          eq(shopMembers.userId, userId),
          eq(shopMembers.role, "owner"),
        ),
      )
      .where(inArray(orders.status, [...IN_PROGRESS]))
      .limit(1);
    if (shopBusy)
      throw new ApiError(
        409,
        "conflict",
        "Your closed shop still has orders in progress. Finish or cancel them first, then you can delete your account.",
      );
    const [active] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.buyerId, userId), inArray(orders.status, [...IN_PROGRESS])))
      .limit(1);
    if (active)
      throw new ApiError(
        409,
        "conflict",
        "You have an order in progress. You can delete your account once it is finished or cancelled.",
      );
    const [reviewing] = await tx
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.userId, userId), inArray(applications.status, ["submitted", "needs_info"])))
      .limit(1);
    if (reviewing)
      throw new ApiError(
        409,
        "conflict",
        "Your shop request is still being reviewed. You can delete your account once it is decided.",
      );
    // Money still moving (an opening fee being checked or being paid back) needs their details.
    const [unsettled] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.submittedBy, userId), inArray(payments.status, ["waiting", "to_refund"])))
      .limit(1);
    if (unsettled)
      throw new ApiError(
        409,
        "conflict",
        "A payment of yours is still being checked or paid back. You can delete your account once it is settled.",
      );

    // Others count on the highest bid, and a win is a promise to buy.
    if (await owesAuction(userId, tx))
      throw new ApiError(
        409,
        "conflict",
        "You have a bid in an auction that is still running, or won one. You can delete your account once that is finished.",
      );
    if (await hasDeposit(userId, tx))
      throw new ApiError(
        409,
        "conflict",
        "Your deposit is still with us. Ask for it back in My deposit first, then you can delete your account.",
      );
    if (await owesGroup(userId, tx))
      throw new ApiError(
        409,
        "conflict",
        "You have an order in progress. You can delete your account once it is finished or cancelled.",
      );

    // Sign-up requests. A decided one stays as a record without anything personal: a declined one
    // keeps the 30-day wait before applying again, an approved one is the closed shop's history,
    // and one with a fee payment is pointed at by that money record. Unpaid drafts are deleted.
    const apps = await tx.select().from(applications).where(eq(applications.userId, userId));
    const paid = new Set(
      apps.length === 0
        ? []
        : (
            await tx
              .select({ id: payments.applicationId })
              .from(payments)
              .where(
                inArray(
                  payments.applicationId,
                  apps.map((a) => a.id),
                ),
              )
          ).map((p) => p.id),
    );
    const files: string[] = [];
    const drop = apps.filter((a) => a.status === "draft" && !paid.has(a.id));
    const keep = apps.filter((a) => !drop.includes(a));
    for (const a of drop)
      files.push(...[a.proofKey, a.shopPhotoKey, a.feeReceiptKey].filter((k): k is string => !!k));
    // An approved shop's front photo is the shop's; everything else on a kept request is theirs.
    for (const a of keep)
      files.push(
        ...[a.proofKey, a.status === "approved" ? null : a.shopPhotoKey, a.feeReceiptKey].filter(
          (k): k is string => !!k,
        ),
      );
    const undecided = keep.filter((a) => a.status === "draft").map((a) => a.id);
    if (undecided.length > 0)
      await tx
        .update(applications)
        .set({
          status: "declined",
          decisionNote: "The applicant deleted their account.",
          decidedAt: sql`now()`,
        })
        .where(inArray(applications.id, undecided));
    if (keep.length > 0) {
      await tx
        .update(applications)
        .set({
          area: null,
          lat: null,
          lng: null,
          phone: null,
          tin: null,
          proofKey: null,
          shopPhotoKey: sql`case when ${applications.status} = 'approved' then ${applications.shopPhotoKey} end`,
          feeReceiptKey: null,
          updatedAt: sql`now()`,
        })
        .where(
          inArray(
            applications.id,
            keep.map((a) => a.id),
          ),
        );
    }
    if (drop.length > 0)
      await tx.delete(applications).where(
        inArray(
          applications.id,
          drop.map((a) => a.id),
        ),
      );
    // Receipts the kept payments pointed at (b/<shop>/… plan receipts are the shop's, not theirs).
    const own = sql`${payments.kind}::text in ('opening', 'thing', 'deposit')`;
    const oldReceipts = await tx
      .select({ key: payments.receiptKey })
      .from(payments)
      .where(and(eq(payments.submittedBy, userId), own));
    files.push(...oldReceipts.map((r) => r.key).filter((k): k is string => !!k));
    await tx
      .update(payments)
      .set({ receiptKey: null, updatedAt: sql`now()` })
      .where(and(eq(payments.submittedBy, userId), own));

    const teams = await tx
      .delete(shopMembers)
      .where(eq(shopMembers.userId, userId)) // Any shop they still own here is closed (checked above).
      .returning({ shopId: shopMembers.shopId });

    await tx.delete(computerLogins).where(eq(computerLogins.userId, userId));
    await tx.delete(itemAlerts).where(eq(itemAlerts.userId, userId));
    await tx.delete(shopFollows).where(eq(shopFollows.userId, userId));
    await tx.delete(channelVisits).where(eq(channelVisits.userId, userId));
    await tx.delete(channelConnects).where(eq(channelConnects.userId, userId));
    await tx.delete(adSeen).where(eq(adSeen.userId, userId));
    await tx.delete(adTaps).where(eq(adTaps.userId, userId));
    await tx.delete(interestEvents).where(eq(interestEvents.userId, userId));
    await tx.delete(interestHides).where(eq(interestHides.userId, userId));

    await forgetInBans(tx, userId);
    await forgetBidder(tx, userId);
    await forgetDeposit(tx, userId);
    await forgetMember(tx, userId);
    await tx.delete(savedItems).where(eq(savedItems.userId, userId));
    await tx.delete(dealReminders).where(eq(dealReminders.userId, userId));
    await forgetInEarn(tx, userId);
    // What they sold, asked, and told about an order, with every photo they sent for it.
    files.push(...(await forgetId(tx, userId)));
    const open = [...(await forgetThings(tx, userId)), ...(await forgetReviewPhotos(tx, userId))];
    await forgetQuestions(tx, userId);
    files.push(...(await forgetProblems(tx, userId)));
    await forgetPoster(tx, userId);

    const mine = sql`(select id from ${orders} where buyer_id = ${userId})`;
    const joins = sql`(select id from shop_invites where used_by = ${userId})`;
    const asked = sql`(select id from requests where buyer_user_id = ${userId})`;
    const aboutMine = sql`((dedupe_key ~ '^o[0-9]+:' and substring(dedupe_key from '^o([0-9]+):')::int in ${mine})
      or (dedupe_key ~ '^invite[0-9]+:joined:' and substring(dedupe_key from '^invite([0-9]+):')::int in ${joins})
      or (dedupe_key ~ '^rq[0-9]+:' and substring(dedupe_key from '^rq([0-9]+):')::int in ${asked})
      or (dedupe_key ~ '^auc[0-9]+:shop:' and substring(dedupe_key from '^auc([0-9]+):')::int in
        (select id from auctions where winner_id = ${userId})))`;
    // Nothing more goes to them or about their orders (the "rate your order" ask included), and
    // the text of what was already sent is cleared.
    await tx.execute(sql`
      update ${outbox} set status = 'dead', last_error = 'account deleted'
      where status = 'pending' and (chat_id = ${userId} or ${aboutMine})`);
    await tx.execute(sql`
      update ${outbox} set payload = '{"text":"(removed)"}'::jsonb
      where chat_id = ${userId} or ${aboutMine}`);
    // Failed jobs too: otherwise they stay on the failed-work page and could be tried again.
    await tx.execute(sql`
      update ${jobs} set status = 'done', last_error = 'account deleted'
      where status in ('pending', 'failed') and ${aboutMine}`);

    // Their requests to car, rental and house shops keep the item and dates, not their words.
    await tx.execute(
      sql`update requests set message = null, buyer_name = null, phone = null where buyer_user_id = ${userId}`,
    );
    await tx
      .update(orders)
      .set({
        buyerName: DELETED_NAME,
        phone: "",
        address: null,
        lat: null,
        lng: null,
        note: null,
        clientKey: null, // A checkout sent again after coming back makes a new order.
      })
      .where(eq(orders.buyerId, userId));

    await tx
      .update(users)
      .set({
        firstName: DELETED_NAME,
        lastName: null,
        username: null,
        language: null,
        phone: null,
        phoneVerifiedAt: null,
        savedAddress: null,
        canMessage: false,
        // A returning person starts with For you as it is for anyone new.
        personalised: true,
        interestClearedAt: null,
        forgottenAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(users.id, userId));

    await tx.insert(auditLog).values({
      actorUserId: userId,
      action: "account.delete",
      target: `user:${userId}`,
      data: { applications: apps.length, teams: teams.map((t) => t.shopId) },
    });
    return { papers: files, photos: open };
  });
  // After the commit. If this fails, the hourly cleaner removes papers no row uses.
  if (papers.length > 0) await deletePapers(papers).catch((err) => log.warn("papers not deleted", { err }));
  if (photos.length > 0) await deleteObjects(photos).catch((err) => log.warn("photos not deleted", { err }));
}
