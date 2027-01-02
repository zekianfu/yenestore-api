import { eq, sql } from "drizzle-orm";
import type { Bot } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  channelPosts,
  outbox,
  plans,
  platformStaff,
  postBatches,
  postItems,
  postMessages,
  products,
  shopChannels,
  shopMembers,
  shops,
  users,
  variants,
} from "../db/schema";
import { removeUnusedFiles } from "../jobs/cleanup";
import { setBilling } from "../services/billing";
import { channelSweep } from "../services/channels";
import { deleteProduct } from "../services/manage-catalogue";
import {
  editedPost,
  cleanPosts,
  dropShopPosts,
  forgetPoster,
  keepPost,
  postSweep,
  savePostItem,
  sellPosts,
  type PostTools,
} from "../services/posts";
import { clearSwitchCache, setSwitch } from "../services/switches";
import type { User } from "../services/users";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { createBot, BOT_UPDATES, START_TEXT } from "./bot";

// The storage is not there in tests: these files "exist".
const stored = vi.hoisted(() => ({ keys: new Set<string>(), removed: [] as string[] }));
vi.mock("../services/storage", async (importActual) => ({
  ...(await importActual<typeof import("../services/storage")>()),
  objectExists: async (key: string) => stored.keys.has(key),
  listStored: async (bucket: string, prefix: string) => ({
    items:
      bucket === "public" && prefix === "s/"
        ? [...stored.keys].sort().map((key) => ({ key, modified: new Date(0) }))
        : [],
    next: null,
  }),
  deleteObjects: async (keys: string[]) => {
    for (const k of keys) {
      stored.keys.delete(k);
      stored.removed.push(k);
    }
  },
}));

let bot: Bot;
let calls: Array<{ method: string; payload: Record<string, unknown> }>;
let owner: User, manager: User, seller: User, stranger: User, admin: User;
let A: TestShop, B: TestShop;
let n = 0;
/** file ids asked for, and the ones Telegram won't give. */
let asked: string[];
let broken: Set<string>;

const CHANNEL = -1_001_234;
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const tools: PostTools = {
  photo: async (id) => {
    asked.push(id);
    return broken.has(id) ? null : Buffer.from(id);
  },
  save: async (shopId) => {
    const key = `s/${shopId}/p/${uuid(++n)}.webp`;
    stored.keys.add(key);
    return key;
  },
};

const app = createApp();
const call = async (u: User, path: string, method = "GET", data?: unknown) => {
  const res = await app.request(`/v1/manage/${path}`, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return {
    status: res.status, // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: (await res.json()) as any,
  };
};

beforeEach(async () => {
  await resetDb();
  calls = [];
  asked = [];
  broken = new Set();
  stored.keys.clear();
  stored.removed = [];
  [owner, manager, seller, stranger, admin] = await Promise.all([
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser(),
  ]);
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  A = await makeShop("selam-habesha", owner, [{ name: "Gold kemis", priceSantim: 700_000, stock: 2 }], {
    type: "clothes",
    name: "Selam Habesha",
  });
  B = await makeShop("bole-mobile", await makeUser(), [], { name: "Bole Mobile" });
  await db.insert(shopMembers).values([
    { shopId: A.shopId, userId: manager.id, role: "manager" },
    { shopId: A.shopId, userId: seller.id, role: "staff" },
  ]);
  bot = createBot("0:offline-test-token");
  bot.botInfo = { id: 1, is_bot: true, first_name: "Yene Store", username: "yenestorebot" } as never;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown> });
    return { ok: true, result: true } as never;
  });
});

let update = 0;
let message = 100;
const photo = (id: string) => [
  { file_id: `${id}-small`, file_unique_id: `${id}-s`, width: 90, height: 90 },
  { file_id: id, file_unique_id: `u-${id}`, width: 1280, height: 1280 },
];
const from = (post: number, chat = CHANNEL) => ({
  type: "channel",
  chat: { id: chat, type: "channel", title: "Selam Habesha" },
  message_id: post,
  date: 1_796_000_000 + post,
});
/** A message in a person's own chat with the bot. */
const send = (u: User, more: Record<string, unknown>, id = ++message) =>
  bot.handleUpdate({
    update_id: ++update,
    message: {
      message_id: id,
      date: 1_800_000_000,
      chat: { id: u.id, type: "private", first_name: u.firstName },
      from: { id: u.id, is_bot: false, first_name: u.firstName },
      ...more,
    },
  } as never);
const forward = (u: User, post: number, caption: string | undefined, more: Record<string, unknown> = {}) =>
  send(u, { photo: photo(`f${post}`), ...(caption ? { caption } : {}), forward_origin: from(post), ...more });
const inChannel = (post: number, more: Record<string, unknown>) =>
  bot.handleUpdate({
    update_id: ++update,
    channel_post: {
      message_id: post,
      date: 1_800_000_000,
      chat: { id: CHANNEL, type: "channel", title: "Selam Habesha" },
      ...more,
    },
  } as never);
const connect = (more: Partial<typeof shopChannels.$inferInsert> = {}) =>
  db
    .insert(shopChannels)
    .values({
      shopId: A.shopId,
      chatId: CHANNEL,
      kind: "channel",
      title: "Selam Habesha",
      canPost: true,
      connectedBy: owner.id,
      ...more,
    })
    .returning();

/** Nothing more came for a while: read what is there. */
const read = async () => {
  await db.execute(
    sql`update post_batches set last_at = last_at - interval '1 minute' where status = 'open'`,
  );
  return postSweep(tools);
};
const items = () => db.select().from(postItems).orderBy(postItems.id);
const said = async (u: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, u.id)).orderBy(outbox.id)).map(
    (m) =>
      m.payload as {
        text: string;
        reply_markup?: { inline_keyboard: Record<string, string>[][] };
        entities?: unknown;
      },
  );
const KEMIS = "Habesha kemis, hand made\nSize S M L XL\n3,200 birr\nCall 0911 23 45 67 @selamhabesha";

describe("forwarding posts to the bot", () => {
  it("answers once for all of them, with what is ready and what needs the shop", async () => {
    await forward(owner, 1, KEMIS);
    await forward(owner, 2, "Netela\nዋጋ 850 ብር");
    await forward(owner, 3, "New scarves just arrived");
    await forward(owner, 4, "Gold Kemis\n7000 birr");
    expect(calls).toEqual([]);
    expect(await read()).toBe(4);
    const out = await said(owner);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe(
      "I read 4 posts.\n2 items are ready.\n1 has no price.\n1 looks like an item you already have.",
    );
    expect(out[0]!.entities).toEqual([{ type: "bold", offset: 0, length: 15 }]);
    expect(out[0]!.reply_markup!.inline_keyboard).toEqual([
      [{ text: "Check them", url: "https://t.me/yenestorebot?startapp=manage_selam-habesha_posts" }],
    ]);
    const [first] = await items();
    expect(first).toMatchObject({
      shopId: A.shopId,
      name: "Habesha kemis, hand made",
      priceSantim: 320_000,
      sizes: ["S", "M", "L", "XL"],
      status: "waiting",
      originChat: CHANNEL,
    });
    expect(first!.photos).toHaveLength(1);
    expect(asked).toContain("f1");
    // Nothing is on sale by itself.
    expect(await db.select().from(products).where(eq(products.shopId, A.shopId))).toHaveLength(1);
    // And nothing more is said later.
    await read();
    expect(await said(owner)).toHaveLength(1);
  });

  it("answers in Amharic for someone who uses it", async () => {
    await db.update(users).set({ language: "am" }).where(eq(users.id, owner.id));
    await forward(owner, 1, KEMIS);
    await read();
    expect((await said(owner))[0]!.text).toBe("1 ልጥፍ አንብቤያለሁ።\n1 ዕቃ ዝግጁ ነው።");
  });

  it("makes one item of an album, whichever photo comes first, and leaves no photo out", async () => {
    await forward(owner, 12, undefined, { media_group_id: "77" });
    await forward(owner, 10, KEMIS, { media_group_id: "77" });
    await forward(owner, 11, undefined, { media_group_id: "77" });
    await forward(owner, 13, "Another dress 900 birr");
    await read();
    const all = await items();
    expect(all).toHaveLength(2);
    expect(all[0]!.photos).toHaveLength(3);
    expect((await said(owner))[0]!.text).toContain("I read 2 posts.\n2 items are ready.");
  });

  it("adds the photos of an album that came after it was read", async () => {
    await forward(owner, 10, KEMIS, { media_group_id: "77" });
    await read();
    await forward(owner, 11, undefined, { media_group_id: "77" });
    await read();
    const all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]!.photos).toHaveLength(2);
    expect(await said(owner)).toHaveLength(1);
  });

  it("keeps at most eight photos of an album", async () => {
    for (let i = 0; i < 10; i++)
      await forward(owner, 20 + i, i === 0 ? KEMIS : undefined, { media_group_id: "78" });
    await read();
    expect((await items())[0]!.photos).toHaveLength(8);
    expect(asked).toHaveLength(8);
  });

  it("reads a photo and the words sent right after it as one post", async () => {
    await send(owner, { photo: photo("p"), forward_origin: from(5) });
    await send(owner, { text: KEMIS, forward_origin: from(6) });
    await read();
    const all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ priceSantim: 320_000 });
    expect(all[0]!.photos).toHaveLength(1);
  });

  it("never makes two items from the same post", async () => {
    await forward(owner, 1, KEMIS);
    // Telegram sends the same update again.
    await send(owner, { photo: photo("f1"), caption: KEMIS, forward_origin: from(1) }, message);
    await read();
    expect(await items()).toHaveLength(1);
    // Forwarded again, by someone else of the shop too.
    await forward(owner, 1, KEMIS);
    await forward(manager, 1, KEMIS);
    await read();
    expect(await items()).toHaveLength(1);
    expect((await said(owner))[1]!.text).toBe("I read 1 post.\n1 you sent before.");
    expect((await said(manager))[0]!.text).toBe("I read 1 post.\n1 you sent before.");
  });

  it("knows a post again once it is on sale, and not once the item is gone", async () => {
    await forward(owner, 1, KEMIS);
    await read();
    const [i] = await items();
    await sellPosts(A.shop, A.shopId, owner.id, [i!.id], 2);
    await forward(owner, 1, KEMIS);
    await read();
    expect(await items()).toHaveLength(1);
    const [p] = await db.select().from(products).where(eq(products.name, "Habesha kemis, hand made"));
    await deleteProduct(A.shopId, owner.id, p!.publicId);
    await forward(owner, 1, KEMIS);
    await read();
    expect(await items()).toHaveLength(2);
  });

  it("never makes two items when two server copies read at once", async () => {
    await forward(owner, 1, KEMIS);
    await forward(manager, 1, KEMIS);
    await db.execute(sql`update post_batches set last_at = last_at - interval '1 minute'`);
    await Promise.all([postSweep(tools), postSweep(tools), postSweep(tools)]);
    expect(await items()).toHaveLength(1);
    expect(await said(owner)).toHaveLength(1);
    expect(await said(manager)).toHaveLength(1);
  });

  it("leaves out what Yene Store posted itself", async () => {
    const [c] = await connect();
    await db.insert(channelPosts).values({
      shopId: A.shopId,
      channelId: c!.id,
      kind: "items",
      items: [],
      status: "sent",
      messageId: 50,
    } as never);
    await forward(owner, 50, KEMIS);
    await forward(owner, 51, KEMIS, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "Buy", url: "https://t.me/yenestorebot?startapp=selam-habesha_pAAAAAA_c4" }],
        ],
      },
    });
    await forward(owner, 52, KEMIS, { via_bot: { id: 1, is_bot: true, first_name: "Yene Store" } });
    await read();
    expect(await items()).toHaveLength(0);
    expect((await said(owner))[0]!.text).toBe(
      "I read 3 posts.\n3 were made by Yene Store, so I left them out.",
    );
    expect(asked).toEqual([]);
  });

  it("makes the item without a photo Telegram no longer has, and says so", async () => {
    broken.add("f1");
    await forward(owner, 1, KEMIS);
    await read();
    expect((await items())[0]!.photos).toEqual([]);
    expect((await said(owner))[0]!.text).toBe("I read 1 post.\n1 has no photo.");
  });

  it("counts greetings and notices as nothing to sell", async () => {
    await send(owner, { text: "Happy new year to all our customers!", forward_origin: from(9) });
    await read();
    expect(await items()).toHaveLength(0);
    expect((await said(owner))[0]!.text).toBe("I read 1 post.\n1 doesn't sell anything.");
  });

  it("stops at the daily limit and says how many were left", async () => {
    await forward(owner, 1, KEMIS);
    await db.execute(sql`update rate_limits set hits = 1000 where key = ${`posts:${owner.id}`}`);
    await forward(owner, 2, "Scarf 500 birr");
    await forward(owner, 3, "Shawl 600 birr");
    await read();
    expect(await items()).toHaveLength(1);
    expect((await said(owner))[0]!.text).toContain("2 more messages were too many for one day.");
  });
});

describe("who can", () => {
  it("answers sellers, strangers and former managers as anyone else", async () => {
    await forward(seller, 1, KEMIS);
    await forward(stranger, 2, KEMIS);
    expect(calls.map((c) => c.payload.text)).toEqual([START_TEXT, START_TEXT]);
    // A pile of photos gets one answer, not one each.
    for (let i = 3; i < 9; i++) await forward(stranger, i, undefined, { media_group_id: "5" });
    expect(calls).toHaveLength(2);
    expect(await db.select().from(postMessages)).toHaveLength(0);
    // Forwarded words are searched, as before.
    await send(stranger, { text: "Gold kemis", forward_origin: from(20) });
    expect(calls).toHaveLength(3);
  });

  it("doesn't read for someone who left the shop while the posts waited", async () => {
    await forward(manager, 1, KEMIS);
    await db.delete(shopMembers).where(eq(shopMembers.userId, manager.id));
    await read();
    expect(await items()).toHaveLength(0);
    expect(await db.select().from(postBatches)).toHaveLength(0);
    expect(await said(manager)).toHaveLength(0);
  });

  it("leaves groups, and a photo without words of their own, alone", async () => {
    await bot.handleUpdate({
      update_id: ++update,
      message: {
        message_id: 5,
        date: 1,
        chat: { id: -5, type: "supergroup", title: "G" },
        from: { id: owner.id, is_bot: false, first_name: "O" },
        photo: photo("g"),
        caption: KEMIS,
        forward_origin: from(1),
      },
    } as never);
    expect(await db.select().from(postMessages)).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it("says it is paused, once, while it is switched off", async () => {
    await setSwitch(admin.id, "posts_to_items", false, null);
    clearSwitchCache();
    for (let i = 1; i < 6; i++) await forward(owner, i, KEMIS);
    expect(calls.map((c) => c.payload.text)).toEqual([
      "Turning posts into items is paused for now. Please try again later.",
    ]);
    expect(await db.select().from(postMessages)).toHaveLength(0);
  });

  it("asks someone with two shops which one, once", async () => {
    await db.insert(shopMembers).values({ shopId: B.shopId, userId: owner.id, role: "manager" });
    await forward(owner, 1, KEMIS);
    await forward(owner, 2, "Scarf 500 birr");
    await read();
    await forward(owner, 3, "Shawl 600 birr");
    await read();
    const out = await said(owner);
    // One pile: more of them are asked about again, with the number that is right now.
    expect(out.map((m) => m.text)).toEqual([
      "Which shop are these 2 posts for?",
      "Which shop are these 3 posts for?",
    ]);
    const buttons = out[0]!.reply_markup!.inline_keyboard.flat() as { text: string; callback_data: string }[];
    expect(buttons.map((b) => b.text)).toEqual(["Bole Mobile", "Selam Habesha"]);
    const press = (u: User, data: string) =>
      bot.handleUpdate({
        update_id: ++update,
        callback_query: {
          id: "1",
          from: { id: u.id, is_bot: false, first_name: "x" },
          chat_instance: "1",
          data,
          message: { message_id: 9, date: 1, chat: { id: u.id, type: "private", first_name: "x" } },
        },
      } as never);
    const yes = buttons[1]!.callback_data;
    // Not someone else's question, and not a shop that isn't theirs.
    await press(stranger, yes);
    await press(owner, yes.replace(/\d+$/, "999"));
    expect(await read()).toBe(0);
    calls = [];
    await press(owner, yes);
    expect(calls.at(-1)).toMatchObject({
      method: "editMessageText",
      payload: { text: "For Selam Habesha. I am reading them now." },
    });
    await read();
    expect((await items()).map((i) => i.shopId)).toEqual([A.shopId, A.shopId, A.shopId]);
    expect((await said(owner))[2]!.text).toBe("I read 3 posts.\n3 items are ready.");
    calls = [];
    await press(owner, yes);
    expect(calls[0]!.payload.show_alert).toBe(true);
  });

  it("asks again when they left the shop they had chosen", async () => {
    const C = await makeShop("third", await makeUser(), [], { name: "Third" });
    await db.insert(shopMembers).values([
      { shopId: B.shopId, userId: owner.id, role: "manager" },
      { shopId: C.shopId, userId: owner.id, role: "manager" },
    ]);
    await forward(owner, 1, KEMIS);
    await read();
    await db.update(postBatches).set({ status: "reading", shopId: C.shopId });
    await db.delete(shopMembers).where(eq(shopMembers.shopId, C.shopId));
    await read();
    expect(await items()).toEqual([]);
    expect(await said(owner)).toHaveLength(2);
    expect((await db.select().from(postBatches))[0]).toMatchObject({ status: "asking", shopId: null });
  });

  it("doesn't take a photo that answers a question for a post", async () => {
    const question = {
      message_id: 50,
      date: 1,
      chat: { id: owner.id, type: "private", first_name: "x" },
      from: { id: 1, is_bot: true, first_name: "Yene Store" },
      text: "Liya asks about Gold kemis\n\nIs it new?\n\nReply to answer.\nQ12",
    };
    await send(owner, { photo: photo("x"), caption: "It looks like this", reply_to_message: question });
    await send(stranger, {
      voice: { file_id: "v", file_unique_id: "v", duration: 2 },
      reply_to_message: question,
    });
    expect(calls.map((c) => String(c.payload.text).slice(0, 15))).toEqual([
      "Only words can ",
      "Only words can ",
    ]);
    expect(await db.select().from(postMessages)).toEqual([]);
  });

  it("knows the shop by the channel the post stands in", async () => {
    await db.insert(shopMembers).values({ shopId: B.shopId, userId: owner.id, role: "manager" });
    await connect();
    await forward(owner, 1, KEMIS);
    await read();
    expect((await items())[0]!.shopId).toBe(A.shopId);
    expect((await said(owner))[0]!.text).toContain("I read 1 post.");
  });
});

describe("a connected channel's new posts", () => {
  it("asks Telegram for them", () => {
    expect(BOT_UPDATES).toContain("channel_post");
  });

  it("are read only when the shop turned it on", async () => {
    await inChannel(1, { photo: photo("a"), caption: KEMIS });
    await connect();
    await inChannel(2, { photo: photo("b"), caption: KEMIS });
    expect(await db.select().from(postMessages)).toHaveLength(0);
  });

  it("wait for the shop, which is told", async () => {
    await connect({ readPosts: true });
    await inChannel(1, { photo: photo("a"), caption: KEMIS });
    await inChannel(2, { text: "Good morning! 3000 birr" });
    await inChannel(3, { photo: photo("c"), caption: "New things are coming" });
    await read();
    const all = await items();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "waiting", shopId: A.shopId, originChat: CHANNEL });
    for (const u of [owner, manager])
      expect((await said(u))[0]!.text).toBe(
        "New from your post in Selam Habesha:\nHabesha kemis, hand made\n\nCheck it, then put it on sale.",
      );
    expect(await said(seller)).toHaveLength(0);
    // The same post forwarded later is known.
    await forward(owner, 1, KEMIS);
    await read();
    expect(await items()).toHaveLength(1);
  });

  it("follow what the channel changes, until the shop has looked at it", async () => {
    await connect({ readPosts: true });
    const edit = (post: number, more: Record<string, unknown>) =>
      bot.handleUpdate({
        update_id: ++update,
        edited_channel_post: {
          message_id: post,
          date: 1_800_000_000,
          edit_date: 1_800_000_060,
          chat: { id: CHANNEL, type: "channel", title: "Selam Habesha" },
          photo: photo(`c${post}`),
          ...more,
        },
      } as never);
    await inChannel(1, { photo: photo("c1"), caption: "Scarf 500 birr" });
    await edit(1, { caption: "Scarf 600 birr" });
    await read();
    expect((await items())[0]).toMatchObject({ name: "Scarf", priceSantim: 60_000 });
    await edit(1, { caption: "Silk scarf 650 birr" });
    expect((await items())[0]).toMatchObject({ name: "Silk scarf", priceSantim: 65_000, sameAs: null });
    await db.update(postItems).set({ checked: true });
    await edit(1, { caption: "Scarf 1 birr" });
    expect((await items())[0]).toMatchObject({ name: "Silk scarf", priceSantim: 65_000 });
    await edit(77, { caption: "Never seen 5 birr" });
    expect(await items()).toHaveLength(1);
    // A post without a price is nothing to sell, until the channel adds one.
    await inChannel(5, { photo: photo("c5"), caption: "New scarves came" });
    await read();
    expect(await items()).toHaveLength(1);
    await edit(5, { caption: "Wool scarf 700 birr" });
    await read();
    expect((await items())[1]).toMatchObject({ name: "Wool scarf", priceSantim: 70_000, status: "waiting" });
    // An album keeps all its photos.
    for (const i of [6, 7, 8])
      await inChannel(i, {
        photo: photo(`c${i}`),
        media_group_id: "late",
        ...(i === 6 ? { caption: "New bags" } : {}),
      });
    await read();
    await edit(6, { media_group_id: "late", caption: "Leather bag 900 birr" });
    await read();
    expect((await items())[2]).toMatchObject({ name: "Leather bag", priceSantim: 90_000 });
    expect((await items())[2]!.photos).toHaveLength(3);
  });

  it("keep an album's item when another of its photos gets words", async () => {
    await connect({ readPosts: true });
    const edit = (post: number, caption: string) =>
      bot.handleUpdate({
        update_id: ++update,
        edited_channel_post: {
          message_id: post,
          date: 1_800_000_000,
          edit_date: 1_800_000_060,
          chat: { id: CHANNEL, type: "channel", title: "Selam Habesha" },
          media_group_id: "album",
          photo: photo(`c${post}`),
          caption,
        },
      } as never);
    await inChannel(1, { photo: photo("c1"), media_group_id: "album", caption: "Scarf 500 birr" });
    await inChannel(2, { photo: photo("c2"), media_group_id: "album" });
    await read();
    await edit(2, "also in red");
    expect(await items()).toMatchObject([{ name: "Scarf", priceSantim: 50_000 }]);
    await edit(1, "Scarf 600 birr");
    expect(await items()).toMatchObject([{ name: "Scarf", priceSantim: 60_000 }]);
  });

  it("are read again when they change while they are read, and the shop hears of one that failed", async () => {
    await connect({ readPosts: true });
    await inChannel(1, { photo: photo("c1"), caption: "Scarf 500 birr" });
    let once = true;
    const slow: PostTools = {
      ...tools,
      photo: async (id) => {
        if (once) {
          once = false;
          await editedPost({
            chatId: CHANNEL,
            messageId: 1,
            albumId: null,
            originChat: CHANNEL,
            originMessage: 1,
            postedAt: new Date(),
            words: "Scarf 600 birr",
            struck: [],
            file: null,
            ours: false,
          });
        }
        return tools.photo(id);
      },
    };
    await db.execute(sql`update post_batches set last_at = last_at - interval '1 minute'`);
    await postSweep(slow);
    expect(await items()).toEqual([]);
    await db.execute(sql`update post_batches set locked_until = null, failed = 1`);
    await postSweep(slow);
    expect(await items()).toMatchObject([{ name: "Scarf", priceSantim: 60_000 }]);
    expect((await said(owner))[0]!.text).toContain("1 more post couldn't be read.");
  });

  it("go on sale at once when the shop doesn't want to be asked", async () => {
    await connect({ readPosts: true, readAskFirst: false, readPieces: 4 });
    await inChannel(1, { photo: photo("a"), caption: KEMIS });
    await inChannel(2, { photo: photo("b"), caption: "Gold kemis\n6500 birr" });
    await read();
    const all = await items();
    // The second looks like an item the shop has: it waits.
    expect(all.map((i) => i.status)).toEqual(["done", "waiting"]);
    const vs = await db.select().from(variants).where(eq(variants.productId, all[0]!.productId!));
    expect(vs.map((v) => [v.options, v.priceSantim])).toEqual([
      [["S"], 320_000],
      [["M"], 320_000],
      [["L"], 320_000],
      [["XL"], 320_000],
    ]);
    expect(await stockOf(vs[0]!.id)).toEqual({ onHand: 4, held: 0 });
    expect((await said(owner))[0]!.text).toBe(
      "On sale from your post in Selam Habesha:\nHabesha kemis, hand made\n\n1 more needs you.",
    );
  });

  it("are not posted back into the same channel as new items", async () => {
    await connect({
      readPosts: true,
      readAskFirst: false,
      newItems: true,
      askFirst: false,
      itemsSince: new Date(Date.now() - 86_400_000),
    });
    await inChannel(1, { photo: photo("a"), caption: KEMIS });
    await read();
    expect((await items())[0]!.status).toBe("done");
    await db.execute(
      sql`update products set published_at = now() - interval '5 hours' where name like 'Habesha%'`,
    );
    await channelSweep(null);
    expect(await db.select().from(channelPosts)).toHaveLength(0);
  });
});

describe("the list", () => {
  const make = async (...captions: string[]) => {
    for (const [i, c] of captions.entries()) await forward(owner, 200 + i, c);
    await read();
    return items();
  };

  it("is only for the owner and managers of the shop", async () => {
    const [i] = await make(KEMIS);
    const body = { name: "X y", priceSantim: 100, sizes: [], categoryId: null, pieces: null, photos: [] };
    for (const u of [seller, stranger]) {
      expect((await call(u, "selam-habesha/posts")).status).toBe(403);
      expect((await call(u, "selam-habesha/posts/count")).status).toBe(403);
      expect((await call(u, `selam-habesha/posts/${i!.id}`, "PUT", body)).status).toBe(403);
      expect((await call(u, `selam-habesha/posts/${i!.id}`, "DELETE")).status).toBe(403);
      expect((await call(u, "selam-habesha/posts/sell", "POST", { ids: [i!.id], pieces: 1 })).status).toBe(
        403,
      );
    }
    // Nor through another shop of one's own.
    const [other] = await db.select().from(shopMembers).where(eq(shopMembers.shopId, B.shopId));
    const o = { id: other!.userId } as User;
    expect((await call(o, "bole-mobile/posts")).body.items).toEqual([]);
    expect((await call(o, `bole-mobile/posts/${i!.id}`, "PUT", body)).status).toBe(409);
    expect((await call(o, `bole-mobile/posts/${i!.id}`, "DELETE")).status).toBe(409);
    expect((await call(o, "bole-mobile/posts/sell", "POST", { ids: [i!.id], pieces: 1 })).body.sold).toBe(0);
    expect((await call(manager, "selam-habesha/posts/count")).body).toEqual({
      waiting: 1,
      version: expect.stringMatching(/^1-\d/),
      bot: "yenestorebot",
    });
    // The words come with the one that is open, and only to its own shop.
    expect((await call(manager, "selam-habesha/posts")).body.items[0].words).toBeUndefined();
    expect((await call(manager, `selam-habesha/posts/${i!.id}`)).body.words).toContain("Habesha kemis");
    expect((await call(o, `bole-mobile/posts/${i!.id}`)).status).toBe(409);
  });

  it("puts the ticked ones on sale, with the number asked once", async () => {
    const all = await make(KEMIS, "Netela\n850 birr", "Scarves, new colours");
    const list = (await call(owner, "selam-habesha/posts")).body;
    expect(list).toMatchObject({ on: true, counted: true, takesSizes: true });
    expect(list.items.map((i: { needs: string | null }) => i.needs)).toEqual(["price", null, null]);
    const ids = all.map((i) => i.id);
    const none = await call(owner, "selam-habesha/posts/sell", "POST", { ids });
    expect(none.status).toBe(422);
    expect(none.body.error.message).toBe("Say how many you have of each.");
    const sold = await call(owner, "selam-habesha/posts/sell", "POST", { ids, pieces: 3 });
    // The one without a price is never sold, even when it is asked for.
    expect(sold.body).toEqual({ sold: 2, left: 0, why: null, which: null, stopped: false });
    expect((await items()).map((i) => i.status)).toEqual(["done", "done", "waiting"]);
    const mine = await db.select().from(products).where(eq(products.shopId, A.shopId));
    expect(mine.map((p) => [p.name, p.status, p.optionNames])).toEqual([
      ["Gold kemis", "active", []],
      ["Habesha kemis, hand made", "active", ["Size"]],
      ["Netela", "active", []],
    ]);
    // Buyers see it, without the phone number.
    const seen = await app.request("/v1/shops/selam-habesha/products", { headers: bearer(stranger) });
    const text = await seen.text();
    expect(text).toContain("Netela");
    expect(text).not.toContain("0911");
  });

  it("makes one product when two people tap at once", async () => {
    const [i] = await make(KEMIS);
    const both = await Promise.all([
      call(owner, "selam-habesha/posts/sell", "POST", { ids: [i!.id], pieces: 1 }),
      call(manager, "selam-habesha/posts/sell", "POST", { ids: [i!.id], pieces: 1 }),
    ]);
    expect(both.map((b) => b.body.sold).sort()).toEqual([0, 1]);
    const mine = await db.select().from(products).where(eq(products.shopId, A.shopId));
    expect(mine).toHaveLength(2);
  });

  it("stops where the plan ends, and keeps the rest", async () => {
    const all = await make(KEMIS, "Netela\n850 birr", "Gabi\n1900 birr");
    const [plan] = await db
      .insert(plans)
      .values({ name: "Basic", monthlySantim: 30_000, yearlySantim: 240_000, sort: 1, maxProducts: 2 })
      .returning();
    await setBilling(admin.id, {
      enabled: true,
      openingFeeSantim: 50_000,
      freeMonths: 1,
      graceDays: 3,
      payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" },
    });
    await db.update(shops).set({ planId: plan!.id, openedAt: new Date() }).where(eq(shops.id, A.shopId));
    const r = await call(owner, "selam-habesha/posts/sell", "POST", { ids: all.map((i) => i.id), pieces: 1 });
    expect(r.body).toMatchObject({ sold: 1, left: 2 });
    expect(r.body.why).toContain("2");
    expect((await items()).map((i) => i.status)).toEqual(["done", "waiting", "waiting"]);
  });

  it("is ready once the shop checked it, and keeps what it wrote", async () => {
    const [i] = await make("Gold kemis\n7000 birr");
    expect(i!.sameAs).toBe("Gold kemis");
    const own = `s/${A.shopId}/p/${uuid(900)}.webp`;
    const save = (more: Record<string, unknown>) =>
      call(owner, `selam-habesha/posts/${i!.id}`, "PUT", {
        name: "  Gold kemis,  long ",
        priceSantim: 690_000,
        sizes: ["M", "L", "M"],
        categoryId: null,
        pieces: 5,
        photos: [...i!.photos, own],
        ...more,
      });
    expect((await save({})).body.error.fields.photos).toMatch(/uploading/);
    stored.keys.add(own);
    expect((await save({ name: "x" })).status).toBe(422);
    expect((await save({ priceSantim: null })).body.error.fields.priceSantim).toBe("Add a price.");
    expect((await save({ categoryId: 999_999 })).status).toBe(422);
    expect((await save({ photos: [`s/${B.shopId}/p/${uuid(1)}.webp`] })).status).toBe(422);
    expect((await save({})).status).toBe(200);
    const one = (await call(owner, "selam-habesha/posts")).body.items[0];
    expect(one).toMatchObject({
      name: "Gold kemis, long",
      priceSantim: 690_000,
      sizes: ["M", "L"],
      pieces: 5,
      needs: null,
    });
    // Its own number is used, so nothing is asked.
    expect((await call(owner, "selam-habesha/posts/sell", "POST", { ids: [i!.id] })).body.sold).toBe(1);
    // Done with: it can't be changed or sold again.
    expect((await save({})).status).toBe(409);
    expect((await call(owner, `selam-habesha/posts/${i!.id}`, "DELETE")).status).toBe(409);
  });

  it("can't take a photo of an item that is on sale", async () => {
    const [i, j] = await make(KEMIS, "Netela\n850 birr");
    await sellPosts(A.shop, A.shopId, owner.id, [i!.id], 1);
    await expect(
      savePostItem(A.shop, A.shopId, j!.id, {
        name: "Netela",
        priceSantim: 85_000,
        sizes: [],
        categoryId: null,
        pieces: null,
        photos: i!.photos,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("asks for no number, and offers no sizes, where a shop has one of each", async () => {
    await db.update(shops).set({ type: "cars" }).where(eq(shops.id, A.shopId));
    const [i] = await make("Toyota Vitz 2015\n1,850,000 birr");
    const list = (await call(owner, "selam-habesha/posts")).body;
    expect(list).toMatchObject({ counted: false, takesSizes: false });
    expect((await call(owner, "selam-habesha/posts/sell", "POST", { ids: [i!.id] })).body.sold).toBe(1);
  });
});

describe("cleaning up", () => {
  const make = async (...captions: string[]) => {
    for (const [i, c] of captions.entries()) await forward(owner, 300 + i, c);
    await read();
    return items();
  };
  const age = (id: number, days: number) =>
    db.execute(
      sql`update post_items set updated_at = now() - make_interval(days => ${days}::int) where id = ${id}`,
    );

  it("removes items nobody looked at for a month, and only the photos nothing uses", async () => {
    const [a, b, c] = await make(KEMIS, "Netela\n850 birr", "Gabi\n1900 birr");
    await sellPosts(A.shop, A.shopId, owner.id, [a!.id], 1);
    await age(b!.id, 31);
    await cleanPosts();
    expect((await items()).map((i) => i.id)).toEqual([a!.id, c!.id]);
    await removeUnusedFiles();
    expect(stored.removed).toEqual(b!.photos);
    expect([...stored.keys].sort()).toEqual([...a!.photos, ...c!.photos].sort());
  });

  it("removes the photos of a post the shop left out", async () => {
    const [a] = await make(KEMIS);
    expect((await call(owner, `selam-habesha/posts/${a!.id}`, "DELETE")).status).toBe(200);
    expect((await call(owner, "selam-habesha/posts")).body.items).toEqual([]);
    await removeUnusedFiles();
    expect(stored.removed).toEqual(a!.photos);
    // Sent again on purpose, it comes back.
    await forward(owner, 300, KEMIS);
    await read();
    expect((await call(owner, "selam-habesha/posts/count")).body.waiting).toBe(1);
  });

  it("forgets the words after a month and the rest after half a year", async () => {
    const [a] = await make(KEMIS);
    await sellPosts(A.shop, A.shopId, owner.id, [a!.id], 1);
    // The messages themselves keep no words once read.
    expect((await db.select().from(postMessages)).map((m) => m.words)).toEqual([null]);
    await age(a!.id, 31);
    await cleanPosts();
    expect((await items())[0]).toMatchObject({ words: "", marks: [], status: "done" });
    await age(a!.id, 181);
    await db.execute(sql`update post_batches set last_at = now() - interval '181 days'`);
    await cleanPosts();
    expect(await items()).toEqual([]);
    expect(await db.select().from(postBatches)).toEqual([]);
    expect(await db.select().from(postMessages)).toEqual([]);
  });

  it("forgets posts nobody chose a shop for", async () => {
    await db.insert(shopMembers).values({ shopId: B.shopId, userId: owner.id, role: "manager" });
    await make(KEMIS);
    await db.execute(sql`update post_batches set last_at = now() - interval '3 days'`);
    await cleanPosts();
    expect(await db.select().from(postMessages)).toEqual([]);
  });

  it("forgets the person, and leaves the shop its items", async () => {
    await make(KEMIS);
    await db.transaction((tx) => forgetPoster(tx, owner.id));
    expect(await db.select().from(postMessages)).toEqual([]);
    expect(await items()).toHaveLength(1);
    expect((await items())[0]!.userId).toBeNull();
  });

  it("goes with the shop", async () => {
    await make(KEMIS);
    await db.transaction((tx) => dropShopPosts(tx, A.shopId));
    expect(await items()).toEqual([]);
  });

  it("tries again later when reading fails, and gives up in the end", async () => {
    await forward(owner, 1, KEMIS);
    await db.execute(sql`update post_batches set tries = 4`);
    await db.execute(
      sql`create function post_trouble() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`,
    );
    await db.execute(
      sql`create trigger post_trouble before insert on post_items execute function post_trouble()`,
    );
    try {
      await read();
      expect((await db.select().from(postBatches))[0]).toMatchObject({ status: "done", failed: 1 });
      expect((await said(owner)).map((m) => m.text)).toEqual([
        "I read 0 posts.\n1 couldn't be read. Please send it again.",
      ]);
      expect((await db.select().from(postMessages))[0]!.words).toBeNull();
    } finally {
      await db.execute(sql`drop function post_trouble() cascade`);
    }
    expect(await items()).toEqual([]);
  });

  it("waits when the storage doesn't answer, and makes the item without the photo only at the end", async () => {
    const down: PostTools = {
      ...tools,
      save: async () => {
        throw new Error("storage");
      },
    };
    const turn = async () => {
      await db.execute(
        sql`update post_batches set last_at = last_at - interval '1 minute', locked_until = null`,
      );
      await postSweep(down);
    };
    await forward(owner, 1, KEMIS);
    for (let i = 1; i < 5; i++) {
      await turn();
      expect(await items()).toEqual([]);
    }
    await turn();
    expect(await items()).toMatchObject([{ photos: [] }]);
  });

  it("keeps a message once, however often it is saved", async () => {
    const m = {
      chatId: owner.id,
      messageId: 1,
      albumId: null,
      originChat: null,
      originMessage: null,
      postedAt: new Date(),
      words: KEMIS,
      struck: [],
      file: null,
      ours: false,
    };
    await Promise.all([1, 2, 3, 4].map(() => keepPost(m, { userId: owner.id })));
    expect(await db.select().from(postMessages)).toHaveLength(1);
    expect(await db.select().from(postBatches)).toHaveLength(1);
  });
});
