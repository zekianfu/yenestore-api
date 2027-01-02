import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  buyerBlocks,
  jobs,
  orders,
  outbox,
  plans,
  platformStaff,
  reviews,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { runJobs } from "../jobs/runner";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { setBilling } from "./billing";
import { removeMember } from "./manage-team";
import { changeStatus, placeOrder } from "./orders";
import { askForReview, reviewerName } from "./reviews";
import { setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const json = async <T = Record<string, unknown>>(r: Response) => (await r.json()) as T;

let owner: User, owner2: User, buyer: User, admin: User, manager: User;
let bole: TestShop, piassa: TestShop, merkato: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, owner2, buyer, admin, manager] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Owner2" }),
    makeUser({ name: "Hana" }),
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Manager" }),
  ]);
  bole = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 5_800_000, stock: 3 },
    { name: "Galaxy A15", priceSantim: 1_850_000, stock: 5 },
  ]);
  piassa = await makeShop("piassa-phones", owner2, [
    { name: "iPhone 13 mini", priceSantim: 4_950_000, stock: 2 },
  ]);
  merkato = await makeShop(
    "merkato-style",
    owner2,
    [{ name: "iPhone 13 shirt", priceSantim: 450_000, stock: 9 }],
    {
      type: "clothes",
    },
  );
  await db.insert(shopMembers).values({ shopId: bole.shopId, userId: manager.id, role: "manager" });
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
});

/** Places and delivers an order (pickup) from a shop for the buyer; returns its public id. */
async function delivered(s: TestShop, u: User = buyer) {
  const o = await placeOrder(s.shop, s.shopId, u, {
    items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: await priceOf(s) }],
    fulfilment: "pickup",
  });
  await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff" });
  await changeStatus(s.shop, s.shopId, o.id, "ready_for_pickup", { kind: "staff" });
  await changeStatus(s.shop, s.shopId, o.id, "delivered", { kind: "staff" });
  return o;
}
async function priceOf(s: TestShop) {
  const r = await json<{ variants: Array<{ priceSantim: number }> }>(
    await call(`/v1/shops/${s.shop.code}/products/${s.productPublicIds[0]}`, as(buyer)),
  );
  return r.variants[0]!.priceSantim;
}
const review = (s: TestShop, publicId: string, u: User, data: object) =>
  call(`/v1/shops/${s.shop.code}/orders/${publicId}/review`, as(u, "POST", data));

describe("marketplace", () => {
  it("shows open shops and active products only, newest first, filtered by type", async () => {
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, piassa.shopId));
    const home = await json<{
      topShops: Array<{ code: string }>;
      newItems: Array<{ name: string; shop: { code: string } }>;
    }>(await call("/v1/market", as(buyer)));
    expect(home.topShops.map((s) => s.code).sort()).toEqual(["bole-mobile", "merkato-style"]);
    expect(home.newItems.map((i) => i.name)).toEqual(["iPhone 13 shirt", "Galaxy A15", "iPhone 13"]);
    const phones = await json<{ newItems: Array<{ shop: { code: string } }> }>(
      await call("/v1/market?type=phones", as(buyer)),
    );
    expect(new Set(phones.newItems.map((i) => i.shop.code))).toEqual(new Set(["bole-mobile"]));
  });

  it("ranks top shops by delivered orders weighed by the rating", async () => {
    await delivered(piassa);
    await delivered(piassa);
    await delivered(bole);
    const top = await json<{ shops: Array<{ code: string }> }>(await call("/v1/market/shops", as(buyer)));
    expect(top.shops.map((s) => s.code)).toEqual(["piassa-phones", "bole-mobile", "merkato-style"]);
  });

  it("searches every open shop, products and shops", async () => {
    const r = await json<{
      items: Array<{ name: string; shop: { code: string } }>;
      shops: Array<{ code: string }>;
    }>(await call("/v1/market/search?q=iphone%2013", as(buyer)));
    expect(r.items.map((i) => i.shop.code).sort()).toEqual(["bole-mobile", "merkato-style", "piassa-phones"]);
    const shopsOnly = await json<{ shops: Array<{ code: string }> }>(
      await call("/v1/market/search?q=piassa", as(buyer)),
    );
    expect(shopsOnly.shops.map((s) => s.code)).toEqual(["piassa-phones"]);

    // Amharic names match however the letters are written (ሐ and ሀ are the same sound).
    await db.update(shops).set({ name: "ሐበሻ ፋሽን" }).where(eq(shops.id, merkato.shopId));
    for (const q of ["ሐበሻ", "ሀበሻ"]) {
      const found = await json<{ shops: Array<{ code: string }> }>(
        await call(`/v1/market/shops?q=${encodeURIComponent(q)}`, as(buyer)),
      );
      expect(found.shops.map((s) => s.code)).toEqual(["merkato-style"]);
    }
  });

  it("similar items: other shops of the same type, hidden in a shop on a plan that hides other shops", async () => {
    const url = `/v1/shops/bole-mobile/products/${bole.productPublicIds[0]}/similar`;
    const r = await json<{ items: Array<{ name: string; shop: { code: string } }> }>(
      await call(url, as(buyer)),
    );
    expect(r.items.map((i) => i.shop.code)).toEqual(["piassa-phones"]);
    // A clothes shop is never similar to a phone, even with "iPhone 13" in the name.
    expect(r.items.some((i) => i.shop.code === merkato.shop.code)).toBe(false);
    // Bole on a plan with "Hide other shops", paywall on.
    const [p] = await db
      .insert(plans)
      .values({ name: "Business", monthlySantim: 150_000, hideOtherShops: true })
      .returning();
    await db.update(shops).set({ planId: p!.id }).where(eq(shops.id, bole.shopId));
    await setBilling(admin.id, {
      enabled: true,
      payTo: { telebirrNumber: "0911000000", telebirrName: "Yene" },
    });
    expect((await json<{ items: unknown[] }>(await call(url, as(buyer)))).items).toHaveLength(0);
    expect(
      (await json<{ items: unknown[] }>(await call(`${url}?from=market`, as(buyer)))).items,
    ).toHaveLength(1);
    const shop = await json<{ shop: { otherShops: boolean } }>(
      await call("/v1/shops/bole-mobile", as(buyer)),
    );
    expect(shop.shop.otherShops).toBe(false);
  });

  it("similar items leave out names that aren't alike and items that are sold out", async () => {
    await makeShop("kazanchis-phones", owner2, [
      { name: "iPhone 13 Pro", priceSantim: 6_000_000, stock: 1 },
      { name: "Nokia 105", priceSantim: 150_000, stock: 4 },
      { name: "iPhone 13", priceSantim: 5_000_000, stock: 0 },
    ]);
    const r = await json<{ items: Array<{ name: string; inStock: boolean }> }>(
      await call(`/v1/shops/bole-mobile/products/${bole.productPublicIds[0]}/similar`, as(buyer)),
    );
    expect(r.items.map((i) => i.name).sort()).toEqual(["iPhone 13 Pro", "iPhone 13 mini"]);
    expect(r.items.every((i) => i.inStock)).toBe(true);
  });

  it("similar items still show an in-stock item when many closer names are sold out", async () => {
    // 20 sold-out exact matches are nearer than anything in stock; they must not crowd it out.
    await makeShop("kazanchis-phones", owner2, [
      ...Array.from({ length: 20 }, () => ({ name: "iPhone 13", priceSantim: 5_000_000, stock: 0 })),
      { name: "iPhone 13 Pro Max", priceSantim: 7_000_000, stock: 1 },
    ]);
    const r = await json<{ items: Array<{ name: string }> }>(
      await call(`/v1/shops/bole-mobile/products/${bole.productPublicIds[0]}/similar`, as(buyer)),
    );
    expect(r.items.map((i) => i.name).sort()).toEqual(["iPhone 13 Pro Max", "iPhone 13 mini"]);
  });

  it("a review can only belong to its own order's shop (the database refuses others)", async () => {
    const o = await delivered(piassa);
    await expect(
      db.insert(reviews).values({ shopId: bole.shopId, orderId: o.id, buyerId: buyer.id, rating: 5 }),
    ).rejects.toMatchObject({ cause: { constraint_name: "reviews_order_shop_fk" } });
  });

  it("the marketplace switch closes it; shop links still work", async () => {
    await setSwitch(admin.id, "marketplace", false, null);
    expect((await call("/v1/market", as(buyer))).status).toBe(503);
    expect((await call("/v1/market/orders", as(buyer))).status).toBe(503);
    expect((await call("/v1/shops/bole-mobile", as(buyer))).status).toBe(200);
    const shop = await json<{ shop: { otherShops: boolean } }>(
      await call("/v1/shops/bole-mobile", as(buyer)),
    );
    expect(shop.shop.otherShops).toBe(false);
  });

  it("lists the buyer's orders from every shop", async () => {
    await delivered(bole);
    await delivered(piassa);
    const r = await json<{ orders: Array<{ shop: { code: string } }> }>(
      await call("/v1/market/orders", as(buyer)),
    );
    expect(r.orders.map((o) => o.shop.code)).toEqual(["piassa-phones", "bole-mobile"]);
  });

  it("says what the buyer can do with each order", async () => {
    type Row = Record<"canReview" | "canTell" | "canOrderAgain", boolean> & {
      problem: string | null;
      askAbout: string | null;
    };
    const list = async () =>
      (await json<{ orders: Row[] }>(await call("/v1/market/orders", as(buyer)))).orders;
    const o = await delivered(bole);
    const item = bole.productPublicIds[0]!;
    expect(await list()).toMatchObject([
      { canReview: true, canTell: true, canOrderAgain: true, problem: null, askAbout: item },
    ]);
    await review(bole, o.publicId, buyer, { rating: 5 });
    await app.request(`/v1/shops/bole-mobile/orders/${o.publicId}/problem`, {
      method: "POST",
      headers: bearer(buyer),
      body: JSON.stringify({ reason: "wrong", body: "It is another colour" }),
    });
    expect(await list()).toMatchObject([{ canReview: false, canTell: false, problem: "open" }]);
    // A shop on a break: nothing new can be bought or asked there.
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, bole.shopId));
    expect(await list()).toMatchObject([{ canOrderAgain: false, askAbout: null }]);
  });
});

describe("reviews", () => {
  it("only the buyer of a delivered order reviews it, once; the shop's average follows", async () => {
    const o = await placeOrder(bole.shop, bole.shopId, buyer, {
      items: [{ variantId: bole.variants[0]!, qty: 1, priceSantim: 5_800_000 }],
      fulfilment: "pickup",
    });
    expect((await review(bole, o.publicId, buyer, { rating: 5 })).status).toBe(409); // not delivered
    const d = await delivered(bole);
    expect((await review(bole, d.publicId, owner, { rating: 1 })).status).toBe(404); // not their order
    expect((await review(bole, d.publicId, buyer, { rating: 6 })).status).toBe(422);
    const ok = await review(bole, d.publicId, buyer, { rating: 4, body: "  Good   price. " });
    expect(ok.status).toBe(201);
    expect(await json(ok)).toMatchObject({ review: { rating: 4, body: "Good price." }, canReview: false });
    expect((await review(bole, d.publicId, buyer, { rating: 5 })).status).toBe(409);

    const d2 = await delivered(bole);
    await review(bole, d2.publicId, buyer, { rating: 5 });
    const list = await json<{
      average: number;
      count: number;
      spread: number[];
      reviews: Array<{ name: string }>;
    }>(await call("/v1/shops/bole-mobile/reviews", as(owner2)));
    expect(list).toMatchObject({ average: 4.5, count: 2, spread: [1, 1, 0, 0, 0] });
    expect(list.reviews[0]!.name).toBe("Hana");
    const shop = await json<{ shop: { rating: { average: number; count: number } } }>(
      await call("/v1/shops/bole-mobile", as(buyer)),
    );
    expect(shop.shop.rating).toEqual({ average: 4.5, count: 2 });
  });

  it("a shop's own team can't review it, even after buying from it", async () => {
    const mine = await delivered(bole, manager);
    const page = await json<{ canReview: boolean }>(
      await call(`/v1/shops/bole-mobile/orders/${mine.publicId}`, as(manager)),
    );
    expect(page.canReview).toBe(false);
    expect((await review(bole, mine.publicId, manager, { rating: 5 })).status).toBe(403);
    await askForReview(bole.shopId, mine.id);
    const asked = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `o${mine.id}:review_ask`));
    expect(asked).toHaveLength(0);
    // The same person may still review another shop they don't work at.
    const elsewhere = await delivered(piassa, manager);
    expect((await review(piassa, elsewhere.publicId, manager, { rating: 5 })).status).toBe(201);
  });

  it("the owner replies once; managers can read but not reply", async () => {
    const d = await delivered(bole);
    await review(bole, d.publicId, buyer, { rating: 3, body: "Late" });
    const mine = await json<{ reviews: Array<{ id: number; orderNumber: number }> }>(
      await call("/v1/manage/bole-mobile/reviews", as(manager)),
    );
    const id = mine.reviews[0]!.id;
    expect(mine.reviews[0]!.orderNumber).toBe(1);
    expect(
      (await call(`/v1/manage/bole-mobile/reviews/${id}/reply`, as(manager, "POST", { reply: "Sorry" })))
        .status,
    ).toBe(403);
    expect(
      (
        await call(
          `/v1/manage/bole-mobile/reviews/${id}/reply`,
          as(owner, "POST", { reply: "Sorry, traffic." }),
        )
      ).status,
    ).toBe(200);
    expect(
      (await call(`/v1/manage/bole-mobile/reviews/${id}/reply`, as(owner, "POST", { reply: "Again" })))
        .status,
    ).toBe(409);
    // Another shop's owner can't reach it.
    expect(
      (await call(`/v1/manage/piassa-phones/reviews/${id}/reply`, as(owner2, "POST", { reply: "Hi" })))
        .status,
    ).toBe(404);
  });

  it("staff who work for the shop can't hide its reviews", async () => {
    const d = await delivered(bole);
    await review(bole, d.publicId, buyer, { rating: 1, body: "bad service" });
    const all = await json<{ reviews: Array<{ id: number }> }>(
      await call(`/v1/admin/shops/${bole.shopId}/reviews`, as(admin)),
    );
    await db.insert(shopMembers).values({ shopId: bole.shopId, userId: admin.id, role: "staff" });
    expect(
      (
        await call(
          `/v1/admin/reviews/${all.reviews[0]!.id}/hide`,
          as(admin, "POST", { reason: "Rude words" }),
        )
      ).status,
    ).toBe(403);
  });

  it("staff hide a rude review with a reason and show it again; the average follows", async () => {
    const d = await delivered(bole);
    await review(bole, d.publicId, buyer, { rating: 1, body: "rude words" });
    const all = await json<{ reviews: Array<{ id: number }> }>(
      await call(`/v1/admin/shops/${bole.shopId}/reviews`, as(admin)),
    );
    const id = all.reviews[0]!.id;
    expect(
      (await call(`/v1/admin/reviews/${id}/hide`, as(owner, "POST", { reason: "Rude words" }))).status,
    ).toBe(403);
    expect((await call(`/v1/admin/reviews/${id}/hide`, as(admin, "POST", {}))).status).toBe(422);
    expect(
      (await call(`/v1/admin/reviews/${id}/hide`, as(admin, "POST", { reason: "Rude words" }))).status,
    ).toBe(200);
    const after = await json<{ count: number; reviews: unknown[] }>(
      await call("/v1/shops/bole-mobile/reviews", as(buyer)),
    );
    expect(after).toMatchObject({ count: 0, reviews: [] });
    // Hiding twice is refused and must not take the stars off the average twice.
    expect(
      (await call(`/v1/admin/reviews/${id}/hide`, as(admin, "POST", { reason: "Rude words" }))).status,
    ).toBe(409);
    const [totals] = await db
      .select({ count: shops.ratingCount, total: shops.ratingTotal })
      .from(shops)
      .where(eq(shops.code, "bole-mobile"));
    expect(totals).toEqual({ count: 0, total: 0 });
    expect((await call(`/v1/admin/reviews/${id}/show`, as(admin, "POST", {}))).status).toBe(200);
    expect((await call(`/v1/admin/reviews/${id}/show`, as(admin, "POST", {}))).status).toBe(409);
    expect(
      (await json<{ count: number }>(await call("/v1/shops/bole-mobile/reviews", as(buyer)))).count,
    ).toBe(1);
  });

  it("the bot asks the day after delivery, once, and not after a review; the switch pauses reviews", async () => {
    const d = await delivered(bole);
    const [job] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.dedupeKey, `o${d.id}:review_ask`));
    expect(job!.runAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    await db.update(jobs).set({ runAt: new Date() }).where(eq(jobs.id, job!.id));
    await runJobs();
    await askForReview(bole.shopId, d.id);
    const asks = (await db.select().from(outbox).where(eq(outbox.chatId, buyer.id))).filter((m) =>
      (m.payload as { text: string }).text.includes("Tap to rate it"),
    );
    expect(asks).toHaveLength(1);

    const d2 = await delivered(bole);
    await review(bole, d2.publicId, buyer, { rating: 5 });
    await db.delete(outbox);
    await askForReview(bole.shopId, d2.id);
    expect(await db.select().from(outbox)).toHaveLength(0);

    await setSwitch(admin.id, "reviews", false, null);
    const d3 = await delivered(bole);
    expect((await review(bole, d3.publicId, buyer, { rating: 5 })).status).toBe(503);
  });
  it("shows a reviewer as first name and one letter, even when Telegram has the whole name in the first name", () => {
    expect(reviewerName("Hana", "Tesfaye")).toBe("Hana T.");
    expect(reviewerName("Hana Tesfaye", null)).toBe("Hana T.");
    expect(reviewerName("  Hana   Tesfaye Abebe ", "")).toBe("Hana T.");
    expect(reviewerName("ሀና", "ተስፋዬ")).toBe("ሀና ተ.");
    expect(reviewerName("", null)).toBe("Buyer");
  });
});

describe("fair reviews (R8)", () => {
  async function confirmed(s: TestShop, u: User = buyer) {
    const o = await placeOrder(s.shop, s.shopId, u, {
      items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: await priceOf(s) }],
      fulfilment: "pickup",
    });
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff" });
    return o;
  }
  /** Confirmed and waiting at the shop: the first moment the buyer may say "I got it". */
  async function ready(s: TestShop, u: User = buyer) {
    const o = await confirmed(s, u);
    await changeStatus(s.shop, s.shopId, o.id, "ready_for_pickup", { kind: "staff" });
    return o;
  }
  const received = (s: TestShop, publicId: string, u: User = buyer) =>
    call(`/v1/shops/${s.shop.code}/orders/${publicId}/received`, as(u, "POST"));
  const orderOf = async (s: TestShop, publicId: string, u: User = buyer) =>
    json<{ canReview: boolean; canSayReceived: boolean; received: boolean; status: string }>(
      await call(`/v1/shops/${s.shop.code}/orders/${publicId}`, as(u)),
    );
  const staffNotes = async () =>
    (await db.select().from(outbox)).filter((m) => m.dedupeKey?.endsWith(":received"));

  it("the buyer says 'I got it': the review opens, the team hears once, the status stays the shop's", async () => {
    const o = await ready(bole);
    expect(await orderOf(bole, o.publicId)).toMatchObject({
      canReview: false,
      canSayReceived: true,
      received: false,
    });
    expect((await received(bole, o.publicId)).status).toBe(200);
    expect(await orderOf(bole, o.publicId)).toMatchObject({
      canReview: true,
      canSayReceived: false,
      received: true,
      status: "ready_for_pickup",
    });
    expect((await received(bole, o.publicId)).status).toBe(200); // a second tap changes nothing
    const notes = await staffNotes();
    expect(notes.map((n) => n.chatId).sort()).toEqual([owner.id, manager.id].sort());
    expect(String(notes[0]!.payload.text)).toContain(`order #${o.number}`);
    expect((await review(bole, o.publicId, buyer, { rating: 2, body: "Slow" })).status).toBe(201);
  });

  it("can't be said before the shop confirms, on a cancelled order, or by someone else", async () => {
    const fresh = await placeOrder(bole.shop, bole.shopId, buyer, {
      items: [{ variantId: bole.variants[0]!, qty: 1, priceSantim: await priceOf(bole) }],
      fulfilment: "pickup",
    });
    expect((await received(bole, fresh.publicId)).status).toBe(409);
    // Confirmed but not yet on its way: too early, so a tap can't switch off the refusal count.
    const o = await confirmed(bole);
    expect((await orderOf(bole, o.publicId)).canSayReceived).toBe(false);
    expect((await received(bole, o.publicId)).status).toBe(409);
    expect((await received(bole, o.publicId, owner2)).status).toBe(404);
    await changeStatus(
      bole.shop,
      bole.shopId,
      o.id,
      "cancelled",
      { kind: "staff" },
      { reason: "out_of_stock" },
    );
    expect((await received(bole, o.publicId)).status).toBe(409);
    expect(await staffNotes()).toEqual([]);
  });

  it("a shop that never finishes an order can't dodge the review: it opens after 7 days", async () => {
    const o = await confirmed(bole);
    expect((await review(bole, o.publicId, buyer, { rating: 1 })).status).toBe(409);
    await db
      .update(orders)
      .set({ confirmedAt: new Date(Date.now() - 7 * 86_400_000 - 60_000) })
      .where(eq(orders.id, o.id));
    expect((await orderOf(bole, o.publicId)).canReview).toBe(true);
    expect((await review(bole, o.publicId, buyer, { rating: 1, body: "Never came" })).status).toBe(201);
  });

  it("a refusal after the buyer said they got it still counts; staff see the dispute; the review stays open", async () => {
    let last = { id: 0, number: 0, publicId: "" };
    // Three times over: three refusals block the buyer at this shop, "I got it" or not.
    for (let i = 0; i < 3; i++) {
      const o = await ready(bole);
      expect((await received(bole, o.publicId)).status).toBe(200);
      await changeStatus(
        bole.shop,
        bole.shopId,
        o.id,
        "cancelled",
        { kind: "staff" },
        { reason: i === 1 ? "no_answer" : "buyer_refused" },
      );
      last = o;
    }
    const blocks = await db.select().from(buyerBlocks);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.shopId).toBe(bole.shopId);
    // The shop's own order page and the admin pages show the buyer's claim beside the refusal.
    const staff = await json<{ cancelReason: string; buyerSaidReceivedAt: string | null }>(
      await call(`/v1/manage/${bole.shop.code}/orders/${last.number}`, as(owner)),
    );
    expect(staff.cancelReason).toBe("buyer_refused");
    expect(staff.buyerSaidReceivedAt).not.toBeNull();
    const adminView = await json<{ buyerSaidReceivedAt: string | null }>(
      await call(`/v1/admin/orders/${last.id}`, as(admin)),
    );
    expect(adminView.buyerSaidReceivedAt).not.toBeNull();
    const buyerPage = await json<{ numbers: { refused: number; disputed: number } }>(
      await call(`/v1/admin/buyers/${buyer.id}`, as(admin)),
    );
    expect(buyerPage.numbers).toMatchObject({ refused: 3, disputed: 3 });
    // The buyer can still tell their side.
    expect((await orderOf(bole, last.publicId)).canReview).toBe(true);
    expect(
      (await review(bole, last.publicId, buyer, { rating: 1, body: "They cancelled after I got it" })).status,
    ).toBe(201);
  });

  it("someone removed from the shop's team still can't review it", async () => {
    const o = await ready(bole, manager);
    await removeMember(bole.shopId, owner.id, manager.id);
    expect((await received(bole, o.publicId, manager)).status).toBe(200);
    expect((await review(bole, o.publicId, manager, { rating: 5, body: "Best shop" })).status).toBe(403);
  });

  it("staff see hints of fake reviews; buyers and shops never do", async () => {
    const o = await ready(bole);
    expect((await received(bole, o.publicId)).status).toBe(200);
    // The order's phone is the owner's own number.
    const [b] = await db.select({ phone: orders.phone }).from(orders).where(eq(orders.id, o.id));
    await db.update(users).set({ phone: b!.phone }).where(eq(users.id, owner.id));
    await review(bole, o.publicId, buyer, { rating: 5 });
    const staff = await json<{ reviews: Array<{ flags: string[] }> }>(
      await call(`/v1/admin/shops/${bole.shopId}/reviews`, as(admin)),
    );
    expect(staff.reviews[0]!.flags).toEqual(
      expect.arrayContaining(["team_phone", "before_delivery", "new_account"]),
    );
    const shown = await json<{ reviews: Array<Record<string, unknown>> }>(
      await call("/v1/shops/bole-mobile/reviews", as(buyer)),
    );
    expect(shown.reviews[0]).not.toHaveProperty("flags");
    const team = await json<{ reviews: Array<Record<string, unknown>> }>(
      await call("/v1/manage/bole-mobile/reviews", as(owner)),
    );
    expect(team.reviews[0]).not.toHaveProperty("flags");
  });
});
