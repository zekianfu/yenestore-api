import { eq } from "drizzle-orm";
import type { Bot } from "grammy";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { itemAlerts, products, searchDays, users } from "../db/schema";
import { parseStartParam, searchLink, searchParam, wordsOf } from "../lib/start-param";
import { indexProducts } from "../services/find-index";
import { clearLexicon } from "../services/find-lexicon";
import { clearSearchCounts, flushSearches } from "../services/find-stats";
import { setSwitch } from "../services/switches";
import type { User } from "../services/users";
import { makeUser, resetDb } from "../test/fixtures";
import { makeMarket } from "../test/market";
import { createBot, START_TEXT } from "./bot";

interface Row {
  id: string;
  title: string;
  description: string;
  thumbnail_url: string;
  input_message_content: { message_text: string };
  reply_markup: { inline_keyboard: Record<string, string>[][] };
}
/** The parts of Telegram's requests these tests read. */
interface Payload {
  text: string;
  caption: string;
  results: Row[];
  button: { text: string; start_parameter: string };
  next_offset: string;
  reply_parameters: { message_id: number };
  reply_markup: { inline_keyboard: Record<string, string>[][] };
}

/** Searching from Telegram. Nothing reaches Telegram: every call is kept in `calls`. */
let bot: Bot;
let calls: { method: string; payload: Payload }[];
let noPhoto: boolean;
let owner: User, buyer: User;

beforeAll(async () => {
  await resetDb();
  owner = await makeUser({ name: "Owner" });
  buyer = await makeUser();
  await makeMarket(owner);
  await indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
  clearLexicon();
});
beforeEach(() => {
  calls = [];
  noPhoto = false;
  clearSearchCounts();
  bot = createBot("0:offline-test-token");
  bot.botInfo = { id: 1, is_bot: true, first_name: "Yene Store", username: "yenestorebot" } as never;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) as Payload });
    if (noPhoto && method === "sendPhoto") throw new Error("wrong file");
    return { ok: true, result: true } as never;
  });
});

const from = () => ({ id: buyer.id, is_bot: false, first_name: "Hana" });
const say = (text: string, more: object = {}) =>
  bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 7,
      date: 1_800_000_000,
      chat: { id: buyer.id, type: "private", first_name: "Hana" },
      from: from(),
      text,
      ...(text.startsWith("/")
        ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] }
        : {}),
      ...more,
    },
  } as never);
const ask = async (query: string, offset = "") => {
  await bot.handleUpdate({ update_id: 2, inline_query: { id: "9", from: from(), query, offset } } as never);
  const call = calls.at(-1)!;
  expect(call.method).toBe("answerInlineQuery");
  return call.payload;
};
const tap = (repliedTo: string | null) =>
  bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: "5",
      from: from(),
      chat_instance: "1",
      data: "fa",
      message: {
        message_id: 8,
        date: 1_800_000_000,
        chat: { id: buyer.id, type: "private", first_name: "Hana" },
        ...(repliedTo === null
          ? {}
          : {
              reply_to_message: {
                message_id: 7,
                date: 1,
                chat: { id: buyer.id, type: "private" },
                text: repliedTo,
              },
            }),
      },
    },
  } as never);

describe("words in a link", () => {
  it("come back as they were, in any letters", () => {
    for (const q of ["bag", "white shoes under 5000", "ነጭ ጫማ", "ቦርሳ ከ4000 በታች"]) {
      const param = searchParam(q);
      expect(param).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(wordsOf(param)).toBe(q);
      expect(parseStartParam(param)).toEqual({ kind: "search", q });
    }
  });
  it("lose whole words when they are too long, and never break a letter", () => {
    const long = "ነጭ የሴቶች ጫማ ቁጥር ሠላሳ ስምንት ከአምስት ሺህ ብር በታች";
    const kept = wordsOf(searchParam(long))!;
    expect(long.startsWith(`${kept} `)).toBe(true);
    expect(searchParam("a".repeat(80))).toBe("");
    expect(searchLink("yenestorebot", "a".repeat(80))).toBe("https://t.me/yenestorebot?startapp");
  });
  it("made by someone else are not opened", () => {
    for (const x of ["q_", "q_!", "q_AAAA", "q__w", `q_${Buffer.from("a\nb\u0007").toString("base64url")}`])
      expect(parseStartParam(x), x).toEqual({ kind: "unknown" });
  });
});

describe("@yenestorebot in any chat", () => {
  it("shows items to pick, each sent as a card with a link button", async () => {
    const a = await ask("bag");
    expect(a.results.length).toBeGreaterThan(1);
    const tote = a.results.find((r: Row) => r.title === "Leather tote")!;
    expect(tote.description).toMatch(/^1,200 ETB · Kidus Fashion/);
    expect(tote.input_message_content.message_text).toContain("<b>Leather tote</b>");
    expect(tote.thumbnail_url).toContain("/v1/share/img/p/");
    // In someone else's chat Telegram takes only links, never Mini App buttons.
    const button = tote.reply_markup.inline_keyboard[0]![0]!;
    expect(Object.keys(button).sort()).toEqual(["text", "url"]);
    expect(button.url).toMatch(/\?startapp=kidus-fashion_p[A-Za-z0-9]{6}$/);
    expect(a.button).toEqual({
      text: `See all ${a.results.length} in Yene Store`,
      start_parameter: searchParam("bag"),
    });
    expect(a).toMatchObject({ is_personal: true, cache_time: 60, next_offset: "" });
  });
  it("shows what is new before anything is typed, page after page", async () => {
    const one = await ask("");
    expect(one.results).toHaveLength(24);
    expect(one.next_offset).toBe("2");
    const two = await ask("", "2");
    const ids = new Set(one.results.map((r: Row) => r.id));
    expect(two.results.some((r: Row) => ids.has(r.id))).toBe(false);
  });
  it("says so when only close items exist, and when nothing does", async () => {
    const near = await ask("red shoes size 46");
    expect(near.results.length).toBeGreaterThan(0);
    expect(near.button.text).toBe("None today. These are the closest");
    const none = await ask("qqqqzzzz");
    expect(none.results).toEqual([]);
    expect(none.button.text).toBe("No shop has this today");
  });
  it("never shows an item of a shop that isn't open", async () => {
    const a = await ask("sneakers");
    expect(a.results.map((r: Row) => r.title)).not.toContain("Paused sneakers");
    expect(a.results.map((r: Row) => r.title)).not.toContain("Early sneakers");
  });
  it("is not counted as a search", async () => {
    await ask("netela");
    await flushSearches();
    expect(await db.select().from(searchDays)).toEqual([]);
  });
  it("escapes what a shop wrote", async () => {
    const [p] = await db.select().from(products).where(eq(products.name, "Netela"));
    await db.update(products).set({ name: "Netela <b>&" }).where(eq(products.id, p!.id));
    const a = await ask("netela");
    const r = a.results.find((x: Row) => x.title === "Netela <b>&")!;
    expect(r.input_message_content.message_text).toContain("Netela &lt;b&gt;&amp;");
    await db.update(products).set({ name: "Netela" }).where(eq(products.id, p!.id));
  });
});

describe("words written to the bot", () => {
  it("are answered with the first items, a link to all, and an alert", async () => {
    await say("kemis under 6000");
    expect(calls).toHaveLength(1);
    const { method, payload } = calls[0]!;
    expect(method).toBe("sendPhoto");
    expect(payload.caption).toMatch(/^<b>\d+ items for “kemis”, up to 6,000 ETB<\/b>/);
    expect(payload.caption).toMatch(/\n1\. <a href="https:\/\/t\.me\/[^"]+_p[A-Za-z0-9]{6}">/);
    expect(payload.caption.length).toBeLessThanOrEqual(1024);
    expect(payload.reply_parameters.message_id).toBe(7);
    const buttons = payload.reply_markup.inline_keyboard.flat();
    expect(buttons.at(-1)).toEqual({ text: "Tell me when new ones come in", callback_data: "fa" });
  });
  it("are counted as a search", async () => {
    await say("netela");
    await flushSearches();
    expect((await db.select().from(searchDays)).length).toBeGreaterThan(0);
  });
  it("are answered in the person's language", async () => {
    await db.update(users).set({ language: "am" }).where(eq(users.id, buyer.id));
    await say("ቀሚስ");
    expect(calls[0]!.payload.caption).toMatch(/^<b>ለ“ቀሚስ” \d+ ዕቃ<\/b>/);
    await db.update(users).set({ language: "en" }).where(eq(users.id, buyer.id));
  });
  it("say a fixed spelling, and help when nothing is found", async () => {
    await say("iphnoe 13 por");
    expect(calls[0]!.payload.caption).toMatch(/^Showing “iphone 13 pro”\./);
    calls = [];
    await say("hello there friend");
    expect(calls[0]!.method).toBe("sendMessage");
    expect(calls[0]!.payload.text).toContain("white shoes under 5000");
  });
  it("still get the words when Telegram can't fetch the picture", async () => {
    noPhoto = true;
    await say("netela");
    expect(calls.map((c) => c.method)).toEqual(["sendPhoto", "sendMessage"]);
    expect(calls[1]!.payload.text).toBe(calls[0]!.payload.caption);
  });
  it("are left alone in groups, for commands, and for a card picked from the rows", async () => {
    await say("bag", { chat: { id: -100, type: "supergroup", title: "Friends" } });
    await say("bag", { via_bot: { id: 1, is_bot: true, first_name: "Yene Store" } });
    await say("/unknown");
    expect(calls).toEqual([]);
  });
  it("answer the words that came with /start from another chat", async () => {
    await say(`/start ${searchParam("bag")}`);
    expect(calls[0]!.payload.caption).toMatch(/items for “bag”/);
    calls = [];
    await say("/start home");
    expect(calls[0]!.payload.text).toBe(START_TEXT);
  });
  it("open the app instead while the marketplace is switched off", async () => {
    await setSwitch(owner.id, "marketplace", false, null);
    try {
      await say("bag");
      expect(calls[0]!.payload.text).toBe(START_TEXT);
      expect((await ask("bag")).results).toEqual([]);
    } finally {
      await setSwitch(owner.id, "marketplace", true, null);
    }
  });
});

describe("Tell me when new ones come in", () => {
  const mine = () => db.select().from(itemAlerts).where(eq(itemAlerts.userId, buyer.id));
  it("saves the search, with its price, as an alert", async () => {
    await tap("kemis under 6000");
    expect(calls[0]!.payload.text).toMatch(/^Saved\./);
    const [a] = await mine();
    expect(a).toMatchObject({ label: "kemis", maxPriceSantim: 600_000 });
    // The same again is the same alert.
    await tap("kemis under 6000");
    expect(await mine()).toHaveLength(1);
  });
  it("works for words that came with /start, and asks again when they are gone", async () => {
    await tap(`/start ${searchParam("jebena")}`);
    expect((await mine()).map((a) => a.label)).toContain("jebena");
    await tap(null);
    expect(calls.at(-1)!.payload.text).toMatch(/^Write the words again/);
  });
});
