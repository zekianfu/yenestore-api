import { eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  cheatFlags,
  earnings,
  earnLinks,
  earnPayouts,
  earnPeople,
  earnSettings,
  earnVisits,
  orderProblems,
  orders,
  outbox,
  plans,
  platformStaff,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import { addBan, decideFlag } from "./bans";
import { setBilling } from "./billing";
import { addDiscount } from "./discounts";
import { cleanEarn, earnSweep, noteShared, resetEarnSweep } from "./earn";
import { deleteShop } from "./shop-delete";
import { setSwitch } from "./switches";
import { closeProblem } from "./order-problems";
import type { User } from "./users";

const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => ({
  ...(await importActual<typeof import("./storage")>()),
  paperExists: async (key: string) => uploaded.has(key),
}));

const app = createApp();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const call = async (who: User, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
};

let admin: User, owner: User, manager: User, sara: User, buyer: User;
let s: TestShop, bag: string;
beforeEach(async () => {
  await resetDb();
  resetEarnSweep();
  [admin, owner, manager, sara, buyer] = (await Promise.all(
    ["Zeki", "Hana", "Miki", "Sara", "Buyer"].map((name) => makeUser({ name })),
  )) as [User, User, User, User, User];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  s = await makeShop("hana-bags", owner, [
    { name: "Tote", priceSantim: 120_000, stock: 100 },
    { name: "Purse", priceSantim: 50_000, stock: 100 },
  ]);
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
  bag = s.productPublicIds[0]!;
});

const settings = (who: User, extra: object = {}) =>
  call(who, "PUT", "/manage/hana-bags/earn", {
    active: true,
    percent: 5,
    everything: true,
    items: [],
    ...extra,
  });
const link = (who: User, item = bag) => call(who, "POST", `/shops/hana-bags/products/${item}/earn`);
/** A person with a payout number and a link, whose link this buyer tapped. */
const share = async (who = sara, to = buyer, item = bag) => {
  await call(who, "PUT", "/me/payout", { telebirr: "0911223344" });
  const { body } = await link(who, item);
  await noteShared(to.id, "hana-bags", item, body.code);
  return body.code as string;
};
const buy = (who: User, qty = 1, extra: object = {}, prices = [120_000]) =>
  call(who, "POST", "/shops/hana-bags/orders", {
    items: prices.map((priceSantim, i) => ({ variantId: s.variants[i]!, qty, priceSantim })),
    fulfilment: "pickup",
    ...extra,
  });
const deliver = (daysAgo: number) =>
  db.update(orders).set({ status: "delivered", deliveredAt: sql`now() - make_interval(days => ${daysAgo})` });
const page = async () => (await call(owner, "GET", "/manage/hana-bags/earn")).body;
const mine = async (who = sara) => (await call(who, "GET", "/me/earnings")).body;

describe("the shop's settings", () => {
  it("are for the owner and managers, with a percent of 1 to 50", async () => {
    expect((await settings(buyer)).status).toBe(403);
    expect((await settings(owner, { percent: 51 })).status).toBe(422);
    expect((await settings(owner, { percent: 0 })).status).toBe(422);
    expect((await settings(owner, { everything: false })).status).toBe(422);
    expect((await settings(manager, { percent: 7 })).body).toMatchObject({ active: true, percent: 7 });
    const other = await makeUser();
    await makeShop("abel", other, [{ name: "Case", priceSantim: 10_000, stock: 1 }]);
    expect((await call(other, "GET", "/manage/hana-bags/earn")).status).toBe(403);
  });

  it("covers chosen items only, and nothing with the switch or the plan off", async () => {
    await settings(owner, { everything: false, items: [bag] });
    const percent = async (item: string) =>
      (await call(sara, "GET", `/shops/hana-bags/products/${item}`)).body.earnPercent;
    expect(await percent(bag)).toBe(5);
    expect(await percent(s.productPublicIds[1]!)).toBeNull();
    await setSwitch(admin.id, "share_earn", false, null);
    expect(await percent(bag)).toBeNull();
    expect((await link(sara)).status).toBe(503);
    await setSwitch(admin.id, "share_earn", true, null);
    await db.insert(plans).values({ name: "Small", monthlySantim: 10_000, tools: [] });
    await setBilling(admin.id, { enabled: true, payTo: { telebirrNumber: "0911000000", telebirrName: "Y" } });
    await db.update(shops).set({ planId: sql`(select id from plans)` });
    expect(await percent(bag)).toBeNull();
    // It can still be turned off, but not on.
    expect((await settings(owner, { active: false })).status).toBe(200);
    expect((await settings(owner)).body.error.code).toBe("plan_limit");
  });
});

describe("a person's link", () => {
  it("needs a phone number and a Telebirr number, and is the same every time", async () => {
    await settings(owner);
    const noPhone = await makeUser({ phone: null });
    expect((await link(noPhone)).body.error.code).toBe("phone_required");
    expect((await link(sara)).status).toBe(422);
    expect((await call(sara, "PUT", "/me/payout", { telebirr: "12" })).status).toBe(422);
    await call(sara, "PUT", "/me/payout", { telebirr: "0911223344" });
    const two = await Promise.all([link(sara), link(sara)]);
    expect(two[0].body.code).toBe(two[1].body.code);
    expect(two[0].body).toMatchObject({ percent: 5 });
    expect(two[0].body.link).toContain(two[0].body.code);
    expect(await db.select().from(earnLinks)).toHaveLength(1);
  });

  it("isn't for people of the shop, those who worked there, or banned people", async () => {
    await settings(owner);
    for (const who of [owner, manager]) {
      await call(who, "PUT", "/me/payout", { telebirr: "0911223344" });
      expect((await link(who)).status).toBe(403);
      expect((await call(who, "GET", `/shops/hana-bags/products/${bag}`)).body.earnPercent).toBeNull();
    }
    await call(sara, "PUT", "/me/payout", { telebirr: "0911223344" });
    await addBan(admin.id, {
      userId: sara.id,
      areas: ["earn"],
      reason: "cheating",
      note: "Made up orders",
      days: 30,
    } as Parameters<typeof addBan>[1]);
    expect((await link(sara)).status).toBe(403);
  });
});

describe("an order from a link", () => {
  beforeEach(async () => void (await settings(owner)));

  it("earns the percent of what was really paid for that item only", async () => {
    await share();
    await addDiscount(s.shopId, owner.id, {
      code: "TEN",
      percent: 10,
      amountSantim: null,
      minSantim: 0,
      endsAt: null,
      maxUses: null,
      oncePerBuyer: false,
    });
    const made = await buy(buyer, 2, { discountCode: "TEN", discountSantim: 34_000 }, [120_000, 50_000]);
    expect(made.status).toBe(201);
    // 240,000 less 10% = 216,000; 5% of that. The purse isn't counted.
    expect(await db.select().from(earnings)).toMatchObject([
      { userId: sara.id, percent: 5, paidSantim: 216_000, amountSantim: 10_800 },
    ]);
    // Changing the percent later changes nothing that was already sold.
    await settings(owner, { percent: 50 });
    expect(await mine()).toMatchObject({ notReadySantim: 10_800, toBePaidSantim: 0 });
  });

  it("goes to the last link tapped within 7 days", async () => {
    const abel = await makeUser({ name: "Abel" });
    await share(sara);
    await share(abel);
    await buy(buyer);
    expect((await db.select().from(earnings)).map((e) => e.userId)).toEqual([abel.id]);
    await db.update(earnVisits).set({ at: sql`now() - interval '8 days'` });
    await buy(buyer);
    expect(await db.select().from(earnings)).toHaveLength(1);
  });

  it("earns nothing for the sharer themself, the same phone, or someone who joined the shop since", async () => {
    const code = await share();
    await noteShared(sara.id, "hana-bags", bag, code);
    await buy(sara);
    expect(await db.select().from(earnings)).toHaveLength(0);
    const [same] = await Promise.all([makeUser({ phone: sara.phone })]);
    await noteShared(same.id, "hana-bags", bag, code);
    await buy(same);
    expect(await db.select().from(earnings)).toHaveLength(0);
    expect(await db.select().from(cheatFlags)).toMatchObject([{ kind: "own_link", userId: sara.id }]);
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: sara.id, role: "staff" });
    await buy(buyer);
    expect(await db.select().from(earnings)).toHaveLength(0);
  });

  it("counts an opened link once a day per person", async () => {
    const code = await share();
    await noteShared(buyer.id, "hana-bags", bag, code);
    await noteShared(owner.id, "hana-bags", bag, code);
    await noteShared(owner.id, "hana-bags", bag, "zzzzzzzz");
    await noteShared(owner.id, "other-shop", bag, code);
    expect((await db.select().from(earnLinks))[0]!.opened).toBe(2);
    await db.update(earnVisits).set({ at: sql`now() - interval '31 days'` });
    await cleanEarn();
    expect(await db.select().from(earnVisits)).toHaveLength(0);
  });

  it("is looked at by the team when one or two people buy everything", async () => {
    await share();
    for (let i = 0; i < 6; i++) {
      expect((await buy(buyer)).status).toBe(201);
      await deliver(10);
    }
    const flags = await db.select().from(cheatFlags);
    expect(flags).toMatchObject([{ kind: "link_ring", userId: sara.id, status: "open" }]);
    // Nothing is owed while the team looks.
    expect((await page()).toPay).toEqual([]);
    await decideFlag({ id: admin.id, canBan: true }, flags[0]!.id, { fine: true });
    expect((await page()).toPay).toMatchObject([{ orders: 6, amountSantim: 36_000 }]);
  });
});

describe("a ban for cheating", () => {
  it("takes what was flagged, and leaves what was earned before honestly", async () => {
    await settings(owner);
    await share();
    await db.update(users).set({ savedAddress: "Bole, Edna Mall, house 12" }).where(eq(users.id, sara.id));
    await buy(buyer);
    await buy(buyer, 1, {
      fulfilment: "delivery",
      zoneId: s.zoneId,
      address: "bole edna mall house 12",
      deliveryFeeSantim: 10_000,
    });
    await deliver(10);
    const [flag] = await db.select().from(cheatFlags);
    expect(flag).toMatchObject({
      kind: "own_link",
      userId: sara.id,
      about: expect.stringMatching(/^earning:/),
    });
    expect((await page()).toPay).toMatchObject([{ orders: 1 }]);
    await decideFlag({ id: admin.id, canBan: true }, flag!.id, {
      fine: false,
      who: "person",
      days: 30,
      areas: ["earn"],
      note: "Her own address",
    });
    expect((await db.select().from(earnings)).map((e) => e.voidWhy).sort()).toEqual(["cheat", null]);
    expect((await page()).toPay).toMatchObject([{ orders: 1, amountSantim: 6_000 }]);
  });
});

describe("paying", () => {
  beforeEach(async () => {
    await settings(owner);
    await share();
    await buy(buyer);
  });
  const pay = async (who = owner, extra: object = {}) => {
    const [p] = (await page()).toPay;
    return call(who, "POST", `/manage/hana-bags/earn/pay/${p?.ref ?? 1}`, { amountSantim: 6_000, ...extra });
  };

  it("is owed 7 days after delivery, unless the order was cancelled", async () => {
    expect((await page()).toPay).toEqual([]);
    await deliver(6);
    expect((await page()).toPay).toEqual([]);
    await deliver(8);
    const p = await page();
    expect(p.toPay).toMatchObject([{ name: "Sara", orders: 1, amountSantim: 6_000 }]);
    expect(p.month).toMatchObject({ orders: 1, people: 1, toPaySantim: 6_000 });
    const one = await call(owner, "GET", `/manage/hana-bags/earn/pay/${p.toPay[0].ref}`);
    expect(one.body).toMatchObject({
      telebirr: "+251911223344",
      amountSantim: 6_000,
      lines: [{ name: "Tote" }],
    });
    await db.update(orders).set({ status: "cancelled" });
    expect((await page()).toPay).toEqual([]);
    expect(await mine()).toMatchObject({ toBePaidSantim: 0, notReadySantim: 0 });
  });

  it("waits for a problem with the order, a week after the shop's answer, and is gone with the money back", async () => {
    await deliver(20);
    const [o] = await db.select().from(orders);
    const [p] = await db
      .insert(orderProblems)
      .values({ shopId: s.shopId, orderId: o!.id, buyerId: buyer.id, reason: "broken" })
      .returning();
    const now = async (set: object) => {
      await db.update(orderProblems).set(set).where(eq(orderProblems.id, p!.id));
      return { toPay: (await page()).toPay.length, notReady: (await mine()).notReadySantim };
    };
    const ago = (days: number) => sql`now() - make_interval(days => ${days})`;
    expect((await page()).toPay).toEqual([]);
    expect((await now({ status: "answered", answer: "explain", answeredAt: ago(3) })).toPay).toBe(0);
    // The buyer said nothing more.
    expect((await now({ answeredAt: ago(8) })).toPay).toBe(1);
    expect((await now({ answer: "refund" })).toPay).toBe(0);
    expect((await now({ status: "team" })).toPay).toBe(0);
    // What the team found counts more than what the shop had answered.
    await closeProblem(admin.id, p!.id, "The money never came back", false);
    expect((await now({ answer: "refund" })).toPay).toBe(1);
    expect((await now({ moneyBack: true, answer: "explain" })).toPay).toBe(0);
  });

  it("is said once when two managers press at the same time, for exactly the amount shown", async () => {
    await deliver(8);
    expect((await pay(buyer)).status).toBe(403);
    expect((await pay(owner, { amountSantim: 5_000 })).status).toBe(409);
    expect((await pay(owner, { receiptKey: "b/999/x.webp" })).status).toBe(422);
    const [{ ref }] = (await page()).toPay;
    const both = await Promise.all(
      [owner, manager].map((w) =>
        call(w, "POST", `/manage/hana-bags/earn/pay/${ref}`, { amountSantim: 6_000 }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db.select().from(earnPayouts)).toHaveLength(1);
    expect(await mine()).toMatchObject({ saidPaid: [{ amountSantim: 6_000 }], toBePaidSantim: 6_000 });
  });

  it("is over when the person got it, and owed again when they didn't", async () => {
    await deliver(8);
    await pay();
    const answer = async (who: User, got: boolean) => {
      const [p] = await db
        .select()
        .from(earnPayouts)
        .orderBy(sql`id desc`);
      return call(who, "POST", `/me/earnings/payouts/${p!.id}`, { got });
    };
    expect((await answer(buyer, true)).status).toBe(409);
    expect((await answer(sara, false)).body).toMatchObject({ saidPaid: [], toBePaidSantim: 6_000 });
    expect((await page()).toPay).toHaveLength(1);
    const told = await db.select().from(outbox).where(like(outbox.dedupeKey, "earn_payout%:no:%"));
    expect(told.map((m) => m.chatId)).toEqual([owner.id]);
    expect((await call(admin, "GET", "/admin/earn")).body.denied).toHaveLength(1);
    await pay();
    const twice = await Promise.all([answer(sara, true), answer(sara, true)]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await mine()).toMatchObject({ paidSantim: 6_000, toBePaidSantim: 0, saidPaid: [] });
  });

  it("shows the receipt to the person paid only", async () => {
    await deliver(8);
    const key = `b/${s.shopId}/00000000-0000-4000-8000-000000000001.webp`;
    uploaded.add(key);
    expect((await pay(owner, { receiptKey: key })).status).toBe(200);
    const [p] = await db.select().from(earnPayouts);
    expect(p!.receiptKey).toBe(key);
    expect((await call(buyer, "GET", `/me/earnings/payouts/${p!.id}/receipt`)).status).toBe(404);
  });

  it("stops sharing after 14 days without payment, tells the owner and the team once, and starts again", async () => {
    await deliver(7 + 13);
    await earnSweep();
    expect((await page()).stoppedAt).toBeNull();
    await deliver(7 + 15);
    resetEarnSweep();
    await earnSweep();
    resetEarnSweep();
    await earnSweep();
    expect((await page()).stoppedAt).not.toBeNull();
    const told = await db
      .select()
      .from(outbox)
      .where(like(outbox.dedupeKey, `earn${s.shopId}:%`));
    expect(told.filter((m) => m.dedupeKey!.includes(":stopped:")).map((m) => m.chatId)).toEqual([owner.id]);
    expect(told.filter((m) => m.dedupeKey!.includes(":late:")).map((m) => m.chatId)).toEqual([admin.id]);
    expect((await call(sara, "GET", `/shops/hana-bags/products/${bag}`)).body.earnPercent).toBeNull();
    expect((await call(admin, "GET", "/admin/earn")).body.late).toMatchObject([{ amountSantim: 6_000 }]);
    // No new earnings while it is stopped.
    await buy(buyer);
    expect(await db.select().from(earnings)).toHaveLength(1);
    await pay();
    expect((await page()).stoppedAt).toBeNull();
  });

  it("stays listed when the shop is deleted", async () => {
    await deliver(8);
    await db.update(orders).set({ status: "delivered" });
    await deleteShop(s.shopId, admin.id, s.shop.name, "The owner asked for it");
    expect(await mine()).toMatchObject({ toBePaidSantim: 6_000, shops: [{ closed: true }] });
    expect((await db.select().from(earnSettings))[0]!.active).toBe(false);
  });

  it("is given up when the person deletes their account, and their number is forgotten", async () => {
    await deliver(8);
    await deleteAccount(sara.id);
    expect(await db.select().from(earnPeople)).toHaveLength(0);
    expect(await db.select().from(earnLinks)).toHaveLength(0);
    expect((await db.select().from(earnings))[0]).toMatchObject({ voidWhy: "left" });
    expect((await page()).toPay).toEqual([]);
    expect(await db.select().from(users).where(eq(users.id, sara.id))).toHaveLength(1);
  });
});
