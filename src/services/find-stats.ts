/**
 * What people search for, in numbers only (search round, 1 Jan 2027): how often each search was
 * made, how many found nothing, how long answers took, and how often a shop's items came up or were
 * opened from a search. Shop owners and Yene Store staff see these numbers ("What people search
 * for", "Searches"), and the most common ones are offered to buyers as Popular.
 *
 * Who searched is never kept. One person's same search counts once a day, and only this server's
 * memory knows that, for that day. A search that looks like a phone number, an email or a link is
 * never kept either.
 *
 * Counted in memory and written together every few seconds, so a search never waits for it. What was
 * counted since the last write is lost if the server dies: these are numbers for deciding, not money.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { shopMembers } from "../db/schema";
import { log } from "../lib/logger";
import { cleanText } from "../lib/find-text";
import { cutText } from "../lib/text";

const FLUSH_MS = 10_000;
/** Answers within these many milliseconds, and the rest (search_totals.waits). */
export const WAIT_STEPS = [50, 100, 200, 400, 800, 1600];
/** Different searches held between two writes; past that only the day's totals grow. */
const MOST_HELD = 5_000;
const MOST_SEEN = 200_000;
/** The longest search kept. */
export const KEPT_LENGTH = 60;

const ADDIS_MS = 3 * 60 * 60_000;
export const addisDate = (now = Date.now()) => new Date(now + ADDIS_MS).toISOString().slice(0, 10);

interface Count {
  searches: number;
  nothing: number;
  items: number;
  category: string | null;
}
interface Totals {
  searches: number;
  found: number;
  waits: number[];
}
interface Held {
  words: Map<string, Count>;
  totals: Map<string, Totals>;
  shops: Map<string, { shown: number; opened: number }>;
  opened: Map<string, number>;
}
const empty = (): Held => ({ words: new Map(), totals: new Map(), shops: new Map(), opened: new Map() });
let held = empty();

/** Who already counted for what today: "who|what". Never written anywhere. */
let seen = new Set<string>();
let seenDay = "";
let timer: NodeJS.Timeout | null = null;

/** A tab can't be typed into a search, so it keeps the parts of a key apart. */
const SEP = "\t";

function firstToday(who: string, what: string, day: string): boolean {
  if (day !== seenDay || seen.size >= MOST_SEEN) {
    seen = new Set();
    seenDay = day;
  }
  const key = `${who}${SEP}${what}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

/** Phone numbers, emails, links and @names are somebody's, not something to buy. */
export const looksPrivate = (words: string) =>
  /@|https?:|www\.|\bt\.me\b|\.(?:com|net|org|et|me)\b/i.test(words) ||
  /\d{7,}/.test(words.replace(/(?<=\d)[\s.-]+(?=\d)/g, ""));

/** The form a search is counted under. */
export const countedAs = (words: string) => cutText(cleanText(words), KEPT_LENGTH).trim();

export interface SearchCounted {
  words: string;
  /** Whoever searched, in any form that is the same for the same person today; null = don't know. */
  person: string | number | null;
  total: number;
  category: string | null;
  /** The codes of the shops whose items came up (not through an ad). */
  shops: string[];
  ms: number;
  /** A search inside one shop says how long answers take, and nothing else. */
  inShop: boolean;
}

export function countSearch(s: SearchCounted, now = Date.now()) {
  const day = addisDate(now);
  const t = held.totals.get(day) ?? { searches: 0, found: 0, waits: [0, 0, 0, 0, 0, 0, 0] };
  held.totals.set(day, t);
  const step = WAIT_STEPS.findIndex((x) => s.ms <= x);
  t.waits[step < 0 ? WAIT_STEPS.length : step]!++;
  plan();
  if (s.inShop) return;
  const words = countedAs(s.words);
  if (words.length < 2) return;
  if (!firstToday(String(s.person ?? "?"), words, day)) return;
  t.searches++;
  if (s.total > 0) t.found++;
  for (const code of new Set(s.shops)) {
    const k = `${day}${SEP}${code}`;
    const c = held.shops.get(k) ?? { shown: 0, opened: 0 };
    c.shown++;
    held.shops.set(k, c);
  }
  if (looksPrivate(s.words)) return;
  const key = `${day}${SEP}${words}`;
  const c = held.words.get(key);
  if (!c && held.words.size >= MOST_HELD) return;
  held.words.set(key, {
    searches: (c?.searches ?? 0) + 1,
    nothing: (c?.nothing ?? 0) + (s.total === 0 ? 1 : 0),
    items: s.total,
    category: s.category ?? c?.category ?? null,
  });
}

/**
 * A buyer opened an item from a search. `fits` checks that the item really has those words, so
 * nobody can put other words on a shop's page; the shop's own team doesn't count.
 */
export async function countOpened(
  input: { shop: { id: number; code: string }; publicId: string; words: string; userId: number },
  fits: () => Promise<boolean>,
  now = Date.now(),
) {
  const words = countedAs(input.words);
  const day = addisDate(now);
  if (words.length < 2 || looksPrivate(input.words)) return;
  const k = `${day}${SEP}${input.shop.code}`;
  if (!held.opened.has(`${k}${SEP}${words}`) && held.opened.size >= MOST_HELD) return;
  try {
    const own = await db
      .select({ id: shopMembers.userId })
      .from(shopMembers)
      .where(and(eq(shopMembers.shopId, input.shop.id), eq(shopMembers.userId, input.userId)))
      .limit(1);
    if (own.length || !(await fits())) return;
    if (!firstToday(String(input.userId), `open ${input.shop.code}/${input.publicId} ${words}`, day)) return;
  } catch (err) {
    log.warn("search: an opened item was not counted", { code: codeOf(err) });
    return;
  }
  const c = held.shops.get(k) ?? { shown: 0, opened: 0 };
  c.opened++;
  held.shops.set(k, c);
  held.opened.set(`${k}${SEP}${words}`, (held.opened.get(`${k}${SEP}${words}`) ?? 0) + 1);
  plan();
}

/** Errors are logged by code only: a database error can carry the words it was given. */
const codeOf = (err: unknown) =>
  typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : null;

function plan() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushSearches();
  }, FLUSH_MS);
  timer.unref();
}

/** Writes what was counted. Also called when the server stops. Never throws. */
export async function flushSearches() {
  if (timer) clearTimeout(timer);
  timer = null;
  const now = held;
  held = empty();
  const rows = <T>(m: Map<string, T>, make: (parts: string[], v: T) => Record<string, unknown>) =>
    JSON.stringify([...m].map(([k, v]) => make(k.split(SEP), v)));
  try {
    // Always in the same order, so two server copies writing together never wait on each other.
    if (now.totals.size)
      await db.execute(sql`
        insert into search_totals as t (day, searches, found, waits)
        select r.day, r.searches, r.found, array(select jsonb_array_elements_text(r.waits)::int)
        from jsonb_to_recordset(${rows(now.totals, ([day], v) => ({ day, ...v }))}::jsonb)
          as r(day date, searches int, found int, waits jsonb) order by r.day
        on conflict (day) do update set searches = t.searches + excluded.searches, found = t.found + excluded.found,
          waits = array(select a + b from unnest(t.waits, excluded.waits) with ordinality as x(a, b, n) order by n)`);
    if (now.words.size)
      await db.execute(sql`
        insert into search_days as t (day, words, searches, nothing, items, category)
        select r.day, r.words, r.searches, r.nothing, r.items, r.category
        from jsonb_to_recordset(${rows(now.words, ([day, words], v) => ({ day, words, ...v }))}::jsonb)
          as r(day date, words text, searches int, nothing int, items int, category text) order by r.day, r.words
        on conflict (day, words) do update set searches = t.searches + excluded.searches,
          nothing = t.nothing + excluded.nothing, items = excluded.items,
          category = coalesce(excluded.category, t.category)`);
    if (now.shops.size)
      await db.execute(sql`
        insert into shop_search_days as t (shop_id, day, shown, opened)
        select s.id, r.day, r.shown, r.opened
        from jsonb_to_recordset(${rows(now.shops, ([day, code], v) => ({ day, code, ...v }))}::jsonb)
          as r(day date, code text, shown int, opened int) join shops s on s.code = r.code order by s.id, r.day
        on conflict (shop_id, day) do update set shown = t.shown + excluded.shown, opened = t.opened + excluded.opened`);
    if (now.opened.size)
      await db.execute(sql`
        insert into shop_search_words as t (shop_id, day, words, opened)
        select s.id, r.day, r.words, r.opened
        from jsonb_to_recordset(${rows(now.opened, ([day, code, words], opened) => ({ day, code, words, opened }))}::jsonb)
          as r(day date, code text, words text, opened int) join shops s on s.code = r.code
        order by s.id, r.day, r.words
        on conflict (shop_id, day, words) do update set opened = t.opened + excluded.opened`);
  } catch (err) {
    log.warn("search counts not written", { code: codeOf(err) });
  }
}

/** For tests: nothing counted, nobody seen. */
export function clearSearchCounts() {
  if (timer) clearTimeout(timer);
  timer = null;
  held = empty();
  seen = new Set();
  seenDay = "";
}

/** Searches staff hid (rude words, names of people): a list of words in the platform settings. */
export const HIDDEN_KEY = "find.hidden";
const HIDDEN = sql`select h.value from platform_settings ps,
  jsonb_array_elements_text(case when jsonb_typeof(ps.value) = 'array' then ps.value else '[]'::jsonb end) as h(value)
  where ps.key = ${HIDDEN_KEY}`;

/** Searches, by how often they were made in the last `days` days (today included). */
export async function topSearches(opts: {
  days: number;
  limit: number;
  /** Only searches that found nothing the last time they were made. */
  nothing?: boolean;
  categories?: readonly string[];
  /**
   * Made by about this many people: fewer could point at someone. One person counts once a day, so it
   * is asked of a single day: three days of the same person are not three people.
   */
  atLeast?: number;
  /** Found at most this many items the last time. */
  itemsAtMost?: number;
  /** Also those Yene Store staff hid from owners and from Popular. */
  withHidden?: boolean;
}) {
  const since = addisDate(Date.now() - (opts.days - 1) * 86_400_000);
  const rows = await db.execute<{
    words: string;
    searches: number;
    recent: number;
    nothing: number;
    items: number;
    category: string | null;
  }>(sql`
    select words, sum(searches)::int as searches,
      sum(searches * case when day >= ${addisDate(Date.now() - 86_400_000)}::date then 3 else 1 end)::int as recent,
      sum(nothing)::int as nothing, (array_agg(items order by day desc))[1] as items,
      (array_agg(category order by day desc) filter (where category is not null))[1] as category
    from search_days where day >= ${since}::date
      ${opts.categories ? sql`and category in (select value from jsonb_array_elements_text(${JSON.stringify(opts.categories)}::jsonb))` : sql``}
      ${opts.withHidden ? sql`` : sql`and words not in (${HIDDEN})`}
    group by words
    having max(searches) >= ${opts.atLeast ?? 1}
      ${opts.nothing === undefined ? sql`` : opts.nothing ? sql`and (array_agg(items order by day desc))[1] = 0` : sql`and (array_agg(items order by day desc))[1] > 0`}
      ${opts.itemsAtMost === undefined ? sql`` : sql`and (array_agg(items order by day desc))[1] <= ${opts.itemsAtMost}`}
    order by searches desc, words limit ${opts.limit}`);
  return [...rows];
}
