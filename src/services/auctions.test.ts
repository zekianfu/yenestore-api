import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auctions,
  bidLimits,
  bids,
  channelPosts,
  cheatFlags,
  orders,
  outbox,
  platformStaff,
  requests,
  shopChannels,
  shops,
  strikes,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { marketSweep } from "../jobs/market";
import { deleteAccount } from "./account";
import {
  auctionList,
  auctionView,
  createAuction,
  myAuctions,
  placeBid,
  setAuctionRules,
  shopAuction,
  standing,
} from "./auctions";
import { addBan, applyBans } from "./bans";
import { auctionPostTurn } from "./channels";
import { sendOutbox } from "../jobs/runner";
import { pauseShop } from "./manage-pause";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
let admin: User, owner: User, a: User, b: User, c: User, s: TestShop;
const etb = (n: number) => n * 100;
beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  [admin, owner, a, b, c] = [
    await makeUser(),
    await makeUser({ name: "Owner" }),
    await makeUser({ name: "Liya Abebe" }),
    await makeUser({ name: "Dawit Mola" }),
    await makeUser({ name: "Sara Haile" }),
  ];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  // The auction itself is tested here; the deposit and the hosting fee are in deposits.test.ts.
  await setAuctionRules(admin.id, { depositPct: 0, hostFeeSantim: 0 });
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 12", priceSantim: etb(30_000), stock: 2 }]);
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
/** Tomorrow at 20:00 in Addis Ababa. */
const evening = () => {
  const d = new Date(Date.now() + 24 * 3600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 17)).toISOString();
};
const input = (over: object = {}) => ({
  productId: s.productPublicIds[0]!,
  variantId: s.variants[0]!,
  firstSantim: etb(15_000),
  stepSantim: etb(500),
  reserveSantim: null,
  buyNowSantim: null,
  startsAt: null,
  endsAt: evening(),
  ...over,
});
const start = (over: object = {}) => createAuction(s.shop, s.shopId, owner.id, input(over));
const bid = (who: User, id: string, amount: number, max: number | null = null, sure = true) =>
  placeBid(who, id, { amountSantim: etb(amount), maxSantim: max === null ? null : etb(max), sure });
const row = async (id: number) => (await db.select().from(auctions).where(eq(auctions.id, id)))[0]!;
/** Moves the end (or the winner's last moment) into the past and runs the timed work. */
const end = async (id: number) => {
  await db.execute(sql`update auctions set starts_at = now() - interval '2 days',
    ends_at = least(ends_at, now() - interval '1 second') where id = ${id} and status = 'open'`);
  await marketSweep();
};
const late = async (id: number) => {
  await db.execute(sql`update auctions set win_until = now() - interval '1 second' where id = ${id}`);
  await marketSweep();
};
const told = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id)).orderBy(outbox.id))
    .map((m) => (m.payload as { text: string }).text)
    .join("\n---\n");
const pickup = { order: { fulfilment: "pickup" } };

describe("who leads and at what price", () => {
  const p = (userId: number, top: number, ceiling: number, at = userId) => ({ userId, top, ceiling, at });
  it("goes one step above the next person's most, never above the leader's own", () => {
    expect(standing([], 5)).toBeNull();
    expect(standing([p(1, 10, 100)], 5)).toMatchObject({ price: 10 });
    expect(standing([p(1, 10, 100), p(2, 40, 40)], 5)).toMatchObject({ leader: { userId: 1 }, price: 45 });
    expect(standing([p(1, 10, 42), p(2, 40, 40)], 5)).toMatchObject({ leader: { userId: 1 }, price: 42 });
    expect(standing([p(1, 10, 60), p(2, 40, 60)], 5)).toMatchObject({ leader: { userId: 1 }, price: 60 });
    expect(standing([p(1, 10, 20), p(2, 50, 50)], 5)).toMatchObject({ leader: { userId: 2 }, price: 50 });
  });
});

describe("making an auction", () => {
  it("puts one piece aside, and refuses a second auction of the same item or one without stock", async () => {
    await start();
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 1 });
    await expect(start()).rejects.toMatchObject({ status: 409 });
    const empty = await makeShop("empty-shop", await makeUser(), [
      { name: "X", priceSantim: etb(100), stock: 0 },
    ]);
    await expect(
      createAuction(empty.shop, empty.shopId, owner.id, {
        ...input(),
        productId: empty.productPublicIds[0]!,
        variantId: empty.variants[0]!,
      }),
    ).rejects.toMatchObject({ code: "out_of_stock" });
  });
  it("checks the prices and the times", async () => {
    await expect(start({ reserveSantim: etb(10_000) })).rejects.toMatchObject({ status: 422 });
    await expect(start({ buyNowSantim: etb(15_100) })).rejects.toMatchObject({ status: 422 });
    await expect(start({ endsAt: new Date(Date.now() + 60_000).toISOString() })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      start({ endsAt: new Date(Date.parse(evening()) + 5 * 3600_000).toISOString() }),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      start({ endsAt: new Date(Date.parse(evening()) + 9 * 86_400_000).toISOString() }),
    ).rejects.toMatchObject({
      status: 422,
    });
    // Another shop's item never works here.
    const other = await makeShop("other-shop", await makeUser(), [
      { name: "X", priceSantim: etb(100), stock: 5 },
    ]);
    await expect(start({ variantId: other.variants[0] })).rejects.toMatchObject({ status: 409 });
  });
});

describe("bidding", () => {
  it("asks for the first price, then a step more, and tells the person who was passed", async () => {
    const x = await start();
    await expect(bid(a, x.publicId, 14_999)).rejects.toMatchObject({ code: "price_changed" });
    await bid(a, x.publicId, 15_000);
    await expect(bid(b, x.publicId, 15_400)).rejects.toMatchObject({ code: "price_changed" });
    const v = await bid(b, x.publicId, 15_500);
    expect(v).toMatchObject({
      priceSantim: etb(15_500),
      nextSantim: etb(16_000),
      bids: 2,
      mine: { leading: true },
    });
    expect(await told(a)).toContain("Someone bid more");
    await expect(bid(b, x.publicId, 16_000)).rejects.toMatchObject({ status: 409 });
    // Names of others are hidden, and nobody's id is sent.
    const seen = await auctionView(x.publicId, c);
    expect(seen.lastBids.map((l) => l.name)).toEqual(["D••• M.", "L••• A."]);
    expect(JSON.stringify(seen)).not.toContain(String(a.id));
  });

  it("bids for a person up to a secret limit, and the earlier of two equal limits wins", async () => {
    const x = await start({ reserveSantim: etb(22_000) });
    await bid(a, x.publicId, 15_000, 20_000);
    let v = await bid(b, x.publicId, 16_000);
    expect(v).toMatchObject({ priceSantim: etb(16_500), mine: { leading: false }, reserveMet: false });
    expect(JSON.stringify(v)).not.toContain("2000000"); // a's limit
    expect(JSON.stringify(v)).not.toContain("2200000"); // the shop's lowest price
    v = await bid(b, x.publicId, 17_000, 20_000);
    expect(v).toMatchObject({ priceSantim: etb(20_000), mine: { leading: false } });
    v = await bid(b, x.publicId, 20_500, 25_000);
    expect(v).toMatchObject({ priceSantim: etb(20_500), mine: { leading: true, maxSantim: etb(25_000) } });
    // The leader can change the limit, and the price stays.
    v = await bid(b, x.publicId, 20_500, 22_000);
    expect(v).toMatchObject({ priceSantim: etb(20_500), mine: { maxSantim: etb(22_000) } });
  });

  it("keeps the bids the app made when 'Bid for me' is taken back", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000, 20_000);
    await bid(b, x.publicId, 16_000); // a pays 16,500 now
    expect((await call(a, "DELETE", `/auctions/${x.publicId}/limit`)).status).toBe(200);
    const v = await bid(c, x.publicId, 17_000);
    expect(v).toMatchObject({ priceSantim: etb(17_000), mine: { leading: true } });
    expect((await row(x.id)).leaderId).toBe(c.id);
  });

  it("refuses the shop's own people, people without a number, a closed shop and a slip of the finger", async () => {
    const x = await start();
    await expect(bid(owner, x.publicId, 15_000)).rejects.toMatchObject({ status: 403 });
    await expect(bid(await makeUser({ phone: null }), x.publicId, 15_000)).rejects.toMatchObject({
      code: "phone_required",
    });
    await expect(bid(a, x.publicId, 150_000, null, false)).rejects.toMatchObject({ status: 422 });
    await db.update(shops).set({ status: "paused", statusBy: "platform" }).where(eq(shops.id, s.shopId));
    await expect(bid(a, x.publicId, 15_000)).rejects.toMatchObject({ code: "shop_closed" });
  });

  it("gives everyone two more minutes after a bid at the very end, and none after it", async () => {
    const x = await start();
    await db.execute(sql`update auctions set ends_at = now() + interval '20 seconds' where id = ${x.id}`);
    await bid(a, x.publicId, 15_000);
    const left = (await row(x.id)).endsAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(110_000);
    expect(left).toBeLessThan(125_000);
    await db.execute(
      sql`update auctions set starts_at = now() - interval '1 day', ends_at = now() - interval '1 second' where id = ${x.id}`,
    );
    await expect(bid(b, x.publicId, 16_000)).rejects.toMatchObject({ status: 409 });
  });

  it("takes bids made at the same moment one after the other", async () => {
    const x = await start();
    const people = await Promise.all(Array.from({ length: 8 }, () => makeUser()));
    const done = await Promise.allSettled(people.map((p) => bid(p, x.publicId, 15_000)));
    expect(done.filter((d) => d.status === "fulfilled")).toHaveLength(1);
    await Promise.allSettled(people.map((p, i) => bid(p, x.publicId, 16_000 + i * 500, 30_000 + i * 1000)));
    const r = await row(x.id);
    const all = await db.select().from(bids).where(eq(bids.auctionId, x.id));
    expect(r.priceSantim).toBe(Math.max(...all.map((i) => i.amountSantim)));
    expect(r.bids).toBe(all.length);
  });
});

describe("the end", () => {
  it("makes a normal order at the winning price, once", async () => {
    const x = await start({ reserveSantim: etb(20_000) });
    await bid(a, x.publicId, 15_000);
    await bid(b, x.publicId, 24_500);
    await end(x.id);
    expect(await row(x.id)).toMatchObject({ status: "won", winnerId: b.id, winSantim: etb(24_500) });
    expect(await told(b)).toContain("You won");
    expect(await told(a)).toContain("It went for 24,500 ETB");
    expect((await call(a, "POST", `/auctions/${x.publicId}/finish`, pickup)).status).toBe(404);
    const both = await Promise.all(
      [1, 2].map(() => call(b, "POST", `/auctions/${x.publicId}/finish`, pickup)),
    );
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const made = await db.select().from(orders);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ source: "auction", totalSantim: etb(24_500), buyerId: b.id });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 1 });
    expect((await row(x.id)).status).toBe("sold");
    await marketSweep();
    expect(await db.select().from(strikes)).toHaveLength(0);
  });

  it("gives the piece back when nobody bid, or not enough", async () => {
    const x = await start({ reserveSantim: etb(20_000) });
    await bid(a, x.publicId, 15_000);
    await end(x.id);
    expect((await row(x.id)).status).toBe("unsold");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
    expect(await told(owner)).toContain("under your lowest price");
  });

  it("marks a winner who doesn't buy, then the shop can offer it to the next person without a promise", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await bid(c, x.publicId, 16_000);
    await bid(b, x.publicId, 17_000);
    await end(x.id);
    await late(x.id);
    expect((await row(x.id)).status).toBe("lapsed");
    expect((await db.select().from(strikes)).map((i) => i.userId)).toEqual([b.id]);
    const page = await shopAuction(s.shopId, x.id, { id: owner.id, role: "owner" });
    expect(page.next).toEqual({ name: "Sara H.", santim: etb(16_000) });
    expect((await call(owner, "POST", `/manage/bole-mobile/auctions/${x.id}/offer`)).status).toBe(200);
    await late(x.id);
    expect(await db.select().from(strikes)).toHaveLength(1);
    expect((await shopAuction(s.shopId, x.id, { id: owner.id, role: "owner" })).next?.name).toBe("Liya A.");
    expect((await call(owner, "POST", `/manage/bole-mobile/auctions/${x.id}/offer`)).status).toBe(200);
    expect((await call(a, "POST", `/auctions/${x.publicId}/finish`, pickup)).status).toBe(200);
    expect((await db.select().from(orders))[0]).toMatchObject({ totalSantim: etb(15_000), buyerId: a.id });
  });

  it("doesn't blame the winner when the shop stood in the way", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await end(x.id);
    await db.update(shops).set({ status: "paused", statusBy: "billing" }).where(eq(shops.id, s.shopId));
    await marketSweep();
    await db.update(shops).set({ status: "open", statusBy: null }).where(eq(shops.id, s.shopId));
    await late(x.id);
    expect((await row(x.id)).status).toBe("lapsed");
    expect(await db.select().from(strikes)).toHaveLength(0);
  });

  it("ends at once with 'Buy now', and not for a price that was passed", async () => {
    const x = await start({ buyNowSantim: etb(20_000) });
    await expect(bid(a, x.publicId, 20_000)).rejects.toMatchObject({ status: 409 });
    await bid(a, x.publicId, 15_000, 99_000);
    expect((await call(b, "POST", `/auctions/${x.publicId}/buy`)).status).toBe(200);
    expect(await row(x.id)).toMatchObject({ status: "won", winnerId: b.id, winSantim: etb(20_000) });
    expect((await call(c, "POST", `/auctions/${x.publicId}/buy`)).status).toBe(409);
  });

  it("sends a request instead of an order to a shop that takes none (cars)", async () => {
    const cars = await makeShop(
      "addis-cars",
      await makeUser(),
      [{ name: "i20", priceSantim: etb(1_500_000), stock: 1 }],
      {
        type: "cars",
      },
    );
    const x = await createAuction(cars.shop, cars.shopId, owner.id, {
      ...input({ firstSantim: etb(900_000), stepSantim: etb(10_000) }),
      productId: cars.productPublicIds[0]!,
      variantId: cars.variants[0]!,
    });
    await bid(a, x.publicId, 900_000);
    await end(x.id);
    expect((await call(a, "POST", `/auctions/${x.publicId}/finish`, { order: null })).status).toBe(200);
    expect(await db.select().from(requests)).toMatchObject([
      { buyerUserId: a.id, priceSantim: etb(900_000) },
    ]);
    expect(await stockOf(cars.variants[0]!)).toEqual({ onHand: 1, held: 0 });
  });
});

describe("cheating and stopping", () => {
  it("takes a banned person's bids out and works the price out again", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await bid(b, x.publicId, 15_500);
    await bid(c, x.publicId, 40_000);
    await addBan(admin.id, {
      userId: c.id,
      areas: ["auction"],
      reason: "cheating",
      note: "Fake bids",
      days: 90,
    });
    await applyBans();
    expect(await row(x.id)).toMatchObject({ leaderId: b.id, priceSantim: etb(15_500) });
    await expect(bid(c, x.publicId, 50_000)).rejects.toMatchObject({ code: "banned" });
  });

  it("lets the next person have it when the winner is banned", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await bid(c, x.publicId, 16_000);
    await end(x.id);
    await addBan(admin.id, {
      userId: c.id,
      areas: ["auction"],
      reason: "cheating",
      note: "Fake bids",
      days: 90,
    });
    await applyBans();
    await marketSweep();
    expect((await row(x.id)).status).toBe("lapsed");
    expect((await shopAuction(s.shopId, x.id, { id: owner.id, role: "owner" })).next?.name).toBe("Liya A.");
  });

  it("holds the result while a warning is open, and goes on when the team says it's fine", async () => {
    const x = await start({ firstSantim: etb(5_000) });
    await bid(a, x.publicId, 5_000);
    await bid(b, x.publicId, 40_000);
    await end(x.id);
    expect((await row(x.id)).status).toBe("checking");
    const list = (await (await call(admin, "GET", "/admin/auctions")).json()) as {
      check: number;
      auctions: Array<{ flags: Array<{ id: number; kind: string }> }>;
    };
    expect(list.check).toBe(1);
    expect(list.auctions[0]!.flags[0]!.kind).toBe("jump");
    const [f] = await db.select().from(cheatFlags);
    expect((await call(admin, "POST", `/admin/flags/${f!.id}`, { fine: true })).status).toBe(200);
    await marketSweep();
    expect((await row(x.id)).status).toBe("won");
  });

  it("stops with a reason, tells everyone, and warns the team about it", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    expect(
      (await call(owner, "POST", `/manage/bole-mobile/auctions/${x.id}/stop`, { reason: "" })).status,
    ).toBe(422);
    expect(
      (
        await call(owner, "POST", `/manage/bole-mobile/auctions/${x.id}/stop`, {
          reason: "It fell and broke",
        })
      ).status,
    ).toBe(200);
    expect(await told(a)).toContain("It fell and broke");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
    expect((await db.select().from(cheatFlags))[0]).toMatchObject({ kind: "late_cancel", shopId: s.shopId });
  });

  it("stops by itself when the shop is closed, and keeps the owner from pausing while people bid", async () => {
    const x = await start();
    await pauseShop(s.shopId, owner.id, null);
    await db.update(shops).set({ status: "open", statusBy: null }).where(eq(shops.id, s.shopId));
    await bid(a, x.publicId, 15_000);
    await expect(pauseShop(s.shopId, owner.id, null)).rejects.toMatchObject({ status: 409 });
    await db.update(shops).set({ status: "closed", statusBy: "platform" }).where(eq(shops.id, s.shopId));
    await marketSweep();
    expect(await row(x.id)).toMatchObject({ status: "stopped", stoppedBy: "system" });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
  });

  it("gives the time back after the switch was off", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await setSwitch(admin.id, "auctions", false, null);
    await expect(bid(b, x.publicId, 16_000)).rejects.toMatchObject({ status: 503 });
    await db.execute(
      sql`update platform_settings set value = to_jsonb(now() - interval '3 hours') where key = 'off_since:auctions'`,
    );
    await db.execute(
      sql`update auctions set ends_at = now() - interval '1 hour', starts_at = now() - interval '1 day' where id = ${x.id}`,
    );
    await marketSweep();
    expect((await row(x.id)).status).toBe("open");
    await setSwitch(admin.id, "auctions", true, null);
    const left = (await row(x.id)).endsAt.getTime() - Date.now();
    expect(Math.round(left / 60_000)).toBe(120);
  });
});

describe("after the reviews of 2 January", () => {
  const finish = async (who: User, id: string) =>
    expect((await call(who, "POST", `/auctions/${id}/finish`, pickup)).status).toBe(200);

  it("is off until the team opens it", async () => {
    await db.execute(sql`delete from feature_switches where key = 'auctions'`);
    clearSwitchCache();
    await expect(start()).rejects.toMatchObject({ status: 503 });
  });

  it("begins now when the chosen start has passed, so its length is the one shown", async () => {
    const x = await start({ startsAt: new Date(Date.now() - 3 * 3600_000).toISOString() });
    expect((await row(x.id)).startsAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("takes out what the app bid against a cheater: nobody is bound to a price that wasn't real", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000, 30_000);
    await bid(c, x.publicId, 25_000);
    expect(await row(x.id)).toMatchObject({ leaderId: a.id, priceSantim: etb(25_500) });
    const why = { reason: "cheating" as const, note: "Fake bids", days: 90 };
    await addBan(admin.id, { userId: c.id, areas: ["auction"], ...why });
    await applyBans();
    expect(await row(x.id)).toMatchObject({ leaderId: a.id, priceSantim: etb(15_000) });
    await bid(b, x.publicId, 16_000);
    expect(await row(x.id)).toMatchObject({ leaderId: a.id, priceSantim: etb(16_500) });
  });

  it("gives no mark when the item was deleted or there was no way to get it", async () => {
    for (const block of [
      () => db.execute(sql`update products set deleted_at = now()`),
      () => db.execute(sql`update shops set delivery_enabled = false, pickup_enabled = false`),
    ]) {
      await db.execute(sql`update products set deleted_at = null`);
      const x = await start();
      await bid(a, x.publicId, 15_000);
      await end(x.id);
      await block();
      await marketSweep();
      await late(x.id);
      expect((await row(x.id)).winBlockedAt).not.toBeNull();
      expect(await db.select().from(strikes)).toHaveLength(0);
      await db.execute(sql`update auctions set status = 'stopped'`);
    }
  });

  it("lets the shop offer it again after the winner's order was cancelled, and the team sees who did", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await bid(b, x.publicId, 16_000);
    await end(x.id);
    await finish(b, x.publicId);
    const [o] = await db.select().from(orders);
    const r = await call(owner, "POST", `/manage/bole-mobile/orders/${o!.number}/status`, {
      to: "cancelled",
      reason: "other",
      note: "It fell",
    });
    expect(r.status).toBe(200);
    await marketSweep();
    expect(await row(x.id)).toMatchObject({ status: "lapsed", orderId: null });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 1 });
    expect((await shopAuction(s.shopId, x.id, { id: owner.id, role: "owner" })).next?.name).toBe("Liya A.");
    expect(await db.select().from(cheatFlags)).toMatchObject([{ kind: "sale_cancelled", shopId: s.shopId }]);
    expect(await db.select().from(strikes)).toHaveLength(0);
  });

  it("keeps an item in an auction from being deleted", async () => {
    await start();
    const r = await call(owner, "DELETE", `/manage/bole-mobile/products/${s.productPublicIds[0]}`);
    expect(r.status).toBe(409);
  });

  it("tells the people who bid how it ended, also while following shops is switched off", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000);
    await bid(b, x.publicId, 16_000);
    await setSwitch(admin.id, "follows", false, null);
    await end(x.id);
    await sendOutbox(null);
    const mine = await db.select().from(outbox).where(eq(outbox.chatId, a.id));
    expect(mine.filter((m) => /:auction/.test(m.dedupeKey!))).toMatchObject([{ status: "sent" }]);
  });
});

describe("who sees what", () => {
  it("keeps other shops, staff without the right and strangers out", async () => {
    const x = await start({ reserveSantim: etb(20_000) });
    for (const [m, p, d] of [
      ["GET", "", undefined],
      ["POST", "/stop", { reason: "Because I can" }],
      ["POST", "/offer", {}],
    ] as const) {
      expect((await call(a, m, `/manage/bole-mobile/auctions/${x.id}${p}`, d)).status).toBeGreaterThanOrEqual(
        403,
      );
    }
    const o2 = await makeUser();
    await makeShop("other-shop", o2, [{ name: "X", priceSantim: 100, stock: 1 }]);
    expect((await call(o2, "GET", `/manage/other-shop/auctions/${x.id}`)).status).toBe(404);
    expect((await call(a, "GET", "/admin/auctions")).status).toBe(403);
    expect(await auctionList({ tab: "ending", page: 0 })).toMatchObject({
      auctions: [{ id: x.publicId, bids: 0 }],
    });
    await bid(a, x.publicId, 15_000);
    expect(await myAuctions(a.id)).toMatchObject({ auctions: [{ leading: true, topSantim: etb(15_000) }] });
  });

  it("lets an account go only when nobody counts on its bid, and takes its bids along", async () => {
    const x = await start();
    await bid(a, x.publicId, 15_000, 15_200);
    await expect(deleteAccount(a.id)).rejects.toMatchObject({ status: 409 });
    await bid(b, x.publicId, 16_000);
    // Passed, but still bound: leaving would bring the price down for the one who leads.
    await expect(deleteAccount(a.id)).rejects.toMatchObject({ status: 409 });
    await end(x.id);
    await deleteAccount(a.id);
    expect(await db.select().from(bidLimits)).toHaveLength(0);
    expect(await row(x.id)).toMatchObject({ status: "won", winnerId: b.id });
  });

  it("posts in the channel, follows the price at most once a minute, and shows the end", async () => {
    const [ch] = await db
      .insert(shopChannels)
      .values({
        shopId: s.shopId,
        chatId: -1001,
        kind: "channel",
        title: "Bole",
        canPost: true,
        connectedBy: owner.id,
      } as never)
      .returning();
    const r = await call(owner, "POST", "/manage/bole-mobile/auctions", { ...input(), channels: [ch!.id] });
    expect(r.status).toBe(201);
    const made = (await r.json()) as { number: number; id: string; notPosted: string | null };
    expect(made.notPosted).toBeNull();
    const edits = async () =>
      (await db.select().from(outbox)).filter((m) => m.method === "channelEdit").length;
    await db.update(channelPosts).set({ status: "sent", sentAt: new Date(), messageId: 5 });
    await bid(a, made.id, 15_000);
    await auctionPostTurn();
    expect(await edits()).toBe(1);
    await bid(b, made.id, 16_000);
    await auctionPostTurn();
    expect(await edits()).toBe(1);
    await end(made.number);
    expect(await edits()).toBe(2);
    await auctionPostTurn();
    expect(await edits()).toBe(2);
  });
});
