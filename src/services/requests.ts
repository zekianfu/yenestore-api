import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db";
import { products, requests } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both, dayBoth, etbBoth, type Say } from "../lib/say";
import { manageRequestsLink } from "../lib/start-param";
import { kindOf } from "./kinds";
import { assertNotBlocked } from "./orders";
import { queueMessage } from "./queue";
import { reviewerName } from "./reviews";
import { alertRecipients, type Shop } from "./shops";
import { mediaUrl } from "./storage";
import { requireOn } from "./switches";
import type { User } from "./users";

/**
 * "Ask the seller" (kinds.png K2–K5): cars, rentals and houses aren't put in a cart. The buyer
 * sends a request (a message, and dates for a rental or a visit); the shop calls them back.
 * Nothing is reserved and no money changes hands in the app.
 */

export const MAX_REQUEST_MESSAGE = 500;
/** Longest rental, how far ahead a rental or a visit can be asked for. */
export const MAX_RENTAL_DAYS = 90;
export const RENTAL_AHEAD_DAYS = 365;
export const VISIT_AHEAD_DAYS = 60;
/** Requests one buyer can send in a day, all shops together. */
export const MAX_REQUESTS_PER_DAY = 20;

export interface RequestInput {
  message?: string | null;
  /** Rentals: first and last day, YYYY-MM-DD in Addis Ababa. */
  from?: string | null;
  to?: string | null;
  /** Houses: the day the buyer would like to visit. */
  visit?: string | null;
}

const DAY_MS = 86_400_000;
const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

/** Today in Addis Ababa as YYYY-MM-DD (UTC+3, no summer time). */
export function addisToday(now = Date.now()): string {
  return new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);
}
/** A real calendar day "YYYY-MM-DD", as a UTC midnight time to count days between. */
function dayOf(s: string | null | undefined, field: string): number {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw invalid(field, "Choose a day.");
  const t = Date.parse(`${s}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) throw invalid(field, "Choose a day.");
  return t;
}
const dayText = (t: number): Say => dayBoth(new Date(t + 9 * 3_600_000)); // midday in Addis

/** Only requests made since the buyer last deleted their account: one who comes back starts fresh. */
const sinceForgotten = (buyerId: number) =>
  sql`"requests"."created_at" > coalesce((select u.forgotten_at from "users" u where u.id = ${buyerId}), '-infinity'::timestamptz)`;

/** The dates a kind asks for, checked; the number of days for a rental. */
function cleanDates(dates: "none" | "range" | "day", input: RequestInput, now: number) {
  const today = Date.parse(`${addisToday(now)}T00:00:00Z`);
  if (dates === "range") {
    const from = dayOf(input.from, "from");
    const to = dayOf(input.to, "to");
    if (from < today) throw invalid("from", "Choose a day from today on.");
    if (from > today + RENTAL_AHEAD_DAYS * DAY_MS) throw invalid("from", "Choose a day within a year.");
    if (to < from) throw invalid("to", "The last day can't be before the first.");
    const days = (to - from) / DAY_MS + 1;
    if (days > MAX_RENTAL_DAYS) throw invalid("to", `At most ${MAX_RENTAL_DAYS} days.`);
    return { fromDate: input.from!, toDate: input.to!, visitDate: null, days, from, to };
  }
  if (dates === "day") {
    const visit = dayOf(input.visit, "visit");
    if (visit < today) throw invalid("visit", "Choose a day from today on.");
    if (visit > today + VISIT_AHEAD_DAYS * DAY_MS)
      throw invalid("visit", `Choose a day within ${VISIT_AHEAD_DAYS} days.`);
    return { fromDate: null, toDate: null, visitDate: input.visit!, days: null, visit };
  }
  return { fromDate: null, toDate: null, visitDate: null, days: null };
}

const UNIT: Record<string, Say> = {
  day: both(" a day", " በቀን"),
  month: both(" a month", " በወር"),
  item: "",
};

export async function createRequest(
  shop: Shop,
  shopId: ShopId,
  buyer: User,
  productPublicId: string,
  input: RequestInput,
  now = Date.now(),
) {
  if (shop.status !== "open")
    throw new ApiError(409, "shop_closed", "This shop isn't taking requests right now.");
  await requireOn("ordering");
  const kind = await kindOf(shop.type);
  if (kind.mode !== "ask") throw new ApiError(409, "conflict", "Add this item to your cart instead.");
  if (!buyer.phone || !buyer.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number so the shop can reach you.");
  const message = input.message?.replace(/\s+/g, " ").trim() || null;
  if (message && [...message].length > MAX_REQUEST_MESSAGE)
    throw invalid("message", `Keep it under ${MAX_REQUEST_MESSAGE} characters.`);
  const d = cleanDates(kind.dates, input, now);

  const [p] = await db
    .select({
      id: products.id,
      name: products.name,
      unit: products.priceUnit,
      // Written with table names: in a query without joins drizzle leaves columns unqualified,
      // and "shop_id = shop_id" inside the subquery would then match every version anywhere.
      price: sql<number>`(select min(v.price_santim) from variants v
        where v.shop_id = "products"."shop_id" and v.product_id = "products"."id" and v.active)`.mapWith(
        Number,
      ),
    })
    .from(products)
    .where(
      inShop(
        products.shopId,
        shopId,
        eq(products.publicId, productPublicId),
        eq(products.status, "active"),
        isNull(products.platformHiddenAt),
      ),
    );
  if (!p || !p.price) throw new ApiError(404, "not_found", "This item isn't on offer any more.");

  const made = await db.transaction(async (tx) => {
    // One buyer's requests are sent one at a time, so the checks below see each other.
    const [acct] = await tx.execute<{ phone: string | null; forgotten: Date | null }>(
      sql`select phone, forgotten_at as forgotten from users where id = ${buyer.id} for no key update`,
    );
    // The account changed while this waited (deleted, or a new phone): its details are stale.
    const forgotten = acct?.forgotten ? new Date(acct.forgotten).getTime() : null;
    if (!acct || acct.phone !== buyer.phone || forgotten !== (buyer.forgottenAt?.getTime() ?? null))
      throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
    await assertNotBlocked(tx, shopId, buyer);
    const [same] = await tx
      .select({ id: requests.id })
      .from(requests)
      .where(
        and(
          eq(requests.buyerUserId, buyer.id),
          eq(requests.shopId, shopId),
          eq(requests.productId, p.id),
          eq(requests.status, "new"),
          sinceForgotten(buyer.id),
        ),
      )
      .limit(1);
    if (same) throw new ApiError(409, "conflict", "You already asked about this. The shop will contact you.");
    const [today] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(requests)
      .where(
        and(
          eq(requests.buyerUserId, buyer.id),
          // Counted across a deleted account too, so deleting can't be used to send more.
          gte(requests.createdAt, sql`now() - interval '1 day'`),
        ),
      );
    if ((today?.n ?? 0) >= MAX_REQUESTS_PER_DAY)
      throw new ApiError(429, "rate_limited", "That's a lot of requests for one day. Please try tomorrow.");
    const total = p.unit === "day" && d.days ? p.price * d.days : null;
    const [row] = await tx
      .insert(requests)
      .values({
        shopId,
        productId: p.id,
        buyerUserId: buyer.id,
        // Kept as they are now, like an order: a later change of phone or name isn't shown to the shop.
        buyerName: reviewerName(buyer.firstName, buyer.lastName),
        phone: acct.phone,
        productName: p.name,
        priceSantim: p.price,
        priceUnit: p.unit,
        message,
        fromDate: d.fromDate,
        toDate: d.toDate,
        visitDate: d.visitDate,
        days: d.days,
        totalSantim: total,
      })
      .returning();

    // The shop's team is told at once, in each person's language. Telegram buttons can't dial a
    // number, so the phone is in the text (Telegram makes it tappable).
    const name = reviewerName(buyer.firstName, buyer.lastName);
    const price = etbBoth(p.price);
    const unit = UNIT[p.unit] ?? "";
    const lines: Say[] = [
      both(`New request at ${shop.name}`, `አዲስ ጥያቄ በ${shop.name}`),
      both(
        `${name} asks about ${p.name} (${pickEn(price)}${pickEn(unit)})`,
        `${name} ስለ ${p.name} ይጠይቃሉ (${pickAm(price)}${pickAm(unit)})`,
      ),
      both(`Phone: ${buyer.phone}`, `ስልክ፦ ${buyer.phone}`),
    ];
    if (d.from !== undefined && d.to !== undefined && d.days) {
      const f = dayText(d.from);
      const t = dayText(d.to);
      lines.push(
        both(
          `Dates: ${pickEn(f)} – ${pickEn(t)} (${d.days} ${d.days === 1 ? "day" : "days"})${total ? ` · ${pickEn(etbBoth(total))}` : ""}`,
          `ቀናት፦ ${pickAm(f)} – ${pickAm(t)} (${d.days} ቀን)${total ? ` · ${pickAm(etbBoth(total))}` : ""}`,
        ),
      );
    }
    if (d.visit !== undefined) {
      const v = dayText(d.visit);
      lines.push(both(`Visit: ${pickEn(v)}`, `የጉብኝት ቀን፦ ${pickAm(v)}`));
    }
    if (message) lines.push(`“${message}”`);
    const text = both(
      lines.map((l) => (typeof l === "string" ? l : l.en)).join("\n"),
      lines.map((l) => (typeof l === "string" ? l : l.am)).join("\n"),
    );
    for (const chatId of await alertRecipients(shopId, tx)) {
      await queueMessage(tx, {
        chatId,
        text,
        buttons: [
          [
            {
              text: both("Open requests", "ጥያቄዎችን ክፈት"),
              url: manageRequestsLink(env.TELEGRAM_BOT_USERNAME, shop.code),
            },
          ],
        ],
        dedupeKey: `rq${row!.id}:${chatId}`,
      });
    }
    return row!;
  });
  return requestView(made);
}

const pickEn = (s: Say) => (typeof s === "string" ? s : s.en);
const pickAm = (s: Say) => (typeof s === "string" ? s : s.am);

function requestView(r: typeof requests.$inferSelect) {
  return {
    id: r.id,
    productName: r.productName,
    priceSantim: r.priceSantim,
    priceUnit: r.priceUnit,
    message: r.message,
    from: r.fromDate,
    to: r.toDate,
    visit: r.visitDate,
    days: r.days,
    totalSantim: r.totalSantim,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
    handledAt: r.handledAt?.toISOString() ?? null,
  };
}

const firstPhoto = sql<string | null>`(select ph.url from product_photos ph
  where ph.shop_id = "requests"."shop_id" and ph.product_id = "requests"."product_id"
  order by ph.sort, ph.id limit 1)`;

/** A buyer's own requests at one shop, newest first. */
export async function myRequests(shopId: ShopId, buyerId: number) {
  const rows = await db
    .select({ r: requests, photo: firstPhoto, publicId: products.publicId })
    .from(requests)
    .innerJoin(products, and(eq(products.shopId, requests.shopId), eq(products.id, requests.productId)))
    .where(and(inShop(requests.shopId, shopId), eq(requests.buyerUserId, buyerId), sinceForgotten(buyerId)))
    .orderBy(desc(requests.id))
    .limit(50);
  return {
    requests: rows.map(({ r, photo, publicId }) => ({
      ...requestView(r),
      productId: publicId,
      photo: photo ? mediaUrl(photo) : null,
    })),
  };
}

export const SHOP_REQUESTS_PAGE = 30;

/** The shop's requests (K5), newest first: the waiting ones, or the handled ones. */
export async function shopRequests(shopId: ShopId, status: "new" | "handled", before?: number) {
  const rows = await db
    .select({
      r: requests,
      photo: firstPhoto,
      publicId: products.publicId,
    })
    .from(requests)
    .innerJoin(products, and(eq(products.shopId, requests.shopId), eq(products.id, requests.productId)))
    .where(
      and(
        inShop(requests.shopId, shopId),
        eq(requests.status, status),
        before ? lt(requests.id, before) : undefined,
      ),
    )
    .orderBy(desc(requests.id))
    .limit(SHOP_REQUESTS_PAGE + 1);
  const page = rows.slice(0, SHOP_REQUESTS_PAGE);
  const [waiting] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(requests)
    .where(inShop(requests.shopId, shopId, eq(requests.status, "new")));
  return {
    requests: page.map(({ r, photo, publicId }) => ({
      ...requestView(r),
      productId: publicId,
      photo: photo ? mediaUrl(photo) : null,
      // As kept when the buyer asked; wiped if they later deleted their account.
      buyer: { name: r.buyerName, phone: r.phone },
    })),
    waiting: waiting?.n ?? 0,
    more: rows.length > SHOP_REQUESTS_PAGE ? page.at(-1)!.r.id : null,
  };
}

/** The shop has called the buyer back: the request moves to Handled. */
export async function markRequestHandled(shopId: ShopId, actorId: number, id: number) {
  const [row] = await db
    .update(requests)
    .set({ status: "handled", handledAt: sql`now()`, handledBy: actorId })
    .where(inShop(requests.shopId, shopId, eq(requests.id, id), eq(requests.status, "new")))
    .returning();
  if (row) return requestView(row);
  const [exists] = await db
    .select()
    .from(requests)
    .where(inShop(requests.shopId, shopId, eq(requests.id, id)));
  if (!exists) throw new ApiError(404, "not_found", "Request not found.");
  return requestView(exists);
}
