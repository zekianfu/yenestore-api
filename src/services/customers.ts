/**
 * The shop's customers, made from its own delivered orders and its credit-book sales: nothing to
 * type. One phone is one customer. People who deleted their Yene Store account have no phone on
 * their orders any more, so they are not listed.
 */
import { sql } from "drizzle-orm";
import { db } from "../db";
import { creditMoves, creditPeople, orders, shopSales } from "../db/schema";
import type { ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { normalizeEtPhone } from "../lib/text";

export const CUSTOMER_FILTERS = ["all", "regular", "quiet"] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];
/** Bought this often or more: a regular. */
export const REGULAR_AT = 3;
/** Nothing bought for this many days: gone quiet. */
export const QUIET_DAYS = 60;
const PER_PAGE = 50;

/** Each purchase with who made it: `k` is the phone, or the credit-book person when they gave none. */
const buys = (shopId: ShopId) => sql`
  select o.phone as k, 'b' || o.buyer_id as ref, o.buyer_name as name, o.phone as phone,
         o.delivered_at as at, o.total_santim as santim, 'order' as what, o.number as no
    from ${orders} o
    where o.shop_id = ${shopId} and o.status = 'delivered' and o.phone <> ''
  union all
  select coalesce(p.phone, 'c' || p.id), 'c' || p.id, p.name, p.phone, s.created_at, s.total_santim, 'sale', s.id
    from ${shopSales} s join ${creditPeople} p on p.shop_id = s.shop_id and p.id = s.person_id
    where s.shop_id = ${shopId} and s.voided_at is null`;

const shape = (r: Record<string, unknown>) => ({
  ref: String(r.ref),
  name: String(r.name),
  phone: (r.phone as string | null) ?? null,
  times: Number(r.times),
  santim: Number(r.santim),
  lastAt: new Date(r.last_at as string),
});

const people = (shopId: ShopId) => sql`
  select k, min(ref) as ref, (array_agg(name order by at desc))[1] as name, max(phone) as phone,
         count(*)::int as times, sum(santim) as santim, max(at) as last_at, min(at) as first_at
  from (${buys(shopId)}) b group by k`;

export async function customerList(shopId: ShopId, q: { filter: CustomerFilter; q?: string; page: number }) {
  const words = q.q?.trim().replace(/\s+/g, " ").slice(0, 60) ?? "";
  // "0911…" and "+251911…" both find the phone kept as +251911….
  const digits = words.replace(/[^\d]/g, "").replace(/^(?:251|0)/, "");
  const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const found = !words
    ? sql`true`
    : digits.length >= 3
      ? sql`(name ilike ${like(words)} or phone like ${like(normalizeEtPhone(words) ?? digits)})`
      : sql`name ilike ${like(words)}`;
  const only =
    q.filter === "regular"
      ? sql`times >= ${REGULAR_AT}`
      : q.filter === "quiet"
        ? sql`last_at < now() - make_interval(days => ${QUIET_DAYS})`
        : sql`true`;
  const rows = await db.execute<Record<string, unknown>>(sql`
    select *, count(*) over ()::int as total from (${people(shopId)}) p
    where ${found} and ${only}
    order by ${q.filter === "quiet" ? sql`last_at desc` : sql`santim desc`}, k
    limit ${PER_PAGE} offset ${(q.page - 1) * PER_PAGE}`);
  return {
    customers: rows.map(shape),
    total: Number(rows[0]?.total ?? 0),
    more: Number(rows[0]?.total ?? 0) > q.page * PER_PAGE,
  };
}

export async function customerCount(shopId: ShopId): Promise<number> {
  const [r] = await db.execute<{ n: number }>(
    sql`select count(distinct k)::int as n from (${buys(shopId)}) b`,
  );
  return Number(r?.n ?? 0);
}

/** One customer: what they bought, and what they owe from the credit book. */
export async function customer(shopId: ShopId, ref: string) {
  const [who] = await db.execute<Record<string, unknown>>(sql`
    select * from (${people(shopId)}) p
    where k in (select k from (${buys(shopId)}) b where ref = ${ref})`);
  if (!who) throw new ApiError(404, "not_found", "Not found.");
  const k = String(who.k);
  const [bought, credit] = await Promise.all([
    db.execute<Record<string, unknown>>(sql`
      select what, no, at, santim from (${buys(shopId)}) b where k = ${k} order by at desc limit 30`),
    db.execute<Record<string, unknown>>(sql`
      select p.id, coalesce(sum(case m.kind when 'given' then m.amount_santim else -m.amount_santim end), 0) as owes
      from ${creditPeople} p
      left join ${creditMoves} m on m.shop_id = p.shop_id and m.person_id = p.id and m.voided_at is null
      where p.shop_id = ${shopId} and coalesce(p.phone, 'c' || p.id) = ${k}
      group by p.id`),
  ]);
  return {
    ...shape(who),
    firstAt: new Date(who.first_at as string),
    credit: credit[0] ? { personId: Number(credit[0].id), owesSantim: Number(credit[0].owes) } : null,
    bought: bought.map((b) => ({
      what: b.what as "order" | "sale",
      number: Number(b.no),
      at: new Date(b.at as string),
      santim: Number(b.santim),
    })),
  };
}
