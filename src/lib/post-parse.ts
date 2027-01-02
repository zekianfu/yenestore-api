/**
 * Reads a shop's Telegram post (POSTS BECOME ITEMS, design-renders-2027-01-01-six/1-posts.png): the
 * name, the price and the sizes, in English or Amharic. Phone numbers, @names and links are left out.
 *
 * It never guesses: a post with no price, or with several that could each be the one, gets none, and
 * the shop says what it is. Pure, so it is tested without Telegram or a database.
 */

export type MarkKind = "name" | "price" | "size" | "left";
/** Where a part stands in the post (UTF-16 places, as JavaScript and Telegram count). */
export interface Mark {
  kind: MarkKind;
  from: number;
  to: number;
}
export interface ReadPost {
  name: string;
  priceSantim: number | null;
  /** Several prices, or "from 500": only the shop knows which. */
  unsure: boolean;
  sizes: string[];
  /** In order, never overlapping. */
  marks: Mark[];
}
type Span = [from: number, to: number];

const MAX_NAME = 120;
/** As many as an item can have of one option (lib/shop-types.ts). */
const MAX_SIZES = 12;
const MAX_SANTIM = 100_000_000_000;

/** The same length with these places emptied, so what is found later keeps its place. */
function blank(text: string, spans: Span[]): string {
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + out.slice(a, b).replace(/[^\n]/g, " ") + out.slice(b);
  return out;
}
/** Emptied too, but as an end: nothing is read across it. */
function cut(text: string, spans: Span[]): string {
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + out.slice(a, b).replace(/[^\n]/g, "\0") + out.slice(b);
  return out;
}
const spansOf = (text: string, re: RegExp): Span[] =>
  [...text.matchAll(re)].filter((m) => m[0]).map((m) => [m.index, m.index + m[0].length]);

// ── What is left out ─────────────────────────────────────────

const LINKS = [
  /\b(?:https?:\/\/|www\.|tg:\/\/)\S+/giu,
  /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu,
  /\b(?:t|telegram)\.me\/\S+/giu,
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|et|me|shop|store|io|app|link)\b(?:\/\S*)?/giu,
  /(?<![\w@])@[A-Za-z]\w{3,31}\b/gu,
];
const PHONE_SIGN = String.raw`(?:[☎📞📱📲🤙✆]\uFE0F?\s*)?`;
/** +251 9…, 09…, 07…, an office line (011…), and anything else with nine digits or more. */
const PHONE = new RegExp(
  `${PHONE_SIGN}(?<![\\d.,])(?:\\+?\\(?251\\)?[\\s.-]?0?|0)[1-9](?:[\\s./-]{0,2}\\d){7,8}(?![\\d])`,
  "gu",
);
const LONG_NUMBER = new RegExp(`${PHONE_SIGN}(?<![\\d.,])\\+?\\d{9,15}(?![\\d])`, "gu");

// ── Numbers ──────────────────────────────────────────────────

const GEEZ: Record<string, number> = Object.fromEntries(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 10_000].map((n, i) => [
    String.fromCharCode(0x1369 + i),
    n,
  ]),
);
/** ፫፻ is 300, ፴፪፻ is 3,200, ፼ is 10,000. */
function geezNumber(s: string): number {
  let all = 0;
  let part = 0;
  for (const ch of s) {
    const n = GEEZ[ch]!;
    if (n === 10_000) {
      all += (part || 1) * n;
      part = 0;
    } else part = n === 100 ? (part || 1) * 100 : part + n;
  }
  return all + part;
}
/** "3,200", "3.200", "3 200", "3200.50", ፫፻. Spaces are read as part of a number only in threes. */
const NUMBER = String.raw`(?:\d{1,3}(?:[,.'’\u00a0 ]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?|[\u1369-\u137c]+)`;
function valueOf(raw: string): number {
  if (/^[\u1369-\u137c]+$/.test(raw)) return geezNumber(raw);
  const s = raw.replace(/[,'’\u00a0 ]/g, "");
  // One dot and three digits after it: a thousand written with a dot.
  return Number(/^\d{1,3}(?:\.\d{3})+$/.test(s) ? s.replace(/\./g, "") : s);
}

// ── Sizes ────────────────────────────────────────────────────

const LETTERS = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "3XL", "4XL", "5XL"];
const letterSize = (s: string): string => {
  const u = s.toUpperCase();
  return u === "2XL" ? "XXL" : u === "XXXL" ? "3XL" : u === "XXXXL" ? "4XL" : u;
};
const LETTER = String.raw`(?:XXXXL|XXXL|XXL|XXS|XS|XL|[2-5]XL|S|M|L)`;
const NUM = String.raw`\d{1,2}(?:\.5)?`;
/** A space, but never the end of a line: the next line says something else. */
const SP = String.raw`[^\S\n]`;
const TO = `${SP}*(?:[-–—~_]|\\bto\\b|\\btill?\\b|\\buntil\\b|እስከ)${SP}*`;
const AND = `${SP}*(?:[,،፣፤/|&+•.]|\\band\\b|\\bor\\b|እና|እናም|ና)${SP}*|${SP}+`;
const SIZE_WORD = String.raw`(?:(?<![\p{L}])(?:available\s+)?(?:sizes?|sz)(?![\p{L}])|(?<![\u1200-\u137f])(?:በ?ሳይዝ|በ?ሳይዞች|መጠን|መጠኖች|ልክ|ቁጥር|ቁጥሮች))`;
const SAID = String.raw`\s*(?:[:፦፡=\-–—.]|\bis\b|\bare\b|available|👉)*\s*(?:from\s+|ከ\s*)?`;
/** A number that is really a length, an age or a weight. */
const NOT_SIZE = String.raw`(?!,\d{3}|[^\S\n]*(?:%|"|”|″|inch|inches|cm|mm|m²|kg|g\b|gb|tb|ml|years?|yrs?|months?|days?|hours?|min|pcs|pieces?|people|ዓመት|አመት|ወር|ቀን|ደቂቃ|ሰው|ፍሬ|ኪሎ|ሜትር|birr|br\b|etb|ብር|k\b|ሺ))`;
const one = (v: string) => `(?<![\\p{L}\\d])${v}(?![\\p{L}\\d])`;
const LETTER_LIST = `${one(LETTER)}(?:(?:${TO}|${AND})${one(LETTER)})*`;

/** After the word "size": letters or numbers. */
const SIZE_SAID = new RegExp(
  `(${SIZE_WORD}${SAID})(${LETTER_LIST}|(?<![\\p{L}\\d])${NUM}(?![\\p{L}\\d])${NOT_SIZE}(?:(?:${TO}|${AND})${one(NUM)}${NOT_SIZE})*)`,
  "giu",
);
/** Inside a line, without the word: "40-44", "ከ37-41", or three or more ("46/48/50"). */
const SHOE = String.raw`(?:3[4-9]|4\d|5[0-8])`;
const SIZE_NUMBERS = new RegExp(
  `(?<![\\p{Script=Latin}\\d.,])(?:${SHOE}${TO}${SHOE}|${SHOE}(?:(?:${AND})${SHOE}){2,})(?![\\p{L}\\d])${NOT_SIZE}`,
  "gu",
);
/** Without it: two letter sizes or more ("S/M/L"), or one nobody writes for anything else (XL). */
const SIZE_BARE = new RegExp(
  `${one(LETTER)}(?:(?:${TO}|${AND})${one(LETTER)})+|(?<![\\p{L}\\d])(?:XXS|XS|XL|XXL|XXXL|XXXXL|[2-5]XL)(?![\\p{L}\\d])`,
  "gu",
);
/** A line with nothing but shoe or clothes numbers: "40-44", "38, 39, 40". */
const SIZE_LINE = new RegExp(
  `^${SP}*((?:1[6-9]|[2-5]\\d)(?:(?:${TO}|${AND})(?:1[6-9]|[2-5]\\d))+)${SP}*$`,
  "gmu",
);

/** "S to XL" → S, M, L, XL; "40-44" → 40, 41, 42, 43, 44; "38, 40" as they are. */
function sizesIn(list: string): string[] {
  const parts = [
    ...list.matchAll(new RegExp(`(${TO})?(?<![\\p{L}\\d])(${LETTER}|${NUM})(?![\\p{L}\\d])`, "giu")),
  ];
  const out: string[] = [];
  for (const [, to, raw] of parts) {
    const v = letterSize(raw!);
    const last = out[out.length - 1];
    if (to && last) {
      const a = LETTERS.indexOf(last);
      const b = LETTERS.indexOf(v);
      if (a >= 0 && b > a) out.push(...LETTERS.slice(a + 1, b));
      else if (a < 0 && b < 0 && Number(v) > Number(last))
        for (let n = Math.floor(Number(last)) + 1; n < Number(v); n++) out.push(String(n));
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

// ── Prices ───────────────────────────────────────────────────

const BIRR = String.raw`(?:birrs?|brr|br|etb|ብር|ብሩ)(?![\p{L}])|\/=`;
const BIRR_BEFORE = /(?:^|[^\p{L}])(?:etb|birr|br|ብር)\s*[:.=፦]?\s*$/iu;
const LABEL_BEFORE =
  /(?:(?:^|[^\p{L}])(?:price|prices|cost|costs|only|for|now|wag?a)|ዋጋ|ዋጋው|ዋጋቸው|በ|አሁን|በቅናሽ|[💵💰💲🏷💴🤑]\uFE0F?)\s*(?:[:፦፡=\-–—>.]|only|is|now|just|ብቻ|👉|➡️?)*\s*$/iu;
/** Said only of a price: "for 6" and "now" can be about something else. */
const PRICE_WORD =
  /(?:(?:^|[^\p{L}])(?:price|prices|cost|costs|wag?a)|ዋጋ|ዋጋው|ዋጋቸው|[💵💰💲🏷💴🤑]\uFE0F?)\s*(?:[:፦፡=\-–—>.]|only|is|now|just|ብቻ|አሁን|👉|➡️?)*\s*$/iu;
/** "Code 10234", "No. 512": never money. */
const CODE_BEFORE =
  /(?:(?:^|[^\p{L}])(?:code|no|nr|number|model|ref|art|id|item|series)|ኮድ|#)\s*[.:፦#-]*\s*$/iu;
const TIMES = String.raw`(?:k(?![\p{L}])|ሺህ?|million(?![\p{L}])|m(?![\p{L}²])|ሚሊ[ዮየ]ን)`;
/** What stands after a number that is not money. */
const UNIT =
  /^\s*(?:%|"|”|″|°|×|x\s?\d|[-–]?\s?(?:gb|tb|mb|ghz|hz|mah|mp|inch|inches|cm|mm|meters?|metres?|km|kg|gram|grams|gm|g|ml|liters?|litres?|lit|l|watts?|w|volts?|v|pcs|pieces?|pairs?|years?|yrs?|months?|weeks?|days?|hours?|hrs?|am|pm|th|st|nd|rd|floor|bedrooms?|seats?|cc|usd|dollars?|%)(?![\p{L}])|\$|ፐርሰንት|ዓመት|አመት|ወር|ቀን|ሰዓት|ሰአት|ኪሎ|ሜትር|ሴ\.?ሜ|ሊትር|ካሬ|ኪ\.?ሜ|ጂቢ|ኛ|ፍሬ|ጥንድ|ሰው)/iu;
/** Said of a number that is not the item's price. */
const OTHER_MONEY =
  /(?:deliver\w*|shipping|transport\w*|fees?|worth|regions?|outside addis|deposit|advance|pre-?pay\w*|save|off|discount of|above|over|orders? (?:of|over|above)|minimum|ማድረሻ|ማድረስ|ትራንስፖርት|ክልል|ዴሊቨሪ|ዲሊቨሪ|ደሊቨሪ|ቅድሚያ|ቀብድ|መላኪያ|በላይ)[^\d\n\u1369-\u137c]{0,24}$/iu;
const OTHER_AFTER =
  /^\s*(?:off\b|discount\b|(?:for |as )?(?:the )?(?:delivery|shipping|transport|deposit)\b|ቅናሽ|እናደርሳለን|እንልካለን|ማድረሻ|ቀብድ|ቅድሚያ|በላይ|የማድረሻ)/iu;
const OLD_BEFORE =
  /(?:(?:^|[^\p{L}])(?:was|before|old(?: price)?|instead of|normal(?:ly)?|regular(?: price)?|original(?: price)?|used to be)|የነበረ|ከነበረው?|በፊት|የድሮ|የቀድሞ|መደበኛ ዋጋ)[^\d\n\u1369-\u137c]{0,16}$/iu;
const OLD_AFTER = /^\s*(?:የነበረ|ነበር|ይሸጥ የነበረ|before\b)/iu;
const NOW_BEFORE =
  /(?:(?:^|[^\p{L}])(?:now|new price|discounted(?: price)?|discount price|sale(?: price)?|only|offer)|አሁን|በቅናሽ|የቅናሽ ዋጋ|ወደ|አዲስ ዋጋ)[^\d\n\u1369-\u137c]{0,16}$/iu;
/** "from 500", "starting 500", "ከ500 ጀምሮ": the real one depends. */
const FROM_BEFORE =
  /(?:(?:^|[^\p{L}])(?:from|starting(?: (?:from|at))?|starts (?:from|at)))[^\d\n\u1369-\u137c]{0,12}$/iu;
const FROM_AFTER = /^\s*(?:ጀምሮ|ጀምር|\+|and up\b|and above\b|up\b)/iu;
/** "2 for 500", "3 ፍሬ 1,000": a price for several. */
const SEVERAL_BEFORE =
  /(?<!\d)(?:[2-9]|\d{2})\s*(?:for|pcs|pieces|pairs?|ፍሬ|ጥንድ)\s*(?:for|only|=|በ|[:፦-])?\s*$/iu;

interface Found {
  value: number;
  span: Span;
  /** With the word and the currency around it. */
  wide: Span;
  strong: boolean;
  label: boolean;
  /** After a word for the price itself. */
  word: boolean;
  alone: boolean;
  /** A number with nothing said about it, which could be a price too. */
  bare: boolean;
  old: boolean;
  now: boolean;
  unsure: boolean;
}

function pricesIn(text: string): Found[] {
  const out: Found[] = [];
  const re = new RegExp(
    `(?<![\\d\\p{L}]|\\d[.,])(${NUMBER})(?:\\s?(${TIMES})(?:\\s?(\\d{1,3})(?=\\s*(?:${BIRR})))?)?(\\s*(?:${BIRR}))?|(?<=[በከ])(${NUMBER})(\\s*(?:${BIRR}))?`,
    "giu",
  );
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[5])!;
    const from = m.index;
    const lineAt = text.lastIndexOf("\n", from - 1) + 1;
    const lineEnd = ((e) => (e < 0 ? text.length : e))(text.indexOf("\n", from));
    const before = text.slice(lineAt, from);
    const birr = m[4] ?? m[6];
    const end = from + m[0].length;
    const after = text.slice(end, lineEnd);
    const times = m[2]?.toLowerCase();
    const strong = Boolean(birr) || BIRR_BEFORE.test(before);
    const label = LABEL_BEFORE.test(before);
    const now = NOW_BEFORE.test(before);
    // "10k" or "5 m" alone may be anything.
    if (times && /^[km]$/.test(times) && !strong && !label) continue;
    if (!strong && (UNIT.test(after) || /\$\s*$/.test(before))) continue;
    if (!strong && !label && CODE_BEFORE.test(before)) continue;
    if (OTHER_MONEY.test(before) || (birr && OTHER_AFTER.test(after))) continue;
    let value = valueOf(raw);
    if (times) value *= /^(?:m|million|ሚ)/.test(times) ? 1_000_000 : 1_000;
    if (m[3]) value += Number(m[3]);
    if (!(value > 0) || value * 100 > MAX_SANTIM) continue;
    const said = [LABEL_BEFORE, OLD_BEFORE, NOW_BEFORE, FROM_BEFORE, SEVERAL_BEFORE, BIRR_BEFORE]
      .map((w) => w.exec(before)?.index ?? before.length)
      .reduce((a, b) => Math.min(a, b));
    out.push({
      value: Math.round(value * 100),
      span: [from, birr ? end - birr.length : end],
      wide: [lineAt + said, end],
      strong,
      label,
      word: PRICE_WORD.test(before),
      bare: !strong && !label && value >= 100 && !(value >= 1950 && value <= 2035),
      alone: !/[\p{L}\d]/u.test(before) && !/[\p{L}\d]/u.test(after) && value >= 50,
      old:
        (OLD_BEFORE.test(before) && !now) ||
        OLD_AFTER.test(after) ||
        (/ከ\s*$/.test(before) && /ወደ/.test(after)),
      now,
      // "12,00" is 12 or 1,200.
      unsure:
        /^[.,]\d/.test(text.slice(end, lineEnd)) ||
        FROM_BEFORE.test(before) ||
        FROM_AFTER.test(after) ||
        SEVERAL_BEFORE.test(before),
    });
  }
  // "1,500 - 2,000 birr": the currency is said once, for both.
  for (let i = out.length - 2; i >= 0; i--)
    if (out[i + 1]!.strong && BETWEEN.test(text.slice(out[i]!.wide[1], out[i + 1]!.span[0])))
      out[i]!.strong = true;
  return out;
}
const BETWEEN = new RegExp(`^(?:${TO}|${SP}*[/,]${SP}*)$`, "iu");

/** The item's price among the numbers, or why there is none. */
function choose(all: Found[]): { price: Found | null; unsure: boolean; shown: Found[] } {
  // "Price: 3,200" counts as much as "150 birr": when they differ, the shop says which it is.
  const sure = all.some((f) => f.strong) ? all.filter((f) => f.strong || (f.word && f.value >= 50_00)) : [];
  const said = sure.length ? sure : all.filter((f) => f.label);
  const from = said.length ? said : all.filter((f) => f.alone);
  let left = from.filter((f) => !f.old);
  const different = (l: Found[]) => new Set(l.map((f) => f.value)).size;
  // "Price 4,000, now 3,200": the one it costs now.
  if (different(left) > 1) {
    const now = left.filter((f) => f.now);
    if (different(now) === 1) left = now;
  }
  if (!left.length) return { price: null, unsure: false, shown: [] };
  if (different(left) > 1 || left.some((f) => f.unsure)) return { price: null, unsure: true, shown: left };
  const price = left[0]!;
  // "Small 900, big 1,300 birr": birr is said once, and the other may be a price as well.
  const other = left.some((f) => f.word) ? [] : all.filter((f) => f.bare && f.value * 3 > price.value);
  if (other.some((f) => f.value !== price.value))
    return { price: null, unsure: true, shown: [...other, price] };
  return { price, unsure: false, shown: [price] };
}

// ── The name ─────────────────────────────────────────────────

const PICTURE = String.raw`(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F|\u200D|\u20E3|[•●▪■◆◇★☆✦✧✓✔❖➤➢►▶→⇒━─=_*|~])`;
/** Lines that are never an item's name. */
const NOT_NAME = new RegExp(
  `^(?:${[
    "new(?: (?:arrivals?|items?|stock|collection|in))?",
    "(?:brand new|original|quality|high quality|best quality|hot sale|big sale|sale|discount|promo\\w*|offer)",
    "(?:now )?available(?: (?:now|in|sizes?|colou?rs?|at).*)?",
    "(?:free )?delivery.*|we deliver.*|free shipping.*",
    "(?:contact|call|inbox|ask|order|dm|text|message|join|follow|visit|share|forward|address|location|open|working hours?|for more|more info|channel|telegram|phone|tel|mobile|shop|our).*",
    "(?:price|prices|size|sizes|colou?rs?|material|brand|condition|quantity|stock|limited)(?:\\s*[:=-].*)?",
    "(?:good|hello|hi|dear|happy|thank|thanks|welcome|selam).*",
    "only.*|in stock.*|sold(?: out)?|last (?:one|piece).*",
  ].join("|")})$`,
  "iu",
);
const NOT_NAME_AM =
  /^(?:አዲስ(?: (?:እቃ|ዕቃ|የገባ|ገባ).*)?|በቅናሽ|ቅናሽ|ታላቅ ቅናሽ.*|ጥራት ያለው|ኦርጅናል|(?:ዋጋ|ዋጋው|ሳይዝ|መጠን|ቁጥር|ቀለም|ቀለሞች|ከለር)(?:\s*[:፦=-].*)?|(?:አድራሻ|ስልክ|ለማዘዝ|ይደውሉ|ይዘዙ|ለበለጠ|ቻናል|ያሉበት|ያሉን|ነፃ|ነጻ|ዴሊቨሪ|ማድረሻ|እናደርሳለን|እንልካለን|ሰላም|እንኳን|ውድ|ይቀላቀሉ|ማሳሰቢያ|ብቻ|አሁን|ገብቷል|እጃችን).*)$/u;
const NAME_LABEL = /^(?:name|item|product|model|title|ስም|የእቃው ስም|የዕቃው ስም|እቃ|ዕቃ|ዓይነት|አይነት)\s*[:፦=-]\s*/iu;
const TAIL = /(?:[\s,፣·-]+(?:new|new arrivals?|available|original|only|now|አዲስ|ብቻ|አለን|አለ|ከ|በ))+$/iu;
/** "20% discount", "$35", "#kemis": said about the item, not its name. */
const NOT_IN_NAME =
  /\d{1,2}\s?%(?:\s*(?:off|discount|ቅናሽ))?|[$€]\s?\d[\d,.]*|\d[\d,.]*\s?(?:[$€]|usd\b)|#[\p{L}\p{N}_]+/giu;
const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;

/** The first words of the post that can be a name, with their place. `free` has the rest emptied. */
function nameIn(free: string): { name: string; span: Span } | null {
  let at = 0;
  for (const line of free.split("\n")) {
    const start = at;
    at += line.length + 1;
    // What was taken out, and pictures, cut a line in pieces.
    const pieces = [...line.matchAll(new RegExp(`(?:(?!${PICTURE}|\\0).)+`, "gu"))];
    for (const p of pieces) {
      let from = start + p.index;
      let words = p[0];
      const trim = () => {
        const cut = /^[\s\p{P}\p{S}]+/u.exec(words)?.[0].length ?? 0;
        from += cut;
        // An opening bracket inside keeps its closing one.
        words = words.slice(cut).replace(/[\s\p{P}\p{S}]+$/u, (e) => (/^\)/.test(e) ? ")" : ""));
      };
      trim();
      const label = NAME_LABEL.exec(words)?.[0].length ?? 0;
      from += label;
      words = words.slice(label).replace(TAIL, "");
      trim();
      if (letters(words) < 2 || NOT_NAME.test(words) || NOT_NAME_AM.test(words)) continue;
      // A whole sentence is a description: its first part is the name.
      if (words.length > 60) {
        const stop = words.slice(10).search(/[.,;:!?።፣፤፦]\s|\s[-–—]\s|\s(?:with|for|available|የሆነ)\s/u);
        if (stop >= 0) words = words.slice(0, stop + 10);
      }
      if (words.length > MAX_NAME)
        words = words.slice(0, words.lastIndexOf(" ", MAX_NAME)) || words.slice(0, MAX_NAME);
      return { name: words.replace(/\s+/g, " ").trim(), span: [from, from + words.trimEnd().length] };
    }
  }
  return null;
}

// ── Together ─────────────────────────────────────────────────

/** `struck`: what Telegram shows crossed out, which is never today's price. */
export function readPost(text: string, struck: Span[] = []): ReadPost {
  const left: Span[] = [];
  let rest = text;
  for (const re of [...LINKS, PHONE, LONG_NUMBER]) {
    const found = spansOf(rest, re);
    left.push(...found);
    rest = blank(rest, found);
  }
  const noOld = blank(rest, struck);

  const sizeMarks: Span[] = [];
  const sizeWide: Span[] = [];
  const sizes: string[] = [];
  const addSizes = (list: string, from: number, wideFrom: number) => {
    const found = sizesIn(list);
    if (!found.length) return;
    sizeMarks.push([from, from + list.trimEnd().length]);
    sizeWide.push([wideFrom, from + list.length]);
    for (const s of found) if (!sizes.includes(s)) sizes.push(s);
  };
  for (const m of noOld.matchAll(SIZE_SAID)) addSizes(m[2]!, m.index + m[1]!.length, m.index);
  for (const re of [SIZE_LINE, SIZE_BARE, SIZE_NUMBERS]) {
    if (sizes.length) break;
    for (const m of noOld.matchAll(re)) addSizes(m[0], m.index, m.index);
  }

  const money = blank(noOld, sizeWide);
  const all = pricesIn(money);
  const { price, unsure, shown } = choose(all);

  // What was taken is a cut in the line, not a space.
  const taken = [
    ...left,
    ...sizeWide,
    ...all.filter((f) => f.strong || f.label || f.alone).map((f) => f.wide),
  ];
  const free = cut(rest, [...taken, ...spansOf(rest, NOT_IN_NAME)]);
  // A post named only by a hashtag: better that than no name.
  const name = nameIn(free) ?? nameIn(cut(rest, taken));

  const marks: Mark[] = [
    ...left.map(([from, to]) => ({ kind: "left" as const, from, to })),
    ...sizeMarks.map(([from, to]) => ({ kind: "size" as const, from, to })),
    ...shown.map((f) => ({ kind: "price" as const, from: f.span[0], to: f.span[1] })),
    ...(name ? [{ kind: "name" as const, from: name.span[0], to: name.span[1] }] : []),
  ].sort((a, b) => a.from - b.from);
  return {
    name: name?.name ?? "",
    priceSantim: price?.value ?? null,
    unsure,
    // More than an item can have: the shop chooses.
    sizes: sizes.length > MAX_SIZES ? [] : sizes,
    marks: marks.filter((m, i) => i === 0 || m.from >= marks[i - 1]!.to),
  };
}
