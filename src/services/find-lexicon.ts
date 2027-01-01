/**
 * The words the search knows (search round, 1 Jan 2027): every word open shops use for their items,
 * how each item's name begins, and the groups of words that mean the same. Kept in memory and read
 * again every few minutes, so a search never waits for them after the first.
 */
import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { searchSame, shops } from "../db/schema";
import { log } from "../lib/logger";
import {
  basesAmharic,
  consonantsOf,
  formsOf,
  isAmharic,
  isNumber,
  latinTyped,
  lettersApart,
  soundOf,
  stemLatin,
  tokensOf,
} from "../lib/find-text";
import { KNOWN_WORDS, type Lexicon } from "../lib/find-parse";
import { phraseKey } from "../lib/find-words";

const WORDS_TTL_MS = 5 * 60_000;
const SAME_TTL_MS = 30_000;
/** Single words are all kept; of the name beginnings, the most common ones. */
const MOST_ENTRIES = 120_000;

interface Entry {
  text: string;
  /** Items in open shops that have it. */
  items: number;
}
interface Misspelled extends Entry {
  sound: string;
  /** Which letters it has, for ruling most words out without comparing them. */
  letters: number;
}

export class Words {
  /** Words and name beginnings, in letter order. */
  readonly sorted: Entry[];
  private readonly byStem = new Map<string, number>();
  private readonly phrases = new Map<string, number>();
  private readonly latin: Misspelled[] = [];
  /** Amharic words by their letters without the vowels: ቦርሳ and ቦርሰ are one mistake apart. */
  private readonly amharic = new Map<string, Entry[]>();
  /** The words of open shops' names, in all their forms. */
  private readonly names = new Set<string>();

  constructor(entries: Entry[], shopNames: readonly string[] = []) {
    this.sorted = entries
      .filter((e) => !e.text.startsWith("~"))
      .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    const seen = new Set<string>();
    for (const e of entries) {
      // "~mar": a short Amharic word in Latin letters, kept apart from real words (find-text.ts).
      if (e.text.startsWith("~")) {
        this.byStem.set(e.text, (this.byStem.get(e.text) ?? 0) + e.items);
        continue;
      }
      if (e.text.includes(" ")) {
        this.phrases.set(e.text, e.items);
        continue;
      }
      seen.add(e.text);
      if (isAmharic(e.text)) {
        for (const b of basesAmharic(e.text)) this.byStem.set(b, (this.byStem.get(b) ?? 0) + e.items);
        const key = withoutVowels(e.text);
        this.amharic.set(key, [...(this.amharic.get(key) ?? []), e]);
      } else {
        const stem = stemLatin(e.text);
        this.byStem.set(stem, (this.byStem.get(stem) ?? 0) + e.items);
        this.latin.push({ ...e, sound: soundOf(e.text), letters: lettersIn(e.text) });
      }
    }
    for (const name of shopNames)
      for (const part of tokensOf(name).flatMap((t) => t.parts)) {
        for (const f of formsOf(part)) this.names.add(f);
        if (isAmharic(part) || isNumber(part) || part.length < 4 || seen.has(part)) continue;
        seen.add(part);
        this.latin.push({ text: part, items: 0, sound: soundOf(part), letters: lettersIn(part) });
      }
    // The fixed lists' own words (colours, categories, brands) are right too, even with no items yet.
    for (const w of KNOWN_WORDS)
      if (!isAmharic(w) && w.length >= 4 && !seen.has(w))
        this.latin.push({ text: w, items: 0, sound: soundOf(w), letters: lettersIn(w) });
  }

  items(word: string): number {
    if (word.startsWith("~")) return this.byStem.get(`~${stemLatin(word.slice(1))}`) ?? 0;
    if (!isAmharic(word)) return this.byStem.get(stemLatin(word)) ?? 0;
    return Math.max(0, ...basesAmharic(word).map((b) => this.byStem.get(b) ?? 0));
  }

  named(word: string): boolean {
    return formsOf(word).some((f) => this.names.has(f));
  }

  phraseItems(phrase: string): number {
    return this.phrases.get(phrase) ?? 0;
  }

  /** What a word nobody uses was probably meant to be, or null when nothing is close enough. */
  near(word: string, before: string | null): string | null {
    if (isNumber(word) || word.length < 3) return null;
    return isAmharic(word) ? this.nearAmharic(word) : this.nearLatin(word, before);
  }

  private nearAmharic(word: string): string | null {
    const list = basesAmharic(word).flatMap((b) => this.amharic.get(withoutVowels(b)) ?? []);
    return list.sort((a, b) => b.items - a.items)[0]?.text ?? null;
  }

  private nearLatin(word: string, before: string | null): string | null {
    // One letter for short words, two for long ones. Of three letters only a swap is a mistake
    // ("por" for "pro"); anything else is too often another word.
    const most = word.length >= 7 ? 2 : 1;
    const sorted = word.length === 3 ? [...word].sort().join("") : null;
    const sound = soundOf(word);
    const bones = consonantsOf(word);
    const letters = lettersIn(word);
    let best: string | null = null;
    let bestCost = Infinity;
    for (const c of this.latin) {
      if (Math.abs(c.text.length - word.length) > 2) continue;
      if (differing(letters, c.letters) > 4) continue;
      if (sorted && (c.text.length !== 3 || [...c.text].sort().join("") !== sorted)) continue;
      const apart = lettersApart(word, c.text, 2);
      const heard = lettersApart(sound, c.sound, 1);
      let cost: number;
      if (apart <= most) cost = apart;
      else if (heard === 0) cost = 1;
      // Amharic typed in Latin letters: same consonants, one vowel or two off (kemise, kamis, kemis).
      else if (apart <= 2 && word.length >= 5 && bones.length >= 3 && bones === consonantsOf(c.text))
        cost = 1.6;
      else continue;
      if (c.text[0] !== word[0] && c.sound[0] !== sound[0]) cost += 0.6;
      // A word many items have is likelier; one that follows the word before it in some name more so.
      cost -= Math.log10(1 + c.items) * 0.15;
      if (c.items === 0) cost += 0.3;
      if (before && this.follows(before, c.text)) cost -= 0.5;
      if (cost < bestCost) {
        bestCost = cost;
        best = c.text;
      }
    }
    return best;
  }

  private follows(before: string, word: string): boolean {
    const tail = `${before} ${word}`;
    if (this.phrases.has(tail)) return true;
    // "13 pro" inside "iphone 13 pro": any name beginning that ends so.
    return (this.tails ??= new Set(
      [...this.phrases.keys()].map((p) => p.split(" ").slice(-2).join(" ")),
    )).has(tail);
  }
  private tails?: Set<string>;

  /** Entries that start with `start`, the most used first. */
  starting(start: string, limit: number): Entry[] {
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.sorted[mid]!.text < start) low = mid + 1;
      else high = mid;
    }
    const found: Entry[] = [];
    for (let i = low; i < this.sorted.length && this.sorted[i]!.text.startsWith(start); i++) {
      const e = this.sorted[i]!;
      if (found.length < limit || e.items > found[found.length - 1]!.items) {
        found.push(e);
        found.sort((a, b) => b.items - a.items || a.text.length - b.text.length);
        if (found.length > limit) found.pop();
      }
    }
    return found;
  }

  /** Words that begin the way `start` sounds, the most used first: "sneek" → sneakers. */
  sounding(start: string, limit: number): Entry[] {
    const sound = soundOf(start);
    if (sound.length < 3) return [];
    return this.latin
      .filter((e) => e.items > 0 && e.sound.startsWith(sound))
      .sort((a, b) => b.items - a.items)
      .slice(0, limit);
  }
}

/** Which of a–z a word has, one bit each. */
function lettersIn(word: string): number {
  let bits = 0;
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i) - 97;
    if (c >= 0 && c < 26) bits |= 1 << c;
  }
  return bits;
}
function differing(a: number, b: number): number {
  let x = a ^ b;
  let n = 0;
  while (x) {
    x &= x - 1;
    n++;
  }
  return n;
}
const withoutVowels = (word: string) =>
  [...word].map((ch) => String.fromCharCode(ch.charCodeAt(0) & ~7)).join("");

// ── Words that mean the same ─────────────────────────────────

export class Same {
  private readonly groups: string[][];
  private readonly byKey = new Map<string, Set<number>>();
  private longest = 1;

  constructor(groups: readonly (readonly string[])[]) {
    this.groups = groups.map((g) => g.map((w) => w.trim()).filter(Boolean));
    this.groups.forEach((g, at) => {
      for (const w of g) this.add(phraseKey(w), at);
    });
    // How an Amharic word is typed in Latin letters finds its group too, unless that is a word of
    // its own in another group (ሐር is silk; ስልክ is also typed "silk").
    this.groups.forEach((g, at) => {
      for (const w of g) {
        const parts = partsOf(w);
        if (!parts.every(isAmharic)) continue;
        const key = parts.map((p) => stemLatin(latinTyped(p))).join(" ");
        if (key.length >= 4 && !this.byKey.has(key)) this.add(key, at);
      }
    });
  }

  private add(key: string, group: number) {
    if (!key) return;
    this.byKey.set(key, (this.byKey.get(key) ?? new Set()).add(group));
    this.longest = Math.max(this.longest, key.split(" ").length);
  }

  at(parts: readonly string[], at: number): { phrases: string[][]; length: number } | null {
    for (let n = Math.min(this.longest, parts.length - at); n > 0; n--) {
      const mine = parts.slice(at, at + n);
      let keys = [""];
      for (const p of mine) {
        const forms = isAmharic(p) ? basesAmharic(p) : [isNumber(p) ? p : stemLatin(p)];
        keys = keys.flatMap((k) => forms.map((f) => (k ? `${k} ${f}` : f))).slice(0, 64);
      }
      const found = new Set(keys.flatMap((k) => [...(this.byKey.get(k) ?? [])]));
      if (found.size === 0) continue;
      const own = new Set(keys);
      const phrases = [...found].flatMap((g) => this.groups[g]!).filter((w) => !own.has(phraseKey(w)));
      return { phrases: phrases.map(partsOf), length: n };
    }
    return null;
  }
}
const partsOf = (text: string) => tokensOf(text).flatMap((t) => t.parts);

// ── Kept in memory ───────────────────────────────────────────

let words: { at: number; value: Words } | null = null;
let same: { at: number; value: Same } | null = null;
let loading: Promise<Words> | null = null;

export function clearLexicon() {
  words = null;
  same = null;
  loading = null;
}
/** After staff change a group: seen at once here, and within SAME_TTL_MS on other copies. */
export function clearSame() {
  same = null;
}

async function readWords(): Promise<Words> {
  const rows = await db.execute<{ word: string; items: number }>(sql`
    select w.word, count(*)::int as items
    from product_search ps
    join shops s on s.id = ps.shop_id and s.status = 'open'
    cross join lateral unnest(ps.words) as w(word)
    group by w.word
    order by position(' ' in w.word) > 0, count(*) desc
    limit ${MOST_ENTRIES}`);
  const open = await db.select({ name: shops.name }).from(shops).where(eq(shops.status, "open"));
  return new Words(
    rows.map((r) => ({ text: r.word, items: r.items })),
    open.map((s) => s.name),
  );
}

/** The words open shops use. Old ones are used while newer ones load; only the first search waits. */
export async function shopWords(): Promise<Words> {
  if (words && Date.now() - words.at < WORDS_TTL_MS) return words.value;
  loading ??= readWords()
    .then((value) => {
      words = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      loading = null;
    });
  if (!words) return loading;
  loading.catch((err) => log.warn("search: words not refreshed", { err: String(err) }));
  return words.value;
}

async function sameWords(): Promise<Same> {
  if (same && Date.now() - same.at < SAME_TTL_MS) return same.value;
  const rows = await db.select({ words: searchSame.words }).from(searchSame).orderBy(asc(searchSame.id));
  same = { at: Date.now(), value: new Same(rows.map((r) => r.words)) };
  return same.value;
}

export async function lexicon(): Promise<Lexicon & { words: Words }> {
  const [w, s] = await Promise.all([shopWords(), sameWords()]);
  return {
    words: w,
    items: (word) => w.items(word),
    named: (word) => w.named(word),
    near: (word, before) => w.near(word, before),
    same: (parts, at) => s.at(parts, at),
  };
}
