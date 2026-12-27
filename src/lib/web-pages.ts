/**
 * The public web pages at the short-link address (owner, 27 Dec: SEO and AI search).
 *
 * Every visitor gets the same page, people and search engines alike (no redirect, no cloaking),
 * ending in "Open in Telegram". English at the plain address, Amharic at ?hl=am, linked to each
 * other (with no ?hl, a phone set to Amharic gets Amharic: routes/short.ts). Each page carries schema.org data (JSON-LD) so search engines and AI tools can read the
 * shop, its items and their prices exactly.
 *
 * Built only from values escaped here, so a shop's name can never become markup. The pages run
 * no scripts; the JSON-LD block is data (never run), with "<" escaped so it can't close the tag.
 */
import { formatEtb } from "./money";

export type Hl = "en" | "am";

export interface PageCtx {
  /** The site's own address, without a trailing slash: https://yenestore.net */
  base: string;
  bot: string;
  hl: Hl;
}

export const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );
const e = escapeHtml;

/** One of our pages: `path` is "/" or "/<shop>" or "/<shop>/<item>". */
export const pageUrl = (ctx: Pick<PageCtx, "base">, path: string, hl: Hl) =>
  `${ctx.base}${path}${hl === "am" ? "?hl=am" : ""}`;

/**
 * Opens the Telegram app straight on our bot's Mini App, never Telegram Web in the browser
 * (owner, 27 Dec: the site only shows information). The value is always one checked by the
 * caller or read from the database.
 */
export const telegramLink = (bot: string, startapp: string) =>
  startapp ? `tg://resolve?domain=${bot}&startapp=${startapp}` : `tg://resolve?domain=${bot}&startapp`;

/** Our bot's public profile address, for data that names it (never a button). */
export const botProfile = (bot: string) => `https://t.me/${bot}`;

/** For people without the Telegram app: the official download page. */
export const GET_TELEGRAM = "https://telegram.org/apps";

// ── Words ───────────────────────────────────────────────────

const W = {
  tagline: {
    en: "Shops in Telegram. Order in a few taps, pay when it arrives.",
    am: "ሱቆች በቴሌግራም። በጥቂት ንክኪዎች ይዘዙ፣ ሲደርስ ይክፈሉ።",
  },
  motto: { en: "Breaking the limits", am: "ገደቡን መስበር" },
  heroA: { en: "Shop without", am: "ያለ ገደብ" },
  heroB: { en: "limits.", am: "ይገበዩ።" },
  feats: {
    en: [
      ["Cash on delivery", "Pay when it arrives"],
      ["No app to install", "Opens in Telegram"],
      ["Delivery or pickup", "Your choice"],
    ],
    am: [
      ["ሲደርስ ክፍያ", "ሲደርስ ይክፈሉ"],
      ["መተግበሪያ አያስፈልግም", "በቴሌግራም ይከፈታል"],
      ["ማድረስ ወይም መውሰድ", "እርስዎ ይመርጣሉ"],
    ],
  },
  cashOnDelivery: { en: "Cash on delivery", am: "ሲደርስ ክፍያ" },
  statShops: { en: "open shops", am: "ክፍት ሱቆች" },
  statItems: { en: "items on sale", am: "ለሽያጭ የቀረቡ ዕቃዎች" },
  statKinds: { en: "kinds of shop", am: "የሱቅ ዓይነቶች" },
  heroLede: {
    en: "From Merkato to Bole: phones, clothes, cars and houses, right inside Telegram. Nothing to install, pay when it arrives.",
    am: "ከመርካቶ እስከ ቦሌ፣ ስልኮች፣ አልባሳት፣ መኪኖችና ቤቶች በቴሌግራም ውስጥ። ምንም መተግበሪያ አይጫኑ፣ ሲደርስ ይክፈሉ።",
  },
  kindsTitle: { en: "One place for every kind of shop", am: "ለሁሉም ዓይነት ሱቅ አንድ ቦታ" },
  kindsText: {
    en: "Shops of every kind open here.",
    am: "የሁሉም ዓይነት ሱቆች እዚህ ይከፈታሉ።",
  },
  newItems: { en: "New in shops", am: "በሱቆች አዲስ" },
  allQuestions: { en: "All questions", am: "ሁሉም ጥያቄዎች" },
  openTelegram: { en: "Open in Telegram", am: "በቴሌግራም ክፈት" },
  openShopTelegram: { en: "Open the shop in Telegram", am: "ሱቁን በቴሌግራም ክፈት" },
  orderTelegram: { en: "Order in Telegram", am: "በቴሌግራም ይዘዙ" },
  askTelegram: { en: "Ask the seller in Telegram", am: "ሻጩን በቴሌግራም ይጠይቁ" },
  applyTelegram: { en: "Apply in Telegram", am: "በቴሌግራም ያመልክቱ" },
  openYourShop: { en: "Open your shop", am: "ሱቅዎን ይክፈቱ" },
  payOnDelivery: { en: "Pay cash when it arrives.", am: "ሲደርስ በጥሬ ገንዘብ ይክፈሉ።" },
  orderNote: {
    en: "Order in a few taps and pay cash when it arrives.",
    am: "በጥቂት ንክኪዎች ይዘዙ፣ ሲደርስ በጥሬ ገንዘብ ይክፈሉ።",
  },
  askNote: { en: "Ask the seller directly in Telegram.", am: "ሻጩን በቀጥታ በቴሌግራም ይጠይቁ።" },
  howItWorks: { en: "How it works", am: "እንዴት ይሠራል" },
  steps: {
    en: [
      "Open a shop: it opens inside Telegram, no app to install.",
      "Pick what you want and order in a few taps.",
      "The shop confirms and delivers, or you pick it up. Pay cash when it arrives.",
    ],
    am: [
      "ሱቁን ይክፈቱ፤ በቴሌግራም ውስጥ ይከፈታል፣ መተግበሪያ መጫን አያስፈልግም።",
      "የሚፈልጉትን ይምረጡና በጥቂት ንክኪዎች ይዘዙ።",
      "ሱቁ ያረጋግጣል፣ ያደርሳል ወይም እርስዎ ይወስዳሉ። ሲደርስ በጥሬ ገንዘብ ይክፈሉ።",
    ],
  },
  shopsOn: { en: "Shops on Yene Store", am: "በየኔ ስቶር ያሉ ሱቆች" },
  forSellers: { en: "Have a shop?", am: "ሱቅ አለዎት?" },
  forSellersText: {
    en: "Open your own shop inside Telegram in minutes, take orders and get paid cash on delivery.",
    am: "የራስዎን ሱቅ በቴሌግራም ውስጥ በደቂቃዎች ይክፈቱ፣ ትዕዛዞችን ይቀበሉ፣ ሲደርስ በጥሬ ገንዘብ ይከፈልዎታል።",
  },
  items: { en: "Items", am: "ዕቃዎች" },
  noItems: { en: "No items on sale yet.", am: "እስካሁን ለሽያጭ የቀረበ ዕቃ የለም።" },
  moreItems: { en: "See every item in the shop on Telegram.", am: "ሁሉንም ዕቃዎች በቴሌግራም ሱቁ ውስጥ ይመልከቱ።" },
  soldOut: { en: "Sold out", am: "ተሽጧል" },
  inStock: { en: "In stock", am: "አለ" },
  from: { en: "from", am: "ከ" },
  perDay: { en: "/ day", am: "/ ቀን" },
  perMonth: { en: "/ month", am: "/ ወር" },
  reviews: { en: "reviews", am: "ግምገማዎች" },
  review: { en: "review", am: "ግምገማ" },
  verified: { en: "Verified shop", am: "የተረጋገጠ ሱቅ" },
  choices: { en: "Choices", am: "ምርጫዎች" },
  details: { en: "Details", am: "ዝርዝሮች" },
  description: { en: "Description", am: "መግለጫ" },
  soldBy: { en: "Sold by", am: "ሻጭ" },
  seeShop: { en: "See the shop", am: "ሱቁን ይመልከቱ" },
  aboutFaq: { en: "About and FAQ", am: "ስለ እኛ እና ጥያቄዎች" },
  telegramBot: { en: "Yene Store on Telegram", am: "የኔ ስቶር በቴሌግራም" },
  notFoundTitle: { en: "This page isn't available", am: "ይህ ገጽ አይገኝም" },
  notFoundText: {
    en: "The shop may be closed for now, or the link may be mistyped.",
    am: "ሱቁ ለጊዜው ተዘግቶ ሊሆን ይችላል፣ ወይም ሊንኩ በስህተት ተጽፎ ሊሆን ይችላል።",
  },
  itemGoneTitle: { en: "This item is no longer available", am: "ይህ ዕቃ ከአሁን በኋላ አይገኝም" },
  itemGoneText: { en: "The shop still has other items.", am: "ሱቁ ሌሎች ዕቃዎች አሉት።" },
  busyText: {
    en: "Lots of visits right now. Try again in a minute, or open it in Telegram.",
    am: "አሁን ብዙ ጎብኚዎች አሉ። ከአንድ ደቂቃ በኋላ እንደገና ይሞክሩ፣ ወይም በቴሌግራም ይክፈቱት።",
  },
  goHome: { en: "Yene Store home", am: "የኔ ስቶር መነሻ" },
  getApp: { en: "No Telegram? Get the app", am: "ቴሌግራም የለዎትም? መተግበሪያውን ያውርዱ" },
  applyTitle: { en: "Open your shop on Yene Store", am: "ሱቅዎን በየኔ ስቶር ይክፈቱ" },
  applyIntro: {
    en: "Sell to everyone on Telegram. Your shop gets its own link, takes orders and is paid cash on delivery.",
    am: "በቴሌግራም ላይ ላለ ሁሉ ይሽጡ። ሱቅዎ የራሱ ሊንክ ያገኛል፣ ትዕዛዝ ይቀበላል፣ ሲደርስ በጥሬ ገንዘብ ይከፈለዋል።",
  },
  applyWhat: { en: "What you get", am: "የሚያገኙት" },
  applyPoints: {
    en: [
      "A QR code and a ready post to share your shop.",
      "Products with photos, prices, versions and stock.",
      "Orders and messages in Telegram, delivery or pickup, cash on delivery.",
      "Followers, reviews and a verified badge as your shop grows.",
      "Phones, clothes and general shops, and cars, rentals and houses where buyers ask you first.",
    ],
    am: [
      "ሱቅዎን ለማጋራት QR ኮድ እና የተዘጋጀ ፖስት።",
      "ምርቶች ከፎቶ፣ ዋጋ፣ ዓይነቶች እና ክምችት ጋር።",
      "ትዕዛዞች እና መልዕክቶች በቴሌግራም፣ ማድረስ ወይም መውሰድ፣ ሲደርስ ክፍያ።",
      "ሱቅዎ ሲያድግ ተከታዮች፣ ግምገማዎች እና የተረጋገጠ ባጅ።",
      "የስልክ፣ የልብስ እና አጠቃላይ ሱቆች፣ እንዲሁም ገዢዎች መጀመሪያ የሚጠይቁባቸው መኪና፣ ኪራይ እና ቤት።",
    ],
  },
  applySteps: { en: "How to open", am: "እንዴት እንደሚከፈት" },
  applyStepList: {
    en: [
      "Apply in Telegram with your shop's name, what it sells and a trade licence (or an ID for home sellers).",
      "Yene Store staff check your request.",
      "Once approved, add your products and open your shop.",
    ],
    am: [
      "በቴሌግራም በሱቅዎ ስም፣ በሚሸጠው እና በንግድ ፈቃድ (ለቤት ሻጮች መታወቂያ) ያመልክቱ።",
      "የየኔ ስቶር ሠራተኞች ጥያቄዎን ይመረምራሉ።",
      "ከጸደቀ በኋላ ምርቶችዎን ያስገቡና ሱቅዎን ይክፈቱ።",
    ],
  },
  aboutTitle: { en: "About Yene Store", am: "ስለ የኔ ስቶር" },
  aboutIntro: {
    en: 'Yene Store (የኔ ስቶር, "my store") is a marketplace inside Telegram for shops in Ethiopia. Every shop has its own link; buyers order in a few taps and pay cash when the order arrives.',
    am: "የኔ ስቶር በኢትዮጵያ ላሉ ሱቆች በቴሌግራም ውስጥ የሚሠራ ገበያ ነው። እያንዳንዱ ሱቅ የራሱ ሊንክ አለው፤ ገዢዎች በጥቂት ንክኪዎች ያዝዛሉ፣ ትዕዛዙ ሲደርስ በጥሬ ገንዘብ ይከፍላሉ።",
  },
  faq: { en: "Questions", am: "ጥያቄዎች" },
} as const;

/** The About page's questions: also its FAQPage data and part of llms.txt. Facts only. */
export const FAQ: Record<Hl, { q: string; a: string }[]> = {
  en: [
    {
      q: "What is Yene Store?",
      a: "Shops in Ethiopia open their own shop inside Telegram, and buyers order from it without installing an app.",
    },
    {
      q: "How do I buy?",
      a: "Open a shop or Yene Store in Telegram, pick what you want and place the order. The shop confirms it, then delivers it or has it ready for you to pick up.",
    },
    {
      q: "How do I pay?",
      a: "Cash when the order arrives, or when you pick it up. For cars, rentals and houses you ask the seller first and agree with them directly.",
    },
    {
      q: "Do I need to install an app?",
      a: "No. Yene Store opens inside Telegram on your phone or computer.",
    },
    {
      q: "Can I trust the shops?",
      a: "Every shop is checked by Yene Store staff before it can open. A blue verified badge shows shops with a long record of delivered orders, good reviews and a checked trade licence. Buyers review shops after delivery.",
    },
    {
      q: "How do I open my own shop?",
      a: "Apply in Telegram from yenestore.net/apply. Yene Store staff check the request; once approved you add your products and open the shop.",
    },
    {
      q: "What does it cost?",
      a: "Buying is free. Shops choose a plan in the app, and its price is shown before anything is paid.",
    },
    {
      q: "Which languages does it use?",
      a: "Amharic and English.",
    },
    {
      q: "Something went wrong with my order. What do I do?",
      a: "Open the menu (☰) in the app and choose Help, or report the shop or item from its page.",
    },
  ],
  am: [
    {
      q: "የኔ ስቶር ምንድን ነው?",
      a: "በኢትዮጵያ ያሉ ሱቆች የራሳቸውን ሱቅ ይከፍታሉ፣ ገዢዎችም መተግበሪያ ሳይጭኑ ያዝዛሉ።",
    },
    {
      q: "እንዴት እገዛለሁ?",
      a: "ሱቁን ወይም የኔ ስቶርን በቴሌግራም ይክፈቱ፣ የሚፈልጉትን ይምረጡና ይዘዙ። ሱቁ ያረጋግጣል፣ ከዚያም ያደርሳል ወይም እንዲወስዱት ያዘጋጃል።",
    },
    {
      q: "እንዴት እከፍላለሁ?",
      a: "ትዕዛዙ ሲደርስ ወይም ሲወስዱት በጥሬ ገንዘብ። ለመኪና፣ ለኪራይ እና ለቤት መጀመሪያ ሻጩን ይጠይቃሉ፣ ከእነሱ ጋር በቀጥታ ይስማማሉ።",
    },
    {
      q: "መተግበሪያ መጫን ያስፈልገኛል?",
      a: "አያስፈልግም። የኔ ስቶር በስልክዎ ወይም በኮምፒውተርዎ ቴሌግራም ውስጥ ይከፈታል።",
    },
    {
      q: "ሱቆቹን ማመን እችላለሁ?",
      a: "እያንዳንዱ ሱቅ ከመከፈቱ በፊት በየኔ ስቶር ሠራተኞች ይመረመራል። ሰማያዊው የተረጋገጠ ባጅ ብዙ የደረሱ ትዕዛዞች፣ ጥሩ ግምገማዎች እና የተመረመረ የንግድ ፈቃድ ያላቸውን ሱቆች ያሳያል። ገዢዎች ከደረሳቸው በኋላ ሱቆችን ይገመግማሉ።",
    },
    {
      q: "የራሴን ሱቅ እንዴት እከፍታለሁ?",
      a: "ከ yenestore.net/apply በቴሌግራም ያመልክቱ። የየኔ ስቶር ሠራተኞች ጥያቄውን ይመረምራሉ፤ ከጸደቀ በኋላ ምርቶችዎን ያስገቡና ሱቁን ይከፍታሉ።",
    },
    {
      q: "ዋጋው ስንት ነው?",
      a: "መግዛት ነጻ ነው። ሱቆች በመተግበሪያው ውስጥ ዕቅድ ይመርጣሉ፣ ዋጋውም ምንም ከመከፈሉ በፊት ይታያል።",
    },
    {
      q: "የትኞቹን ቋንቋዎች ይጠቀማል?",
      a: "አማርኛ እና እንግሊዝኛ።",
    },
    {
      q: "በትዕዛዜ ላይ ችግር ቢፈጠር ምን አደርጋለሁ?",
      a: "በመተግበሪያው ውስጥ ምናሌውን (☰) ይክፈቱና እገዛን ይምረጡ፣ ወይም ሱቁን ወይም ዕቃውን ከገጹ ሪፖርት ያድርጉ።",
    },
  ],
};

// ── Small pieces ────────────────────────────────────────────

const money = (santim: number, hl: Hl) =>
  hl === "am" ? formatEtb(santim).replace(/ ETB$/, " ብር") : formatEtb(santim);

const unit = (u: string, hl: Hl) =>
  u === "day" ? ` ${W.perDay[hl]}` : u === "month" ? ` ${W.perMonth[hl]}` : "";

/** "65,000 ETB", "from 1,200 ETB / day". */
export function priceText(low: number, high: number, priceUnit: string, hl: Hl) {
  const amount = `${money(low, hl)}${unit(priceUnit, hl)}`;
  if (low === high) return amount;
  // "from 1,200 ETB"; Amharic says "ከ1,200 ብር ጀምሮ".
  return hl === "am" ? `ከ${amount} ጀምሮ` : `${W.from.en} ${amount}`;
}

/** At most `n` characters, cut at a word, with "…" when cut. */
export function clip(s: string, n: number) {
  const flat = s.replace(/\s+/g, " ").trim();
  if (flat.length <= n) return flat;
  const cut = flat.slice(0, n - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > n * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const place = (s: { area: string | null; city: string | null }) =>
  [s.area, s.city].filter(Boolean).join(", ");

const ratingText = (r: { count: number; average: number | null }, hl: Hl) =>
  r.count > 0 && r.average !== null
    ? `★ ${r.average.toFixed(1)} · ${r.count} ${r.count === 1 ? W.review[hl] : W.reviews[hl]}`
    : "";

/** Two letters for a shop without a logo, as in the app. */
const letters = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0] ?? "")
    .join("")
    .toUpperCase();

const avatar = (name: string, logo: string | null, size: number) =>
  logo
    ? `<img class="av" src="${e(logo)}" alt="" width="${size}" height="${size}">`
    : `<span class="av ini" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px">${e(letters(name))}</span>`;

const SEAL = `<svg class="seal" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#2a78c0" d="M12 1.5l2.4 1.9 3-.4 1.1 2.8 2.8 1.1-.4 3 1.9 2.4-1.9 2.4.4 3-2.8 1.1-1.1 2.8-3-.4L12 22.5l-2.4-1.9-3 .4-1.1-2.8-2.8-1.1.4-3L1.2 12l1.9-2.4-.4-3 2.8-1.1L6.6 2.7l3 .4z"/><path fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M7.6 12.3l3 3 5.8-6.2"/></svg>`;

/** The Yene Store mark: the white tote bag with the Y torn out, on a black circle (brand/logo). */
export const MARK_PATH =
  "M230.2 125.4L239.1 125.3L251.4 126.8L264.7 130.9L272.4 134.4L280.1 139.1L285.7 143.3L291.3 148.4L296.5 154.1L301.8 161.3L305.7 167.9L308.9 175.1L311.4 182.3L313.4 191L314.4 200.2L314.6 229.9L317.3 230.4L236 302.7L191.7 258.6L188.4 255.9L185.3 254.5L180.7 253.3L174.6 253.8L169 256.3L166.1 258.6L163.7 261.6L161.6 266.8L161 271.4L162.2 277.5L164.4 281.5L217.3 334.8L217.4 379.9L218.9 386L220.7 389.1L222.7 391.4L227.8 394.9L230.9 395.9L235.5 396.5L239.6 395.9L242.7 394.9L245.2 393.5L248.5 390.7L251.6 386L253.1 379.9L253.3 335.4L357.1 243.2L371.7 230.2L399.1 230.4L373.4 384.5L371.9 389.6L368.7 395.8L364.9 400.4L361 403.7L353.3 407.6L348.7 408.8L343 409.3L148 409.3L142.3 408.8L136.7 407.2L131.6 404.7L126.6 400.9L123.8 397.8L120.7 393.2L118.7 388.6L117.6 384.5L91.9 230.4L155.6 230.1L156 201.2L157.5 188.4L159.1 182.3L161.6 175.1L164.9 167.9L169.8 159.7L174.5 153.6L179.1 148.5L184.3 143.7L191 138.7L197.1 135L205.8 130.9L213 128.4L219.1 126.8ZM230.4 161.3L223.2 162.6L220.2 163.7L214.5 166.2L210.4 168.8L204.8 173.5L201.5 177.2L196.5 184.8L193.4 192.5L191.9 200.7L191.7 229.9L240.1 230.1L278.5 230.1L278.8 204.8L278.2 197.1L275.7 188.4L272 181.2L266.3 174.1L262.1 170.3L256 166.2L247.3 162.6L239.1 161.1Z";

/** The mark at `size` px; `inverted`: a white circle with a black bag, for black backgrounds. */
export const markSvg = (size: number, inverted = false) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="50" fill="${inverted ? "#ffffff" : "#111111"}"/><path fill="${inverted ? "#000000" : "#ffffff"}" fill-rule="evenodd" transform="scale(0.1953125)" d="${MARK_PATH}"/></svg>`;

const button = (href: string, text: string, kind: "primary" | "plain" | "white" | "light" = "primary") =>
  `<a class="btn ${kind}" href="${e(href)}">${e(text)}</a>`;

/** JSON-LD as a data block: "<" escaped so a value can never close the tag. */
const jsonLd = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;

const CSS = `
:root{--ink:#000;--blue:#2a78c0;--fog:#f2f2f7;--grey:#6e6e73;--line:#e5e5ea;--soft:#aeaeb2}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#fff;color:var(--ink);font:17px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,"Kefa","Noto Sans Ethiopic","Nyala","Abyssinica SIL",sans-serif}
h1,h2,h3,.disp{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,"Kefa","Noto Sans Ethiopic","Nyala","Abyssinica SIL",sans-serif}
a{color:var(--blue);text-decoration:none}
a:focus-visible,summary:focus-visible{outline:3px solid var(--blue);outline-offset:3px;border-radius:8px}
img{display:block;max-width:100%}
.wrap{max-width:1120px;margin:0 auto;padding:0 24px}
.top{position:sticky;top:0;z-index:5;background:rgba(255,255,255,.88);-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);border-bottom:.5px solid var(--line)}
.top .wrap{display:flex;align-items:center;gap:16px;height:60px}
.brand{display:flex;align-items:center;gap:10px;color:var(--ink);font-weight:700;font-size:18px;letter-spacing:-.01em;white-space:nowrap}
.top nav{margin-left:auto;display:flex;align-items:center;gap:16px;font-size:15px}
.pill{background:var(--ink);color:#fff;padding:8px 16px;border-radius:999px;font-weight:600;font-size:15px;white-space:nowrap}
@media(max-width:560px){.top .pill{display:none}.brand span{font-size:17px}}
main{display:block}
main.page{max-width:1120px;margin:0 auto;padding:28px 24px 72px}
h1{font-size:clamp(36px,5.4vw,60px);line-height:1.04;letter-spacing:-.035em;font-weight:800;margin:0 0 14px}
h2{font-size:24px;line-height:1.2;letter-spacing:-.02em;font-weight:700;margin:44px 0 14px}
html[lang=am] h1,html[lang=am] h2,html[lang=am] .disp{letter-spacing:0;line-height:1.22}
p{margin:0 0 12px}
.muted{color:var(--grey)}.small{font-size:15px}
.lede{font-size:clamp(19px,2.1vw,23px);line-height:1.42;color:var(--grey);max-width:31em;margin:0}
.crumbs{font-size:14px;color:var(--grey);margin-bottom:22px}.crumbs a{color:var(--grey)}
.btns{display:flex;flex-wrap:wrap;gap:12px;margin:28px 0 10px}
.btn{display:inline-block;font-weight:600;padding:15px 26px;border-radius:999px;font-size:17px;line-height:1.2}
.btn.primary{background:var(--blue);color:#fff}
.btn.plain{background:var(--fog);color:var(--ink)}
.btn.white{background:#fff;color:var(--blue)}
.get{font-size:14px;margin:0 0 16px}.get a{color:var(--grey)}
.on-blue .get a{color:rgba(255,255,255,.8)}
/* Home: five full-screen sections; on a big screen each slides up over the one before. */
.panel{position:relative;background:#fff;overflow:hidden;padding:64px 0 72px}
@media(min-width:900px) and (min-height:700px){.panel{position:sticky;top:60px;height:calc(100vh - 60px);min-height:640px;display:flex;align-items:center;padding:0}.panel>.wrap{width:100%}}
.count{position:absolute;right:28px;bottom:26px;font-size:15px;color:var(--grey);letter-spacing:.04em}.count b{color:var(--ink);font-size:22px}
/* Home top: the woman cut out in front of a giant YENE STORE (owner, 27 Dec, after AURA/NOXER). */
.hx{background:#f5f5f7;padding:28px 20px 32px;display:flex;flex-direction:column}
.hx-giant{order:1;position:relative;margin:8px 0 0;font-size:29vw;font-weight:900;line-height:.78;letter-spacing:-.065em;color:var(--ink);user-select:none}
.hx-giant span{display:block}.hx-giant span+span{color:var(--blue)}
.hx-giant{display:none}
.hx-fit{order:1;display:block;width:100%;height:min(112vw,620px);margin-top:6px;overflow:visible;user-select:none}
.hx-fit text{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,sans-serif;font-size:62px;font-weight:900;fill:var(--ink)}.hx-fit text.b{fill:var(--blue)}
.hx-girl{order:2;position:relative;z-index:2;display:block;width:82vw;max-width:440px;height:auto;margin:calc(-1 * min(92vw,510px)) auto 0;pointer-events:none}
.hx-l{order:3;position:relative;z-index:3;margin-top:26px}
.hx h1{margin:0 0 12px;font-size:34px;line-height:1.04;letter-spacing:-.04em;font-weight:800}
.hx h1 span{display:block}.hx h1 .b{color:var(--blue)}
html[lang=am] .hx h1{letter-spacing:0;line-height:1.22}
/* YENE STORE is Latin in both languages: keep its tight spacing on the Amharic page too. */
html[lang=am] .hx-giant{letter-spacing:-.065em;line-height:.8}
html[lang=am] .giant{letter-spacing:-.06em;line-height:.9}
.hx-lede{margin:0;color:var(--grey);font-size:16px;line-height:1.5;max-width:400px}
.hx .btns{margin:20px 0 10px}
.hx .get{margin:0}
.btn.light{background:#fff;color:var(--ink)}
.hx-cards{order:4;position:relative;z-index:3;list-style:none;margin:22px 0 0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.hx-cards li{background:#fff;border-radius:18px;padding:12px;font-size:13px;line-height:1.3;color:var(--grey)}
.hx-cards .ic{display:block;width:22px;height:22px;color:var(--blue);margin-bottom:8px}
.hx-cards b{display:block;color:var(--ink);font-size:14px;margin-bottom:2px}
.hx .count{display:none}
@media(min-width:900px){
.panel.hx{display:block;padding:0;height:clamp(680px,calc(100vh - 60px),980px)}
.hx-fit{display:none}
.hx-giant{display:block;position:absolute;left:0;right:0;bottom:max(43%,390px);margin:0;text-align:center;font-size:clamp(90px,16.2vw,250px);line-height:.8;white-space:nowrap;z-index:1}
.hx-giant span{display:inline}
html[lang=am] .hx-giant{bottom:max(43%,430px)}
.hx-girl{position:absolute;left:52%;bottom:0;transform:translateX(-50%);height:min(94%,880px);width:auto;max-width:none;margin:0}
.hx-l{position:absolute;left:max(24px,calc((100vw - 1120px) / 2 + 24px));bottom:40px;max-width:440px;margin:0}
.hx h1{font-size:clamp(30px,3vw,44px)}
.hx-cards{position:absolute;right:max(24px,calc((100vw - 1120px) / 2 + 24px));bottom:40px;width:240px;margin:0;grid-template-columns:1fr;gap:10px}
.hx-cards li{display:grid;grid-template-columns:auto 1fr;column-gap:12px;align-items:center;padding:14px 16px}
.hx-cards .ic{grid-row:1 / 3;margin:0}.hx-cards b{margin:0}
.hx .count{display:block;top:28px;bottom:auto;right:max(24px,calc((100vw - 1120px) / 2 + 24px))}
}
@media(min-width:900px) and (max-width:1199px){.hx-l{max-width:340px}.hx-girl{left:54%}}
.front,.cross{position:relative;display:block;border-radius:32px;overflow:hidden;background:var(--fog);color:var(--ink)}
.front img,.cross img{width:100%;height:100%;object-fit:cover}
.tag{position:absolute;left:14px;bottom:14px;right:14px;background:#fff;border-radius:16px;padding:10px 14px;font-size:14px;font-weight:600;display:flex;justify-content:space-between;gap:10px}
.tag b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nopic{display:flex;align-items:center;justify-content:center;background:var(--fog)}
.nopic svg{width:42%;height:auto}
.band{background:var(--ink);color:#fff;overflow:hidden;padding:28px 0;position:relative;z-index:1}
.band .track{display:flex;width:max-content;animation:roll 46s linear infinite}
.band .run{display:flex;align-items:center;gap:.42em;padding-right:.42em;font-size:clamp(46px,8vw,108px);font-weight:800;letter-spacing:-.035em;line-height:1.1;white-space:nowrap}
.band .run svg{width:.72em;height:.72em;flex:none}
.band .am{letter-spacing:0}
@keyframes roll{to{transform:translateX(-50%)}}
@media(prefers-reduced-motion:reduce){.band .track{animation:none}}
.p2 .wrap{position:relative}
.cap{font-weight:600;font-size:17px;max-width:20em;margin:0 0 18px}
.words{display:flex;flex-wrap:wrap;gap:0 .3em;font-size:clamp(44px,6.2vw,100px);font-weight:800;letter-spacing:-.05em;line-height:.95;text-transform:uppercase}
html[lang=am] .words{letter-spacing:0;line-height:1.2;font-size:clamp(38px,5.6vw,88px)}
.words span{white-space:normal}
@media(max-width:600px){.words{font-size:clamp(34px,10vw,54px)}.words span{white-space:normal}}.words span:nth-child(3n+2){color:var(--blue)}.words span:nth-child(3n){color:var(--soft)}
.p2-art{position:relative;margin:30px 0 44px}
.p2-pic{display:block;width:100%;height:auto;border-radius:28px;background:#eef0f3}
.front{position:absolute;right:14px;bottom:-34px;width:min(176px,44vw);aspect-ratio:3/4;transform:rotate(-4deg)}
@media(min-width:900px){.p2-art{position:absolute;right:52px;top:50%;margin:0;transform:translateY(-50%);width:min(480px,36vw)}.front{right:-28px;bottom:-52px;width:min(180px,13vw)}.p2 .words{max-width:calc(100% - min(480px,36vw) - 84px);font-size:clamp(44px,5.4vw,84px)}}
.p2-foot{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:30px;font-weight:600}
.p3{padding:0;display:grid;grid-template-columns:1fr}
@media(min-width:900px){.p3{grid-template-columns:1fr 1fr}}
.half .in{padding:64px 28px;max-width:560px}
.half.dark{background:var(--ink);color:#fff}.half.dark .in{margin-left:auto}
.half.light .in{position:relative}
@media(min-width:900px){.half{height:100%;display:flex;align-items:center}.half .in{padding:60px 56px}.half.dark .in{padding-right:64px}.half.light .in{padding-left:140px}}
.p3 h2{color:#fff;font-size:clamp(32px,4.4vw,52px);letter-spacing:-.035em;font-weight:800;margin:0 0 30px}
.p3 ol{list-style:none;padding:0;margin:0;display:grid;gap:26px}
.p3 li{display:grid;grid-template-columns:64px 1fr;gap:12px;font-size:18px;line-height:1.45;color:rgba(255,255,255,.86)}
.p3 .n{font-size:34px;font-weight:800;color:var(--blue);line-height:1}
.vert{position:absolute;right:20px;top:60px;writing-mode:vertical-rl;font-weight:800;letter-spacing:.16em;font-size:14px;text-transform:uppercase}
.say{font-size:clamp(30px,3.6vw,46px);font-weight:800;letter-spacing:-.03em;line-height:1.08;margin:0;max-width:9em}
html[lang=am] .say{letter-spacing:0;line-height:1.25}
.half.light{position:relative;overflow:hidden}
.p3-hand{display:block;width:min(360px,86vw);height:auto;margin-top:-8px}
@media(min-width:900px){.half.light{flex-direction:column;align-items:flex-start}.half.light .in{flex:none;padding:72px 56px 28px 64px;max-width:none;width:100%}.p3-hand{flex:1 1 0;min-height:240px;max-height:560px;margin:auto 0 0;width:auto;max-width:58%;object-fit:contain;object-position:left bottom;pointer-events:none}}
.p3 .count{color:var(--grey)}
.h2{font-size:clamp(32px,4.4vw,52px);line-height:1.06;letter-spacing:-.035em;font-weight:800;margin:0 0 26px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;max-width:720px;margin-bottom:34px}
.stats div{background:var(--ink);color:rgba(255,255,255,.75);border-radius:20px;padding:18px 20px;font-size:14px}
.stats b{display:block;color:#fff;font-size:clamp(28px,3.4vw,42px);letter-spacing:-.03em;line-height:1.1}
.ring{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:22px 14px;max-width:820px;margin-bottom:34px}
.ring a{min-width:0;color:var(--ink);text-align:center;font-size:14px;line-height:1.3}
.ring .av{margin:0 auto 8px}
.ring b{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ring small{color:var(--grey);font-size:13px}
.grid.four .ph{border-radius:18px}
@media(min-width:900px) and (min-height:700px){.panel.p4{height:auto;min-height:calc(100vh - 60px);overflow:visible;padding:72px 0}.p4 .grid.four{grid-template-columns:repeat(4,minmax(0,1fr));max-width:820px}.p4 .grid.four .ph{aspect-ratio:4/3}}
.p5{background:#f5f5f7}
.giant{display:flex;align-items:center;justify-content:center;font-size:clamp(56px,13vw,196px);font-weight:900;letter-spacing:-.06em;line-height:.9;margin:0 0 34px;white-space:nowrap}
.giant .o{display:inline-flex;flex:none;width:.76em;height:.76em;margin:0 .03em}.giant .o svg{width:100%;height:100%}
.p5-row{display:grid;grid-template-columns:1fr;gap:30px;align-items:start}
@media(min-width:900px){.p5-row{grid-template-columns:1.1fr .9fr;gap:60px}}
.p5 h2{font-size:clamp(30px,3.8vw,46px);letter-spacing:-.035em;font-weight:800;margin:0 0 12px}
.sell{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.sell li{display:flex;gap:14px;align-items:center;background:#fff;border-radius:18px;padding:16px 18px;font-size:16px}
.sell .ic{flex:none;color:var(--blue)}
/* Home seller section: the bag, parcel and phone rise out of YENE ST◯RE (after SUNNOVA). */
.panel.sx{position:relative;height:auto;min-height:0;display:block;padding:72px 0 64px}
.sx .giant{position:relative;z-index:1;margin:0}
.sx-bag{position:relative;z-index:2;display:block;width:min(780px,100%);height:auto;margin:-6vw auto 0}
.sx .p5-row{margin-top:36px}
@media(min-width:900px){.panel.sx{padding:90px 0 72px}.sx-bag{margin-top:-3.2vw}}
.qa-wrap{padding-top:96px;padding-bottom:96px;position:relative;background:#fff;z-index:1}
.qa{max-width:46em}
.qa h2{font-size:clamp(30px,4vw,46px);letter-spacing:-.035em;font-weight:800;margin:0 0 14px}
.qa details{border-bottom:.5px solid var(--line);padding:18px 0}
.qa summary{font-size:19px;font-weight:600;cursor:pointer;list-style:none}
.qa summary::-webkit-details-marker{display:none}
.qa summary:after{content:"+";float:right;color:var(--grey);font-weight:400;font-size:24px;line-height:1}
.qa details[open] summary:after{content:"−"}
.qa details p{margin:10px 0 0;color:var(--grey)}
.more{display:inline-block;margin-top:22px;font-weight:600}
/* Shops and items. */
.av{border-radius:50%;object-fit:cover;flex:none;background:var(--fog)}
.ini{display:inline-flex;align-items:center;justify-content:center;background:var(--ink);color:#fff;font-weight:700}
.head{display:flex;gap:22px;align-items:center;flex-wrap:wrap}
.head h1{margin:0 0 6px}
.name{display:flex;align-items:center;gap:8px}.seal{flex:none}
.head .seal{width:28px;height:28px}
.welcome{font-size:19px;max-width:38em;margin:22px 0 0}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:22px 16px}
@media(min-width:700px){.grid{grid-template-columns:repeat(3,1fr)}}
@media(min-width:980px){.grid{grid-template-columns:repeat(4,1fr);gap:30px 22px}}
.card{color:var(--ink);display:block}
.card .ph{aspect-ratio:1;border-radius:20px;background:var(--fog);overflow:hidden}
.card .ph img{width:100%;height:100%;object-fit:cover}
.card .nm{margin-top:12px;font-size:16px;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.card .by{font-size:14px;color:var(--grey);margin-top:2px}
.price{font-weight:700}.was{color:var(--grey);text-decoration:line-through;font-weight:400;margin-right:6px;font-size:.9em}
.off{color:#ff3b30;font-weight:600;font-size:.9em}
.out{color:#ff3b30;font-size:14px}
.shop{display:flex;gap:14px;align-items:center;color:var(--ink);padding:14px 16px;border-radius:20px;background:var(--fog);max-width:420px}
.shop .name{gap:5px}.shop .seal{width:16px;height:16px}
.shop .muted{display:block}
.item{display:grid;grid-template-columns:1fr;gap:32px}
@media(min-width:820px){.item{grid-template-columns:1.1fr 1fr;gap:56px}}
.item h1{font-size:clamp(32px,4.2vw,46px)}
.gallery img{width:100%;border-radius:24px;background:var(--fog);aspect-ratio:1;object-fit:cover}
.thumbs{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:10px}.thumbs img{border-radius:14px}
.big{font-size:30px;letter-spacing:-.02em;margin:4px 0 6px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:10px 22px;margin:0}dt{color:var(--grey)}dd{margin:0}
.desc{white-space:pre-line}
.list{padding-left:22px;max-width:44em}.list li{margin:0 0 10px;font-size:18px}
.faq h2{font-size:20px;margin:32px 0 6px}.faq p{color:var(--grey);max-width:44em}
.note{background:var(--fog);border-radius:24px;padding:28px;margin-top:40px}
.note .btn.plain{background:#fff}
/* Footer: black, the motto big, and YENE STORE stretched across the bottom edge (owner, 27 Dec: "bold footer"). */
footer.fx{background:#000;color:#fff;overflow:hidden;margin-top:0}
.fx .wrap{padding-top:72px;padding-bottom:28px}
.fx-top{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:28px 40px;padding-bottom:44px;border-bottom:1px solid rgba(255,255,255,.18)}
.fx-motto{margin:0;font-size:clamp(46px,8.4vw,124px);font-weight:900;line-height:.92;letter-spacing:-.05em;max-width:9.5em}
.fx-motto.am{letter-spacing:0;line-height:1.12}
.fx .btns{margin:0}
.fx .btn.white{color:#000}
.fx-links{display:flex;flex-wrap:wrap;gap:12px 30px;padding:26px 0 22px;font-size:16px;font-weight:600}
.fx-links a{color:#fff}
.fx-base{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 26px;font-size:14px;color:rgba(255,255,255,.62)}
.fx .fb{display:flex;align-items:center;gap:10px;color:#fff;font-weight:700}
.fx-word{display:block;width:100%;height:clamp(70px,19vw,290px);margin-top:18px;margin-bottom:-.6%}
.fx-word text{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,sans-serif;font-size:24px;font-weight:900;fill:var(--blue)}
`;

export interface Page {
  status: number;
  html: string;
  noindex: boolean;
  /** A shop's old code: a permanent move (301) to this address on our own site. */
  location?: string;
}

interface LayoutInput {
  ctx: PageCtx;
  /** Our own path for this page ("/", "/<shop>"); null for pages with no address of their own. */
  path: string | null;
  title: string;
  description: string;
  image: string;
  noindex: boolean;
  data: unknown[];
  body: string;
  status?: number;
  /** The body brings its own widths (the home page's full-width bands). */
  full?: boolean;
}

function layout(p: LayoutInput): Page {
  const { ctx } = p;
  const hl = ctx.hl;
  const self = p.path ? pageUrl(ctx, p.path, hl) : null;
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${e(p.title)}</title>`,
    `<meta name="description" content="${e(p.description)}">`,
    `<meta name="robots" content="${p.noindex ? "noindex, follow" : "index, follow, max-image-preview:large"}">`,
    self ? `<link rel="canonical" href="${e(self)}">` : "",
    p.path && !p.noindex
      ? [
          `<link rel="alternate" hreflang="en" href="${e(pageUrl(ctx, p.path, "en"))}">`,
          `<link rel="alternate" hreflang="am" href="${e(pageUrl(ctx, p.path, "am"))}">`,
          `<link rel="alternate" hreflang="x-default" href="${e(pageUrl(ctx, p.path, "en"))}">`,
        ].join("\n")
      : "",
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<meta name="theme-color" content="#ffffff">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Yene Store">`,
    `<meta property="og:locale" content="${hl === "am" ? "am_ET" : "en_US"}">`,
    `<meta property="og:title" content="${e(p.title)}">`,
    `<meta property="og:description" content="${e(p.description)}">`,
    `<meta property="og:image" content="${e(p.image)}">`,
    self ? `<meta property="og:url" content="${e(self)}">` : "",
    `<meta name="twitter:card" content="summary_large_image">`,
    ...p.data.map(jsonLd),
    `<style>${CSS}</style>`,
  ].filter(Boolean);
  const html = `<!doctype html>
<html lang="${hl}">
<head>
${head.join("\n")}
</head>
<body>
<header class="top"><div class="wrap">
<a class="brand" href="${e(pageUrl(ctx, "/", hl))}">${markSvg(30)}<span>${e(siteName(hl))}</span></a>
<nav><a class="pill" href="${e(pageUrl(ctx, "/apply", hl))}">${e(W.openYourShop[hl])}</a></nav>
</div></header>
<main${p.full ? "" : ' class="page"'}>
${p.body}
</main>
<footer class="fx"><div class="wrap">
<div class="fx-top"><p class="fx-motto disp${hl === "am" ? " am" : ""}">${e(W.motto[hl])}${hl === "am" ? "።" : "."}</p>
<div class="btns">${button(telegramLink(ctx.bot, ""), W.openTelegram[hl])}${button(pageUrl(ctx, "/apply", hl), W.openYourShop[hl], "white")}</div></div>
<nav class="fx-links"><a href="${e(pageUrl(ctx, "/about", hl))}">${e(W.aboutFaq[hl])}</a><a href="${e(pageUrl(ctx, "/apply", hl))}">${e(W.openYourShop[hl])}</a><a href="${e(telegramLink(ctx.bot, ""))}">${e(W.telegramBot[hl])}</a></nav>
<div class="fx-base"><span class="fb">${markSvg(26, true)}<span>${e(siteName(hl))}</span></span><span>© Yene Store</span></div>
</div>
<svg class="fx-word" viewBox="0 0 100 19" preserveAspectRatio="none" aria-hidden="true" focusable="false"><text x="0" y="18.6" textLength="100" lengthAdjust="spacingAndGlyphs">YENE STORE</text></svg>
</footer>
</body>
</html>`;
  return { status: p.status ?? 200, html, noindex: p.noindex };
}

const crumbs = (ctx: PageCtx, parts: { name: string; path: string | null }[]) =>
  `<nav class="crumbs">${parts
    .map((c) => (c.path ? `<a href="${e(pageUrl(ctx, c.path, ctx.hl))}">${e(c.name)}</a>` : e(c.name)))
    .join(" › ")}</nav>`;

const breadcrumbData = (ctx: PageCtx, parts: { name: string; path: string }[]) => ({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: parts.map((c, i) => ({
    "@type": "ListItem",
    position: i + 1,
    name: c.name,
    item: pageUrl(ctx, c.path, ctx.hl),
  })),
});

const siteName = (hl: Hl) => (hl === "am" ? "የኔ ስቶር" : "Yene Store");

const orgData = (ctx: PageCtx, logo: string) => ({
  "@context": "https://schema.org",
  "@type": "Organization",
  "@id": `${ctx.base}/#org`,
  name: "Yene Store",
  alternateName: "የኔ ስቶር",
  url: `${ctx.base}/`,
  logo,
  slogan: "Breaking the limits",
  sameAs: [botProfile(ctx.bot)],
});

// ── Pages ───────────────────────────────────────────────────

export interface ShopCardData {
  code: string;
  name: string;
  logo: string | null;
  area: string | null;
  city: string | null;
  rating: { count: number; average: number | null };
}

export interface HomeItemData extends ItemCardData {
  shop: { code: string; name: string };
}

export interface HomeData {
  shops: ShopCardData[];
  /** Newest items in stock across listed shops. */
  items: HomeItemData[];
  /** Items with a real photo for the big pictures, best-rated shop first (may be empty). */
  pictures: HomeItemData[];
  /** Kinds of shop anyone can open, in the admin's order. */
  kinds: { en: string; am: string }[];
  /** Real counts; null while the marketplace is off. */
  stats: { shops: number; items: number } | null;
}

const ICON = {
  cash: `<path d="M3 7h18v10H3z"/><circle cx="12" cy="12" r="2.6"/><path d="M6.5 10v4M17.5 10v4"/>`,
  phone: `<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>`,
  qr: `<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v7h-7"/>`,
  box: `<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>`,
  chat: `<path d="M4 5h16v11H9l-5 4z"/>`,
};
const icon = (k: keyof typeof ICON) =>
  `<svg class="ic" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>`;

const counter = (n: number, of: number) =>
  `<span class="count" aria-hidden="true"><b>${String(n).padStart(2, "0")}</b> / ${String(of).padStart(2, "0")}</span>`;

/**
 * The kinds of shop rolling across a black band, in the page's language (owner, 27 Dec: kinds in
 * place of the motto). Decoration only: the same kinds are listed in the next section. The motto
 * when no kind is open yet.
 */
const kindsBand = (kinds: { en: string; am: string }[], hl: Hl) => {
  const words = kinds.length ? kinds.map((k) => k[hl] || k.en) : [W.motto[hl]];
  const run = `<span class="run">${words
    .map((w) => `<span${hl === "am" ? ' class="am"' : ""}>${e(w)}</span>${markSvg(80, true)}`)
    .join("")}</span>`;
  return `<div class="band" aria-hidden="true"><div class="track">${run}${run}${run}${run}</div></div>`;
};

/** The home page's own pictures, served from /_w/ (routes/short.ts). */
const WEB_PICS = {
  girl: {
    alt: {
      en: "A woman in a white and blue habesha dress shopping on her phone",
      am: "ነጭና ሰማያዊ የሀበሻ ቀሚስ የለበሰች ሴት በስልኳ ስትገበያይ",
    },
  },
  bag: {
    alt: {
      en: "A Yene Store bag, a parcel and a phone showing a shop",
      am: "የየኔ ስቶር ቦርሳ፣ እሽግ እና ሱቅ የሚያሳይ ስልክ",
    },
  },
  still: {
    alt: {
      en: "A phone, a habesha dress, sneakers, a parcel and car keys",
      am: "ስልክ፣ የሀበሻ ልብስ፣ ስኒከር ጫማ፣ እሽግ እና የመኪና ቁልፍ",
    },
  },
  hand: {
    alt: {
      en: "A hand holding a phone with a shop open in Yene Store",
      am: "በየኔ ስቶር ሱቅ የተከፈተበትን ስልክ የያዘ እጅ",
    },
  },
};

const itemCard = (ctx: PageCtx, shopCode: string, i: ItemCardData, by?: string) =>
  `<a class="card" href="${e(pageUrl(ctx, `/${shopCode}/${i.publicId}`, ctx.hl))}"><div class="ph">${
    i.photo ? `<img src="${e(i.photo)}" alt="${e(i.name)}" loading="lazy">` : ""
  }</div><div class="nm">${e(i.name)}</div><div>${cardPrice(i, ctx.hl)}</div>${
    by ? `<div class="by">${e(by)}</div>` : i.meta ? `<div class="by">${e(i.meta)}</div>` : ""
  }${i.inStock ? "" : `<div class="out">${e(W.soldOut[ctx.hl])}</div>`}</a>`;

/** A big real photo with its name and price, linking to the item; the bag mark when there is none. */
function picture(ctx: PageCtx, i: HomeItemData | undefined, cls: string, eager = false) {
  if (!i?.photo) return `<div class="${cls} nopic" aria-hidden="true">${markSvg(160)}</div>`;
  return `<a class="${cls}" href="${e(pageUrl(ctx, `/${i.shop.code}/${i.publicId}`, ctx.hl))}"><img src="${e(i.photo)}" alt="${e(
    i.name,
  )}"${eager ? "" : ' loading="lazy"'}><span class="tag"><b>${e(i.name)}</b>${e(
    priceText(i.priceFrom, i.priceTo, i.priceUnit, ctx.hl),
  )}</span></a>`;
}

export function homePage(ctx: PageCtx, d: HomeData, image: string): Page {
  const hl = ctx.hl;
  const tg = telegramLink(ctx.bot, "");
  const [p1, p2] = d.pictures;
  const N = 5;
  const kinds = d.kinds.length ? d.kinds : [];
  const body = `
<section class="panel p1 hx" aria-labelledby="hx-h">
<p class="hx-giant disp" aria-hidden="true"><span>YENE</span> <span>STORE</span></p>
<svg class="hx-fit" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false"><text x="0" y="47" textLength="100" lengthAdjust="spacingAndGlyphs">YENE</text><text class="b" x="0" y="99" textLength="100" lengthAdjust="spacingAndGlyphs">STORE</text></svg>
<img class="hx-girl" src="/_w/girl-1000.webp" srcset="/_w/girl-600.webp 600w, /_w/girl-1000.webp 881w" sizes="(min-width:900px) 620px, 82vw" width="881" height="1265" fetchpriority="high" alt="${e(WEB_PICS.girl.alt[hl])}">
<div class="hx-l">
<h1 id="hx-h"><span class="a">${e(W.heroA[hl])}</span> <span class="b">${e(W.heroB[hl])}</span></h1>
<p class="hx-lede">${e(W.heroLede[hl])}</p>
<div class="btns">${button(tg, W.openTelegram[hl])}${button(pageUrl(ctx, "/apply", hl), W.openYourShop[hl], "light")}</div>
<p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[hl])}</a></p>
</div>
<ul class="hx-cards">${(["cash", "phone", "box"] as const)
    .map((k, n) => `<li>${icon(k)}<b>${e(W.feats[hl][n]![0])}</b><span>${e(W.feats[hl][n]![1])}</span></li>`)
    .join("")}</ul>
${counter(1, N)}</section>
${kindsBand(kinds, hl)}
<section class="panel p2"><div class="wrap">
<p class="cap">${e(W.kindsTitle[hl])}<br><span class="muted">${e(W.kindsText[hl])}</span></p>
<div class="words disp" aria-label="${e(kinds.map((k) => k[hl] || k.en).join(", "))}">${kinds
    .map((k) => `<span>${e(k[hl] || k.en)}</span>`)
    .join("")}</div>
<div class="p2-art"><img class="p2-pic" src="/_w/still-1200.webp" srcset="/_w/still-640.webp 640w, /_w/still-1200.webp 1200w" sizes="(min-width:900px) 480px, 92vw" width="1200" height="800" loading="lazy" alt="${e(WEB_PICS.still.alt[hl])}">${(p2 ?? p1)?.photo ? picture(ctx, p2 ?? p1, "front") : ""}</div>
<div class="p2-foot"><a class="btn primary" href="${e(tg)}">${e(W.openTelegram[hl])}</a></div>
</div>${counter(2, N)}</section>
<section class="panel p3"><div class="half dark"><div class="in">
<h2>${e(W.howItWorks[hl])}</h2>
<ol>${W.steps[hl].map((s, n) => `<li><span class="n">0${n + 1}</span><span>${e(s)}</span></li>`).join("")}</ol>
</div></div><div class="half light"><div class="in">
<span class="vert" aria-hidden="true">${e(W.cashOnDelivery[hl])}</span>
<p class="say disp">${e(W.payOnDelivery[hl])}</p>
<div class="btns">${button(tg, W.openTelegram[hl])}</div>
<p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[hl])}</a></p>
</div><img class="p3-hand" src="/_w/hand-900.webp" srcset="/_w/hand-500.webp 500w, /_w/hand-900.webp 900w" sizes="(min-width:900px) 380px, 86vw" width="900" height="1242" loading="lazy" alt="${e(WEB_PICS.hand.alt[hl])}"></div>${counter(3, N)}</section>
<section class="panel p4"><div class="wrap">
<h2 class="h2">${e(W.shopsOn[hl])}</h2>
${
  d.stats && d.stats.shops > 0
    ? `<div class="stats"><div><b>${d.stats.shops.toLocaleString("en-US")}</b>${e(W.statShops[hl])}</div><div><b>${d.stats.items.toLocaleString("en-US")}</b>${e(W.statItems[hl])}</div><div><b>${kinds.length}</b>${e(W.statKinds[hl])}</div></div>`
    : ""
}
${
  d.shops.length
    ? `<div class="ring">${d.shops
        .slice(0, 8)
        .map(
          (s) =>
            `<a href="${e(pageUrl(ctx, `/${s.code}`, hl))}">${avatar(s.name, s.logo, 72)}<b>${e(s.name)}</b><small>${e(place(s))}</small></a>`,
        )
        .join("")}</div>`
    : `<p class="lede">${e(W.forSellersText[hl])}</p>`
}
${
  d.items.length
    ? `<div class="grid four">${d.items
        .slice(0, 4)
        .map((i) => itemCard(ctx, i.shop.code, i, i.shop.name))
        .join("")}</div>`
    : ""
}
</div>${counter(4, N)}</section>
<section class="panel p5 sx"><div class="wrap">
<p class="giant disp" aria-label="${e(siteName(hl))}">YENE ST<span class="o">${markSvg(200)}</span>RE</p>
<img class="sx-bag" src="/_w/bag-1000.webp" srcset="/_w/bag-600.webp 600w, /_w/bag-1000.webp 1000w" sizes="(min-width:900px) 780px, 92vw" width="1000" height="795" loading="lazy" alt="${e(WEB_PICS.bag.alt[hl])}">
<div class="p5-row">
<div><h2>${e(W.forSellers[hl])}</h2><p class="lede">${e(W.forSellersText[hl])}</p>
<div class="btns">${button(pageUrl(ctx, "/apply", hl), W.openYourShop[hl])}</div></div>
<ul class="sell">${(["qr", "box", "chat"] as const)
    .map((k, n) => `<li>${icon(k)}<span>${e(W.applyPoints[hl][n]!)}</span></li>`)
    .join("")}</ul>
</div>
</div>${counter(5, N)}</section>
<section class="wrap qa-wrap"><div class="qa"><h2>${e(W.faq[hl])}</h2>
${FAQ[hl]
  .slice(0, 4)
  .map((f) => `<details><summary>${e(f.q)}</summary><p>${e(f.a)}</p></details>`)
  .join("")}
<a class="more" href="${e(pageUrl(ctx, "/about", hl))}">${e(W.allQuestions[hl])}</a></div></section>`;
  return layout({
    ctx,
    path: "/",
    full: true,
    title: `${siteName(hl)} · ${hl === "am" ? "ሱቆች በቴሌግራም፣ ሲደርስ ይክፈሉ" : "Shops in Telegram, pay on delivery"}`,
    description: W.tagline[hl],
    image,
    noindex: false,
    data: [
      orgData(ctx, image),
      {
        "@context": "https://schema.org",
        "@type": "WebSite",
        "@id": `${ctx.base}/#website`,
        name: "Yene Store",
        alternateName: "የኔ ስቶር",
        url: `${ctx.base}/`,
        inLanguage: ["en", "am"],
        publisher: { "@id": `${ctx.base}/#org` },
      },
    ],
    body,
  });
}

export function aboutPage(ctx: PageCtx, image: string): Page {
  const hl = ctx.hl;
  const qs = FAQ[hl];
  const body = `
${crumbs(ctx, [
  { name: siteName(hl), path: "/" },
  { name: W.aboutFaq[hl], path: null },
])}
<h1>${e(W.aboutTitle[hl])}</h1>
<p>${e(W.aboutIntro[hl])}</p>
<div class="btns">${button(telegramLink(ctx.bot, ""), W.openTelegram[hl])}${button(pageUrl(ctx, "/apply", hl), W.openYourShop[hl], "plain")}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p>
<section class="faq">
${qs.map((f) => `<h2>${e(f.q)}</h2>\n<p>${e(f.a)}</p>`).join("\n")}
</section>`;
  return layout({
    ctx,
    path: "/about",
    title: `${W.aboutTitle[hl]} · ${W.aboutFaq[hl]}`,
    description: clip(W.aboutIntro[hl], 158),
    image,
    noindex: false,
    data: [
      orgData(ctx, image),
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        inLanguage: hl,
        mainEntity: qs.map((f) => ({
          "@type": "Question",
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a },
        })),
      },
    ],
    body,
  });
}

export function applyPage(ctx: PageCtx, image: string): Page {
  const hl = ctx.hl;
  const body = `
${crumbs(ctx, [
  { name: siteName(hl), path: "/" },
  { name: W.openYourShop[hl], path: null },
])}
<h1>${e(W.applyTitle[hl])}</h1>
<p>${e(W.applyIntro[hl])}</p>
<div class="btns">${button(telegramLink(ctx.bot, "apply"), W.applyTelegram[hl])}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p>
<h2>${e(W.applyWhat[hl])}</h2>
<ul class="list">${W.applyPoints[hl].map((s) => `<li>${e(s)}</li>`).join("")}</ul>
<h2>${e(W.applySteps[hl])}</h2>
<ol class="list">${W.applyStepList[hl].map((s) => `<li>${e(s)}</li>`).join("")}</ol>
<p class="muted small"><a href="${e(pageUrl(ctx, "/about", hl))}">${e(W.aboutFaq[hl])}</a></p>`;
  return layout({
    ctx,
    path: "/apply",
    title: `${W.applyTitle[hl]}`,
    description: clip(W.applyIntro[hl], 158),
    image,
    noindex: false,
    data: [
      breadcrumbData(ctx, [
        { name: "Yene Store", path: "/" },
        { name: W.openYourShop[hl], path: "/apply" },
      ]),
    ],
    body,
  });
}

export interface ShopPageData {
  code: string;
  name: string;
  logo: string | null;
  area: string | null;
  city: string | null;
  welcome: string | null;
  rating: { count: number; average: number | null };
  verified: boolean;
  listed: boolean;
  mode: "order" | "ask";
  kindName: { en: string; am: string };
}

export interface ItemCardData {
  publicId: string;
  name: string;
  photo: string | null;
  priceFrom: number;
  priceTo: number;
  priceUnit: string;
  wasFrom: number | null;
  salePct: number | null;
  inStock: boolean;
  meta: string | null;
}

const shopTitleName = (s: { name: string; area: string | null; city: string | null }) =>
  [s.name, place(s)].filter(Boolean).join(" · ");

function shopDescription(s: ShopPageData, hl: Hl) {
  if (s.welcome?.trim()) return clip(s.welcome, 158);
  const where = place(s);
  const lead =
    hl === "am"
      ? `${s.name}${where ? `፣ ${where}` : ""} በየኔ ስቶር።`
      : `Shop ${s.name}${where ? ` in ${where}` : ""} on Yene Store.`;
  return clip(`${lead} ${s.mode === "ask" ? W.askNote[hl] : W.orderNote[hl]}`, 158);
}

const priceLine = (
  i: {
    priceFrom: number;
    priceTo: number;
    priceUnit: string;
    wasFrom: number | null;
    salePct: number | null;
  },
  hl: Hl,
) =>
  `<span class="price">${e(priceText(i.priceFrom, i.priceTo, i.priceUnit, hl))}</span>${
    i.wasFrom && i.wasFrom > i.priceFrom ? ` <span class="was">${e(money(i.wasFrom, hl))}</span>` : ""
  }${i.salePct ? ` <span class="off">−${i.salePct}%</span>` : ""}`;

/** On a small card: the price, then the old price and percent on their own line. */
const cardPrice = (i: ItemCardData, hl: Hl) =>
  `<span class="price">${e(priceText(i.priceFrom, i.priceTo, i.priceUnit, hl))}</span>${
    (i.wasFrom && i.wasFrom > i.priceFrom) || i.salePct
      ? `<br>${i.wasFrom && i.wasFrom > i.priceFrom ? `<span class="was">${e(money(i.wasFrom, hl))}</span>` : ""}${i.salePct ? `<span class="off">−${i.salePct}%</span>` : ""}`
      : ""
  }`;

export function shopPage(
  ctx: PageCtx,
  s: ShopPageData,
  items: ItemCardData[],
  more: boolean,
  image: string,
): Page {
  const hl = ctx.hl;
  const path = `/${s.code}`;
  const where = place(s);
  const rating = ratingText(s.rating, hl);
  const body = `
${crumbs(ctx, [
  { name: siteName(hl), path: "/" },
  { name: s.name, path: null },
])}
<div class="head">${avatar(s.name, s.logo, 104)}<div>
<h1 class="name">${e(s.name)}${s.verified ? SEAL : ""}</h1>
<p class="muted">${e([where, s.kindName[hl], s.verified ? W.verified[hl] : ""].filter(Boolean).join(" · "))}</p>
${rating ? `<p class="small">${e(rating)}</p>` : ""}
</div></div>
${s.welcome?.trim() ? `<p class="welcome">${e(s.welcome)}</p>` : ""}
<div class="btns">${button(telegramLink(ctx.bot, s.code), W.openShopTelegram[hl])}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p>
<p class="muted small">${e(s.mode === "ask" ? W.askNote[hl] : W.orderNote[hl])}</p>
<h2>${e(W.items[hl])}</h2>
${
  items.length
    ? `<div class="grid">${items.map((i) => itemCard(ctx, s.code, i)).join("")}</div>`
    : `<p class="muted">${e(W.noItems[hl])}</p>`
}
${more ? `<p style="margin-top:18px"><a href="${e(telegramLink(ctx.bot, s.code))}">${e(W.moreItems[hl])}</a></p>` : ""}`;
  const url = pageUrl(ctx, path, hl);
  return layout({
    ctx,
    path,
    title: `${shopTitleName(s)} | ${siteName(hl)}`,
    description: shopDescription(s, hl),
    image,
    noindex: !s.listed,
    data: s.listed
      ? [
          {
            "@context": "https://schema.org",
            "@type": "Store",
            "@id": `${pageUrl(ctx, path, "en")}#shop`,
            name: s.name,
            url,
            image: s.logo ?? image,
            description: shopDescription(s, hl),
            ...(where
              ? { address: { "@type": "PostalAddress", addressLocality: where, addressCountry: "ET" } }
              : {}),
            currenciesAccepted: "ETB",
            ...(s.mode === "order" ? { paymentAccepted: "Cash" } : {}),
            ...(s.rating.count > 0 && s.rating.average !== null
              ? {
                  aggregateRating: {
                    "@type": "AggregateRating",
                    ratingValue: s.rating.average,
                    reviewCount: s.rating.count,
                    bestRating: 5,
                    worstRating: 1,
                  },
                }
              : {}),
            parentOrganization: { "@id": `${ctx.base}/#org` },
          },
          breadcrumbData(ctx, [
            { name: "Yene Store", path: "/" },
            { name: s.name, path },
          ]),
        ]
      : [],
    body,
  });
}

export interface ItemPageData {
  publicId: string;
  name: string;
  description: string | null;
  photos: string[];
  priceUnit: string;
  low: number;
  high: number;
  was: number | null;
  inStock: boolean;
  choices: { name: string; values: string[] }[];
  facts: { label: string; labelAm: string; value: string }[];
}

export function itemPage(ctx: PageCtx, s: ShopPageData, i: ItemPageData, image: string): Page {
  const hl = ctx.hl;
  const shopPath = `/${s.code}`;
  const path = `${shopPath}/${i.publicId}`;
  const price = priceText(i.low, i.high, i.priceUnit, hl);
  const where = place(s);
  const salePct = i.was && i.was > i.low ? Math.floor(((i.was - i.low) * 100) / i.was) : null;
  const description = i.description?.trim()
    ? clip(i.description, 158)
    : clip(
        hl === "am"
          ? `${i.name} · ${price} · ${s.name}${where ? `፣ ${where}` : ""}። ${s.mode === "ask" ? W.askNote[hl] : W.orderNote[hl]}`
          : `${i.name} at ${s.name}${where ? `, ${where}` : ""}: ${price}. ${s.mode === "ask" ? W.askNote[hl] : W.orderNote[hl]}`,
        158,
      );
  const startapp = `${s.code}_p${i.publicId}`;
  const [first, ...rest] = i.photos;
  const body = `
${crumbs(ctx, [
  { name: siteName(hl), path: "/" },
  { name: s.name, path: shopPath },
  { name: i.name, path: null },
])}
<div class="item">
<div class="gallery">${
    first
      ? `<img src="${e(first)}" alt="${e(i.name)}">${
          rest.length
            ? `<div class="thumbs">${rest
                .slice(0, 7)
                .map((p) => `<img src="${e(p)}" alt="${e(i.name)}" loading="lazy">`)
                .join("")}</div>`
            : ""
        }`
      : `<div class="card"><div class="ph"></div></div>`
  }</div>
<div>
<h1>${e(i.name)}</h1>
<p class="big">${priceLine({ priceFrom: i.low, priceTo: i.high, priceUnit: i.priceUnit, wasFrom: i.was, salePct }, hl)}</p>
<p class="${i.inStock ? "muted" : "out"}">${e(i.inStock ? W.inStock[hl] : W.soldOut[hl])}</p>
<div class="btns">${button(telegramLink(ctx.bot, startapp), s.mode === "ask" ? W.askTelegram[hl] : W.orderTelegram[hl])}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p>
${s.mode === "order" ? `<p class="muted small">${e(W.payOnDelivery[hl])}</p>` : ""}
${
  i.choices.length
    ? `<h2>${e(W.choices[hl])}</h2><dl>${i.choices.map((c) => `<dt>${e(c.name)}</dt><dd>${e(c.values.join(" · "))}</dd>`).join("")}</dl>`
    : ""
}
${
  i.facts.length
    ? `<h2>${e(W.details[hl])}</h2><dl>${i.facts
        .map((f) => `<dt>${e(hl === "am" && f.labelAm ? f.labelAm : f.label)}</dt><dd>${e(f.value)}</dd>`)
        .join("")}</dl>`
    : ""
}
${i.description?.trim() ? `<h2>${e(W.description[hl])}</h2><p class="desc">${e(i.description.trim())}</p>` : ""}
<h2>${e(W.soldBy[hl])}</h2>
<a class="shop" href="${e(pageUrl(ctx, shopPath, hl))}">${avatar(s.name, s.logo, 48)}<span><b class="name">${e(s.name)}${s.verified ? SEAL : ""}</b><span class="muted small">${e(
    [where, ratingText(s.rating, hl)].filter(Boolean).join(" · "),
  )}</span></span></a>
</div>
</div>`;
  const url = pageUrl(ctx, path, hl);
  const priceOf = (santim: number) => Math.round(santim) / 100;
  const availability = i.inStock ? "https://schema.org/InStock" : "https://schema.org/OutOfStock";
  const unitCode = i.priceUnit === "day" ? "DAY" : i.priceUnit === "month" ? "MON" : null;
  const seller = { "@type": "Organization", name: s.name, url: pageUrl(ctx, shopPath, hl) };
  const offers =
    i.low !== i.high
      ? {
          "@type": "AggregateOffer",
          lowPrice: priceOf(i.low),
          highPrice: priceOf(i.high),
          priceCurrency: "ETB",
          availability,
          url,
          seller,
          ...(unitCode
            ? {
                priceSpecification: {
                  "@type": "UnitPriceSpecification",
                  minPrice: priceOf(i.low),
                  maxPrice: priceOf(i.high),
                  priceCurrency: "ETB",
                  unitCode,
                },
              }
            : {}),
        }
      : {
          "@type": "Offer",
          price: priceOf(i.low),
          priceCurrency: "ETB",
          availability,
          url,
          seller,
          ...(unitCode
            ? {
                priceSpecification: {
                  "@type": "UnitPriceSpecification",
                  price: priceOf(i.low),
                  priceCurrency: "ETB",
                  unitCode,
                },
              }
            : {}),
        };
  return layout({
    ctx,
    path,
    title: `${i.name} · ${price} | ${s.name}`,
    description,
    image,
    noindex: !s.listed,
    data: s.listed
      ? [
          {
            "@context": "https://schema.org",
            "@type": "Product",
            name: i.name,
            sku: i.publicId,
            url,
            image: i.photos.length ? i.photos.slice(0, 8) : [image],
            ...(i.description?.trim() ? { description: clip(i.description, 5000) } : {}),
            ...(i.facts.length
              ? {
                  additionalProperty: i.facts.map((f) => ({
                    "@type": "PropertyValue",
                    name: f.label,
                    value: f.value,
                  })),
                }
              : {}),
            offers,
          },
          breadcrumbData(ctx, [
            { name: "Yene Store", path: "/" },
            { name: s.name, path: shopPath },
            { name: i.name, path },
          ]),
        ]
      : [],
    body,
  });
}

/** Anything buyers can't see, or a mistyped link: one page for all, so they can't be told apart. */
export function notFoundPage(ctx: PageCtx, image: string): Page {
  const hl = ctx.hl;
  return layout({
    ctx,
    path: null,
    title: `${W.notFoundTitle[hl]} | ${siteName(hl)}`,
    description: W.notFoundText[hl],
    image,
    noindex: true,
    status: 404,
    data: [],
    body: `<section class="hero">${markSvg(72)}<h1>${e(W.notFoundTitle[hl])}</h1><p class="muted">${e(W.notFoundText[hl])}</p><div class="btns">${button(telegramLink(ctx.bot, ""), W.openTelegram[hl])}${button(pageUrl(ctx, "/", hl), W.goHome[hl], "plain")}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p></section>`,
  });
}

/** An item no longer on sale, in a shop that is still open. */
export function itemGonePage(ctx: PageCtx, s: ShopPageData, image: string): Page {
  const hl = ctx.hl;
  return layout({
    ctx,
    path: null,
    title: `${W.itemGoneTitle[hl]} | ${s.name}`,
    description: W.itemGoneText[hl],
    image,
    noindex: true,
    status: 404,
    data: [],
    body: `<section class="hero">${avatar(s.name, s.logo, 84)}<h1>${e(W.itemGoneTitle[hl])}</h1><p class="muted">${e(W.itemGoneText[hl])}</p><div class="btns">${button(pageUrl(ctx, `/${s.code}`, hl), W.seeShop[hl])}${button(telegramLink(ctx.bot, s.code), W.openShopTelegram[hl], "plain")}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p></section>`,
  });
}

/** Too many look-ups from one address: nothing is looked up, but people can still go on to Telegram. */
export function busyPage(ctx: PageCtx, startapp: string, image: string): Page {
  const hl = ctx.hl;
  return layout({
    ctx,
    path: null,
    title: siteName(hl),
    description: W.busyText[hl],
    image,
    noindex: true,
    status: 429,
    data: [],
    body: `<section class="hero">${markSvg(72)}<h1>${e(siteName(hl))}</h1><p class="muted">${e(W.busyText[hl])}</p><div class="btns">${button(telegramLink(ctx.bot, startapp), W.openTelegram[hl])}</div><p class="get"><a href="${e(GET_TELEGRAM)}">${e(W.getApp[ctx.hl])}</a></p></section>`,
  });
}

// ── robots.txt, llms.txt ────────────────────────────────────

/**
 * Search engines and AI search may read the public pages; bots that collect pages to train AI may
 * not (owner, 27 Dec). Names from each company's own crawler pages (OpenAI, Anthropic, Google,
 * Apple). Rules aren't inherited, so the training bots' group shuts them out of everything, and
 * every other bot (Googlebot, Bingbot, OAI-SearchBot, ChatGPT-User, Claude-SearchBot,
 * Claude-User, PerplexityBot, Perplexity-User…) follows the "*" group.
 */
export function robotsTxt(base: string) {
  return `# Yene Store: shops in Telegram (${base}).
# Search engines and AI search may read and cite these pages. AI training may not.

User-agent: GPTBot
User-agent: ClaudeBot
User-agent: anthropic-ai
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
User-agent: Bytespider
User-agent: meta-externalagent
User-agent: cohere-training-data-crawler
Disallow: /

User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /v1/share/img/
Disallow: /v1/
Disallow: /telegram/
Disallow: /health$

Sitemap: ${base}/sitemap.xml
`;
}

export function llmsTxt(base: string, bot: string) {
  const faq = FAQ.en.map((f) => `- **${f.q}** ${f.a}`).join("\n");
  return `# Yene Store

> Yene Store (የኔ ስቶር, "my store") is a marketplace inside Telegram for shops in Ethiopia. Each shop has its own link; buyers order in a few taps and pay cash when the order arrives. Motto: "Breaking the limits".

Pages are in English and Amharic (add ?hl=am for Amharic). Shop and item pages list only open shops and items on sale, with prices in Ethiopian birr (ETB).

## Main pages

- [Home](${base}/): what Yene Store is, how buying works, and shops on Yene Store
- [About and FAQ](${base}/about): questions buyers and sellers ask
- [Open a shop](${base}/apply): how a business or home seller opens a shop
- [Sitemap](${base}/sitemap.xml): every listed open shop and item

## Addresses

- A shop: ${base}/<shop-code>
- An item: ${base}/<shop-code>/<item-code>
- The app itself opens in Telegram: https://t.me/${bot}

## Questions

${faq}
`;
}

// ── Sitemaps ────────────────────────────────────────────────

const xmlEscape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch]!,
  );
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

export function sitemapIndex(base: string, itemPages: number) {
  const files = [
    "sitemap-pages.xml",
    ...Array.from({ length: itemPages }, (_, i) => `sitemap-items-${i + 1}.xml`),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${files.map((f) => `<sitemap><loc>${xmlEscape(`${base}/${f}`)}</loc></sitemap>`).join("\n")}
</sitemapindex>
`;
}

/** Each address with its Amharic twin linked, as Google asks for pages in two languages. */
export function urlSet(base: string, entries: { path: string; updatedAt?: Date | null }[]) {
  const one = (path: string, updated: string | null) => {
    const en = `${base}${path}`;
    const am = `${base}${path}?hl=am`;
    const alts = `<xhtml:link rel="alternate" hreflang="en" href="${xmlEscape(en)}"/><xhtml:link rel="alternate" hreflang="am" href="${xmlEscape(am)}"/>`;
    const mod = updated ? `<lastmod>${updated}</lastmod>` : "";
    return `<url><loc>${xmlEscape(en)}</loc>${mod}${alts}</url>\n<url><loc>${xmlEscape(am)}</loc>${mod}${alts}</url>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.map((x) => one(x.path, day(x.updatedAt))).join("\n")}
</urlset>
`;
}
