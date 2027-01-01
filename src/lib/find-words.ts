/**
 * What words mean to the search: colours, sizes, who it is for, condition, brands, areas and Yene
 * Store's own item categories, each in English and Amharic. Used twice: to read an item (its
 * filters and category) and to read what a buyer typed ("white shoes under 5000").
 *
 * Words that simply mean the same (phone = ስልክ) are not here: staff edit those (search_same).
 *
 * The Amharic is a draft and needs a native speaker's read.
 */
import type { Both } from "./say";
import { basesAmharic, cleanText, isAmharic, isNumber, stemLatin, tokensOf } from "./find-text";

// ── Looking up words and short phrases ───────────────────────

/** One word in the form lists are kept in. Amharic stays as written; its bases are tried in turn. */
const keyOf = (part: string) => (isAmharic(part) || isNumber(part) ? part : stemLatin(part));

/** The words of a phrase as one lookup key: "Running shoes" → "running shoe". */
export const phraseKey = (phrase: string) =>
  tokensOf(phrase)
    .flatMap((t) => t.parts)
    .map(keyOf)
    .join(" ");

/** Words and phrases of up to `longest` parts, each pointing at a value. */
export class PhraseBook<T> {
  private readonly map = new Map<string, T>();
  longest = 1;

  add(phrase: string, value: T) {
    const key = phraseKey(phrase);
    if (!key || this.map.has(key)) return;
    this.map.set(key, value);
    this.longest = Math.max(this.longest, key.split(" ").length);
  }

  get(key: string): T | undefined {
    return this.map.get(key);
  }

  keys(): Iterable<string> {
    return this.map.keys();
  }

  /** The longest phrase starting at `at`, trying the base forms of each Amharic word. */
  match(parts: readonly string[], at: number): { value: T; length: number } | null {
    for (let n = Math.min(this.longest, parts.length - at); n > 0; n--) {
      for (const key of keysOf(parts.slice(at, at + n))) {
        const value = this.map.get(key);
        if (value !== undefined) return { value, length: n };
      }
    }
    return null;
  }
}

/** Every key some parts could have: one for Latin words, a few for Amharic (with and without የ …). */
function keysOf(parts: readonly string[]): string[] {
  let keys = [""];
  for (const p of parts) {
    const forms = isAmharic(p) ? basesAmharic(p) : [keyOf(p)];
    keys = keys.flatMap((k) => forms.map((f) => (k ? `${k} ${f}` : f)));
    if (keys.length > 64) break;
  }
  return keys;
}

const words = (s: string) => s.split(",").map((w) => w.trim());

// ── Small words ──────────────────────────────────────────────

/** Words that say nothing about the item. */
export const SMALL_WORDS = new Set(
  (
    "a an the for in on at of to from with and or by is are it this that me my i we you your want need " +
    "needed looking look find search buy buying price prices cost how much please near nearby shop shops " +
    "store stores online yene item items product products some any all where can get have has there new? " +
    // የ, ለ and እፈልጋለሁ on a Latin keyboard.
    "ye le efelgalehu efeligalehu ifelgalew " +
    "ለ በ ከ የ እና ወይም ነው እፈልጋለሁ እፈልጋለው ፈልጌ ነበር ዋጋ ዋጋው ስንት መግዛት ልግዛ ሱቅ ሱቆች ዕቃ ዕቃዎች እቃ እቃዎች አለ አላችሁ አለ? አካባቢ"
  )
    .split(" ")
    .filter((w) => !w.endsWith("?"))
    .map((w) => cleanText(w)),
);

/** Praise: helps the order of results, never hides an item that lacks the word. */
export const SOFT_WORDS = new Set(
  (
    "original orginal genuine authentic quality good best nice beautiful latest modern top great fancy " +
    "ኦርጅናል ኦሪጅናል ኦርጅናሌ ጥሩ ምርጥ ቆንጆ ዘመናዊ ጥራት ያለው"
  )
    .split(" ")
    .map((w) => (isAmharic(w) ? cleanText(w) : stemLatin(cleanText(w)))),
);

/** Cheapest first. */
export const CHEAP_WORDS = new Set([
  "cheap",
  "cheapest",
  "cheaper",
  "affordable",
  "ርካሽ",
  "በርካሽ",
  "rkash",
  "rikash",
]);

export const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  አንድ: 1,
  ሁለት: 2,
  ሶስት: 3,
  ሦስት: 3,
  አራት: 4,
  አምስት: 5,
  ስድስት: 6,
};

// ── Colours ──────────────────────────────────────────────────

export interface Colour {
  key: string;
  label: Both;
  hex: string;
}
const COLOUR_ROWS: [key: string, en: string, am: string, hex: string, others: string][] = [
  ["black", "Black", "ጥቁር", "#1c1c1e", "jet black, space black, midnight, ጥቁር ቀለም, tikur"],
  ["white", "White", "ነጭ", "#ffffff", "off white, pearl, starlight, nech"],
  ["grey", "Grey", "ግራጫ", "#8e8e93", "gray, charcoal, graphite, space gray, space grey, ash, gracha"],
  ["silver", "Silver", "ብርማ", "#c7c7cc", "ሲልቨር"],
  ["gold", "Gold", "ወርቃማ", "#d4af37", "golden, rose gold, ወርቅማ, ጎልድ"],
  ["red", "Red", "ቀይ", "#ff3b30", "maroon, burgundy, wine red, ቀይ ቀለም, keyy"],
  ["pink", "Pink", "ሮዝ", "#ff7eb6", "rose pink, ሀምራዊ ሮዝ, ፒንክ"],
  ["orange", "Orange", "ብርቱካናማ", "#ff9500", "ብርቱካንማ, ኦሬንጅ"],
  ["yellow", "Yellow", "ቢጫ", "#ffcc00", "mustard, bicha"],
  ["green", "Green", "አረንጓዴ", "#34c759", "olive, mint, lime, khaki, arenguade, arengwade"],
  [
    "blue",
    "Blue",
    "ሰማያዊ",
    "#0a84ff",
    "navy, navy blue, sky blue, light blue, dark blue, turquoise, teal, semayawi",
  ],
  ["purple", "Purple", "ሐምራዊ", "#af52de", "violet, lilac, lavender, ወይን ጠጅ ቀለም, ሀምራዊ, hamrawi"],
  ["brown", "Brown", "ቡናማ", "#8b5a2b", "ቡኒ, chocolate brown, tan, coffee brown, bunama, buni"],
  ["beige", "Beige", "ክሬም", "#e8dcc4", "cream colour, cream color, ivory, nude, ቤዥ"],
  [
    "many",
    "Many colours",
    "ባለብዙ ቀለም",
    "#8e8e93",
    "multicolour, multicolor, multi colour, multi color, colourful, colorful",
  ],
];
export const COLOURS = new Map<string, Colour>();
export const COLOUR_WORDS = new PhraseBook<string>();
for (const [key, en, am, hex, others] of COLOUR_ROWS) {
  COLOURS.set(key, { key, label: { en, am }, hex });
  for (const w of [en, am, ...words(others)]) COLOUR_WORDS.add(w, key);
}

/** Colours that are part of a thing's own name: "green tea" is not tea in green. */
export const KEEP_TOGETHER = new PhraseBook<true>();
for (const w of "green tea|black tea|white tea|red tea|red bull|black seed|black seed oil|orange juice|brown sugar|white sugar|black pepper|white board|red wine|white wine|green coffee|black coffee|white gold|white cement|new born|gold plated|hot pink|red velvet|white shoe polish|black friday|blue ray|blue tooth|green light".split(
  "|",
))
  KEEP_TOGETHER.add(w, true);

// ── Sizes ────────────────────────────────────────────────────

const LETTER_SIZES: Record<string, string> = {
  xxs: "xxs",
  xs: "xs",
  s: "s",
  small: "s",
  m: "m",
  medium: "m",
  l: "l",
  large: "l",
  xl: "xl",
  xxl: "xxl",
  "2xl": "xxl",
  xxxl: "3xl",
  "3xl": "3xl",
  "4xl": "4xl",
  "5xl": "5xl",
};
/** Smallest first, for the filter list. */
const LETTER_ORDER = ["xxs", "xs", "s", "m", "l", "xl", "xxl", "3xl", "4xl", "5xl"];

/** "EU 42", "Size 42", "42.5", "xl", "2XL", "Large" → one key, or null when it is not a size. */
export function sizeKey(value: string): string | null {
  const text = cleanText(value)
    .replace(/\b(?:size|eu|eur|uk|us|no|number|ቁጥር|መጠን|ልክ)\b|[.:#]+(?!\d)|ቁጥር|መጠን/g, " ")
    .trim();
  const joined = text.replace(/\s+/g, "");
  if (LETTER_SIZES[joined]) return LETTER_SIZES[joined]!;
  if (/^\d{1,3}(?:\.5)?$/.test(joined)) return joined;
  // "42-44", "l/xl": the first one is good enough to be found by.
  const first = /^(\d{1,3}(?:\.5)?|[a-z\d]{1,6})\s*[-/–]/.exec(text)?.[1];
  return first ? (LETTER_SIZES[first] ?? (/^\d/.test(first) ? first : null)) : null;
}
export const sizeLabel = (key: string) => key.toUpperCase();
/** Letters first (XS to 5XL), then numbers. */
export function sizeOrder(key: string): number {
  const letter = LETTER_ORDER.indexOf(key);
  return letter >= 0 ? letter - 100 : Number.parseFloat(key) || 9999;
}
/** Words a size follows or comes before: "size 42", "ቁጥር 42". */
export const SIZE_WORDS = new Set(["size", "sz", "ቁጥር", "መጠን", "ሳይዝ", "kutir"].map((w) => cleanText(w)));
/** Letter sizes nobody uses for anything else ("m" alone could be anything). */
export const SURE_SIZES: Record<string, string> = { xs: "xs", xxs: "xxs", xl: "xl", xxl: "xxl", xxxl: "3xl" };

/** "256 GB", "1TB" → "256gb", "1tb"; null for anything else. */
export function storageKey(value: string): string | null {
  const m = /^(\d{1,4})\s?(gb|tb|g|t)$/.exec(cleanText(value));
  return m ? `${m[1]}${m[2]!.length === 1 ? `${m[2]}b` : m[2]}` : null;
}

// ── Who it is for, condition, and the other fixed choices ─────

/** Filters with fixed choices. Each item carries "<group>:<choice>" for what is known about it. */
export const CHOICES: Record<string, Record<string, Both>> = {
  for: {
    women: { en: "Women", am: "ለሴቶች" },
    men: { en: "Men", am: "ለወንዶች" },
    kids: { en: "Kids", am: "ለልጆች" },
  },
  cond: {
    new: { en: "New", am: "አዲስ" },
    used: { en: "Used", am: "ያገለገለ" },
    refurbished: { en: "Refurbished", am: "የታደሰ" },
  },
  deal: {
    sale: { en: "For sale", am: "የሚሸጥ" },
    rent: { en: "For rent", am: "የሚከራይ" },
  },
  gearbox: {
    automatic: { en: "Automatic", am: "ኦቶማቲክ" },
    manual: { en: "Manual", am: "ማንዋል" },
  },
  fuel: {
    petrol: { en: "Petrol", am: "ቤንዚን" },
    diesel: { en: "Diesel", am: "ናፍጣ" },
    electric: { en: "Electric", am: "ኤሌክትሪክ" },
    hybrid: { en: "Hybrid", am: "ሃይብሪድ" },
  },
  furnished: {
    yes: { en: "Furnished", am: "የቤት ዕቃ ያለው" },
    no: { en: "Not furnished", am: "የቤት ዕቃ የሌለው" },
  },
};

export const FOR_WORDS = new PhraseBook<string>();
for (const w of words(
  "women, woman, ladies, lady, girls, female, ሴት, ሴቶች, የሴቶች, ለሴቶች, setoch, yeset, yesetoch",
))
  FOR_WORDS.add(w, "women");
for (const w of words(
  "men, man, gents, gentlemen, male, ወንድ, ወንዶች, የወንዶች, ለወንዶች, wend, wendoch, yewend, yewendoch",
))
  FOR_WORDS.add(w, "men");
for (const w of words(
  "kids, kid, children, child, baby, babies, toddler, boys, infant, newborn, ልጅ, ልጆች, የልጆች, ሕፃን, ህፃን, ህጻን, ሕፃናት, ህፃናት, lijoch, yelijoch",
))
  FOR_WORDS.add(w, "kids");

export const CONDITION_WORDS = new PhraseBook<string>();
for (const w of words("brand new, new, sealed, unused, አዲስ, addis, adis")) CONDITION_WORDS.add(w, "new");
for (const w of words(
  "used, second hand, secondhand, slightly used, pre owned, preowned, ያገለገለ, ያገለገሉ, yagelegele",
))
  CONDITION_WORDS.add(w, "used");
for (const w of words("refurbished, renewed, የታደሰ")) CONDITION_WORDS.add(w, "refurbished");

export const DEAL_WORDS = new PhraseBook<string>();
for (const w of words("for rent, rent, rental, to rent, hire, ኪራይ, የሚከራይ, የሚከራዩ, ለኪራይ, kiray, yemikeray"))
  DEAL_WORDS.add(w, "rent");
for (const w of words("for sale, for sell, to sell, sell, selling, to buy, የሚሸጥ, የሚሸጡ, ለሽያጭ, ሽያጭ, yemishet"))
  DEAL_WORDS.add(w, "sale");

export const DISCOUNT_WORDS = new PhraseBook<true>();
for (const w of words(
  "on sale, discount, discounted, discounts, clearance, promotion, promo, offer, offers, ቅናሽ, በቅናሽ, የቅናሽ, kinash, bekinash",
))
  DISCOUNT_WORDS.add(w, true);

export const GEARBOX_WORDS = new PhraseBook<string>();
for (const w of words("automatic, automatic transmission, ኦቶማቲክ, አውቶማቲክ")) GEARBOX_WORDS.add(w, "automatic");
for (const w of words("manual, manual transmission, ማንዋል, ማኑዋል")) GEARBOX_WORDS.add(w, "manual");
export const FUEL_WORDS = new PhraseBook<string>();
for (const w of words("petrol, gasoline, benzine, benzene, ቤንዚን, ቤንዚል")) FUEL_WORDS.add(w, "petrol");
for (const w of words("diesel, nafta, ናፍጣ, ናፍታ")) FUEL_WORDS.add(w, "diesel");
for (const w of words("electric, ኤሌክትሪክ, የኤሌክትሪክ")) FUEL_WORDS.add(w, "electric");
for (const w of words("hybrid, ሃይብሪድ, ሀይብሪድ")) FUEL_WORDS.add(w, "hybrid");

// ── Brands ───────────────────────────────────────────────────

export interface Brand {
  key: string;
  label: string;
}
/** label | other ways it is written, and products only it makes. */
const BRAND_ROWS = `
Apple|iphone, ipad, macbook, imac, airpods, አፕል, አይፎን, ifone
Samsung|sumsung, samsng, samsong, sumsong, galaxy, ሳምሰንግ, ሳምሱንግ
Tecno|techno, tekno, ቴክኖ, spark, camon
Infinix|infinx, ኢንፊኒክስ
Itel|አይቴል
Xiaomi|redmi, poco, ሺያኦሚ, ሬድሚ, mi phone
Huawei|hawawi, huwawei, ሁዋዌ, ሁአዌ
Oppo|ኦፖ
Vivo|ቪቮ
Nokia|ኖኪያ
Realme|real me
Google Pixel|pixel, google
Motorola|moto
Honor|
OnePlus|one plus
Sony|playstation, play station, ሶኒ
LG|ኤልጂ
Hisense|hisens
TCL|
HP|hewlett packard, ኤችፒ
Dell|ዴል
Lenovo|thinkpad, ሌኖቮ
Asus|
Acer|
Toshiba|
Canon|ካኖን
Nikon|
JBL|
Oraimo|ኦራይሞ
Anker|
Bosch|
Philips|phillips, ፊሊፕስ
Nescafe|
Nike|naik, ናይክ, ናይኪ
Jordan|air jordan, ጆርዳን
Adidas|addidas, adiddas, addidass, አዲዳስ
Puma|ፑማ
New Balance|
Converse|
Vans|
Reebok|ሪቦክ
Skechers|sketchers
Timberland|
Gucci|guchi, ጉቺ
Louis Vuitton|lv
Zara|ዛራ
Lacoste|
Levi's|
Casio|
Rolex|ሮሌክስ
Toyota|ቶዮታ, corolla, vitz, yaris, hilux, rav4, land cruiser, landcruiser, ቪትዝ, ኮሮላ, ያሪስ, ሃይሉክስ
Hyundai|hundai, hundayi, ሀዩንዳይ, ሁንዳይ
Suzuki|ሱዙኪ, dzire, swift, alto
Kia|ኪያ
Nissan|nisan, ኒሳን
Volkswagen|vw, ቮልስዋገን, volks wagen
Mercedes-Benz|mercedes, benz, mercedes benz, መርሴዲስ, ቤንዝ
BMW|ቢኤምደብሊው
Ford|ፎርድ
Isuzu|አይሱዙ
Mitsubishi|ሚትሱቢሺ
Honda|ሆንዳ
Mazda|ማዝዳ
Lifan|ሊፋን
BYD|
Jetour|
Bajaj|ባጃጅ
`;
/** A brand's key: letters and numbers only, so "Levi's" and "levis" are one. */
export const brandKey = (label: string) =>
  cleanText(label)
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, 40);
export const BRANDS = new Map<string, Brand>();
export const BRAND_WORDS = new PhraseBook<string>();
for (const row of BRAND_ROWS.trim().split("\n")) {
  const [label = "", others = ""] = row.split("|");
  const key = brandKey(label);
  BRANDS.set(key, { key, label });
  for (const w of [label, ...words(others)]) if (w) BRAND_WORDS.add(w, key);
}
/** Brand words that are also ordinary words: on their own they never set the brand filter. */
export const SHY_BRANDS = new Set([
  "honor",
  "vans",
  "spark",
  "swift",
  "alto",
  "converse",
  "vivo",
  "anker",
  "acer",
  "ford",
]);

// ── Areas ────────────────────────────────────────────────────

/** English | Amharic | other spellings. Parts of Addis Ababa, then other cities. */
const AREA_ROWS = `
Bole|ቦሌ|
Merkato|መርካቶ|mercato, markato, merkato
Piassa|ፒያሳ|piazza, piasa
Kazanchis|ካዛንቺስ|kasanchis, cazanchis, ካሳንቺስ
Megenagna|መገናኛ|megenagna, megenanga
CMC|ሲኤምሲ|
Ayat|አያት|
Sarbet|ሳር ቤት|sar bet, ሳርቤት
Gerji|ገርጂ|
Summit|ሰሚት|
Lebu|ለቡ|
Jemo|ጀሞ|
Mexico|ሜክሲኮ|meksiko
Kolfe|ቆልፌ|kolfe keranio, ኮልፌ
Gotera|ጎተራ|
Saris|ሳሪስ|
Kality|ቃሊቲ|kaliti
Akaki|አቃቂ|
Yeka|የካ|
Arada|አራዳ|
Lideta|ልደታ|
Kirkos|ቂርቆስ|cherkos
Gullele|ጉለሌ|gulele
Lafto|ላፍቶ|nifas silk, ንፋስ ስልክ, nefas silk
Old Airport|ኦልድ ኤርፖርት|
Hayahulet|ሃያ ሁለት|haya hulet, ሀያ ሁለት
Gurd Shola|ጉርድ ሾላ|
Shiro Meda|ሽሮ ሜዳ|shiromeda
Arat Kilo|አራት ኪሎ|4 kilo
Sidist Kilo|ስድስት ኪሎ|6 kilo
Stadium|ስታዲየም|
Lamberet|ላምበረት|
Tor Hailoch|ጦር ሃይሎች|tor hayloch, ጦር ኃይሎች
Ayer Tena|አየር ጤና|
Haile Garment|ሃይሌ ጋርመንት|
Goro|ጎሮ|
Koye Feche|ኮዬ ፈጬ|koye
Addis Ababa|አዲስ አበባ|addis abeba
Adama|አዳማ|nazret, nazreth, ናዝሬት
Hawassa|ሐዋሳ|awassa, ሀዋሳ, አዋሳ
Bahir Dar|ባሕር ዳር|bahirdar, ባህር ዳር
Mekelle|መቀሌ|mekele, መቐለ
Dire Dawa|ድሬዳዋ|diredawa, ድሬ ዳዋ
Gondar|ጎንደር|gonder
Jimma|ጅማ|jima
Bishoftu|ቢሾፍቱ|debre zeit, debrezeit, ደብረ ዘይት
Dessie|ደሴ|dese
Harar|ሐረር|harer
Arba Minch|አርባ ምንጭ|arbaminch
Shashemene|ሻሸመኔ|shashamane
Debre Birhan|ደብረ ብርሃን|debre berhan
Sululta|ሱሉልታ|
Burayu|ቡራዩ|
Sebeta|ሰበታ|
Legetafo|ለገጣፎ|
`;
export const areaKey = (name: string) =>
  cleanText(name)
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, 40);
export const AREAS = new Map<string, Both>();
export const AREA_WORDS = new PhraseBook<string>();
for (const row of AREA_ROWS.trim().split("\n")) {
  const [en = "", am = "", others = ""] = row.split("|");
  const key = areaKey(en);
  AREAS.set(key, { en, am });
  for (const w of [en, am, ...words(others)]) if (w) AREA_WORDS.add(w, key);
}

/** The known areas named in a shop's or a house's address, or the address itself as one. */
export function areasIn(text: string): string[] {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  const found = new Set<string>();
  for (let i = 0; i < parts.length;) {
    const hit = AREA_WORDS.match(parts, i);
    if (hit) found.add(hit.value);
    i += hit?.length ?? 1;
  }
  return [...found];
}

// ── Item categories ──────────────────────────────────────────

export interface FindCategory {
  key: string;
  label: Both;
  icon: string;
  /** What a person types for the whole category ("shoes"), as opposed to one thing in it ("sandals"). */
  names: string;
  /** Things that belong in it. */
  things: string;
}

/**
 * Yene Store's own categories, the same for every shop (a shop's own categories stay its own).
 * Guessed from the item's words and the shop's kind; the owner can change one item's.
 * The order is the order of the "All" list.
 */
export const CATEGORIES: FindCategory[] = [
  {
    key: "phones",
    label: { en: "Phones", am: "ስልኮች" },
    icon: "device",
    names:
      "phone, phones, mobile, mobiles, smartphone, smart phone, cellphone, cell phone, ስልክ, ስልኮች, ሞባይል, silk",
    things:
      "iphone, galaxy, redmi, tecno, infinix, itel, oppo, pixel, tablet, ipad, tab, ታብሌት, አይፎን, ስማርት ስልክ, ቴክኖ, ኢንፊኒክስ",
  },
  {
    key: "phone_parts",
    label: { en: "Phone accessories", am: "የስልክ ተጨማሪ ዕቃዎች" },
    icon: "plug",
    names: "phone accessories, mobile accessories, የስልክ ዕቃዎች",
    things:
      "phone case, case, cover, back cover, ከቨር, የስልክ ሽፋን, charger, ቻርጀር, charging cable, usb cable, cable, ኬብል, screen protector, tempered glass, " +
      "power bank, powerbank, ፓወር ባንክ, memory card, sd card, ሜሞሪ ካርድ, sim card, phone holder, selfie stick, adapter, earphone, earphones, earbuds, ear buds, " +
      "airpods, headset, የጆሮ ማዳመጫ, ማዳመጫ, ኢርፎን, otg, lightning cable, wireless charger",
  },
  {
    key: "computers",
    label: { en: "Computers", am: "ኮምፒውተሮች" },
    icon: "laptop",
    names: "computer, computers, pc, ኮምፒውተር, ኮምፒተር, ኮምፒዩተር",
    things:
      "laptop, laptops, ላፕቶፕ, notebook computer, macbook, imac, desktop, monitor, ሞኒተር, keyboard, ኪቦርድ, mouse, ማውስ, printer, ፕሪንተር, ማተሚያ, hard disk, hard drive, ssd, " +
      "ram, flash disk, flash drive, usb flash, ፍላሽ, router, wifi router, ራውተር, projector, ፕሮጀክተር, toner, scanner, webcam, graphics card",
  },
  {
    key: "electronics",
    label: { en: "TV, audio & electronics", am: "ቲቪና ኤሌክትሮኒክስ" },
    icon: "tv",
    names: "electronics, electronic, ኤሌክትሮኒክስ",
    things:
      "tv, television, smart tv, ቲቪ, ቴሌቪዥን, receiver, decoder, dish, speaker, ስፒከር, headphone, headphones, ሄድፎን, home theatre, sound bar, soundbar, amplifier, microphone, ማይክ, " +
      "camera, ካሜራ, cctv, lens, tripod, drone, playstation, ps4, ps5, xbox, game console, joystick, ፕሌይስቴሽን, smart watch, smartwatch, ስማርት ሰዓት, remote, ሪሞት, radio, ሬዲዮ, " +
      "battery, ባትሪ, solar, solar panel, ሶላር, inverter, stabilizer, generator, ጄኔሬተር",
  },
  {
    key: "appliances",
    label: { en: "Home appliances", am: "የቤት ማሽኖች" },
    icon: "fridge",
    names: "appliances, home appliances, kitchen appliances",
    things:
      "fridge, refrigerator, ፍሪጅ, freezer, ፍሪዘር, washing machine, laundry machine, ልብስ ማጠቢያ, የልብስ ማጠቢያ ማሽን, microwave, ማይክሮዌቭ, oven, ኦቨን, stove, ምድጃ, cooker, gas stove, " +
      "mitad, electric mitad, ምጣድ, blender, ብሌንደር, juicer, ጁሰር, mixer, food processor, air fryer, airfryer, kettle, electric kettle, ማንቆርቆሪያ, iron, steam iron, ካውያ, fan, ማራገቢያ, " +
      "heater, ማሞቂያ, air conditioner, vacuum cleaner, vacuum, water dispenser, coffee machine, coffee maker, toaster, rice cooker, pressure cooker, grinder, መፍጫ, sewing machine, የልብስ ስፌት ማሽን",
  },
  {
    key: "furniture",
    label: { en: "Furniture", am: "የቤትና የቢሮ ዕቃ" },
    icon: "sofa",
    names: "furniture, ፈርኒቸር, የቤት ዕቃ, የቤት ዕቃዎች",
    things:
      "sofa, couch, ሶፋ, bed, አልጋ, mattress, ፍራሽ, chair, ወንበር, table, ጠረጴዛ, desk, wardrobe, closet, cupboard, ቁም ሳጥን, shelf, shelves, bookshelf, መደርደሪያ, cabinet, ካቢኔት, tv stand, " +
      "dressing table, drawer, stool, office chair, bench, dining set, dining table",
  },
  {
    key: "home",
    label: { en: "Home & kitchen", am: "ለቤትና ለማዕድ ቤት" },
    icon: "pot",
    names: "kitchen, kitchenware, home decor, decor, decoration, household, ማዕድ ቤት, ኪችን",
    things:
      "bed sheet, bedsheet, አንሶላ, blanket, ብርድ ልብስ, comforter, pillow, ትራስ, curtain, curtains, መጋረጃ, carpet, rug, ምንጣፍ, mirror, መስታወት, plate, plates, ሳህን, cup, cups, mug, ኩባያ, ስኒ, " +
      "glass set, ብርጭቆ, pot, pots, cooking pot, pan, frying pan, መጥበሻ, ድስት, knife, knives, ቢላ, ቢላዋ, spoon, spoons, ማንኪያ, fork, ሹካ, cutlery, jebena, ጀበና, thermos, flask, ፐርሙዝ, " +
      "water bottle, ኮዳ, bucket, ባልዲ, towel, towels, ፎጣ, lamp, lampshade, table lamp, wall clock, የግድግዳ ሰዓት, picture frame, photo frame, ፍሬም, vase, candle, ሻማ, rack, basket, ቅርጫት, mesob, መሶብ, " +
      "tablecloth, table cloth, doormat, lunch box, food container, tray, ትሪ, iron board, clothes hanger, hanger, mop, broom, wall art, painting, shoe polish, shoe rack, shoe cabinet, የጫማ ቀለም",
  },
  {
    key: "habesha",
    label: { en: "Habesha clothes", am: "የሐበሻ ልብስ" },
    icon: "dress",
    names:
      "habesha, habesha clothes, habesha dress, traditional clothes, cultural clothes, የሐበሻ ልብስ, ሐበሻ ልብስ, የባህል ልብስ, የሀገር ልብስ, habesha libs",
    things:
      "habesha kemis, habesha kemise, kemis, ሐበሻ ቀሚስ, የሐበሻ ቀሚስ, netela, ነጠላ, gabi, ጋቢ, kuta, ኩታ, traditional dress, ethiopian dress, tibeb, tilf, ጥልፍ, ጥበብ, eritrean dress, menen, መነን",
  },
  {
    key: "women",
    label: { en: "Women's clothes", am: "የሴቶች ልብስ" },
    icon: "dress",
    names: "women clothes, womens clothes, ladies clothes, women clothing, women fashion, የሴቶች ልብስ, የሴት ልብስ",
    things:
      "dress, dresses, gown, ቀሚስ, skirt, ጉርድ, blouse, ሸሚዝ የሴት, bra, ጡት ማስያዣ, lingerie, panty, panties, leggings, legging, tights, abaya, አባያ, hijab, ሂጃብ, wedding dress, ቬሎ, bridal, maternity, " +
      "crop top, jumpsuit, romper, bodysuit, shapewear, corset, stocking, stockings, nightgown, turban",
  },
  {
    key: "men",
    label: { en: "Men's clothes", am: "የወንዶች ልብስ" },
    icon: "shirt",
    names: "men clothes, mens clothes, men clothing, men fashion, menswear, የወንዶች ልብስ, የወንድ ልብስ",
    things: "boxer, boxers, necktie, bow tie, tuxedo, ክራባት, ከረቫት",
  },
  {
    key: "kids",
    label: { en: "Kids & toys", am: "ለልጆችና መጫወቻ" },
    icon: "toy",
    names: "kids, baby, children, toys, toy, ልጆች, ሕፃን, መጫወቻ, መጫወቻዎች, የልጆች ልብስ, kids clothes, baby clothes",
    things:
      "doll, አሻንጉሊት, lego, puzzle, stroller, pram, baby carrier, baby bottle, feeding bottle, ጡጦ, diaper, diapers, nappy, pampers, ዳይፐር, ፓምፐርስ, crib, cradle, baby walker, pacifier, " +
      "baby food, baby milk, infant formula, baby wipes, toy car, teddy bear, teddy",
  },
  {
    key: "clothes",
    label: { en: "Clothes", am: "ልብሶች" },
    icon: "shirt",
    names: "clothes, clothing, cloth, fashion, wear, outfit, ልብስ, ልብሶች, libs",
    things:
      "shirt, shirts, ሸሚዝ, tshirt, t shirt, ቲሸርት, polo, trouser, trousers, pants, ሱሪ, jeans, ጂንስ, jacket, ጃኬት, coat, ኮት, ካፖርት, suit, suits, ሱፍ, sweater, ሹራብ, hoodie, hoodies, ሁዲ, sweatshirt, " +
      "shorts, ቁምጣ, tracksuit, track suit, ቱታ, pyjama, pajama, pajamas, ፒጃማ, underwear, የውስጥ ልብስ, socks, ካልሲ, uniform, ዩኒፎርም, vest, blazer, raincoat, swimsuit, swimwear, robe, bathrobe, fabric, ጨርቅ, " +
      "scarf, scarves, ሻርፕ, shawl, hat, cap, ኮፍያ, ባርኔጣ, glove, gloves, ጓንት, belt, belts, ቀበቶ, umbrella, ጃንጥላ, ዣንጥላ",
  },
  {
    key: "shoes",
    label: { en: "Shoes", am: "ጫማዎች" },
    icon: "shoe",
    names: "shoe, shoes, footwear, ጫማ, ጫማዎች, chama",
    things:
      "sneaker, sneakers, trainer, trainers, running shoes, ስኒከር, boot, boots, ቡትስ, ቦት, sandal, sandals, ሰንደል, slipper, slippers, flip flop, flip flops, slides, ሲሊፐር, ነጠላ ጫማ, heel, heels, high heels, ታኮ, " +
      "loafer, loafers, moccasin, crocs, wedges, football boots, school shoes, jordan, air force, air max, all star, yeezy",
  },
  {
    key: "bags",
    label: { en: "Bags", am: "ቦርሳዎች" },
    icon: "bag",
    names: "bag, bags, ቦርሳ, ቦርሳዎች, borsa",
    things:
      "handbag, handbags, hand bag, purse, tote, clutch, backpack, back pack, school bag, laptop bag, shoulder bag, crossbody, cross body, duffel, suitcase, luggage, travel bag, ሻንጣ, shanta, wallet, wallets, " +
      "የኪስ ቦርሳ, ዋሌት, briefcase, pouch, card holder, የእጅ ቦርሳ",
  },
  {
    key: "jewellery",
    label: { en: "Watches & jewellery", am: "ሰዓትና ጌጣጌጥ" },
    icon: "ring",
    names: "jewellery, jewelry, accessories, fashion accessories, ጌጣጌጥ, ጌጣ ጌጥ",
    things:
      "watch, watches, wrist watch, wristwatch, ሰዓት, የእጅ ሰዓት, ring, rings, ቀለበት, necklace, necklaces, ሐብል, የአንገት ሐብል, earring, earrings, የጆሮ ጌጥ, ጉትቻ, bracelet, bracelets, bangle, አምባር, anklet, brooch, " +
      "sunglasses, sun glasses, sunglass, የፀሐይ መነጽር, መነጽር, glasses, eyeglasses, eyewear, pendant, chain, gold chain, hair clip, hair band, cufflink, cufflinks",
  },
  {
    key: "beauty",
    label: { en: "Beauty & health", am: "ውበትና ጤና" },
    icon: "drop",
    names: "beauty, cosmetics, cosmetic, skincare, skin care, health, ውበት, ኮስሞቲክስ, መዋቢያ, ጤና",
    things:
      "perfume, perfumes, fragrance, cologne, ሽቶ, makeup, make up, ሜካፕ, lipstick, ሊፕስቲክ, lip gloss, foundation, mascara, eyeliner, eyelash, cream, lotion, ሎሽን, ክሬም, serum, sunscreen, face wash, face mask, " +
      "shampoo, ሻምፖ, conditioner, hair oil, የፀጉር ቅባት, wig, wigs, ዊግ, human hair, ሂውማን ሄር, hair extension, hair dryer, hair straightener, hair clipper, trimmer, shaver, razor, soap, ሳሙና, toothbrush, toothpaste, " +
      "deodorant, nail polish, sanitary pad, ሞዴስ, vitamin, vitamins, supplement, supplements, thermometer, blood pressure monitor, massager, wheelchair, medical mask, sanitizer, henna, ሂና",
  },
  {
    key: "food",
    label: { en: "Food & drinks", am: "ምግብና መጠጥ" },
    icon: "food",
    names: "food, foods, drinks, drink, grocery, groceries, ምግብ, ምግቦች, መጠጥ",
    things:
      "coffee, buna, ቡና, tea, ሻይ, honey, ማር, butter, ቅቤ, injera, እንጀራ, teff, ጤፍ, berbere, በርበሬ, shiro, ሽሮ, bread, ዳቦ, cake, ኬክ, cakes, cooking oil, ዘይት, rice, ሩዝ, pasta, ፓስታ, macaroni, flour, ዱቄት, sugar, ስኳር, " +
      "milk, ወተት, egg, eggs, እንቁላል, meat, ሥጋ, chicken, ዶሮ, fish, fruit, fruits, ፍራፍሬ, vegetable, vegetables, አትክልት, juice, ጁስ, mineral water, beer, ቢራ, wine, ወይን, tej, ጠጅ, spice, spices, ቅመም, candy, chocolate, ቸኮሌት, " +
      "biscuit, biscuits, cookies, snack, snacks, kolo, ቆሎ, besso, በሶ, peanut, peanut butter, pizza, burger, kitfo, lentils, ምስር, beans, kategna, dates, ቴምር, cheese, yoghurt, yogurt, እርጎ, kurt, kinche, chechebsa",
  },
  {
    key: "books",
    label: { en: "Books & school", am: "መጻሕፍትና ትምህርት" },
    icon: "book",
    names: "book, books, stationery, school supplies, መጽሐፍ, መጻሕፍት, የትምህርት ዕቃ",
    things:
      "bible, መጽሐፍ ቅዱስ, exercise book, notebook, notebooks, ደብተር, pen, pens, እስክሪብቶ, pencil, pencils, እርሳስ, paper, a4 paper, ወረቀት, calculator, dictionary, novel, quran, ቁርዓን, textbook, text book, marker, whiteboard, diary, calendar",
  },
  {
    key: "sports",
    label: { en: "Sports & outdoors", am: "ስፖርት" },
    icon: "ball",
    names: "sports, sport, gym, fitness, ስፖርት",
    things:
      "bicycle, bicycles, bike, ብስክሌት, ሳይክል, ball, football, basketball, volleyball, ኳስ, dumbbell, dumbbells, treadmill, yoga mat, jump rope, skipping rope, tent, ድንኳን, camping, jersey, football jersey, ማሊያ, " +
      "boxing gloves, scooter, skate, skateboard, protein, whey, gym equipment, goggles",
  },
  {
    key: "tools",
    label: { en: "Tools & building", am: "መሣሪያና ግንባታ" },
    icon: "tool",
    names: "tool, tools, hardware, construction, building materials, መሣሪያ, መሣሪያዎች, የግንባታ ዕቃ",
    things:
      "drill, ድሪል, መሰርሰሪያ, hammer, መዶሻ, saw, መጋዝ, screwdriver, spanner, wrench, ladder, መሰላል, cement, ሲሚንቶ, tile, tiles, ceramic, ሴራሚክ, paint, ቀለም, door, በር, window, መስኮት, door lock, padlock, pipe, ቧንቧ, tap, " +
      "water tank, ሮቶ, water pump, wire, ሽቦ, socket, switch, bulb, led bulb, አምፖል, light, lights, መብራት, chandelier, welding machine, steel, iron sheet, ቆርቆሮ, sink, toilet, shower, bath tub, gypsum, wood, እንጨት, nails, ሚስማር",
  },
  {
    key: "car_parts",
    label: { en: "Car parts", am: "የመኪና ዕቃዎች" },
    icon: "wheel",
    names: "car parts, car accessories, spare parts, spare part, auto parts, የመኪና ዕቃዎች, መለዋወጫ, ስፔር ፓርት",
    things:
      "tyre, tyres, tire, tires, ጎማ, rim, rims, car battery, engine oil, motor oil, የሞተር ዘይት, car charger, car seat cover, seat cover, car mat, car stereo, bumper, headlight, brake pad, brake pads, wiper, car alarm, " +
      "gps tracker, car perfume, air filter, oil filter, shock absorber, side mirror, car cover, helmet",
  },
  {
    key: "gifts",
    label: { en: "Gifts & flowers", am: "ስጦታና አበባ" },
    icon: "gift",
    names: "gift, gifts, ስጦታ, present, presents, flower, flowers, አበባ",
    things:
      "bouquet, rose, roses, balloon, balloons, ፊኛ, gift box, gift card, greeting card, party, birthday, souvenir",
  },
  {
    key: "cars",
    label: { en: "Cars", am: "መኪናዎች" },
    icon: "car",
    names: "car, cars, vehicle, vehicles, automobile, መኪና, መኪናዎች, መኪኖች, mekina",
    things:
      "toyota, hyundai, suzuki, nissan, volkswagen, mercedes, bmw, corolla, vitz, yaris, hilux, land cruiser, landcruiser, rav4, pickup, truck, የጭነት መኪና, minibus, ሚኒባስ, suv, sedan, motorcycle, motorbike, motor bike, " +
      "ሞተር ሳይክል, bajaj, ባጃጅ, tractor, ትራክተር, isuzu, ቶዮታ, ሱዙኪ, ሀዩንዳይ",
  },
  {
    key: "car_rental",
    label: { en: "Cars for rent", am: "የሚከራዩ መኪናዎች" },
    icon: "key",
    names: "car rental, rent a car, car for rent, cars for rent, car hire, የመኪና ኪራይ, የሚከራይ መኪና, መኪና ኪራይ",
    things: "",
  },
  {
    key: "houses",
    label: { en: "Houses", am: "ቤቶች" },
    icon: "home",
    names: "house, houses, home, homes, property, real estate, ቤት, ቤቶች, bet",
    things:
      "apartment, apartments, አፓርታማ, አፓርትመንት, condominium, condo, ኮንዶሚኒየም, villa, ቪላ, studio apartment, land, plot, መሬት, office space, ቢሮ, warehouse, መጋዘን, guest house, ground plus, g+1, g+2, bedroom, መኝታ",
  },
  { key: "other", label: { en: "Other", am: "ሌላ" }, icon: "box", names: "", things: "" },
];
export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
export const categoryOf = (key: string | null | undefined) => CATEGORIES.find((c) => c.key === key);

/** Words that name a whole category ("shoes", "ጫማ"). */
export const CATEGORY_NAMES = new PhraseBook<string>();
/** Every word that puts an item in a category, names included. */
export const CATEGORY_WORDS = new PhraseBook<string>();
// Names first: "toy" belongs to Kids & toys even though another list may also hold it.
for (const c of CATEGORIES)
  for (const w of words(c.names))
    if (w) {
      CATEGORY_NAMES.add(w, c.key);
      CATEGORY_WORDS.add(w, c.key);
    }
for (const c of CATEGORIES) for (const w of words(c.things)) if (w) CATEGORY_WORDS.add(w, c.key);

/** Small things sold for a bigger one. In a search for the bigger one they come after it. */
export const PARTS_OF: Record<string, string> = { phone_parts: "phones", car_parts: "cars" };

/** What a brand mostly makes, for items whose name says nothing else ("Nike Air Max 270"). */
const BRAND_MAKES: Record<string, string> = {
  nike: "shoes",
  adidas: "shoes",
  puma: "shoes",
  jordan: "shoes",
  newbalance: "shoes",
  converse: "shoes",
  vans: "shoes",
  reebok: "shoes",
  skechers: "shoes",
  timberland: "shoes",
  casio: "jewellery",
  rolex: "jewellery",
  hp: "computers",
  dell: "computers",
  lenovo: "computers",
  asus: "computers",
  acer: "computers",
  toshiba: "computers",
  canon: "electronics",
  nikon: "electronics",
  jbl: "electronics",
  sony: "electronics",
  hisense: "electronics",
  tcl: "electronics",
  philips: "appliances",
  bosch: "appliances",
  oraimo: "phone_parts",
  anker: "phone_parts",
};

const GENERAL_FOR: Record<string, string> = { women: "women", men: "men", kids: "kids" };
const CLOTHING = new Set(["clothes", "women", "men"]);

export interface ItemWords {
  /** The shop's kind: phones, clothes, cars … */
  kind: string;
  name: string;
  nameAm?: string | null;
  shopCategory?: string | null;
  shopName?: string | null;
  /** A known brand's key. */
  brand?: string | null;
  /** women, men or kids, when known. */
  forWhom?: string | null;
}

/**
 * The category of an item, from its own words first. "Leather case for iPhone 13" is a case, not a
 * phone: what comes after "for" or "with" only counts when nothing before it says what it is, and
 * the last such word before it wins ("car charger" is a charger).
 */
export function guessCategory(item: ItemWords): string {
  if (item.kind === "cars") return inText(item.name) === "car_parts" ? "car_parts" : "cars";
  if (item.kind === "car_rental") return "car_rental";
  if (item.kind === "houses") return "houses";
  const found =
    inText(item.name) ??
    (item.nameAm ? inText(item.nameAm) : null) ??
    (item.shopCategory ? inText(item.shopCategory) : null);
  if (found) {
    // A shirt for women goes with women's clothes; shoes stay shoes.
    if (CLOTHING.has(found) && item.forWhom && GENERAL_FOR[item.forWhom]) return GENERAL_FOR[item.forWhom]!;
    return found;
  }
  if (item.kind === "phones") return "phones";
  const made = item.brand ? BRAND_MAKES[item.brand] : undefined;
  if (made) return made;
  // "Selam Shoes" sells shoes, whatever one of them is called.
  const sold = item.shopName ? categoryIn(item.shopName) : null;
  if (sold && !["home", "houses", "cars", "car_rental", "other"].includes(sold)) return sold;
  if (item.kind === "clothes") return (item.forWhom && GENERAL_FOR[item.forWhom]) || "clothes";
  return "other";
}

const CUT_RE = /\b(?:for|with|from|by|ለ)\b|[,(\-–—|/]/;

function inText(text: string): string | null {
  const clean = cleanText(text);
  const cut = clean.search(CUT_RE);
  const head = cut > 0 ? clean.slice(0, cut) : clean;
  return categoryIn(head) ?? (cut > 0 ? categoryIn(clean.slice(cut)) : null);
}

/** The category the last telling word of a text belongs to ("coffee table" is a table). */
export function categoryIn(text: string): string | null {
  const parts = tokensOf(text).flatMap((t) => t.parts);
  let last: string | null = null;
  for (let i = 0; i < parts.length;) {
    const hit = CATEGORY_WORDS.match(parts, i);
    if (hit) last = hit.value;
    i += hit?.length ?? 1;
  }
  return last;
}
