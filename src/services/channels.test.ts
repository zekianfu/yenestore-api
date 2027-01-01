import { eq, sql } from "drizzle-orm";
import { GrammyError, HttpError, type Api } from "grammy";
import type { ChatMember } from "grammy/types";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  channelConnects,
  channelPosts,
  channelVisits,
  discountCodes,
  orders,
  outbox,
  plans,
  platformSettings,
  platformStaff,
  productPhotos,
  products,
  shopChannels,
  shopMembers,
  shops,
  variants,
  variantStock,
} from "../db/schema";
import { sendOutbox } from "../jobs/runner";
import { fromPost, parseStartParam } from "../lib/start-param";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import {
  ChannelStopped,
  botMembership,
  channelSweep,
  chatMoved,
  decideFromBot,
  deliverChannel,
  groupStart,
  noteVisit,
  rightsOf,
  welcomeJoiner,
} from "./channels";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
let owner: User,
  manager: User,
  staff: User,
  buyer: User,
  rival: User,
  admin: User,
  s: TestShop,
  other: TestShop;

const call = async (who: User, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const m = (path = "") => `/manage/kidus/channels${path}`;

const CHAT = { id: -1001, type: "channel", title: "Kidus Shop" };
const GROUP = { id: -2002, type: "supergroup", title: "Kidus Chat" };
const member = (over: Record<string, unknown> = {}) =>
  ({
    status: "administrator",
    can_post_messages: true,
    can_edit_messages: true,
    can_invite_users: false,
    ...over,
  }) as unknown as ChatMember;
const yes = async () => true;
const no = async () => false;

async function connected(who = owner, code = "kidus", chat = CHAT, rights = member()) {
  const kind = chat.type === "channel" ? "channel" : "group";
  const r = await call(who, "POST", `/manage/${code}/channels/connect`, { kind });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = await botMembership(chat, who.id, rights, yes);
  return { connect: r.body.id as number, id: id! };
}
const set = async (id: number, patch: Record<string, unknown>) => {
  const r = await call(owner, "PATCH", m(`/${id}`), patch);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const posts = () => db.select().from(channelPosts).orderBy(channelPosts.id);
const channel = async (id: number) =>
  (await db.select().from(shopChannels).where(eq(shopChannels.id, id)))[0]!;
/** Shown to buyers since this moment. */
const publish = (i: number, at: Date) =>
  db.update(products).set({ publishedAt: at }).where(eq(products.publicId, s.productPublicIds[i]!));
/** The sweep takes a turn each time here. */
const sweep = async (now: Date) => {
  await db.delete(platformSettings).where(eq(platformSettings.key, "channel_sweep"));
  return channelSweep(null, () => false, now);
};
const sendAll = async () => {
  while ((await sendOutbox(null)) > 0);
};
const MIN = 60_000;
/** Today at this hour in Addis Ababa. */
const at = (hour: number, days = 0) => {
  const d = new Date(Date.now() + 3 * 60 * MIN);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, hour - 3));
};
const paywall = (over: Record<string, unknown> = {}) =>
  db
    .insert(platformSettings)
    .values({
      key: "billing",
      value: {
        enabled: true,
        enabledAt: "2026-01-01T00:00:00Z",
        resumedAt: "2026-01-01T00:00:00Z",
        freeMonths: 0,
        ...over,
      },
    })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: {
        value: {
          enabled: true,
          enabledAt: "2026-01-01T00:00:00Z",
          resumedAt: "2026-01-01T00:00:00Z",
          freeMonths: 0,
          ...over,
        },
      },
    });
const onPlan = async (channelPostsOn: boolean) => {
  const [p] = await db
    .insert(plans)
    .values({ name: "Shop", monthlySantim: 50_000, channelPosts: channelPostsOn })
    .returning();
  await db
    .update(shops)
    .set({ planId: p!.id, paidUntil: new Date(Date.now() + 20 * 86400_000) })
    .where(eq(shops.id, s.shopId));
};

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  [owner, manager, staff, buyer, rival, admin] = [
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser(),
  ];
  s = await makeShop("kidus", owner, [
    { name: "Dress <new>", priceSantim: 100_000, stock: 10 },
    { name: "Shoes", priceSantim: 250_000, stock: 5 },
    { name: "Bag", priceSantim: 50_000, stock: 1 },
  ]);
  other = await makeShop("rival", rival, [{ name: "Hat", priceSantim: 20_000, stock: 3 }]);
  await db.insert(shopMembers).values([
    { shopId: s.shopId, userId: manager.id, role: "manager" },
    { shopId: s.shopId, userId: staff.id, role: "staff" },
  ]);
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
});

describe("connecting", () => {
  it("connects the channel the owner added the bot to, with everything off", async () => {
    const { connect, id } = await connected();
    expect((await call(owner, "GET", m(`/connect/${connect}`))).body).toEqual({
      result: "connected",
      channelId: id,
    });
    const { body } = await call(manager, "GET", m());
    expect(body).toMatchObject({ on: true, allowed: true, canChange: false });
    expect(body.channels[0]).toMatchObject({
      title: "Kidus Shop",
      canPost: true,
      canPin: true,
      newItems: false,
      discounts: false,
      reopen: false,
      soldOut: false,
    });
    expect(body.channels[0]).not.toHaveProperty("chatId");
  });

  it("ignores a bot added without a Connect tap, or by someone else", async () => {
    expect(await botMembership(CHAT, owner.id, member(), yes)).toBeNull();
    await call(owner, "POST", m("/connect"), { kind: "channel" });
    expect(await botMembership(CHAT, buyer.id, member(), yes)).toBeNull();
    expect(await db.select().from(shopChannels)).toHaveLength(0);
  });

  it("lets only the owner connect, change and disconnect", async () => {
    const { id } = await connected();
    for (const who of [manager, staff, rival]) {
      expect((await call(who, "POST", m("/connect"), { kind: "channel" })).status).toBeGreaterThanOrEqual(
        403,
      );
      expect((await call(who, "PATCH", m(`/${id}`), { newItems: true })).status).toBeGreaterThanOrEqual(403);
      expect((await call(who, "DELETE", m(`/${id}`))).status).toBeGreaterThanOrEqual(403);
    }
    expect((await call(staff, "GET", m())).status).toBe(403);
  });

  it("says when the right to post is missing, and connects once it is given", async () => {
    const r = await call(owner, "POST", m("/connect"), { kind: "channel" });
    await botMembership(CHAT, owner.id, member({ can_post_messages: false }), yes);
    expect((await call(owner, "GET", m(`/connect/${r.body.id}`))).body.result).toBe("rights");
    expect(await botMembership(CHAT, owner.id, member(), yes)).not.toBeNull();
    expect((await call(owner, "GET", m(`/connect/${r.body.id}`))).body.result).toBe("connected");
  });

  it("needs a person who runs the group", async () => {
    const plain = member({ status: "member" });
    const r = await call(owner, "POST", m("/connect"), { kind: "group" });
    expect(await botMembership(GROUP, owner.id, plain, no)).toBeNull();
    const [c] = await db.select().from(channelConnects).where(eq(channelConnects.id, r.body.id));
    expect(c!.result).toBe("rights");
    const rights = async () => rightsOf("group", plain);
    expect(await groupStart(GROUP, c!.token, { id: owner.id, isAdmin: no }, rights)).toBeNull();
    expect(await groupStart(GROUP, "x".repeat(20), { id: owner.id, isAdmin: yes }, rights)).toBeNull();
    // The same link in someone else's hands, or from an admin nobody can name, binds nothing.
    expect(await groupStart(GROUP, c!.token, { id: rival.id, isAdmin: yes }, rights)).toBeNull();
    expect(await groupStart(GROUP, c!.token, { id: null, isAdmin: yes }, rights)).toBeNull();
    expect(await groupStart(GROUP, c!.token, { id: owner.id, isAdmin: yes }, rights)).not.toBeNull();
    // "Fix it" when the bot never left: the link alone makes it work again.
    await db.update(shopChannels).set({ canPost: false });
    await call(owner, "POST", m("/connect"), { kind: "group" });
    const [again] = await db
      .select()
      .from(channelConnects)
      .where(sql`result is null`);
    await groupStart(GROUP, again!.token, { id: owner.id, isAdmin: yes }, rights);
    expect((await db.select().from(shopChannels))[0]!.canPost).toBe(true);
  });

  it("keeps one chat with one shop", async () => {
    await connected();
    const r = await call(rival, "POST", "/manage/rival/channels/connect", { kind: "channel" });
    await botMembership(CHAT, rival.id, member(), yes);
    expect((await call(rival, "GET", `/manage/rival/channels/connect/${r.body.id}`)).body.result).toBe(
      "taken",
    );
    expect((await call(rival, "GET", "/manage/rival/channels")).body.channels).toHaveLength(0);
    // Another person can't look at someone's connecting either.
    expect((await call(owner, "GET", m(`/connect/${r.body.id}`))).status).toBe(404);
  });

  it("refuses an expired tap and someone who is not the owner any more", async () => {
    const r = await call(owner, "POST", m("/connect"), { kind: "channel" });
    await db.update(channelConnects).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await botMembership(CHAT, owner.id, member(), yes)).toBeNull();
    await db.update(channelConnects).set({ expiresAt: new Date(Date.now() + 60_000) });
    await db.update(shopMembers).set({ role: "manager" }).where(eq(shopMembers.userId, owner.id));
    expect(await botMembership(CHAT, owner.id, member(), yes)).toBeNull();
    const [c] = await db.select().from(channelConnects).where(eq(channelConnects.id, r.body.id));
    expect(c!.result).toBe("rights");
  });

  it("tells the owner and manager once when the bot is taken out, and carries on when it is back", async () => {
    const { id } = await connected();
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    const out = member({ status: "left" });
    await botMembership(CHAT, owner.id, out, yes);
    await botMembership(CHAT, owner.id, out, yes);
    const told = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.dedupeKey} like ${`chan${id}:lost:%`}`);
    expect(told.map((t) => t.chatId).sort()).toEqual([owner.id, manager.id].sort());
    expect((await posts())[0]!.status).toBe("held");
    expect(
      (await call(owner, "POST", "/manage/kidus/posts", { text: "Again", followers: false, channels: [id] }))
        .status,
    ).toBe(409);
    await botMembership(CHAT, owner.id, member(), yes);
    expect((await channel(id)).canPost).toBe(true);
    await sendAll();
    expect((await posts())[0]!.status).toBe("sent");
  });

  it("follows a group to its new number", async () => {
    const { id } = await connected(owner, "kidus", GROUP, member({ status: "member" }));
    await chatMoved(GROUP.id, -3003);
    expect((await channel(id)).chatId).toBe(-3003);
  });

  it("leaves the channel when disconnected", async () => {
    const { id } = await connected();
    expect((await call(owner, "DELETE", m(`/${id}`))).status).toBe(200);
    expect((await call(owner, "GET", m())).body.channels).toHaveLength(0);
    const left: number[] = [];
    await deliverChannel({ leaveChat: async (c: number) => left.push(c) } as unknown as Api, {
      chatId: CHAT.id,
      method: "channelLeave",
      payload: {},
      lastTry: false,
    });
    expect(left).toEqual([CHAT.id]);
  });
});

describe("the plan", () => {
  it("is free while the paywall is off, then follows the plan, or is free for everyone", async () => {
    const { id } = await connected();
    await paywall();
    await onPlan(false);
    const view = () => call(owner, "GET", m()).then((r) => r.body.allowed);
    expect(await view()).toBe(false);
    expect((await call(owner, "POST", m("/connect"), { kind: "channel" })).body.error.code).toBe(
      "plan_limit",
    );
    expect((await call(owner, "PATCH", m(`/${id}`), { newItems: true })).status).toBe(409);
    // Turning off is always possible.
    expect((await call(owner, "PATCH", m(`/${id}`), { newItems: false })).status).toBe(200);

    await db.update(plans).set({ channelPosts: true });
    expect(await view()).toBe(true);
    await db.update(plans).set({ channelPosts: false });
    const payTo = { telebirrNumber: "0911000000", telebirrName: "Yene Store" };
    const free = await call(admin, "PUT", "/admin/billing", { channelsFree: true, payTo });
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    expect(await view()).toBe(true);
  });

  it("stops what was already on its way when the plan ends", async () => {
    const { id } = await connected();
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    await paywall();
    await onPlan(false);
    await sendAll();
    expect((await posts())[0]!.status).toBe("skipped");
  });
});

describe("posting by itself", () => {
  const since = async (id: number, d: Date) =>
    db.update(shopChannels).set({ itemsSince: d, discountsSince: d }).where(eq(shopChannels.id, id));

  it("puts several new items in one post, after they settle, once", async () => {
    const { id } = await connected();
    await set(id, { newItems: true });
    await since(id, at(9));
    await publish(0, at(10));
    await publish(1, new Date(at(10).getTime() + 20 * MIN));
    await sweep(new Date(at(10).getTime() + 25 * MIN));
    expect(await posts()).toHaveLength(0);
    await sweep(at(11));
    const [p] = await posts();
    expect(p).toMatchObject({ kind: "items", auto: true, status: "queued" });
    expect(p!.items.map((i) => i.name)).toEqual(["Shoes", "Dress <new>"]);
    await sweep(at(12));
    expect(await posts()).toHaveLength(1);
  });

  it("does nothing while it is off, outside the hours, or past the day's number", async () => {
    const { id } = await connected();
    await since(id, at(1));
    await publish(0, at(2));
    await sweep(at(12));
    expect(await posts()).toHaveLength(0);
    await set(id, { newItems: true, maxPerDay: 1 });
    await since(id, at(1));
    await sweep(at(6));
    await sweep(at(21));
    expect(await posts()).toHaveLength(0);
    await sweep(at(12));
    expect(await posts()).toHaveLength(1);
    // The count is of posts made today (real time), so a second one waits.
    await db.update(channelPosts).set({ createdAt: at(12) });
    await publish(1, at(13));
    await sweep(at(15));
    expect(await posts()).toHaveLength(1);
  });

  it("never posts items from before it was turned on, sold out ones, or hidden ones", async () => {
    const { id } = await connected();
    await publish(0, new Date(Date.now() - 60 * MIN));
    await set(id, { newItems: true });
    await sweep(at(12));
    await since(id, at(1));
    await publish(0, at(0));
    await publish(1, at(2));
    await publish(2, at(2));
    await db.update(variantStock).set({ onHand: 0 }).where(eq(variantStock.variantId, s.variants[1]!));
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, s.productPublicIds[2]!));
    await sweep(at(12));
    expect(await posts()).toHaveLength(0);
  });

  it("doesn't say open again for an opening from long ago", async () => {
    const { id } = await connected();
    await db.update(shopChannels).set({ shopOpen: false }).where(eq(shopChannels.id, id));
    await set(id, { reopen: true });
    await sweep(at(12));
    expect(await posts()).toHaveLength(0);
    expect((await call(owner, "PATCH", m(`/${id}`), {})).status).toBe(200);
  });

  it("posts a new discount with both prices", async () => {
    const { id } = await connected();
    await set(id, { discounts: true });
    await since(id, at(1));
    await db
      .update(variants)
      .set({ priceSantim: 80_000, wasPriceSantim: 100_000, discountSince: at(2) })
      .where(eq(variants.id, s.variants[0]!));
    await sweep(at(12));
    const [p] = await posts();
    expect(p).toMatchObject({ kind: "discounts" });
    expect(p!.items[0]).toMatchObject({ low: 80_000, was: 100_000 });
  });

  it("posts a discount made after the item was posted as new, but not one already in that post", async () => {
    const { id } = await connected();
    await set(id, { newItems: true });
    await since(id, at(9));
    await publish(0, at(9));
    await publish(0, new Date(at(9).getTime() + MIN));
    await sweep(at(11));
    const [first] = await posts();
    expect(first!.kind).toBe("items");
    await db
      .update(channelPosts)
      .set({ createdAt: at(11) })
      .where(eq(channelPosts.id, first!.id));
    await set(id, { discounts: true });
    await since(id, at(9));
    const cheaper = (d: Date) =>
      db
        .update(variants)
        .set({ priceSantim: 80_000, wasPriceSantim: 100_000, discountSince: d })
        .where(eq(variants.id, s.variants[0]!));
    await cheaper(at(10));
    await sweep(at(12));
    expect((await posts()).filter((p) => p.kind === "discounts")).toHaveLength(0);
    await cheaper(at(13));
    await sweep(at(15));
    expect((await posts()).filter((p) => p.kind === "discounts")).toHaveLength(1);
  });

  it("doesn't send a waiting automatic post whose kind was switched off", async () => {
    const { id } = await connected();
    await set(id, { newItems: true });
    await since(id, at(9));
    await publish(0, at(10));
    await sweep(at(11));
    await set(id, { newItems: false });
    await sendAll();
    expect((await posts())[0]!.status).toBe("skipped");
  });

  it("says the shop is open again", async () => {
    const { id } = await connected();
    await set(id, { reopen: true });
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, s.shopId));
    await sweep(at(12));
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, s.shopId));
    await sweep(at(13));
    await sweep(at(14));
    expect((await posts()).map((p) => p.kind)).toEqual(["reopen"]);
  });

  it("asks first when the owner wants, and takes one answer", async () => {
    const { id } = await connected();
    await set(id, { newItems: true, askFirst: true });
    await since(id, at(1));
    await publish(0, at(2));
    await sweep(at(12));
    const [p] = await posts();
    expect(p!.status).toBe("waiting");
    const asked = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.dedupeKey} like ${`%ask${p!.id}:%`}`);
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(asked[0]!.payload)).toContain("Dress <new>");
    expect(await decideFromBot(staff.id, p!.id, true)).toBeNull();
    expect(await decideFromBot(rival.id, p!.id, true)).toBeNull();
    expect(await decideFromBot(manager.id, p!.id, true)).toBe("queued");
    expect(await decideFromBot(owner.id, p!.id, false)).toBeNull();
    expect((await posts())[0]!.status).toBe("queued");
  });

  it("changes the post when the item runs out, and back", async () => {
    const { id } = await connected();
    await set(id, { soldOut: true });
    await call(owner, "POST", `/manage/kidus/products/${s.productPublicIds[2]}/channel-post`, {
      channels: [id],
    });
    await sendAll();
    await db.update(variantStock).set({ onHand: 0 }).where(eq(variantStock.variantId, s.variants[2]!));
    expect(await sweep(at(12))).toMatchObject({ changed: 1 });
    expect((await posts())[0]!.soldOut).toHaveLength(1);
    expect(await sweep(at(12))).toMatchObject({ changed: 0 });
    await db.update(variantStock).set({ onHand: 4 }).where(eq(variantStock.variantId, s.variants[2]!));
    expect(await sweep(at(12))).toMatchObject({ changed: 1 });
  });
});

describe("sending to Telegram", () => {
  const fake = (over: Record<string, unknown> = {}) => {
    const sent: { how: string; args: unknown[] }[] = [];
    const say =
      (how: string) =>
      async (...args: unknown[]) => {
        sent.push({ how, args });
        return { message_id: 77 };
      };
    const api = {
      sendMessage: say("message"),
      sendPhoto: say("photo"),
      pinChatMessage: say("pin"),
      editMessageText: say("edit"),
      ...over,
    } as unknown as Api;
    return { api, sent };
  };
  const refuse =
    (code: number, description: string, parameters = {}) =>
    async () => {
      throw new GrammyError("x", { ok: false, error_code: code, description, parameters }, "sendMessage", {});
    };
  const row = (postId: number, method = "channelPost") => ({
    chatId: CHAT.id,
    method,
    payload: { postId },
    lastTry: false,
  });

  it("sends the item's words safely, with a button that says which post it was", async () => {
    const { id } = await connected();
    await call(manager, "POST", `/manage/kidus/products/${s.productPublicIds[0]}/channel-post`, {
      channels: [id],
    });
    const [p] = await posts();
    const { api, sent } = fake();
    await deliverChannel(api, row(p!.id));
    const [chat, text, opts] = sent[0]!.args as [
      number,
      string,
      { reply_markup: { inline_keyboard: { url: string }[][] } },
    ];
    expect(chat).toBe(CHAT.id);
    expect(text).toContain("Dress &lt;new&gt;");
    const url = opts.reply_markup.inline_keyboard[0]![0]!.url;
    expect(parseStartParam(new URL(url).searchParams.get("startapp")!)).toEqual({
      kind: "product",
      code: "kidus",
      productId: s.productPublicIds[0],
      post: p!.id,
    });
    expect((await posts())[0]).toMatchObject({ status: "sent", messageId: 77 });
    // The same row again (a crash after sending) doesn't post twice.
    await expect(deliverChannel(api, row(p!.id))).rejects.toThrow(ChannelStopped);
    expect(sent).toHaveLength(1);
  });

  it("makes one post of a double tap, and hides nothing from another shop", async () => {
    const { id } = await connected();
    const path = `/manage/kidus/products/${s.productPublicIds[0]}/channel-post`;
    await Promise.all([
      call(owner, "POST", path, { channels: [id] }),
      call(owner, "POST", path, { channels: [id] }),
    ]);
    expect(await posts()).toHaveLength(1);
    const theirs = `/manage/rival/products/${other.productPublicIds[0]}/channel-post`;
    expect((await call(rival, "POST", theirs, { channels: [id] })).status).toBe(404);
    expect((await call(rival, "GET", `/manage/rival/channels/posts?channel=${id}`)).status).toBe(404);
    expect(
      (await call(rival, "POST", `/manage/rival/channels/posts/${(await posts())[0]!.id}`, { post: false }))
        .body.result,
    ).toBeNull();
  });

  it("marks the channel when Telegram refuses, without trying again", async () => {
    const { id } = await connected();
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    const [p] = await posts();
    const { api } = fake({ sendMessage: refuse(403, "Forbidden: bot was kicked from the channel chat") });
    await expect(deliverChannel(api, row(p!.id))).rejects.toThrow(ChannelStopped);
    expect((await channel(id)).canPost).toBe(false);
    expect((await posts())[0]!.status).toBe("held");
  });

  it("still sends the words where pictures aren't allowed", async () => {
    const { id } = await connected(owner, "kidus", GROUP, member({ status: "member" }));
    await db.insert(productPhotos).values({
      shopId: s.shopId,
      productId: (await db.select().from(products).where(eq(products.publicId, s.productPublicIds[0]!)))[0]!
        .id,
      url: "https://example.com/a.jpg",
    });
    await call(owner, "POST", `/manage/kidus/products/${s.productPublicIds[0]}/channel-post`, {
      channels: [id],
    });
    const { api, sent } = fake({
      sendPhoto: refuse(400, "Bad Request: not enough rights to send photos to the chat"),
    });
    await deliverChannel(api, { ...row((await posts())[0]!.id), chatId: GROUP.id });
    expect(sent.map((x) => x.how)).toEqual(["message"]);
    expect((await channel(id)).canPost).toBe(true);
  });

  it("holds sold-out changes back while posting is switched off, and makes them after", async () => {
    const { id } = await connected();
    await set(id, { soldOut: true });
    await call(owner, "POST", `/manage/kidus/products/${s.productPublicIds[2]}/channel-post`, {
      channels: [id],
    });
    await sendAll();
    await db.update(variantStock).set({ onHand: 0 }).where(eq(variantStock.variantId, s.variants[2]!));
    await sweep(at(12));
    await setSwitch(admin.id, "channels", false, null);
    clearSwitchCache();
    const [p] = await posts();
    await expect(deliverChannel(fake().api, row(p!.id, "channelEdit"))).rejects.toThrow(ChannelStopped);
    await setSwitch(admin.id, "channels", true, null);
    clearSwitchCache();
    expect(await sweep(at(12))).toMatchObject({ changed: 1 });
  });

  it("lets a passing failure be tried again", async () => {
    const { id } = await connected();
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    const [p] = await posts();
    const { api } = fake({ sendMessage: refuse(429, "Too Many Requests", { retry_after: 3 }) });
    await expect(deliverChannel(api, row(p!.id))).rejects.toThrow(GrammyError);
    expect((await posts())[0]!.status).toBe("queued");
    expect((await channel(id)).canPost).toBe(true);
  });

  const noAnswer = (error: unknown) => async () => {
    throw new HttpError("Network request for 'sendMessage' failed!", error);
  };
  const ownPost = async (id: number) => {
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    return (await posts())[0]!.id;
  };

  it("never sends a post twice when Telegram doesn't answer in time, and says so", async () => {
    const { id } = await connected();
    const post = await ownPost(id);
    const slow = fake({ sendMessage: noAnswer(new Error("Request timed out after 15 seconds")) });
    await expect(deliverChannel(slow.api, row(post))).rejects.toThrow("may have been posted already");
    const again = fake();
    await expect(deliverChannel(again.api, row(post))).rejects.toThrow("may have been posted already");
    expect(again.sent).toHaveLength(0);
    const list = await call(owner, "GET", m("/posts"));
    expect(list.body.posts[0]).toMatchObject({ status: "failed", unsure: true });
  });

  it("doesn't send again after the server stopped in the middle", async () => {
    const { id } = await connected();
    const post = await ownPost(id);
    await db.update(channelPosts).set({ sentAt: new Date() }).where(eq(channelPosts.id, post));
    const { api, sent } = fake();
    await expect(deliverChannel(api, row(post))).rejects.toThrow("may have been posted already");
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["Telegram's own trouble", refuse(502, "Bad Gateway")],
    ["a read that timed out", noAnswer(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }))],
  ])("doesn't send again after %s", async (_, fail) => {
    const { id } = await connected();
    const post = await ownPost(id);
    await expect(deliverChannel(fake({ sendMessage: fail }).api, row(post))).rejects.toThrow("may have been");
    expect((await posts())[0]!.status).toBe("failed");
  });

  it.each(["ENOTFOUND", "ETIMEDOUT"])("tries again when Telegram was never reached (%s)", async (code) => {
    const { id } = await connected();
    const post = await ownPost(id);
    const down = fake({ sendMessage: noAnswer(Object.assign(new Error("x"), { code })) });
    await expect(deliverChannel(down.api, row(post))).rejects.toThrow(HttpError);
    expect((await posts())[0]).toMatchObject({ status: "queued", sentAt: null });
    const { api, sent } = fake();
    await deliverChannel(api, row(post));
    expect(sent.map((x) => x.how)).toEqual(["message"]);
    expect((await posts())[0]!.status).toBe("sent");
  });

  it("lets a shop on its own break post, but not one paused for not paying or by Yene Store", async () => {
    const { id } = await connected();
    const own = () =>
      call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    const pause = (statusBy: "owner" | "billing" | "platform") =>
      db.update(shops).set({ status: "paused", statusBy }).where(eq(shops.id, s.shopId));
    for (const by of ["billing", "platform"] as const) {
      await pause(by);
      expect((await own()).status).toBe(409);
      const follow = { text: "Follow our shop", photo: null, giftPercent: null };
      expect((await call(owner, "POST", m(`/${id}/follow-post`), follow)).status).toBe(409);
    }
    expect(await posts()).toHaveLength(0);
    await pause("owner");
    expect((await own()).status).toBeLessThan(300);
    // Its plan ran out during its own break: billing leaves the break alone, but it can't post.
    await paywall();
    await onPlan(true);
    await db
      .update(shops)
      .set({ openedAt: new Date("2026-01-01"), paidUntil: new Date(Date.now() - 60 * 86400_000) })
      .where(eq(shops.id, s.shopId));
    const ended = await call(owner, "POST", "/manage/kidus/posts", {
      text: "Something else",
      followers: false,
      channels: [id],
    });
    expect(ended.body.error.message).toContain("its plan has ended");
    // Paused for not paying while the post was still waiting: it isn't sent either.
    await pause("billing");
    await sendAll();
    expect((await posts())[0]!.status).toBe("skipped");
  });

  it("pins the follow post and gives one code to followers only", async () => {
    const { id } = await connected();
    const r = await call(owner, "POST", m(`/${id}/follow-post`), {
      text: "See our new things first",
      photo: null,
      giftPercent: 10,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [p] = await posts();
    const { api, sent } = fake();
    await deliverChannel(api, row(p!.id));
    expect(sent.map((x) => x.how)).toEqual(["message", "pin"]);
    expect(String(sent[0]!.args[1])).toContain("10%");
    expect((await posts())[0]!.pinned).toBe(true);
    const [code] = await db.select().from(discountCodes);
    expect(code).toMatchObject({ code: "FOLLOW10", followersOnly: true, oncePerBuyer: true });

    const order = {
      clientKey: "gift-key-0000001",
      items: [{ variantId: s.variants[0], qty: 1, priceSantim: 100_000 }],
      fulfilment: "pickup",
      discountCode: "FOLLOW10",
      discountSantim: 10_000,
    };
    const refused = await call(buyer, "POST", "/shops/kidus/orders", order);
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toBe("This discount code is for people who follow the shop.");
    await noteVisit(buyer.id, "kidus", p!.id);
    const follow = await call(buyer, "POST", "/shops/kidus/follow", {});
    const state = follow.status < 300 ? follow : await call(buyer, "PUT", "/shops/kidus/follow", {});
    expect(state.status, JSON.stringify(state.body)).toBeLessThan(300);
    const placed = await call(buyer, "POST", "/shops/kidus/orders", order);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect((await db.select().from(orders))[0]!.channelPostId).toBe(p!.id);
    const { body } = await call(owner, "GET", m("/posts"));
    expect(body.month).toEqual({ opened: 1, follows: 1, orders: 1 });
    // The same words with another gift is a new post, and the old gift stops.
    const redo = { text: "See our new things first", photo: null, giftPercent: 20 };
    await call(owner, "POST", m(`/${id}/follow-post`), redo);
    await call(owner, "POST", m(`/${id}/follow-post`), redo);
    expect(await posts()).toHaveLength(2);
    expect((await call(owner, "GET", m())).body.gift).toEqual({ code: "FOLLOW20", percent: 20 });
    await db.delete(channelPosts).where(eq(channelPosts.discountId, (await posts())[1]!.discountId!));
    await call(owner, "POST", "/manage/kidus/posts", { text: "Later one", followers: false, channels: [id] });
    await sendAll();
    const best = await call(owner, "GET", m("/posts?sort=best"));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(best.body.posts.map((x: any) => x.kind)).toEqual(["follow", "own"]);
    expect(body.posts[0]).toMatchObject({ kind: "follow", opened: 1, follows: 1, orders: 1, pinned: true });
  });

  it("sends the same words to followers and the channel", async () => {
    const { id } = await connected();
    await call(buyer, "POST", "/shops/kidus/follow", {});
    const r = await call(owner, "POST", "/manage/kidus/posts", { text: "New things today", channels: [id] });
    expect(r.body).toMatchObject({ channels: 1 });
    expect((await call(owner, "POST", "/manage/kidus/posts", { text: "x y", followers: false })).status).toBe(
      422,
    );
    // Followers hear once a day; that refusal posts nothing in the channel either.
    const again = await call(owner, "POST", "/manage/kidus/posts", { text: "Second one", channels: [id] });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await posts()).toHaveLength(1);
  });
});

describe("people", () => {
  it("doesn't count the shop's own team, another shop's post, or a post that wasn't sent", async () => {
    const { id } = await connected();
    await call(owner, "POST", "/manage/kidus/posts", { text: "Hello all", followers: false, channels: [id] });
    const [p] = await posts();
    await noteVisit(buyer.id, "kidus", p!.id);
    await sendAll();
    await noteVisit(staff.id, "kidus", p!.id);
    await noteVisit(buyer.id, "rival", p!.id);
    expect(await db.select().from(channelVisits)).toHaveLength(0);
    await noteVisit(buyer.id, "kidus", p!.id);
    await noteVisit(buyer.id, "kidus", p!.id);
    expect(await db.select().from(channelVisits)).toHaveLength(1);
  });

  it("welcomes someone who asks to join only when the owner wants it", async () => {
    const { id } = await connected(owner, "kidus", CHAT, member({ can_invite_users: true }));
    const hello = () => db.select().from(outbox).where(eq(outbox.chatId, 999));
    await welcomeJoiner(CHAT.id, 999, 999, "en");
    expect(await hello()).toHaveLength(0);
    await set(id, { welcome: true });
    await welcomeJoiner(CHAT.id, 999, 999, "en");
    await welcomeJoiner(CHAT.id, 999, 999, "en");
    expect(await hello()).toHaveLength(1);
  });
});

it("reads links that say which post they came from, and leaves other links alone", () => {
  expect(parseStartParam("kidus_c12")).toEqual({ kind: "shop", code: "kidus", post: 12 });
  expect(parseStartParam("kidus")).toEqual({ kind: "shop", code: "kidus" });
  expect(parseStartParam("manage_kidus_channels")).toEqual({
    kind: "manage",
    code: "kidus",
    page: "channels",
  });
  expect(fromPost("https://t.me/b?startapp=kidus", 5)).toBe("https://t.me/b?startapp=kidus_c5");
});
