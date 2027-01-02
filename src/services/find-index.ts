/**
 * Keeps product_search in step with the shops (search round, 1 Jan 2027): one row per product that
 * is shown and has a version for sale, with its words, filters and lowest price.
 *
 * Written twice over, so nothing is missed: at once after a product is saved (reindex), and by a
 * sweep every few seconds for everything that changed, which also covers stock, a shop's new name
 * or address, and rows written by an older version of these rules.
 */
import { sql } from "drizzle-orm";
import { db } from "../db";
import { log } from "../lib/logger";
import { cleanText, formsOf, isAmharic, isNumber, lexeme, tokensOf } from "../lib/find-text";
import { cutText } from "../lib/text";
import {
  AREAS,
  BRANDS,
  BRAND_WORDS,
  CATEGORY_KEYS,
  COLOUR_WORDS,
  CONDITION_WORDS,
  FOR_WORDS,
  FUEL_WORDS,
  GEARBOX_WORDS,
  KEEP_TOGETHER,
  areasIn,
  brandKey,
  categoryOf,
  guessCategory,
  sizeKey,
  storageKey,
} from "../lib/find-words";

/** Raise it when the rules here or in lib/find-*.ts change: every row is then written again. */
export const FIND_VERSION = 1;

const DESCRIPTION_WORDS = 120;
/** Kinds whose items already get their category's words. */
const KINDS_KNOWN = new Set(["phones", "clothes", "general", "cars", "car_rental", "houses"]);
const CHUNK = 200;
const SWEEP_KEY = "find.sweep";
/** A save that began earlier can commit later than one already read: each round looks back this far. */
const LOOK_BACK_SECONDS = 90;

interface Version {
  /** Its choices, in the order of the product's option names. */
  o: string[] | null;
  price: number;
  was: number | null;
  since: string | null;
  left: number;
}

/** What one product's row is made from. */
export interface Source {
  id: number;
  shop_id: number;
  name: string;
  name_am: string | null;
  find_category: string | null;
  find_words: string[];
  description: string | null;
  facts: Record<string, string>;
  option_names: string[];
  price_unit: string;
  published_at: string | null;
  kind: string;
  kind_en: string;
  kind_am: string;
  shop_name: string;
  city: string | null;
  area: string | null;
  category_name: string | null;
  has_photo: boolean;
  versions: Version[] | null;
  shop_hash: string;
}

/** The parts of a shop's row among its items' words. */
const SHOP_HASH = sql.raw("md5(concat_ws('|', s.name, s.type, s.city, s.area))");

const idList = (ids: readonly number[]) =>
  sql`(select value::int from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

async function load(ids: readonly number[]): Promise<Source[]> {
  return db.execute<Source & Record<string, unknown>>(sql`
    select p.id, p.shop_id, p.name, p.name_am, p.find_category, p.find_words, p.description, p.facts,
      p.option_names, p.price_unit, coalesce(p.published_at, p.created_at) as published_at,
      s.type as kind, k.name_en as kind_en, k.name_am as kind_am, s.name as shop_name, s.city, s.area,
      c.name as category_name, ${SHOP_HASH} as shop_hash,
      exists (select 1 from product_photos ph where ph.product_id = p.id) as has_photo,
      (select jsonb_agg(jsonb_build_object('o', v.options, 'price', v.price_santim, 'was', v.was_price_santim,
          'since', v.discount_since, 'left', coalesce((select sum(vs.on_hand - vs.held) from variant_stock vs
            where vs.shop_id = v.shop_id and vs.variant_id = v.id), 0)) order by v.price_santim, v.id)
        from variants v where v.shop_id = p.shop_id and v.product_id = p.id and v.active) as versions
    from products p
    join shops s on s.id = p.shop_id
    join shop_kinds k on k.key = s.type
    left join categories c on c.shop_id = p.shop_id and c.id = p.category_id
    where p.id in ${idList(ids)} and p.status = 'active'`);
}

// ── One product's row ────────────────────────────────────────

/** Builds the search text: words with their place and weight, A (the name) to D (the description). */
class Doc {
  private readonly at = new Map<string, Set<string>>();
  private place = 0;

  /** Starts a new piece, far enough from the last that no phrase runs from one into the other. */
  gap() {
    this.place += 3;
  }

  put(word: string, weight: string, place = this.place) {
    if (!word || word.length > 60) return;
    const places = this.at.get(word) ?? new Set<string>();
    this.at.set(word, places.add(`${Math.min(place, 16000)}${weight}`));
  }

  /** Every word of a text, one place each. Latin spellings of Amharic words count less: they are guesses. */
  text(text: string | null | undefined, weight: "A" | "B" | "C" | "D", most = Infinity) {
    if (!text) return;
    this.gap();
    let n = 0;
    for (const t of tokensOf(text)) {
      if (n++ >= most) return;
      if (t.parts.length > 1) this.put(t.text, weight, this.place + 1);
      for (const part of t.parts) {
        this.place++;
        const forms = formsOf(part);
        for (const f of forms) {
          const guess = isAmharic(part) && !isAmharic(f);
          this.put(f, guess && weight < "C" && f.length < 5 ? "C" : weight);
        }
      }
    }
  }

  tag(tag: string) {
    if (!this.at.has(tag)) this.at.set(tag, new Set());
  }

  toString(): string {
    return [...this.at]
      .map(([w, places]) => lexeme(w) + (places.size ? `:${[...places].join(",")}` : ""))
      .join(" ");
  }
}

const isOption = (name: string, ...like: string[]) => {
  const n = cleanText(name);
  return like.some((l) => n.includes(l));
};

function coloursIn(text: string): string[] {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  const out: string[] = [];
  for (let i = 0; i < parts.length;) {
    const together = KEEP_TOGETHER.match(parts, i);
    const hit = together ? null : COLOUR_WORDS.match(parts, i);
    if (hit) out.push(hit.value);
    i += together?.length ?? hit?.length ?? 1;
  }
  return [...new Set(out)];
}

/** The first choice a phrase list finds anywhere in a text. */
function firstIn(book: { match(p: readonly string[], at: number): { value: string } | null }, text: string) {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  for (let i = 0; i < parts.length; i++) {
    const hit = book.match(parts, i);
    if (hit) return hit.value;
  }
  return null;
}

/** How the name begins, in 2, 3 and 4 words: what suggestions offer ("iphone 13 pro"). */
function beginnings(name: string): string[] {
  const words = tokensOf(name).map((t) => t.text);
  return [2, 3, 4].flatMap((n) => (words.length >= n ? [words.slice(0, n).join(" ")] : []));
}

/** Exported for tests: no database here. Null when nothing is for sale. */
export function rowOf(p: Source) {
  const versions = (p.versions ?? []).map((v) => ({ ...v, price: Number(v.price), left: Number(v.left) }));
  const cheapest = versions[0];
  if (!cheapest) return null;
  const facts = p.facts ?? {};
  const house = p.kind === "houses";
  const tags = new Set<string>();

  // Who it is for: the fact, or the words of the name and the shop's own category.
  const whom = new Set<string>();
  if (!house && facts.for) {
    if (/unisex/i.test(facts.for)) whom.add("women").add("men");
    else {
      const f = firstIn(FOR_WORDS, facts.for);
      if (f) whom.add(f);
    }
  }
  if (whom.size === 0 && !house)
    for (const text of [p.name, p.name_am, p.category_name]) {
      const f = text ? firstIn(FOR_WORDS, text) : null;
      if (f) {
        whom.add(f);
        break;
      }
    }

  // The brand as the shop wrote it, or a known one in the name ("Sumsung A54" is a Samsung).
  const nameParts = tokensOf(p.name).flatMap((t) => t.parts);
  let inName: string | null = null;
  for (let i = 0; i < nameParts.length && !inName; i++)
    inName = BRAND_WORDS.match(nameParts, i)?.value ?? null;
  const written = (facts.brand || facts.make || "").trim();
  const writtenKey = written ? (firstBrand(written) ?? brandKey(written)) : "";
  const brand = writtenKey || inName || "";
  const brandName = brand ? cutText(BRANDS.get(brand)?.label ?? written, 40) : null;
  if (brand) tags.add(`brand:${brand}`);

  const guess = guessCategory({
    kind: p.kind,
    name: p.name,
    nameAm: p.name_am,
    shopCategory: p.category_name,
    shopName: p.shop_name,
    brand: brand || null,
    forWhom: whom.size === 1 ? [...whom][0] : null,
  });
  const category = p.find_category && CATEGORY_KEYS.includes(p.find_category) ? p.find_category : guess;
  if (whom.size === 0 && ["women", "men", "kids"].includes(category)) whom.add(category);
  tags.add(`cat:${category}`);
  // Women's and men's clothes are clothes too.
  if (category === "women" || category === "men") tags.add("cat:clothes");
  for (const w of whom) tags.add(`for:${w}`);

  // Colours and sizes of what can be bought now; of everything when all of it is sold out.
  const inStock = versions.some((v) => v.left > 0);
  const buyable = inStock ? versions.filter((v) => v.left > 0) : versions;
  const names = p.option_names ?? [];
  const nameColours = category === "food" || category === "books" ? [] : coloursIn(p.name);
  const factColours = coloursIn(facts.colour ?? facts.color ?? "");
  for (const v of buyable) {
    let colours: string[] = [];
    let size: string | null = null;
    (v.o ?? []).forEach((value, i) => {
      const option = names[i] ?? "";
      if (!value) return;
      const storage = storageKey(value);
      if (storage) tags.add(`storage:${storage}`);
      else if (isOption(option, "size", "ቁጥር", "መጠን", "ሳይዝ", "ልክ")) size = sizeKey(value);
      else if (isOption(option, "colo", "ቀለም")) colours = coloursIn(value);
      else if (colours.length === 0) colours = coloursIn(value);
    });
    if (colours.length === 0) colours = nameColours.length ? nameColours : factColours;
    for (const c of colours) tags.add(`colour:${c}`);
    if (size) {
      tags.add(`size:${size}`);
      for (const c of colours) tags.add(`both:${c}/${size}`);
    }
  }
  for (const c of names.some((n) => isOption(n, "colo", "ቀለም")) ? [] : nameColours) tags.add(`colour:${c}`);

  const condition = facts.condition ? firstIn(CONDITION_WORDS, facts.condition) : null;
  if (condition) tags.add(`cond:${condition}`);
  else if (/\b(?:used|second hand|ያገለገለ)\b/.test(cleanText(p.name))) tags.add("cond:used");
  const gearbox = facts.gearbox ? firstIn(GEARBOX_WORDS, facts.gearbox) : null;
  if (gearbox) tags.add(`gearbox:${gearbox}`);
  const fuel = facts.fuel ? firstIn(FUEL_WORDS, facts.fuel) : null;
  if (fuel) tags.add(`fuel:${fuel}`);
  const year = /\b(?:19|20)\d{2}\b/.exec(facts.year ?? "")?.[0];
  if (year) tags.add(`year:${year}`);
  const storage = /\b\d{1,4}\s?(?:gb|tb)\b/i.exec(`${p.name} ${facts.storage ?? ""}`)?.[0];
  const storageTag = storage ? storageKey(storage) : null;
  if (storageTag && ["phones", "computers"].includes(category)) tags.add(`storage:${storageTag}`);

  if (p.kind === "car_rental") tags.add("deal:rent");
  else if (p.kind === "cars") tags.add("deal:sale");
  else if (house) {
    tags.add(/rent/i.test(facts.for ?? "") || p.price_unit === "month" ? "deal:rent" : "deal:sale");
    const beds = /\d+/.exec(facts.bedrooms ?? "")?.[0] ?? /(\d+)[\s-]*(?:bed|br\b|መኝታ)/i.exec(p.name)?.[1];
    if (beds && Number(beds) > 0 && Number(beds) <= 20) tags.add(`beds:${Number(beds)}`);
    if (/^y/i.test(facts.furnished ?? "")) tags.add("furnished:yes");
    else if (/^n/i.test(facts.furnished ?? "")) tags.add("furnished:no");
  }
  const place = house ? areasIn(facts.place ?? "") : []; // a house is where it stands, not where its shop is
  for (const a of place.length ? place : areasIn([p.area, p.city].filter(Boolean).join(", ")))
    tags.add(`area:${a}`);

  // The words, most telling first.
  const doc = new Doc();
  doc.text(p.name, "A");
  doc.text(p.name_am, "A");
  const label = categoryOf(category);
  if (brand) doc.text(BRANDS.get(brand)?.label ?? written, "B");
  if (written && BRANDS.has(brand)) doc.text(written, "B");
  doc.text(facts.model, "B");
  if (label && category !== "other") {
    doc.text(label.label.en.replace(/&/g, " "), "B");
    doc.text(label.label.am, "B");
  }
  doc.text(p.category_name, "B");
  for (const w of whom) doc.text({ women: "women ሴት", men: "men ወንድ", kids: "kids ልጅ" }[w], "B");
  for (const w of p.find_words ?? []) doc.text(w, "B");
  for (const [key, value] of Object.entries(facts))
    if (!["brand", "make", "model"].includes(key)) doc.text(String(value ?? "").slice(0, 200), "C");
  if (facts.furnished && /^y/i.test(facts.furnished)) doc.text("furnished", "C");
  for (const value of new Set(versions.flatMap((v) => v.o ?? []))) doc.text(value, "C");
  for (const t of tags) {
    const area = t.startsWith("area:") ? AREAS.get(t.slice(5)) : null;
    if (area) doc.text(`${area.en} ${area.am}`, "D");
  }
  if (place.length === 0) {
    doc.text(p.city, "D");
    doc.text(p.area, "D");
  }
  // A kind the super admin added says something the lists here don't know ("Wedding halls").
  if (!KINDS_KNOWN.has(p.kind)) {
    doc.text(p.kind_en, "D");
    doc.text(p.kind_am, "D");
  }
  doc.text(p.description, "D", DESCRIPTION_WORDS);
  // The shop's name finds its items together with another word ("selam shoes"), never on its own:
  // a shop called Buna Bet doesn't make its tea coffee.
  for (const t of tokensOf(p.shop_name))
    for (const part of t.parts) for (const f of formsOf(part)) doc.tag(`shop:${f}`);
  for (const t of tags) doc.tag(t);
  // What is known about it at all, so "red shoes" can tell an item that isn't red from one whose
  // colour nobody wrote down.
  for (const group of ["colour", "size", "for", "area"])
    if ([...tags].some((t) => t.startsWith(`${group}:`))) doc.tag(`has:${group}`);

  const words = new Set<string>();
  const single = (text: string | null | undefined) => {
    for (const t of tokensOf(text ?? ""))
      for (const part of t.parts) {
        if (isNumber(part) || part.length < 2 || part.length > 40) continue;
        words.add(part);
        if (isAmharic(part)) for (const f of formsOf(part)) if (!isAmharic(f)) words.add(f);
      }
  };
  for (const t of [p.name, p.name_am, brandName, facts.model, p.category_name, ...(p.find_words ?? [])])
    single(t);
  for (const value of versions.flatMap((v) => v.o ?? [])) single(value);
  for (const b of [...beginnings(p.name), ...beginnings(p.name_am ?? "")]) if (b.length <= 60) words.add(b);

  const was = cheapest.was === null ? null : Number(cheapest.was);
  const since = versions.flatMap((v) => (v.was !== null && v.since ? [v.since] : [])).sort();
  return {
    product_id: p.id,
    shop_id: p.shop_id,
    doc: doc.toString(),
    words: [...words],
    name: cutText(cleanText(p.name), 160),
    category,
    brand: brandName,
    tags: [...tags],
    price_min: Math.min(...versions.map((v) => v.price)),
    price_max: Math.max(...versions.map((v) => v.price)),
    // As on the card: the cheapest version's own discount.
    sale_pct: was ? Math.floor(((was - cheapest.price) * 100) / was) : 0,
    discount_since: since[since.length - 1] ?? null,
    in_stock: inStock,
    has_photo: p.has_photo,
    published_at: p.published_at,
    shop_hash: p.shop_hash,
  };
}
type Row = NonNullable<ReturnType<typeof rowOf>>;

function firstBrand(text: string): string | null {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  return BRAND_WORDS.match(parts, 0)?.value ?? null;
}

// ── Writing them ─────────────────────────────────────────────

async function write(rows: Row[]) {
  if (rows.length === 0) return;
  const cols = sql.raw(
    "doc, words, name, category, brand, tags, price_min, price_max, sale_pct, discount_since, in_stock, has_photo, published_at, shop_hash, version",
  );
  const list = (prefix: string) =>
    sql.raw(
      "doc words name category brand tags price_min price_max sale_pct discount_since in_stock has_photo published_at shop_hash version"
        .split(" ")
        .map((c) => `${prefix}.${c}`)
        .join(", "),
    );
  // One text whatever the number of rows, in the order of their ids so two writers never lock each
  // other. A row that would come out the same is left alone.
  await db.execute(sql`
    insert into product_search (product_id, shop_id, ${cols})
    select r.product_id, r.shop_id, r.doc::tsvector, array(select jsonb_array_elements_text(r.words)), r.name,
      r.category, r.brand, array(select jsonb_array_elements_text(r.tags)), r.price_min, r.price_max, r.sale_pct,
      r.discount_since, r.in_stock, r.has_photo, r.published_at, r.shop_hash, ${FIND_VERSION}::int
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(product_id int, shop_id int, doc text,
      words jsonb, name text, category text, brand text, tags jsonb, price_min bigint, price_max bigint,
      sale_pct smallint, discount_since timestamptz, in_stock boolean, has_photo boolean,
      published_at timestamptz, shop_hash text)
    -- Gone for good since it was read (a shop wiped by Yene Store).
    where exists (select 1 from products p where p.shop_id = r.shop_id and p.id = r.product_id)
    order by r.product_id
    on conflict (product_id) do update set
      (${cols}) = row(${list("excluded")}), indexed_at = now()
      where (${list("product_search")}) is distinct from (${list("excluded")})`);
}

/** Reads these products and writes their rows; a product no longer shown loses its row. */
export async function indexProducts(ids: readonly number[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const some = [...new Set(ids.slice(i, i + CHUNK))];
    const rows: Row[] = [];
    for (const p of await load(some)) {
      try {
        const row = rowOf(p);
        if (row) rows.push(row);
      } catch (err) {
        // One odd product must not keep the others out of the search.
        log.error("search: a product could not be read", { id: p.id, err: String(err) });
      }
    }
    try {
      await write(rows);
    } catch (err) {
      if (rows.length < 2) throw err;
      // One odd row must not keep the others out: one by one, so only that one is missing.
      for (const row of rows)
        await write([row]).catch((e: unknown) =>
          log.error("search: a product could not be written", { id: row.product_id, err: String(e) }),
        );
    }
    const shown = new Set(rows.map((r) => r.product_id));
    const gone = some.filter((id) => !shown.has(id));
    if (gone.length) await db.execute(sql`delete from product_search where product_id in ${idList(gone)}`);
    written += rows.length;
  }
  return written;
}

/** After a save: buyers find the change at once. Never breaks the save; the sweep tries again. */
export async function reindex(...ids: (number | null | undefined)[]) {
  const real = ids.filter((id): id is number => typeof id === "number");
  if (real.length === 0) return;
  try {
    await indexProducts(real);
  } catch (err) {
    log.warn("search: not updated after a save", { ids: real.length, err: String(err) });
  }
}

// ── The sweep ────────────────────────────────────────────────

interface Turn {
  cursorAt: string | null;
  /** When everything was last checked (rows missing, old or left over). */
  checkedAt: string | null;
  popularAt: string | null;
  now: string;
}

/** One server copy at a time. A copy that stopped halfway loses its turn after a minute. */
async function takeTurn(): Promise<Turn | null> {
  const [row] = await db.execute<{ value: Turn; now: string }>(sql`
    insert into platform_settings (key, value) values (${SWEEP_KEY}, jsonb_build_object('at', now()))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('at', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'at')::timestamptz, 'epoch') < now() - interval '60 seconds'
    returning value, to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as now`);
  return row ? { ...row.value, now: row.now } : null;
}

/** Keeps the turn while there is work, or (with `patch`) ends it. */
async function keepTurn(patch?: Record<string, string>) {
  const value = patch ? { ...patch, at: null } : null;
  await db.execute(sql`
    update platform_settings set value = value || ${
      value ? sql`${JSON.stringify(value)}::jsonb` : sql`jsonb_build_object('at', now())`
    } where key = ${SWEEP_KEY}`);
}

const older = (at: string | null | undefined, now: string, minutes: number) =>
  !at || Date.parse(now) - Date.parse(at) > minutes * 60_000;

/** Returns how many products were read, or null when another copy has the turn. */
export async function findSweep(stop: () => boolean = () => false) {
  const turn = await takeTurn();
  if (!turn) return null;
  const since = turn.cursorAt
    ? sql`${turn.cursorAt}::timestamptz - make_interval(secs => ${LOOK_BACK_SECONDS})`
    : sql`'infinity'::timestamptz`;
  const changed = await db.execute<{ id: number }>(sql`
    select p.id from products p where p.updated_at > ${since}
    union
    select v.product_id from variant_stock vs join variants v on v.shop_id = vs.shop_id and v.id = vs.variant_id
      where vs.updated_at > ${since}
    union
    -- A shop's new name, kind or address is among its items' words.
    select ps.product_id from shops s join product_search ps on ps.shop_id = s.id
      where s.updated_at > ${since} and ps.shop_hash <> ${SHOP_HASH}`);
  const ids = new Set(changed.map((r) => r.id));
  const check = older(turn.checkedAt, turn.now, 10);
  if (check) {
    const behind = await db.execute<{ id: number }>(sql`
      select p.id from products p left join product_search ps on ps.product_id = p.id and ps.version = ${FIND_VERSION}
        where p.status = 'active' and ps.product_id is null
      union
      select ps.product_id from product_search ps join products p on p.id = ps.product_id where p.status <> 'active'`);
    for (const r of behind) ids.add(r.id);
  }
  const all = [...ids].sort((a, b) => a - b);
  let read = 0;
  for (let i = 0; i < all.length && !stop(); i += CHUNK) {
    const some = all.slice(i, i + CHUNK);
    try {
      await indexProducts(some);
    } catch (err) {
      log.warn("search: some products were not updated", { from: some[0], err: String(err) });
    }
    read += some.length;
    await keepTurn();
  }
  const done = read >= all.length;
  const popular = done && older(turn.popularAt, turn.now, 60);
  if (popular) await countPopular();
  // Stopped halfway: the cursor stays, so the next round starts over (a row that is right is not rewritten).
  await keepTurn(
    done
      ? {
          cursorAt: turn.now,
          ...(check ? { checkedAt: turn.now } : {}),
          ...(popular ? { popularAt: turn.now } : {}),
        }
      : {},
  );
  return read;
}

/**
 * How much buyers like each item, 0 to 1: sold in the last 30 days counts most, then opened. Once an
 * hour; only rows whose number moved are written.
 */
export async function countPopular() {
  await db.execute(sql`
    with sold as (
      select v.product_id, sum(oi.qty)::float as n from orders o
      join order_items oi on oi.shop_id = o.shop_id and oi.order_id = o.id
      join variants v on v.shop_id = oi.shop_id and v.id = oi.variant_id
      where o.created_at > now() - interval '30 days' and o.status <> 'cancelled' group by 1),
    opened as (
      select product_id, count(*)::float as n from interest_events
      where kind = 'view' and created_at > now() - interval '30 days' and product_id is not null group by 1),
    score as (
      select ps.product_id,
        round(least(1, ln(1 + coalesce(sold.n, 0) * 5 + coalesce(opened.n, 0)) / ln(300))::numeric, 2)::real as n
      from product_search ps
      left join sold on sold.product_id = ps.product_id
      left join opened on opened.product_id = ps.product_id)
    update product_search ps set popular = score.n from score
    where score.product_id = ps.product_id and ps.popular is distinct from score.n`);
}
