/**
 * The owner's money pages (1 Jan 2027): what came in, what the items cost, what was spent, and what
 * is left. Yene Store never holds this money; these are the shop's own books.
 *
 *   profit = sales − what the sold items cost − expenses
 *
 *  - A Yene Store order is a sale on the day it is delivered (cash on delivery), its delivery fee
 *    included: what the rider costs is an expense ("Delivery riders").
 *  - A sale on credit is a sale on the day it is made. Money paid back later is not a second sale.
 *  - Goods bought to sell are not an expense: they count as cost when they are sold.
 *  - A cost filled in later also counts for earlier sales of that item that had none. Items whose
 *    cost isn't known are counted and shown, so the profit is never quietly too high.
 *
 * Item costs and profit are for the owner, and for managers when the owner allows it.
 */
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db, type Conn } from "../db";
import {
  auditLog,
  entryRepeats,
  moneyEntries,
  orderItems,
  orders,
  shopMoneySettings,
  shopSaleItems,
  shopSales,
  variants,
  variantStock,
  type ENTRY_CATEGORIES,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { addisToday, parseRange, type ReportRange } from "./admin-reports";
import { creditTotals } from "./credit";
import { runningLow } from "./manage-catalogue";
import { keepSaved, savedBefore } from "./saved-once";
import type { Role, Shop } from "./shops";
import { paperExists, receiptBelongsTo } from "./storage";

export type Category = (typeof ENTRY_CATEGORIES)[number];
export type PaidWith = "cash" | "telebirr" | "bank";

const n = (v: unknown) => Number(v ?? 0);

// ── Who sees what ────────────────────────────────────────────

const DEFAULTS = {
  managersSeeProfit: false,
  eveningSummary: true,
  weeklySummary: true,
  lowStockAlerts: true,
};
export type MoneySettings = typeof DEFAULTS;

export async function moneySettings(shopId: ShopId, conn: Conn = db): Promise<MoneySettings> {
  const [row] = await conn.select().from(shopMoneySettings).where(inShop(shopMoneySettings.shopId, shopId));
  if (!row) return { ...DEFAULTS };
  const { managersSeeProfit, eveningSummary, weeklySummary, lowStockAlerts } = row;
  return { managersSeeProfit, eveningSummary, weeklySummary, lowStockAlerts };
}

export async function saveMoneySettings(shopId: ShopId, actorId: number, patch: Partial<MoneySettings>) {
  await db.transaction(async (tx) => {
    await tx
      .insert(shopMoneySettings)
      .values({ shopId, ...DEFAULTS, ...patch })
      .onConflictDoUpdate({ target: shopMoneySettings.shopId, set: { ...patch, updatedAt: sql`now()` } });
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "money.settings", data: { ...patch } });
  });
  return moneySettings(shopId);
}

/** Item costs and profit: the owner always, managers when the owner allows it, staff never. */
export async function seesProfit(shopId: ShopId, role: Role): Promise<boolean> {
  if (role === "owner") return true;
  return role === "manager" && (await moneySettings(shopId)).managersSeeProfit;
}

// ── Days ─────────────────────────────────────────────────────

const addDays = (day: string, by: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

/** The days asked for, and the same stretch before it to compare with (none for chosen dates). */
export function periodOf(
  period: "today" | "week" | "month" | "dates",
  from?: string,
  to?: string,
  now = new Date(),
): { range: ReportRange; before: ReportRange | null } {
  const today = addisToday(now);
  if (period === "today")
    return {
      range: { from: today, to: today },
      before: { from: addDays(today, -1), to: addDays(today, -1) },
    };
  if (period === "week")
    return {
      range: { from: addDays(today, -6), to: today },
      before: { from: addDays(today, -13), to: addDays(today, -7) },
    };
  if (period === "month") {
    const first = `${today.slice(0, 8)}01`;
    const lastEnd = addDays(first, -1);
    const lastFirst = `${lastEnd.slice(0, 8)}01`;
    // The same number of days of last month, so the 5th isn't compared with a whole month.
    const same = addDays(lastFirst, Number(today.slice(8)) - 1);
    return {
      range: { from: first, to: today },
      before: { from: lastFirst, to: same < lastEnd ? same : lastEnd },
    };
  }
  const { from: f, to: t } = parseRange(from, to, now);
  return { range: { from: f, to: t }, before: null };
}

const startOf = (day: string) => sql`((${day}::date)::timestamp at time zone 'Africa/Addis_Ababa')`;
const endOf = (day: string) => sql`((${day}::date + 1)::timestamp at time zone 'Africa/Addis_Ababa')`;
/** Delivered orders of this shop in the range (orders table "o"). */
const delivered = (shopId: ShopId, r: ReportRange): SQL =>
  sql`o.shop_id = ${shopId} and o.status = 'delivered' and o.delivered_at >= ${startOf(r.from)} and o.delivered_at < ${endOf(r.to)}`;

// ── Totals ───────────────────────────────────────────────────

export interface Totals {
  ordersSantim: number;
  orders: number;
  shopSalesSantim: number;
  shopSales: number;
  salesSantim: number;
  costSantim: number;
  /** Items sold whose cost nobody has filled in. */
  itemsNoCost: number;
  /** Sales written in as an amount only: no items, so no cost. */
  plainSalesSantim: number;
  expensesSantim: number;
  byCategory: Array<{ category: Category; santim: number }>;
  stockBoughtSantim: number;
  profitSantim: number;
}

export async function totals(shopId: ShopId, r: ReportRange, conn: Conn = db): Promise<Totals> {
  const [[o], [s], entries, [cost]] = await Promise.all([
    conn.execute<Record<string, unknown>>(sql`
      select count(*) as n, coalesce(sum(o.total_santim), 0) as santim from ${orders} o where ${delivered(shopId, r)}`),
    conn.execute<Record<string, unknown>>(sql`
      select count(*) as n, coalesce(sum(s.total_santim), 0) as santim from ${shopSales} s
      where s.shop_id = ${shopId} and s.day between ${r.from} and ${r.to} and s.voided_at is null`),
    conn.execute<Record<string, unknown>>(sql`
      select e.kind, e.category, count(*) as n, sum(e.amount_santim) as santim from ${moneyEntries} e
      where e.shop_id = ${shopId} and e.day between ${r.from} and ${r.to} and e.voided_at is null
      group by e.kind, e.category order by santim desc`),
    conn.execute<Record<string, unknown>>(sql`
      select coalesce(sum(x.qty * x.cost), 0) as santim,
             coalesce(sum(x.qty) filter (where x.cost is null), 0) as missing
      from (
        select i.qty, coalesce(i.unit_cost_santim, v.cost_santim) as cost
        from ${orders} o
        join ${orderItems} i on i.shop_id = o.shop_id and i.order_id = o.id
        join ${variants} v on v.id = i.variant_id
        where ${delivered(shopId, r)}
        union all
        select i.qty, coalesce(i.unit_cost_santim, v.cost_santim)
        from ${shopSales} s
        join ${shopSaleItems} i on i.shop_id = s.shop_id and i.sale_id = s.id
        join ${variants} v on v.id = i.variant_id
        where s.shop_id = ${shopId} and s.day between ${r.from} and ${r.to} and s.voided_at is null
      ) x`),
  ]);
  const sumOf = (kind: string) => entries.filter((e) => e.kind === kind).reduce((a, e) => a + n(e.santim), 0);
  const plain = sumOf("sale");
  const ordersSantim = n(o!.santim);
  const shopSantim = n(s!.santim) + plain;
  const salesSantim = ordersSantim + shopSantim;
  const expensesSantim = sumOf("expense");
  const costSantim = n(cost!.santim);
  return {
    ordersSantim,
    orders: n(o!.n),
    shopSalesSantim: shopSantim,
    shopSales: n(s!.n) + entries.filter((e) => e.kind === "sale").reduce((a, e) => a + n(e.n), 0),
    salesSantim,
    costSantim,
    itemsNoCost: n(cost!.missing),
    plainSalesSantim: plain,
    expensesSantim,
    byCategory: entries
      .filter((e) => e.kind === "expense")
      .map((e) => ({ category: e.category as Category, santim: n(e.santim) })),
    stockBoughtSantim: sumOf("stock"),
    profitSantim: salesSantim - costSantim - expensesSantim,
  };
}

/** Sales of every day in the range, days without any included. */
export async function salesByDay(shopId: ShopId, r: ReportRange, conn: Conn = db) {
  const rows = await conn.execute<Record<string, unknown>>(sql`
    with d as (select generate_series(${r.from}::date, ${r.to}::date, '1 day')::date as day),
    x as (
      select (o.delivered_at at time zone 'Africa/Addis_Ababa')::date as day, o.total_santim as santim
        from ${orders} o where ${delivered(shopId, r)}
      union all
      select s.day, s.total_santim from ${shopSales} s
        where s.shop_id = ${shopId} and s.day between ${r.from} and ${r.to} and s.voided_at is null
      union all
      select e.day, e.amount_santim from ${moneyEntries} e
        where e.shop_id = ${shopId} and e.kind = 'sale' and e.day between ${r.from} and ${r.to} and e.voided_at is null
    )
    select d.day::text as day, coalesce(sum(x.santim), 0) as santim
    from d left join x on x.day = d.day group by d.day order by d.day`);
  return rows.map((x) => ({ day: String(x.day), santim: n(x.santim) }));
}

/** Leaves out what this person may not see. What bought goods cost is a cost too. */
function shown(t: Totals, profit: boolean) {
  if (profit) return t;
  const { costSantim: _c, profitSantim: _p, itemsNoCost: _i, stockBoughtSantim: _s, ...rest } = t;
  return rest;
}

/** Home for a seller: sales only, no salaries or rent. */
function salesOnly(t: Totals) {
  const { ordersSantim, orders: count, shopSalesSantim, shopSales: inShopCount, salesSantim } = t;
  return { ordersSantim, orders: count, shopSalesSantim, shopSales: inShopCount, salesSantim };
}

export async function moneyPage(
  shopId: ShopId,
  role: Role,
  ask: { period: "today" | "week" | "month" | "dates"; from?: string; to?: string },
) {
  const { range, before } = periodOf(ask.period, ask.from, ask.to);
  const profit = await seesProfit(shopId, role);
  const [now, prev, credit] = await Promise.all([
    totals(shopId, range),
    before ? totals(shopId, before) : null,
    creditTotals(shopId),
  ]);
  return {
    range,
    before,
    seesProfit: profit,
    now: shown(now, profit),
    prev: prev && shown(prev, profit),
    credit,
  };
}

// ── Home ─────────────────────────────────────────────────────

export async function homePage(shop: Shop, shopId: ShopId, role: Role) {
  const today = addisToday();
  const profit = await seesProfit(shopId, role);
  const [now, days, low, credit, [open], [closed]] = await Promise.all([
    totals(shopId, { from: today, to: today }),
    salesByDay(shopId, { from: addDays(today, -6), to: today }),
    runningLow(shop, shopId),
    creditTotals(shopId),
    db.execute<Record<string, unknown>>(sql`
      select count(*) filter (where o.status = 'new') as new_count,
             count(*) filter (where o.status = 'out_for_delivery') as riding,
             coalesce(sum(o.total_santim) filter (where o.status = 'out_for_delivery'), 0) as riding_santim
      from ${orders} o where o.shop_id = ${shopId} and o.status in ('new', 'out_for_delivery')`),
    db.execute<Record<string, unknown>>(sql`
      select c.day::text as day, c.counted_santim - c.expected_santim as diff
      from day_closings c where c.shop_id = ${shopId} and c.day = ${today}`),
  ]);
  return {
    today,
    seesProfit: profit,
    canEdit: role !== "staff",
    now: role === "staff" ? salesOnly(now) : shown(now, profit),
    days,
    newOrders: n(open!.new_count),
    riding: { count: n(open!.riding), santim: n(open!.riding_santim) },
    low: { count: low.length, names: [...new Set(low.map((l) => l.productName))].slice(0, 3) },
    late: { name: credit.lateNames[0] ?? null, people: credit.latePeople, santim: credit.lateSantim },
    closedToday: closed ? { diffSantim: n(closed.diff) } : null,
  };
}

// ── Entries ──────────────────────────────────────────────────

const clean = (s: string | null | undefined, max: number) =>
  s?.trim().replace(/\s+/g, " ").slice(0, max) || null;

const bad = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

/** A day someone may write in: a real one, not ahead, and at most a year back. */
export function checkDay(day: string, now = new Date()): string {
  const today = addisToday(now);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ||
    addDays(day, 0) !== day
  )
    throw bad("day", "Pick a day.");
  if (day > today) throw bad("day", "Pick today or an earlier day.");
  if (day < addDays(today, -366)) throw bad("day", "Pick a day within the last year.");
  return day;
}

/** The next month's day for something paid every month on `dayOfMonth` (31 → the 28th, 30th…). */
export function nextMonth(day: string, dayOfMonth: number): string {
  const [y, m] = day.split("-").map(Number);
  const last = new Date(Date.UTC(y!, m! + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y!, m!, Math.min(dayOfMonth, last))).toISOString().slice(0, 10);
}

export interface EntryInput {
  kind: "expense" | "sale" | "stock";
  category: Category | null;
  amountSantim: number;
  day: string;
  paidWith: PaidWith;
  note?: string | null;
  receiptKey?: string | null;
  everyMonth?: boolean;
  /** The phone's own key for this form, so saving it twice writes it once. */
  clientKey?: string;
}

export async function addEntry(shopId: ShopId, actorId: number, raw: EntryInput) {
  const day = checkDay(raw.day);
  const category = raw.kind === "expense" ? (raw.category ?? "other") : null;
  const note = clean(raw.note, 200);
  if (
    raw.receiptKey &&
    (!receiptBelongsTo(raw.receiptKey, shopId) || !(await paperExists(raw.receiptKey, true)))
  )
    throw bad("receiptKey", "The photo didn't finish uploading. Add it again.");
  if (raw.everyMonth && raw.kind !== "expense") throw bad("everyMonth", "Only an expense can repeat.");
  return db.transaction(async (tx) => {
    const before = await savedBefore(tx, shopId, raw.clientKey);
    if (before) return { id: before.id! };
    let repeatId: number | null = null;
    if (raw.everyMonth) {
      const dayOfMonth = Number(day.slice(8));
      // Months already passed are not filled in: the next one comes after today.
      let next = nextMonth(day, dayOfMonth);
      while (next <= addisToday()) next = nextMonth(next, dayOfMonth);
      const [rep] = await tx
        .insert(entryRepeats)
        .values({
          shopId,
          category: category!,
          amountSantim: raw.amountSantim,
          paidWith: raw.paidWith,
          note,
          dayOfMonth,
          nextDay: next,
          createdBy: actorId,
        })
        .returning({ id: entryRepeats.id });
      repeatId = rep!.id;
    }
    const [e] = await tx
      .insert(moneyEntries)
      .values({
        shopId,
        kind: raw.kind,
        category,
        amountSantim: raw.amountSantim,
        day,
        paidWith: raw.paidWith,
        note,
        receiptKey: raw.receiptKey ?? null,
        repeatId,
        createdBy: actorId,
      })
      .returning({ id: moneyEntries.id });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.entry",
      target: `entry:${e!.id}`,
      data: { kind: raw.kind, amountSantim: raw.amountSantim },
    });
    await keepSaved(tx, shopId, raw.clientKey, e!.id);
    return { id: e!.id };
  });
}

/** Takes back an entry made by mistake. Kept in the database, left out of every total. */
export async function voidEntry(shopId: ShopId, actorId: number, id: number, stopRepeat: boolean) {
  await db.transaction(async (tx) => {
    const [e] = await tx
      .update(moneyEntries)
      .set({ voidedAt: sql`now()`, voidedBy: actorId })
      .where(inShop(moneyEntries.shopId, shopId, eq(moneyEntries.id, id), isNull(moneyEntries.voidedAt)))
      .returning();
    if (!e) throw new ApiError(404, "not_found", "This entry was already taken back.");
    // Goods written in as arrived leave the stock again, as far as they are still there.
    if (e.variantId !== null && e.qty !== null) {
      // The item before its stock, the order goods arrive in, so the two can't block each other.
      await tx
        .select({ id: variants.id })
        .from(variants)
        .where(inShop(variants.shopId, shopId, eq(variants.id, e.variantId)))
        .for("no key update");
      const back = await tx
        .update(variantStock)
        .set({ onHand: sql`${variantStock.onHand} - ${e.qty}`, updatedAt: sql`now()` })
        .where(
          inShop(
            variantStock.shopId,
            shopId,
            eq(variantStock.variantId, e.variantId),
            sql`${variantStock.onHand} - ${variantStock.held} >= ${e.qty}`,
          ),
        )
        .returning({ id: variantStock.variantId });
      if (back.length === 0)
        throw new ApiError(
          409,
          "conflict",
          "Some of these were already sold, so this can't be taken back. Change the stock on the item instead.",
        );
      // The cost goes back too, unless it was changed again since, or goods that came later and
      // are still there share it (the same cost twice looks unchanged).
      const [later] = await tx.execute<{ n: number }>(sql`
        select (select count(*) from ${auditLog} where shop_id = ${shopId}
            and action = 'money.stock_arrived' and target = ${`variant:${e.variantId}`}
            and created_at > (select created_at from ${moneyEntries} where id = ${e.id}))::int
          - (select count(*) from ${moneyEntries} where shop_id = ${shopId} and kind = 'stock'
            and variant_id = ${e.variantId} and id > ${e.id} and voided_at is not null)::int as n`);
      if (e.costAfter !== null && later!.n <= 0)
        await tx
          .update(variants)
          .set({ costSantim: e.costBefore })
          .where(
            inShop(
              variants.shopId,
              shopId,
              eq(variants.id, e.variantId),
              eq(variants.costSantim, e.costAfter),
            ),
          );
    }
    if (stopRepeat && e.repeatId !== null)
      await tx
        .update(entryRepeats)
        .set({ stoppedAt: sql`now()` })
        .where(
          inShop(
            entryRepeats.shopId,
            shopId,
            eq(entryRepeats.id, e.repeatId),
            isNull(entryRepeats.stoppedAt),
          ),
        );
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "money.entry_void", target: `entry:${id}` });
  });
}

export async function stopRepeat(shopId: ShopId, actorId: number, id: number) {
  const done = await db
    .update(entryRepeats)
    .set({ stoppedAt: sql`now()` })
    .where(inShop(entryRepeats.shopId, shopId, eq(entryRepeats.id, id), isNull(entryRepeats.stoppedAt)))
    .returning({ id: entryRepeats.id });
  if (!done.length) throw new ApiError(404, "not_found", "This was already stopped.");
  await db
    .insert(auditLog)
    .values({ shopId, actorUserId: actorId, action: "money.repeat_stop", target: `repeat:${id}` });
}

/** Makes this month's entries of everything that repeats. Safe on several server copies. */
export async function repeatSweep(now = new Date()): Promise<number> {
  const today = addisToday(now);
  const due = await db.execute<{ id: number }>(sql`
    select r.id from ${entryRepeats} r join shops s on s.id = r.shop_id
    where r.stopped_at is null and r.next_day <= ${today} and s.deleted_at is null
    order by r.next_day limit 500`);
  let made = 0;
  for (const { id } of due) {
    made += await db.transaction(async (tx) => {
      const [r] = await tx
        .select()
        .from(entryRepeats)
        .where(and(eq(entryRepeats.id, id), isNull(entryRepeats.stoppedAt)))
        .for("update", { skipLocked: true });
      if (!r || r.nextDay > today) return 0;
      let count = 0;
      let day = r.nextDay;
      while (day <= today) {
        const rows = await tx
          .insert(moneyEntries)
          .values({
            shopId: r.shopId,
            kind: "expense",
            category: r.category,
            amountSantim: r.amountSantim,
            day,
            paidWith: r.paidWith,
            note: r.note,
            repeatId: r.id,
            createdBy: r.createdBy,
          })
          .onConflictDoNothing()
          .returning({ id: moneyEntries.id });
        count += rows.length;
        day = nextMonth(day, r.dayOfMonth);
      }
      await tx.update(entryRepeats).set({ nextDay: day }).where(eq(entryRepeats.id, r.id));
      return count;
    });
  }
  return made;
}

/** Everything that moved money in the range, newest first. */
export const MAX_LIST = 300;
export async function entryList(
  shopId: ShopId,
  role: Role,
  ask: { period: "today" | "week" | "month" | "dates"; from?: string; to?: string; only?: "in" | "out" },
) {
  const { range: r } = periodOf(ask.period, ask.from, ask.to);
  const profit = await seesProfit(shopId, role);
  const inn = ask.only !== "out";
  const out = ask.only !== "in";
  const rows = await db.execute<Record<string, unknown>>(sql`
    select x.*, u.first_name as by_name from (
      select 'order' as what, o.number as id, (o.delivered_at at time zone 'Africa/Addis_Ababa')::date::text as day,
             o.delivered_at as at, o.total_santim as santim, null::text as category, o.buyer_name as note,
             'cash' as paid_with, false as receipt, null::int as repeat_id, null::int as items, null::bigint as by_id
        from ${orders} o where ${inn} and ${delivered(shopId, r)}
      union all
      select 'shop_sale', s.id, s.day::text, s.created_at, s.total_santim, null,
             (select string_agg(i.product_name, ', ' order by i.id) from ${shopSaleItems} i where i.sale_id = s.id),
             case when s.credit_santim = s.total_santim then 'credit'
                  when s.cash_santim = s.total_santim then 'cash'
                  when s.telebirr_santim = s.total_santim then 'telebirr' else 'split' end,
             false, null, (select sum(i.qty)::int from ${shopSaleItems} i where i.sale_id = s.id), s.sold_by
        from ${shopSales} s
        where ${inn} and s.shop_id = ${shopId} and s.day between ${r.from} and ${r.to} and s.voided_at is null
      union all
      select e.kind::text, e.id, e.day::text, e.created_at, e.amount_santim, e.category::text, e.note, e.paid_with::text,
             e.receipt_key is not null, e.repeat_id, e.qty, e.created_by
        from ${moneyEntries} e
        where e.shop_id = ${shopId} and e.day between ${r.from} and ${r.to} and e.voided_at is null
          and ((e.kind = 'sale' and ${inn}) or (e.kind <> 'sale' and ${out}))
          -- What goods cost when they came in shows an item's cost.
          and (${profit} or e.kind <> 'stock')
    ) x left join users u on u.id = x.by_id
    order by x.day desc, x.at desc limit ${MAX_LIST + 1}`);
  return {
    range: r,
    more: rows.length > MAX_LIST,
    entries: rows.slice(0, MAX_LIST).map((x) => ({
      what: x.what as "order" | "shop_sale" | "expense" | "sale" | "stock",
      id: n(x.id),
      day: String(x.day),
      at: new Date(String(x.at)).toISOString(),
      santim: n(x.santim),
      category: (x.category as Category | null) ?? null,
      note: (x.note as string | null) ?? null,
      paidWith: String(x.paid_with),
      hasReceipt: Boolean(x.receipt),
      everyMonth: x.repeat_id !== null,
      items: x.items === null ? null : n(x.items),
      /** Who wrote it down; nobody for an order. */
      by: (x.by_name as string | null) ?? null,
    })),
  };
}

export async function repeats(shopId: ShopId) {
  return db
    .select({
      id: entryRepeats.id,
      category: entryRepeats.category,
      amountSantim: entryRepeats.amountSantim,
      note: entryRepeats.note,
      nextDay: entryRepeats.nextDay,
    })
    .from(entryRepeats)
    .where(inShop(entryRepeats.shopId, shopId, isNull(entryRepeats.stoppedAt)))
    .orderBy(entryRepeats.nextDay, entryRepeats.id);
}

export async function entryReceiptKey(shopId: ShopId, id: number): Promise<string> {
  const [e] = await db
    .select({ key: moneyEntries.receiptKey })
    .from(moneyEntries)
    .where(inShop(moneyEntries.shopId, shopId, eq(moneyEntries.id, id)));
  if (!e?.key) throw new ApiError(404, "not_found", "Photo not found.");
  return e.key;
}

// ── Stock: what each item cost, what is kept, what doesn't sell ──

/** Every item for sale with its stock, and how many sold in the last 30 days. */
export async function stockPage(shop: Shop, shopId: ShopId, role: Role) {
  const profit = await seesProfit(shopId, role);
  const since = addDays(addisToday(), -29);
  const rows = await db.execute<Record<string, unknown>>(sql`
    with sold as (
      select variant_id, sum(qty)::int as qty from (
        select i.variant_id, i.qty from ${orders} o
          join ${orderItems} i on i.shop_id = o.shop_id and i.order_id = o.id
          where ${delivered(shopId, { from: since, to: addisToday() })}
        union all
        select i.variant_id, i.qty from ${shopSales} s
          join ${shopSaleItems} i on i.shop_id = s.shop_id and i.sale_id = s.id
          where s.shop_id = ${shopId} and s.day >= ${since} and s.voided_at is null
      ) y group by variant_id
    )
    select v.id, p.public_id, p.name, v.options, v.price_santim, v.was_price_santim, v.cost_santim, p.status::text as status,
           p.platform_hidden_at is not null as staff_hidden,
           (p.created_at < ${startOf(since)}) as old,
           coalesce(st.on_hand, 0)::int as on_hand, coalesce(st.held, 0)::int as held, coalesce(sold.qty, 0) as sold,
           (select ph.url from product_photos ph where ph.product_id = p.id order by ph.sort limit 1) as photo
    from ${variants} v
    join products p on p.shop_id = v.shop_id and p.id = v.product_id
    left join ${variantStock} st on st.shop_id = v.shop_id and st.variant_id = v.id
    left join sold on sold.variant_id = v.id
    where v.shop_id = ${shopId} and v.active and p.deleted_at is null
    order by p.name, v.sort, v.id limit 2000`);
  const items = rows.map((x) => {
    const left = Math.max(0, n(x.on_hand) - n(x.held));
    return {
      variantId: n(x.id),
      publicId: String(x.public_id),
      name: String(x.name),
      options: x.options as string[],
      photoKey: (x.photo as string | null) ?? null,
      priceSantim: n(x.price_santim),
      wasPriceSantim: x.was_price_santim === null ? null : n(x.was_price_santim),
      ...(profit ? { costSantim: x.cost_santim === null ? null : n(x.cost_santim) } : {}),
      shown: x.status === "active",
      hiddenByYeneStore: Boolean(x.staff_hidden),
      onHand: n(x.on_hand),
      held: n(x.held),
      left,
      sold30: n(x.sold),
      low: left <= shop.lowStockAt,
      // Nothing sold in 30 days, though it was there the whole time.
      slow: n(x.sold) === 0 && left > 0 && x.status === "active" && Boolean(x.old),
    };
  });
  const known = rows.filter((x) => x.cost_santim !== null);
  return {
    seesProfit: profit,
    canEdit: role !== "staff",
    items,
    worth: {
      sellSantim: rows.reduce((a, x) => a + n(x.on_hand) * n(x.price_santim), 0),
      ...(profit
        ? {
            paidSantim: known.reduce((a, x) => a + n(x.on_hand) * n(x.cost_santim), 0),
            noCost: rows.length - known.length,
          }
        : {}),
    },
  };
}

async function ownVariant(conn: Conn, shopId: ShopId, variantId: number) {
  const [v] = await conn
    .select({ id: variants.id, cost: variants.costSantim, active: variants.active })
    .from(variants)
    .where(inShop(variants.shopId, shopId, eq(variants.id, variantId)))
    // Not "update": an order being placed points at this row and must not wait for it.
    .for("no key update");
  if (!v?.active) throw new ApiError(404, "not_found", "Item not found.");
  return v;
}

export async function setCosts(
  shopId: ShopId,
  actorId: number,
  costs: Array<{ variantId: number; costSantim: number | null }>,
) {
  await db.transaction(async (tx) => {
    for (const c of [...costs].sort((a, b) => a.variantId - b.variantId)) {
      await ownVariant(tx, shopId, c.variantId);
      await tx
        .update(variants)
        .set({ costSantim: c.costSantim })
        .where(inShop(variants.shopId, shopId, eq(variants.id, c.variantId)));
    }
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.cost",
      data: { variants: costs.map((c) => c.variantId) },
    });
  });
}

/**
 * Goods arrived: stock goes up, and the cost becomes the average of what is there and what came
 * (10 bought at 1,000 and 10 at 1,200 cost 1,100 each). With `paidWith`, what was paid is written
 * down as bought stock.
 */
export async function stockArrived(
  shopId: ShopId,
  actorId: number,
  input: {
    variantId: number;
    qty: number;
    unitCostSantim?: number | null;
    paidWith?: PaidWith | null;
    clientKey?: string;
  },
) {
  return db.transaction(async (tx) => {
    const saved = await savedBefore(tx, shopId, input.clientKey);
    const v = await ownVariant(tx, shopId, input.variantId);
    const [before] = await tx
      .select({ onHand: variantStock.onHand, branchId: variantStock.branchId })
      .from(variantStock)
      .where(inShop(variantStock.shopId, shopId, eq(variantStock.variantId, v.id)))
      .orderBy(variantStock.branchId)
      .limit(1)
      .for("update");
    if (!before) throw new ApiError(404, "not_found", "Item not found.");
    if (saved) return { onHand: before.onHand };
    await tx
      .update(variantStock)
      .set({ onHand: sql`${variantStock.onHand} + ${input.qty}`, updatedAt: sql`now()` })
      .where(
        inShop(
          variantStock.shopId,
          shopId,
          eq(variantStock.variantId, v.id),
          eq(variantStock.branchId, before.branchId),
        ),
      );
    const unit = input.unitCostSantim ?? null;
    if (unit !== null) {
      const cost =
        v.cost === null || before.onHand === 0
          ? unit
          : Math.round((before.onHand * v.cost + input.qty * unit) / (before.onHand + input.qty));
      await tx
        .update(variants)
        .set({ costSantim: cost })
        .where(inShop(variants.shopId, shopId, eq(variants.id, v.id)));
      if (input.paidWith && unit > 0)
        await tx.insert(moneyEntries).values({
          shopId,
          kind: "stock",
          amountSantim: unit * input.qty,
          day: addisToday(),
          paidWith: input.paidWith,
          variantId: v.id,
          qty: input.qty,
          costBefore: v.cost,
          costAfter: cost,
          note: await variantName(tx, shopId, v.id),
          createdBy: actorId,
        });
    }
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.stock_arrived",
      target: `variant:${v.id}`,
      data: { qty: input.qty },
    });
    return { onHand: before.onHand + input.qty };
  });
}

async function variantName(conn: Conn, shopId: ShopId, variantId: number) {
  const [r] = await conn.execute<{ name: string; options: string[] }>(sql`
    select p.name, v.options from ${variants} v join products p on p.id = v.product_id
    where v.shop_id = ${shopId} and v.id = ${variantId}`);
  return r ? [r.name, ...r.options].join(" · ").slice(0, 200) : null;
}

/** Sets what each item cost at the moment an order becomes a sale (services/orders.ts). */
export async function keepOrderCosts(tx: Conn, shopId: ShopId, orderId: number) {
  await tx.execute(sql`
    update ${orderItems} i set unit_cost_santim = v.cost_santim from ${variants} v
    where i.shop_id = ${shopId} and i.order_id = ${orderId} and v.shop_id = i.shop_id and v.id = i.variant_id`);
}
