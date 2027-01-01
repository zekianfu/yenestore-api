/**
 * What the search offers before and while a buyer types (search round, 1 Jan 2027, 1-search.png):
 * words that finish theirs, a few ways to narrow them, the category, and the first items and shops.
 * Every row really finds something. Also the marketplace home's categories and price drops.
 *
 * Asked on every pause in typing, so answers are kept in memory for a short while.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { products, shops, type shops as shopsTable } from "../db/schema";
import type { ShopId } from "../db/scope";
import { basesAmharic, cleanText, isAmharic, isNumber, stemLatin, tokensOf } from "../lib/find-text";
import { readSearch, type Lexicon } from "../lib/find-parse";
import {
  CATEGORIES,
  COLOURS,
  categoryOf,
  sizeLabel,
  SMALL_WORDS,
  type FindCategory,
} from "../lib/find-words";
import type { Both } from "../lib/say";
import {
  cardsOf,
  countOf,
  FROM,
  idsOf,
  NOTHING_CHOSEN,
  partsOf,
  shopsNamed,
  where,
  type FoundCard,
  type Part,
  type Scope,
} from "./find";
import { lexicon, type Words } from "./find-lexicon";
import { looksPrivate, topSearches } from "./find-stats";
import { personalisedFor } from "./foryou";
import { productCards } from "./marketplace";
import { requireOn } from "./switches";

/** Answers kept in memory, and for how long. */
const KEEP_MS = 30_000;
const MOST_KEPT = 1_000;
/** Words that finish the typed ones, then ways to narrow the first of them. */
const COMPLETIONS = 4;
const ROWS = 6;
/** Items read to see what colours, sizes and prices there are. */
const LOOKED_AT = 2_000;

type Shop = { row: typeof shopsTable.$inferSelect; id: ShopId };

export interface Suggestions {
  /** Whole searches, in the letters the buyer types in. */
  words: string[];
  /** The category most of them are in. `words` is null when the words are the category's own name. */
  category: { key: string; label: Both; icon: string; items: number; words: string | null } | null;
  items: FoundCard[];
  shops: Awaited<ReturnType<typeof shopsNamed>>;
}
const NONE: Suggestions = { words: [], category: null, items: [], shops: [] };

class Kept<T> {
  private readonly map = new Map<string, { at: number; value: Promise<T> }>();
  constructor(private readonly ms: number) {}
  get(key: string, make: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const old = this.map.get(key);
    if (old && now - old.at < this.ms) return old.value;
    if (this.map.size >= MOST_KEPT) this.map.clear();
    const value = make();
    this.map.set(key, { at: now, value });
    // A failure is not an answer: the next one asks again.
    value.catch(() => this.map.delete(key));
    return value;
  }
  clear() {
    this.map.clear();
  }
}
const kept = new Kept<Suggestions>(KEEP_MS);

export async function suggest(input: { q: string; shop?: Shop | null }): Promise<Suggestions> {
  const shop = input.shop ?? null;
  if (!shop) await requireOn("marketplace");
  const typed = cleanText(input.q).slice(0, 60);
  if (!typed || looksPrivate(typed)) return NONE;
  const scope: Scope = { shopId: shop?.id ?? null, paused: shop?.row.status === "paused" };
  return kept.get(`${scope.shopId ?? 0} ${typed}`, () => look(typed, scope));
}

async function look(typed: string, scope: Scope): Promise<Suggestions> {
  const lex = await lexicon();
  const [completions, shopRows] = await Promise.all([
    finish(typed, scope, lex),
    scope.shopId === null ? shopsNamed(typed, 3, true) : [],
  ]);
  // Nothing begins like that: what the typed words find as they are ("iphnoe"), and else what the
  // ones before the unfinished one do ("toyota a").
  const tokens = tokensOf(typed).map((t) => t.text);
  const head = tokens.slice(0, -1).join(" ");
  const tries = completions[0]
    ? [completions[0]]
    : [
        ...(head && tokens[tokens.length - 1]!.length < 3 ? [] : [readSearch(typed, lex).text]),
        ...(head ? [head] : []),
      ];
  let base = "";
  let r = readSearch("");
  let parts: Part[] = [];
  let facts: Facts | null = null;
  for (const t of tries) {
    base = t;
    r = readSearch(base, lex);
    parts = partsOf(r, NOTHING_CHOSEN);
    facts = parts.length ? await factsOf(parts, scope) : null;
    if (facts) break;
  }
  if (!facts) return { ...NONE, shops: shopRows };
  const words = completions.length ? completions : [cleanText(base)];
  const has = (group: string) => r.filters.some((f) => f.group === group);
  for (const more of narrower(cleanText(base), facts, has)) if (words.length < ROWS) words.push(more);

  const asCategory = r.filters.find((f) => f.group === "cat")?.key;
  // "tv" is about the TV, not the stand it is on.
  const about = r.about && facts.tags.has(`cat:${r.about}`) ? r.about : null;
  const top = asCategory ?? about ?? facts.category;
  const cat = categoryOf(top);
  const ids = await idsOf(r, NOTHING_CHOSEN, parts, scope, "best", 0, 3);
  return {
    words,
    category:
      cat && cat.key !== "other" && scope.shopId === null
        ? {
            key: cat.key,
            label: cat.label,
            icon: cat.icon,
            items: facts.tags.get(`cat:${cat.key}`) ?? facts.items,
            words: asCategory ? null : cleanText(base),
          }
        : null,
    items: (await cardsOf(ids, scope)).map((i): FoundCard => ({ ...i, ad: null })),
    shops: shopRows,
  };
}

// ── Finishing the typed words ────────────────────────────────

/** "shoe" and "shoes", "smart phone" and "smartphone", ቦርሳ and ቦርሳዎች: one row, not two. */
const rowKey = (text: string) =>
  tokensOf(text)
    .flatMap((t) => t.parts)
    .map((p) =>
      isAmharic(p) ? basesAmharic(p).reduce((a, b) => (b.length < a.length ? b : a)) : stemLatin(p),
    )
    .join("");

/** Whole searches that begin with what is typed, the likeliest first; each finds something. */
async function finish(typed: string, scope: Scope, lex: Lexicon & { words: Words }): Promise<string[]> {
  const all = lex.words;
  const tokens = tokensOf(typed).map((t) => t.text);
  const last = tokens[tokens.length - 1];
  if (!last || (isNumber(last) && tokens.length === 1)) return [];
  const head = tokens.slice(0, -1).join(" ");
  const whole = tokens.join(" ");
  const exact = rowKey(whole);
  const found = new Map<string, { text: string; weight: number; items: number }>();
  const add = (text: string, weight: number, items = 0) => {
    const key = rowKey(text);
    const old = found.get(key);
    // What is typed already, when it finds something, comes first.
    const w = key === exact ? weight + 5 : weight;
    if (!old || old.weight < w) found.set(key, { text, weight: w, items });
  };
  const starting = async (start: string, limit: number) =>
    (scope.shopId === null
      ? all.starting(start, limit)
      : await shopStarting(scope.shopId, start, limit)
    ).filter((e) => !SMALL_WORDS.has(e.text));

  // A word or a name that begins with all of it: "iph" → iphone, iphone 13, iphone 13 pro.
  for (const e of await starting(whole, 40)) {
    // "samsung 25w": a name cut in an odd place.
    if (/\d[a-z]+$/.test(e.text) && !/\d[gt]b$/.test(e.text) && e.text !== whole) continue;
    add(e.text, Math.log10(1 + e.items) + (e.text.includes(" ") ? 0 : 0.3), e.items);
  }
  if (scope.shopId === null) {
    for (const [name, items] of await categoryNames())
      if (name.startsWith(whole)) add(name, Math.log10(1 + items) + 0.4);
    for (const s of await popularList())
      if (s.words.startsWith(whole)) add(s.words, Math.log10(1 + s.searches) + 1);
  }
  // Only the last word half typed: "leather ba" → leather bag. Each pair is looked up, below.
  let pairs: string[] = [];
  if (head && !isNumber(last)) {
    const ends: string[] = [];
    for (const { text } of await starting(last, 40)) {
      if (text.includes(" ") || ends.length >= 8) continue;
      // "leather bag" and "leather borsa" are the same search.
      const same = lex.same([text], 0)?.phrases.map((p) => p.join(" ")) ?? [];
      if (!ends.some((e) => same.includes(e) || rowKey(e) === rowKey(text))) ends.push(text);
    }
    pairs = ends.map((e) => `${head} ${e}`).filter((p) => !found.has(rowKey(p)));
  }
  // Nothing begins like that: how it sounds ("snik", "sneek" → sneakers).
  if (found.size === 0 && pairs.length === 0 && scope.shopId === null && last.length >= 3 && !isAmharic(last))
    for (const e of all.sounding(last, 6)) {
      if (head) pairs.push(`${head} ${e.text}`);
      else add(e.text, Math.log10(1 + e.items), e.items);
    }
  const ok = await whichFind(pairs, scope);
  pairs.forEach((p, i) => {
    if (ok[i]) add(p, 0.8 - i * 0.05);
  });
  // "shoe polish black" beside "shoe polish", when they are the same items.
  const rows = [...found.values()];
  const same = rows.filter((x) =>
    rows.some(
      (y) =>
        x.items > 0 &&
        y !== x &&
        y.items === x.items &&
        y.text.includes(" ") &&
        x.text.startsWith(`${y.text} `),
    ),
  );
  return rows
    .filter((x) => !same.includes(x))
    .sort((a, b) => b.weight - a.weight || a.text.length - b.text.length || (a.text < b.text ? -1 : 1))
    .slice(0, COMPLETIONS)
    .map((x) => x.text);
}

async function whichFind(list: readonly string[], scope: Scope): Promise<boolean[]> {
  if (list.length === 0) return [];
  const lex = await lexicon();
  const checks = list.map((text) => {
    const parts = partsOf(readSearch(text, lex), NOTHING_CHOSEN, true);
    return parts.length ? sql`exists (select 1 from ${FROM} where ${where(parts, scope)})` : sql`false`;
  });
  const [row] = await db.execute<{ ok: boolean[] }>(sql`select array[${sql.join(checks, sql`, `)}] as ok`);
  return row?.ok ?? [];
}

/** One shop's own words; its items are few enough to read at once. */
async function shopStarting(shopId: number, start: string, limit: number) {
  const like = `${start.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await db.execute<{ text: string; items: number }>(sql`
    select w.word as text, count(*)::int as items from product_search ps cross join lateral unnest(ps.words) as w(word)
    where ps.shop_id = ${shopId} and w.word like ${like} group by w.word order by 2 desc, length(w.word), 1 limit ${limit}`);
  return [...rows];
}

// ── Ways to narrow the first of them ─────────────────────────

interface Facts {
  items: number;
  tags: Map<string, number>;
  category: string | null;
  /** In santim: half of them cost this or less. */
  middle: number | null;
}

async function factsOf(parts: readonly Part[], scope: Scope): Promise<Facts | null> {
  const rows = await db.execute<{ k: string; key: string | null; n: string }>(sql`
    with hits as materialized (
      select ps.tags, ps.category, ps.price_min from ${FROM} where ${where(parts, scope)} limit ${LOOKED_AT})
    select 'tag' as k, t.tag as key, count(*)::text as n from hits cross join lateral unnest(hits.tags) as t(tag)
      where t.tag ~ '^(colour|size|cat|beds|area|storage):' group by t.tag
    union all select 'cat', category, count(*)::text from hits group by category
    union all select 'all', null, count(*)::text from hits
    union all select 'price', null, percentile_disc(0.5) within group (order by price_min)::text from hits`);
  const items = Number(rows.find((x) => x.k === "all")?.n ?? 0);
  if (items === 0) return null;
  const cats = rows.filter((x) => x.k === "cat").sort((a, b) => Number(b.n) - Number(a.n));
  const middle = rows.find((x) => x.k === "price")?.n;
  // Past LOOKED_AT the numbers are only of those read; the category row then says the real one.
  const many = items >= LOOKED_AT;
  const tags = new Map(rows.filter((x) => x.k === "tag").map((x) => [x.key!, Number(x.n)]));
  const category = cats[0]?.key ?? null;
  if (many && category)
    tags.set(
      `cat:${category}`,
      await countOf([...parts, { group: "only", query: `'cat:${category}'` }], scope),
    );
  return { items, tags, category, middle: middle ? Number(middle) : null };
}

/** The price most people would call "not too much" for these: a round number half of them cost less than. */
function roundPrice(santim: number): number {
  const birr = santim / 100;
  const ten = 10 ** Math.floor(Math.log10(Math.max(birr, 1)));
  const step = [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((x) => x * ten >= birr) ?? 10;
  return Math.round(step * ten);
}

function narrower(base: string, f: Facts, has: (group: string) => boolean): string[] {
  if (f.items < 3) return [];
  const am = isAmharic(base);
  const best = (group: string) =>
    [...f.tags]
      .filter(([t, n]) => t.startsWith(`${group}:`) && n >= 2 && n < f.items)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0]
      .slice(group.length + 1);
  const out: string[] = [];
  const beds = has("beds") ? undefined : best("beds");
  if (f.category === "houses" && beds) out.push(am ? `ባለ ${beds} መኝታ ${base}` : `${base} ${beds} bedroom`);
  const colour = has("colour") || f.category === "houses" ? undefined : best("colour");
  if (colour) {
    const c = COLOURS.get(colour)!.label;
    out.push(am ? `${c.am} ${base}` : `${base} ${c.en.toLowerCase()}`);
  }
  const size = has("size") ? undefined : best("size");
  if (size) out.push(am ? `${base} ቁጥር ${sizeLabel(size)}` : `${base} size ${sizeLabel(size)}`);
  if (f.middle && !has("price")) {
    const n = roundPrice(f.middle).toLocaleString("en-US");
    out.push(am ? `${base} ከ${n} ብር በታች` : `${base} under ${n}`);
  }
  return out;
}

// ── Before anything is typed ─────────────────────────────────

const lists = new Kept<unknown>(60_000);

/** Searches many people made this week that find something, from words shops really use. */
async function popularList(): Promise<{ words: string; searches: number }[]> {
  return lists.get("popular", async () => {
    const [lex, top] = await Promise.all([
      lexicon(),
      topSearches({ days: 7, limit: 120, nothing: false, atLeast: 3 }),
    ]);
    const seen = new Set<string>();
    return top
      .filter((s) => {
        const key = rowKey(s.words);
        const words = tokensOf(s.words).flatMap((t) => t.parts);
        if (seen.has(key) || words.every(isNumber) || looksPrivate(s.words)) return false;
        seen.add(key);
        const r = readSearch(s.words, lex, { exact: true });
        return (
          r.terms.length > 0 &&
          r.terms.every(
            (t) =>
              t.cat || tokensOf(t.typed).every((w) => w.parts.every((p) => isNumber(p) || lex.items(p) > 0)),
          )
        );
      })
      .sort((a, b) => b.recent - a.recent)
      .map((s) => ({ words: s.words, searches: s.searches }));
  }) as Promise<{ words: string; searches: number }[]>;
}

/** Items in open shops by category, most first. */
async function categoryCounts(): Promise<{ key: string; items: number }[]> {
  return lists.get("categories", async () => {
    const rows = await db.execute<{ key: string; items: number }>(sql`
      select ps.category as key, count(*)::int as items from ${FROM}
      where s.status = 'open' group by ps.category order by 2 desc, 1`);
    return rows.filter((r) => r.key !== "other" && categoryOf(r.key));
  }) as Promise<{ key: string; items: number }[]>;
}

/** Names for reading a search, not for offering one. */
const NOT_OFFERED = new Set(["silk", "libs", "wear", "outfit", "cloth", "pc", "smart phone", "cell phone"]);
/** The names of a category, the ones people search by first: "shoes" before "shoe", ጫማ before ጫማዎች. */
const namesOf = (c: FindCategory) => {
  const names = c.names
    .split(",")
    .map((n) => cleanText(n))
    .filter((n) => n && !NOT_OFFERED.has(n));
  const better = (a: string, b: string) => (isAmharic(a) ? a.length < b.length : a.length > b.length);
  return names.filter((n) => !names.some((m) => m !== n && rowKey(m) === rowKey(n) && better(m, n)));
};

/** What people call each category that has items: "shoes", "ጫማ". */
async function categoryNames(): Promise<[string, number][]> {
  const counts = new Map((await categoryCounts()).map((c) => [c.key, c.items]));
  return CATEGORIES.filter((c) => counts.has(c.key)).flatMap((c) =>
    namesOf(c).map((n): [string, number] => [n, counts.get(c.key)!]),
  );
}

export interface Start {
  popular: string[];
  /** Items this buyer opened lately, newest first. */
  looked: FoundCard[];
}

/** The search opened with nothing typed yet. */
export async function searchStart(
  viewer: { id: number; personalised: boolean } | null,
  language: "en" | "am",
): Promise<Start> {
  await requireOn("marketplace");
  const [list, cats, looked] = await Promise.all([
    popularList(),
    categoryCounts(),
    viewer ? lookedAt(viewer) : [],
  ]);
  const popular = list.slice(0, 8).map((s) => s.words);
  // A quiet week: the names of the biggest categories, so there is always something to tap.
  for (const c of cats) {
    if (popular.length >= 8) break;
    const name = namesOf(categoryOf(c.key)!).find((n) => isAmharic(n) === (language === "am"));
    if (name && !popular.some((p) => rowKey(p) === rowKey(name))) popular.push(name);
  }
  return { popular, looked };
}

async function lookedAt(viewer: { id: number; personalised: boolean }): Promise<FoundCard[]> {
  if (!(await personalisedFor(viewer.id, viewer.personalised))) return [];
  const rows = await db.execute<{ id: number }>(sql`
    select product_id as id from interest_events
    where user_id = ${viewer.id} and kind = 'view' and product_id is not null and created_at > now() - interval '30 days'
      and created_at > coalesce((select greatest(interest_cleared_at, forgotten_at) from users where id = ${viewer.id}), '-infinity')
    group by product_id order by max(created_at) desc limit 12`);
  const cards = await cardsOf(
    rows.map((r) => r.id),
    { shopId: null, paused: false },
  );
  return cards.map((i) => ({ ...i, ad: null }));
}

// ── The marketplace home ─────────────────────────────────────

const DROPS = 12;

export interface HomeExtras {
  /** Every category that has items, the biggest first. */
  categories: { key: string; label: Both; icon: string; items: number; photo: string | null }[];
  drops: FoundCard[];
}

/** Categories with a photo each, and what got cheaper lately. */
export async function homeExtras(): Promise<HomeExtras> {
  await requireOn("marketplace");
  return lists.get("home", async (): Promise<HomeExtras> => {
    const [cats, best, cheaper] = await Promise.all([
      categoryCounts(),
      db.execute<{ key: string; id: number }>(sql`
        select distinct on (ps.category) ps.category as key, ps.product_id as id from ${FROM}
        where s.status = 'open' and ps.has_photo and ps.in_stock
        order by ps.category, ps.popular desc, ps.published_at desc nulls last, ps.product_id desc`),
      // One shop's big sale doesn't fill the row: its newest three.
      db.execute<{ id: number }>(sql`
        select id from (
          select ps.product_id as id, ps.discount_since as at,
            row_number() over (partition by ps.shop_id order by ps.discount_since desc nulls last, ps.product_id desc) as n
          from ${FROM} where s.status = 'open' and ps.sale_pct > 0 and ps.in_stock) x
        where n <= 3 order by at desc nulls last, id desc limit ${DROPS}`),
    ]);
    const photos = await photosOf(best.map((b) => b.id));
    const photo = new Map(best.map((b) => [b.key, photos.get(b.id) ?? null]));
    const drops = await cardsOf(
      cheaper.map((c) => c.id),
      { shopId: null, paused: false },
    );
    return {
      categories: cats.map((c) => {
        const cat = categoryOf(c.key)!;
        return {
          key: c.key,
          label: cat.label,
          icon: cat.icon,
          items: c.items,
          photo: photo.get(c.key) ?? null,
        };
      }),
      drops: drops.filter((d) => d.salePct !== null).map((i) => ({ ...i, ad: null })),
    };
  }) as Promise<HomeExtras>;
}

async function photosOf(ids: readonly number[]): Promise<Map<number, string | null>> {
  if (ids.length === 0) return new Map();
  const [cards, rows] = await Promise.all([
    productCards(inArray(products.id, [...ids]), [], ids.length),
    db
      .select({ id: products.id, publicId: products.publicId, code: shops.code })
      .from(products)
      .innerJoin(shops, eq(shops.id, products.shopId))
      .where(and(inArray(products.id, [...ids]))),
  ]);
  const byItem = new Map(cards.map((c) => [`${c.shop.code}/${c.publicId}`, c.photo]));
  return new Map(rows.map((r) => [r.id, byItem.get(`${r.code}/${r.publicId}`) ?? null]));
}

/** For tests, and when staff change what is shown. */
export function clearSuggestions() {
  kept.clear();
  lists.clear();
}
