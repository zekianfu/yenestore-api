import { eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  featureSwitches,
  outbox,
  platformSettings,
  plans,
  products,
  shopCodes,
  shopFollows,
  shopMembers,
  shopPosts,
  shops,
  users,
  variants,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { addisDay, followSweep, muteFromBot, newsFor } from "./follows";
import { clearSwitchCache } from "./switches";
import type { User } from "./users";

/** Following shops: who hears what, how often, and how far a plan reaches. */
const app = createApp();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const call = async (
  path: string,
  user: User,
  init: RequestInit = {},
): Promise<{ status: number; body: Loose }> => {
  const res = await app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json() };
};
const post = (path: string, user: User, body: unknown = {}, method = "POST") =>
  call(path, user, { method, body: JSON.stringify(body) });

let owner: User;
let s: TestShop;
beforeEach(async () => {
  await resetDb();
  owner = await makeUser({ name: "Owner" });
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
});

const followers = async (n: number) => {
  const out: User[] = [];
  for (let i = 0; i < n; i++) {
    const u = await makeUser();
    expect((await post("/v1/shops/bole-mobile/follow", u)).status).toBe(200);
    out.push(u);
  }
  return out;
};
const messagesFromShop = () =>
  db
    .select()
    .from(outbox)
    .where(like(outbox.dedupeKey, `f${s.shopId}:%`));
/** 18:30 in Addis Ababa today. */
const evening = () => {
  const day = addisDay();
  return new Date(`${day}T15:30:00Z`);
};
const sweep = async (now = evening()) => {
  await db.delete(platformSettings).where(eq(platformSettings.key, "follow_sweep"));
  return followSweep(() => false, now);
};
const newItem = async (name: string) => {
  const [p] = await db
    .insert(products)
    .values({
      shopId: s.shopId,
      publicId: name.replace(/\W/g, "").slice(0, 8).padEnd(6, "x"),
      name,
      searchText: name.toLowerCase(),
      status: "active",
      // The database's clock, like the follow it's compared with: this computer's can run ahead.
      publishedAt: sql`now()`,
    })
    .returning();
  return p!;
};
const paywall = async (reach: number | null) => {
  const [plan] = await db
    .insert(plans)
    .values({ name: "Basic", monthlySantim: 30_000, followerReach: reach })
    .returning();
  await db.insert(platformSettings).values({
    key: "billing",
    value: { enabled: true, enabledAt: new Date().toISOString(), resumedAt: new Date().toISOString() },
  });
  await db.update(shops).set({ planId: plan!.id }).where(eq(shops.id, s.shopId));
};

describe("following a shop", () => {
  it("follows, counts, changes what to hear about, mutes and unfollows", async () => {
    const [hana] = await followers(1);
    let state = (await call("/v1/shops/bole-mobile/follow", hana!)).body;
    expect(state).toMatchObject({ following: true, followers: 1, canFollow: true });
    expect(state.prefs).toEqual({ newItems: true, discounts: true, reopen: true, posts: true });

    state = (await post("/v1/shops/bole-mobile/follow", hana!, { discounts: false, mute: "week" }, "PATCH"))
      .body;
    expect(state.prefs.discounts).toBe(false);
    expect(state.mutedUntil).toBeTruthy();
    expect(
      (await post("/v1/shops/bole-mobile/follow", hana!, { mute: "off" }, "PATCH")).body.mutedUntil,
    ).toBeNull();

    const list = (await call("/v1/me/following", hana!)).body.shops;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ code: "bole-mobile", paused: false });

    state = (await post("/v1/shops/bole-mobile/follow", hana!, {}, "DELETE")).body;
    expect(state).toMatchObject({ following: false, followers: 0 });
  });

  it("isn't offered to the shop's own team, and the owner sees only a count", async () => {
    expect((await post("/v1/shops/bole-mobile/follow", owner)).status).toBe(403);
    expect((await call("/v1/shops/bole-mobile/follow", owner)).body.canFollow).toBe(false);
    await followers(3);
    const mine = (await call("/v1/manage/bole-mobile/followers", owner)).body;
    expect(mine).toMatchObject({ followers: 3, reach: null, reaches: 3, postedToday: null });
    expect(JSON.stringify(mine)).not.toMatch(/User/); // No names.
  });
});

describe("the owner's post", () => {
  it("goes at once to the earliest followers the plan reaches, once a day", async () => {
    await paywall(2);
    const [a, b, c] = await followers(3);
    await db.update(shopFollows).set({ posts: false }).where(eq(shopFollows.userId, b!.id));
    const res = await post("/v1/manage/bole-mobile/posts", owner, {
      text: "New iPhone 16 stock arrived today.",
    });
    expect(res.status).toBe(201);
    // Reach 2 = the first two followers (a, b); b turned posts off, c is past the limit.
    expect(res.body.reached).toBe(1);
    const sent = await messagesFromShop();
    expect(sent.map((m) => m.chatId)).toEqual([a!.id]);
    expect(String(sent[0]!.payload.text)).toContain("New iPhone 16 stock");
    expect(sent.map((m) => m.chatId)).not.toContain(c!.id);
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: "Again" })).status).toBe(409);
    expect((await call("/v1/manage/bole-mobile/followers", owner)).body.postedToday.reached).toBe(1);
  });

  it("is refused for staff members and needs real words", async () => {
    const staff = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: staff.id, role: "staff" });
    expect((await post("/v1/manage/bole-mobile/posts", staff, { text: "Hello" })).status).toBe(403);
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: " " })).status).toBe(422);
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: "x".repeat(501) })).status).toBe(422);
  });
});

describe("the daily news", () => {
  it("sends new items once after 18:00, and never news from before they followed", async () => {
    await newItem("Old phone"); // Listed before anyone followed.
    const [hana, abel] = await followers(2);
    await db
      .update(shopFollows)
      .set({ mutedUntil: new Date(Date.now() + 86_400_000) })
      .where(eq(shopFollows.userId, abel!.id));
    expect((await sweep(new Date(`${addisDay()}T10:00:00Z`)))!.sent).toBe(0); // 13:00 in Addis: too early.
    await newItem("Galaxy S24");
    await newItem("AirPods Pro");
    const r = await sweep();
    expect(r).toMatchObject({ digested: 1, sent: 1 });
    const [m] = await messagesFromShop();
    expect(m!.chatId).toBe(hana!.id);
    expect(String(m!.payload.text)).toContain("2 new items");
    expect(String(m!.payload.text)).not.toContain("Old phone");
    expect((await sweep())!.sent).toBe(0); // Once a day.
  });

  it("tells a discount, and a post that day takes the place of the evening message", async () => {
    const [hana, abel] = await followers(2);
    await db
      .update(variants)
      .set({ priceSantim: 5_800_000, wasPriceSantim: 6_200_000, discountSince: new Date() })
      .where(eq(variants.id, s.variants[0]!));
    await db.update(shopFollows).set({ posts: false }).where(eq(shopFollows.userId, hana!.id));
    expect(
      (await post("/v1/manage/bole-mobile/posts", owner, { text: "Holiday prices!" })).body.reached,
    ).toBe(1);
    const afterPost = await messagesFromShop();
    expect(afterPost.map((m) => m.chatId)).toEqual([abel!.id]);
    expect(String(afterPost[0]!.payload.text)).toContain("1 discount: iPhone 13 now");
    await sweep();
    const all = await messagesFromShop();
    expect(all).toHaveLength(2); // Abel already had today's message; Hana gets the evening one.
    expect(all.find((m) => m.chatId === hana!.id)!.payload.text).toContain("discount");
  });

  it("tells followers when a paused shop opens again", async () => {
    await followers(1);
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, s.shopId));
    await sweep(new Date(`${addisDay()}T06:00:00Z`));
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, s.shopId));
    const r = await sweep(new Date(`${addisDay()}T06:10:00Z`));
    expect(r).toMatchObject({ reopened: 1, sent: 1 });
    const [m] = await messagesFromShop();
    expect(String(m!.payload.text)).toContain("is open again");
  });

  it("puts news in one message, without telling a new item again as a discount", () => {
    const at = new Date();
    const text = newsFor(
      {
        items: [
          { productId: 1, name: "A", at },
          { productId: 2, name: "B", at },
          { productId: 3, name: "C", at },
          { productId: 4, name: "D", at },
        ],
        discounts: [{ productId: 1, name: "A", price: 100, was: 200, at }],
      },
      new Date(at.getTime() - 1000),
      { newItems: true, discounts: true },
    );
    expect(text).toBe("4 new items: A, B, C and 1 more");
    expect(newsFor({ items: [], discounts: [] }, at, { newItems: true, discounts: true })).toBeNull();
  });
});

describe("the bot's Mute button and deleting an account", () => {
  it("mutes for a week, and a deleted account stops following", async () => {
    const [hana] = await followers(1);
    expect((await muteFromBot(hana!.id, s.shopId))?.en).toMatch(/Muted for a week/);
    expect(await muteFromBot(owner.id, s.shopId)).toBeNull();
    expect((await post("/v1/me", hana!, { confirm: "delete" }, "DELETE")).status).toBe(200);
    expect(await db.select().from(shopFollows)).toHaveLength(0);
  });

  it("follow and posts are refused while switched off", async () => {
    await db.insert(featureSwitches).values({ key: "follows", enabled: false });
    clearSwitchCache();
    const u = await makeUser();
    expect((await post("/v1/shops/bole-mobile/follow", u)).status).toBe(503);
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: "Hello there" })).status).toBe(503);
    expect(await db.select().from(shopPosts).where(eq(shopPosts.shopId, s.shopId))).toHaveLength(0);
  });
});

describe("review fixes", () => {
  it("followers the bot can't reach take no place in the plan's reach", async () => {
    await paywall(2);
    const [a, b, c] = await followers(3);
    await db.update(users).set({ canMessage: false }).where(eq(users.id, a!.id));
    expect((await call("/v1/manage/bole-mobile/followers", owner)).body.reaches).toBe(2);
    const res = await post("/v1/manage/bole-mobile/posts", owner, { text: "New stock today." });
    expect(res.body.reached).toBe(2);
    expect((await messagesFromShop()).map((m) => m.chatId).sort()).toEqual([b!.id, c!.id].sort());
  });

  it("a post that would reach nobody is refused and doesn't use up the day", async () => {
    const [hana] = await followers(1);
    await db.update(shopFollows).set({ posts: false }).where(eq(shopFollows.userId, hana!.id));
    expect((await call("/v1/manage/bole-mobile/followers", owner)).body.reaches).toBe(0);
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: "Hello there" })).status).toBe(409);
    expect(await db.select().from(shopPosts)).toHaveLength(0);
  });

  it("an open-again notice and a post on the same day are one message", async () => {
    await followers(1);
    // Paused for an unpaid plan, or by Yene Store: no posts. Its owner's own break: yes.
    for (const statusBy of ["billing", "platform"] as const) {
      await db.update(shops).set({ status: "paused", statusBy }).where(eq(shops.id, s.shopId));
      const no = await post("/v1/manage/bole-mobile/posts", owner, { text: "Back on Monday" });
      expect(no.status).toBe(409);
      if (statusBy === "billing") expect(no.body.error.message).toContain("its plan has ended");
    }
    await db.update(shops).set({ status: "paused", statusBy: "owner" }).where(eq(shops.id, s.shopId));
    await sweep(new Date(`${addisDay()}T06:00:00Z`));
    expect((await post("/v1/manage/bole-mobile/posts", owner, { text: "Back on Monday" })).status).toBe(201);
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, s.shopId));
    const r = await sweep(new Date(`${addisDay()}T06:10:00Z`));
    expect(r).toMatchObject({ reopened: 1, sent: 0 });
    expect(await messagesFromShop()).toHaveLength(1);
  });

  it("a closed shop stays in Following and can be unfollowed there", async () => {
    const [hana] = await followers(1);
    await db.update(shops).set({ status: "closed" }).where(eq(shops.id, s.shopId));
    expect((await call("/v1/me/following", hana!)).body.shops[0]).toMatchObject({ closed: true });
    expect((await post("/v1/shops/bole-mobile/follow", hana!, {}, "DELETE")).status).toBe(200);
    expect((await call("/v1/me/following", hana!)).body.shops).toHaveLength(0);
  });

  it("joining the shop's team stops following it", async () => {
    const [hana] = await followers(1);
    const inv = await post("/v1/manage/bole-mobile/team/invites", owner, { role: "staff" });
    expect(inv.status).toBe(201);
    const token = /startapp=join_([A-Za-z0-9-]{16})$/.exec(inv.body.link)![1]!;
    expect((await post(`/v1/join/${token}`, hana!)).status).toBe(200);
    expect(await db.select().from(shopFollows)).toHaveLength(0);
  });

  it("no evening message is started after 23:00 in Addis Ababa", async () => {
    await followers(1);
    await newItem("Galaxy S24");
    expect((await sweep(new Date(`${addisDay()}T20:30:00Z`)))!.sent).toBe(0); // 23:30 Addis
  });
});

describe("second review fixes", () => {
  it("unfollows from an old link after the shop changed its link", async () => {
    const [hana] = await followers(1);
    await db.insert(shopCodes).values({ code: "bole-old", shopId: s.shopId });
    expect((await post("/v1/shops/bole-old/follow", hana!, {}, "DELETE")).status).toBe(200);
    expect(await db.select().from(shopFollows)).toHaveLength(0);
  });

  it("someone on the shop's team takes no place in the reach", async () => {
    await paywall(1);
    const [a, b] = await followers(2);
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: a!.id, role: "staff" });
    const res = await post("/v1/manage/bole-mobile/posts", owner, { text: "New stock today." });
    expect((await messagesFromShop()).map((m) => m.chatId)).toEqual([b!.id]);
    expect(res.body.reached).toBe(1);
  });

  it("a free-for-life shop reaches every follower", async () => {
    await paywall(1);
    await db.update(shops).set({ freeForever: true }).where(eq(shops.id, s.shopId));
    await followers(3);
    expect((await call("/v1/manage/bole-mobile/followers", owner)).body).toMatchObject({
      reach: null,
      reaches: 3,
    });
  });

  it("unfollowing or muting stops a message that was still waiting", async () => {
    const [hana, abel] = await followers(2);
    await post("/v1/manage/bole-mobile/posts", owner, { text: "New stock today." });
    await post("/v1/shops/bole-mobile/follow", hana!, {}, "DELETE");
    await post("/v1/shops/bole-mobile/follow", abel!, { mute: "week" }, "PATCH");
    expect((await messagesFromShop()).map((m) => m.status)).toEqual(["dead", "dead"]);
  });
});
