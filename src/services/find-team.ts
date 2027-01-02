/**
 * Search, for shop owners and Yene Store staff (search round, 1 Jan 2027; sheet 5):
 * - "What people search for": what buyers look for and few shops sell, and the words that led to this
 *   shop. A paid plan's feature, or free for every shop when the super admin says so.
 * - "Easy to find" on an item: its category, its name in Amharic, other words for it. Free.
 * - Staff: the searches themselves, which found nothing, and the words that mean the same.
 *
 * Numbers only. Nobody here, staff included, can see who searched, and owners only ever see words
 * searched by at least three people.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { db, type Conn } from "../db";
import { inShop, type ShopId } from "../db/scope";
import {
  auditLog,
  platformSettings,
  productPhotos,
  products,
  searchSame,
  shopKinds,
  shops,
} from "../db/schema";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { readSearch } from "../lib/find-parse";
import { cleanText, isAmharic, isNumber, lettersApart, soundOf, tokensOf } from "../lib/find-text";
import {
  BRAND_WORDS,
  CATEGORIES,
  CATEGORY_KEYS,
  categoryIn,
  categoryOf,
  COLOURS,
  COLOUR_WORDS,
  guessCategory,
  phraseKey,
} from "../lib/find-words";
import { log } from "../lib/logger";
import type { Both } from "../lib/say";
import { manageLink } from "../lib/start-param";
import { planAllowsSearchWords } from "./billing";
import { indexProducts } from "./find-index";
import { clearSame, lexicon } from "./find-lexicon";
import { addisDate, countedAs, HIDDEN_KEY, KEPT_LENGTH, topSearches, WAIT_STEPS } from "./find-stats";
import { queueMessage } from "./queue";

const WEEK = 7;
const MONTH = 30;
/** Fewer people than this could point at someone. */
const ENOUGH = 3;
/** "Few shops sell it": at most this many items were found. */
const FEW = 5;
const CLOTHES = ["clothes", "women", "men", "kids"];
const daysBack = (days: number) => addisDate(Date.now() - (days - 1) * 86_400_000);

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

// ── What people search for (owners) ──────────────────────────

export async function ownerSearches(shopId: ShopId) {
  if (!(await planAllowsSearchWords(shopId))) return { allowed: false as const };
  const since = daysBack(MONTH);
  const week = daysBack(WEEK);
  const [[kind], sells, [numbers], found] = await Promise.all([
    db.select({ type: shops.type }).from(shops).where(eq(shops.id, shopId)),
    db.execute<{ category: string }>(
      sql`select distinct category from product_search where shop_id = ${shopId} and category <> 'other'`,
    ),
    db.execute<{ searches: number; shown: number; opened: number }>(sql`
      select (select coalesce(sum(searches), 0)::int from search_totals where day >= ${week}::date) as searches,
        coalesce(sum(shown), 0)::int as shown, coalesce(sum(opened), 0)::int as opened
      from shop_search_days where shop_id = ${shopId} and day >= ${week}::date`),
    db.execute<{ words: string; opened: number }>(sql`
      select w.words, sum(w.opened)::int as opened from shop_search_words w
      where w.shop_id = ${shopId} and w.day >= ${since}::date
        and (select max(d.searches) from search_days d where d.words = w.words and d.day >= ${since}::date) >= ${ENOUGH}
        and not exists (select 1 from platform_settings ps where ps.key = ${HIDDEN_KEY} and ps.value ? w.words)
      group by w.words order by opened desc, w.words limit 8`),
  ]);
  // A general shop can sell anything; the others see what belongs beside what they sell already.
  const all = kind?.type === "general" || sells.length === 0;
  // Women's, men's and children's clothes are clothes: a shop with one may well sell the others.
  const near = new Set(sells.map((s) => s.category));
  if (CLOTHES.some((c) => near.has(c))) CLOTHES.forEach((c) => near.add(c));
  const top = await topSearches({
    days: MONTH,
    limit: 30,
    atLeast: ENOUGH,
    itemsAtMost: FEW,
    ...(all ? {} : { categories: [...near] }),
  });
  // "white shoes under 5000" says what someone can pay, not what to sell.
  const lex = await lexicon();
  const wanted = top
    .filter((x) => !readSearch(x.words, lex).filters.some((f) => f.group === "price"))
    .slice(0, 10);
  return {
    allowed: true as const,
    searches: numbers?.searches ?? 0,
    shown: numbers?.shown ?? 0,
    opened: numbers?.opened ?? 0,
    wanted: wanted.map((w) => ({ words: w.words, searches: w.searches, items: w.items })),
    found: found.map((f) => ({ words: f.words, opened: f.opened })),
  };
}

// ── Easy to find (one item) ──────────────────────────────────

/** Things people choose by colour. */
const BY_COLOUR = new Set(["phones", "clothes", "women", "men", "kids", "shoes", "bags", "cars"]);
const MAX_WORDS = 12;
const WORD_LENGTH = 40;

/** How a describing word is said before another in Amharic: a leather bag is የቆዳ ቦርሳ. */
const BEFORE: Record<string, string> = {
  leather: "የቆዳ",
  school: "የትምህርት ቤት",
  women: "የሴት",
  men: "የወንድ",
  kid: "የልጆች",
  baby: "የሕፃን",
  phone: "የስልክ",
  car: "የመኪና",
  kitchen: "የኩሽና",
};

/** A name in Amharic from words we know, or null: a half-translated name helps nobody. A draft for the owner. */
export function amharicName(name: string, groups: readonly (readonly string[])[]): string | null {
  const known = new Map<string, string>();
  for (const g of groups) {
    const am = g.find((w) => isAmharic(w));
    if (am) for (const w of g) if (!isAmharic(w) && !known.has(phraseKey(w))) known.set(phraseKey(w), am);
  }
  const parts = tokensOf(name).flatMap((t) => t.parts);
  if (parts.length === 0 || parts.length > 8 || parts.some(isAmharic)) return null;
  const out: string[] = [];
  let said = false;
  for (let i = 0; i < parts.length;) {
    const brand = BRAND_WORDS.match(parts, i);
    if (brand) {
      out.push(...parts.slice(i, i + brand.length));
      i += brand.length;
      continue;
    }
    if (isNumber(parts[i]!)) {
      out.push(parts[i++]!);
      continue;
    }
    let hit: { am: string; length: number } | null = null;
    for (let n = Math.min(3, parts.length - i); n > 0 && !hit; n--) {
      const key = phraseKey(parts.slice(i, i + n).join(" "));
      const am = (n === 1 && i + 1 < parts.length ? BEFORE[key] : undefined) ?? known.get(key);
      if (am) hit = { am, length: n };
    }
    const colour = hit ? null : COLOUR_WORDS.match(parts, i);
    if (colour) hit = { am: COLOURS.get(colour.value)!.label.am, length: colour.length };
    if (!hit) return null;
    out.push(hit.am);
    said = true;
    i += hit.length;
  }
  return said ? out.join(" ") : null;
}

const groupsOf = async (conn: Conn = db) =>
  (await conn.select({ words: searchSame.words }).from(searchSame).orderBy(asc(searchSame.id))).map(
    (g) => g.words,
  );

async function itemOf(shopId: ShopId, publicId: string, conn: Conn = db) {
  const [p] = await conn
    .select({
      id: products.id,
      name: products.name,
      facts: products.facts,
      optionNames: products.optionNames,
      status: products.status,
      findCategory: products.findCategory,
      nameAm: products.nameAm,
      findWords: products.findWords,
      kind: shops.type,
      fields: shopKinds.fields,
      shopName: shops.name,
      shopCategory: sql<
        string | null
      >`(select c.name from categories c where c.shop_id = ${products.shopId} and c.id = ${products.categoryId})`,
      photo: sql<boolean>`exists (select 1 from ${productPhotos} where ${productPhotos.shopId} = ${products.shopId} and ${productPhotos.productId} = ${products.id})`,
      tags: sql<
        string[] | null
      >`(select ps.tags from product_search ps where ps.product_id = ${products.id})`,
      brand: sql<
        string | null
      >`(select ps.brand from product_search ps where ps.product_id = ${products.id})`,
    })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .innerJoin(shopKinds, eq(shopKinds.key, shops.type))
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), isNull(products.deletedAt)));
  if (!p) throw new ApiError(404, "not_found", "Product not found.");
  return p;
}

export async function easyToFind(shopId: ShopId, publicId: string) {
  const [p, groups] = await Promise.all([itemOf(shopId, publicId), groupsOf()]);
  const guessed = guessCategory({
    kind: p.kind,
    name: p.name,
    nameAm: p.nameAm,
    shopCategory: p.shopCategory,
    shopName: p.shopName,
  });
  // What it was given when it was last made findable; the guess for one never shown.
  const given = p.tags?.find((t) => t.startsWith("cat:"))?.slice(4) ?? guessed;
  const chosen = p.findCategory && CATEGORY_KEYS.includes(p.findCategory) ? p.findCategory : null;
  const category = chosen ?? given;
  const brandFact = (p.facts?.brand || p.facts?.make || "").trim();
  const asksBrand = ["phones", "shoes", "computers", "cars"].includes(category);
  const colour =
    p.tags?.some((t) => t.startsWith("colour:")) ||
    tokensOf([p.name, p.facts?.colour ?? "", ...(p.optionNames ?? [])].join(" ")).some((t) =>
      COLOUR_WORDS.match(t.parts, 0),
    );

  // The words that find it already: its own, its category's, and those that mean the same.
  const own = new Set((p.findWords ?? []).map(phraseKey));
  const auto: string[] = [];
  const seen = new Set<string>(own);
  const add = (w: string | null | undefined) => {
    const text = cleanText(w ?? "");
    const key = phraseKey(text);
    if (text.length < 2 || isNumber(text) || seen.has(key) || auto.length >= 14) return;
    seen.add(key);
    auto.push(text);
  };
  const nameWords = tokensOf(p.name).map((t) => t.text);
  nameWords.forEach(add);
  add(brandFact || p.brand);
  const label = category === "other" ? null : categoryOf(category);
  const keys = new Set([...nameWords, ...(label ? [label.label.en] : [])].map(phraseKey));
  for (const g of groups) if (g.some((w) => keys.has(phraseKey(w)))) g.forEach(add);
  add(label?.label.en);
  add(label?.label.am);

  return {
    shown: p.status === "active",
    photo: p.photo,
    category: { key: category, label: categoryOf(category)?.label ?? null, chosen: chosen !== null },
    categories: CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
    brand: brandFact || p.brand || null,
    /** Worth asking for: this kind of item is often searched by its maker. */
    asksBrand: asksBrand && !brandFact && !p.brand,
    asksColour: BY_COLOUR.has(category) && !colour,
    nameAm: p.nameAm,
    nameAmIdea:
      p.nameAm || tokensOf(p.name).some((t) => t.parts.some(isAmharic)) ? null : amharicName(p.name, groups),
    /** Its name is in Amharic already. */
    amharic: isAmharic(p.name),
    words: p.findWords ?? [],
    auto,
  };
}

function tidyWords(raw: readonly string[], most: number, field: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of raw) {
    const text = w.replace(/\s+/g, " ").trim();
    const key = phraseKey(text);
    if (!text || !key || seen.has(key)) continue;
    if (text.length > WORD_LENGTH) throw invalid(field, "A word can have up to 40 letters.");
    seen.add(key);
    out.push(text);
  }
  if (out.length > most) throw invalid(field, `Up to ${most} words.`);
  return out;
}

export async function saveEasyToFind(
  shopId: ShopId,
  actorId: number,
  publicId: string,
  input: { category?: string | null; nameAm?: string | null; words?: string[] },
) {
  const set: Partial<typeof products.$inferInsert> = {};
  if (input.category !== undefined) {
    if (input.category !== null && !CATEGORY_KEYS.includes(input.category))
      throw invalid("category", "Choose a category from the list.");
    set.findCategory = input.category;
  }
  if (input.nameAm !== undefined) {
    const name = input.nameAm?.replace(/\s+/g, " ").trim() || null;
    if (name && !isAmharic(name)) throw invalid("nameAm", "Write the name in Amharic letters.");
    set.nameAm = name;
  }
  if (input.words !== undefined) set.findWords = tidyWords(input.words, MAX_WORDS, "words");
  const p = await itemOf(shopId, publicId);
  if (Object.keys(set).length) {
    // Not a new version of the product: someone editing its price elsewhere isn't sent back.
    await db.transaction(async (tx) => {
      await tx
        .update(products)
        .set(set)
        .where(inShop(products.shopId, shopId, eq(products.id, p.id), isNull(products.deletedAt)));
      await tx.insert(auditLog).values({
        actorUserId: actorId,
        shopId,
        action: "product.find",
        target: `product:${publicId}`,
        data: { ...set },
      });
    });
    try {
      await indexProducts([p.id]);
    } catch (err) {
      log.warn("search: not updated after Easy to find", { err: String(err) });
      // The sweep picks up what changed since it last looked.
      await db
        .update(products)
        .set({ updatedAt: sql`now()` })
        .where(inShop(products.shopId, shopId, eq(products.id, p.id)));
    }
  }
  return easyToFind(shopId, publicId);
}

// ── Searches (staff) ─────────────────────────────────────────

/** The usual wait, in milliseconds: half of all answers were at least this quick. */
function usualWait(waits: number[]): number | null {
  const all = waits.reduce((a, b) => a + b, 0);
  let sum = 0;
  for (const [i, n] of waits.entries()) {
    sum += n;
    if (all > 0 && sum * 2 >= all) return WAIT_STEPS[i] ?? WAIT_STEPS.at(-1)! * 2;
  }
  return null;
}

/** What a search that found nothing may have meant, among words shops do have. */
function meant(
  words: string,
  lex: Awaited<ReturnType<typeof lexicon>>,
  groups: readonly (readonly string[])[],
): string | null {
  const fixed = readSearch(words, lex).fixed;
  if (fixed) return fixed.to;
  const sound = soundOf(cleanText(words).replace(/ /g, ""));
  if (sound.length < 4 || isAmharic(words)) return null;
  for (const g of groups)
    for (const w of g) {
      if (isAmharic(w)) continue;
      const other = soundOf(cleanText(w).replace(/ /g, ""));
      if (other.length >= 4 && lettersApart(sound, other, 1) <= 1 && phraseKey(w) !== phraseKey(words))
        return w;
    }
  return null;
}

export async function staffSearches(nothing: boolean) {
  const week = daysBack(WEEK);
  const [totals, rows, hidden, groups, lex] = await Promise.all([
    db.execute<{ searches: number; found: number; waits: number[] }>(
      sql`select searches, found, waits from search_totals where day >= ${week}::date`,
    ),
    topSearches({
      days: nothing ? MONTH : WEEK,
      limit: 60,
      withHidden: true,
      ...(nothing ? { nothing } : {}),
    }),
    hiddenWords(),
    groupsOf(),
    lexicon(),
  ]);
  const searches = totals.reduce((n, t) => n + t.searches, 0);
  const found = totals.reduce((n, t) => n + t.found, 0);
  const told = nothing
    ? new Set(
        (
          await db
            .select({ target: auditLog.target })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.action, "search.tell"),
                sql`${auditLog.createdAt} > now() - interval '30 days'`,
              ),
            )
        ).map((r) => r.target),
      )
    : new Set<string>();
  const hide = new Set(hidden);
  return {
    week: {
      searches,
      foundPct: searches ? Math.round((found / searches) * 100) : null,
      waitMs: usualWait(
        WAIT_STEPS.concat(0).map((_, i) => totals.reduce((n, t) => n + (t.waits[i] ?? 0), 0)),
      ),
    },
    rows: rows.map((r) => ({
      words: r.words,
      searches: r.searches,
      items: r.items,
      category: r.category ?? categoryIn(r.words),
      meant: nothing ? meant(r.words, lex, groups) : null,
      told: told.has(`words:${r.words}`),
      hidden: hide.has(r.words),
    })),
    categories: CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
  };
}

async function hiddenWords(conn: Conn = db): Promise<string[]> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, HIDDEN_KEY));
  return Array.isArray(row?.value) ? (row.value as string[]) : [];
}

/** Rude words, or somebody's name: never shown to owners or as Popular. */
export async function hideSearch(actorId: number, raw: string, hidden: boolean) {
  const words = countedAs(raw);
  if (!words) throw invalid("words", "Choose a search.");
  await db.transaction(async (tx) => {
    await tx
      .insert(platformSettings)
      .values({ key: HIDDEN_KEY, value: [] })
      .onConflictDoNothing({ target: platformSettings.key });
    await tx.select().from(platformSettings).where(eq(platformSettings.key, HIDDEN_KEY)).for("update");
    const next = new Set(await hiddenWords(tx));
    if (hidden) next.add(words);
    else next.delete(words);
    if (next.size > 2000) throw new ApiError(409, "conflict", "The list of hidden searches is full.");
    await tx
      .update(platformSettings)
      .set({ value: [...next], updatedBy: actorId, updatedAt: sql`now()` })
      .where(eq(platformSettings.key, HIDDEN_KEY));
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: hidden ? "search.hide" : "search.show",
      target: `words:${words}`,
    });
  });
}

/**
 * Tells the owners of open shops that sell this category what people look for and no shop has. With
 * `send` off it only says how many shops that would be.
 */
export async function tellShops(actorId: number, input: { words: string; category: string; send: boolean }) {
  const words = countedAs(input.words);
  if (!CATEGORY_KEYS.includes(input.category)) throw invalid("category", "Choose a category from the list.");
  // Only a search people really made, often enough: staff can't put other words in shops' chats here.
  const [n] = await db.execute<{ searches: number }>(sql`
    select coalesce(sum(searches), 0)::int as searches from search_days
    where words = ${words} and day >= ${daysBack(MONTH)}::date`);
  if (!n || n.searches < ENOUGH)
    throw new ApiError(409, "conflict", "Too few people searched for this to tell shops about it.");
  const to = await db.execute<{ id: number; code: string; user_id: string }>(sql`
    select s.id, s.code, m.user_id from shops s
    join shop_members m on m.shop_id = s.id and m.role = 'owner'
    where s.status = 'open'
      and exists (select 1 from product_search ps where ps.shop_id = s.id and ps.category = ${input.category})
    order by s.id`);
  const count = new Set(to.map((t) => t.id)).size;
  if (!input.send || count === 0) return { shops: count, sent: false };
  const text: Both = {
    en: `People are searching Yene Store for “${words}”: ${n.searches} searches in the last 30 days, and no shop has it yet.\n\nDo you sell it? Add it to your shop and they will find you.`,
    am: `ሰዎች በየኔ ስቶር “${words}” እየፈለጉ ነው፦ ባለፉት 30 ቀናት ${n.searches} ፍለጋዎች፤ እስካሁን ያለው ሱቅ የለም።\n\nይሸጣሉ? ወደ ሱቅዎ ያክሉት፣ ያገኙዎታል።`,
  };
  await db.transaction(async (tx) => {
    for (const t of to)
      await queueMessage(tx, {
        chatId: Number(t.user_id),
        text,
        // Once per search and shop, however often staff tap it.
        dedupeKey: `wanted:${words}:${t.id}:${t.user_id}`,
        buttons: [
          [
            {
              text: { en: "Open my shop", am: "ሱቄን ክፈት" },
              url: manageLink(env.TELEGRAM_BOT_USERNAME, t.code),
            },
          ],
        ],
      });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "search.tell",
      target: `words:${words}`,
      data: { category: input.category, shops: count },
    });
  });
  return { shops: count, sent: true };
}

// ── Words that mean the same (staff) ─────────────────────────

const MOST_SAME = 30;

export async function sameGroups(q = "") {
  const rows = await db
    .select({ id: searchSame.id, words: searchSame.words })
    .from(searchSame)
    .orderBy(sql`${searchSame.updatedAt} desc`, asc(searchSame.id));
  const key = cleanText(q);
  return key ? rows.filter((g) => g.words.some((w) => cleanText(w).includes(key))) : rows;
}

/** One change at a time, so two people never write over each other's words. */
const lockSame = (tx: Conn) => tx.execute(sql`lock table search_same in share row exclusive mode`);

function groupWords(raw: readonly string[]): string[] {
  const words = tidyWords(raw, MOST_SAME, "words");
  if (words.length < 2) throw invalid("words", "A group needs at least two words.");
  return words;
}

export async function saveSame(actorId: number, id: number | null, raw: string[]) {
  const words = groupWords(raw);
  const saved = await db.transaction(async (tx) => {
    await lockSame(tx);
    const values = { words, updatedBy: actorId, updatedAt: sql`now()` };
    const [row] =
      id === null
        ? await tx.insert(searchSame).values(values).returning()
        : await tx.update(searchSame).set(values).where(eq(searchSame.id, id)).returning();
    if (!row) throw new ApiError(404, "not_found", "This group is gone.");
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: id === null ? "search.same_add" : "search.same_change",
      target: `same:${row.id}`,
      data: { words },
    });
    return row;
  });
  clearSame();
  return { id: saved.id, words: saved.words };
}

export async function dropSame(actorId: number, id: number) {
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(searchSame).where(eq(searchSame.id, id)).returning();
    if (!row) throw new ApiError(404, "not_found", "This group is gone.");
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "search.same_delete",
      target: `same:${id}`,
      data: { words: row.words },
    });
  });
  clearSame();
}

/** "air frayer" is the same as "air fryer": into that word's group, or a new one. */
export async function sameAs(actorId: number, rawWords: string, rawAs: string) {
  const [words, as] = [rawWords, rawAs].map((w) => w.replace(/\s+/g, " ").trim());
  if (!words || !as) throw invalid("as", "Write the word shops use.");
  if (phraseKey(words) === phraseKey(as)) throw invalid("as", "Those are the same word already.");
  const saved = await db.transaction(async (tx) => {
    await lockSame(tx);
    const rows = await tx.select().from(searchSame).orderBy(asc(searchSame.id));
    const key = phraseKey(as);
    const group = rows.find((g) => g.words.some((w) => phraseKey(w) === key));
    if (group?.words.some((w) => phraseKey(w) === phraseKey(words))) return group;
    const next = groupWords(group ? [...group.words, words] : [as, words]);
    const values = { words: next, updatedBy: actorId, updatedAt: sql`now()` };
    const [row] = group
      ? await tx.update(searchSame).set(values).where(eq(searchSame.id, group.id)).returning()
      : await tx.insert(searchSame).values(values).returning();
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: group ? "search.same_change" : "search.same_add",
      target: `same:${row!.id}`,
      data: { added: words.slice(0, KEPT_LENGTH), as },
    });
    return row!;
  });
  clearSame();
  return { id: saved.id, words: saved.words };
}
