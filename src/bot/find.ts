/**
 * Searching Yene Store from Telegram itself (1 Jan 2027, design-renders-2027-01-01-search/3-telegram.png):
 *   3a  "@yenestorebot bag" in any chat: rows to pick from, sent as a card with one button
 *   3b  words written to the bot: the first few items, "See all" and "Tell me when new ones come in"
 * The same search as in the app (services/find.ts), so a closed shop or a hidden item never shows.
 * Inline answers are never counted as searches (Telegram asks again at every letter) and carry no
 * ads, which could not be marked as ads in someone else's chat.
 */
import { InlineKeyboard } from "grammy";
import type { InlineQueryResultArticle, InlineQueryResultsButton } from "grammy/types";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both, etbBoth, pick, type Lang, type Say } from "../lib/say";
import { homeLink, productLink, searchLink, searchParam, shopLink, wordsOf } from "../lib/start-param";
import { priceText } from "../lib/web-pages";
import { createAlert } from "../services/alerts";
import { find, type Found, type FoundCard } from "../services/find";
import { shareImageUrl } from "../services/share";

/** As long as the search reads. */
const MOST_LETTERS = 80;
const clean = (words: string) => words.replace(/\s+/g, " ").trim().slice(0, MOST_LETTERS);

const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const price = (i: FoundCard, lang: Lang) => priceText(i.priceFrom, i.priceTo, i.priceUnit, lang);
const stars = (i: FoundCard) =>
  i.shop.rating.average === null ? "" : `★ ${i.shop.rating.average.toFixed(1)}`;
const line = (...parts: (string | null)[]) => parts.filter(Boolean).join(" · ");

const SOLD_OUT = both("sold out", "አልቋል");
const OPEN_ITEM = both("Open the item", "ዕቃውን ክፈት");
const number = (n: number) => n.toLocaleString("en-US");

// ── 3a: in any chat ──────────────────────────────────────────

export interface InlineAnswer {
  results: InlineQueryResultArticle[];
  button: InlineQueryResultsButton;
  next_offset: string;
}

/** One row, and the message it becomes: the photo over the name, the price and the shop. */
function row(i: FoundCard, lang: Lang): InlineQueryResultArticle {
  const photo = shareImageUrl("p", i.publicId, i.photo ?? i.shop.logoUrl);
  const about = line(price(i, lang), i.shop.name);
  return {
    type: "article",
    id: i.publicId,
    title: i.name,
    description: line(about, i.inStock ? stars(i) : pick(SOLD_OUT, lang)),
    thumbnail_url: photo,
    input_message_content: {
      message_text: `<b>${html(i.name)}</b>\n${html(about)}`,
      parse_mode: "HTML",
      link_preview_options: { url: photo, prefer_large_media: true, show_above_text: true },
    },
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: pick(OPEN_ITEM, lang),
            url: productLink(env.TELEGRAM_BOT_USERNAME, i.shop.code, i.publicId),
          },
        ],
      ],
    },
  };
}

const once = (items: FoundCard[]) => [...new Map(items.map((i) => [i.publicId, i])).values()];

export async function inlineAnswer(query: string, offset: string, lang: Lang): Promise<InlineAnswer> {
  const q = clean(query);
  const page = /^\d{1,3}$/.test(offset) ? Number(offset) : 1;
  let r: Found;
  try {
    // Nothing typed yet: what is new.
    r = await find({ q, page, sort: q ? null : "new", count: false, ads: false });
  } catch (err) {
    // The marketplace is switched off: nothing to show, only the way in.
    if (!(err instanceof ApiError)) throw err;
    return {
      results: [],
      button: { text: pick(both("Open Yene Store", "የኔ ስቶርን ክፈት"), lang), start_parameter: "home" },
      next_offset: "",
    };
  }
  const exact = r.total > 0;
  const items = exact ? r.items : once(r.near.flatMap((n) => n.items));
  const text = !q
    ? both("New in Yene Store", "በየኔ ስቶር አዲስ")
    : exact
      ? both(
          r.total === 1 ? "See it in Yene Store" : `See all ${number(r.total)} in Yene Store`,
          r.total === 1 ? "በየኔ ስቶር ይዩት" : `ሁሉንም ${number(r.total)} በየኔ ስቶር ይዩ`,
        )
      : items.length
        ? both("None today. These are the closest", "ዛሬ የለም። የሚቀርቡት እነዚህ ናቸው")
        : both("No shop has this today", "ዛሬ ይህ ያለው ሱቅ የለም");
  return {
    results: items.map((i) => row(i, lang)),
    // Opens the chat with the bot, which answers the same words (below). A Mini App opened from
    // here would not say who the person is.
    button: { text: pick(text, lang), start_parameter: (q && searchParam(q)) || "home" },
    next_offset: exact && r.next !== null ? String(r.next) : "",
  };
}

// ── 3b: words written to the bot ─────────────────────────────

const SHOWN = 3;

/** "12 items for “kemis”, up to 4,000 ETB". What was read as a price is said as one. */
function headline(r: Found, lang: Lang): string {
  const cost = r.chips.find((c) => c.group === "price" && c.without !== undefined);
  const words = html(cost?.without?.trim() || r.q);
  const money = (santim: number) => etbBoth(santim)[lang];
  const limit = !cost?.without?.trim()
    ? ""
    : cost.max != null && cost.min != null
      ? `, ${money(cost.min)} – ${money(cost.max)}`
      : cost.max != null
        ? pick(both(`, up to ${money(cost.max)}`, `፣ እስከ ${money(cost.max)}`), lang)
        : cost.min != null
          ? pick(both(`, from ${money(cost.min)}`, `፣ ከ${money(cost.min)} ጀምሮ`), lang)
          : "";
  return pick(
    both(
      `${number(r.total)} ${r.total === 1 ? "item" : "items"} for “${words}”${limit}`,
      `ለ“${words}” ${number(r.total)} ዕቃ${limit}`,
    ),
    lang,
  );
}

export interface ChatAnswer {
  /** HTML. */
  text: string;
  photo: string | null;
  keyboard: InlineKeyboard;
}

/** "1. Habesha kemis" with a link, and under it "3,200 ETB · Kidus Fashion". */
export const listed = (items: readonly FoundCard[], lang: Lang) =>
  items.map(
    (i, n) =>
      `${n + 1}. <a href="${html(productLink(env.TELEGRAM_BOT_USERNAME, i.shop.code, i.publicId))}">${html(i.name)}</a>\n${html(
        line(price(i, lang), i.shop.name, i.inStock ? null : pick(SOLD_OUT, lang)),
      )}`,
  );

/** Null when searching is switched off. */
export async function chatAnswer(
  said: string,
  lang: Lang,
  viewer: { id: number; personalised: boolean } | null,
): Promise<ChatAnswer | null> {
  const q = clean(said);
  const bot = env.TELEGRAM_BOT_USERNAME;
  let r: Found;
  try {
    r = await find({ q, viewer, ads: false });
  } catch (err) {
    if (err instanceof ApiError) return null;
    throw err;
  }
  const items = (r.total ? r.items : once(r.near.flatMap((n) => n.items))).slice(0, SHOWN);
  const lines = listed(items, lang);
  const fixed = r.fixed
    ? pick(both(`Showing “${html(r.fixed.to)}”.`, `የሚታየው፦ “${html(r.fixed.to)}”`), lang)
    : null;
  const shop = r.shops[0];
  const named = shop
    ? `${pick(both("Shop", "ሱቅ"), lang)}: <a href="${html(shopLink(bot, shop.code))}">${html(shop.name)}</a>`
    : null;
  const keyboard = new InlineKeyboard();
  if (!r.total && !items.length && !shop) {
    // "hello", "thank you": not a search at all, as often as a thing no shop sells.
    keyboard.url(pick(both("Open Yene Store", "የኔ ስቶርን ክፈት"), lang), homeLink(bot));
    if (r.q) keyboard.row().text(pick(TELL_ME_ONE, lang), "fa");
    return {
      text: pick(
        both(
          `No shop has “${html(r.q)}” today.\n\nWrite what you are looking for, for example: white shoes under 5000`,
          `ዛሬ “${html(r.q)}” ያለው ሱቅ የለም።\n\nየሚፈልጉትን ይጻፉ፤ ለምሳሌ፦ ነጭ ጫማ ከ5000 በታች`,
        ),
        lang,
      ),
      photo: null,
      keyboard,
    };
  }
  const head = r.total
    ? `<b>${headline(r, lang)}</b>`
    : `<b>${pick(both(`No shop has “${html(r.q)}” today.`, `ዛሬ “${html(r.q)}” ያለው ሱቅ የለም።`), lang)}</b>${
        items.length ? `\n${pick(both("The closest:", "የሚቀርቡት፦"), lang)}` : ""
      }`;
  if (r.total > items.length || !r.total)
    keyboard.url(
      r.total
        ? pick(both(`See all ${number(r.total)}`, `ሁሉንም ${number(r.total)} ይዩ`), lang)
        : pick(both("Open Yene Store", "የኔ ስቶርን ክፈት"), lang),
      r.total ? searchLink(bot, q) : homeLink(bot),
    );
  keyboard.row().text(pick(r.total ? TELL_ME : TELL_ME_ONE, lang), "fa");
  return {
    text: [fixed, head, "", ...lines, ...(named ? ["", named] : [])].filter((x) => x !== null).join("\n"),
    photo: items[0] ? shareImageUrl("p", items[0].publicId, items[0].photo ?? items[0].shop.logoUrl) : null,
    keyboard,
  };
}
const TELL_ME = both("Tell me when new ones come in", "አዲስ ሲገባ ንገሩኝ");
const TELL_ME_ONE = both("Tell me when one comes in", "ሲገባ ንገሩኝ");

/** The words of the message an answer replies to: written, or brought by "/start q_…". */
export function askedIn(text: string | undefined): string | null {
  if (!text) return null;
  const start = /^\/start(?:@\w+)?\s+(\S+)$/.exec(text);
  if (start) return wordsOf(start[1]!);
  return text.startsWith("/") ? null : clean(text) || null;
}

/** "Tell me when new ones come in": the search saved as an item alert, as the app saves it. */
export async function alertFromBot(userId: number, asked: string | null): Promise<Say> {
  if (!asked || asked.length < 2)
    return both("Write the words again, then tap this.", "ቃላቱን እንደገና ይጻፉና ይህን ይንኩ።");
  const r = await find({ q: asked, count: false, ads: false });
  const cost = r.chips.find((c) => c.group === "price");
  const q = cost?.without?.trim() || r.q;
  const birr = (santim: number | null | undefined) => (santim ? Math.ceil(santim / 100) : null);
  await createAlert(userId, {
    label: q.slice(0, 60),
    maxPrice: birr(cost?.max),
    shopType: null,
    area: null,
    find: { q, f: "", minPrice: birr(cost?.min), sale: false },
  });
  return both(
    "Saved. You get a message when one is listed, back in stock or cheaper.",
    "ተቀምጧል። ሲገባ፣ ተመልሶ ሲመጣ ወይም ሲቀንስ መልዕክት ይደርስዎታል።",
  );
}
