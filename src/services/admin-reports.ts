import { sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { applications, orderItems, orders, outbox, shops, type PlatformRole } from "../db/schema";
import { ApiError } from "../lib/errors";
import { both, dayBoth } from "../lib/say";
import { maskPhone } from "../lib/text";
import { shortName } from "./reviews";
import { buildXlsx, excelDay, type Cell, type Sheet } from "../lib/xlsx";

/**
 * Your super admin, step 3d-3: reports for any dates, and the same report as an Excel file that
 * the bot sends to the staff member's own chat.
 *
 * Every day is an Addis Ababa day. As on the dashboard, an order counts on the day it was placed,
 * a sale (cash for a delivered order) on the day it was delivered, and a cancellation on the day
 * it was cancelled. All staff may look: the screen shows totals only, and in the Excel order list
 * phone numbers are partly hidden for everyone but a super admin.
 */

export interface ReportRange {
  from: string;
  to: string;
}

export const MAX_DAYS = 366;
/** Longer ranges are shown by month, so the screen stays short. */
const DAY_BUCKETS_UP_TO = 62;
/** The Excel order list stops here; the summary says so when it does. */
export const MAX_ORDER_ROWS = 50_000;

const ADDIS_OFFSET_MS = 3 * 3600_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date in Addis Ababa, "2026-12-25". */
export function addisToday(now = new Date()): string {
  return new Date(now.getTime() + ADDIS_OFFSET_MS).toISOString().slice(0, 10);
}

const realDay = (s: string) => {
  if (!DAY.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const dayIndex = (s: string) => Date.parse(`${s}T00:00:00Z`) / 86_400_000;

/** The dates asked for, or this month so far. Both days are included. */
export function parseRange(
  from: string | undefined,
  to: string | undefined,
  now = new Date(),
): ReportRange & { days: number } {
  const today = addisToday(now);
  const f = from?.trim() || `${today.slice(0, 8)}01`;
  const t = to?.trim() || today;
  if (!realDay(f) || !realDay(t))
    throw new ApiError(422, "validation_failed", "Pick a start date and an end date.");
  if (f > t) throw new ApiError(422, "validation_failed", "The start date is after the end date.");
  if (f < "2024-01-01") throw new ApiError(422, "validation_failed", "Pick a start date from 2024 on.");
  const days = dayIndex(t) - dayIndex(f) + 1;
  if (days > MAX_DAYS) throw new ApiError(422, "validation_failed", `Pick at most ${MAX_DAYS} days.`);
  return { from: f, to: t, days };
}

const n = (v: unknown) => Number(v ?? 0);

/** SQL pieces for one range: start and end moments, and "in range" tests on the orders table "o". */
function window(r: ReportRange) {
  const start = sql`((${r.from}::date)::timestamp at time zone 'Africa/Addis_Ababa')`;
  const end = sql`((${r.to}::date + 1)::timestamp at time zone 'Africa/Addis_Ababa')`;
  const within = (col: SQL) => sql`(${col} >= ${start} and ${col} < ${end})`;
  return {
    start,
    end,
    within,
    placed: within(sql`o.created_at`),
    delivered: sql`(o.status = 'delivered' and ${within(sql`o.delivered_at`)})`,
    cancelled: sql`(o.status = 'cancelled' and ${within(sql`o.cancelled_at`)})`,
  };
}

async function summary(r: ReportRange) {
  const w = window(r);
  const [o] = await db.execute<Record<string, unknown>>(sql`
    select
      count(*) filter (where ${w.placed}) as placed,
      count(*) filter (where ${w.delivered}) as delivered,
      count(*) filter (where ${w.cancelled}) as cancelled,
      coalesce(sum(o.total_santim) filter (where ${w.delivered}), 0) as sales,
      coalesce(sum(o.delivery_fee_santim) filter (where ${w.delivered}), 0) as fees,
      count(distinct o.buyer_id) filter (where ${w.placed}) as buyers,
      count(distinct o.shop_id) filter (where ${w.placed}) as shops
    from ${orders} o
    where ${w.placed} or ${w.delivered} or ${w.cancelled}`);
  // First-time buyers: ordered in the range and never before it (looked up per buyer by index).
  const [first] = await db.execute<Record<string, unknown>>(sql`
    select count(*) as n from (
      select distinct o.buyer_id from ${orders} o where ${w.placed} and o.buyer_id is not null
    ) b
    where not exists (select 1 from ${orders} p where p.buyer_id = b.buyer_id and p.created_at < ${w.start})`);
  const [items] = await db.execute<Record<string, unknown>>(sql`
    select coalesce(sum(i.qty), 0) as n
    from ${orderItems} i join ${orders} o on o.id = i.order_id and o.shop_id = i.shop_id
    where ${w.delivered}`);
  const [s] = await db.execute<Record<string, unknown>>(sql`
    select count(*) as n from ${shops} s where ${w.within(sql`s.opened_at`)}`);
  const [a] = await db.execute<Record<string, unknown>>(sql`
    select
      count(*) filter (where ${w.within(sql`a.submitted_at`)}) as received,
      count(*) filter (where a.status = 'approved' and ${w.within(sql`a.decided_at`)}) as approved,
      count(*) filter (where a.status = 'declined' and ${w.within(sql`a.decided_at`)}) as declined
    from ${applications} a`);
  const delivered = n(o!.delivered);
  const sales = n(o!.sales);
  return {
    placed: n(o!.placed),
    delivered,
    cancelled: n(o!.cancelled),
    salesSantim: sales,
    deliveryFeesSantim: n(o!.fees),
    averageSantim: delivered ? Math.round(sales / delivered) : 0,
    itemsSold: n(items!.n),
    buyers: n(o!.buyers),
    newBuyers: n(first!.n),
    shopsWithOrders: n(o!.shops),
    shopsOpened: n(s!.n),
    requests: { received: n(a!.received), approved: n(a!.approved), declined: n(a!.declined) },
  };
}

export type ReportUnit = "day" | "month";

async function periods(r: ReportRange, unit: ReportUnit) {
  const w = window(r);
  // Our own words only, never from the request.
  const u = sql.raw(`'${unit}'`);
  const step = sql.raw(`interval '1 ${unit}'`);
  const tz = sql.raw(`'Africa/Addis_Ababa'`);
  const rows = await db.execute<Record<string, unknown>>(sql`
    with g as (
      select generate_series(date_trunc(${u}, ${r.from}::date::timestamp), ${r.to}::date::timestamp, ${step})::date as d
    ),
    p as (
      select date_trunc(${u}, o.created_at at time zone ${tz})::date as d, count(*) as n
      from ${orders} o where ${w.placed} group by 1
    ),
    dl as (
      select date_trunc(${u}, o.delivered_at at time zone ${tz})::date as d, count(*) as n, sum(o.total_santim) as s
      from ${orders} o where ${w.delivered} group by 1
    ),
    c as (
      select date_trunc(${u}, o.cancelled_at at time zone ${tz})::date as d, count(*) as n
      from ${orders} o where ${w.cancelled} group by 1
    )
    select to_char(g.d, 'YYYY-MM-DD') as d, coalesce(p.n, 0) as placed, coalesce(dl.n, 0) as delivered,
      coalesce(dl.s, 0) as sales, coalesce(c.n, 0) as cancelled
    from g left join p on p.d = g.d left join dl on dl.d = g.d left join c on c.d = g.d
    order by g.d`);
  return rows.map((x) => ({
    day: String(x.d),
    placed: n(x.placed),
    delivered: n(x.delivered),
    cancelled: n(x.cancelled),
    salesSantim: n(x.sales),
  }));
}

async function byShop(r: ReportRange) {
  const w = window(r);
  const rows = await db.execute<Record<string, unknown>>(sql`
    select s.id, s.name, s.code, s.city, s.type,
      count(*) filter (where ${w.placed}) as placed,
      count(*) filter (where ${w.delivered}) as delivered,
      count(*) filter (where ${w.cancelled}) as cancelled,
      coalesce(sum(o.total_santim) filter (where ${w.delivered}), 0) as sales
    from ${orders} o join ${shops} s on s.id = o.shop_id
    where ${w.placed} or ${w.delivered} or ${w.cancelled}
    group by s.id
    order by sales desc, placed desc, s.name`);
  return rows.map((x) => ({
    id: n(x.id),
    name: String(x.name),
    code: String(x.code),
    city: (x.city as string | null) ?? null,
    type: String(x.type),
    placed: n(x.placed),
    delivered: n(x.delivered),
    cancelled: n(x.cancelled),
    salesSantim: n(x.sales),
  }));
}

async function byCity(r: ReportRange) {
  const w = window(r);
  const rows = await db.execute<Record<string, unknown>>(sql`
    select nullif(trim(s.city), '') as city,
      count(distinct s.id) as shops,
      count(*) filter (where ${w.placed}) as placed,
      count(*) filter (where ${w.delivered}) as delivered,
      count(*) filter (where ${w.cancelled}) as cancelled,
      coalesce(sum(o.total_santim) filter (where ${w.delivered}), 0) as sales
    from ${orders} o join ${shops} s on s.id = o.shop_id
    where ${w.placed} or ${w.delivered} or ${w.cancelled}
    group by 1
    order by sales desc, placed desc, 1 nulls last`);
  return rows.map((x) => ({
    city: (x.city as string | null) ?? null,
    shops: n(x.shops),
    placed: n(x.placed),
    delivered: n(x.delivered),
    cancelled: n(x.cancelled),
    salesSantim: n(x.sales),
  }));
}

/** What sold most, from delivered orders. */
async function bestSellers(r: ReportRange, limit: number) {
  const w = window(r);
  const rows = await db.execute<Record<string, unknown>>(sql`
    select s.id as shop_id, s.name as shop_name, i.product_name, sum(i.qty) as qty, sum(i.line_total_santim) as sales
    from ${orderItems} i
      join ${orders} o on o.id = i.order_id and o.shop_id = i.shop_id
      join ${shops} s on s.id = o.shop_id
    where ${w.delivered}
    group by s.id, s.name, i.product_name
    order by qty desc, sales desc, i.product_name
    limit ${limit}`);
  return rows.map((x) => ({
    shopId: n(x.shop_id),
    shopName: String(x.shop_name),
    product: String(x.product_name),
    qty: n(x.qty),
    salesSantim: n(x.sales),
  }));
}

async function cancellations(r: ReportRange) {
  const w = window(r);
  const rows = await db.execute<Record<string, unknown>>(sql`
    select coalesce(o.cancel_reason, 'other') as reason, count(*) as n, coalesce(sum(o.total_santim), 0) as value
    from ${orders} o where ${w.cancelled}
    group by 1 order by n desc, 1`);
  return rows.map((x) => ({ reason: String(x.reason), orders: n(x.n), valueSantim: n(x.value) }));
}

const TOP = 10;

/** The report screen. */
export async function report(r: ReportRange & { days: number }) {
  const unit: ReportUnit = r.days > DAY_BUCKETS_UP_TO ? "month" : "day";
  // One part after another: a report holds one database connection, not six at once.
  const sum = await summary(r);
  const per = await periods(r, unit);
  const shopRows = await byShop(r);
  const cities = await byCity(r);
  const best = await bestSellers(r, TOP);
  const cancelled = await cancellations(r);
  return {
    range: { from: r.from, to: r.to, days: r.days },
    unit,
    summary: sum,
    periods: per,
    shops: { rows: shopRows.slice(0, TOP), count: shopRows.length },
    cities,
    bestSellers: best,
    cancellations: cancelled,
  };
}

// ── The Excel file ───────────────────────────────────────────────

const STATUS_WORD: Record<string, string> = {
  new: "New",
  confirmed: "Confirmed",
  out_for_delivery: "Out for delivery",
  ready_for_pickup: "Ready for pickup",
  delivered: "Delivered",
  cancelled: "Cancelled",
};
export const REASON_WORD: Record<string, string> = {
  buyer_refused: "Buyer refused the order",
  no_answer: "Buyer didn't answer",
  out_of_stock: "Out of stock",
  buyer_asked: "Buyer asked the shop to cancel",
  buyer_cancelled: "Buyer cancelled",
  not_confirmed: "Shop didn't confirm in 24 hours",
  shop_deleted: "Shop deleted by Yene Store",
  other: "Other",
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const humanDay = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return `${d} ${MONTHS[m! - 1]} ${y}`;
};
/** "Jan 2026", or "Jan 2026 (from 15 Jan)" when the dates cover only part of that month. */
function monthLabel(first: string, r: ReportRange, isFirst: boolean, isLast: boolean) {
  const [y, m] = first.split("-").map(Number);
  const name = `${MONTHS[m! - 1]} ${y}`;
  const short = (s: string) => humanDay(s).slice(0, -5);
  const monthEnd = new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
  const parts: string[] = [];
  if (isFirst && r.from !== first) parts.push(`from ${short(r.from)}`);
  if (isLast && r.to !== monthEnd) parts.push(`to ${short(r.to)}`);
  return parts.length ? `${name} (${parts.join(", ")})` : name;
}
const etb = (santim: number) => ({ v: santim / 100, k: "money" as const });
const int = (v: number) => ({ v, k: "int" as const });

async function orderRows(r: ReportRange, role: PlatformRole) {
  const w = window(r);
  // The file's order list may be long (up to MAX_ORDER_ROWS): it gets 60 seconds instead of the
  // usual 15. It runs in the job runner, never while someone waits for a page.
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '60s'`);
    return tx.execute<Record<string, unknown>>(sql`
    select o.created_at, s.name as shop_name, s.code, o.number, o.status, o.fulfilment, o.zone_name,
      (select coalesce(sum(i.qty), 0) from ${orderItems} i where i.order_id = o.id and i.shop_id = o.shop_id) as items,
      o.subtotal_santim, o.discount_santim, o.delivery_fee_santim, o.total_santim, o.buyer_name, o.phone,
      o.confirmed_at, o.delivered_at, o.cancelled_at, o.cancel_reason
    from ${orders} o join ${shops} s on s.id = o.shop_id
    where ${w.placed}
    order by o.created_at, o.id
    limit ${MAX_ORDER_ROWS + 1}`);
  });
  const full = role === "super_admin";
  const at = (v: unknown) => (v ? new Date(v as string | Date) : null);
  return {
    cut: rows.length > MAX_ORDER_ROWS,
    rows: rows.slice(0, MAX_ORDER_ROWS).map((x): Cell[] => [
      at(x.created_at),
      String(x.shop_name),
      String(x.code),
      int(n(x.number)),
      STATUS_WORD[String(x.status)] ?? String(x.status),
      x.fulfilment === "pickup" ? "Pickup" : "Delivery",
      (x.zone_name as string | null) ?? "",
      int(n(x.items)),
      etb(n(x.subtotal_santim)),
      etb(n(x.discount_santim)),
      etb(n(x.delivery_fee_santim)),
      etb(n(x.total_santim)),
      // Only a super admin sees the full name; other staff get "Hana T.", as on review pages.
      full ? String(x.buyer_name) : shortName(String(x.buyer_name), null),
      full ? String(x.phone) : maskPhone(String(x.phone)),
      at(x.confirmed_at),
      at(x.delivered_at),
      at(x.cancelled_at),
      x.cancel_reason ? (REASON_WORD[String(x.cancel_reason)] ?? String(x.cancel_reason)) : "",
    ]),
  };
}

/** The whole report as an .xlsx file, made when the bot sends it. */
export async function reportFile(r: ReportRange & { days: number }, role: PlatformRole, now = new Date()) {
  const unit: ReportUnit = r.days > DAY_BUCKETS_UP_TO ? "month" : "day";
  const sum = await summary(r);
  const per = await periods(r, unit);
  const shopRows = await byShop(r);
  const cities = await byCity(r);
  const best = await bestSellers(r, 1000);
  const cancelled = await cancellations(r);
  const list = await orderRows(r, role);
  const madeAt = { v: now, k: "datetime" as const };
  const summarySheet: Sheet = {
    name: "Summary",
    noHeader: true,
    columns: [
      { title: "", width: 40 },
      { title: "", width: 20 },
    ],
    rows: [
      [{ v: "Yene Store report", k: "title" }],
      ["From", { v: excelDay(r.from), k: "date" }],
      ["To", { v: excelDay(r.to), k: "date" }],
      ["Made", madeAt],
      [],
      [{ v: "Orders", k: "bold" }],
      ["Orders placed", int(sum.placed)],
      ["Delivered", int(sum.delivered)],
      ["Cancelled", int(sum.cancelled)],
      ["Items sold (delivered)", int(sum.itemsSold)],
      [],
      [{ v: "Money (ETB, cash on delivery)", k: "bold" }],
      ["Sales (delivered orders)", etb(sum.salesSantim)],
      ["Of which delivery fees", etb(sum.deliveryFeesSantim)],
      ["Average delivered order", etb(sum.averageSantim)],
      [],
      [{ v: "Buyers and shops", k: "bold" }],
      ["Buyers who ordered", int(sum.buyers)],
      ["First-time buyers", int(sum.newBuyers)],
      ["Shops with orders", int(sum.shopsWithOrders)],
      ["Shops opened", int(sum.shopsOpened)],
      ["Shop requests received", int(sum.requests.received)],
      ["Shop requests approved", int(sum.requests.approved)],
      ["Shop requests declined", int(sum.requests.declined)],
      [],
      [
        "Orders count on the day they were placed, sales and deliveries on the day they were delivered, " +
          "and cancellations on the day they were cancelled. Times are Addis Ababa time.",
      ],
      ...(role === "super_admin"
        ? []
        : [["Buyer names in the Orders sheet are shortened and phone numbers partly hidden."]]),
      ...(list.cut
        ? [[`The Orders sheet shows the first ${MAX_ORDER_ROWS.toLocaleString("en")} orders.`]]
        : []),
    ],
  };
  const periodSheet: Sheet = {
    name: unit === "day" ? "By day" : "By month",
    columns: [
      { title: unit === "day" ? "Day" : "Month", width: 14, kind: unit === "day" ? "date" : "text" },
      { title: "Orders placed", width: 14, kind: "int" },
      { title: "Delivered", width: 12, kind: "int" },
      { title: "Cancelled", width: 12, kind: "int" },
      { title: "Sales (ETB)", width: 16, kind: "money" },
    ],
    rows: per.map((p, i) => [
      unit === "day" ? excelDay(p.day) : monthLabel(p.day, r, i === 0, i === per.length - 1),
      p.placed,
      p.delivered,
      p.cancelled,
      p.salesSantim / 100,
    ]),
  };
  const shopSheet: Sheet = {
    name: "Shops",
    columns: [
      { title: "Shop", width: 28 },
      { title: "Link", width: 18 },
      { title: "City", width: 16 },
      { title: "Type", width: 12 },
      { title: "Orders placed", width: 14, kind: "int" },
      { title: "Delivered", width: 12, kind: "int" },
      { title: "Cancelled", width: 12, kind: "int" },
      { title: "Sales (ETB)", width: 16, kind: "money" },
    ],
    rows: shopRows.map((s) => [
      s.name,
      s.code,
      s.city ?? "",
      s.type,
      s.placed,
      s.delivered,
      s.cancelled,
      s.salesSantim / 100,
    ]),
  };
  const citySheet: Sheet = {
    name: "Cities",
    columns: [
      { title: "City", width: 20 },
      { title: "Shops", width: 10, kind: "int" },
      { title: "Orders placed", width: 14, kind: "int" },
      { title: "Delivered", width: 12, kind: "int" },
      { title: "Cancelled", width: 12, kind: "int" },
      { title: "Sales (ETB)", width: 16, kind: "money" },
    ],
    rows: cities.map((c) => [
      c.city ?? "Not set",
      c.shops,
      c.placed,
      c.delivered,
      c.cancelled,
      c.salesSantim / 100,
    ]),
  };
  const bestSheet: Sheet = {
    name: "Best sellers",
    columns: [
      { title: "Product", width: 32 },
      { title: "Shop", width: 26 },
      { title: "Sold (delivered)", width: 16, kind: "int" },
      { title: "Sales (ETB)", width: 16, kind: "money" },
    ],
    rows: best.map((b) => [b.product, b.shopName, b.qty, b.salesSantim / 100]),
  };
  const cancelSheet: Sheet = {
    name: "Cancellations",
    columns: [
      { title: "Reason", width: 34 },
      { title: "Orders", width: 10, kind: "int" },
      { title: "Value (ETB)", width: 16, kind: "money" },
    ],
    rows: cancelled.map((c) => [REASON_WORD[c.reason] ?? c.reason, c.orders, c.valueSantim / 100]),
  };
  const ordersSheet: Sheet = {
    name: "Orders",
    columns: [
      { title: "Placed", width: 17, kind: "datetime" },
      { title: "Shop", width: 26 },
      { title: "Link", width: 16 },
      { title: "Order", width: 8, kind: "int" },
      { title: "Status", width: 16 },
      { title: "Way", width: 10 },
      { title: "Area", width: 16 },
      { title: "Items", width: 8, kind: "int" },
      { title: "Subtotal (ETB)", width: 15, kind: "money" },
      { title: "Discount (ETB)", width: 15, kind: "money" },
      { title: "Delivery fee (ETB)", width: 17, kind: "money" },
      { title: "Total (ETB)", width: 15, kind: "money" },
      { title: role === "super_admin" ? "Buyer" : "Buyer (short)", width: 22 },
      { title: role === "super_admin" ? "Phone" : "Phone (partly hidden)", width: 20 },
      { title: "Confirmed", width: 17, kind: "datetime" },
      { title: "Delivered", width: 17, kind: "datetime" },
      { title: "Cancelled", width: 17, kind: "datetime" },
      { title: "Why cancelled", width: 30 },
    ],
    rows: list.rows,
  };
  const data = await buildXlsx([
    summarySheet,
    periodSheet,
    shopSheet,
    citySheet,
    bestSheet,
    cancelSheet,
    ordersSheet,
  ]);
  const label = r.from === r.to ? humanDay(r.from) : `${humanDay(r.from)} to ${humanDay(r.to)}`;
  // Noon UTC is the same calendar day in Addis Ababa.
  const dayAm = (s: string) => dayBoth(new Date(`${s}T12:00:00Z`)).am;
  const labelAm = r.from === r.to ? dayAm(r.from) : `ከ${dayAm(r.from)} እስከ ${dayAm(r.to)}`;
  return {
    data,
    fileName: `yenestore-report-${r.from}${r.from === r.to ? "" : `-to-${r.to}`}.xlsx`,
    // The file's words stay English; the message under it is in the person's language (runner).
    caption: both(
      `Yene Store report, ${label}. ${sum.placed} orders placed, ${sum.delivered} delivered.`,
      `የየኔ ስቶር ሪፖርት፣ ${labelAm}። ${sum.placed} ትዕዛዞች ተሰጥተዋል፣ ${sum.delivered} ደርሰዋል።`,
    ),
  };
}

/**
 * Puts the Excel file in the bot's queue for this staff member's own chat. The file is made when
 * it is sent, and the sender checks again that the person is still staff.
 */
export async function queueReportFile(userId: number, r: ReportRange) {
  // Pressing twice in the same minute sends one file.
  const minute = Math.floor(Date.now() / 60_000);
  await db
    .insert(outbox)
    .values({
      chatId: userId,
      method: "sendReport",
      payload: { from: r.from, to: r.to, caption: `Report ${r.from} to ${r.to}` },
      dedupeKey: `report:${userId}:${r.from}:${r.to}:${minute}`,
    })
    .onConflictDoNothing({ target: outbox.dedupeKey });
  return { queued: true };
}
