import { eq } from "drizzle-orm";
import type { Bot } from "grammy";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { orders, outbox, questionMessages, things, users } from "../db/schema";
import { env } from "../env";
import { placeOrder } from "../services/orders";
import { ask } from "../services/questions";
import { makeShop, makeUser, resetDb } from "../test/fixtures";
import { createBot, showOpenButton, START_TEXT } from "./bot";

/**
 * The bot's chat leads into the Mini App. Nothing here reaches Telegram: every call the bot would
 * make is caught and kept in `calls`.
 */
let bot: Bot;
let calls: Array<{ method: string; payload: Record<string, unknown> }>;
let refuse: boolean;

beforeEach(async () => {
  await resetDb();
  calls = [];
  refuse = false;
  bot = createBot("0:offline-test-token");
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: "Yene Store",
    username: "yenestorebot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: true,
  } as unknown as typeof bot.botInfo;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown> });
    if (refuse) throw new Error("Telegram said no");
    return { ok: true, result: true } as never;
  });
});

const start = (userId: number, chatType: "private" | "group" = "private") =>
  bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 1_800_000_000,
      chat:
        chatType === "private"
          ? { id: userId, type: "private", first_name: "Hana" }
          : { id: -100, type: "group", title: "Friends" },
      from: { id: userId, is_bot: false, first_name: "Hana" },
      text: "/start",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  } as never);

describe("opening the bot leads into the Mini App", () => {
  it("/start answers with one button that opens the Mini App, and the person can get messages", async () => {
    await start(777_001);
    expect(calls).toEqual([
      {
        method: "sendMessage",
        payload: {
          chat_id: 777_001,
          text: START_TEXT,
          reply_markup: {
            inline_keyboard: [[{ text: "Open Yene Store", web_app: { url: env.MINIAPP_URL } }]],
          },
        },
      },
    ]);
    // The words name the button, so the two must stay the same.
    expect(START_TEXT).toContain("Open Yene Store");
    const [saved] = await db.select().from(users).where(eq(users.id, 777_001));
    expect(saved!.canMessage).toBe(true);
  });

  it("/start in a group is not answered", async () => {
    await start(777_002, "group");
    expect(calls).toEqual([]);
  });

  it("the button beside the message box opens the Mini App, in every private chat", async () => {
    expect(await showOpenButton(bot.api)).toBe(true);
    // No chat_id: Telegram then changes the bot's default button, not one chat's.
    expect(calls).toEqual([
      {
        method: "setChatMenuButton",
        payload: { menu_button: { type: "web_app", text: "Open", web_app: { url: env.MINIAPP_URL } } },
      },
    ]);
  });

  it("if Telegram refuses the button, the server carries on", async () => {
    refuse = true;
    expect(await showOpenButton(bot.api)).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("the Confirm button under a new-order alert", () => {
  it("confirms the order in the chat, and the shop hears about the item it left low", async () => {
    const [owner, buyer] = [await makeUser({ name: "Owner" }), await makeUser({ name: "Buyer" })];
    const s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 2 }]);
    const o = await placeOrder(s.shop, s.shopId, buyer, {
      items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });

    await bot.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb1",
        from: { id: owner.id, is_bot: false, first_name: "Owner" },
        chat_instance: "1",
        data: `oc:${o.id}`,
        message: {
          message_id: 5,
          date: 1_800_000_000,
          chat: { id: owner.id, type: "private", first_name: "Owner" },
        },
      },
    } as never);

    const [after] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(after!.status).toBe("confirmed");
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery", "editMessageReplyMarkup"]);
    expect(calls[0]!.payload.text).toBe("Order #1 confirmed.");
    const low = (await db.select().from(outbox)).filter(
      (r) => r.dedupeKey === `o${o.id}:staff:${owner.id}:low`,
    );
    expect(low.map((r) => String(r.payload.text))).toEqual([
      "Running low at bole-mobile\n\niPhone 13: 1 in stock\n\nCounted after order #1 was confirmed.",
    ]);
  });
});

describe("questions and things in the chat", () => {
  const sofa = async (sellerId: number) => {
    const [t] = await db
      .insert(things)
      .values({
        publicId: "Ab3dE9",
        sellerId,
        name: "Old sofa",
        priceSantim: 500_000,
        category: "furniture",
        condition: "used",
        area: "bole",
        status: "live",
        ok: true,
        endsAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    return t!.id;
  };
  const from = (id: number) => ({ id, is_bot: false, first_name: "Hana" });
  const reply = (userId: number, to: string, text: string, toBot = true) =>
    bot.handleUpdate({
      update_id: 5,
      message: {
        message_id: 9,
        date: 1_800_000_000,
        chat: { id: userId, type: "private", first_name: "Hana" },
        from: from(userId),
        text,
        reply_to_message: {
          message_id: 8,
          date: 1_800_000_000,
          chat: { id: userId, type: "private", first_name: "Hana" },
          from: toBot ? { id: 1, is_bot: true, first_name: "Yene Store" } : from(userId),
          text: to,
        },
      },
    } as never);
  const press = (userId: number, data: string) =>
    bot.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "1",
        chat_instance: "1",
        from: from(userId),
        data,
        message: {
          message_id: 8,
          date: 1_800_000_000,
          chat: { id: userId, type: "private", first_name: "Hana" },
        },
      },
    } as never);

  it("a reply under a question answers it, only from one of its two sides", async () => {
    const [seller, buyer, other] = [await makeUser(), await makeUser(), await makeUser()];
    await sofa(seller.id);
    const id = await ask(buyer, { kind: "thing", id: "Ab3dE9" }, "Is it clean?");
    const words = async () => (await db.select().from(questionMessages)).map((m) => m.body);
    await reply(other.id, `x\nQ${id}`, "I read this");
    await reply(seller.id, `x\nQ${id}`, "Not to the bot", false);
    await reply(seller.id, "x", "No mark");
    expect(await words()).toEqual(["Is it clean?"]);
    await reply(seller.id, `x\nQ${id}`, "Yes, very");
    expect(await words()).toEqual(["Is it clean?", "Yes, very"]);
    expect(calls.at(-1)?.payload.text).toBe("Sent ✓");
  });

  it("Sold under the bot's message works only for its seller", async () => {
    const [seller, other] = [await makeUser(), await makeUser()];
    const id = await sofa(seller.id);
    const status = async () => (await db.select().from(things))[0]!.status;
    await press(other.id, `ts:${id}`);
    expect(await status()).toBe("live");
    await press(seller.id, `ts:${id}`);
    expect(await status()).toBe("sold");
  });
});
