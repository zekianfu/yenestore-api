import { eq } from "drizzle-orm";
import type { Bot } from "grammy";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { orders, outbox, users } from "../db/schema";
import { env } from "../env";
import { placeOrder } from "../services/orders";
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
