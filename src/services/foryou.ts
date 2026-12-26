import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { interestEvents, interestHides, products, shops, users } from "../db/schema";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { normalizeSearch } from "../lib/text";
import { productCards } from "./marketplace";
import { isOn } from "./switches";

/**
 * For you (foryou.png). Learns from what a person opened and searched for (interest_events), the
 * shops they follow and what they ordered, over the last 90 days, only while "Personalised for
 * me" is on and the "foryou" switch is on. Nothing here is ever shown to shops.
 *
 * Scoring is plain and explainable: each signal adds weight to a shop, a kind of shop and the
 * words in item names; newer signals count more (half every 30 days). An item scores by its
 * shop, its kind and the words it shares with what the person looked at. Near the top one shop
 * never fills the list: each further item from a shop counts a little less.
 */

export const HISTORY_DAYS = 90;
const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 30;
/** Words too common to say anything about a person's taste. */
const STOP = new Set(["gb", "tb", "new", "used", "the", "and", "for", "with", "pro", "max", "plus", "mini"]);

export type Reason =
  | { kind: "viewed"; term: string; times: number }
  | { kind: "searched"; words: string }
  | { kind: "follow"; shop: string }
  | { kind: "ordered"; shop: string }
  | { kind: "shop"; shop: string }
  | { kind: "popular" };

interface ShopInterest {
  w: number;
  name: string;
  followed: boolean;
  ordered: boolean;
}
interface TermInterest {
  w: number;
  viewed: number;
  searched: string | null;
}
export interface Profile {
  shops: Map<number, ShopInterest>;
  types: Map<string, number>;
  terms: Map<string, TermInterest>;
  hiddenItems: Set<number>;
  fewerShops: Set<number>;
  ordered: Set<number>;
  /** Items already opened: still shown, but after new finds. */
  viewedItems: Set<number>;
  ownShops: Set<number>;
}

export function wordsOf(text: string): string[] {
  return [...new Set(normalizeSearch(text).split(" "))].filter((w) => w.length >= 2 && !STOP.has(w));
}

const decay = (at: Date, now: number) =>
  Math.pow(0.5, Math.max(0, now - at.getTime()) / DAY_MS / HALF_LIFE_DAYS);

/**
 * Whether For you learns from and works for this person right now. Pass the person's own
 * setting when the caller already has it (the signed-in user), so it isn't read again.
 */
export async function personalisedFor(userId: number, personalised?: boolean): Promise<boolean> {
  if (!(await isOn("foryou"))) return false;
  if (personalised !== undefined) return personalised;
  const [u] = await db.select({ on: users.personalised }).from(users).where(eq(users.id, userId));
  return !!u?.on;
}

/** Errors are logged by code only: a database error can carry the search words it was given. */
function warnNotRecorded(err: unknown) {
  const code =
    typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : null;
  log.warn("for you: not recorded", { code });
}

/** No one person writes more than 500 a day. */
const underDailyCap = (userId: number) =>
  sql`(select count(*) from interest_events e where e.user_id = ${userId}
    and e.created_at > now() - interval '1 day') < 500`;

/**
 * A buyer opened an item: one statement, and only while For you is on for them. Their own
 * shop's items teach nothing about their taste, and the same item again within 10 minutes counts
 * once. Never breaks the page that called it.
 */
export async function recordView(
  user: { id: number; personalised: boolean },
  shopId: number,
  publicId: string,
) {
  try {
    if (!(await personalisedFor(user.id, user.personalised))) return;
    await db.execute(sql`
      insert into interest_events (user_id, kind, shop_id, product_id)
      select ${user.id}, 'view', p.shop_id, p.id from products p
      where p.shop_id = ${shopId} and p.public_id = ${publicId}
        and not exists (select 1 from shop_members m where m.shop_id = p.shop_id and m.user_id = ${user.id})
        and not exists (select 1 from interest_events e where e.user_id = ${user.id} and e.kind = 'view'
          and e.product_id = p.id and e.created_at > now() - interval '10 minutes')
        and ${underDailyCap(user.id)}`);
  } catch (err) {
    warnNotRecorded(err);
  }
}

/**
 * A buyer searched (across Yene Store, or inside one shop: `shopId`). Search runs while they type,
 * so within 10 minutes a longer search replaces the shorter one it grew from ("ip", "iph",
 * "iphone" keeps only "iphone"), and a shorter one after a longer one is not kept. A shop's own
 * team searching their own shop is not recorded.
 */
export async function recordSearch(user: { id: number; personalised: boolean }, q: string, shopId?: number) {
  const words = normalizeSearch(q).slice(0, 60).trim();
  if (words.length < 2) return;
  try {
    if (!(await personalisedFor(user.id, user.personalised))) return;
    const recent = sql`e.user_id = ${user.id} and e.kind = 'search' and e.created_at > now() - interval '10 minutes'`;
    // Stored only by someone outside the shop and under the daily cap; the tidy-up below only
    // runs when the new search is really stored, so a search is never removed for nothing.
    const allowed = sql`${
      shopId === undefined
        ? sql`true`
        : sql`not exists (select 1 from shop_members m where m.shop_id = ${shopId} and m.user_id = ${user.id})`
    } and ${underDailyCap(user.id)}`;
    await db.execute(sql`
      with grown as (
        delete from interest_events e
        where ${recent} and e.words <> ${words} and left(${words}, length(e.words)) = e.words and ${allowed}
        returning e.id)
      insert into interest_events (user_id, kind, words)
      select ${user.id}, 'search', ${words}::varchar
      where not exists (select 1 from interest_events e
          where ${recent} and left(e.words, length(${words})) = ${words})
        and ${allowed}`);
  } catch (err) {
    warnNotRecorded(err);
  }
}

/** "Not interested" and "Show fewer" from the last 90 days, and the shops the person works at. */
async function hidesFor(userId: number) {
  const [hides, own] = await Promise.all([
    db
      .select({ kind: interestHides.kind, shopId: interestHides.shopId, productId: interestHides.productId })
      .from(interestHides)
      .where(
        and(
          eq(interestHides.userId, userId),
          sql`${interestHides.createdAt} > now() - make_interval(days => ${HISTORY_DAYS})`,
          // Left over from a "Clear my history" or a deleted account racing a new tap.
          sql`${interestHides.createdAt} > coalesce((select greatest(u.interest_cleared_at, u.forgotten_at)
            from users u where u.id = ${userId}), '-infinity'::timestamptz)`,
        ),
      ),
    db.execute<{ shop_id: number }>(sql`select m.shop_id from shop_members m where m.user_id = ${userId}`),
  ]);
  return {
    hiddenItems: new Set(hides.filter((h) => h.kind === "item").map((h) => h.productId!)),
    fewerShops: new Set(hides.filter((h) => h.kind === "shop").map((h) => h.shopId)),
    ownShops: new Set(own.map((o) => o.shop_id)),
  };
}

/** Everything learned about one person, or null when there is nothing to go on. */
export async function profileFor(userId: number, now = Date.now()): Promise<Profile | null> {
  const [u] = await db
    .select({ cleared: users.interestClearedAt, forgotten: users.forgottenAt })
    .from(users)
    .where(eq(users.id, userId));
  if (!u) return null;
  let since = now - HISTORY_DAYS * DAY_MS;
  for (const d of [u.cleared, u.forgotten]) if (d && d.getTime() > since) since = d.getTime();
  const from = new Date(since).toISOString();

  const [views, searches, follows, ordered, hides] = await Promise.all([
    db.execute<{
      shop_id: number;
      product_id: number;
      text: string;
      type: string;
      name: string;
      at: Date;
    }>(sql`
      select e.shop_id, e.product_id, p.search_text as text, s.type, s.name, e.created_at as at
      from interest_events e
      join products p on p.shop_id = e.shop_id and p.id = e.product_id
      join shops s on s.id = e.shop_id
      where e.user_id = ${userId} and e.kind = 'view' and e.created_at > ${from}::timestamptz
      order by e.created_at desc limit 300`),
    db.execute<{ words: string; at: Date }>(sql`
      select e.words, e.created_at as at from interest_events e
      where e.user_id = ${userId} and e.kind = 'search' and e.created_at > ${from}::timestamptz
      order by e.created_at desc limit 100`),
    db.execute<{ shop_id: number; type: string; name: string; at: Date }>(sql`
      select f.shop_id, s.type, s.name, f.created_at as at from shop_follows f
      join shops s on s.id = f.shop_id
      where f.user_id = ${userId} and f.created_at > ${from}::timestamptz`),
    db.execute<{
      shop_id: number;
      product_id: number;
      text: string;
      type: string;
      name: string;
      at: Date;
    }>(sql`
      select * from (
        select distinct on (v.product_id) o.shop_id, v.product_id, p.search_text as text, s.type, s.name,
          o.created_at as at
        from orders o
        join order_items oi on oi.shop_id = o.shop_id and oi.order_id = o.id
        join variants v on v.shop_id = oi.shop_id and v.id = oi.variant_id
        join products p on p.shop_id = v.shop_id and p.id = v.product_id
        join shops s on s.id = o.shop_id
        where o.buyer_id = ${userId} and o.created_at > ${from}::timestamptz and o.status <> 'cancelled'
        order by v.product_id, o.created_at desc
      ) newest order by at desc limit 200`),
    hidesFor(userId),
  ]);

  const p: Profile = {
    shops: new Map(),
    types: new Map(),
    terms: new Map(),
    ...hides,
    ordered: new Set(ordered.map((o) => o.product_id)),
    viewedItems: new Set(views.map((v) => v.product_id)),
  };
  const shop = (id: number, name: string, w: number) => {
    const s = p.shops.get(id) ?? { w: 0, name, followed: false, ordered: false };
    s.w += w;
    p.shops.set(id, s);
    return s;
  };
  const type = (t: string, w: number) => p.types.set(t, (p.types.get(t) ?? 0) + w);
  const term = (t: string, w: number) => {
    const x = p.terms.get(t) ?? { w: 0, viewed: 0, searched: null };
    x.w += w;
    p.terms.set(t, x);
    return x;
  };

  // A shop's own team teaches it nothing about their shop: not its name, words or kind.
  const notOwn = <T extends { shop_id: number }>(rows: T[]) => rows.filter((r) => !p.ownShops.has(r.shop_id));
  // "You opened 3 items with …" counts different items, not the same one opened again.
  const itemsPerTerm = new Map<string, Set<number>>();
  for (const v of notOwn([...views])) {
    const d = decay(new Date(v.at), now);
    shop(v.shop_id, v.name, d);
    type(v.type, 0.5 * d);
    for (const t of wordsOf(v.text)) {
      term(t, d);
      const seen = itemsPerTerm.get(t) ?? new Set<number>();
      seen.add(v.product_id);
      itemsPerTerm.set(t, seen);
    }
  }
  for (const [t, items] of itemsPerTerm) p.terms.get(t)!.viewed = items.size;
  for (const s of searches) {
    const d = decay(new Date(s.at), now);
    for (const t of wordsOf(s.words)) {
      const x = term(t, 2 * d);
      x.searched ??= s.words;
    }
  }
  for (const f of notOwn([...follows])) {
    const d = decay(new Date(f.at), now);
    shop(f.shop_id, f.name, 3 * d).followed = true;
    type(f.type, d);
  }
  for (const o of notOwn([...ordered])) {
    const d = decay(new Date(o.at), now);
    shop(o.shop_id, o.name, 4 * d).ordered = true;
    type(o.type, d);
    for (const t of wordsOf(o.text)) term(t, 1.5 * d);
  }
  if (p.shops.size === 0 && p.terms.size === 0) return null;
  return p;
}

/** A list as one Postgres array (a bare JS array in sql`` becomes a list of separate values). */
const list = (xs: Array<string | number>) =>
  sql`array[${sql.join(
    xs.map((x) => sql`${x}`),
    sql`, `,
  )}]`;

interface Candidate {
  id: number;
  shopId: number;
  type: string;
  text: string;
  createdAt: Date;
}

/** An item's score and the strongest reason for it. */
export function scoreItem(c: Candidate, p: Profile, now = Date.now()): { score: number; why: Reason } {
  const s = p.shops.get(c.shopId);
  const shopPart = s?.w ?? 0;
  let termPart = 0;
  let best: { t: string; w: number } | null = null;
  for (const t of wordsOf(c.text)) {
    const x = p.terms.get(t);
    if (!x) continue;
    termPart += x.w;
    if (!best || x.w > best.w) best = { t, w: x.w };
  }
  const typePart = 0.3 * (p.types.get(c.type) ?? 0);
  const fresh = now - c.createdAt.getTime() < 7 * DAY_MS ? 0.5 : 0;
  let score = shopPart + termPart + typePart + fresh;
  if (p.viewedItems.has(c.id)) score *= 0.5;

  let why: Reason = { kind: "popular" };
  if (best && best.w >= shopPart) {
    const x = p.terms.get(best.t)!;
    why =
      x.searched && x.viewed === 0
        ? { kind: "searched", words: x.searched }
        : { kind: "viewed", term: best.t, times: x.viewed };
    if (x.viewed === 0 && !x.searched) why = s ? shopReason(s) : { kind: "popular" };
  } else if (s) why = shopReason(s);
  return { score, why };
}

function shopReason(s: ShopInterest): Reason {
  if (s.followed) return { kind: "follow", shop: s.name };
  if (s.ordered) return { kind: "ordered", shop: s.name };
  return { kind: "shop", shop: s.name };
}

/** Best first, with each further item from the same shop counting a little less. */
export function diversify<T extends { shopId: number; score: number }>(rows: T[], limit: number): T[] {
  const left = [...rows];
  const taken: T[] = [];
  const perShop = new Map<number, number>();
  while (taken.length < limit && left.length) {
    let bi = 0;
    let bs = -Infinity;
    left.forEach((r, i) => {
      const s = r.score * Math.pow(0.6, perShop.get(r.shopId) ?? 0);
      if (s > bs) {
        bs = s;
        bi = i;
      }
    });
    const [r] = left.splice(bi, 1);
    taken.push(r!);
    perShop.set(r!.shopId, (perShop.get(r!.shopId) ?? 0) + 1);
  }
  return taken;
}

/** Open shop, active product not hidden by staff, something in stock: what a card can show. */
const showable = sql`s.status = 'open' and p.status = 'active' and p.platform_hidden_at is null
  and exists (select 1 from variants v join variant_stock vs on vs.shop_id = v.shop_id
    and vs.variant_id = v.id and vs.on_hand - vs.held > 0
    where v.shop_id = p.shop_id and v.product_id = p.id and v.active)`;

/**
 * Items that sold most in the last 30 days, then the newest. The same for everyone, so it is
 * worked out at most once a minute (it reads the month's orders) and each person's own
 * exclusions are applied after.
 */
const POPULAR_MS = 60_000;
/** At most this many from one shop, so a shop that just listed 300 items can't fill it. */
const POPULAR_PER_SHOP = 20;
let popular: { at: number; rows: Array<{ id: number; shop_id: number }> } | null = null;
let popularRun: Promise<Array<{ id: number; shop_id: number }>> | null = null;

/** Tests reset the database between cases; the cached list must go with it. */
export function clearForYouCache() {
  popular = null;
  popularRun = null;
}

/**
 * The month's top sellers, then the newest items. Both parts are small and read by index (the
 * month's orders, and products newest first), so this stays quick with a large catalogue.
 */
async function loadPopular() {
  const [sold, newest] = await Promise.all([
    db.execute<{ id: number; shop_id: number }>(sql`
      select p.id, p.shop_id
      from (
        select v.shop_id, v.product_id, count(distinct o.id) as n
        from orders o
        join order_items oi on oi.shop_id = o.shop_id and oi.order_id = o.id
        join variants v on v.shop_id = oi.shop_id and v.id = oi.variant_id
        where o.created_at > now() - interval '30 days' and o.status <> 'cancelled'
        group by v.shop_id, v.product_id
        order by n desc
        limit 600
      ) sold
      join products p on p.shop_id = sold.shop_id and p.id = sold.product_id
      join shops s on s.id = p.shop_id
      where ${showable}
      order by sold.n desc, p.id desc`),
    db.execute<{ id: number; shop_id: number }>(sql`
      select p.id, p.shop_id from products p join shops s on s.id = p.shop_id
      where ${showable} order by p.id desc limit 600`),
  ]);
  const out: Array<{ id: number; shop_id: number }> = [];
  const seen = new Set<number>();
  const perShop = new Map<number, number>();
  for (const r of [...sold, ...newest]) {
    if (seen.has(r.id) || (perShop.get(r.shop_id) ?? 0) >= POPULAR_PER_SHOP) continue;
    seen.add(r.id);
    perShop.set(r.shop_id, (perShop.get(r.shop_id) ?? 0) + 1);
    out.push({ id: r.id, shop_id: r.shop_id });
    if (out.length >= 300) break;
  }
  return out;
}

/** Worked out at most once a minute, by one request at a time; a failed run keeps the old list. */
async function popularRows() {
  if (popular && Date.now() - popular.at < POPULAR_MS) return popular.rows;
  popularRun ??= loadPopular()
    .then((rows) => {
      popular = { at: Date.now(), rows };
      return rows;
    })
    .catch((err: unknown) => {
      if (popular) return popular.rows;
      throw err;
    })
    .finally(() => {
      popularRun = null;
    });
  return popularRun;
}

async function popularIds(exclude: Set<number>, skipShops: Set<number>, limit: number): Promise<number[]> {
  const rows = await popularRows();
  const picked = diversify(
    rows
      .filter((r) => !exclude.has(r.id) && !skipShops.has(r.shop_id))
      .map((r, i) => ({ id: r.id, shopId: r.shop_id, score: 1000 - i })),
    limit,
  );
  return picked.map((r) => r.id);
}

/**
 * Candidates for one person, from three pools so a strong signal is never crowded out: the
 * newest items of the shops they care about most, the closest items to each of their words
 * (read in order from the trigram index), and the newest of the kinds of shop they look at.
 */
async function candidates(p: Profile): Promise<Candidate[]> {
  const topShops = [...p.shops.entries()]
    .sort((a, b) => b[1].w - a[1].w)
    .slice(0, 12)
    .map(([id]) => id);
  const topTerms = [...p.terms.entries()]
    .sort((a, b) => b[1].w - a[1].w)
    .slice(0, 8)
    .map(([t]) => t);
  const topTypes = [...p.types.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([t]) => t);
  // Each pool reads a bounded number of rows by index: per shop newest first, and per word
  // the closest names from the trigram index.
  const newestOf = (shopsSql: ReturnType<typeof sql>, each: number) => sql`(
    select x.id from (${shopsSql}) s
    cross join lateral (
      select p.id from products p
      where p.shop_id = s.id and ${showable}
      order by p.id desc limit ${each}) x)`;
  const pools = [
    ...(topShops.length
      ? [newestOf(sql`select s.id, s.status from shops s where s.id = any(${list(topShops)}::int[])`, 20)]
      : []),
    ...topTerms.map(
      // "Word distance": a short word against a long item name (iphone ~ "apple iphone 13 pro").
      (term) => sql`(select p.id from products p join shops s on s.id = p.shop_id
        where ${showable} order by p.search_text <->> ${term} limit 40)`,
    ),
    ...(topTypes.length
      ? [
          newestOf(
            sql`select s.id, s.status from shops s
              where s.status = 'open' and s.type = any(${list(topTypes)}::text[])
              order by s.rating_count desc, s.id desc limit 30`,
            5,
          ),
        ]
      : []),
  ];
  if (pools.length === 0) return [];
  const rows = await db.execute<{
    id: number;
    shop_id: number;
    type: string;
    text: string;
    created_at: Date;
  }>(sql`
    select p.id, p.shop_id, s.type, p.search_text as text, p.created_at
    from products p join shops s on s.id = p.shop_id
    where p.id in (${sql.join(pools, sql` union `)})`);
  return rows.map((r) => ({
    id: r.id,
    shopId: r.shop_id,
    type: r.type,
    text: r.text,
    createdAt: new Date(r.created_at),
  }));
}

export interface Because {
  term: string | null;
  /** The term came only from searches, never from items opened: "Because you searched". */
  searched: boolean;
  follow: string | null;
}

/** The For you list: best match first, mixed so one shop never fills it. */
export async function forYou(
  userId: number | undefined,
  limit = 20,
  known?: { on: boolean; profile: Profile | null },
  personalised?: boolean,
) {
  // Switched off by Yene Store staff (not by the person): the app says so in its own words.
  const paused = !(await isOn("foryou"));
  const on = known ? known.on : userId ? await personalisedFor(userId, personalised) : false;
  const profile = known ? known.profile : on && userId ? await profileFor(userId) : null;
  let ids: number[];
  const whyById = new Map<number, Reason>();
  let because: Because | null = null;
  if (profile) {
    const scored = (await candidates(profile))
      .filter(
        (c) =>
          !profile.hiddenItems.has(c.id) && !profile.ordered.has(c.id) && !profile.ownShops.has(c.shopId),
      )
      .map((c) => ({ ...c, ...scoreItem(c, profile) }));
    // "Show fewer from this shop": its items come after everything else (popular ones included).
    const fewer = scored.filter((c) => profile.fewerShops.has(c.shopId));
    const picked = diversify(
      scored.filter((c) => !profile.fewerShops.has(c.shopId)),
      limit,
    );
    ids = picked.map((r) => r.id);
    for (const r of picked) whyById.set(r.id, r.why);
    const topTerm = [...profile.terms.entries()]
      .filter(([, x]) => x.viewed > 0 || x.searched)
      .sort((a, b) => b[1].w - a[1].w)[0];
    const topFollow = [...profile.shops.values()].filter((s) => s.followed).sort((a, b) => b.w - a.w)[0];
    because = {
      term: topTerm?.[0] ?? null,
      searched: !!topTerm && topTerm[1].viewed === 0,
      follow: topFollow?.name ?? null,
    };
    // Too few matches (a thin history): filled up with popular items.
    if (ids.length < limit) {
      const more = await popularIds(
        new Set([...ids, ...profile.hiddenItems, ...profile.ordered]),
        new Set([...profile.ownShops, ...profile.fewerShops]),
        limit - ids.length,
      );
      ids.push(...more);
    }
    for (const r of diversify(fewer, limit - ids.length)) {
      ids.push(r.id);
      whyById.set(r.id, r.why);
    }
  } else if (on && userId) {
    // Nothing learned yet, but "Not interested" and "Show fewer" still count from the first tap.
    const h = await hidesFor(userId);
    ids = await popularIds(h.hiddenItems, new Set([...h.ownShops, ...h.fewerShops]), limit);
    if (ids.length < limit && h.fewerShops.size) {
      const fewer = (await popularRows()).filter(
        (r) =>
          h.fewerShops.has(r.shop_id) &&
          !h.ownShops.has(r.shop_id) &&
          !h.hiddenItems.has(r.id) &&
          !ids.includes(r.id),
      );
      ids.push(...fewer.slice(0, limit - ids.length).map((r) => r.id));
    }
  } else {
    // Off (by the person or by staff): popular items, but an earlier "Not interested" still holds.
    const h = userId ? await hidesFor(userId) : null;
    ids = await popularIds(
      h?.hiddenItems ?? new Set(),
      new Set([...(h?.ownShops ?? []), ...(h?.fewerShops ?? [])]),
      limit,
    );
  }
  if (ids.length === 0) return { items: [], because: null, personalised: on, paused };
  const cards = await productCards(inArray(products.id, ids), [desc(products.id)], ids.length, true);
  // Cards carry the item code, not its id; this maps them back to the order worked out above.
  const idOf = new Map(
    (
      await db
        .select({ id: products.id, publicId: products.publicId, code: shops.code })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(inArray(products.id, ids))
    ).map((r) => [`${r.code}/${r.publicId}`, r.id]),
  );
  const rank = new Map(ids.map((id, i) => [id, i]));
  const keyOf = (c: { publicId: string; shop: { code: string } }) =>
    idOf.get(`${c.shop.code}/${c.publicId}`)!;
  const items = cards
    .map((c) => ({ ...c, why: whyById.get(keyOf(c)) ?? ({ kind: "popular" } as Reason) }))
    .sort((a, b) => rank.get(keyOf(a))! - rank.get(keyOf(b))!);
  return { items, because, personalised: on, paused };
}

/** "Not interested" (one item) or "Show fewer from this shop". */
export async function hideFromForYou(
  userId: number,
  kind: "item" | "shop",
  shopCode: string,
  publicId?: string,
  personalised?: boolean,
): Promise<{ hidden: boolean }> {
  // Off (by the person or by staff): nothing is stored, the app only hides it on screen.
  if (!(await personalisedFor(userId, personalised))) return { hidden: false };
  // Only shops and items buyers can see, so this can't be used to find hidden ones.
  const [s] = await db
    .select({ id: shops.id })
    .from(shops)
    .where(and(eq(shops.code, shopCode), eq(shops.status, "open")));
  if (!s) throw new ApiError(404, "not_found", "This shop isn't there any more.");
  let productId: number | null = null;
  if (kind === "item") {
    if (!publicId) throw new ApiError(422, "validation_failed", "Which item?");
    const [p] = await db
      .select({ id: products.id })
      .from(products)
      .where(
        and(
          eq(products.shopId, s.id),
          eq(products.publicId, publicId),
          eq(products.status, "active"),
          isNull(products.platformHiddenAt),
        ),
      );
    if (!p) throw new ApiError(404, "not_found", "This item is no longer available.");
    productId = p.id;
  }
  await db.transaction(async (tx) => {
    // One at a time per person, so two quick taps can't store the same hide twice.
    await tx.execute(sql`select 1 from users where id = ${userId} for no key update`);
    await tx
      .delete(interestHides)
      .where(
        and(
          eq(interestHides.userId, userId),
          eq(interestHides.kind, kind),
          eq(interestHides.shopId, s.id),
          productId === null
            ? sql`${interestHides.productId} is null`
            : eq(interestHides.productId, productId),
        ),
      );
    await tx.insert(interestHides).values({ userId, kind, shopId: s.id, productId });
  });
  return { hidden: true };
}

/** Settings: "Personalised for me". Turning it off also stops anything new being learned. */
export async function setPersonalised(userId: number, on: boolean) {
  await db
    .update(users)
    .set({ personalised: on, updatedAt: sql`now()` })
    .where(eq(users.id, userId));
}

/** Settings: "Clear my history": everything learned is forgotten at once. */
export async function clearHistory(userId: number) {
  await db.transaction(async (tx) => {
    // The person's row first, as "Not interested" does, so the two never wait on each other.
    await tx.execute(sql`select 1 from users where id = ${userId} for no key update`);
    await tx.delete(interestEvents).where(eq(interestEvents.userId, userId));
    await tx.delete(interestHides).where(eq(interestHides.userId, userId));
    await tx
      .update(users)
      // The moment it ends, not when it began: anything recorded meanwhile is older and forgotten.
      .set({ interestClearedAt: sql`clock_timestamp()`, updatedAt: sql`now()` })
      .where(eq(users.id, userId));
  });
}

/** How strongly a person is drawn to an ad's shop (0 when nothing is known). */
export function adInterest(
  p: Profile | null,
  ad: { shopId: number | null; shopType: string | null },
): number {
  if (!p || !ad.shopId) return 0;
  if (p.fewerShops.has(ad.shopId)) return -1;
  return (p.shops.get(ad.shopId)?.w ?? 0) + 0.3 * (ad.shopType ? (p.types.get(ad.shopType) ?? 0) : 0);
}
