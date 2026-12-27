import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  ads,
  outbox,
  payments,
  plans,
  platformSettings,
  platformStaff,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { pick } from "../lib/say";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import {
  AD_DAYS,
  adPrice,
  adSweep,
  approveAd,
  cleanWords,
  listAds,
  rejectAd,
  setAdSettings,
  stopAd,
} from "./ads";
import { setBilling } from "./billing";
import { placeOrder } from "./orders";
import { setSwitch } from "./switches";
import type { User } from "./users";

// Storage is not running in tests: pretend uploaded keys exist.
const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    paperExists: async (key: string) => uploaded.has(key),
    objectExists: async (key: string) => uploaded.has(key),
    deletePapers: async () => {},
    prunePapers: async () => {},
  };
});

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const json = async <T>(r: Response) => (await r.json()) as T;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let n = 0;
const receipt = (shopId: number) => {
  const k = `b/${shopId}/${uuid(++n)}.webp`;
  uploaded.add(k);
  return k;
};
const picture = (shopId: number) => {
  const k = `s/${shopId}/ad/${uuid(++n)}.webp`;
  uploaded.add(k);
  return k;
};
const messagesTo = async (u: User, lang: "en" | "am" = "en") =>
  (await db.select().from(outbox).where(eq(outbox.chatId, u.id))).map((m) =>
    pick((m.payload as { text: string }).text, lang),
  );

let admin: User, reviewer: User, owner: User, owner2: User, buyer: User;
let bole: TestShop, piassa: TestShop;

beforeEach(async () => {
  await resetDb();
  uploaded.clear();
  [admin, reviewer, owner, owner2, buyer] = await Promise.all([
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Rahel" }),
    makeUser({ name: "Owner" }),
    makeUser({ name: "Owner Two" }),
    makeUser({ name: "Hana" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  bole = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
    { name: "Phone case", priceSantim: 50_000, stock: 9 },
  ]);
  piassa = await makeShop("piassa-phones", owner2, [{ name: "iPhone 12", priceSantim: 4_200_000, stock: 2 }]);
  // How shops pay (the plan's Telebirr account); the paywall itself stays off.
  await setBilling(admin.id, { payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" } });
  await setAdSettings(admin.id, {
    banner: { slots: 1, lengths: byDays(150_000) },
    search: { lengths: byDays(80_000) },
    listing: { lengths: byDays(50_000) },
  });
});

// The prices set in beforeEach (3, 7, 14 and 30 days at a price per 7 days, as before lengths
// were set per place): what the owner's Promote page shows and sends.
const PER7: Record<string, number> = { banner: 150_000, search: 80_000, listing: 50_000 };
function byDays(per7: number) {
  return AD_DAYS.map((d) => ({ minutes: d * 1440, priceSantim: adPrice(per7, d), on: per7 > 0 }));
}
const promote = (u: User, s: TestShop, extra: Record<string, unknown>) =>
  call(
    `/v1/manage/${s.shop.code}/ads`,
    as(u, "POST", {
      productId: null,
      minutes: Number(extra.days ?? 7) * 1440,
      method: "telebirr",
      reference: `FT${String(++n).padStart(8, "0")}`,
      receiptKey: receipt(s.shopId),
      amountSantim: adPrice(PER7[String(extra.place)] ?? 0, Number(extra.days ?? 7)),
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "days")),
    }),
  );
const lastAdOf = async (s: TestShop) =>
  (await db.select().from(ads).where(eq(ads.shopId, s.shopId))).sort((a, b) => b.id - a.id)[0]!;

describe("ads: prices and words", () => {
  it("prices whole birr for the days chosen", () => {
    expect(adPrice(150_000, 7)).toBe(150_000);
    expect(adPrice(150_000, 3)).toBe(64_300);
    expect(adPrice(80_000, 30)).toBe(342_900);
  });

  it("cleans search words and refuses odd ones", () => {
    expect(cleanWords(["iPhone, Apple  iphone"])).toEqual(["iphone", "apple"]);
    expect(cleanWords("ስልክ")).toEqual(["ስልክ"]);
    expect(() => cleanWords("")).toThrow();
    expect(() => cleanWords("a")).toThrow();
    expect(() => cleanWords("one two three four five six")).toThrow();
    expect(() => cleanWords("<b>")).toThrow();
  });
});

describe("ads: the owner sends one and staff check it", () => {
  it("waits with its payment, staff are told, and approval runs it and tells the owner", async () => {
    const r = await promote(owner, bole, { place: "search", words: ["iphone"] });
    expect(r.status).toBe(200);
    const ad = await lastAdOf(bole);
    expect(ad).toMatchObject({ status: "waiting", place: "search", words: ["iphone"], priceSantim: 80_000 });
    const [pay] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    expect(pay).toMatchObject({ kind: "ad", status: "waiting", amountSantim: 80_000, shopId: bole.shopId });
    expect((await messagesTo(reviewer)).some((m) => m.startsWith("New ad to check: bole-mobile"))).toBe(true);

    // The owner reads Amharic: the approval comes in Amharic.
    await db.update(users).set({ language: "am" }).where(eq(users.id, owner.id));
    const done = await call(`/v1/admin/ads/${ad.id}/approve`, as(reviewer, "POST"));
    expect(done.status).toBe(200);
    expect(await json<{ state: string }>(done)).toMatchObject({ state: "running" });
    const [paid] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    expect(paid!.status).toBe("confirmed");
    const told = await messagesTo(owner, "am");
    expect(told.some((m) => m.startsWith("ማስታወቂያዎ እየታየ ነው"))).toBe(true);
  });

  it("refuses a place with no price, a used transaction number, and staff checking their own shop", async () => {
    await setAdSettings(admin.id, { listing: { lengths: byDays(0) } });
    expect((await promote(owner, bole, { place: "listing" })).status).toBe(409);

    const ref = "FT99887766";
    expect((await promote(owner, bole, { place: "search", words: ["iphone"], reference: ref })).status).toBe(
      200,
    );
    const again = await promote(owner2, piassa, { place: "search", words: ["phone"], reference: ref });
    expect(again.status).toBe(409);

    // A reviewer who owns the shop can't approve its ad.
    await db.insert(platformStaff).values({ userId: owner.id, role: "reviewer" });
    const ad = await lastAdOf(bole);
    expect((await call(`/v1/admin/ads/${ad.id}/approve`, as(owner, "POST"))).status).toBe(403);
  });

  it("only the owner pays; a manager can look", async () => {
    const r = await call(`/v1/manage/${bole.shop.code}/ads`, as(owner));
    expect(r.status).toBe(200);
    expect(await json<{ methods: string[] }>(r)).toMatchObject({ methods: ["telebirr"] });
  });

  it("a rejected ad with the money received waits to be refunded, and the owner is told", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await rejectAd(ad.id, reviewer.id, "The picture shows another shop's logo.", true);
    const [pay] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    expect(pay!.status).toBe("to_refund");
    expect((await messagesTo(owner)).some((m) => m.includes("will send the money back"))).toBe(true);
  });
});

describe("ads: staff see why shops can't buy", () => {
  it("the staff list says where shops can pay, and nothing once the number is removed", async () => {
    expect((await listAds("check")).methods).toEqual(["telebirr"]);
    await setBilling(admin.id, { payTo: { telebirrNumber: null, telebirrName: null } });
    expect((await listAds("check")).methods).toEqual([]);
  });
  it("shops and staff are told when the marketplace is off or the shop isn't open", async () => {
    const { shopAds } = await import("./ads");
    expect(await shopAds(bole.shopId)).toMatchObject({ on: true, marketplace: true, shopOpen: true });
    await setSwitch(admin.id, "marketplace", false, null);
    expect(await shopAds(bole.shopId)).toMatchObject({ on: true, marketplace: false });
    expect(await listAds("check")).toMatchObject({ on: true, marketplace: false });
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, bole.shopId));
    expect((await shopAds(bole.shopId)).shopOpen).toBe(false);
  });
});

describe("ads: places that are taken", () => {
  it("one shop per search word while it runs", async () => {
    await promote(owner, bole, { place: "search", words: ["iphone"] });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    const r = await promote(owner2, piassa, { place: "search", words: ["iPhone", "apple"] });
    expect(r.status).toBe(409);
    expect((await promote(owner2, piassa, { place: "search", words: ["apple"] })).status).toBe(200);
  });

  it("no more banners than places", async () => {
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    await promote(owner2, piassa, { place: "banner", pictureKey: picture(piassa.shopId) });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    await expect(approveAd((await lastAdOf(piassa)).id, reviewer.id)).rejects.toMatchObject({ status: 409 });
  });

  it("a banner needs its own shop's picture", async () => {
    expect((await promote(owner, bole, { place: "banner", pictureKey: picture(piassa.shopId) })).status).toBe(
      422,
    );
    expect((await promote(owner, bole, { place: "banner", pictureKey: null })).status).toBe(422);
  });
});

describe("ads: what buyers see", () => {
  it("the paid search result comes first, marked, only when it really matches", async () => {
    await promote(owner, bole, { place: "search", words: ["iphone", "samsung"] });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);

    type Search = { items: Array<{ name: string; ad: number | null }> };
    const s = await json<Search>(await call(`/v1/market/search?q=iphone`, as(buyer)));
    expect(s.items[0]).toMatchObject({ name: "iPhone 13", ad: ad.id });
    expect(s.items.filter((i) => i.name === "iPhone 13")).toHaveLength(1);
    expect(s.items.find((i) => i.name === "iPhone 12")!.ad).toBeNull();

    // The shop has no Samsung: its word buys nothing there.
    const none = await json<Search>(await call(`/v1/market/search?q=samsung`, as(buyer)));
    expect(none.items.some((i) => i.ad !== null)).toBe(false);
  });

  it("a paid listing shows among the new listings, and Saw it counts a person once a day", async () => {
    await promote(owner2, piassa, { place: "listing" });
    const ad = await lastAdOf(piassa);
    await approveAd(ad.id, reviewer.id);
    type Home = { newItems: Array<{ name: string; ad: number | null }>; banners: unknown[] };
    const home = await json<Home>(await call(`/v1/market`, as(buyer)));
    expect(home.newItems[1]).toMatchObject({ name: "iPhone 12", ad: ad.id });
    expect(home.newItems.filter((i) => i.name === "iPhone 12")).toHaveLength(1);
    await call(`/v1/market`, as(buyer));
    const [row] = await db.select().from(ads).where(eq(ads.id, ad.id));
    expect(row!.seen).toBe(1);
  });

  it("a tap and an order after it are counted for the owner", async () => {
    await promote(owner, bole, { place: "listing", productId: bole.productPublicIds[0] });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    await call(`/v1/ads/${ad.id}/tap`, as(buyer, "POST"));
    await call(`/v1/ads/${ad.id}/tap`, as(buyer, "POST")); // same day: once
    await placeOrder(bole.shop, bole.shopId, buyer, {
      items: [{ variantId: bole.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });
    const [row] = await db.select().from(ads).where(eq(ads.id, ad.id));
    expect(row).toMatchObject({ tapped: 1, ordered: 1 });
  });

  it("with the ads switch off nothing shows and nothing new can be sent", async () => {
    await promote(owner, bole, { place: "listing" });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    await setSwitch(admin.id, "ads", false, null);
    const home = await json<{ newItems: Array<{ ad: number | null }> }>(await call(`/v1/market`, as(buyer)));
    expect(home.newItems.some((i) => i.ad !== null)).toBe(false);
    expect((await promote(owner2, piassa, { place: "listing" })).status).toBe(503);
    await setSwitch(admin.id, "ads", true, null);
  });

  it("an ad from a shop that closed stops showing", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const { shops } = await import("../db/schema");
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, bole.shopId));
    const home = await json<{ newItems: Array<{ ad: number | null }> }>(await call(`/v1/market`, as(buyer)));
    expect(home.newItems.some((i) => i.ad !== null)).toBe(false);
  });
});

describe("ads: when one ends", () => {
  it("the owner hears how it went, once", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    await db
      .update(ads)
      .set({
        startsAt: new Date(Date.now() - 8 * 86_400_000),
        endsAt: new Date(Date.now() - 3600_000),
        seen: 1480,
      })
      .where(eq(ads.id, ad.id));
    await adSweep();
    await adSweep();
    const ended = (await messagesTo(owner)).filter((m) => m.startsWith("Your ad has ended"));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain("1,480 saw it");
  });
});

describe("ads: review fixes", () => {
  it("waiting ad payments never stop the owner paying the plan", async () => {
    const [plan] = await db
      .insert(plans)
      .values({ name: "Basic", monthlySantim: 30_000, yearlySantim: 240_000, sort: 1 })
      .returning();
    await setBilling(admin.id, { enabled: true, openingFeeSantim: 0, freeMonths: 1, graceDays: 3 });
    const { shops } = await import("../db/schema");
    await db.update(shops).set({ openedAt: new Date() }).where(eq(shops.id, bole.shopId));
    expect((await promote(owner, bole, { place: "listing" })).status).toBe(200);
    expect((await promote(owner, bole, { place: "search", words: ["iphone"] })).status).toBe(200);
    const r = await call(
      `/v1/manage/${bole.shop.code}/billing/payments`,
      as(owner, "POST", {
        planId: plan!.id,
        months: 1,
        method: "telebirr",
        amountSantim: 30_000,
        reference: "PLAN0001",
        receiptKey: receipt(bole.shopId),
      }),
    );
    expect(r.status, await r.clone().text()).toBe(200);
    // The plan's own limit still holds: two waiting plan payments, a third is refused.
    const planPay = (ref: string) =>
      call(
        `/v1/manage/${bole.shop.code}/billing/payments`,
        as(owner, "POST", {
          planId: plan!.id,
          months: 1,
          method: "telebirr",
          amountSantim: 30_000,
          reference: ref,
          receiptKey: receipt(bole.shopId),
        }),
      );
    expect((await planPay("PLAN0002")).status).toBe(200);
    expect((await planPay("PLAN0003")).status).toBe(409);
  });

  it("a price that changed on the pay page is refused, so the owner never pays the wrong amount", async () => {
    const r = await promote(owner, bole, { place: "listing", amountSantim: 40_000 });
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toContain("ETB 500");
    expect(await db.select().from(ads)).toHaveLength(0);
  });

  it("no approving while ads are off; days missed while off are given back", async () => {
    await promote(owner, bole, { place: "listing" });
    const waiting = await lastAdOf(bole);
    await promote(owner2, piassa, { place: "listing" });
    const running = await lastAdOf(piassa);
    await approveAd(running.id, reviewer.id);
    // It started before ads were hidden (nothing can be approved while they are).
    await db
      .update(ads)
      .set({ startsAt: new Date(Date.now() - 3 * 86_400_000) })
      .where(eq(ads.id, running.id));
    const endBefore = (await db.select().from(ads).where(eq(ads.id, running.id)))[0]!.endsAt!;

    await setSwitch(admin.id, "ads", false, null);
    await expect(approveAd(waiting.id, reviewer.id)).rejects.toMatchObject({ status: 409 });
    // Pretend the switch has been off for 2 days; the marketplace also goes off and on meanwhile.
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await db
      .update(platformSettings)
      .set({ value: twoDaysAgo })
      .where(eq(platformSettings.key, "ads_hidden_since"));
    await setSwitch(admin.id, "marketplace", false, null);
    await setSwitch(admin.id, "marketplace", true, null);
    let row = (await db.select().from(ads).where(eq(ads.id, running.id)))[0]!;
    expect(row.endsAt!.getTime()).toBe(endBefore.getTime()); // still hidden: ads is off
    await setSwitch(admin.id, "ads", true, null);
    row = (await db.select().from(ads).where(eq(ads.id, running.id)))[0]!;
    const added = row.endsAt!.getTime() - endBefore.getTime();
    expect(added).toBeGreaterThan(2 * 86_400_000 - 60_000);
    expect(added).toBeLessThan(2 * 86_400_000 + 60_000);
    expect(
      await db.select().from(platformSettings).where(eq(platformSettings.key, "ads_hidden_since")),
    ).toHaveLength(0);
    // Now it can be approved.
    expect(await approveAd(waiting.id, reviewer.id)).toBe(waiting.id);
  });

  it("while ads are off, nobody is told an ad ended", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    await db
      .update(ads)
      .set({ startsAt: new Date(Date.now() - 8 * 86_400_000), endsAt: new Date(Date.now() - 3600_000) })
      .where(eq(ads.id, ad.id));
    await setSwitch(admin.id, "ads", false, null);
    expect(await adSweep()).toEqual({ told: 0, started: 0 });
    await setSwitch(admin.id, "ads", true, null);
  });

  it("banner places can't go below the banners already paid for, and tiny prices are refused", async () => {
    await setAdSettings(admin.id, { banner: { slots: 2 } });
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    await promote(owner2, piassa, { place: "banner", pictureKey: picture(piassa.shopId) });
    await approveAd((await lastAdOf(piassa)).id, reviewer.id);
    await expect(setAdSettings(admin.id, { banner: { slots: 1 } })).rejects.toMatchObject({ status: 409 });
    // A length shops can buy needs a price, in whole birr.
    for (const priceSantim of [0, 150])
      await expect(
        setAdSettings(admin.id, { search: { lengths: [{ minutes: 60, priceSantim, on: true }] } }),
      ).rejects.toMatchObject({ status: 422 });
    expect(
      (await setAdSettings(admin.id, { search: { lengths: [{ minutes: 60, priceSantim: 500, on: true }] } }))
        .search.lengths,
    ).toEqual([{ minutes: 60, priceSantim: 500, on: true }]);
  });

  it("one listing ad per shop at a time", async () => {
    expect((await promote(owner, bole, { place: "listing" })).status).toBe(200);
    const second = await promote(owner, bole, { place: "listing", productId: bole.productPublicIds[1] });
    expect(second.status).toBe(409);
    expect(JSON.stringify(await second.json())).toContain("already has an ad among new listings");
    // Another shop still can.
    expect((await promote(owner2, piassa, { place: "listing" })).status).toBe(200);
  });

  it("while ads are hidden nothing can take a place; an ad that ran out meanwhile comes back", async () => {
    await setAdSettings(admin.id, { banner: { slots: 2 } });
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    const a = await lastAdOf(bole);
    await approveAd(a.id, reviewer.id);
    await setSwitch(admin.id, "marketplace", false, null);
    // Pretend ads were hidden 2 days ago and this banner's end passed since then.
    const since = new Date(Date.now() - 2 * 86_400_000);
    await db
      .update(platformSettings)
      .set({ value: since.toISOString() })
      .where(eq(platformSettings.key, "ads_hidden_since"));
    await db
      .update(ads)
      .set({ startsAt: new Date(Date.now() - 7 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000) })
      .where(eq(ads.id, a.id));

    // Only "marketplace" is off, yet nothing that takes a place is allowed.
    const sent = await promote(owner2, piassa, { place: "banner", pictureKey: picture(piassa.shopId) });
    expect(sent.status).toBe(409);
    await expect(setAdSettings(admin.id, { banner: { slots: 1 } })).rejects.toMatchObject({ status: 409 });
    const k = "s/0/ad/" + uuid(++n) + ".webp";
    uploaded.add(k);
    const { createHouseBanner } = await import("./ads");
    await expect(
      createHouseBanner(admin.id, { sponsor: null, pictureKey: k, linkUrl: null, days: 7, priceSantim: 0 }),
    ).rejects.toMatchObject({ status: 409 });
    // Prices can still change.
    expect(
      (await setAdSettings(admin.id, { search: { lengths: byDays(90_000) } })).search.lengths[1]!.priceSantim,
    ).toBe(90_000);
    expect(await adSweep()).toEqual({ told: 0, started: 0 });

    await setSwitch(admin.id, "marketplace", true, null);
    const [back] = await db.select().from(ads).where(eq(ads.id, a.id));
    // It had 1 day left when hidden; it gets 2 days back: about 1 day still to run.
    expect(back!.endsAt!.getTime()).toBeGreaterThan(Date.now() + 86_400_000 - 120_000);
    expect(back!.endsAt!.getTime()).toBeLessThan(Date.now() + 86_400_000 + 120_000);
    const [pay] = await db.select().from(payments).where(eq(payments.adId, a.id));
    expect(pay!.coveredUntil!.getTime()).toBe(back!.endsAt!.getTime());
    type Home = { banners: Array<{ adId: number }> };
    expect((await json<Home>(await call(`/v1/market`, as(buyer)))).banners.map((b) => b.adId)).toEqual([
      a.id,
    ]);
    expect(await adSweep()).toEqual({ told: 0, started: 0 }); // not ended

    // When it really ends, the owner hears once.
    await db
      .update(ads)
      .set({ endsAt: new Date(Date.now() - 1000) })
      .where(eq(ads.id, a.id));
    expect(await adSweep()).toEqual({ told: 1, started: 0 });
    expect(await adSweep()).toEqual({ told: 0, started: 0 });
  });

  it("Ordered counts people once, only while the ad runs, and the shop's team isn't counted", async () => {
    const buyer2 = await makeUser({ name: "Abel" });
    const staff = await makeUser({ name: "Staff" });
    await db.insert(shopMembers).values({ shopId: bole.shopId, userId: staff.id, role: "staff" });
    await promote(owner, bole, { place: "listing", productId: bole.productPublicIds[0] });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const order = (u: User) =>
      placeOrder(bole.shop, bole.shopId, u, {
        items: [{ variantId: bole.variants[1]!, qty: 1, priceSantim: 50_000 }],
        fulfilment: "pickup",
      });
    await call(`/v1/ads/${ad.id}/tap`, as(buyer, "POST"));
    await order(buyer);
    await order(buyer); // the same person again: still one
    // The owner looking at their own ad isn't counted.
    await call(`/v1/ads/${ad.id}/tap`, as(owner, "POST"));
    await call(`/v1/market`, as(owner));
    await call(`/v1/ads/${ad.id}/tap`, as(staff, "POST"));
    await call(`/v1/market`, as(staff));
    // Someone who taps, then orders after the ad ended, isn't counted.
    await call(`/v1/ads/${ad.id}/tap`, as(buyer2, "POST"));
    await db
      .update(ads)
      .set({ startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() - 1000) })
      .where(eq(ads.id, ad.id));
    await order(buyer2);
    const [row] = await db.select().from(ads).where(eq(ads.id, ad.id));
    expect(row).toMatchObject({ tapped: 2, ordered: 1, seen: 0 });
  });

  it("if one search ad's shop has no match, the next ad for the same search shows", async () => {
    await promote(owner, bole, { place: "search", words: ["iphone"] });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    await promote(owner2, piassa, { place: "search", words: ["12"] });
    const p = await lastAdOf(piassa);
    await approveAd(p.id, reviewer.id);
    type Search = { items: Array<{ name: string; ad: number | null }> };
    const s = await json<Search>(await call(`/v1/market/search?q=iphone%2012`, as(buyer)));
    expect(s.items[0]).toMatchObject({ name: "iPhone 12", ad: p.id });
  });

  it("running the same words again says it's the shop's own ad", async () => {
    await promote(owner, bole, { place: "search", words: ["iphone"] });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    const r = await promote(owner, bole, { place: "search", words: ["iphone"] });
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toContain("Your shop already has");
  });
});

describe("ads: times (lengths, a chosen start, changes by staff)", () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const near = (a: Date | null | undefined, b: number, slackMs = 120_000) =>
    expect(Math.abs(a!.getTime() - b)).toBeLessThan(slackMs);
  const adRow = async (id: number) => (await db.select().from(ads).where(eq(ads.id, id)))[0]!;
  const offerHour = (place: "banner" | "search" | "listing", priceSantim = 6_000) =>
    setAdSettings(admin.id, {
      [place]: { lengths: [...byDays(PER7[place]!), { minutes: 60, priceSantim, on: true }] },
    });
  const time = (u: User, id: number, change: unknown, note = "Banner was off during maintenance.") =>
    call(`/v1/admin/ads/${id}/time`, as(u, "POST", { change, note }));

  it("an owner buys any length offered, at its price; one not offered is refused", async () => {
    await offerHour("listing");
    const hour = await promote(owner, bole, { place: "listing", minutes: 60, amountSantim: 6_000 });
    expect(hour.status).toBe(200);
    expect(await lastAdOf(bole)).toMatchObject({ minutes: 60, days: null, priceSantim: 6_000 });
    const off = await promote(owner2, piassa, { place: "listing", minutes: 45, amountSantim: 6_000 });
    expect(off.status).toBe(409);
    expect(JSON.stringify(await off.json())).toContain("isn't offered now");
  });

  it("prices saved before lengths become 3, 7, 14 and 30 days at the old price", async () => {
    await db
      .update(platformSettings)
      .set({ value: { banner: { per7Santim: 150_000, slots: 2 }, search: { per7Santim: 0 }, listing: {} } })
      .where(eq(platformSettings.key, "ads"));
    const { getAdSettings } = await import("./ads");
    const s = await getAdSettings();
    expect(s.banner).toEqual({ slots: 2, lengths: byDays(150_000) });
    expect(s.search.lengths.every((l) => !l.on)).toBe(true);
    expect([s.bannerEverySeconds, s.bannerHoldSeconds, s.aheadDays]).toEqual([4, 8, 30]);
  });

  it("a chosen start: approved early it waits, then starts on time and the owner is told once", async () => {
    const start = new Date(Math.ceil((Date.now() + 2 * HOUR) / 60_000) * 60_000);
    const r = await promote(owner, bole, {
      place: "banner",
      pictureKey: picture(bole.shopId),
      startAt: start.toISOString(),
    });
    expect(r.status).toBe(200);
    const ad = await lastAdOf(bole);
    expect(ad.wantStartAt!.getTime()).toBe(start.getTime());
    await approveAd(ad.id, reviewer.id);
    const booked = await adRow(ad.id);
    expect(booked.startsAt!.getTime()).toBe(start.getTime());
    expect(booked.endsAt!.getTime()).toBe(start.getTime() + 7 * DAY);
    expect(booked.startToldAt).toBeNull();
    expect((await json<{ state: string }>(await call(`/v1/admin/ads/${ad.id}`, as(reviewer)))).state).toBe(
      "scheduled",
    );
    type Home = { banners: Array<{ adId: number }> };
    expect((await json<Home>(await call(`/v1/market`, as(buyer)))).banners).toEqual([]);
    expect(
      (await messagesTo(owner)).some((m) => m.startsWith("Your ad is approved:") && m.includes("→")),
    ).toBe(true);

    // Its start comes.
    await db
      .update(ads)
      .set({ startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 7 * DAY) })
      .where(eq(ads.id, ad.id));
    expect(await adSweep()).toEqual({ told: 0, started: 1 });
    expect(await adSweep()).toEqual({ told: 0, started: 0 });
    expect((await messagesTo(owner)).filter((m) => m.startsWith("Your ad is now running")).length).toBe(1);
    expect((await json<Home>(await call(`/v1/market`, as(buyer)))).banners.map((b) => b.adId)).toEqual([
      ad.id,
    ]);
  });

  it("a start that has passed by approval starts now; starts in the past or too far ahead are refused", async () => {
    await promote(owner, bole, { place: "listing", startAt: new Date(Date.now() + HOUR).toISOString() });
    const ad = await lastAdOf(bole);
    await db
      .update(ads)
      .set({ wantStartAt: new Date(Date.now() - HOUR) })
      .where(eq(ads.id, ad.id));
    await approveAd(ad.id, reviewer.id);
    const row = await adRow(ad.id);
    near(row.startsAt, Date.now());
    expect(row.startToldAt).not.toBeNull();

    const past = await promote(owner2, piassa, {
      place: "listing",
      startAt: new Date(Date.now() - HOUR).toISOString(),
    });
    expect(past.status).toBe(422);
    const far = await promote(owner2, piassa, {
      place: "listing",
      startAt: new Date(Date.now() + 31 * DAY).toISOString(),
    });
    expect(far.status).toBe(422);
  });

  it("banner places are checked for the ad's own hours: a later booking fits, an overlapping one names who is there", async () => {
    // One banner place (beforeEach). Bole runs now for 7 days.
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    await approveAd((await lastAdOf(bole)).id, reviewer.id);
    // Piassa wants to start in 3 days: overlaps, so it is refused before paying, with the time.
    const early = await promote(owner2, piassa, {
      place: "banner",
      pictureKey: picture(piassa.shopId),
      startAt: new Date(Date.now() + 3 * DAY).toISOString(),
    });
    expect(early.status).toBe(409);
    expect(JSON.stringify(await early.json())).toContain("banner places are taken");
    // "As soon as approved" is accepted, and approval names who holds the place.
    expect(
      (await promote(owner2, piassa, { place: "banner", pictureKey: picture(piassa.shopId) })).status,
    ).toBe(200);
    const clash = await lastAdOf(piassa);
    await expect(approveAd(clash.id, reviewer.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(`(${bole.shop.name})`),
    });
    // Starting after Bole's end, it fits.
    const boleEnd = (await lastAdOf(bole)).endsAt!;
    await db
      .update(ads)
      .set({ wantStartAt: new Date(boleEnd.getTime() + 60_000) })
      .where(eq(ads.id, clash.id));
    expect(await approveAd(clash.id, reviewer.id)).toBe(clash.id);
    // And the places can't be lowered below what is booked at one time (1).
    expect((await setAdSettings(admin.id, { banner: { slots: 1 } })).banner.slots).toBe(1);
  });

  it("staff add time: the end, the payment and the owner's message follow, and it is recorded with a reason", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const end = (await adRow(ad.id)).endsAt!;

    expect((await time(reviewer, ad.id, { kind: "add", minutes: 120 }, "no")).status).toBe(422);
    expect((await time(owner, ad.id, { kind: "add", minutes: 120 })).status).toBe(403);
    const r = await time(reviewer, ad.id, { kind: "add", minutes: 120 });
    expect(r.status).toBe(200);
    const detail = await json<{
      changes: Array<{ kind: string; minutes: number; by: string; note: string }>;
    }>(r);
    expect(detail.changes).toEqual([
      expect.objectContaining({
        kind: "add",
        minutes: 120,
        by: "Rahel",
        note: "Banner was off during maintenance.",
      }),
    ]);
    const row = await adRow(ad.id);
    expect(row.endsAt!.getTime()).toBe(end.getTime() + 2 * HOUR);
    const [pay] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    expect(pay!.coveredUntil!.getTime()).toBe(row.endsAt!.getTime());
    const told = await messagesTo(owner);
    expect(told.some((m) => m.startsWith("Yene Store added 2 hours to your ad"))).toBe(true);
    // An owner who reads Amharic gets it in Amharic.
    await db.update(users).set({ language: "am" }).where(eq(users.id, owner.id));
    expect((await time(reviewer, ad.id, { kind: "remove", minutes: 60 })).status).toBe(200);
    expect((await messagesTo(owner, "am")).some((m) => m.includes("1 ሰዓት ቀንሷል"))).toBe(true);

    // The owner's My ads shows the change, without who did it.
    type Mine = { ads: Array<{ id: number; changes: Array<Record<string, unknown>> }> };
    const mine = await json<Mine>(await call(`/v1/manage/${bole.shop.code}/ads`, as(owner)));
    const c = mine.ads.find((a) => a.id === ad.id)!.changes[1]!;
    expect(c).toMatchObject({ kind: "add", minutes: 120 });
    expect(c).not.toHaveProperty("by");
  });

  it("staff can't push an ad into another's time, can't end it in the past, and End now tells the owner once", async () => {
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    const a = await lastAdOf(bole);
    await approveAd(a.id, reviewer.id);
    const aEnd = (await adRow(a.id)).endsAt!;
    // Piassa is booked right after Bole (one banner place).
    await promote(owner2, piassa, {
      place: "banner",
      pictureKey: picture(piassa.shopId),
      startAt: new Date(aEnd.getTime() + 60_000).toISOString(),
    });
    const b = await lastAdOf(piassa);
    await approveAd(b.id, reviewer.id);

    const push = await time(reviewer, a.id, { kind: "add", minutes: 1440 });
    expect(push.status).toBe(409);
    expect(JSON.stringify(await push.json())).toContain(piassa.shop.name);
    expect((await time(reviewer, a.id, { kind: "remove", minutes: 8 * 1440 })).status).toBe(422);
    // A booked ad can't be "ended now".
    expect((await time(reviewer, b.id, { kind: "now" })).status).toBe(409);

    const ended = await time(reviewer, a.id, { kind: "now" });
    expect(ended.status).toBe(200);
    expect((await json<{ state: string }>(ended)).state).toBe("ended");
    expect(await adSweep()).toEqual({ told: 0, started: 0 });
    const told = await messagesTo(owner);
    expect(told.filter((m) => m.startsWith("Yene Store ended your ad now")).length).toBe(1);
    expect(told.some((m) => m.startsWith("Your ad has ended"))).toBe(false);
  });

  it("set an exact end; adding time is refused while ads are off", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const at = new Date(Math.floor((Date.now() + 2 * DAY) / 60_000) * 60_000);
    expect((await time(reviewer, ad.id, { kind: "end", endAt: at.toISOString() })).status).toBe(200);
    expect((await adRow(ad.id)).endsAt!.getTime()).toBe(at.getTime());
    expect((await messagesTo(owner)).some((m) => m.startsWith("Yene Store changed when your ad ends"))).toBe(
      true,
    );

    // The same minute again is no change, and the owner isn't told twice.
    expect(
      (await time(reviewer, ad.id, { kind: "end", endAt: new Date(at.getTime() + 30_000).toISOString() }))
        .status,
    ).toBe(422);

    // While ads are off, no time changes at all: the time is given back when they return, so an
    // end set now would move then (the owner would have been told the wrong end). Stop still works.
    await setSwitch(admin.id, "ads", false, null);
    expect((await time(reviewer, ad.id, { kind: "add", minutes: 60 })).status).toBe(409);
    expect((await time(reviewer, ad.id, { kind: "remove", minutes: 60 })).status).toBe(409);
    expect((await time(reviewer, ad.id, { kind: "now" })).status).toBe(409);
    await stopAd(ad.id, reviewer.id, "Found a false claim in the picture.");
    await setSwitch(admin.id, "ads", true, null);
    const stopped = await adRow(ad.id);
    expect(stopped.status).toBe("stopped");
    near(stopped.endsAt, Date.now(), 60_000);
  });

  it("a booked ad stopped before it starts ends now, not before its start, and its payment says so", async () => {
    await promote(owner, bole, {
      place: "listing",
      startAt: new Date(Date.now() + 3 * DAY).toISOString(),
    });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    await stopAd(ad.id, reviewer.id, "Shop asked to cancel it.");
    const row = await adRow(ad.id);
    expect(row.startsAt!.getTime()).toBeLessThanOrEqual(row.endsAt!.getTime());
    near(row.endsAt, Date.now(), 60_000);
    const [pay] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    near(pay!.coveredUntil, Date.now(), 60_000);
    // Paid from now to now, never "from 3 days ahead until today".
    expect(pay!.coveredFrom!.getTime()).toBeLessThanOrEqual(pay!.coveredUntil!.getTime());
  });

  it("while ads are off, an ad whose end passed meanwhile can still be stopped, and keeps its end", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    // Ads went off 30 minutes ago, and the ad's end came 10 minutes ago, while they were off.
    await setSwitch(admin.id, "ads", false, null);
    await db
      .update(platformSettings)
      .set({ value: new Date(Date.now() - 30 * 60_000).toISOString() })
      .where(eq(platformSettings.key, "ads_hidden_since"));
    const end = new Date(Date.now() - 10 * 60_000);
    await db
      .update(ads)
      .set({ startsAt: new Date(end.getTime() - HOUR), endsAt: end })
      .where(eq(ads.id, ad.id));
    await stopAd(ad.id, reviewer.id, "False claim found later.");
    const row = await adRow(ad.id);
    expect(row.status).toBe("stopped");
    near(row.endsAt, end.getTime(), 2_000);
    const [pay] = await db.select().from(payments).where(eq(payments.adId, ad.id));
    expect(pay!.coveredUntil!.getTime()).toBeLessThanOrEqual(end.getTime() + 2_000);
    // Back on: a stopped ad gets no time back.
    await setSwitch(admin.id, "ads", true, null);
    near((await adRow(ad.id)).endsAt, end.getTime(), 2_000);
  });

  it("an ad that had already ended before ads went off can't be stopped (it is told it ended)", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const end = new Date(Date.now() - 10 * 60_000);
    await db
      .update(ads)
      .set({ startsAt: new Date(end.getTime() - HOUR), endsAt: end })
      .where(eq(ads.id, ad.id));
    await setSwitch(admin.id, "ads", false, null);
    await expect(stopAd(ad.id, reviewer.id, "False claim found later.")).rejects.toMatchObject({
      status: 409,
    });
    await setSwitch(admin.id, "ads", true, null);
  });

  it("an ad over 90 days after time was given back can still be shortened, and End now works in its last minute", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    const start = new Date(Date.now() - DAY);
    await db
      .update(ads)
      .set({ startsAt: start, endsAt: new Date(start.getTime() + 91 * DAY) })
      .where(eq(ads.id, ad.id));
    expect((await time(reviewer, ad.id, { kind: "remove", minutes: 60 })).status).toBe(200);
    expect((await time(reviewer, ad.id, { kind: "add", minutes: 60 })).status).toBe(422);
    await db
      .update(ads)
      .set({ endsAt: new Date(Date.now() + 20_000) })
      .where(eq(ads.id, ad.id));
    expect((await time(reviewer, ad.id, { kind: "now" })).status).toBe(200);
    near((await adRow(ad.id)).endsAt, Date.now(), 60_000);
  });

  it("an ad booked to start while ads were off moves on by the whole time they were off", async () => {
    await promote(owner, bole, { place: "listing" });
    const ad = await lastAdOf(bole);
    await approveAd(ad.id, reviewer.id);
    await setSwitch(admin.id, "ads", false, null);
    // Ads went off 2 days ago; this ad was booked to start 1 day ago.
    await db
      .update(platformSettings)
      .set({ value: new Date(Date.now() - 2 * DAY).toISOString() })
      .where(eq(platformSettings.key, "ads_hidden_since"));
    const startBefore = new Date(Date.now() - DAY);
    const endBefore = new Date(Date.now() + 6 * DAY);
    await db.update(ads).set({ startsAt: startBefore, endsAt: endBefore }).where(eq(ads.id, ad.id));
    await setSwitch(admin.id, "ads", true, null);
    // The hidden two days are cut out of the timeline: start and end both move on by them.
    const row = await adRow(ad.id);
    near(row.startsAt, startBefore.getTime() + 2 * DAY);
    near(row.endsAt, endBefore.getTime() + 2 * DAY);
  });

  it("time given back after ads were off never makes a place over-full", async () => {
    // One banner place. Bole runs until in 1 hour; Piassa is booked from then for 2 hours.
    await promote(owner, bole, { place: "banner", pictureKey: picture(bole.shopId) });
    const a = await lastAdOf(bole);
    await approveAd(a.id, reviewer.id);
    const aEnd = new Date(Date.now() + HOUR);
    await db.update(ads).set({ endsAt: aEnd }).where(eq(ads.id, a.id));
    await promote(owner2, piassa, {
      place: "banner",
      pictureKey: picture(piassa.shopId),
      startAt: new Date(aEnd.getTime() + 60_000).toISOString(),
    });
    const b = await lastAdOf(piassa);
    await approveAd(b.id, reviewer.id);
    const bBefore = await adRow(b.id);
    // Ads were off for the last 30 minutes.
    await setSwitch(admin.id, "ads", false, null);
    await db
      .update(platformSettings)
      .set({ value: new Date(Date.now() - 30 * 60_000).toISOString() })
      .where(eq(platformSettings.key, "ads_hidden_since"));
    await setSwitch(admin.id, "ads", true, null);
    const [aAfter, bAfter] = [await adRow(a.id), await adRow(b.id)];
    near(aAfter.endsAt, aEnd.getTime() + 30 * 60_000);
    // Piassa moves on by the same 30 minutes, keeps its full 7 days, and still starts after Bole.
    near(bAfter.startsAt, bBefore.startsAt!.getTime() + 30 * 60_000);
    near(bAfter.endsAt, bBefore.endsAt!.getTime() + 30 * 60_000);
    expect(bAfter.startsAt!.getTime()).toBeGreaterThanOrEqual(aAfter.endsAt!.getTime());
    // Its payment is paid from the new start.
    const [bPay] = await db.select().from(payments).where(eq(payments.adId, b.id));
    near(bPay!.coveredFrom, bAfter.startsAt!.getTime(), 2_000);
  });

  it("the home page carries the banner timing set by the super admin", async () => {
    await setAdSettings(admin.id, { bannerEverySeconds: 6, bannerHoldSeconds: 12 });
    expect((await setAdSettings(admin.id, { aheadDays: 14 })).aheadDays).toBe(14);
    await expect(setAdSettings(admin.id, { bannerEverySeconds: 1 })).rejects.toMatchObject({ status: 422 });
    type Home = { bannerTiming: { everySeconds: number; holdSeconds: number } };
    expect((await json<Home>(await call(`/v1/market`, as(buyer)))).bannerTiming).toEqual({
      everySeconds: 6,
      holdSeconds: 12,
    });
  });
});
