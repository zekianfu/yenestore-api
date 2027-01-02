/**
 * Words for the search (1 Jan 2027). The same rules turn an item's text and a buyer's typed words
 * into search words, so they meet however each was written: capitals, accents, plurals, "256GB" or
 * "256 gb", ጫማዎች or ጫማ, ቦርሳ or "borsa".
 *
 * Nothing here knows what a word means (colours, categories, words that mean the same): that is
 * find-words.ts and the search_same table.
 */
import { latinFromAmharic } from "./latin";
import { normalizeSearch } from "./text";

const ETHIOPIC_RE = /[\u1200-\u135a]/;
export const isAmharic = (s: string) => ETHIOPIC_RE.test(s);
export const isNumber = (s: string) => /^\d+(?:\.\d+)?$/.test(s);

/** Lower case, one way to write each letter, and the small signs people type made into words. */
export function cleanText(input: string): string {
  return (
    // Neither half an emoji nor a zero byte can be written down, and one would stop all the others.
    normalizeSearch(input.replace(/\p{Cc}|\p{Surrogate}/gu, " "))
      // Accents (café → cafe) and the Amharic marks for a doubled letter.
      .normalize("NFD")
      .replace(/[\u0300-\u036f\u135d-\u135f]/g, "")
      .normalize("NFC")
      // men's → mens, levi's → levis.
      .replace(/(?<=\p{L})['’‘`´](?=\p{L})/gu, "")
      // 5,000 → 5000; 12,500,000 → 12500000.
      .replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1")
      // 55" → 55 inch; s23+ → s23 plus.
      .replace(/(\d)\s?(?:"|”|″|'')/g, "$1 inch ")
      .replace(/([a-z\d])\+(?=\s|$)/g, "$1 plus")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** One written word. Most have one part; "256gb" has two, "a54" too. */
export interface Token {
  /** As written (after cleanText), its parts joined. */
  text: string;
  parts: string[];
}

/**
 * Splits on everything that is not a letter or a number, and inside a word where letters meet
 * numbers or Amharic meets Latin ("ከ5000" → ከ, 5000). "1.5" stays one number.
 */
export function tokensOf(input: string): Token[] {
  const out: Token[] = [];
  for (const [run] of cleanText(input).matchAll(/[\p{L}\p{M}\p{N}]+(?:\.\p{N}+[\p{L}\p{M}\p{N}]*)*/gu)) {
    const parts = run.match(/\d+(?:\.\d+)?|[\u1200-\u137f]+|[^\d\u1200-\u137f.]+/g);
    if (parts) out.push({ text: parts.join(""), parts });
  }
  return out;
}

const IRREGULAR: Record<string, string> = {
  man: "men",
  woman: "women",
  scarves: "scarf",
  knives: "knife",
  shelves: "shelf",
  feet: "foot",
  mice: "mouse",
  teeth: "tooth",
  children: "child",
};

/**
 * One form for a Latin word and its plural: shoes → shoe, batteries → battery, dresses → dress,
 * hoodies and hoodie → hoody. Light on purpose: it only has to be the same for both, not a real word.
 * q is written k ("qemis" and "kemis" are the same Amharic word).
 */
export function stemLatin(word: string): string {
  let w = word.replace(/q(?!u)/g, "k");
  if (IRREGULAR[w]) return IRREGULAR[w];
  if (w === "mens" || w === "womens") return w.slice(0, -1);
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:ss|sh|ch|x|zz)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 5 && w.endsWith("toes")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  return w.length > 4 && w.endsWith("ie") ? `${w.slice(0, -2)}y` : w;
}

/** An Ethiopic letter in another of its forms (0 to 6: እ is form 5, ኦ is form 6). */
const inForm = (ch: string, form: number) => String.fromCharCode((ch.charCodeAt(0) & ~7) + form);
const formOf = (ch: string) => ch.charCodeAt(0) & 7;

/**
 * An Amharic word without its plural ending: ጫማዎች → ጫማ, ስልኮች → ስልክ, መኪኖች → መኪን and መኪና (either may
 * be the word, so both are returned).
 */
function singularAmharic(word: string): string[] {
  if (word.length >= 4 && word.endsWith("ዎች")) return [word.slice(0, -2)];
  if (word.length >= 3 && word.endsWith("ች")) {
    const last = word[word.length - 2]!;
    if (formOf(last) === 6) {
      const head = word.slice(0, -2);
      return [head + inForm(last, 5), head + inForm(last, 3)];
    }
  }
  return [word];
}

/** የ (of, for), ለ (for), በ (in), ከ (from) are written onto the next word: የሴቶች, በቦሌ. */
const PREFIX_RE = /^[የለበከ]/;

/** The base words of an Amharic word: itself, without the plural, and without a joined small word. */
export function basesAmharic(word: string): string[] {
  const bases = new Set<string>([word, ...singularAmharic(word)]);
  if (word.length >= 3 && PREFIX_RE.test(word)) {
    bases.add(word.slice(1));
    for (const s of singularAmharic(word.slice(1))) if (s.length >= 2) bases.add(s);
  }
  return [...bases];
}

/**
 * How people type an Amharic word on a Latin keyboard: ቦርሳ → borsa, ቀሚስ → kemis, ስልክ → silk (an i
 * is said after a first letter that has no vowel of its own).
 */
export function latinTyped(word: string): string {
  let out = "";
  const letters = [...word];
  letters.forEach((ch, i) => {
    const latin = latinFromAmharic(ch);
    out += latin;
    const next = letters[i + 1];
    if (i === 0 && next && formOf(ch) === 5 && isAmharic(next) && !/^[aeiou]/.test(latin)) {
      // Not before a letter that is itself a vowel (አ …).
      if (!/^[aeiou]/.test(latinFromAmharic(next))) out += "i";
    }
  });
  return out.replace(/q/g, "k");
}

/** Longer Latin spellings that are English words too: ስልክ, ሰዓት, ሻርፕ, ጨው, ሚስት. */
const LIKE_ENGLISH = new Set(["silk", "seat", "sharp", "chew", "mist"]);
/** Whether an Amharic word's Latin spelling may just as well be an English word. */
export const mayBeEnglish = (latin: string) => latin.length <= 3 || LIKE_ENGLISH.has(latin);

/**
 * The search words one part of a written word stands for. The first is the main one.
 * `latin` also gives the Latin spelling of Amharic words. Those that are too often another word
 * (ሴት = "set") are marked: "~mar" for ማር, looked for only when no item says "mar".
 */
export function formsOf(part: string, latin = true): string[] {
  if (isNumber(part)) return [part];
  if (!isAmharic(part)) return [stemLatin(part)];
  const bases = basesAmharic(part);
  if (!latin) return bases;
  const out = new Set(bases);
  for (const b of bases.filter((x) => x.length >= 2)) {
    const l = stemLatin(latinTyped(b));
    if (l.length >= 2) out.add(mayBeEnglish(l) ? `~${l}` : l);
  }
  return [...out];
}

/**
 * A word as it sounds, for finding what a misspelled one meant: ifone and iphone, sneekers and
 * sneakers, kemise and kemis come out the same or nearly.
 */
export function soundOf(word: string): string {
  return word
    .replace(/ph/g, "f")
    .replace(/ck|q/g, "k")
    .replace(/c(?!h)/g, "k")
    .replace(/ts/g, "s")
    .replace(/z/g, "s")
    .replace(/ea|ee|ie|y/g, "i")
    .replace(/oo|ou/g, "u")
    .replace(/(.)\1+/g, "$1")
    .replace(/(?<=.{3})e$/, "");
}

/** Only the consonants: Amharic typed in Latin letters varies mostly in its vowels (libs, lebs, libis). */
export const consonantsOf = (word: string) => soundOf(word).replace(/[aeiou]/g, "");

/**
 * How many letters apart two words are (a missing, extra or wrong letter, or two swapped, is one),
 * or `max + 1` as soon as it must be more than `max`.
 */
export function lettersApart(a: string, b: string, max: number): number {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, before[j - 2]! + 1);
      row.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    before = prev;
    prev = row;
  }
  return Math.min(prev[m]!, max + 1);
}

/** A word as the database's search types write it ('word'). Words never hold quotes, but be safe. */
export const lexeme = (word: string) => `'${word.replace(/['\\\s]+/g, " ").trim()}'`;
