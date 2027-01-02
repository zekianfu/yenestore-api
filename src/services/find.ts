/**
 * The search (1 Jan 2027, design-renders-2027-01-01-search): every open shop's items by what they
 * are, in any word order, in Amharic, English or Amharic typed in Latin letters, with typing
 * mistakes fixed and said so, and prices, colours and sizes understood from the words.
 *
 * It reads product_search (find-index.ts) to choose items, then the items themselves for what is
 * shown, so only open shops and active products can ever appear and prices are always today's.
 * The marketplace's older search (marketplace.ts) stays as it is for the app version in use.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { products, shops, type shops as shopsTable } from "../db/schema";
import type { ShopId } from "../db/scope";
import type { Both } from "../lib/say";
import { cleanText, formsOf, lexeme, tokensOf } from "../lib/find-text";
import { cutText } from "../lib/text";
import {
  bedsLabel,
  brandLabel,
  MAX_QUERY,
  ownQuery,
  readSearch,
  shopQuery,
  termQuery,
  type ReadFilter,
  type Reading,
} from "../lib/find-parse";
import { AREAS, CHOICES, COLOURS, categoryOf, sizeLabel, sizeOrder } from "../lib/find-words";
import { adsShowing, recordSeen, searchAds } from "./ads";
import { recordSearch } from "./foryou";
import { lexicon } from "./find-lexicon";
import { countSearch } from "./find-stats";
import { productCards, shopCard, shopCols, showsOtherShops } from "./marketplace";
import { alikeIds, LOOK_RE } from "./photo-search";
import { isOn, requireOn } from "./switches";

export const PAGE = 24;
/** Nobody reads further, and it keeps one search from reading the whole catalogue. */
export const MOST_PAGES = 40;
/** Items put in best-match order; the rest of a very common word ("phone") comes after, unranked. */
const RANKED = 1500;

export type Sort = "best" | "up" | "down" | "new";

/** Groups of filters an item can carry, in the order the Filters page shows them. */
export const TAG_GROUPS = [
  "cat",
  "deal",
  "beds",
  "size",
  "colour",
  "brand",
  "for",
  "storage",
  "cond",
  "gearbox",
  "fuel",
  "year",
  "furnished",
  "area",
] as const;
export type TagGroup = (typeof TAG_GROUPS)[number];
const GROUP_LABELS: Record<TagGroup, Both> = {
  cat: { en: "Category", am: "ዓይነት" },
  deal: { en: "For sale or rent", am: "ሽያጭ ወይም ኪራይ" },
  beds: { en: "Bedrooms", am: "መኝታ ክፍሎች" },
  size: { en: "Size", am: "ቁጥር" },
  colour: { en: "Colour", am: "ቀለም" },
  brand: { en: "Brand", am: "ብራንድ" },
  for: { en: "For", am: "ለማን" },
  storage: { en: "Storage", am: "ማከማቻ" },
  cond: { en: "Condition", am: "ሁኔታ" },
  gearbox: { en: "Gearbox", am: "ማርሽ" },
  fuel: { en: "Fuel", am: "ነዳጅ" },
  year: { en: "Year", am: "ዓመት" },
  furnished: { en: "Furnished", am: "የቤት ዕቃ" },
  area: { en: "Area", am: "ሰፈር" },
};

/** Filters the buyer chose (not read from the words). Prices in santim. */
export interface Chosen {
  tags: Partial<Record<TagGroup, string[]>>;
  min: number | null;
  max: number | null;
  sale: boolean;
  /** The shop has 4 stars or more. */
  rated: boolean;
  verified: boolean;
  stock: boolean;
}
export const NOTHING_CHOSEN: Chosen = {
  tags: {},
  min: null,
  max: null,
  sale: false,
  rated: false,
  verified: false,
  stock: false,
};

/** A filter's key in a web address: a colour, a size, a brand, a year … */
const KEY_RE = /^[\p{L}\p{N}.]{1,40}$/u;
const MOST_TAGS = 30;

/**
 * The search as it is written in a web address: q, f=colour:white,size:42, min and max (whole ETB),
 * sale, rated, verified, stock (=1), sort, page, exact. Anything odd is left out, so an old link still works.
 */
export function readAddress(get: (name: string) => string | undefined) {
  const tags: Chosen["tags"] = {};
  for (const pair of (get("f") ?? "").split(",").slice(0, MOST_TAGS)) {
    const at = pair.indexOf(":");
    const group = TAG_GROUPS.find((g) => g === pair.slice(0, at));
    const key = pair.slice(at + 1).toLowerCase();
    if (!group || !KEY_RE.test(key)) continue;
    const list = (tags[group] ??= []);
    if (!list.includes(key)) list.push(key);
  }
  const birr = (name: string) => {
    const v = get(name);
    return v && /^\d{1,9}$/.test(v) ? Number(v) * 100 : null;
  };
  const on = (name: string) => get(name) === "1";
  const sort = (["best", "up", "down", "new"] as const).find((s) => s === get("sort")) ?? null;
  const page = /^\d{1,3}$/.test(get("page") ?? "") ? Number(get("page")) : 1;
  const chosen: Chosen = {
    tags,
    min: birr("min"),
    max: birr("max"),
    sale: on("sale"),
    rated: on("rated"),
    verified: on("verified"),
    stock: on("stock"),
  };
  const v = get("v");
  return {
    q: (get("q") ?? "").slice(0, MAX_QUERY),
    chosen,
    sort,
    page,
    exact: on("exact"),
    /** What a photo looks like (photo-search.ts). */
    v: v && LOOK_RE.test(v) ? v : null,
  };
}

/** One shop's own items, or every open shop's. */
export interface Scope {
  shopId: ShopId | null;
  /** The shop's own search works while it is paused, as its pages do. */
  paused: boolean;
}

export interface FindInput {
  q: string;
  chosen?: Chosen;
  sort?: Sort | null;
  page?: number;
  /** Search the words exactly as typed. */
  exact?: boolean;
  shop?: { row: typeof shopsTable.$inferSelect; id: ShopId } | null;
  viewer?: { id: number; personalised: boolean } | null;
  /** On the website, where nobody is signed in: the same for the same visitor today (find-stats.ts). */
  visitor?: string | null;
  /** Counted and learned from only when a person really searched (not "See all" of a row, a test …). */
  count?: boolean;
  /** False where a paid item could not be marked as one (the bot's answers). */
  ads?: boolean;
  /** Only what looks like this photo, the most alike first (photo-search.ts). */
  v?: string | null;
}

// ── From what was asked to what the database is asked ────────

export interface Part {
  /** Which filter it is, so one can be left out at a time. Terms are "word:0", "word:1" … */
  group: string;
  /** In the database's search language: used with the index. */
  query?: string;
  /** Or a plain condition. */
  cond?: SQL;
  /** What looks like a photo, the most alike first: their best order. */
  alike?: SQL;
}

/** Items that look like a photo, as one more thing asked for. */
async function photoPart(v: string | null | undefined): Promise<Part[]> {
  if (!v) return [];
  const ids = sql`${`{${(await alikeIds(v)).join(",")}}`}::int[]`;
  return [{ group: "photo", cond: sql`ps.product_id = any(${ids})`, alike: ids }];
}

const tagList = (group: string, keys: readonly string[]) => keys.map((k) => `${group}:${k}`);
const anyTag = (tags: readonly string[]) => `(${tags.map(lexeme).join(" | ")})`;

/** A filter read from the words: the item says so, or, when nobody filled that in, its words do. */
function softQuery(f: Pick<ReadFilter, "group" | "key">, words: string[], alone: boolean): string {
  const tag = lexeme(`${f.group}:${f.key}`);
  const inWords = words.length ? `(${words.map((w) => `(${phrase(w)})`).join(" | ")})` : null;
  switch (f.group) {
    // "New" only leaves out what says it was used; "for sale" only what is for rent.
    case "cond":
      return f.key === "new"
        ? `!('cond:used' | 'cond:refurbished')`
        : `(${tag}${inWords ? ` | ${inWords}` : ""})`;
    case "deal":
      return f.key === "sale" ? `!'deal:rent'` : tag;
    // Many shops never say who shoes are for: those come after the ones that do. But "kids" alone
    // is only what is for kids.
    case "for":
      return alone ? tag : `(${tag} | !'has:for')`;
    case "colour":
    case "size":
      return inWords ? `(${tag} | (${inWords} & !${lexeme(`has:${f.group}`)}))` : tag;
    case "area":
      return inWords ? `(${tag} | ${inWords})` : tag;
    default:
      return tag;
  }
}
const phrase = (text: string) =>
  tokensOf(text)
    .flatMap((t) => t.parts)
    .map((p) => `(${formsOf(p, false).map(lexeme).join(" | ")})`)
    .join(" <-> ");

/** The words a filter goes by, for items where it was never filled in. */
function wordsOf(f: Pick<ReadFilter, "group" | "key" | "label">): string[] {
  if (f.group === "size") return [f.key];
  if (f.group === "colour" || f.group === "area" || f.group === "cond") return [f.label.en, f.label.am];
  return [];
}

/** `strict`: who it is for must be said by the item itself (for suggestions). */
export function partsOf(r: Reading, c: Chosen, strict = false): Part[] {
  const parts: Part[] = [];
  const chosen = new Set(Object.entries(c.tags).flatMap(([g, keys]) => (keys?.length ? [g] : [])));
  const category = r.filters.find((f) => f.group === "cat");
  // "shoes" alone is the category; with other words ("leather shoes"), or when a category is
  // chosen ("shoes" in Kids), it is one of the words.
  const filtered = r.filters.some((f) => f.group !== "cat") || chosen.size > 0;
  const whole = category && !chosen.has("cat");
  // "house" is what is in Houses, not everything "for the house"; an item nobody could place in a
  // category counts when its name says the word.
  if (whole)
    parts.push({
      group: "cat",
      query: `(${lexeme(`cat:${category.key}`)} | ((${r.terms.map((t) => ownQuery(t, "A")).join(" | ")}) & 'cat:other'))`,
    });
  else
    r.terms.forEach((t, i) =>
      parts.push({
        group: `word:${i}`,
        // A word may be the shop's: "selam shoes" finds the shoes of Selam Shoes. Never the word that
        // names the category: "women's shoes" is not every item for women at Selam Shoes.
        query:
          !t.cat && (r.terms.length > 1 || filtered) ? `(${termQuery(t)} | ${shopQuery(t)})` : termQuery(t),
      }),
    );
  // … but not with every word: then it is the shop that was meant, not each thing it sells.
  if (!whole && r.terms.length > 1 && !filtered)
    parts.push({ group: "words", query: `(${r.terms.map(termQuery).join(" | ")})` });
  // A search for phones is not one for phone cases; nor are cases the cheapest iPhones.
  if (r.partsLast && !chosen.has("cat") && (category || r.cheapest))
    parts.push({ group: "parts", query: `!${lexeme(`cat:${r.partsLast}`)}` });

  // The same filter read twice ("red or blue shoes") lets either through.
  const read = new Map<string, ReadFilter[]>();
  for (const f of r.filters)
    if (f.group !== "cat" && f.group !== "price" && !chosen.has(f.group))
      read.set(f.group, [...(read.get(f.group) ?? []), f]);

  const keysOf = (g: TagGroup) => c.tags[g] ?? read.get(g)?.map((f) => f.key) ?? [];
  const colours = keysOf("colour");
  const sizes = keysOf("size");
  const pair = colours.length > 0 && sizes.length > 0;
  if (pair) {
    // One version must have both: red in 42 and white in 46 is not "red, size 46".
    parts.push({
      group: "colour+size",
      query: anyTag(colours.flatMap((a) => sizes.map((b) => `both:${a}/${b}`))),
    });
  }
  for (const g of TAG_GROUPS) {
    const keys = c.tags[g];
    if (!keys?.length || (pair && (g === "colour" || g === "size"))) continue;
    parts.push({ group: g, query: anyTag(tagList(g, keys)) });
  }
  for (const [group, list] of read) {
    if (pair && (group === "colour" || group === "size")) continue;
    if (group === "sale") parts.push({ group, cond: ON_SALE });
    else
      parts.push({
        group,
        query: `(${list.map((f) => softQuery(f, wordsOf(f), strict || r.terms.length === 0)).join(" | ")})`,
      });
  }

  const min = c.min ?? (c.max === null ? (r.price?.min ?? null) : null);
  const max = c.max ?? (c.min === null ? (r.price?.max ?? null) : null);
  if (min !== null || max !== null)
    parts.push({
      group: "price",
      cond: and(
        max === null ? undefined : sql`${PRICE_NOW} <= ${max}::bigint`,
        min === null ? undefined : sql`ps.price_max >= ${min}::bigint`,
      )!,
    });
  if (c.sale && !read.has("sale")) parts.push({ group: "sale", cond: ON_SALE });
  if (c.rated) parts.push({ group: "rated", cond: RATED });
  if (c.verified) parts.push({ group: "verified", cond: sql`s.verified_at is not null` });
  if (c.stock) parts.push({ group: "stock", cond: sql`ps.in_stock` });
  return parts;
}
/** Parts that come from the words themselves, not from a filter that could be left out. */
const OWN_WORDS = /^(?:word:|words$|parts$|photo$)/;
const RATED = sql.raw("(s.rating_count > 0 and s.rating_total >= 4 * s.rating_count)");

/**
 * What the cheapest version costs now: on a running Deals day, the deal's price (services/prices.ts
 * liveDeals has the same rule). Whether a day runs is asked once for the whole search.
 */
const PRICE_NOW = sql.raw(`(case when (select exists (select 1 from deal_days where cancelled_at is null
      and starts_at <= now() and ends_at > now())
      and not exists (select 1 from feature_switches where key = 'deals' and not enabled))
  then least(ps.price_min, (select min(dp.price_santim) from deal_items di
    join deal_days dd on dd.id = di.deal_id and dd.cancelled_at is null and dd.starts_at <= now() and dd.ends_at > now()
    join deal_prices dp on dp.deal_item_id = di.id
    join variants v on v.id = dp.variant_id and v.active and dp.price_santim < v.price_santim
    where di.product_id = ps.product_id and di.status = 'approved'))
  else ps.price_min end)`);
const ON_SALE = sql`(ps.sale_pct > 0 or ${PRICE_NOW} < ps.price_min)`;

const inScope = (scope: Scope) =>
  scope.shopId === null
    ? sql`s.status = 'open'`
    : and(
        sql`ps.shop_id = ${scope.shopId}`,
        scope.paused ? sql`s.status in ('open', 'paused')` : sql`s.status = 'open'`,
      )!;

export const textQuery = (parts: readonly Part[]) => parts.flatMap((p) => p.query ?? []).join(" & ");

export function where(parts: readonly Part[], scope: Scope): SQL {
  const query = textQuery(parts);
  return and(
    inScope(scope),
    query ? sql`ps.doc @@ ${query}::tsquery` : undefined,
    ...parts.flatMap((p) => p.cond ?? []),
  )!;
}
export const FROM = sql.raw("product_search ps join shops s on s.id = ps.shop_id");

export async function countOf(parts: readonly Part[], scope: Scope): Promise<number> {
  const [row] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from ${FROM} where ${where(parts, scope)}`,
  );
  return row?.n ?? 0;
}

/**
 * How well an item fits, in two steps: what its row says (kind, stock, how much buyers like it) for
 * every match, then where the words stand in it for the best RANKED of those.
 */
function scores(r: Reading, c: Chosen) {
  const category = r.filters.some((f) => f.group === "cat");
  const whom = r.filters.find((f) => f.group === "for")?.key ?? null;
  const start = category ? "" : cleanText(r.rest);
  const partsLast = c.tags.cat?.length ? null : r.partsLast;
  const first = sql`(
    case when ps.in_stock then 0.5 else 0 end
    + case when ps.has_photo then 0.25 else 0 end
    + ps.popular * 0.8
    + case when s.rating_count > 0 then (s.rating_total::float / s.rating_count - 3.5) / 1.5
        * least(1, s.rating_count / 10.0) * 0.4 else 0 end
    + case when s.verified_at is not null then 0.15 else 0 end
    + 0.3 * exp(-greatest(0, extract(epoch from now() - coalesce(ps.published_at, now()))) / 2592000)
    ${r.about ? sql`+ case when ps.category = ${r.about} then ${category ? 2 : 1}::float else 0 end` : sql``}
    ${whom ? sql`+ case when ${`for:${whom}`} = any(ps.tags) then 0.8 else 0 end` : sql``}
    ${partsLast ? sql`- case when ps.category = ${partsLast} then 3 else 0 end` : sql``}
    ${
      start
        ? sql`+ case when ps.name = ${start} then 2.5
            when ps.name like ${`${start.replace(/[\\%_]/g, (x) => `\\${x}`)}%`} then 1 else 0 end`
        : sql``
    })`;
  const all = r.terms.map(termQuery).join(" & ");
  // Each typed word: in the name, then in the brand and category, then anywhere.
  const places = r.terms.map(
    (
      t,
    ) => sql`case when ps.doc @@ ${t.cat ? `(${ownQuery(t, "A")} | ${lexeme(`cat:${t.cat}`)})` : ownQuery(t, "A")}::tsquery then 1
      when ps.doc @@ ${ownQuery(t, "B")}::tsquery then 0.6 else 0 end`,
  );
  const soft = r.soft.map(lexeme).join(" | ");
  const second = r.terms.length
    ? sql`((${sql.join(places, sql` + `)}) * 2.0 / ${r.terms.length}::float
        + ts_rank('{0.05, 0.2, 0.5, 1}', ps.doc, ${all}::tsquery)
        ${soft ? sql`+ ts_rank('{0.1, 0.3, 0.6, 1}', ps.doc, ${soft}::tsquery) * 0.5` : sql``})`
    : sql`0`;
  return { first, second };
}

export async function idsOf(
  r: Reading,
  c: Chosen,
  parts: readonly Part[],
  scope: Scope,
  sort: Sort,
  offset: number,
  limit: number,
): Promise<number[]> {
  const alike = parts.find((p) => p.alike)?.alike;
  if (sort !== "best" || alike) {
    const order = {
      best: sql`array_position(${alike}, ps.product_id)`,
      up: sql`${PRICE_NOW} asc, ps.product_id desc`,
      down: sql`${PRICE_NOW} desc, ps.product_id desc`,
      new: sql`ps.published_at desc nulls last, ps.product_id desc`,
    }[sort];
    const rows = await db.execute<{ id: number }>(sql`
      select ps.product_id as id from ${FROM} where ${where(parts, scope)}
      order by ${order} limit ${limit} offset ${offset}`);
    return rows.map((x) => x.id);
  }
  const { first, second } = scores(r, c);
  // Further items of one shop move down a little each, so one shop can't fill the first page.
  const rows = await db.execute<{ id: number }>(sql`
    select id from (
      select id, score - 0.12 * least(5, row_number() over (partition by shop_id order by score desc, id desc) - 1)
        as score
      from (
        select c.id, c.shop_id, c.first + ${second} as score
        from (
          select ps.product_id as id, ps.shop_id, ${first} as first from ${FROM}
          where ${where(parts, scope)} order by 3 desc, 1 desc limit ${RANKED}
        ) c join product_search ps on ps.product_id = c.id
      ) scored
    ) ordered
    order by score desc, id desc limit ${limit} offset ${offset}`);
  return rows.map((x) => x.id);
}

// ── What is shown ────────────────────────────────────────────

/** Cards in the order of `ids`; an item sold, hidden or closed a moment ago is simply left out. */
export async function cardsOf(ids: readonly number[], scope: Scope) {
  if (ids.length === 0) return [];
  const order = sql`array_position(array[${sql.join(
    ids.map((id) => sql`${id}::int`),
    sql`, `,
  )}], ${products.id})`;
  return productCards(inArray(products.id, [...ids]), [order], ids.length, false, scope.paused);
}
export type FoundCard = Awaited<ReturnType<typeof productCards>>[number] & { ad: number | null };

/** What a filter is called, in both languages. */
export function tagLabel(group: TagGroup, key: string, brand?: string | null): Both {
  const same = (s: string): Both => ({ en: s, am: s });
  switch (group) {
    case "cat":
      return categoryOf(key)?.label ?? same(key);
    case "colour":
      return COLOURS.get(key)?.label ?? same(key);
    case "size":
      return same(sizeLabel(key));
    case "brand":
      return same(brandLabel(key) ?? brand ?? key.replace(/^\p{L}/u, (x) => x.toUpperCase()));
    case "storage":
      return same(key.replace(/(gb|tb)$/, (u) => ` ${u.toUpperCase()}`));
    case "beds":
      return bedsLabel(key);
    case "area":
      return AREAS.get(key) ?? same(key);
    case "year":
      return same(key);
    default:
      return CHOICES[group]?.[key] ?? same(key);
  }
}

export interface Chip {
  group: string;
  key: string;
  label: Both;
  /** Only the price: in santim, for the app to write in its own way. */
  min?: number | null;
  max?: number | null;
  /** For a filter read from the words: the search without those words. */
  without?: string;
}

async function chipsOf(r: Reading, c: Chosen): Promise<Chip[]> {
  const chosen = new Set(Object.keys(c.tags).filter((g) => c.tags[g as TagGroup]?.length));
  const priceChosen = c.min !== null || c.max !== null;
  const chips: Chip[] = r.filters
    .filter(
      (f) => !chosen.has(f.group) && !(f.group === "price" && priceChosen) && !(f.group === "sale" && c.sale),
    )
    .map((f) => ({
      group: f.group,
      key: f.key,
      label: f.label,
      ...(f.group === "price" ? { min: r.price!.min, max: r.price!.max } : {}),
      without: f.without,
    }));
  const unknown = (c.tags.brand ?? []).filter((k) => !brandLabel(k));
  const names = unknown.length ? await brandNames(unknown) : new Map<string, string>();
  for (const g of TAG_GROUPS)
    for (const key of c.tags[g] ?? [])
      chips.push({
        group: g,
        key,
        label:
          g === "size"
            ? { en: `Size ${sizeLabel(key)}`, am: `ቁጥር ${sizeLabel(key)}` }
            : tagLabel(g, key, names.get(key)),
      });
  if (priceChosen)
    chips.push({ group: "price", key: "price", label: { en: "Price", am: "ዋጋ" }, min: c.min, max: c.max });
  if (c.sale) chips.push({ group: "sale", key: "yes", label: { en: "On sale", am: "በቅናሽ" } });
  if (c.rated)
    chips.push({ group: "rated", key: "yes", label: { en: "4 stars and up", am: "4 ኮከብና ከዚያ በላይ" } });
  if (c.verified)
    chips.push({ group: "verified", key: "yes", label: { en: "Verified shops", am: "የተረጋገጡ ሱቆች" } });
  if (c.stock) chips.push({ group: "stock", key: "yes", label: { en: "In stock", am: "ያለ ዕቃ" } });
  return chips;
}

/** How a shop wrote a brand no list knows ("selamdesign" → "Selam Design"). */
async function brandNames(keys: readonly string[]): Promise<Map<string, string>> {
  const rows = await db.execute<{ key: string; name: string }>(sql`
    select t.tag as key, max(ps.brand) as name
    from product_search ps cross join lateral unnest(ps.tags) as t(tag)
    where ps.doc @@ ${anyTag(tagList("brand", keys))}::tsquery
      and t.tag in (select value from jsonb_array_elements_text(${JSON.stringify(tagList("brand", keys))}::jsonb))
    group by t.tag`);
  return new Map(rows.map((x) => [x.key.slice(6), x.name]));
}

const OTHER: Record<string, Both> = {
  size: { en: "other sizes", am: "ሌሎች ቁጥሮች" },
  colour: { en: "other colours", am: "ሌሎች ቀለሞች" },
  price: { en: "other prices", am: "ሌሎች ዋጋዎች" },
  area: { en: "other areas", am: "ሌሎች ሰፈሮች" },
  brand: { en: "other brands", am: "ሌሎች ብራንዶች" },
  beds: { en: "other sizes", am: "ሌላ የመኝታ ቁጥር" },
  for: { en: "for anyone", am: "ለማንኛውም ሰው" },
  cond: { en: "new and used", am: "አዲስና ያገለገለ" },
  deal: { en: "for sale and rent", am: "የሚሸጡና የሚከራዩ" },
  sale: { en: "not on sale", am: "ቅናሽ የሌላቸው" },
  stock: { en: "sold out too", am: "ያለቁትም ጭምር" },
  rated: { en: "any stars", am: "በማንኛውም ኮከብ" },
  verified: { en: "every shop", am: "ሁሉም ሱቆች" },
  storage: { en: "other storage", am: "ሌላ ማከማቻ" },
  cat: { en: "other kinds", am: "ሌሎች ዓይነቶች" },
};

export interface NearRow {
  title: Both;
  total: number;
  items: FoundCard[];
  /** The search that opens all of them: these words, and without these chosen filters. */
  q: string;
  drop: string[];
  /** The words are this shop's name: "See all" opens the shop. */
  shop?: string;
}

/**
 * When nothing matches everything: the closest there is, by giving up one thing at a time ("Red,
 * other sizes"), and then items with any of the words.
 */
async function nearRows(r: Reading, c: Chosen, parts: readonly Part[], scope: Scope): Promise<NearRow[]> {
  const rows: NearRow[] = [];
  const chips = await chipsOf(r, c);
  const words = r.terms.filter((_, i) => parts.some((p) => p.group === `word:${i}`));
  const tries: { drop: string; group: string[] }[] = [];
  const pair = parts.some((p) => p.group === "colour+size");
  for (const p of parts) {
    if (p.group === "colour+size")
      tries.push({ drop: "size", group: ["size"] }, { drop: "colour", group: ["colour"] });
    else if (p.group !== "cat" && !OWN_WORDS.test(p.group)) tries.push({ drop: p.group, group: [p.group] });
  }
  const seen = new Set<string>();
  for (const t of tries) {
    if (rows.length >= 3) break;
    const from = chips.filter((x) => t.group.includes(x.group));
    // The same search with that filter gone, from the words or from what was chosen.
    const r2: Reading = {
      ...r,
      filters: r.filters.filter((f) => !t.group.includes(f.group)),
      price: t.drop === "price" ? null : r.price,
    };
    const c2 = without(c, t.drop);
    const left = partsOf(r2, c2);
    if (left.length === 0) continue;
    const total = await countOf(left, scope);
    if (total === 0) continue;
    const ids = await idsOf(r2, c2, left, scope, "best", 0, 6);
    const key = ids.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    const kept = chips.find(
      (x) => !t.group.includes(x.group) && ["colour", "size", "for", "beds", "area"].includes(x.group),
    );
    const name = kept?.label ?? (words.length || !chips[0] ? both(title(r.rest)) : chips[0].label);
    const other = OTHER[t.drop] ?? { en: "others", am: "ሌሎች" };
    rows.push({
      title: { en: `${name.en}, ${other.en}`, am: `${name.am}፣ ${other.am}` },
      total,
      items: (await cardsOf(ids, scope)).map((i) => ({ ...i, ad: null })),
      q: from.find((x) => x.without !== undefined)?.without ?? r.text,
      drop: from.some((x) => x.without === undefined) ? t.group : [],
    });
  }
  // Two words or more, none of them together in one item: items with any of them.
  if (rows.length === 0 && words.length > 1) {
    const rest = parts.filter((p) => !p.group.startsWith("word:"));
    const any: Part = { group: "any", query: `(${words.map(termQuery).join(" | ")})` };
    for (const keep of [[any, ...rest], [any]]) {
      const total = await countOf(keep, scope);
      if (total === 0) continue;
      const ids = await idsOf(r, c, keep, scope, "best", 0, 12);
      rows.push({
        title: { en: "Closest items", am: "የሚቀርቡ ዕቃዎች" },
        total: ids.length,
        items: (await cardsOf(ids, scope)).map((i) => ({ ...i, ad: null })),
        q: "",
        drop: [],
      });
      break;
    }
  }
  return pair ? rows.slice(0, 2) : rows;
}
const both = (s: string): Both => ({ en: s, am: s });
/** How some names are written: never "Iphone" or "Hp" in a row's title. */
const WRITTEN: Record<string, string> = {
  iphone: "iPhone",
  ipad: "iPad",
  imac: "iMac",
  ios: "iOS",
  macbook: "MacBook",
  airpods: "AirPods",
  hp: "HP",
  lg: "LG",
  tcl: "TCL",
  jbl: "JBL",
  tv: "TV",
  bmw: "BMW",
  byd: "BYD",
  suv: "SUV",
  usb: "USB",
  led: "LED",
};
const title = (s: string) =>
  s
    .split(" ")
    .map((w, i) => WRITTEN[w.toLowerCase()] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");

function without(c: Chosen, group: string): Chosen {
  if (group === "price") return { ...c, min: null, max: null };
  if (group === "sale" || group === "rated" || group === "verified" || group === "stock")
    return { ...c, [group]: false };
  return { ...c, tags: { ...c.tags, [group]: [] } };
}

// ── Shops by name ────────────────────────────────────────────

let names: { at: number; list: { id: number; words: string[][]; text: string }[] } | null = null;
export function clearFoundShops() {
  names = null;
}

/** Open shops whose name has all these words (the last one may be half typed while suggesting). */
export async function shopsNamed(text: string, limit: number, typing = false) {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  if (parts.length === 0) return [];
  if (!names || Date.now() - names.at > 60_000) {
    const rows = await db
      .select({ id: shops.id, name: shops.name })
      .from(shops)
      .where(eq(shops.status, "open"));
    names = {
      at: Date.now(),
      list: rows.map((s) => ({
        id: s.id,
        text: cleanText(s.name),
        words: tokensOf(s.name).flatMap((t) => t.parts.map((p) => formsOf(p))),
      })),
    };
  }
  const wanted = parts.map((p) => formsOf(p));
  const hit = (s: { words: string[][] }) =>
    wanted.every((forms, i) =>
      s.words.some((w) =>
        w.some((x) =>
          forms.some((f) => x === f || (typing && i === wanted.length - 1 && x.startsWith(parts[i]!))),
        ),
      ),
    );
  const start = cleanText(text);
  const found = names.list
    .filter(hit)
    .sort((a, b) => Number(b.text.startsWith(start)) - Number(a.text.startsWith(start)))
    .slice(0, 50);
  if (found.length === 0) return [];
  const rows = await db
    .select({ id: shops.id, ...shopCols })
    .from(shops)
    .where(
      and(
        eq(shops.status, "open"),
        inArray(
          shops.id,
          found.map((s) => s.id),
        ),
      ),
    );
  const place = new Map(found.map((s, i) => [s.id, i]));
  const seals = await isOn("verified");
  return rows
    .sort((a, b) => {
      const close = (s: { id: number }) => (found[place.get(s.id)!]!.text.startsWith(start) ? 1 : 0);
      return close(b) - close(a) || b.ratingTotal - a.ratingTotal || a.id - b.id;
    })
    .slice(0, limit)
    .map(({ id: _id, ...s }) => shopCard(s, seals));
}

// ── One search ───────────────────────────────────────────────

/** Nothing asked but "newest first": every item, as "New listings · See all" opens it. */
const everything = (input: Pick<FindInput, "q" | "sort">) => input.sort === "new" && !input.q.trim();

export async function find(input: FindInput) {
  const scope: Scope = { shopId: input.shop?.id ?? null, paused: input.shop?.row.status === "paused" };
  // The shop's own search works even while the marketplace is switched off.
  if (scope.shopId === null) await requireOn("marketplace");
  const started = performance.now();
  const chosen = input.chosen ?? NOTHING_CHOSEN;
  const page = Math.min(Math.max(input.page ?? 1, 1), MOST_PAGES);
  const lex = await lexicon();
  const photo = await photoPart(input.v);
  let r = readSearch(input.q, lex, { exact: input.exact });
  let parts = [...partsOf(r, chosen), ...photo];
  const nothing = parts.length === 0 && !everything(input);
  let total = nothing ? 0 : await countOf(parts, scope);
  if (r.fixed) {
    // Never fix a word that finds something as typed: it may be in a description, or new today.
    const typed = readSearch(input.q, lex, { exact: true });
    const typedParts = [...partsOf(typed, chosen), ...photo];
    const n = typedParts.length ? await countOf(typedParts, scope) : 0;
    if (n > 0) {
      r = typed;
      parts = typedParts;
      total = n;
    }
  }
  const sort: Sort = input.sort ?? (r.cheapest ? "up" : "best");
  const ids = total ? await idsOf(r, chosen, parts, scope, sort, (page - 1) * PAGE, PAGE) : [];
  const first = page === 1;
  const words = cutText(cleanText(r.text), 60);

  const [cards, chips, shopRows, near, ad, others] = await Promise.all([
    cardsOf(ids, scope),
    first ? chipsOf(r, chosen) : [],
    first && scope.shopId === null && r.rest && !photo.length ? shopsNamed(r.rest, 5) : [],
    first && total === 0 && !nothing && !photo.length ? nearRows(r, chosen, parts, scope) : ([] as NearRow[]),
    first && input.ads !== false && scope.shopId === null && sort === "best" && total && !photo.length
      ? adFor(words, parts, r, chosen, scope)
      : null,
    first && input.shop && total === 0 && !nothing ? fromOthers(input.shop.id, r, chosen, parts) : null,
  ]);
  // Only a shop is called that ("hana"): some of what it sells, instead of nothing.
  if (near.length === 0 && total === 0 && shopRows[0]) near.push(...(await ofShop(shopRows[0])));
  let items: FoundCard[] = cards.map((x) => ({ ...x, ad: null }));
  if (ad) items = [ad, ...items.filter((x) => x.publicId !== ad.publicId)];

  const viewer = input.viewer;
  if (ad && viewer) await recordSeen([ad.ad!], viewer.id);
  if (first && words.length >= 2 && input.count !== false && !photo.length) {
    if (viewer) await recordSearch(viewer, words, input.shop?.id);
    countSearch({
      words,
      person: viewer?.id ?? input.visitor ?? null,
      total,
      category: r.about,
      shops: [...items, ...near.flatMap((n) => n.items)].filter((x) => !x.ad).map((x) => x.shop.code),
      ms: performance.now() - started,
      inShop: scope.shopId !== null,
    });
  }
  return {
    /** The words searched, after fixing. */
    q: r.text,
    /** The same without the words that became filters: what stays typed when filters are chosen. */
    rest: r.rest,
    fixed: r.fixed,
    chips,
    sort,
    total,
    items,
    next: page < MOST_PAGES && page * PAGE < total ? page + 1 : null,
    shops: shopRows,
    near,
    others,
    /** In a shop: whether its plan lets buyers look in other shops from here. */
    allShops: input.shop ? await showsOtherShops(input.shop.id) : true,
  };
}
export type Found = Awaited<ReturnType<typeof find>>;

async function ofShop(shop: { code: string; name: string }): Promise<NearRow[]> {
  const scope: Scope = { shopId: null, paused: false };
  const parts: Part[] = [{ group: "shop", cond: sql`s.code = ${shop.code}` }];
  const total = await countOf(parts, scope);
  if (total === 0) return [];
  const ids = await idsOf(readSearch(""), NOTHING_CHOSEN, parts, scope, "best", 0, 6);
  const items = (await cardsOf(ids, scope)).map((i): FoundCard => ({ ...i, ad: null }));
  return [{ title: both(shop.name), total, items, q: "", drop: [], shop: shop.code }];
}

/** The paid result for these words, only if it really matches the search like the others do. */
async function adFor(words: string, parts: Part[], r: Reading, c: Chosen, scope: Scope) {
  if (!(await adsShowing())) return null;
  for (const ad of await searchAds(words)) {
    const own: Part = {
      group: "ad",
      cond: ad.productId ? sql`ps.product_id = ${ad.productId}` : sql`ps.shop_id = ${ad.shopId!}`,
    };
    const [card] = await cardsOf(await idsOf(r, c, [...parts, own], scope, "best", 0, 1), scope);
    if (card) return { ...card, ad: ad.id };
  }
  return null;
}

/** A search kept to watch for new items (services/alerts.ts), or null when it asks for nothing. */
export async function watchFor(q: string, f: string) {
  const { chosen } = readAddress((name) => (name === "f" ? f : undefined));
  const r = readSearch(q, await lexicon());
  const query = textQuery(partsOf(r, chosen));
  const priced = r.filters.find((x) => x.group === "price");
  return query
    ? {
        query,
        // The words without their price, which is kept apart: it can be changed later on its own.
        q: priced ? priced.without : r.text,
        f: addressOf(chosen.tags),
        price: r.price,
        sale: r.filters.some((x) => x.group === "sale"),
      }
    : null;
}
/** Filters as in the address: "colour:white,size:42". */
export const addressOf = (tags: Chosen["tags"]) =>
  TAG_GROUPS.flatMap((g) => (tags[g] ?? []).map((k) => `${g}:${k}`)).join(",");

/** Whether an item has any of these words: what a buyer opened it for (find-stats.ts). */
export async function itemHas(shopId: ShopId, publicId: string, words: string): Promise<boolean> {
  const r = readSearch(words, await lexicon());
  const any = partsOf(r, NOTHING_CHOSEN).flatMap((p) =>
    p.query && !p.query.startsWith("!") ? [p.query] : [],
  );
  if (any.length === 0) return false;
  const [row] = await db.execute<{ ok: boolean }>(sql`
    select true as ok from product_search ps join products p on p.id = ps.product_id
    where p.shop_id = ${shopId} and p.public_id = ${publicId} and ps.doc @@ ${any.map((q) => `(${q})`).join(" | ")}::tsquery`);
  return !!row?.ok;
}

/** Nothing in this shop: what the other shops have, when the shop's plan shows them. */
async function fromOthers(shopId: ShopId, r: Reading, c: Chosen, parts: Part[]) {
  if (!(await showsOtherShops(shopId))) return null;
  const scope: Scope = { shopId: null, paused: false };
  const total = await countOf(parts, scope);
  if (total === 0) return null;
  const ids = await idsOf(r, c, parts, scope, "best", 0, 8);
  return { total, items: (await cardsOf(ids, scope)).map((i): FoundCard => ({ ...i, ad: null })) };
}

// ── The Filters page ─────────────────────────────────────────

export interface FilterValue {
  key: string;
  label: Both;
  items: number;
  /** A colour's dot. */
  hex?: string;
}

/**
 * How many items each filter would leave. A group is counted as if nothing in it were chosen, so
 * the other choices keep their numbers ("White 12, Black 9" while White is on).
 */
export async function findFilters(input: Pick<FindInput, "q" | "chosen" | "exact" | "shop" | "sort" | "v">) {
  const scope: Scope = { shopId: input.shop?.id ?? null, paused: input.shop?.row.status === "paused" };
  if (scope.shopId === null) await requireOn("marketplace");
  const c = input.chosen ?? NOTHING_CHOSEN;
  const lex = await lexicon();
  const photo = await photoPart(input.v);
  let r = readSearch(input.q, lex, { exact: input.exact });
  if (r.fixed) {
    const typed = readSearch(input.q, lex, { exact: true });
    const typedParts = [...partsOf(typed, c), ...photo];
    if (typedParts.length && (await countOf(typedParts, scope)) > 0) r = typed;
  }
  const parts = [...partsOf(r, c), ...photo];
  const always = parts.filter((p) => OWN_WORDS.test(p.group) || (p.group === "cat" && !c.tags.cat?.length));
  const colours = c.tags.colour ?? r.filters.filter((f) => f.group === "colour").map((f) => f.key);
  const sizes = c.tags.size ?? r.filters.filter((f) => f.group === "size").map((f) => f.key);
  // Colour and size are judged apart here; together they need one version with both.
  const each: { group: string; cond: SQL }[] = parts
    .filter((p) => !always.includes(p))
    .flatMap((p) =>
      p.group === "colour+size"
        ? [
            { group: "colour", cond: sql`ps.doc @@ ${anyTag(tagList("colour", colours))}::tsquery` },
            { group: "size", cond: sql`ps.doc @@ ${anyTag(tagList("size", sizes))}::tsquery` },
          ]
        : [{ group: p.group, cond: p.cond ?? sql`ps.doc @@ ${p.query!}::tsquery` }],
    );
  const failed = each.length
    ? sql`array_remove(array[${sql.join(
        each.map((p) => sql`case when not (${p.cond}) then ${p.group}::text end`),
        sql`, `,
      )}], null)`
    : sql`'{}'::text[]`;
  const rows = await db.execute<{ k: string; key: string | null; n: string; extra: string | null }>(sql`
    with hits as materialized (
      select ps.product_id as id, ps.tags, ${PRICE_NOW} as price_min, ps.price_max, ${ON_SALE} as sale, ps.in_stock as stock,
        ps.brand, s.verified_at is not null as verified, ${RATED} as rated, ${failed} as failed
      from ${FROM} where ${where(always, scope)}),
    near as (select * from hits where cardinality(failed) <= 1)
    select 'tag' as k, t.tag as key, count(*) as n,
        case when t.tag like 'brand:%' then max(near.brand) end as extra
      from near cross join lateral unnest(near.tags) as t(tag)
      where (cardinality(failed) = 0 or failed[1] = split_part(t.tag, ':', 1)) and t.tag not like 'both:%'
      group by t.tag
    union all select 'sale', null, count(*), null from near where sale and (cardinality(failed) = 0 or failed[1] = 'sale')
    union all select 'stock', null, count(*), null from near where stock and (cardinality(failed) = 0 or failed[1] = 'stock')
    union all select 'rated', null, count(*), null from near where rated and (cardinality(failed) = 0 or failed[1] = 'rated')
    union all select 'verified', null, count(*), null from near where verified and (cardinality(failed) = 0 or failed[1] = 'verified')
    union all select 'price', min(price_min)::text, max(price_max), null from near
      where cardinality(failed) = 0 or failed[1] = 'price'
    ${
      colours.length && sizes.length
        ? sql`union all select 'both', t.tag, count(*), null from hits cross join lateral unnest(hits.tags) as t(tag)
            where t.tag like 'both:%' and failed <@ array['colour', 'size'] group by t.tag`
        : sql``
    }`);
  const total = parts.length || everything(input) ? await countOf(parts, scope) : 0;

  const counts = new Map<string, { n: number; brand: string | null }>();
  const number = (k: string) => Number(rows.find((x) => x.k === k)?.n ?? 0);
  for (const x of rows) if (x.k === "tag") counts.set(x.key!, { n: Number(x.n), brand: x.extra });
  if (colours.length && sizes.length) {
    // White in 42 and not merely "has white" and "has 42". An item with both 42 and 43 in white can
    // count once for each; never less than its real number.
    for (const key of counts.keys()) if (/^(?:colour|size):/.test(key)) counts.delete(key);
    for (const x of rows.filter((y) => y.k === "both")) {
      const [colour = "", size = ""] = x.key!.slice(5).split("/");
      const more = (tag: string) => {
        const now = counts.get(tag);
        counts.set(tag, { n: Math.max(now?.n ?? 0, Number(x.n)), brand: null });
      };
      if (sizes.includes(size)) more(`colour:${colour}`);
      if (colours.includes(colour)) more(`size:${size}`);
    }
  }

  const verified = await isOn("verified");
  const price = rows.find((x) => x.k === "price");
  const on = (g: TagGroup) => new Set(c.tags[g] ?? []);
  const groups = TAG_GROUPS.flatMap((g) => {
    const chosen = on(g);
    const values: FilterValue[] = [...counts]
      .filter(([tag]) => tag.startsWith(`${g}:`))
      .map(([tag, x]) => {
        const key = tag.slice(g.length + 1);
        return {
          key,
          label: tagLabel(g, key, x.brand),
          items: x.n,
          ...(g === "colour" ? { hex: COLOURS.get(key)?.hex } : {}),
        };
      });
    // One that is chosen stays in the list even when nothing has it now, so it can be turned off.
    for (const key of chosen)
      if (!values.some((v) => v.key === key)) values.push({ key, label: tagLabel(g, key), items: 0 });
    values.sort(
      g === "size"
        ? (a, b) => sizeOrder(a.key) - sizeOrder(b.key)
        : g === "beds" || g === "storage"
          ? (a, b) => amount(a.key) - amount(b.key)
          : g === "year"
            ? (a, b) => Number(b.key) - Number(a.key)
            : (a, b) => b.items - a.items || a.key.localeCompare(b.key),
    );
    // A single choice filters nothing.
    if (values.length < 2 && chosen.size === 0) return [];
    return [{ key: g, label: GROUP_LABELS[g], values }];
  });
  return {
    total,
    groups,
    price: price?.key != null ? { min: Number(price.key), max: Number(price.n) } : null,
    sale: number("sale"),
    rated: number("rated"),
    verified: verified ? number("verified") : 0,
    stock: number("stock"),
  };
}
/** "512gb" → 512, "1tb" → 1024, "2" → 2. */
const amount = (key: string) => (Number.parseFloat(key) || 0) * (key.endsWith("tb") ? 1024 : 1);
