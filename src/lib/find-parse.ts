/**
 * Reads what a buyer typed (1 Jan 2027): "white shoes under 5000" becomes the category Shoes, the
 * colour White and a top price, and the words that are left must be in the item. Typing mistakes
 * are fixed from the words shops really use, and the answer says so.
 *
 * Pure: the words shops use and the "same words" groups come in through a Lexicon, so this is
 * tested without a database. find.ts turns the result into a query.
 */
import type { Both } from "./say";
import {
  basesAmharic,
  formsOf,
  isAmharic,
  isNumber,
  lexeme,
  mayBeEnglish,
  stemLatin,
  tokensOf,
  cleanText,
} from "./find-text";
import {
  AREAS,
  AREA_WORDS,
  BRANDS,
  BRAND_WORDS,
  CATEGORY_NAMES,
  CATEGORY_WORDS,
  CHEAP_WORDS,
  CHOICES,
  COLOURS,
  COLOUR_WORDS,
  CONDITION_WORDS,
  DEAL_WORDS,
  DISCOUNT_WORDS,
  FOR_WORDS,
  FUEL_WORDS,
  GEARBOX_WORDS,
  KEEP_TOGETHER,
  NUMBER_WORDS,
  PARTS_OF,
  PhraseBook,
  SIZE_WORDS,
  SMALL_WORDS,
  SOFT_WORDS,
  SURE_SIZES,
  categoryIn,
  categoryOf,
  sizeKey,
  sizeLabel,
} from "./find-words";

/** The longest search read; the rest is ignored. */
export const MAX_QUERY = 80;
const MAX_PARTS = 14;

/** What the parser asks about the words shops use. */
export interface Lexicon {
  /** Items having this word (or its plural); 0 when none do. */
  items(word: string): number;
  /** A word of some shop's name: never taken for a mistake ("hana" is not "hand"). */
  named?(word: string): boolean;
  /** The words that look or sound like a misspelled one, best first. */
  near(word: string, before: string | null): string | null;
  /** The phrases that mean the same as the words starting at `at` (the longest match). */
  same(parts: readonly string[], at: number): { phrases: string[][]; length: number } | null;
}

/** With no shops and no groups: only the fixed words are known. */
export const EMPTY_LEXICON: Lexicon = { items: () => 0, near: () => null, same: () => null };

export type Group =
  | "cat"
  | "colour"
  | "size"
  | "for"
  | "cond"
  | "deal"
  | "area"
  | "beds"
  | "gearbox"
  | "fuel"
  | "sale"
  | "price";

/** A filter read from the words. `without` is the search without the words it came from. */
export interface ReadFilter {
  group: Group;
  key: string;
  label: Both;
  without: string;
}

/** One thing the item must have: any of these phrases, each a list of words with their forms. */
export interface Term {
  /** As typed (after fixing), for the closest-items rows. */
  typed: string;
  phrases: string[][][];
  /** The first phrases are the typed words themselves; the rest only mean the same. */
  own: number;
  /** When the words name a whole category: items in it count too. */
  cat?: string;
}

export interface Reading {
  /** The words used, after fixing typing mistakes. */
  text: string;
  fixed: { from: string; to: string } | null;
  terms: Term[];
  /** Words that only help the order ("original"). */
  soft: string[];
  filters: ReadFilter[];
  /** In santim. */
  price: { min: number | null; max: number | null } | null;
  /** "cheap": cheapest first, unless another order is chosen. */
  cheapest: boolean;
  /** What the words are about, when they say ("laptop bag" is a bag): items in it come first. */
  about: string | null;
  /** Small things sold for a bigger one (a phone case) go after the bigger one, unless asked for. */
  partsLast: string | null;
  /** The search without the words that became filters (the category's own words stay). */
  rest: string;
}

interface Part {
  text: string;
  /** The word as written it belongs to, and its place in it ("256gb" → 256, gb). */
  word: number;
  token: string;
  first: boolean;
  last: boolean;
}

const set = (s: string) => new Set(s.split("|").map((w) => cleanText(w)));
const UNDER = [
  "less than",
  "not more than",
  "no more than",
  "cheaper than",
  "up to",
  "upto",
  "under",
  "below",
  "within",
  "max",
  "maximum",
  "budget",
  "እስከ",
  "eske",
  "iske",
  "ከ በታች",
];
const OVER = [
  "more than",
  "not less than",
  "at least",
  "over",
  "above",
  "min",
  "minimum",
  "starting",
  "starting from",
];
const AFTER_UNDER = set("በታች|betach|max|maximum|ወይም በታች");
const AFTER_OVER = set("በላይ|belay|ጀምሮ|jemro");
const FROM = set("from|ከ|ke");
const TO = set("to|and|እስከ|eske|iske|till|until");
const THOUSAND = set("k|ሺ|ሺህ|ሽ|shi|shih|thousand");
const MILLION = set("m|mn|million|millions|ሚሊዮን|milion|mil");
const MONEY = set("birr|etb|br|ብር|bir");
const PRICE_BOOK = { under: new PhraseBook<true>(), over: new PhraseBook<true>() };
for (const w of UNDER) PRICE_BOOK.under.add(w, true);
for (const w of OVER) PRICE_BOOK.over.add(w, true);
const BEDROOM = set("bedroom|bedrooms|bed room|br|bdr|bdrm|መኝታ|መኝታዎች|megnita|megneta");
const WITH_AMHARIC = set("ባለ|bale");

/** Every single word the fixed lists know: never "fixed", and something to fix others to. */
export const KNOWN_WORDS: ReadonlySet<string> = (() => {
  const all = new Set<string>();
  const lists: string[] = [
    ...SMALL_WORDS,
    ...SOFT_WORDS,
    ...CHEAP_WORDS,
    ...SIZE_WORDS,
    ...Object.keys(NUMBER_WORDS).map(cleanText),
    ...[AFTER_UNDER, AFTER_OVER, FROM, TO, THOUSAND, MILLION, MONEY, BEDROOM, WITH_AMHARIC].flatMap((s) => [
      ...s,
    ]),
    ...UNDER,
    ...OVER,
    "between",
    "gb",
    "tb",
    "inch",
    "kg",
    "gram",
    "litre",
    "liter",
    "ml",
    "cm",
    "mm",
    "meter",
    "metre",
    "watt",
    "volt",
    "pcs",
    "set",
    "pair",
    "plus",
    "pro",
    "mini",
    "ultra",
    "max",
    "lite",
    "note",
  ];
  for (const book of [
    COLOUR_WORDS,
    FOR_WORDS,
    CONDITION_WORDS,
    DEAL_WORDS,
    DISCOUNT_WORDS,
    GEARBOX_WORDS,
    FUEL_WORDS,
    BRAND_WORDS,
    AREA_WORDS,
    CATEGORY_WORDS,
  ])
    lists.push(...book.keys());
  for (const l of lists) for (const w of l.split(" ")) if (w) all.add(isAmharic(w) ? w : stemLatin(w));
  return all;
})();

const known = (part: string, lex: Lexicon) => {
  if (isNumber(part)) return true;
  if (lex.items(part) > 0 || lex.named?.(part) || latinAmharic(part, lex)) return true;
  return isAmharic(part)
    ? basesAmharic(part).some((b) => KNOWN_WORDS.has(b))
    : KNOWN_WORDS.has(stemLatin(part));
};

/** The typed text as words, each split into parts. */
function partsOf(words: string[]): Part[] {
  const out: Part[] = [];
  words.forEach((w, word) => {
    for (const t of tokensOf(w)) {
      t.parts.forEach((text, i) =>
        out.push({ text, word, token: t.text, first: i === 0, last: i === t.parts.length - 1 }),
      );
    }
  });
  return out.slice(0, MAX_PARTS);
}

/** Signs that mean something in a search: "<5000", "3000-5000", "40-42". */
const signs = (q: string) =>
  q
    .replace(/[<≤]=?/g, " under ")
    .replace(/[>≥]=?/g, " over ")
    .replace(/(\d[kKmM]?)\s*[-–—]\s*(?=\d)/g, "$1 to ");

/** Fixes the words nobody uses; words some shop uses are never touched. */
function fixWords(words: string[], lex: Lexicon): { words: string[]; changed: boolean } {
  let changed = false;
  let before: string | null = null;
  const out = words.map((w) => {
    const tokens = tokensOf(w);
    let word = w;
    for (const t of tokens) {
      for (const p of t.parts) {
        if (!isNumber(p) && p.length >= 3 && !known(p, lex) && !splits(p, lex) && !lex.same([p], 0)) {
          const better = lex.near(p, before);
          if (better && better !== p) {
            // The word is rewritten in lower case: "Iphnoe" → "iphone".
            word = cleanText(word).replace(p, better);
            changed = true;
            before = better;
            continue;
          }
        }
        before = p;
      }
    }
    return word;
  });
  return { words: out, changed };
}

/** "airfryer" when shops write "air fryer": the two words, or null. */
function splits(word: string, lex: Lexicon): [string, string] | null {
  if (isAmharic(word) || word.length < 6) return null;
  let best: [string, string] | null = null;
  let most = 0;
  for (let i = 3; i <= word.length - 3; i++) {
    const a = word.slice(0, i);
    const b = word.slice(i);
    const n = Math.min(lex.items(a), lex.items(b));
    if (n > most) {
      most = n;
      best = [a, b];
    }
  }
  return best;
}

interface Money {
  santim: number;
  length: number;
  /** Written with birr, k or ሺ: surely a price. */
  sure: boolean;
}

/** An amount at `i`: 5000, 5k, 5 ሺ, 1.5m, 2 million, each with or without "birr". */
function moneyAt(p: Part[], i: number): Money | null {
  const at = p[i];
  if (!at || !isNumber(at.text)) return null;
  let value = Number(at.text);
  let n = 1;
  let sure = false;
  const unit = p[i + 1];
  // "k" and "m" only when written onto the number: "1.2 m" is a length. ሺ is always a thousand.
  const joined = unit && (!at.last || isAmharic(unit.text));
  if (unit && THOUSAND.has(unit.text) && (joined || unit.text.length > 1)) {
    value *= 1000;
    n++;
    sure = true;
  } else if (unit && MILLION.has(unit.text) && (joined || unit.text.length > 2)) {
    value *= 1_000_000;
    n++;
    sure = true;
  }
  if (p[i + n] && MONEY.has(p[i + n]!.text)) {
    n++;
    sure = true;
  }
  if (!Number.isFinite(value) || value > 1e10) return null;
  return { santim: Math.round(value * 100), length: n, sure };
}

interface PriceHit {
  min: number | null;
  max: number | null;
  length: number;
}

/** A price said in words at `i`. An amount alone is only a price when it says birr. */
function priceAt(p: Part[], texts: string[], i: number): PriceHit | null {
  const word = texts[i]!;
  /** Less than 10 birr is a size or a count, not a price ("under 5 years"). */
  const real = (m: Money | null) => (m && m.santim >= 1000 ? m : null);
  const range = (a: Money, at: number): PriceHit | null => {
    const b = TO.has(texts[at] ?? "") ? real(moneyAt(p, at + 1)) : null;
    if (!b) return null;
    // "3 to 5k", "3-5 ሺ": the first amount is in the same unit.
    const low = b.sure && !a.sure && a.santim < 100_000 && b.santim >= 100_000 ? a.santim * 1000 : a.santim;
    const min = Math.min(low, b.santim);
    return { min, max: Math.max(low, b.santim), length: at + 1 + b.length - i };
  };
  if (word === "between") {
    const a = moneyAt(p, i + 1);
    return a && range(a, i + 1 + a.length);
  }
  const under = PRICE_BOOK.under.match(texts, i);
  if (under) {
    const a = real(moneyAt(p, i + under.length));
    if (a) return { min: null, max: a.santim, length: under.length + a.length };
  }
  const over = PRICE_BOOK.over.match(texts, i);
  if (over) {
    const a = real(moneyAt(p, i + over.length));
    if (a) return { min: a.santim, max: null, length: over.length + a.length };
  }
  if (FROM.has(word)) {
    const first = moneyAt(p, i + 1);
    const a = real(first);
    if (first) {
      const r = range(first, i + 1 + first.length);
      if (r) return r;
    }
    if (a) {
      const next = texts[i + 1 + a.length] ?? "";
      if (AFTER_UNDER.has(next)) return { min: null, max: a.santim, length: 2 + a.length };
      if (AFTER_OVER.has(next)) return { min: a.santim, max: null, length: 2 + a.length };
      if (a.sure || a.santim >= 10_000) return { min: a.santim, max: null, length: 1 + a.length };
    }
    return null;
  }
  const first = moneyAt(p, i);
  if (!first) return null;
  const r = range(first, i + first.length);
  // "3000 to 5000", but not "40 to 42".
  if (r && (first.sure || r.max! >= 10_000)) return r;
  const a = real(first);
  if (!a) return null;
  const next = texts[i + a.length] ?? "";
  if (AFTER_UNDER.has(next)) return { min: null, max: a.santim, length: a.length + 1 };
  if (AFTER_OVER.has(next)) return { min: a.santim, max: null, length: a.length + 1 };
  // "5000 birr": up to that much. "5k" alone could be a watt or a size, so birr must be said.
  return MONEY.has(texts[i + a.length - 1] ?? "") ? { min: null, max: a.santim, length: a.length } : null;
}

/** "2 bedroom", "2br", "ባለ 2 መኝታ", "ባለ ሁለት መኝታ". */
function bedroomsAt(texts: string[], i: number): { beds: number; length: number } | null {
  const skip = WITH_AMHARIC.has(texts[i]!) ? 1 : 0;
  const t = texts[i + skip] ?? "";
  const n = isNumber(t) ? Number(t) : NUMBER_WORDS[t];
  if (n === undefined || n < 1 || n > 20 || !Number.isInteger(n)) return null;
  const next = texts[i + skip + 1] ?? "";
  if (BEDROOM.has(next)) {
    const room = ["ክፍል", "ክፍሎች", "kifl", "room"].includes(texts[i + skip + 2] ?? "");
    return { beds: n, length: skip + 2 + (room ? 1 : 0) };
  }
  if (next === "bed" && ["room", "rooms"].includes(texts[i + skip + 2] ?? ""))
    return { beds: n, length: skip + 3 };
  return null;
}

function sizeAt(
  p: Part[],
  texts: string[],
  i: number,
  shoes: boolean,
): { key: string; length: number } | null {
  const token = (at: number) => {
    // "2xl" is one written word of two parts.
    const part = p[at];
    if (!part) return null;
    const whole = part.first && !part.last && p[at + 1]?.last ? sizeKey(part.token) : null;
    if (whole) return { key: whole, length: 2 };
    const one = part.first && part.last ? sizeKey(part.text) : null;
    return one ? { key: one, length: 1 } : null;
  };
  if (SIZE_WORDS.has(texts[i]!)) {
    const s = token(i + 1);
    return s && { key: s.key, length: s.length + 1 };
  }
  const s = token(i);
  if (!s) return null;
  if (SIZE_WORDS.has(texts[i + s.length] ?? "") && !token(i + s.length + 1))
    return { key: s.key, length: s.length + 1 };
  if (SURE_SIZES[p[i]!.token] || (s.length === 2 && /xl$/.test(p[i]!.token))) return s;
  const n = Number(s.key);
  return shoes && n >= 16 && n <= 50 ? s : null;
}

const phraseOf = (words: string[]): string[][] => words.map((w) => formsOf(w));

/** Typed words. One no item has may be Amharic in Latin letters: "mar" is ማር (find-text.ts). */
const typedPhrase = (words: string[], lex: Lexicon): string[][] =>
  words.map((w) => (latinAmharic(w, lex) ? [...formsOf(w), `~${stemLatin(w)}`] : formsOf(w)));
const latinAmharic = (w: string, lex: Lexicon) =>
  !isAmharic(w) && !isNumber(w) && mayBeEnglish(w) && lex.items(w) === 0 && lex.items(`~${w}`) > 0;

/** The words of a term as written, joined, with their forms (and "256gb" both whole and split). */
function ownPhrases(p: Part[], lex: Lexicon): string[][][] {
  const texts = p.map((x) => x.text);
  const out = [typedPhrase(texts, lex)];
  if (p.length > 1 && p.every((x) => x.word === p[0]!.word)) out.push([[p.map((x) => x.text).join("")]]);
  if (p.length === 1) {
    const two = splits(texts[0]!, lex);
    if (two && lex.items(texts[0]!) === 0) out.push(phraseOf(two));
  }
  return out;
}

export function readSearch(
  query: string,
  lex: Lexicon = EMPTY_LEXICON,
  opts: { exact?: boolean } = {},
): Reading {
  const typed = signs(query.slice(0, MAX_QUERY)).split(/\s+/).filter(Boolean);
  const fixedWords = opts.exact ? { words: typed, changed: false } : fixWords(typed, lex);
  const words = fixedWords.words;
  const text = words.join(" ");
  const p = partsOf(words);
  const texts = p.map((x) => x.text);

  const used = new Map<number, number>(); // part → the filter it became
  const filters: (Omit<ReadFilter, "without"> & { from: number; length: number })[] = [];
  const terms: (Term & { from: number; length: number; nameOf?: string })[] = [];
  const soft: string[] = [];
  let price: PriceHit | null = null;
  let cheapest = false;
  let asksParts = false;
  let brandOf: string | null = null;

  const shoes = texts.some((_, i) => {
    const c = CATEGORY_WORDS.match(texts, i);
    return c?.value === "shoes";
  });
  const filter = (group: Group, key: string, label: Both, from: number, length: number) => {
    // The same kind of filter twice ("red or blue shoes"): both, either will do. Not two prices.
    if (filters.some((f) => f.group === group && f.key === key)) return length;
    for (let k = from; k < from + length; k++) used.set(k, filters.length);
    filters.push({ group, key, label, from, length });
    return length;
  };

  const small = (i: number) => SMALL_WORDS.has(texts[i]!) || (MONEY.has(texts[i]!) && p.length > 1);

  for (let i = 0; i < p.length;) {
    const t = texts[i]!;
    const keep = KEEP_TOGETHER.match(texts, i);
    if (keep && keep.length > 1) {
      for (let k = 0; k < keep.length; k++) addTerm(i + k, 1);
      i += keep.length;
      continue;
    }
    const money: PriceHit | null = price === null ? priceAt(p, texts, i) : null;
    if (money) {
      price = money;
      i += filter("price", "price", { en: "", am: "" }, i, money.length);
      continue;
    }
    const beds = bedroomsAt(texts, i);
    if (beds) {
      i += filter("beds", String(beds.beds), bedsLabel(beds.beds), i, beds.length);
      continue;
    }
    const size = sizeAt(p, texts, i, shoes);
    if (size) {
      i += filter(
        "size",
        size.key,
        { en: `Size ${sizeLabel(size.key)}`, am: `ቁጥር ${sizeLabel(size.key)}` },
        i,
        size.length,
      );
      continue;
    }
    // The longest phrase any list knows wins, so "new balance" is a brand and not something new.
    const hits = [
      { kind: "area" as const, hit: AREA_WORDS.match(texts, i) },
      { kind: "sale" as const, hit: DISCOUNT_WORDS.match(texts, i) },
      { kind: "deal" as const, hit: DEAL_WORDS.match(texts, i) },
      { kind: "cond" as const, hit: CONDITION_WORDS.match(texts, i) },
      { kind: "colour" as const, hit: COLOUR_WORDS.match(texts, i) },
      { kind: "for" as const, hit: FOR_WORDS.match(texts, i) },
      { kind: "name" as const, hit: CATEGORY_NAMES.match(texts, i) },
      { kind: "brand" as const, hit: BRAND_WORDS.match(texts, i) },
      { kind: "same" as const, hit: lex.same(texts, i) },
    ].filter((h) => h.hit);
    const longest = Math.max(0, ...hits.map((h) => h.hit!.length));
    const best = hits.find((h) => h.hit!.length === longest);
    if (best && best.kind !== "same" && best.kind !== "brand" && best.kind !== "name") {
      const value = (best.hit as { value: string | true }).value;
      const label =
        best.kind === "area"
          ? inArea(AREAS.get(String(value))!)
          : best.kind === "colour"
            ? COLOURS.get(String(value))!.label
            : best.kind === "sale"
              ? { en: "On sale", am: "በቅናሽ" }
              : CHOICES[best.kind]![String(value)]!;
      i += filter(best.kind, value === true ? "yes" : value, label, i, longest);
      continue;
    }
    // A word on its own: the "a" of "a54" is not a small word.
    const alone = p[i]!.first && p[i]!.last;
    if (!best && alone && small(i)) {
      i++;
      continue;
    }
    if (!best && alone && CHEAP_WORDS.has(t)) {
      cheapest = true;
      i++;
      continue;
    }
    if (!best && alone && SOFT_WORDS.has(isAmharic(t) ? t : stemLatin(t))) {
      soft.push(...formsOf(t));
      i++;
      continue;
    }
    if (best?.kind === "brand") brandOf ??= (best.hit as { value: string }).value;
    i += addTerm(
      i,
      longest || tokenLength(i),
      best?.kind === "name" ? (best.hit as { value: string }).value : undefined,
    );
  }

  /** A written word of more than one part is one term ("256gb", "a54"). */
  function tokenLength(i: number): number {
    if (!p[i]!.first) return 1;
    let n = 1;
    while (p[i + n] && p[i + n]!.word === p[i]!.word && !p[i + n]!.first) n++;
    return n;
  }

  function addTerm(i: number, length: number, name?: string): number {
    const mine = p.slice(i, i + length);
    const own = ownPhrases(mine, lex);
    const next = p[i + length];
    // "hand bag" when shops also write "handbag".
    if (length === 1 && next && next.first && !isNumber(next.text) && !isAmharic(next.text)) {
      const joined = mine[0]!.text + next.text;
      if (!isNumber(mine[0]!.text) && joined.length >= 6 && lex.items(joined) > 0)
        own.push([formsOf(joined)]);
    }
    const before = p[i - 1];
    if (
      length === 1 &&
      before &&
      before.last &&
      mine[0]!.first &&
      !isNumber(before.text) &&
      !isAmharic(mine[0]!.text)
    ) {
      const joined = before.text + mine[0]!.text;
      if (!isNumber(mine[0]!.text) && joined.length >= 6 && lex.items(joined) > 0)
        own.push([formsOf(joined)]);
    }
    const same = lex.same(texts, i);
    const more = same && same.length === length ? same.phrases.map(phraseOf) : [];
    const cat = CATEGORY_WORDS.match(texts, i);
    if (cat && cat.length === length && PARTS_OF[cat.value]) asksParts = true;
    terms.push({
      typed: mine.map((x) => x.text).join(" "),
      phrases: [...own, ...more],
      own: own.length,
      ...(name ? { cat: name, nameOf: name } : {}),
      from: i,
      length,
    });
    return length;
  }

  // "silk" is ስልክ on a Latin keyboard, but beside a dress or a scarf it is the cloth.
  for (const t of terms) {
    if (!t.nameOf || !ALSO_CLOTH.has(t.typed)) continue;
    const others = terms.filter((x) => x !== t).map((x) => x.typed);
    const about = categoryIn(others.join(" "));
    if (about && about !== "phones" && about !== "phone_parts") {
      delete t.nameOf;
      delete t.cat;
      t.phrases = t.phrases.map((ph) => ph.map((forms) => forms.filter((f) => !f.startsWith("~"))));
    } else t.phrases[0] = [[...new Set([...t.phrases[0]![0]!, `~${t.typed}`])]];
  }

  // Words that name a whole category become its filter when nothing else is asked for.
  const plain = terms.filter((t) => !t.nameOf);
  const names = [...new Set(terms.flatMap((t) => t.nameOf ?? []))];
  let category: string | null = null;
  if (plain.length === 0 && names.length === 1) {
    category = names[0]!;
    // "women's clothes", "kids": already said by who it is for.
    const first = terms[0]!;
    const last = terms[terms.length - 1]!;
    filters.unshift({
      group: "cat",
      key: category,
      label: categoryOf(category)!.label,
      from: first.from,
      length: last.from + last.length - first.from,
    });
  }

  const filterWords = new Set<number>();
  for (const f of filters)
    if (f.group !== "cat") for (let k = f.from; k < f.from + f.length; k++) filterWords.add(k);
  // Takes words out, and the small words left hanging: "bag in Bole" without Bole is "bag".
  const withoutParts = (gone: (part: number) => boolean) => {
    const left = words
      .map((w, at) => ({ w, parts: p.flatMap((x, k) => (x.word === at ? [k] : [])) }))
      .filter((x) => x.parts.length > 0 && !x.parts.some(gone));
    const real = left.map((x) => !x.parts.every((k) => small(k)));
    const first = real.indexOf(true);
    if (first < 0) return "";
    return left
      .filter((x, i) => {
        if (real[i]) return true;
        // A small word belongs to the one after it ("in Bole"): it goes when that goes, and never leads.
        return i > first && i < real.lastIndexOf(true) && !gone(Math.max(...x.parts) + 1);
      })
      .map((x) => x.w)
      .join(" ");
  };

  return {
    text,
    fixed: fixedWords.changed ? { from: typed.join(" "), to: text } : null,
    terms: terms.map(({ from: _f, length: _l, nameOf: _n, ...t }) => t),
    soft: [...new Set(soft)],
    filters: filters.map(({ from, length, ...f }) => ({
      ...f,
      without: withoutParts((k) => k >= from && k < from + length),
    })),
    price: price && { min: price.min, max: price.max },
    cheapest,
    about:
      category ??
      categoryIn(
        p
          .filter((_, k) => !filterWords.has(k))
          .map((x) => x.text)
          .join(" "),
      ),
    partsLast: asksParts ? null : phoneOrCar(category, brandOf, names),
    rest: withoutParts((k) => filterWords.has(k)),
  };
}

const ALSO_CLOTH = new Set(["silk"]);

/** Which bigger thing a search is about, so its small parts go after it: a phone, or a car. */
function phoneOrCar(category: string | null, brand: string | null, names: string[]): string | null {
  const PHONES = new Set([
    "apple",
    "samsung",
    "tecno",
    "infinix",
    "itel",
    "xiaomi",
    "huawei",
    "oppo",
    "vivo",
    "nokia",
    "realme",
    "googlepixel",
    "oneplus",
    "honor",
    "motorola",
  ]);
  const CARS = new Set([
    "toyota",
    "hyundai",
    "suzuki",
    "kia",
    "nissan",
    "volkswagen",
    "mercedesbenz",
    "bmw",
    "isuzu",
    "mitsubishi",
    "honda",
    "mazda",
    "lifan",
    "byd",
    "jetour",
  ]);
  if (category === "phones" || names.includes("phones") || (brand && PHONES.has(brand))) return "phone_parts";
  if (category === "cars" || names.includes("cars") || (brand && CARS.has(brand))) return "car_parts";
  return null;
}

export const bedsLabel = (n: number | string): Both =>
  Number(n) === 1 ? { en: "1 bedroom", am: "ባለ 1 መኝታ" } : { en: `${n} bedrooms`, am: `ባለ ${n} መኝታ` };
const inArea = (a: Both): Both => ({ en: a.en, am: a.am });

/** A brand's own name for a key ("nike" → "Nike"), when it is one the lists know. */
export const brandLabel = (key: string) => BRANDS.get(key)?.label ?? null;

// ── Into the database's own search language ──────────────────

const anyOf = (list: string[]) => (list.length === 1 ? list[0]! : `(${list.join(" | ")})`);

/** A phrase: its words next to each other, each in any of its forms. `weights` limits where. */
function phraseQuery(words: string[][], weights = ""): string {
  const w = (x: string) => lexeme(x) + (weights ? `:${weights}` : "");
  return words.length === 1
    ? anyOf(words[0]!.map(w))
    : `(${words.map((f) => anyOf(f.map(w))).join(" <-> ")})`;
}

/** An item must match this term. */
export function termQuery(t: Term): string {
  // "shoes" is not every item of a shop called Selam Shoes, nor socks "for running shoes": a whole
  // category's name must be in the item's name, its facts or its category.
  const list = t.phrases.map((ph) => phraseQuery(ph, t.cat ? "ABC" : ""));
  if (t.cat) list.push(lexeme(`cat:${t.cat}`));
  return anyOf([...new Set(list)]);
}

/**
 * The typed words in the shop's name ("selam" in "selam shoes"); null for words that only mean
 * something for an item. Helps only beside another word: see find.ts.
 */
export const shopQuery = (t: Term) =>
  anyOf([
    ...new Set(
      t.phrases
        .slice(0, t.own)
        .map((ph) => `(${ph.map((forms) => anyOf(forms.map((f) => lexeme(`shop:${f}`)))).join(" & ")})`),
    ),
  ]);

/** The typed words themselves, in the item's name (weight A) or brand and category (B). */
export const ownQuery = (t: Term, weights: string) =>
  anyOf([...new Set(t.phrases.slice(0, t.own).map((ph) => phraseQuery(ph, weights)))]);
