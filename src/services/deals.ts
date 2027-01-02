/**
 * Deals day (pictures: 3-deals.png). The team makes a day; shops offer items at a lower price; the
 * team checks them. While the day runs the price is lower everywhere by itself (prices.ts), and at
 * its end it is the normal one again: nothing is written into the items.
 *
 * The discount is counted from the lowest price of the last 30 days (price_history), so a price
 * can't be raised first to make the discount look big. A top place is paid like an ad: outside the
 * app, with a receipt that staff check on the Payments page.
 *
 * Locks: the day, then the item in it, then its payment.
 */
import { and, asc, desc, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  dealDays,
  dealItems,
  dealPrices,
  dealReminders,
  outbox,
  payments,
  productPhotos,
  products,
  shops,
  variants,
  variantStock,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { formatEtb } from "../lib/money";
import { both, etbAm, momentBoth, type Say } from "../lib/say";
import { adminDealLink, adminPaymentLink, dealsLink, manageDealsLink } from "../lib/start-param";
import { normalizeSearch } from "../lib/text";
import {
  checkers,
  cleanReference,
  DUPLICATE,
  getBilling,
  ownersOf,
  payMethods,
  planAllows,
  refuseOwnPayment,
  type PayMethod,
} from "./billing";
import { kindOf } from "./kinds";
import { productCards } from "./marketplace";
import { refuseOwnShop } from "./own-shop";
import { percentOff } from "./prices";
import { queueMessage } from "./queue";
import type { Shop } from "./shops";
import { mediaUrl, paperExists, receiptBelongsTo } from "./storage";
import { isOn, requireOn } from "./switches";

type Day = typeof dealDays.$inferSelect;
type Item = typeof dealItems.$inferSelect;

const HOUR = 3_600_000;
const invalid = (message: string, field: string) =>
  new ApiError(422, "validation_failed", message, { [field]: "Invalid" });
const noDay = () => new ApiError(404, "not_found", "This Deals day wasn't found.");

/** Where a day stands, by the database clock. */
const stateOf = sql<"coming" | "running" | "over" | "cancelled">`case
  when ${dealDays.cancelledAt} is not null then 'cancelled'
  when ${dealDays.endsAt} <= now() then 'over'
  when ${dealDays.startsAt} <= now() then 'running' else 'coming' end`;

const dayView = (d: Day) => ({
  id: d.id,
  nameEn: d.nameEn,
  nameAm: d.nameAm,
  startsAt: d.startsAt.toISOString(),
  endsAt: d.endsAt.toISOString(),
  minPercent: d.minPercent,
  maxItems: d.maxItems,
  topSantim: d.topSantim,
  topPlaces: d.topPlaces,
});

// "products.id" in words: in a select from one table Drizzle writes only "id", which would be the
// photo's own.
const photoOf = sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
  where ${productPhotos.productId} = products.id order by ${productPhotos.sort} limit 1)`;

/** Top places taken on a day: paid and confirmed, or paid and being checked. */
const topsOf = (dealId: number | SQL) => sql<number>`(
  (select count(*) from ${dealItems} i where i.deal_id = ${dealId} and i.top)
  + (select count(*) from ${payments} p join ${dealItems} i on i.id = p.deal_item_id
      where i.deal_id = ${dealId} and p.status = 'waiting'))::int`;

// ── The lowest price of 30 days ──────────────────────────────

const WINDOW = sql`now() - interval '30 days'`;

/**
 * For each version: today's price, and the lowest one it had in the last 30 days, counting the price
 * that was in force when they began. `knownSince` is set when its prices are known for less time.
 */
async function lowestPrices(where: SQL, conn: Conn = db) {
  const rows = await conn.execute<{
    id: number;
    product_id: number;
    options: string[];
    price: string;
    lowest: string;
    since: Date | string | null;
  }>(sql`
    select v.id, v.product_id, v.options, v.price_santim as price,
      least(v.price_santim,
        (select min(h.price_santim) from price_history h where h.variant_id = v.id and h.at > ${WINDOW}),
        (select h.price_santim from price_history h where h.variant_id = v.id and h.at <= ${WINDOW}
          order by h.at desc, h.id desc limit 1)) as lowest,
      (select case when min(h.at) > ${WINDOW} then min(h.at) end from price_history h
        where h.variant_id = v.id) as since
    from variants v where v.active and ${where} order by v.sort, v.id`);
  return rows.map((r) => ({
    id: Number(r.id),
    productId: Number(r.product_id),
    options: r.options,
    priceSantim: Number(r.price),
    lowestSantim: Number(r.lowest),
    knownSince: r.since ? new Date(r.since) : null,
  }));
}
const oldest = (dates: Array<Date | null>) =>
  dates.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);

/** The highest price that is still `percent` below: whole birr, rounded down. */
const highest = (lowestSantim: number, percent: number) =>
  Math.floor((lowestSantim * (100 - percent)) / 100 / 100) * 100;

// ── The team: days ───────────────────────────────────────────

export interface DayInput {
  nameEn: string;
  nameAm: string;
  startsAt: string;
  endsAt: string;
  minPercent: number;
  maxItems: number;
  topSantim: number;
  topPlaces: number;
  tell: boolean;
}

function cleanDay(raw: DayInput) {
  const nameEn = raw.nameEn.trim().replace(/\s+/g, " ");
  const nameAm = raw.nameAm.trim().replace(/\s+/g, " ");
  if (nameEn.length < 2 || nameEn.length > 40) throw invalid("Write a name of 2 to 40 letters.", "nameEn");
  if (nameAm.length < 2 || nameAm.length > 40) throw invalid("Write a name of 2 to 40 letters.", "nameAm");
  const [startsAt, endsAt] = [new Date(raw.startsAt), new Date(raw.endsAt)];
  if (Number.isNaN(startsAt.getTime())) throw invalid("Choose when it starts.", "startsAt");
  const long = endsAt.getTime() - startsAt.getTime();
  if (!(long >= HOUR && long <= 14 * 24 * HOUR))
    throw invalid("It must end 1 hour to 14 days after it starts.", "endsAt");
  if (raw.minPercent < 5 || raw.minPercent > 90) throw invalid("Use a number from 5 to 90.", "minPercent");
  if (raw.maxItems < 1 || raw.maxItems > 100) throw invalid("Use a number from 1 to 100.", "maxItems");
  if (raw.topPlaces < 0 || raw.topPlaces > 20) throw invalid("Use a number from 0 to 20.", "topPlaces");
  return { ...raw, nameEn, nameAm, startsAt, endsAt };
}

/** Makes a day, or changes one. What shops already counted on stays: see below. */
export async function saveDay(actorId: number, id: number | null, raw: DayInput): Promise<number> {
  const d = cleanDay(raw);
  return db.transaction(async (tx) => {
    // One change at a time, so two days can't be put on the same hours at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:deal-days'))`);
    const now = Date.now();
    const [old] =
      id === null ? [] : await tx.select().from(dealDays).where(eq(dealDays.id, id)).for("update");
    if (id !== null && !old) throw noDay();
    if (old?.cancelledAt || (old && old.endsAt.getTime() <= now))
      throw new ApiError(409, "conflict", "This Deals day is over.");
    const startMoves = !old || old.startsAt.getTime() !== d.startsAt.getTime();
    if (startMoves && d.startsAt.getTime() < now - 5 * 60_000)
      throw invalid("Choose a start from now on.", "startsAt");
    if (d.endsAt.getTime() <= now) throw invalid("Choose an end that is still ahead.", "endsAt");
    if (old) {
      const [sent] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(dealItems)
        .where(and(eq(dealItems.dealId, old.id), inArray(dealItems.status, ["waiting", "approved"])));
      const begun = old.startsAt.getTime() <= now;
      if (startMoves && (begun || sent!.n > 0))
        throw invalid("The start can't change any more: shops have sent items.", "startsAt");
      // Items were checked against the smaller discount: a bigger one would make them wrong.
      if (d.minPercent > old.minPercent && sent!.n > 0)
        throw invalid("Shops have sent items, so the smallest discount can only go down.", "minPercent");
      // A shop agreed to its deal price until this moment, and can't leave once the day has begun.
      if (d.endsAt.getTime() > old.endsAt.getTime() && sent!.n > 0)
        throw invalid("Shops have sent items, so the end can only come earlier.", "endsAt");
      const [tops] = await tx.execute<{ n: number }>(sql`select ${topsOf(old.id)} as n`);
      if (d.topPlaces < Number(tops!.n))
        throw invalid("More top places than that are already taken.", "topPlaces");
    }
    const [same] = await tx
      .select({ id: dealDays.id })
      .from(dealDays)
      .where(
        and(
          isNull(dealDays.cancelledAt),
          sql`${dealDays.startsAt} < ${d.endsAt.toISOString()}::timestamptz
            and ${dealDays.endsAt} > ${d.startsAt.toISOString()}::timestamptz`,
          id === null ? undefined : ne(dealDays.id, id),
        ),
      )
      .limit(1);
    if (same) throw new ApiError(409, "conflict", "Another Deals day runs at that time.");
    const [row] =
      id === null
        ? await tx
            .insert(dealDays)
            .values({ ...d, createdBy: actorId })
            .returning({ id: dealDays.id })
        : await tx.update(dealDays).set(d).where(eq(dealDays.id, id)).returning({ id: dealDays.id });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: id === null ? "platform.deal_make" : "platform.deal_change",
      target: `deal:${row!.id}`,
      data: { ...raw, note: d.nameEn },
    });
    return row!.id;
  });
}

/** Calls a day off: its prices stop at once, and paid top places are paid back. */
export async function cancelDay(actorId: number, id: number, rawNote: string) {
  const note = rawNote.trim().replace(/\s+/g, " ").slice(0, 300);
  if (note.length < 5) throw invalid("Write a short reason for the shops.", "note");
  await db.transaction(async (tx) => {
    const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, id)).for("update");
    if (!d) throw noDay();
    if (d.cancelledAt || d.endsAt.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "This Deals day is over.");
    await tx
      .update(dealDays)
      .set({ cancelledAt: sql`now()`, cancelNote: note })
      .where(eq(dealDays.id, id));
    const sent = await tx
      .selectDistinct({ shopId: dealItems.shopId })
      .from(dealItems)
      .where(and(eq(dealItems.dealId, id), inArray(dealItems.status, ["waiting", "approved"])));
    await payBackTops(tx, eq(dealItems.dealId, id), actorId, note);
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.deal_cancel",
      target: `deal:${id}`,
      data: { note },
    });
    for (const s of sent)
      await tellShop(
        tx,
        s.shopId,
        `deal${id}:cancelled`,
        both(
          `${d.nameEn} was called off.\n\nReason: ${note}\n\nYour items stay at their normal price.`,
          `${d.nameAm} ተሰርዟል።\n\nምክንያት፦ ${note}\n\nዕቃዎችዎ በመደበኛ ዋጋቸው ይቆያሉ።`,
        ),
      );
  });
}

/** The money of these items' top places goes back: staff see it under "To refund". */
export async function payBackTops(tx: Tx, which: SQL, staffId: number | null, reason: string) {
  const items = await tx
    .select({ id: dealItems.id })
    .from(dealItems)
    .where(which)
    .orderBy(dealItems.id)
    .for("update");
  if (!items.length) return 0;
  const ids = items.map((i) => i.id);
  await tx
    .update(dealItems)
    .set({ top: false })
    .where(and(inArray(dealItems.id, ids), eq(dealItems.top, true)));
  const back = await tx
    .update(payments)
    .set({
      status: "to_refund",
      decidedBy: staffId,
      decidedAt: sql`now()`,
      note: reason.slice(0, 300),
      updatedAt: sql`now()`,
    })
    .where(and(inArray(payments.dealItemId, ids), inArray(payments.status, ["waiting", "confirmed"])))
    .returning({ id: payments.id, shopId: payments.shopId, amountSantim: payments.amountSantim });
  for (const p of back)
    await tellShop(
      tx,
      p.shopId!,
      `pay${p.id}:deal_back`,
      both(
        `The top place you paid for (${formatEtb(p.amountSantim)}) isn't used. We will send the money back to you.`,
        `የከፈሉበት የላይ ቦታ (${etbAm(p.amountSantim)}) አልተጠቀመም። ገንዘቡን መልሰን እንልክልዎታለን።`,
      ),
    );
  return back.length;
}

async function tellShop(tx: Tx, shopId: number, key: string, text: Say, people?: number[]) {
  const [shop] = await tx.select({ code: shops.code }).from(shops).where(eq(shops.id, shopId));
  for (const o of people ?? (await ownersOf(shopId, tx)))
    await queueMessage(tx, {
      chatId: o,
      dedupeKey: `${key}:${shopId}:${o}`,
      text,
      buttons: [
        [
          {
            text: both("Deals day", "የቅናሽ ቀን"),
            url: manageDealsLink(env.TELEGRAM_BOT_USERNAME, shop!.code),
          },
        ],
      ],
    });
}

const countOf = (status: "waiting" | "approved") => sql<number>`(select count(*) from ${dealItems} i
  where i.deal_id = ${sql`"deal_days"."id"`} and i.status = ${status})::int`;

/** Every day for the team, the ones ahead first. */
export async function adminDays() {
  const rows = await db
    .select({ day: dealDays, state: stateOf, waiting: countOf("waiting"), approved: countOf("approved") })
    .from(dealDays)
    .orderBy(desc(dealDays.startsAt))
    .limit(50);
  const rank = { running: 0, coming: 1, over: 2, cancelled: 2 };
  return {
    now: new Date().toISOString(),
    on: await isOn("deals"),
    days: rows
      .map((r) => ({ ...adminDayView(r.day), state: r.state, waiting: r.waiting, approved: r.approved }))
      .sort((a, b) => rank[a.state] - rank[b.state]),
  };
}
const adminDayView = (d: Day) => ({
  ...dayView(d),
  tell: d.tell,
  toldAt: d.toldAt?.toISOString() ?? null,
  cancelNote: d.cancelNote,
});

/** Items waiting for the team, for the number on its home page. */
export async function dealsToCheck(): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(dealItems)
    .innerJoin(dealDays, eq(dealDays.id, dealItems.dealId))
    .where(
      and(eq(dealItems.status, "waiting"), isNull(dealDays.cancelledAt), sql`${dealDays.endsAt} > now()`),
    );
  return r?.n ?? 0;
}

// ── Items of a day, as shops and the team see them ───────────

async function itemRows(where: SQL, order: SQL[], limit: number, conn: Conn = db) {
  const rows = await conn
    .select({
      item: dealItems,
      publicId: products.publicId,
      name: products.name,
      productStatus: products.status,
      photo: photoOf,
      shop: { id: shops.id, code: shops.code, name: shops.name, status: shops.status },
      topPaying: sql<boolean>`exists (select 1 from ${payments} where ${payments.dealItemId} = ${dealItems.id}
        and ${payments.status} = 'waiting')`,
      sold: soldOf,
    })
    .from(dealItems)
    .innerJoin(products, and(eq(products.shopId, dealItems.shopId), eq(products.id, dealItems.productId)))
    .innerJoin(shops, eq(shops.id, dealItems.shopId))
    .where(where)
    .orderBy(...order)
    .limit(limit);
  const prices = rows.length
    ? await conn
        .select({
          itemId: dealPrices.dealItemId,
          variantId: dealPrices.variantId,
          options: variants.options,
          priceSantim: dealPrices.priceSantim,
          fromSantim: dealPrices.fromSantim,
          normalSantim: variants.priceSantim,
        })
        .from(dealPrices)
        .innerJoin(variants, eq(variants.id, dealPrices.variantId))
        .where(
          inArray(
            dealPrices.dealItemId,
            rows.map((r) => r.item.id),
          ),
        )
        .orderBy(variants.sort, variants.id)
    : [];
  return rows.map((r) => ({
    id: r.item.id,
    publicId: r.publicId,
    name: r.name,
    photo: mediaUrl(r.photo),
    shop: { id: r.shop.id, code: r.shop.code, name: r.shop.name },
    status: r.item.status as "waiting" | "approved" | "declined" | "withdrawn",
    note: r.item.note,
    /** Not shown to buyers now: the shop isn't open, or hid the item. */
    hidden: r.shop.status !== "open" || r.productStatus !== "active",
    top: r.item.top ? ("yes" as const) : r.topPaying ? ("checking" as const) : null,
    knownSince: r.item.knownSince?.toISOString() ?? null,
    sold: r.sold,
    sentAt: r.item.createdAt.toISOString(),
    prices: prices
      .filter((p) => p.itemId === r.item.id)
      .map(({ itemId: _i, ...p }) => ({ ...p, percent: percentOff(p.fromSantim, p.priceSantim) })),
  }));
}

/** Pieces sold at the deal price, from the orders themselves (cancelled ones don't count). */
const soldOf = sql<number>`coalesce((select sum(oi.qty) from order_items oi
  join orders o on o.id = oi.order_id and o.status <> 'cancelled'
  where oi.deal_item_id = ${sql`"deal_items"."id"`}), 0)::int`;

export async function adminDay(id: number, tab: "waiting" | "approved" | "other", before?: number) {
  const [row] = await db
    .select({ day: dealDays, state: stateOf, waiting: countOf("waiting"), approved: countOf("approved") })
    .from(dealDays)
    .where(eq(dealDays.id, id));
  if (!row) throw noDay();
  const LIMIT = 40;
  const items = await itemRows(
    and(
      eq(dealItems.dealId, id),
      tab === "other" ? inArray(dealItems.status, ["declined", "withdrawn"]) : eq(dealItems.status, tab),
      before ? sql`${dealItems.id} < ${before}` : undefined,
    )!,
    [desc(dealItems.id)],
    LIMIT + 1,
  );
  return {
    now: new Date().toISOString(),
    day: { ...adminDayView(row.day), state: row.state, waiting: row.waiting, approved: row.approved },
    items: items.slice(0, LIMIT),
    more: items.length > LIMIT,
  };
}

/** The team approves an item, or declines it with a reason. */
export async function decideItem(
  staffId: number,
  itemId: number,
  decision: { ok: true } | { ok: false; note: string },
) {
  const note = decision.ok ? null : decision.note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (note !== null && note.length < 5) throw invalid("Write a short reason for the shop.", "note");
  const [at] = await db.select({ dealId: dealItems.dealId }).from(dealItems).where(eq(dealItems.id, itemId));
  if (!at) throw new ApiError(404, "not_found", "This item wasn't found.");
  return db.transaction(async (tx) => {
    const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, at.dealId)).for("share");
    const [i] = await tx.select().from(dealItems).where(eq(dealItems.id, itemId)).for("update");
    if (!d || !i) throw new ApiError(404, "not_found", "This item wasn't found.");
    await refuseOwnShop(
      tx,
      i.shopId,
      staffId,
      "Another staff member must decide about a shop you work or worked for.",
    );
    if (d.cancelledAt || d.endsAt.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "This Deals day is over.");
    // An approved item can still be taken out, when something is found later.
    if (!(i.status === "waiting" || (i.status === "approved" && note !== null)))
      throw new ApiError(409, "conflict", "Someone already decided this.");
    if (decision.ok) await recheck(tx, d, i);
    await tx
      .update(dealItems)
      .set({
        status: decision.ok ? "approved" : "declined",
        note,
        decidedBy: staffId,
        decidedAt: sql`now()`,
      })
      .where(eq(dealItems.id, itemId));
    if (note !== null) await payBackTops(tx, eq(dealItems.id, itemId), staffId, note);
    const [p] = await tx.select({ name: products.name }).from(products).where(eq(products.id, i.productId));
    await tx.insert(auditLog).values({
      shopId: i.shopId,
      actorUserId: staffId,
      action: decision.ok ? "platform.deal_approve" : "platform.deal_decline",
      target: `deal_item:${itemId}`,
      data: { note: note ?? p!.name, item: p!.name, dealId: d.id },
    });
    await tellShop(
      tx,
      i.shopId,
      `deal_item${itemId}:${decision.ok ? "yes" : "no"}:${i.createdAt.getTime()}`,
      decision.ok
        ? both(
            `"${p!.name}" is in ${d.nameEn}. Its price changes by itself on ${momentBoth(d.startsAt).en} and goes back on ${momentBoth(d.endsAt).en}.`,
            `"${p!.name}" ${d.nameAm} ውስጥ ገብቷል። ዋጋው ${momentBoth(d.startsAt).am} ላይ በራሱ ይቀየራል፤ ${momentBoth(d.endsAt).am} ላይ ይመለሳል።`,
          )
        : both(
            `We can't put "${p!.name}" in ${d.nameEn}.\n\nReason: ${note}`,
            `"${p!.name}"ን ${d.nameAm} ውስጥ ማስገባት አንችልም።\n\nምክንያት፦ ${note}`,
          ),
      await peopleFor(tx, i),
    );
    return d.id;
  });
}

/** The owner, and who sent the item if they are still on the team. */
async function peopleFor(tx: Tx, i: Item): Promise<number[]> {
  const still = await tx.execute<{ user_id: string }>(
    sql`select user_id from shop_members where shop_id = ${i.shopId} and user_id = ${i.sentBy}`,
  );
  return [...new Set([...(await ownersOf(i.shopId, tx)), ...still.map((r) => Number(r.user_id))])];
}

/** The shop may have lowered its normal price since it sent the item: then the discount is too small. */
async function recheck(tx: Tx, d: Day, i: Item) {
  const now = new Map(
    (await lowestPrices(sql`v.product_id = ${i.productId}`, tx)).map((v) => [v.id, v.lowestSantim]),
  );
  const prices = await tx.select().from(dealPrices).where(eq(dealPrices.dealItemId, i.id));
  for (const p of prices) {
    const lowest = now.get(p.variantId);
    if (lowest === undefined || lowest >= p.fromSantim) continue;
    if (p.priceSantim > highest(lowest, d.minPercent))
      throw new ApiError(
        409,
        "conflict",
        "The shop lowered its normal price since, so the discount is too small now. Decline it and say so.",
      );
    await tx
      .update(dealPrices)
      .set({ fromSantim: lowest })
      .where(and(eq(dealPrices.dealItemId, i.id), eq(dealPrices.variantId, p.variantId)));
  }
}

// ── Shops ────────────────────────────────────────────────────

/** Days a shop can still take part in, and what it sent. */
export async function shopDays(shop: Shop, shopId: ShopId) {
  const rows = await db
    .select({
      day: dealDays,
      state: stateOf,
      waiting: sql<number>`(select count(*) from ${dealItems} i where i.deal_id = ${sql`"deal_days"."id"`}
        and i.shop_id = ${shopId} and i.status = 'waiting')::int`,
      approved: sql<number>`(select count(*) from ${dealItems} i where i.deal_id = ${sql`"deal_days"."id"`}
        and i.shop_id = ${shopId} and i.status = 'approved')::int`,
    })
    .from(dealDays)
    .where(and(isNull(dealDays.cancelledAt), sql`${dealDays.endsAt} > now() - interval '30 days'`))
    .orderBy(asc(dealDays.startsAt))
    .limit(30);
  return {
    now: new Date().toISOString(),
    on: await isOn("deals"),
    allowed: await planAllows(shopId, "deals"),
    takesOrders: (await kindOf(shop.type)).mode !== "ask",
    days: rows
      // A day that is over shows only to shops that were in it.
      .filter((r) => r.state !== "over" || r.approved > 0)
      .map((r) => ({ ...dayView(r.day), state: r.state, waiting: r.waiting, approved: r.approved })),
  };
}

export async function shopDay(shop: Shop, shopId: ShopId, dealId: number) {
  const [row] = await db
    .select({ day: dealDays, state: stateOf, tops: topsOf(sql`"deal_days"."id"`) })
    .from(dealDays)
    .where(eq(dealDays.id, dealId));
  if (!row) throw noDay();
  const billing = await getBilling();
  return {
    now: new Date().toISOString(),
    on: await isOn("deals"),
    allowed: await planAllows(shopId, "deals"),
    takesOrders: (await kindOf(shop.type)).mode !== "ask",
    day: { ...dayView(row.day), state: row.state, cancelNote: row.day.cancelNote },
    topLeft: Math.max(0, row.day.topPlaces - row.tops),
    payTo: billing.payTo,
    methods: payMethods(billing),
    items: await itemRows(
      inShop(dealItems.shopId, shopId, eq(dealItems.dealId, dealId)),
      [asc(dealItems.id)],
      200,
    ),
  };
}

/** The shop's items to pick from, each with the highest price the day allows. */
export async function dealChoices(shopId: ShopId, dealId: number, q?: string) {
  const [d] = await db.select().from(dealDays).where(eq(dealDays.id, dealId));
  if (!d) throw noDay();
  const words = q ? normalizeSearch(q).slice(0, 60) : "";
  const rows = await db
    .select({
      id: products.id,
      publicId: products.publicId,
      name: products.name,
      photo: photoOf,
      left: sql<number>`coalesce((select sum(s.on_hand - s.held) from variant_stock s
        join variants v on v.id = s.variant_id
        where v.product_id = products.id and v.active), 0)::int`,
    })
    .from(products)
    .where(
      inShop(
        products.shopId,
        shopId,
        eq(products.status, "active"),
        eq(products.priceUnit, "item"),
        isNull(products.deletedAt),
        words
          ? sql`${products.searchText} ilike ${`%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`
          : undefined,
        sql`not exists (select 1 from ${dealItems} where ${dealItems.dealId} = ${dealId}
          and ${dealItems.productId} = ${products.id} and ${dealItems.status} in ('waiting', 'approved'))`,
      ),
    )
    .orderBy(desc(products.id))
    .limit(40);
  const vs = rows.length
    ? await lowestPrices(
        sql`v.product_id in (${sql.join(
          rows.map((r) => sql`${r.id}`),
          sql`, `,
        )})`,
      )
    : [];
  return {
    items: rows.flatMap(({ id, photo, ...r }) => {
      const mine = vs.filter((v) => v.productId === id);
      if (!mine.length) return [];
      return [
        {
          ...r,
          photo: mediaUrl(photo),
          knownSince: oldest(mine.map((v) => v.knownSince))?.toISOString() ?? null,
          variants: mine.map((v) => ({
            id: v.id,
            options: v.options,
            priceSantim: v.priceSantim,
            lowestSantim: v.lowestSantim,
            mostSantim: highest(v.lowestSantim, d.minPercent),
          })),
        },
      ];
    }),
  };
}

export type ItemInput =
  | { publicId: string; percent: number }
  | { publicId: string; prices: Array<{ variantId: number; priceSantim: number }> };

/** A shop sends items to be checked. One sent before is sent again with its new prices. */
export async function sendItems(
  shop: Shop,
  shopId: ShopId,
  userId: number,
  dealId: number,
  input: ItemInput[],
) {
  await requireOn("deals");
  if (!(await planAllows(shopId, "deals")))
    throw new ApiError(409, "plan_limit", "Deals day comes with a bigger plan.");
  if ((await kindOf(shop.type)).mode === "ask")
    throw new ApiError(409, "conflict", "This shop takes requests, not orders.");
  await db.transaction(async (tx) => {
    const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, dealId)).for("share");
    if (!d) throw noDay();
    if (d.cancelledAt || d.endsAt.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "This Deals day is over.");
    // One sending at a time per shop, so the most items of one shop can't be passed.
    const [open] = await tx
      .select({ status: shops.status, name: shops.name })
      .from(shops)
      .where(eq(shops.id, shopId))
      .for("no key update");
    if (open?.status !== "open")
      throw new ApiError(409, "conflict", "Your shop must be open to buyers to take part.");
    const ids: number[] = [];
    const names: string[] = [];
    for (const raw of input) {
      const [p] = await tx
        .select({ id: products.id, name: products.name, priceUnit: products.priceUnit })
        .from(products)
        .where(
          inShop(
            products.shopId,
            shopId,
            eq(products.publicId, raw.publicId),
            eq(products.status, "active"),
            isNull(products.deletedAt),
          ),
        )
        .for("share");
      if (!p || p.priceUnit !== "item")
        throw new ApiError(422, "validation_failed", "Choose items buyers can see.", { item: raw.publicId });
      const vs = await lowestPrices(sql`v.shop_id = ${shopId} and v.product_id = ${p.id}`, tx);
      const typed = "prices" in raw ? new Map(raw.prices.map((x) => [x.variantId, x.priceSantim])) : null;
      const prices = vs.map((v) => {
        const most = highest(v.lowestSantim, d.minPercent);
        const price = typed ? typed.get(v.id) : highest(v.lowestSantim, (raw as { percent: number }).percent);
        if (price === undefined || !(price >= 100))
          throw new ApiError(422, "validation_failed", `Give a price for every version of ${p.name}.`, {
            item: raw.publicId,
          });
        if (price > most)
          throw new ApiError(
            422,
            "validation_failed",
            `${p.name} must be ETB ${(most / 100).toLocaleString("en-US")} or less: at least ${d.minPercent}% below its lowest price of the last 30 days, ETB ${(v.lowestSantim / 100).toLocaleString("en-US")}.`,
            { item: raw.publicId, mostSantim: most, variantId: v.id },
          );
        return { variantId: v.id, priceSantim: price, fromSantim: v.lowestSantim };
      });
      if (!prices.length)
        throw new ApiError(422, "validation_failed", "Choose items buyers can see.", { item: raw.publicId });
      const again = {
        status: "waiting",
        note: null,
        sentBy: userId,
        decidedBy: null,
        decidedAt: null,
        knownSince: oldest(vs.map((v) => v.knownSince)),
        createdAt: sql`now()`,
      };
      const [i] = await tx
        .insert(dealItems)
        .values({ dealId, shopId, productId: p.id, ...again })
        .onConflictDoUpdate({
          target: [dealItems.dealId, dealItems.productId],
          set: again,
          // While the day runs, an approved price stays as buyers see it.
          setWhere: sql`${dealItems.status} <> 'approved' or ${d.startsAt.toISOString()}::timestamptz > now()`,
        })
        .returning({ id: dealItems.id });
      if (!i) throw new ApiError(409, "conflict", "The price can't change while the day is running.");
      await tx.delete(dealPrices).where(eq(dealPrices.dealItemId, i.id));
      await tx.insert(dealPrices).values(prices.map((x) => ({ ...x, dealItemId: i.id, shopId })));
      ids.push(i.id);
      names.push(p.name);
    }
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(dealItems)
      .where(
        inShop(
          dealItems.shopId,
          shopId,
          eq(dealItems.dealId, dealId),
          inArray(dealItems.status, ["waiting", "approved"]),
        ),
      );
    if (n!.n > d.maxItems)
      throw new ApiError(422, "validation_failed", `At most ${d.maxItems} items from one shop.`, {
        items: "Many",
      });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: "deals.send",
      target: `deal:${dealId}`,
      data: { items: names },
    });
    for (const id of await checkers(tx))
      await queueMessage(tx, {
        chatId: id,
        dedupeKey: `deal${dealId}:staff:${ids[ids.length - 1]}:${Date.now()}:${id}`,
        text: both(
          `${open.name} sent ${ids.length === 1 ? "an item" : `${ids.length} items`} for ${d.nameEn}.`,
          `${open.name} ለ${d.nameAm} ${ids.length} ዕቃ ልኳል።`,
        ),
        buttons: [
          [{ text: both("Check it", "ይመልከቱ"), url: adminDealLink(env.TELEGRAM_BOT_USERNAME, dealId) }],
        ],
      });
  });
}

/** The shop takes an item out, until the day starts. A paid top place is paid back. */
export async function withdrawItem(shopId: ShopId, userId: number, itemId: number): Promise<number> {
  const [at] = await db
    .select({ dealId: dealItems.dealId })
    .from(dealItems)
    .where(inShop(dealItems.shopId, shopId, eq(dealItems.id, itemId)));
  if (!at) throw new ApiError(404, "not_found", "This item wasn't found.");
  await db.transaction(async (tx) => {
    const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, at.dealId)).for("share");
    const [i] = await tx.select().from(dealItems).where(eq(dealItems.id, itemId)).for("update");
    if (i!.status !== "waiting" && i!.status !== "approved")
      throw new ApiError(409, "conflict", "This item isn't in the Deals day any more.");
    if (i!.status === "approved" && d!.startsAt.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "The day has started, so the item stays until it ends.");
    await tx.update(dealItems).set({ status: "withdrawn" }).where(eq(dealItems.id, itemId));
    await payBackTops(tx, eq(dealItems.id, itemId), null, "The shop took the item out.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: "deals.withdraw",
      target: `deal_item:${itemId}`,
    });
  });
  return at.dealId;
}

/**
 * Takes a shop's items, or one item, out of the days ahead (shop or item deleted). A shop that is
 * only paused needs nothing: its items don't show until it is open again.
 */
export async function leaveDeals(
  tx: Tx,
  shopId: number,
  actorId: number,
  reason: string,
  productId?: number,
) {
  const which = and(
    eq(dealItems.shopId, shopId),
    productId ? eq(dealItems.productId, productId) : undefined,
    inArray(dealItems.status, ["waiting", "approved"]),
    sql`${dealItems.dealId} in (select ${dealDays.id} from ${dealDays} where ${dealDays.cancelledAt} is null and ${dealDays.endsAt} > now())`,
  )!;
  await payBackTops(tx, which, actorId, reason);
  await tx.update(dealItems).set({ status: "withdrawn" }).where(which);
}

/** An item with a paid top place on a day that isn't over can't be deleted by its shop. */
export async function hasTopPlace(tx: Tx, productId: number): Promise<boolean> {
  const rows = await tx
    .select({ id: dealItems.id })
    .from(dealItems)
    .innerJoin(dealDays, eq(dealDays.id, dealItems.dealId))
    .where(
      and(
        eq(dealItems.productId, productId),
        isNull(dealDays.cancelledAt),
        sql`${dealDays.endsAt} > now()`,
        sql`(${dealItems.top} or exists (select 1 from ${payments}
          where ${payments.dealItemId} = ${dealItems.id} and ${payments.status} = 'waiting'))`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// ── Top places ───────────────────────────────────────────────

export interface TopInput {
  method: PayMethod;
  reference: string;
  receiptKey: string;
  /** What the owner saw and paid; refused if the price changed meanwhile. */
  amountSantim: number;
}

/** The owner pays for a top place; staff check the receipt on the Payments page. */
export async function buyTopPlace(shopId: ShopId, userId: number, itemId: number, raw: TopInput) {
  await requireOn("deals");
  const billing = await getBilling();
  if (!payMethods(billing).includes(raw.method)) throw invalid("Choose how you paid.", "method");
  const reference = cleanReference(raw.reference);
  const [at] = await db
    .select({ dealId: dealItems.dealId })
    .from(dealItems)
    .where(inShop(dealItems.shopId, shopId, eq(dealItems.id, itemId)));
  if (!at) throw new ApiError(404, "not_found", "This item wasn't found.");
  if (!receiptBelongsTo(raw.receiptKey, shopId) || !(await paperExists(raw.receiptKey, true)))
    throw new ApiError(422, "validation_failed", "The receipt photo didn't arrive. Add it again.", {
      receipt: "Missing",
    });
  try {
    await db.transaction(async (tx) => {
      // The day's row makes buyers of places take turns, so the last place is sold once.
      const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, at.dealId)).for("update");
      const [i] = await tx.select().from(dealItems).where(eq(dealItems.id, itemId)).for("update");
      if (!d || !i) throw noDay();
      if (d.cancelledAt || d.endsAt.getTime() <= Date.now())
        throw new ApiError(409, "conflict", "This Deals day is over.");
      if (i.status !== "waiting" && i.status !== "approved")
        throw new ApiError(409, "conflict", "This item isn't in the Deals day any more.");
      if (raw.amountSantim !== d.topSantim)
        throw new ApiError(
          409,
          "conflict",
          `The price is now ETB ${(d.topSantim / 100).toLocaleString("en-US")}. Check it and send again.`,
          { amount: "Changed" },
        );
      const [waiting] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.dealItemId, itemId), eq(payments.status, "waiting")));
      if (i.top || waiting) throw new ApiError(409, "conflict", "This item already has a top place.");
      const [tops] = await tx.execute<{ n: number }>(sql`select ${topsOf(d.id)} as n`);
      if (d.topSantim <= 0 || Number(tops!.n) >= d.topPlaces)
        throw new ApiError(409, "conflict", "All top places are taken.", { top: "Taken" });
      const [pay] = await tx
        .insert(payments)
        .values({
          kind: "deal",
          shopId,
          dealItemId: itemId,
          amountSantim: d.topSantim,
          method: raw.method,
          reference,
          receiptKey: raw.receiptKey,
          submittedBy: userId,
        })
        .returning({ id: payments.id });
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: userId,
        action: "deals.top",
        target: `payment:${pay!.id}`,
        data: { itemId, amountSantim: d.topSantim, method: raw.method },
      });
      const [shop] = await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, shopId));
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pay${pay!.id}:staff:${id}`,
          text: both(
            `New payment to check: ${shop!.name}, a top place on ${d.nameEn}, ${formatEtb(d.topSantim)} by ${raw.method === "telebirr" ? "Telebirr" : "bank"}.`,
            `የሚረጋገጥ አዲስ ክፍያ፦ ${shop!.name}፣ በ${d.nameAm} የላይ ቦታ፣ ${etbAm(d.topSantim)} በ${raw.method === "telebirr" ? "Telebirr" : "ባንክ"}።`,
          ),
          buttons: [
            [{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(env.TELEGRAM_BOT_USERNAME, pay!.id) }],
          ],
        });
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    throw err;
  }
  return at.dealId;
}

/** Staff found the money: the item goes first on the deals page (called by billing.ts confirmPayment). */
export async function confirmTopPlace(paymentId: number, staffId: number): Promise<number> {
  return db.transaction(async (tx) => {
    const [at] = await tx
      .select({ itemId: dealItems.id, dealId: dealItems.dealId })
      .from(payments)
      .innerJoin(dealItems, eq(dealItems.id, payments.dealItemId))
      .where(eq(payments.id, paymentId));
    if (!at) throw new ApiError(404, "not_found", "Payment not found.");
    const [d] = await tx.select().from(dealDays).where(eq(dealDays.id, at.dealId)).for("share");
    const [i] = await tx.select().from(dealItems).where(eq(dealItems.id, at.itemId)).for("update");
    const [p] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update");
    if (p!.status !== "waiting") throw new ApiError(409, "conflict", "This payment was already checked.");
    await refuseOwnPayment(tx, p!, staffId);
    if (d!.endsAt.getTime() <= Date.now() || (i!.status !== "waiting" && i!.status !== "approved"))
      throw new ApiError(
        409,
        "conflict",
        'This Deals day is over. Reject this payment with "Money received, send it back" on.',
      );
    // A top place for an item that is never shown would be paid for nothing.
    if (i!.status === "waiting")
      throw new ApiError(409, "conflict", "Decide about the item first, then confirm this payment.");
    await tx.update(dealItems).set({ top: true }).where(eq(dealItems.id, i!.id));
    await tx
      .update(payments)
      .set({
        status: "confirmed",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        coveredFrom: d!.startsAt,
        coveredUntil: d!.endsAt,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, paymentId));
    await tx.insert(auditLog).values({
      shopId: i!.shopId,
      actorUserId: staffId,
      action: "billing.confirm",
      target: `payment:${paymentId}`,
      data: { dealItemId: i!.id },
    });
    await tellShop(
      tx,
      i!.shopId,
      `pay${paymentId}:confirmed`,
      both(
        `Payment received, thank you. Your item has a top place on ${d!.nameEn}.`,
        `ክፍያው ደርሷል፣ እናመሰግናለን። ዕቃዎ በ${d!.nameAm} የላይ ቦታ አለው።`,
      ),
    );
    return paymentId;
  });
}

// ── Buyers ───────────────────────────────────────────────────

/** Items of a day that buyers see now: an open shop, an item on sale, a price below the normal one. */
const shown = (dealId: number) =>
  and(
    eq(dealItems.dealId, dealId),
    eq(dealItems.status, "approved"),
    eq(shops.status, "open"),
    eq(products.status, "active"),
    sql`exists (select 1 from ${dealPrices} join ${variants} on ${variants.id} = ${dealPrices.variantId}
      where ${dealPrices.dealItemId} = ${dealItems.id} and ${variants.active}
        and ${dealPrices.priceSantim} < ${variants.priceSantim})`,
  );

const AHEAD_DAYS = 7;

/** The day that runs now, or the next one if it starts within a week. */
export async function dayNow() {
  if (!(await isOn("deals")) || !(await isOn("marketplace"))) return null;
  const [row] = await db
    .select({ day: dealDays, state: stateOf })
    .from(dealDays)
    .where(
      and(
        isNull(dealDays.cancelledAt),
        sql`${dealDays.endsAt} > now() and ${dealDays.startsAt} < now() + make_interval(days => ${AHEAD_DAYS})`,
      ),
    )
    .orderBy(asc(dealDays.startsAt))
    .limit(1);
  return row ? { ...row.day, running: row.state === "running" } : null;
}

const DEAL_PAGE = 40;

/** Cards of a running day: top places first, each with "42 of 60 sold". `listed`: for the website. */
export async function dealCards(
  dealId: number,
  opts: { type?: string; from?: number; limit?: number; listed?: boolean } = {},
) {
  const limit = opts.limit ?? DEAL_PAGE;
  const rows = await db
    .select({ productId: dealItems.productId, top: dealItems.top, sold: soldOf, publicId: products.publicId })
    .from(dealItems)
    .innerJoin(products, and(eq(products.shopId, dealItems.shopId), eq(products.id, dealItems.productId)))
    .innerJoin(shops, eq(shops.id, dealItems.shopId))
    .where(
      and(
        shown(dealId),
        opts.type ? eq(shops.type, opts.type) : undefined,
        opts.listed ? eq(shops.searchListed, true) : undefined,
      ),
    )
    .orderBy(desc(dealItems.top), asc(dealItems.decidedAt), asc(dealItems.id))
    .limit(limit + 1)
    .offset(opts.from ?? 0);
  const page = rows.slice(0, limit);
  if (!page.length) return { items: [], more: false };
  const ids = page.map((r) => r.productId);
  const list = sql.join(
    ids.map((id) => sql`${id}::int`),
    sql`, `,
  );
  const cards = await productCards(
    inArray(products.id, ids),
    [sql`array_position(array[${list}], ${products.id})`],
    limit,
  );
  const left = new Map(
    (
      await db
        .select({
          id: variants.productId,
          n: sql<number>`coalesce(sum(${variantStock.onHand} - ${variantStock.held}), 0)::int`,
        })
        .from(variants)
        .leftJoin(variantStock, eq(variantStock.variantId, variants.id))
        .where(and(inArray(variants.productId, ids), eq(variants.active, true)))
        .groupBy(variants.productId)
    ).map((r) => [r.id, r.n]),
  );
  return {
    items: cards.flatMap((c) => {
      const r = page.find((x) => x.publicId === c.publicId);
      // The day ended, or the price changed, between the two reads.
      if (!r || !c.dealEndsAt) return [];
      return [{ ...c, top: r.top, sold: r.sold, of: r.sold + (left.get(r.productId) ?? 0) }];
    }),
    more: rows.length > limit,
  };
}

/** The block on Home, and the deals page. */
export async function dealsPage(userId: number, opts: { type?: string; from?: number; home?: boolean } = {}) {
  const now = new Date().toISOString();
  const d = await dayNow();
  if (!d) return { now, day: null, items: [], types: [], more: false, reminded: false };
  const [asked] = await db
    .select({ at: dealReminders.createdAt })
    .from(dealReminders)
    .where(and(eq(dealReminders.dealId, d.id), eq(dealReminders.userId, userId)));
  const { items, more } = d.running
    ? await dealCards(d.id, { type: opts.type, from: opts.from, limit: opts.home ? 8 : undefined })
    : { items: [], more: false };
  const types = opts.home
    ? []
    : await db
        .select({ type: shops.type, n: sql<number>`count(*)::int` })
        .from(dealItems)
        .innerJoin(products, and(eq(products.shopId, dealItems.shopId), eq(products.id, dealItems.productId)))
        .innerJoin(shops, eq(shops.id, dealItems.shopId))
        .where(shown(d.id))
        .groupBy(shops.type)
        .orderBy(desc(sql`count(*)`), asc(shops.type));
  const { tell: _t, ...day } = { ...dayView(d), tell: d.tell };
  return {
    now,
    day: { ...day, running: d.running },
    items,
    types,
    more,
    reminded: asked !== undefined,
  };
}

/** "Remind me": one message when the day starts, if the person lets the bot write. */
export async function remind(userId: number, dealId: number, on: boolean) {
  if (!on) {
    await db
      .delete(dealReminders)
      .where(and(eq(dealReminders.dealId, dealId), eq(dealReminders.userId, userId)));
    return;
  }
  await requireOn("deals");
  const [d] = await db.select({ state: stateOf }).from(dealDays).where(eq(dealDays.id, dealId));
  if (!d) throw noDay();
  if (d.state !== "coming") throw new ApiError(409, "conflict", "This Deals day has already started.");
  await db.insert(dealReminders).values({ dealId, userId }).onConflictDoNothing();
}

/**
 * When a day starts: one message to everyone who asked, and, if the team turned that on, to people
 * who follow a shop in it. Written in one go, so a stopped server never leaves half of them out, and
 * sent in the slow lane ("many:…", jobs/runner.ts) so a shop's new orders are never late.
 */
export async function tellStarted(): Promise<number> {
  if (!(await isOn("deals"))) return 0;
  const due = await db
    .select({ id: dealDays.id })
    .from(dealDays)
    .where(
      and(
        isNull(dealDays.toldAt),
        isNull(dealDays.cancelledAt),
        sql`${dealDays.startsAt} <= now() and ${dealDays.endsAt} > now()`,
      ),
    );
  let told = 0;
  for (const { id } of due)
    told += await db.transaction(async (tx) => {
      // Only one server copy wins this.
      const [d] = await tx
        .update(dealDays)
        .set({ toldAt: sql`now()` })
        .where(and(eq(dealDays.id, id), isNull(dealDays.toldAt), isNull(dealDays.cancelledAt)))
        .returning();
      if (!d) return 0;
      const [n] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(dealItems)
        .where(and(eq(dealItems.dealId, id), eq(dealItems.status, "approved")));
      if (!n!.n) return 0;
      const message = (text: string, button: string) =>
        JSON.stringify({
          text,
          link_preview_options: { is_disabled: true },
          reply_markup: {
            inline_keyboard: [[{ text: button, url: dealsLink(env.TELEGRAM_BOT_USERNAME) }]],
          },
        });
      const en = message(
        `${d.nameEn} has started: lower prices until ${momentBoth(d.endsAt).en}.`,
        "See the deals",
      );
      const am = message(`${d.nameAm} ተጀምሯል፦ እስከ ${momentBoth(d.endsAt).am} ዝቅተኛ ዋጋ።`, "ቅናሾቹን ይመልከቱ");
      // Followers hear about it only while "Following shops" is on. Who asked to be told always does.
      const follows = await isOn("follows", tx);
      const followers = sql`union select f.user_id from shop_follows f
        where f.discounts and (f.muted_until is null or f.muted_until <= now())
          and f.shop_id in (select i.shop_id from deal_items i where i.deal_id = ${id} and i.status = 'approved')
          and not exists (select 1 from shop_members m where m.shop_id = f.shop_id and m.user_id = f.user_id)`;
      const rows = await tx.execute(sql`
        insert into ${outbox} (chat_id, method, payload, dedupe_key)
        select u.id, 'sendMessage', case when u.language = 'am' then ${am}::jsonb else ${en}::jsonb end,
          ${`many:deal${id}:`} || u.id
        from users u
        where u.can_message and u.unreachable_at is null
          and u.id in (select r.user_id from deal_reminders r where r.deal_id = ${id} ${d.tell && follows ? followers : sql``})
        on conflict (dedupe_key) do nothing returning id`);
      return rows.length;
    });
  return told;
}

/** Who asked to be reminded isn't kept after the day. */
export async function cleanDeals() {
  await db.execute(sql`delete from deal_reminders r using deal_days d
    where d.id = r.deal_id and (d.ends_at < now() - interval '1 day' or d.cancelled_at is not null)`);
}
