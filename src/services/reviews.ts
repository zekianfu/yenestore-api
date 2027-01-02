/**
 * Reviews (marketplace): one per order, by its buyer. The shop may reply once; platform staff may
 * hide a rude review (recorded) and show it again.
 *
 * When a review opens (R8, so a shop can't dodge a bad review by never marking an order
 * delivered): when the shop marks it delivered, when the buyer taps "I got my order", or 7 days
 * after the shop confirmed it if it was never finished. An order cancelled before any of those
 * moments is never reviewed; a cancel after the review opened does not close it.
 *
 * shops.rating_count / rating_total count shown reviews only and change in the same transaction
 * as the review, under the shop row lock, so the average on every page stays exact.
 */
import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db, type Tx } from "../db";
import { refuseOwnShop } from "./own-shop";
import { auditLog, orders, reviews, shopMembers, shops, users } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { orderLink } from "../lib/start-param";
import { DELETED_NAME, sinceForgotten } from "./account";
import { queueMessage } from "./queue";
import { createPersonUpload, mediaUrl, objectExists, personKeyOk, type ImageType } from "./storage";
import type { User } from "./users";
import { isOn, requireOn } from "./switches";

/** A delivered order may be reviewed for this long. */
export const REVIEW_DAYS = 90;
export const MAX_REVIEW_PHOTOS = 3;
const PAGE = 20;

const photoUrls = (keys: string[]) => keys.flatMap((k) => mediaUrl(k) ?? []);

const clean = (v: string | null | undefined, max: number) => {
  const s = (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
};

/** "Hana T.": first name and one letter, never the full name. */
export function reviewerName(first: string, last: string | null): string {
  // Telegram often has the whole name in first_name ("Hana Tesfaye"), so words, not fields.
  const words = `${first} ${last ?? ""}`.trim().split(/\s+/).filter(Boolean);
  const f = [...(words[0] ?? "")].slice(0, 20).join("") || "Buyer";
  const l = words[1] ? `${[...words[1]][0]}.` : "";
  return l ? `${f} ${l}` : f;
}

/**
 * A buyer's name as Yene Store staff below super admin see it: "Hana T.", but "Deleted user"
 * stays whole (shortened it would read "Deleted u.").
 */
export function shortName(first: string, last: string | null): string {
  return first === DELETED_NAME ? DELETED_NAME : reviewerName(first, last);
}

export function ratingOf(shop: { ratingCount: number; ratingTotal: number }) {
  return {
    count: shop.ratingCount,
    // One decimal, as the pictures show (4.8).
    average: shop.ratingCount ? Math.round((shop.ratingTotal / shop.ratingCount) * 10) / 10 : null,
  };
}

async function bump(tx: Tx, shopId: number, rating: number, sign: 1 | -1) {
  await tx
    .update(shops)
    .set({
      ratingCount: sql`${shops.ratingCount} + ${sign}`,
      ratingTotal: sql`${shops.ratingTotal} + ${sign * rating}`,
    })
    .where(eq(shops.id, shopId));
}

type OrderRow = typeof orders.$inferSelect;

/**
 * People on a shop's team never review that shop, even after buying from it, and nor do people
 * who were on it before (the record keeps who joined and who was removed, so leaving first doesn't help).
 */
export async function worksAt(shopId: number, userId: number, conn: Pick<Tx, "select"> = db) {
  const [m] = await conn
    .select({ id: shopMembers.userId })
    .from(shopMembers)
    .where(and(eq(shopMembers.shopId, shopId), eq(shopMembers.userId, userId)));
  if (m) return true;
  const [was] = await conn
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.shopId, shopId),
        or(
          and(eq(auditLog.action, "team.join"), eq(auditLog.actorUserId, userId)),
          and(eq(auditLog.action, "team.remove"), eq(auditLog.target, `user:${userId}`)),
        ),
      ),
    )
    .limit(1);
  return was !== undefined;
}

/** A confirmed order the shop never finished opens for review after this many days. */
export const OPEN_AFTER_DAYS = 7;
const DAY = 86_400_000;
const UNFINISHED = ["confirmed", "out_for_delivery", "ready_for_pickup"];

type ReviewableOrder = Pick<
  OrderRow,
  "status" | "deliveredAt" | "buyerReceivedAt" | "confirmedAt" | "cancelledAt"
>;

/**
 * When this order opened for review, or null if it isn't open (yet): the earliest of the delivery,
 * the buyer saying they got it, and 7 days after the shop confirmed it (if it was still unfinished
 * then). Taking the earliest means a later delivery never starts the 90 days again, and a cancel
 * after the review opened doesn't close it, so a shop can't cancel its way out of a bad review.
 * An order cancelled before any of these (never confirmed, or cancelled within the 7 days) never opens.
 */
export function reviewOpenedAt(order: ReviewableOrder, now = new Date()): Date | null {
  const times: number[] = [];
  if (order.status === "delivered" && order.deliveredAt) times.push(order.deliveredAt.getTime());
  // The buyer can only say this while the order is unfinished, so it is always before any cancel.
  if (order.buyerReceivedAt) times.push(order.buyerReceivedAt.getTime());
  if (order.confirmedAt) {
    const opens = order.confirmedAt.getTime() + OPEN_AFTER_DAYS * DAY;
    const endedAt =
      order.status === "delivered"
        ? order.deliveredAt
        : order.status === "cancelled"
          ? order.cancelledAt
          : null;
    const stillUnfinished =
      UNFINISHED.includes(order.status) || (endedAt !== null && endedAt.getTime() >= opens);
    if (opens <= now.getTime() && stillUnfinished) times.push(opens);
  }
  return times.length ? new Date(Math.min(...times)) : null;
}

/** Whether the buyer may review this order now: open, not reviewed yet, and within 90 days. */
export function canReview(order: ReviewableOrder, has: boolean, now = new Date()) {
  const opened = reviewOpenedAt(order, now);
  return !has && opened !== null && now.getTime() - opened.getTime() < REVIEW_DAYS * DAY;
}

/** The buyer's own review of an order, for the order page. */
export async function reviewForOrder(orderId: number) {
  const [r] = await db.select().from(reviews).where(eq(reviews.orderId, orderId));
  return r
    ? {
        rating: r.rating,
        body: r.body,
        photos: photoUrls(r.photos),
        reply: r.reply,
        createdAt: r.createdAt,
        hidden: r.hiddenAt !== null,
      }
    : null;
}

export async function createReviewUpload(
  user: Pick<User, "id">,
  shopId: ShopId,
  orderPublicId: string,
  contentType: ImageType,
) {
  const [o] = await db
    .select()
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        and(eq(orders.publicId, orderPublicId), eq(orders.buyerId, user.id), sinceForgotten(user.id)),
      ),
    );
  if (!o) throw new ApiError(404, "not_found", "Order not found.");
  const [had] = await db.select({ id: reviews.id }).from(reviews).where(eq(reviews.orderId, o.id));
  if (!canReview(o, !!had))
    throw new ApiError(
      409,
      "conflict",
      "You can review an order once it's delivered or you say you got it, for 90 days.",
    );
  return createPersonUpload(user.id, "review", contentType);
}

export async function createReview(
  shopId: ShopId,
  buyerId: number,
  orderPublicId: string,
  input: { rating: number; body?: string | null; photos?: string[] },
) {
  await requireOn("reviews");
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5)
    throw new ApiError(422, "validation_failed", "Choose 1 to 5 stars.", { rating: "Invalid" });
  const body = clean(input.body, 1000);
  const photos = [...new Set(input.photos ?? [])];
  if (photos.length > MAX_REVIEW_PHOTOS)
    throw new ApiError(422, "validation_failed", "Add up to 3 photos.", { photos: "Too many" });
  for (const key of photos)
    if (!personKeyOk(key, "review", buyerId) || !(await objectExists(key)))
      throw new ApiError(422, "validation_failed", "A photo didn't arrive. Add it again.", {
        photos: "Missing",
      });
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(
        inShop(
          orders.shopId,
          shopId,
          eq(orders.publicId, orderPublicId),
          eq(orders.buyerId, buyerId),
          sinceForgotten(buyerId),
        ),
      )
      .for("update");
    if (!order) throw new ApiError(404, "not_found", "Order not found.");
    // A deletion that finished while this waited for the order: read it fresh.
    const [now] = await tx.execute<{ forgotten: Date | null }>(
      sql`select forgotten_at as forgotten from users where id = ${buyerId}`,
    );
    if (now?.forgotten && new Date(now.forgotten) >= order.createdAt)
      throw new ApiError(404, "not_found", "Order not found.");
    const [had] = await tx.select({ id: reviews.id }).from(reviews).where(eq(reviews.orderId, order.id));
    if (had) throw new ApiError(409, "conflict", "You already reviewed this order.");
    if (await worksAt(order.shopId, buyerId, tx))
      throw new ApiError(403, "forbidden", "You can't review a shop you work at.");
    if (!canReview(order, false))
      throw new ApiError(
        409,
        "conflict",
        "You can review an order once it's delivered or you say you got it, for 90 days.",
      );
    // Shop row first, the same order as everywhere that changes the totals.
    const [shop] = await tx
      .select({ deletedAt: shops.deletedAt })
      .from(shops)
      .where(eq(shops.id, order.shopId))
      .for("no key update");
    if (shop?.deletedAt) throw new ApiError(409, "conflict", "This shop was deleted.");
    const [row] = await tx
      .insert(reviews)
      .values({ shopId: order.shopId, orderId: order.id, buyerId, rating: input.rating, body, photos })
      .returning();
    await bump(tx, order.shopId, input.rating, 1);
    return row!;
  });
}

function publicView(
  r: typeof reviews.$inferSelect,
  u: { firstName: string; lastName: string | null; forgottenAt: Date | null },
) {
  return {
    id: r.id,
    rating: r.rating,
    body: r.body,
    photos: photoUrls(r.photos),
    // Written before the buyer deleted their account: never shown under their new name.
    name:
      u.forgottenAt && r.createdAt <= u.forgottenAt ? DELETED_NAME : reviewerName(u.firstName, u.lastName),
    createdAt: r.createdAt,
    reply: r.reply,
    repliedAt: r.repliedAt,
  };
}

/** Shown reviews of a shop, newest first, with the average and how the stars spread. */
export async function shopReviews(shopId: ShopId, after?: number) {
  const [shop] = await db
    .select({ ratingCount: shops.ratingCount, ratingTotal: shops.ratingTotal })
    .from(shops)
    .where(eq(shops.id, shopId));
  const spreadRows = await db
    .select({ rating: reviews.rating, n: sql<number>`count(*)::int` })
    .from(reviews)
    .where(inShop(reviews.shopId, shopId, isNull(reviews.hiddenAt)))
    .groupBy(reviews.rating);
  const rows = await db
    .select({
      r: reviews,
      firstName: users.firstName,
      lastName: users.lastName,
      forgottenAt: users.forgottenAt,
    })
    .from(reviews)
    .innerJoin(users, eq(users.id, reviews.buyerId))
    .where(
      inShop(reviews.shopId, shopId, isNull(reviews.hiddenAt), after ? lt(reviews.id, after) : undefined),
    )
    .orderBy(desc(reviews.id))
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE);
  return {
    ...ratingOf(shop ?? { ratingCount: 0, ratingTotal: 0 }),
    // spread[0] is 5 stars … spread[4] is 1 star.
    spread: [5, 4, 3, 2, 1].map((s) => spreadRows.find((x) => x.rating === s)?.n ?? 0),
    reviews: page.map((x) => publicView(x.r, x)),
    nextAfter: rows.length > PAGE ? page[page.length - 1]!.r.id : null,
  };
}

/** Shown reviews of orders that had this item, as a row of ids. */
const ofItem = (productId: number) => sql`${reviews.hiddenAt} is null and ${reviews.orderId} in (
  select oi.order_id from order_items oi join variants v on v.id = oi.variant_id
  where v.product_id = ${productId})`;

/** An item's own stars: from orders that had it. Null without any. */
export async function itemRating(shopId: ShopId, productId: number) {
  if (!(await isOn("reviews"))) return null;
  const [r] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<number>`coalesce(sum(${reviews.rating}), 0)::int`,
    })
    .from(reviews)
    .where(inShop(reviews.shopId, shopId, ofItem(productId)));
  return r?.count ? ratingOf({ ratingCount: r.count, ratingTotal: r.total }) : null;
}

/** Shown reviews of orders that had this item, newest first. */
export async function itemReviews(shopId: ShopId, productId: number, after?: number) {
  const rows = await db
    .select({
      r: reviews,
      firstName: users.firstName,
      lastName: users.lastName,
      forgottenAt: users.forgottenAt,
    })
    .from(reviews)
    .innerJoin(users, eq(users.id, reviews.buyerId))
    .where(inShop(reviews.shopId, shopId, ofItem(productId), after ? lt(reviews.id, after) : undefined))
    .orderBy(desc(reviews.id))
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE);
  return {
    ...((await itemRating(shopId, productId)) ?? { count: 0, average: null }),
    reviews: page.map((x) => publicView(x.r, x)),
    nextAfter: rows.length > PAGE ? page[page.length - 1]!.r.id : null,
  };
}

/** The account is being deleted: its reviews stay, their photos go. Keys to remove after the commit. */
export async function forgetReviewPhotos(tx: Tx, userId: number): Promise<string[]> {
  const rows = await tx
    .select({ id: reviews.id, photos: reviews.photos })
    .from(reviews)
    .where(and(eq(reviews.buyerId, userId), sql`cardinality(${reviews.photos}) > 0`))
    .for("update");
  if (rows.length)
    await tx
      .update(reviews)
      .set({ photos: [] })
      .where(
        inArray(
          reviews.id,
          rows.map((r) => r.id),
        ),
      );
  return rows.flatMap((r) => r.photos);
}

/** For the shop's team: every shown review with its order number, newest first. */
export async function manageReviews(shopId: ShopId, after?: number) {
  const base = await shopReviews(shopId, after);
  const ids = base.reviews.map((r) => r.id);
  const numbers = ids.length
    ? await db
        .select({ id: reviews.id, number: orders.number })
        .from(reviews)
        .innerJoin(orders, eq(orders.id, reviews.orderId))
        .where(inShop(reviews.shopId, shopId, inArray(reviews.id, ids)))
    : [];
  return {
    ...base,
    reviews: base.reviews.map((r) => ({
      ...r,
      orderNumber: numbers.find((n) => n.id === r.id)?.number ?? null,
    })),
  };
}

/** The shop answers a review once. Owner only (checked by the route). */
export async function replyToReview(shopId: ShopId, reviewId: number, userId: number, text: string) {
  await requireOn("reviews");
  const reply = clean(text, 500);
  if (!reply || reply.length < 2)
    throw new ApiError(422, "validation_failed", "Write a short reply.", { reply: "Needed" });
  return db.transaction(async (tx) => {
    const [r] = await tx
      .select()
      .from(reviews)
      .where(inShop(reviews.shopId, shopId, eq(reviews.id, reviewId)))
      .for("update");
    if (!r || r.hiddenAt) throw new ApiError(404, "not_found", "Review not found.");
    if (r.reply) throw new ApiError(409, "conflict", "This review already has your reply.");
    await tx
      .update(reviews)
      .set({ reply, repliedBy: userId, repliedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(reviews.id, r.id));
    await tx.insert(auditLog).values({
      shopId: r.shopId,
      actorUserId: userId,
      action: "review.reply",
      target: `review:${r.id}`,
    });
    return r.id;
  });
}

/** Why a review may be fake (R8). Shown to platform staff only, as hints, never to buyers or shops. */
export type ReviewFlag =
  "new_account" | "many_at_once" | "team_phone" | "before_delivery" | "order_cancelled";

export function reviewFlags(
  r: { createdAt: Date },
  reviewer: { joinedAt: Date },
  order: { phone: string; deliveredAt: Date | null; status: string },
  shopReviewTimes: Date[],
  teamPhones: Set<string>,
): ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  // The account was made less than 2 days before the review.
  if (r.createdAt.getTime() - reviewer.joinedAt.getTime() < 2 * DAY) flags.push("new_account");
  // 3 or more reviews of this shop within a day of this one (this one included).
  const near = shopReviewTimes.filter((t) => Math.abs(t.getTime() - r.createdAt.getTime()) <= DAY).length;
  if (near >= 3) flags.push("many_at_once");
  // The order's phone belongs to someone on the shop's team.
  if (teamPhones.has(order.phone)) flags.push("team_phone");
  // Reviewed before the shop marked it delivered ("I got it" or the 7-day rule).
  if (!order.deliveredAt || order.deliveredAt > r.createdAt) flags.push("before_delivery");
  // The shop cancelled the order after the review had opened.
  if (order.status === "cancelled") flags.push("order_cancelled");
  return flags;
}

/** Platform staff: every review of a shop, hidden ones too, with hints of fake ones. */
export async function adminShopReviews(shopId: number, after?: number) {
  const rows = await db
    .select({
      r: reviews,
      firstName: users.firstName,
      lastName: users.lastName,
      forgottenAt: users.forgottenAt,
      joinedAt: users.createdAt,
      number: orders.number,
      phone: orders.phone,
      deliveredAt: orders.deliveredAt,
      status: orders.status,
    })
    .from(reviews)
    .innerJoin(users, eq(users.id, reviews.buyerId))
    .innerJoin(orders, eq(orders.id, reviews.orderId))
    .where(and(eq(reviews.shopId, shopId), after ? lt(reviews.id, after) : undefined))
    .orderBy(desc(reviews.id))
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE);
  // For "many at once": every review of the shop within a day of this page's reviews.
  const times = page.map((x) => x.r.createdAt.getTime());
  const [near, team] = page.length
    ? await Promise.all([
        db
          .select({ at: reviews.createdAt })
          .from(reviews)
          .where(
            and(
              eq(reviews.shopId, shopId),
              gte(reviews.createdAt, new Date(Math.min(...times) - DAY)),
              lte(reviews.createdAt, new Date(Math.max(...times) + DAY)),
            ),
          ),
        db
          .select({ phone: users.phone })
          .from(shopMembers)
          .innerJoin(users, eq(users.id, shopMembers.userId))
          .where(eq(shopMembers.shopId, shopId)),
      ])
    : [[], []];
  const nearTimes = near.map((n) => n.at);
  const teamPhones = new Set(team.map((t) => t.phone).filter((p): p is string => Boolean(p)));
  return {
    reviews: page.map((x) => ({
      ...publicView(x.r, x),
      orderNumber: x.number,
      hiddenAt: x.r.hiddenAt,
      hiddenReason: x.r.hiddenReason,
      flags: reviewFlags(x.r, { joinedAt: x.joinedAt }, x, nearTimes, teamPhones),
    })),
    nextAfter: rows.length > PAGE ? page[page.length - 1]!.r.id : null,
  };
}

/** Hide (with a reason) or show again. The shop's average follows. */
export async function setReviewHidden(reviewId: number, staffId: number, hide: boolean, reason?: string) {
  const why = clean(reason, 300);
  if (hide && (!why || why.length < 5))
    throw new ApiError(422, "validation_failed", "Write why it is hidden.", { reason: "Needed" });
  return db.transaction(async (tx) => {
    const [r] = await tx.select().from(reviews).where(eq(reviews.id, reviewId)).for("update");
    if (!r) throw new ApiError(404, "not_found", "Review not found.");
    await refuseOwnShop(
      tx,
      r.shopId,
      staffId,
      "Another staff member must hide or show reviews of a shop you work or worked for.",
    );
    if (hide === (r.hiddenAt !== null))
      throw new ApiError(409, "conflict", hide ? "Already hidden." : "Already shown.");
    await tx.select({ id: shops.id }).from(shops).where(eq(shops.id, r.shopId)).for("no key update");
    await tx
      .update(reviews)
      .set(
        hide
          ? { hiddenAt: sql`now()`, hiddenBy: staffId, hiddenReason: why, updatedAt: sql`now()` }
          : { hiddenAt: null, hiddenBy: null, hiddenReason: null, updatedAt: sql`now()` },
      )
      .where(eq(reviews.id, r.id));
    await bump(tx, r.shopId, r.rating, hide ? -1 : 1);
    await tx.insert(auditLog).values({
      shopId: r.shopId,
      actorUserId: staffId,
      action: hide ? "review.hide" : "review.show",
      target: `review:${r.id}`,
      ...(hide ? { data: { reason: why } } : {}),
    });
    return r.id;
  });
}

/** The day after delivery: the bot asks the buyer to rate the order (job "review.ask"). */
export async function askForReview(shopId: ShopId, orderId: number) {
  if (!(await isOn("reviews"))) return;
  const [row] = await db
    .select({
      o: orders,
      code: shops.code,
      name: shops.name,
      deleted: shops.deletedAt,
      forgotten: users.forgottenAt,
    })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .innerJoin(users, eq(users.id, orders.buyerId))
    .where(inShop(orders.shopId, shopId, eq(orders.id, orderId)));
  // A shop Yene Store deleted isn't asked about.
  if (!row || row.deleted) return;
  // The buyer deleted their account after this order: it isn't theirs any more.
  if (row.forgotten && row.o.createdAt <= row.forgotten) return;
  const [had] = await db.select({ id: reviews.id }).from(reviews).where(eq(reviews.orderId, orderId));
  if (!canReview(row.o, !!had)) return;
  if (await worksAt(row.o.shopId, row.o.buyerId)) return;
  await queueMessage(db, {
    chatId: row.o.buyerId,
    dedupeKey: `o${orderId}:review_ask`,
    text: both(
      `How was order #${row.o.number} from ${row.name}? Tap to rate it. It helps other buyers.`,
      `ከ${row.name} ያዘዙት ትዕዛዝ #${row.o.number} እንዴት ነበር? ደረጃ ለመስጠት ይንኩ። ሌሎች ገዢዎችን ይረዳል።`,
    ),
    buttons: [
      [
        {
          text: both("Rate my order", "ለትዕዛዜ ደረጃ ስጥ"),
          url: orderLink(env.TELEGRAM_BOT_USERNAME, row.code, row.o.publicId),
        },
      ],
    ],
  });
}
