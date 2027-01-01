/**
 * Item alerts (design-renders-2026-12-25/alerts.png, approved 25 Dec). A buyer saves what they are
 * looking for (words, and optionally a top price, shop type and area) and the bot tells them when:
 *
 *   - a shop lists a matching item after the alert was saved          → "new"
 *   - a matching item comes back in stock                              → "restock"
 *   - a matching item drops to or under the buyer's top price          → "cheaper"
 *
 * Items that already match when the alert is saved get no message: they show in the app.
 *
 * Messages: the first match of a day goes out within minutes; more matches for the same alert that
 * day wait for one message the next morning at 09:00 (Addis Ababa). So at most one message per
 * alert per day. Up to 10 alerts per buyer, each for 60 days; three days before the end the bot
 * asks "Keep it?". Ended alerts stay listed for 30 days so they can be started again, then go.
 *
 * How changes are found: a sweep (one server copy at a time) reads the products whose own row,
 * stock or shop changed since its last cursor, works out each one's state (open shop, active, in
 * stock, lowest price in stock), and compares it with what each matching alert saw last time
 * (alert_items). Only a change from "didn't qualify" to "qualifies" is ever told.
 *
 * Matching uses the same words as the marketplace search (normalizeSearch, contained in the
 * product's search text), and only open shops' active products ever qualify.
 */
import { and, desc, eq, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { db, type Conn } from "../db";
import { alertItems, itemAlerts, products, users } from "../db/schema";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { errorIn } from "../lib/i18n-errors";
import { both, dayBoth, etbAm, type Both } from "../lib/say";
import { normalizeSearch } from "../lib/text";
import { env } from "../env";
import { alertsLink, productLink } from "../lib/start-param";
import { watchFor } from "./find";
import { FIND_VERSION, indexProducts } from "./find-index";
import { findKind } from "./kinds";
import { productCards, type ShopType } from "./marketplace";
import { queueMessage, type OutgoingMessage } from "./queue";
import { isOn, requireOn } from "./switches";

export const ALERT_LIMIT = 10;
export const ALERT_DAYS = 60;
/** "Keep it?" is asked this many days before the end. */
export const ASK_DAYS = 3;
/** Ended alerts stay this long (so "Again" works), then are deleted with what they saw. */
export const KEEP_ENDED_DAYS = 30;
/** When saving, at most this many current matches are recorded (silently). */
const SEED_LIMIT = 500;
/** Products read per sweep page. */
const PAGE = 500;
/** Changes newer than this are left for the next round, so a still-open transaction can commit. */
const SETTLE = "30 seconds";
/**
 * Each round reads again what changed in the two minutes before the cursor, so a save that began
 * earlier but committed late is still seen. Safe to repeat: what already qualifies is never told twice.
 */
const LOOKBACK_MS = 120_000;
/** A match still owed from before yesterday (Addis Ababa) is too old to send; it only shows in the app. */
const staleBefore = sql`((date_trunc('day', now() at time zone 'Africa/Addis_Ababa') - interval '1 day') at time zone 'Africa/Addis_Ababa')`;
/** "2026-12-25" in Addis Ababa by the database's clock, the same clock last_message_at uses. */
const addisDay = sql<string>`to_char(now() at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD')`;
const LEASE_KEY = "alerts.sweep";

type Reason = "new" | "restock" | "cheaper" | "existing";

export interface AlertInput {
  label: string;
  /** Whole ETB, or null for no top price. */
  maxPrice: number | null;
  shopType: ShopType | null;
  area: string | null;
  /**
   * Saved from the search of 1 Jan 2027: matched as it searches (any word order, colours, sizes …)
   * instead of the label as one phrase. `q` and `f` as in its address; the label is only a name then.
   */
  find?: { q: string; f: string; minPrice: number | null; sale: boolean } | null;
}

/** The words an alert matches: the marketplace's own normalising, at most 60 characters. */
export function alertWords(label: string): string {
  return normalizeSearch(label).slice(0, 60).trim();
}

async function cleanInput(raw: AlertInput) {
  const label = raw.label.replace(/\s+/g, " ").trim().slice(0, 60);
  const words = alertWords(label);
  if (words.length < 2) throw new ApiError(422, "validation_failed", "Type at least two letters.");
  const area = raw.area?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  if (raw.shopType && !(await findKind(raw.shopType)))
    throw new ApiError(422, "validation_failed", "Choose a type.");
  const watch = raw.find ? await watchFor(raw.find.q, raw.find.f) : null;
  if (raw.find && !watch) throw new ApiError(422, "validation_failed", "Type at least two letters.");
  // A price said in the words counts too ("white shoes under 5000"); one chosen beside them wins.
  const max = raw.maxPrice === null ? (watch?.price?.max ?? null) : raw.maxPrice * 100;
  const min = raw.find?.minPrice == null ? (watch?.price?.min ?? null) : raw.find.minPrice * 100;
  return {
    label,
    words,
    maxPriceSantim: max,
    shopType: raw.shopType,
    area,
    find: watch && {
      v: FIND_VERSION,
      q: watch.q,
      f: watch.f,
      query: watch.query,
      minSantim: min,
      sale: raw.find!.sale || watch.sale,
    },
  };
}

/** Today's start in Addis Ababa, as SQL. */
const addisToday = sql`(date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;

/** ILIKE pattern for the alert's words, with %, _ and \ taken literally. */
const wordsPattern = (words: SQL) =>
  sql`'%' || replace(replace(replace(${words}, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;

/**
 * Each product's state for alerts: open shop and active product, stock left, and the lowest price
 * among versions with stock (or among all versions for sale when none has stock).
 *
 * "Stock left" counts the units on hand, held or not. An unconfirmed order holds its units for a
 * short while; counting those as gone would send "back in stock" every time such a hold ran out.
 */
function productStates(ids: SQL) {
  return sql`
    select p.id as product_id, p.created_at, p.published_at, p.search_text, s.type::text as shop_type, s.area, s.city,
      (s.status = 'open' and p.status = 'active') as listed,
      coalesce(st.in_stock, false) as in_stock,
      coalesce(st.price_in_stock, st.price_any) as price
    from products p
    join shops s on s.id = p.shop_id
    left join lateral (
      select bool_or(coalesce(vs.on_hand, 0) > 0) as in_stock,
        min(v.price_santim) filter (where coalesce(vs.on_hand, 0) > 0) as price_in_stock,
        min(v.price_santim) as price_any
      from variants v
      left join variant_stock vs on vs.shop_id = v.shop_id and vs.variant_id = v.id
      where v.shop_id = p.shop_id and v.product_id = p.id and v.active
    ) st on true
    where p.id in (${ids})`;
}

const alertMatches = (a: string, st: string) =>
  sql.raw(`${a}.find is null
    and ${st}.search_text ilike '%' || replace(replace(replace(${a}.words, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
    and (${a}.shop_type is null or ${a}.shop_type = ${st}.shop_type)
    and (${a}.area is null or lower(${a}.area) = lower(trim(${st}.area)) or lower(${a}.area) = lower(trim(${st}.city)))`);

/** The same for an alert saved from the search: `ps` is the product's row there (services/find-index.ts). */
const findMatches = (a: string, st: string) =>
  sql.raw(`ps.doc @@ ${a}.q
    and (${a}.find ->> 'minSantim' is null or ps.price_max >= (${a}.find ->> 'minSantim')::bigint)
    and ((${a}.find ->> 'sale')::boolean is not true or ps.sale_pct > 0)
    and (${a}.shop_type is null or ${a}.shop_type = ${st}.shop_type)
    and (${a}.area is null or lower(${a}.area) = lower(trim(${st}.area)) or lower(${a}.area) = lower(trim(${st}.city)))`);

/** Records, without any message, what the alert's words match right now. */
async function seed(conn: Conn, alertId: number, fromSearch: boolean) {
  if (fromSearch) return seedFromSearch(conn, alertId);
  await conn.execute(sql`
    insert into alert_items (alert_id, product_id, qualifies, in_stock, price_santim, reason, notified_at, ever_listed)
    select a.id, st.product_id,
      st.listed and st.in_stock and (a.max_price_santim is null or st.price <= a.max_price_santim),
      st.in_stock, st.price, 'existing', now(), st.listed
    from item_alerts a
    join lateral (
      ${productStates(sql`
        select p2.id from products p2 join shops s2 on s2.id = p2.shop_id
        where p2.search_text ilike ${wordsPattern(sql`a.words`)}
          and (a.shop_type is null or a.shop_type = s2.type::text)
          and (a.area is null or lower(a.area) = lower(trim(s2.area)) or lower(a.area) = lower(trim(s2.city)))
        order by p2.id desc limit ${SEED_LIMIT}`)}
    ) st on true
    where a.id = ${alertId} and ${alertMatches("a", "st")}
    on conflict (alert_id, product_id) do nothing`);
}

async function seedFromSearch(conn: Conn, alertId: number) {
  const seen = await conn.execute(sql`
    insert into alert_items (alert_id, product_id, qualifies, in_stock, price_santim, reason, notified_at, ever_listed)
    select a.id, st.product_id,
      st.listed and st.in_stock and (a.max_price_santim is null or st.price <= a.max_price_santim),
      st.in_stock, st.price, 'existing', now(), st.listed
    from (select *, (find ->> 'query')::tsquery as q from item_alerts where id = ${alertId}) a
    join lateral (select p2.product_id from product_search p2 where p2.doc @@ a.q
      order by p2.product_id desc limit ${SEED_LIMIT}) hit on true
    join lateral (${productStates(sql`hit.product_id`)}) st on true
    join product_search ps on ps.product_id = st.product_id
    where ${findMatches("a", "st")}
    on conflict (alert_id, product_id) do nothing
    returning product_id`);
  if (seen.length >= SEED_LIMIT)
    await conn.execute(
      sql`update item_alerts set find = find || '{"many":true}' where id = ${alertId} and find is not null`,
    );
}

// ---------------------------------------------------------------------------------------------
// The buyer's own alerts
// ---------------------------------------------------------------------------------------------

export async function listAlerts(userId: number) {
  const rows = await db.execute<{
    id: number;
    label: string;
    max_price_santim: string | null;
    shop_type: string | null;
    area: string | null;
    expires_at: Date;
    ended: boolean;
    new_count: number;
  }>(sql`
    select a.id, a.label, a.max_price_santim, a.shop_type, a.area, a.expires_at,
      a.expires_at <= now() as ended,
      (select count(*)::int from alert_items ai
        where ai.alert_id = a.id and ai.qualifies and ai.reason <> 'existing'
          and ai.matched_at > coalesce(a.seen_at, a.created_at)) as new_count
    from item_alerts a
    where a.user_id = ${userId}
    order by a.expires_at <= now(), a.created_at desc`);
  return {
    on: await isOn("item_alerts"),
    limit: ALERT_LIMIT,
    alerts: rows.map((r) => ({
      id: r.id,
      label: r.label,
      maxPrice: r.max_price_santim === null ? null : Number(r.max_price_santim) / 100,
      shopType: r.shop_type,
      area: r.area,
      expiresAt: new Date(r.expires_at).toISOString(),
      ended: r.ended,
      newCount: r.ended ? 0 : r.new_count,
    })),
  };
}

export async function createAlert(userId: number, raw: AlertInput) {
  await requireOn("item_alerts");
  const input = await cleanInput(raw);
  return db.transaction(async (tx) => {
    // One save at a time per buyer, so two taps can't pass the limit together.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const [{ n }] = (await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from item_alerts where user_id = ${userId} and expires_at > now()`)) as unknown as [
      { n: number },
    ];
    if (n >= ALERT_LIMIT)
      throw new ApiError(409, "conflict", `You can have up to ${ALERT_LIMIT} alerts. Delete one first.`);
    const [same] = await tx
      .select({ id: itemAlerts.id })
      .from(itemAlerts)
      .where(
        and(
          eq(itemAlerts.userId, userId),
          input.find
            ? sql`${itemAlerts.find} ->> 'query' = ${input.find.query}
                and (${itemAlerts.find} ->> 'minSantim')::bigint is not distinct from ${input.find.minSantim}::bigint
                and (${itemAlerts.find} ->> 'sale')::boolean = ${input.find.sale}`
            : and(isNull(itemAlerts.find), eq(itemAlerts.words, input.words)),
          sql`${itemAlerts.expiresAt} > now()`,
          input.maxPriceSantim === null
            ? isNull(itemAlerts.maxPriceSantim)
            : eq(itemAlerts.maxPriceSantim, input.maxPriceSantim),
          input.shopType === null ? isNull(itemAlerts.shopType) : eq(itemAlerts.shopType, input.shopType),
          input.area === null
            ? isNull(itemAlerts.area)
            : sql`lower(${itemAlerts.area}) = lower(${input.area})`,
        ),
      );
    if (same) return { id: same.id };
    const [row] = await tx
      .insert(itemAlerts)
      .values({
        userId,
        ...input,
        expiresAt: sql`now() + make_interval(days => ${ALERT_DAYS})`,
        seenAt: sql`now()`,
      })
      .returning({ id: itemAlerts.id });
    await seed(tx, row!.id, !!input.find);
    return { id: row!.id };
  });
}

async function ownAlert(userId: number, id: number) {
  const [a] = await db
    .select()
    .from(itemAlerts)
    .where(and(eq(itemAlerts.id, id), eq(itemAlerts.userId, userId)));
  if (!a) throw new ApiError(404, "not_found", "This alert isn't there any more.");
  return a;
}

/** One alert with its current matches, newest first, each with why it came. Marks them seen. */
export async function getAlert(userId: number, id: number) {
  const a = await ownAlert(userId, id);
  const seen = a.seenAt ?? a.createdAt;
  const rows = await db
    .select({
      productId: alertItems.productId,
      publicId: products.publicId,
      reason: alertItems.reason,
      wasPriceSantim: alertItems.wasPriceSantim,
      priceSantim: alertItems.priceSantim,
      matchedAt: alertItems.matchedAt,
    })
    .from(alertItems)
    .innerJoin(products, eq(products.id, alertItems.productId))
    .where(and(eq(alertItems.alertId, a.id), eq(alertItems.qualifies, true)))
    .orderBy(sql`${alertItems.matchedAt} desc nulls last`, desc(alertItems.productId))
    .limit(50);
  const cards =
    rows.length === 0
      ? []
      : await productCards(
          inArray(
            products.id,
            rows.map((r) => r.productId),
          ),
          [desc(products.id)],
          50,
          // Not "in stock only": an alert counts stock on the shelf, so an item whose last unit is
          // held by an unconfirmed order still shows here (marked sold out) instead of vanishing
          // right after the bot named it.
          false,
        );
  const byId = new Map(cards.map((c) => [c.publicId, c]));
  const items = rows.flatMap((r) => {
    const card = byId.get(r.publicId);
    if (!card) return [];
    const told = r.reason !== "existing" && r.matchedAt;
    return [
      {
        ...card,
        reason: told ? (r.reason as Reason) : null,
        matchedAt: told ? r.matchedAt!.toISOString() : null,
        wasPrice: r.reason === "cheaper" && r.wasPriceSantim !== null ? r.wasPriceSantim / 100 : null,
        /** The price this alert watches: the lowest among versions in stock, in santim. */
        matchPrice: r.priceSantim,
        isNew: Boolean(told && r.matchedAt! > seen),
      },
    ];
  });
  await db
    .update(itemAlerts)
    .set({ seenAt: sql`now()` })
    .where(eq(itemAlerts.id, a.id));
  return {
    alert: {
      id: a.id,
      label: a.label,
      maxPrice: a.maxPriceSantim === null ? null : a.maxPriceSantim / 100,
      shopType: a.shopType,
      area: a.area,
      expiresAt: a.expiresAt.toISOString(),
      ended: a.expiresAt.getTime() <= Date.now(),
    },
    items,
  };
}

/** Changes the words or limits. What it saw before is forgotten and the new matches recorded silently. */
export async function updateAlert(userId: number, id: number, raw: AlertInput) {
  await requireOn("item_alerts");
  const a = await ownAlert(userId, id);
  // One saved from the search stays one: the same search with a new price, or the new words.
  const was = a.find;
  const sameWords = was && raw.label.replace(/\s+/g, " ").trim() === a.label;
  const input = await cleanInput({
    ...raw,
    find:
      raw.find ??
      (!was
        ? null
        : sameWords
          ? {
              q: was.q,
              f: was.f,
              minPrice: was.minSantim === null ? null : was.minSantim / 100,
              sale: was.sale,
            }
          : { q: raw.label, f: "", minPrice: null, sale: false }),
  });
  await db.transaction(async (tx) => {
    await tx
      .update(itemAlerts)
      .set({ ...input, updatedAt: sql`now()`, seenAt: sql`now()`, watchFrom: sql`now()` })
      .where(eq(itemAlerts.id, a.id));
    await tx.delete(alertItems).where(eq(alertItems.alertId, a.id));
    await seed(tx, a.id, !!input.find);
  });
  return { id: a.id };
}

/** "Keep" (before the end) or "Again" (after it): 60 days from now. An ended one counts toward the 10 again. */
export async function renewAlert(userId: number, id: number) {
  await requireOn("item_alerts");
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const [a] = await tx
      .select()
      .from(itemAlerts)
      .where(and(eq(itemAlerts.id, id), eq(itemAlerts.userId, userId)));
    if (!a) throw new ApiError(404, "not_found", "This alert isn't there any more.");
    const ended = a.expiresAt.getTime() <= Date.now();
    if (ended) {
      const [{ n }] = (await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from item_alerts where user_id = ${userId} and expires_at > now()`)) as unknown as [
        { n: number },
      ];
      if (n >= ALERT_LIMIT)
        throw new ApiError(409, "conflict", `You can have up to ${ALERT_LIMIT} alerts. Delete one first.`);
    }
    await tx
      .update(itemAlerts)
      .set({
        expiresAt: sql`now() + make_interval(days => ${ALERT_DAYS})`,
        expiryAskedAt: null,
        updatedAt: sql`now()`,
        ...(ended ? { seenAt: sql`now()`, watchFrom: sql`now()` } : {}),
      })
      .where(eq(itemAlerts.id, a.id));
    // Started again after it ended: what changed meanwhile was never watched, so start fresh.
    if (ended) {
      await tx.delete(alertItems).where(eq(alertItems.alertId, a.id));
      await seed(tx, a.id, !!a.find);
    }
    const [r] = await tx
      .select({ expiresAt: itemAlerts.expiresAt })
      .from(itemAlerts)
      .where(eq(itemAlerts.id, a.id));
    return { id: a.id, expiresAt: r!.expiresAt.toISOString() };
  });
}

export async function deleteAlert(userId: number, id: number) {
  const a = await ownAlert(userId, id);
  await db.delete(itemAlerts).where(eq(itemAlerts.id, a.id));
  return { ok: true };
}

/** The areas and cities of open shops, for the "Area" choice. */
export async function alertAreas(): Promise<string[]> {
  const rows = await db.execute<{ name: string }>(sql`
    select distinct initcap(trim(x)) as name from (
      select area as x from shops where status = 'open' and coalesce(trim(area), '') <> ''
      union select city from shops where status = 'open' and coalesce(trim(city), '') <> ''
    ) t order by 1 limit 200`);
  return rows.map((r) => r.name);
}

// ---------------------------------------------------------------------------------------------
// The sweep (job runner)
// ---------------------------------------------------------------------------------------------

interface Lease {
  at?: string;
  cursorAt?: string;
  cursorId?: number;
  /** The last round stopped at its page limit: the next one carries on from the cursor. */
  more?: boolean;
  /**
   * The cursor at which a look-back round hit its page limit before getting back to it. While
   * the cursor is still there, rounds don't look back again (they would re-read the same pages).
   */
  stuckAt?: string | null;
}

/**
 * Whether cursor a is after cursor b. The times are compared as numbers, down to the microsecond:
 * as text, "…10.345Z" would sort after "…10.345678Z".
 */
export function cursorAfter(aAt: string, aId: number, bAt: string, bId: number): boolean {
  const parts = (at: string): [number, number] => {
    const frac = (/\.(\d+)/.exec(at)?.[1] ?? "").padEnd(6, "0").slice(0, 6);
    return [Math.floor(Date.parse(at) / 1000), Number(frac)];
  };
  const [aSec, aMicro] = parts(aAt);
  const [bSec, bMicro] = parts(bAt);
  if (aSec !== bSec) return aSec > bSec;
  if (aMicro !== bMicro) return aMicro > bMicro;
  return aId > bId;
}

/** Takes the sweep's turn when no copy took it in the last 90 seconds. The first ever turn starts now. */
async function takeTurn(): Promise<Lease | null> {
  const rows = await db.execute<{ value: Lease }>(sql`
    insert into platform_settings (key, value)
      values (${LEASE_KEY}, jsonb_build_object('at', now(), 'cursorAt', now(), 'cursorId', 0))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('at', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'at')::timestamptz, 'epoch') < now() - interval '90 seconds'
    returning value`);
  return rows[0]?.value ?? null;
}

/**
 * Renews the turn after every page, and moves the saved cursor only forward. The comparison is
 * made by the database, so a slow copy that lost its turn can't put an older cursor back.
 * Exported for tests.
 */
export async function saveCursor(at: string, id: number) {
  await db.execute(sql`
    update platform_settings
      set value = value || jsonb_build_object('at', now()) ||
        case when (coalesce((value ->> 'cursorAt')::timestamptz, 'epoch'), coalesce((value ->> 'cursorId')::int, 0))
            < (${at}::timestamptz, ${id}::int)
          then jsonb_build_object('cursorAt', ${at}::text, 'cursorId', ${id}::int)
          else '{}'::jsonb end
    where key = ${LEASE_KEY}`);
}

async function saveMore(more: boolean, stuckAt: string | null) {
  await db.execute(sql`
    update platform_settings
      set value = value || jsonb_build_object('more', ${more}::boolean, 'stuckAt', ${stuckAt}::text)
    where key = ${LEASE_KEY}`);
}

type MatchRow = {
  alert_id: number;
  product_id: number;
  alert_created_at: Date;
  max_price_santim: string | null;
  created_at: Date;
  listed: boolean;
  in_stock: boolean;
  price: string | null;
  prev_qualifies: boolean | null;
  prev_in_stock: boolean | null;
  prev_price: string | null;
  prev_reason: Reason | null;
  prev_ever_listed: boolean | null;
  /** The alert is for items on sale. */
  wants_sale?: boolean | null;
};

/**
 * The changed products for alerts saved from the search: those that match now, and those an alert
 * knew that no longer do (size 46 sold out): kept as "none in stock", so its return is told. A fault
 * here is logged and never holds up the other alerts.
 */
async function searchChanges(ids: number[]): Promise<MatchRow[]> {
  try {
    const [any] = await db.execute(
      sql`select 1 as one from item_alerts where find is not null and expires_at > now() limit 1`,
    );
    if (!any) return [];
    // Written again first: the search's own sweep may not have come to them yet.
    await indexProducts(ids);
    const rows = await db.execute<MatchRow & { fits: boolean }>(sql`
      with st as (${productStates(
        sql.join(
          ids.map((i) => sql`${i}`),
          sql`, `,
        ),
      )}),
      al as materialized (select a.*, (a.find ->> 'query')::tsquery as q from item_alerts a
        where a.expires_at > now() and a.find is not null)
      select * from (
        select a.id as alert_id, st.product_id, a.watch_from as alert_created_at, a.max_price_santim,
          -- All that matched was written down when it was saved. So one that wasn't there, and is now,
          -- is new to this buyer even if the shop had the item before: its size 46 came in, or it
          -- went on sale. (A draft is new the day it is shown.)
          case when ai.alert_id is null and a.find ->> 'many' is null then now()
            else greatest(st.created_at, st.published_at) end as created_at,
          st.listed, st.in_stock, st.price, (a.find ->> 'sale')::boolean as wants_sale,
          ai.qualifies as prev_qualifies, ai.in_stock as prev_in_stock, ai.price_santim as prev_price,
          ai.reason as prev_reason, ai.ever_listed as prev_ever_listed,
          coalesce(${findMatches("a", "st")}, false) as fits
        from st join al a on true
        left join product_search ps on ps.product_id = st.product_id
        left join alert_items ai on ai.alert_id = a.id and ai.product_id = st.product_id) x
      where fits or prev_qualifies is not null`);
    return rows.map((r) => ({ ...r, in_stock: r.in_stock && r.fits }));
  } catch (err) {
    log.warn("alerts saved from a search were not checked", { products: ids.length, err: String(err) });
    return [];
  }
}

/**
 * After the search's rules change, the saved searches are written with the new ones, once every item
 * has been. What they find now and didn't before was there all along: written down, not told.
 */
async function refreshWatched() {
  const old = await db
    .select({ id: itemAlerts.id, find: itemAlerts.find })
    .from(itemAlerts)
    .where(sql`${itemAlerts.find} is not null and (${itemAlerts.find} ->> 'v')::int <> ${FIND_VERSION}`)
    .limit(500);
  if (old.length === 0) return;
  const [behind] = await db.execute(
    sql`select 1 as one from product_search where version <> ${FIND_VERSION} limit 1`,
  );
  if (behind) return;
  for (const a of old) {
    const watch = await watchFor(a.find!.q, a.find!.f);
    await db.transaction(async (tx) => {
      await tx
        .update(itemAlerts)
        .set({ find: { ...a.find!, v: FIND_VERSION, query: watch?.query ?? a.find!.query } })
        .where(eq(itemAlerts.id, a.id));
      await seed(tx, a.id, true);
    });
  }
}

/** What one product's new state means for one alert. Exported for tests. */
export function decide(r: {
  qualifies: boolean;
  inStock: boolean;
  price: number | null;
  maxPrice: number | null;
  productIsNewer: boolean;
  prev: {
    qualifies: boolean;
    inStock: boolean;
    price: number | null;
    reason: Reason;
    /**
     * False while buyers could never have had it since the alert was saved: its shop wasn't open
     * or the product not active, or it has only been listed without stock.
     */
    everListed?: boolean;
  } | null;
}): { tell: false } | { tell: true; reason: Exclude<Reason, "existing">; wasPrice: number | null } {
  if (!r.qualifies) return { tell: false };
  if (r.prev?.qualifies) return { tell: false };
  if (!r.prev) return r.productIsNewer ? { tell: true, reason: "new", wasPrice: null } : { tell: false };
  // It was there when the alert was saved but hidden from buyers (the shop hadn't opened, the
  // product was a draft) and has had no stock since: the first time it can be bought is new to
  // this buyer, not a restock.
  if (r.prev.everListed === false) return { tell: true, reason: "new", wasPrice: null };
  // It had stock but cost more than the top price: the price came down.
  if (r.prev.inStock && r.maxPrice !== null && r.prev.price !== null && r.prev.price > r.maxPrice)
    return { tell: true, reason: "cheaper", wasPrice: r.prev.price };
  // Listed after the alert started watching and never told before (seen without stock first):
  // that's a new listing, not a restock.
  if (r.prev.reason === "existing" && r.productIsNewer) return { tell: true, reason: "new", wasPrice: null };
  if (!r.prev.inStock) return { tell: true, reason: "restock", wasPrice: null };
  // It stopped qualifying for another reason (the shop paused, the product was hidden) and is back.
  return { tell: false };
}

/** Compares the changed products with every alert they match and records what changed. */
async function applyChanges(ids: number[]) {
  if (ids.length === 0) return 0;
  const byWords = await db.execute<MatchRow>(sql`
    with st as (${productStates(
      sql.join(
        ids.map((i) => sql`${i}`),
        sql`, `,
      ),
    )})
    select a.id as alert_id, st.product_id, a.watch_from as alert_created_at, a.max_price_santim,
      st.created_at, st.listed, st.in_stock, st.price,
      ai.qualifies as prev_qualifies, ai.in_stock as prev_in_stock, ai.price_santim as prev_price,
      ai.reason as prev_reason, ai.ever_listed as prev_ever_listed
    from st
    join item_alerts a on a.expires_at > now() and ${alertMatches("a", "st")}
    left join alert_items ai on ai.alert_id = a.id and ai.product_id = st.product_id`);
  const rows = [...byWords, ...(await searchChanges(ids))];
  let told = 0;
  const events: (typeof alertItems.$inferInsert)[] = [];
  const states: (typeof alertItems.$inferInsert)[] = [];
  for (const r of rows) {
    const price = r.price === null ? null : Number(r.price);
    const maxPrice = r.max_price_santim === null ? null : Number(r.max_price_santim);
    const qualifies = r.listed && r.in_stock && (maxPrice === null || (price !== null && price <= maxPrice));
    const prev =
      r.prev_qualifies === null
        ? null
        : {
            qualifies: r.prev_qualifies,
            inStock: r.prev_in_stock!,
            price: r.prev_price === null ? null : Number(r.prev_price),
            reason: r.prev_reason!,
            everListed: r.prev_ever_listed !== false,
          };
    if (!r.listed) {
      // Hidden from buyers (the shop is paused or not open, the product not active). The stock and
      // price buyers last saw are kept as they were, so a restock or a lower price made meanwhile
      // is still told when the item shows again.
      if (prev?.qualifies)
        states.push({
          alertId: r.alert_id,
          productId: r.product_id,
          qualifies: false,
          inStock: prev.inStock,
          priceSantim: prev.price,
          everListed: prev.everListed,
          reason: "existing",
          notifiedAt: sql`now()` as never,
        });
      continue;
    }
    let d = decide({
      qualifies,
      inStock: r.in_stock,
      price,
      maxPrice,
      productIsNewer: new Date(r.created_at) > new Date(r.alert_created_at),
      prev,
    });
    // On sale again, for an alert that asked for sales: the price came down, it wasn't out of stock.
    const was = prev?.price ?? null;
    if (d.tell && d.reason === "restock" && r.wants_sale && was !== null && price !== null && price < was)
      d = { tell: true, reason: "cheaper", wasPrice: was };
    const base = {
      alertId: r.alert_id,
      productId: r.product_id,
      qualifies,
      inStock: r.in_stock,
      priceSantim: price,
      // Listed without stock doesn't count as seen yet (see decide).
      everListed: (prev ? prev.everListed : true) || r.in_stock,
    };
    if (d.tell) {
      told++;
      events.push({
        ...base,
        reason: d.reason,
        wasPriceSantim: d.wasPrice,
        matchedAt: sql`now()` as never,
        notifiedAt: null,
      });
    } else if (
      r.prev_qualifies !== qualifies ||
      r.prev_in_stock !== r.in_stock ||
      (r.prev_price === null ? null : Number(r.prev_price)) !== price ||
      (r.prev_ever_listed !== false) !== base.everListed
    ) {
      // Unchanged rows are not written again (every order hold would otherwise rewrite them).
      states.push({ ...base, reason: "existing", notifiedAt: sql`now()` as never });
    }
  }
  for (let i = 0; i < events.length; i += 500) {
    await db
      .insert(alertItems)
      .values(events.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [alertItems.alertId, alertItems.productId],
        set: {
          qualifies: sql`excluded.qualifies`,
          inStock: sql`excluded.in_stock`,
          priceSantim: sql`excluded.price_santim`,
          reason: sql`excluded.reason`,
          wasPriceSantim: sql`excluded.was_price_santim`,
          everListed: sql`excluded.ever_listed`,
          matchedAt: sql`excluded.matched_at`,
          notifiedAt: null,
          updatedAt: sql`now()`,
        },
      });
  }
  for (let i = 0; i < states.length; i += 500) {
    // Only the state moves: a message still owed stays owed (it is sent only while it qualifies).
    await db
      .insert(alertItems)
      .values(states.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [alertItems.alertId, alertItems.productId],
        set: {
          qualifies: sql`excluded.qualifies`,
          inStock: sql`excluded.in_stock`,
          priceSantim: sql`excluded.price_santim`,
          everListed: sql`excluded.ever_listed`,
          updatedAt: sql`now()`,
        },
      });
  }
  return told;
}

/** One page of products changed after the cursor (and settled), oldest change first. */
async function changedAfter(cursorAt: string, cursorId: number, pageSize: number) {
  return db.execute<{ id: number; at: string }>(sql`
    with changed as (
      select p.id, p.updated_at as at from products p where p.updated_at > ${cursorAt}::timestamptz - interval '1 second'
      union all
      select v.product_id, vs.updated_at from variant_stock vs
        join variants v on v.shop_id = vs.shop_id and v.id = vs.variant_id
        where vs.updated_at > ${cursorAt}::timestamptz - interval '1 second'
      union all
      select p.id, s.updated_at from shops s join products p on p.shop_id = s.id
        where s.updated_at > ${cursorAt}::timestamptz - interval '1 second'
    )
    select id, to_char(max(at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
    from changed group by id
    having max(at) <= now() - interval '${sql.raw(SETTLE)}'
      and (max(at), id) > (${cursorAt}::timestamptz, ${cursorId}::int)
    order by max(at), id
    limit ${pageSize}`);
}

/**
 * The job runner's alert round: find what changed, then send what's due, ask before alerts end,
 * and delete long-ended ones. Returns counts for the log. Safe to call on every copy: only one
 * takes the turn.
 */
export async function alertSweep(
  stop: () => boolean = () => false,
  /** Only tests pass smaller numbers. */
  limits: { pageSize: number; pages: number } = { pageSize: PAGE, pages: 20 },
) {
  const lease = await takeTurn();
  if (!lease) return null;
  await refreshWatched().catch((err: unknown) =>
    log.warn("alerts saved from a search were not rewritten", { err: String(err) }),
  );
  const saved = lease.cursorAt ?? new Date().toISOString();
  const savedId = lease.cursorId ?? 0;
  const here = `${saved}/${savedId}`;
  const lookBack = !lease.more && lease.stuckAt !== here;
  // After a round that read everything, the next looks back two minutes for changes saved late.
  // After one cut short at its page limit, it carries on from the cursor: starting two minutes
  // back every time could re-read the same pages for ever when very many products change at once
  // (a shop with thousands of products reopening), and never reach what came after.
  // And after a look-back that itself hit the page limit, there is no second look-back from the
  // same cursor: it would read the same pages again and again.
  let cursorAt = lookBack ? new Date(Date.parse(saved) - LOOKBACK_MS).toISOString() : saved;
  let cursorId = lookBack ? 0 : savedId;
  // The saved cursor only moves forward.
  let highAt = saved;
  let highId = savedId;
  let drained = false;
  let pagesRead = 0;
  let matched = 0;
  for (let page = 0; page < limits.pages && !stop(); page++) {
    const rows = await changedAfter(cursorAt, cursorId, limits.pageSize);
    pagesRead++;
    if (rows.length === 0) {
      drained = true;
      break;
    }
    matched += await applyChanges(rows.map((r) => r.id));
    const last = rows[rows.length - 1]!;
    cursorAt = last.at;
    cursorId = last.id;
    if (cursorAfter(cursorAt, cursorId, highAt, highId)) {
      highAt = cursorAt;
      highId = cursorId;
    }
    await saveCursor(highAt, highId);
    if (rows.length < limits.pageSize) {
      drained = true;
      break;
    }
  }
  const moved = highAt !== saved || highId !== savedId;
  const hitLimit = !drained && pagesRead >= limits.pages;
  await saveMore(
    !drained,
    // A look-back that used every page without passing the cursor: don't repeat it from here.
    lookBack && hitLimit && !moved ? here : moved ? null : (lease.stuckAt ?? null),
  );
  // Too old to send (alerts were off, or the buyer hadn't allowed messages): kept for the app only.
  await db.execute(sql`
    update alert_items set notified_at = now() where notified_at is null and matched_at < ${staleBefore}`);
  const on = await isOn("item_alerts");
  const sent = on && !stop() ? await sendDue() : 0;
  const asked = on && !stop() ? await askBeforeEnd() : 0;
  // While alerts are off nobody can keep or restart one, so none is deleted.
  const removed = on
    ? await db
        .delete(itemAlerts)
        .where(lt(itemAlerts.expiresAt, sql`now() - make_interval(days => ${KEEP_ENDED_DAYS})`))
        .returning({ id: itemAlerts.id })
    : [];
  return { matched, sent, asked, removed: removed.length };
}

function etb(santim: number | null): string {
  if (santim === null) return "";
  return `ETB ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(santim / 100)}`;
}

/** The same amount in Amharic: "1,250 ብር". */
const etbA = (santim: number | null): string => (santim === null ? "" : etbAm(santim));

const myAlertsLink = (id?: number) => alertsLink(env.TELEGRAM_BOT_USERNAME, id);

interface DueItem {
  name: string;
  detail: string | null;
  price: number | null;
  reason: Reason;
  wasPrice: number | null;
  shopName: string;
  shopCode: string;
  publicId: string;
}

/** The bot message for one alert (alerts.png, I5). Exported for tests. */
export function alertMessage(
  chatId: number,
  alert: { id: number; label: string },
  items: DueItem[],
  total: number,
  day: string,
): OutgoingMessage {
  const base = { chatId, dedupeKey: `alert:${alert.id}:${day}` };
  if (total === 1) {
    const it = items[0]!;
    const head =
      it.reason === "restock"
        ? both(`🔔 Back in stock for "${alert.label}"`, `🔔 ለ"${alert.label}" እንደገና ገብቷል`)
        : it.reason === "cheaper"
          ? both(`🔔 Cheaper for "${alert.label}"`, `🔔 ለ"${alert.label}" ዋጋው ቀንሷል`)
          : both(`🔔 New for "${alert.label}"`, `🔔 ለ"${alert.label}" አዲስ`);
    const cheaper = it.reason === "cheaper" && it.wasPrice !== null;
    const price = cheaper ? `${etb(it.price)} (was ${etb(it.wasPrice)})` : etb(it.price);
    const priceAm = cheaper ? `${etbA(it.price)} (ነበር ${etbA(it.wasPrice)})` : etbA(it.price);
    return {
      ...base,
      text: both(
        `${head.en}\n${it.name}${it.detail ? `, ${it.detail}` : ""}\n${price} at ${it.shopName}`,
        `${head.am}\n${it.name}${it.detail ? `፣ ${it.detail}` : ""}\n${priceAm} በ${it.shopName}`,
      ),
      buttons: [
        [
          {
            text: both("View it", "ዕቃውን ይመልከቱ"),
            url: productLink(env.TELEGRAM_BOT_USERNAME, it.shopCode, it.publicId),
          },
          { text: both("My alerts", "ማሳወቂያዎቼ"), url: myAlertsLink() },
        ],
      ],
    };
  }
  const lines = items.map((it) =>
    it.reason === "restock"
      ? `• ${it.name}, back in stock at ${it.shopName}, ${etb(it.price)}`
      : it.reason === "cheaper"
        ? `• ${it.name}, now ${etb(it.price)} at ${it.shopName}`
        : `• ${it.name}, ${etb(it.price)} at ${it.shopName}`,
  );
  const linesAm = items.map((it) =>
    it.reason === "restock"
      ? `• ${it.name}፣ በ${it.shopName} እንደገና ገብቷል፣ ${etbA(it.price)}`
      : it.reason === "cheaper"
        ? `• ${it.name}፣ አሁን ${etbA(it.price)} በ${it.shopName}`
        : `• ${it.name}፣ ${etbA(it.price)} በ${it.shopName}`,
  );
  const extra = total - items.length;
  const more = extra > 0 ? `\n…and ${extra} more` : "";
  const moreAm = extra > 0 ? `\n…እና ሌሎች ${extra}` : "";
  return {
    ...base,
    text: both(
      `🔔 ${total} more for "${alert.label}"\n${lines.join("\n")}${more}`,
      `🔔 ለ"${alert.label}" ተጨማሪ ${total}\n${linesAm.join("\n")}${moreAm}`,
    ),
    buttons: [[{ text: both("See them", "ይመልከቷቸው"), url: myAlertsLink(alert.id) }]],
  };
}

/**
 * Sends each alert that has something owed and hasn't had a message today: at once when what's
 * owed came today, at 09:00 when it waited from an earlier day.
 */
async function sendDue(): Promise<number> {
  const due = await db.execute<{ id: number }>(sql`
    select a.id from item_alerts a join users u on u.id = a.user_id
    where a.expires_at > now() and u.can_message
      and (a.last_message_at is null or a.last_message_at < ${addisToday})
      and exists (
        select 1 from alert_items ai
          join products p on p.id = ai.product_id
          join shops s on s.id = p.shop_id
        where ai.alert_id = a.id and ai.notified_at is null and ai.qualifies
          and ai.matched_at >= ${staleBefore}
          -- The same test sendOne makes, so an alert whose owed items are all hidden isn't picked
          -- every round ahead of the others.
          and s.status = 'open' and p.status = 'active'
          and (ai.matched_at >= ${addisToday} or now() >= ${addisToday} + interval '9 hours'))
    order by a.id limit 200`);
  let sent = 0;
  for (const { id } of due) {
    try {
      if (await sendOne(id)) sent++;
    } catch (err) {
      log.warn("alert message failed", { err, alertId: id });
    }
  }
  return sent;
}

async function sendOne(alertId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [a] = await tx
      .select({ id: itemAlerts.id, userId: itemAlerts.userId, label: itemAlerts.label, day: addisDay })
      .from(itemAlerts)
      .where(
        and(
          eq(itemAlerts.id, alertId),
          sql`${itemAlerts.expiresAt} > now()`,
          sql`(${itemAlerts.lastMessageAt} is null or ${itemAlerts.lastMessageAt} < ${addisToday})`,
        ),
      )
      .for("update");
    if (!a) return false;
    const rows = await tx.execute<{
      name: string;
      detail: string | null;
      price: string | null;
      reason: Reason;
      was: string | null;
      shop_name: string;
      shop_code: string;
      public_id: string;
      total: number;
    }>(sql`
      -- One statement: exactly the rows that stop being owed are the rows the message is built
      -- from (the five shown and the "…and N more"). An item hidden right now (its shop paused, the
      -- product not active) stays owed and is told when it shows again; if that takes too long the
      -- round's stale rule clears it.
      with hit as (
        update alert_items ai set notified_at = now()
        from products p join shops s on s.id = p.shop_id
        where p.id = ai.product_id and ai.alert_id = ${a.id} and ai.notified_at is null and ai.qualifies
          and ai.matched_at >= ${staleBefore} and s.status = 'open' and p.status = 'active'
        returning ai.product_id, ai.price_santim, ai.reason, ai.was_price_santim, ai.matched_at
      )
      select p.name,
        nullif(concat_ws(' · ',
          (select v.options->>0 from variants v where v.shop_id = p.shop_id and v.product_id = p.id and v.active
            order by v.price_santim, v.id limit 1),
          nullif(p.facts->>'condition', '')), '') as detail, hit.price_santim as price, hit.reason,
        hit.was_price_santim as was, s.name as shop_name, s.code as shop_code, p.public_id,
        count(*) over ()::int as total
      from hit
      join products p on p.id = hit.product_id
      join shops s on s.id = p.shop_id
      order by hit.matched_at desc, hit.product_id desc
      limit 5`);
    if (rows.length === 0) return false;
    await queueMessage(
      tx,
      alertMessage(
        a.userId,
        a,
        rows.map((r) => ({
          name: r.name,
          detail: r.detail,
          price: r.price === null ? null : Number(r.price),
          reason: r.reason,
          wasPrice: r.was === null ? null : Number(r.was),
          shopName: r.shop_name,
          shopCode: r.shop_code,
          publicId: r.public_id,
        })),
        rows[0]!.total,
        a.day,
      ),
    );
    await tx
      .update(itemAlerts)
      .set({ lastMessageAt: sql`now()` })
      .where(eq(itemAlerts.id, a.id));
    return true;
  });
}

/** "Your alert "ps5" ends in 3 days. Keep it for 60 more days?" once per period. */
async function askBeforeEnd(): Promise<number> {
  const rows = await db.execute<{ id: number; user_id: number; label: string; day: string }>(sql`
    update item_alerts a set expiry_asked_at = now()
    from users u
    where u.id = a.user_id and u.can_message and a.expiry_asked_at is null
      and a.expires_at > now() and a.expires_at <= now() + make_interval(days => ${ASK_DAYS})
      and a.id in (select a2.id from item_alerts a2 join users u2 on u2.id = a2.user_id
        where u2.can_message and a2.expiry_asked_at is null
          and a2.expires_at > now() and a2.expires_at <= now() + make_interval(days => ${ASK_DAYS})
        order by a2.expires_at limit 200)
    returning a.id, a.user_id, a.label, ${addisDay} as day`);
  for (const r of rows) {
    await queueMessage(db, {
      chatId: Number(r.user_id),
      dedupeKey: `alert:${r.id}:ask:${r.day}`,
      text: both(
        `⏳ Your alert "${r.label}" ends in ${ASK_DAYS} days. Keep it for ${ALERT_DAYS} more days?`,
        `⏳ የ"${r.label}" ማሳወቂያዎ በ${ASK_DAYS} ቀን ውስጥ ያልቃል። ለተጨማሪ ${ALERT_DAYS} ቀናት ይቆይ?`,
      ),
      buttons: [
        [
          { text: both("Keep it", "አቆይ"), callback_data: `ak:${r.id}` },
          { text: both("Let it end", "እንዲያልቅ ተው"), callback_data: `ae:${r.id}` },
        ],
      ],
    });
  }
  return rows.length;
}

/** The bot's "Keep it" button. Only the alert's own buyer can press it. */
export async function keepFromBot(userId: number, alertId: number): Promise<Both> {
  try {
    const r = await renewAlert(userId, alertId);
    const end = dayBoth(new Date(r.expiresAt));
    return both(`Kept until ${end.en}.`, `እስከ ${end.am} ይቆያል።`);
  } catch (err) {
    // The same refusal the app shows, in both languages (src/lib/i18n-errors.ts).
    if (err instanceof ApiError) return both(err.message, errorIn("am", err.message));
    throw err;
  }
}

/** The bot's "Let it end" button: nothing changes; it ends on its date. */
export async function letEndFromBot(userId: number, alertId: number): Promise<Both | null> {
  const [a] = await db
    .select({ expiresAt: itemAlerts.expiresAt })
    .from(itemAlerts)
    .where(and(eq(itemAlerts.id, alertId), eq(itemAlerts.userId, userId)));
  if (!a) return null;
  const end = dayBoth(a.expiresAt);
  return both(`OK. It ends on ${end.en}.`, `እሺ። በ${end.am} ያልቃል።`);
}
