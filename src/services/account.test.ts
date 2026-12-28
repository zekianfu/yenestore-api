import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  applications,
  auditLog,
  buyerBlocks,
  itemAlerts,
  jobs,
  orders,
  outbox,
  payments,
  platformStaff,
  reports,
  reviews,
  shopInvites,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { setShopStatus } from "./admin-shops";
import { placeOrder } from "./orders";
import { askForReview } from "./reviews";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { upsertTelegramUser, type User } from "./users";

/** Deleting an account: the person goes, the shops' records stay as "Deleted user". */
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
const remove = (who: User, body: unknown = { confirm: "delete" }) =>
  call("/v1/me", who, { method: "DELETE", body: JSON.stringify(body) });

let owner: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, buyer] = await Promise.all([makeUser({ name: "Owner" }), makeUser({ name: "Hana Tesfaye" })]);
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
});

const order = async (who: User) => {
  const res = await call(`/v1/shops/bole-mobile/orders`, who, {
    method: "POST",
    body: JSON.stringify({
      items: [{ variantId: s.variants[0], qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "delivery",
      zoneId: s.zoneId,
      address: "Bole, Atlas building, 3rd floor",
      note: "Call me at the gate",
      deliveryFeeSantim: 10_000,
      saveAddress: true,
    }),
  });
  expect(res.status).toBe(201);
  const [o] = await db.select().from(orders).where(eq(orders.publicId, res.body.publicId));
  return o!;
};
const finish = (id: number) =>
  db.update(orders).set({ status: "delivered", deliveredAt: new Date() }).where(eq(orders.id, id));
const me = async (who: User) => (await db.select().from(users).where(eq(users.id, who.id)))[0]!;

describe("deleting an account", () => {
  it("wipes the person and keeps the shop's records as Deleted user", async () => {
    const o = await order(buyer);
    await finish(o.id);
    await db
      .insert(reviews)
      .values({ shopId: s.shopId, orderId: o.id, buyerId: buyer.id, rating: 5, body: "Great" });
    await db.insert(itemAlerts).values({
      userId: buyer.id,
      label: "iPhone",
      words: "iphone",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await db
      .insert(applications)
      .values({ userId: buyer.id, status: "draft", shopName: "Hana shop", phone: buyer.phone });
    await db
      .insert(outbox)
      .values({ chatId: buyer.id, method: "sendMessage", payload: { text: "Hello Hana" } });
    await db.insert(buyerBlocks).values({ shopId: s.shopId, userId: buyer.id, reason: "refused" });
    await call("/v1/shops/bole-mobile/reports", buyer, {
      method: "POST",
      body: JSON.stringify({ reason: "other" }),
    });

    expect((await remove(buyer, {})).status).toBe(422); // Must say it.
    const res = await remove(buyer);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });

    const u = await me(buyer);
    expect(u).toMatchObject({
      firstName: "Deleted user",
      lastName: null,
      username: null,
      phone: null,
      phoneVerifiedAt: null,
      savedAddress: null,
      language: null,
      canMessage: false,
    });
    expect(u.forgottenAt).not.toBeNull();
    const [kept] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(kept).toMatchObject({
      buyerName: "Deleted user",
      phone: "",
      address: null,
      lat: null,
      lng: null,
      note: null,
    });
    expect(kept!.totalSantim).toBe(o.totalSantim); // The books don't change.
    expect(await db.select().from(itemAlerts)).toHaveLength(0);
    expect(await db.select().from(applications)).toHaveLength(0);
    const msgs = await db.select().from(outbox).where(eq(outbox.chatId, buyer.id));
    expect(msgs.every((m) => m.status !== "pending" && m.payload.text === "(removed)")).toBe(true);
    // Messages to the shop about their order are cleared too.
    const toShop = await db.select().from(outbox).where(eq(outbox.chatId, owner.id));
    expect(toShop.length).toBeGreaterThan(0);
    expect(toShop.every((m) => !JSON.stringify(m.payload).includes("Atlas"))).toBe(true);
    // Kept on purpose: the block and the report.
    expect(await db.select().from(buyerBlocks)).toHaveLength(1);
    expect(await db.select().from(reports)).toHaveLength(1);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "account.delete"))).length).toBe(1);

    // The shop's pages and the public reviews show "Deleted user".
    const reviewsPage = await call("/v1/shops/bole-mobile/reviews", owner);
    expect(reviewsPage.body.reviews[0].name).toBe("Deleted user");
  });

  it("someone who comes back starts fresh: old orders and reviews aren't theirs", async () => {
    const o = await order(buyer);
    await finish(o.id);
    await db.insert(reviews).values({ shopId: s.shopId, orderId: o.id, buyerId: buyer.id, rating: 4 });
    // Before: it is theirs.
    expect((await call("/v1/market/orders", buyer)).body.orders).toHaveLength(1);
    expect((await call(`/v1/shops/bole-mobile/orders/${o.publicId}`, buyer)).status).toBe(200);
    expect((await remove(buyer)).status).toBe(200);

    const back = await upsertTelegramUser({ id: buyer.id, first_name: "Hana", allows_write_to_pm: true });
    expect(back.firstName).toBe("Hana");
    expect((await call("/v1/market/orders", back)).body.orders).toHaveLength(0);
    expect((await call(`/v1/shops/bole-mobile/orders/${o.publicId}`, back)).status).toBe(404);
    expect((await call("/v1/shops/bole-mobile/reviews", owner)).body.reviews[0].name).toBe("Deleted user");
    // Can't review the old order either.
    const rate = await call(`/v1/shops/bole-mobile/orders/${o.publicId}/review`, back, {
      method: "POST",
      body: JSON.stringify({ rating: 1 }),
    });
    expect(rate.status).toBe(404);
  });

  it("is refused for shop owners, Yene Store staff, and while an order is in progress", async () => {
    expect((await remove(owner)).status).toBe(409);
    const staff = await makeUser();
    await db.insert(platformStaff).values({ userId: staff.id, role: "support" });
    expect((await remove(staff)).status).toBe(409);
    await order(buyer);
    const res = await remove(buyer);
    expect(res.status).toBe(409);
    expect((await me(buyer)).firstName).toBe("Hana Tesfaye"); // Nothing changed.
  });

  it("takes a manager off the team", async () => {
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
    expect((await remove(manager)).status).toBe(200);
    expect(await db.select().from(shopMembers).where(eq(shopMembers.userId, manager.id))).toHaveLength(0);
  });

  it("keeps a paid shop request as a wiped record, and refuses while money is unsettled", async () => {
    const [app1] = await db
      .insert(applications)
      .values({
        userId: buyer.id,
        status: "declined",
        shopName: "Hana shop",
        phone: buyer.phone,
        tin: "0012345678",
      })
      .returning();
    const pay = async (status: "waiting" | "to_refund" | "rejected") =>
      (
        await db
          .insert(payments)
          .values({
            kind: "opening",
            applicationId: app1!.id,
            amountSantim: 50_000,
            method: "telebirr",
            reference: `TX${status}`,
            receiptKey: `pay/${status}.webp`,
            status,
            submittedBy: buyer.id,
          })
          .returning()
      )[0]!;
    const waiting = await pay("waiting");
    expect((await remove(buyer)).status).toBe(409);
    await db.update(payments).set({ status: "to_refund" }).where(eq(payments.id, waiting.id));
    expect((await remove(buyer)).status).toBe(409);
    await db.update(payments).set({ status: "refunded" }).where(eq(payments.id, waiting.id));
    await pay("rejected");

    expect((await remove(buyer)).status).toBe(200);
    const [kept] = await db.select().from(applications).where(eq(applications.id, app1!.id));
    expect(kept).toMatchObject({ status: "declined", phone: null, tin: null, proofKey: null });
    const left = await db.select().from(payments).where(eq(payments.applicationId, app1!.id));
    expect(left).toHaveLength(2); // The money record stays for the books.
    expect(left.every((p) => p.receiptKey === null)).toBe(true);
  });

  it("is refused while a shop request is being reviewed", async () => {
    await db
      .insert(applications)
      .values({ userId: buyer.id, status: "submitted", shopName: "Hana shop", phone: buyer.phone });
    expect((await remove(buyer)).status).toBe(409);
  });

  it("lets the owner of a closed shop delete, once its orders are done, and takes away their access", async () => {
    const o = await order(buyer);
    await db.update(shops).set({ status: "closed", statusBy: "platform" }).where(eq(shops.id, s.shopId));
    expect((await remove(owner)).status).toBe(409); // The shop still has an order in progress.
    await finish(o.id);
    expect((await remove(owner)).status).toBe(200);
    expect(await db.select().from(shopMembers).where(eq(shopMembers.userId, owner.id))).toHaveLength(0);
    const back = await upsertTelegramUser({ id: owner.id, first_name: "Owner", allows_write_to_pm: true });
    expect((await call(`/v1/manage/bole-mobile/orders`, back)).status).toBe(403);
    // Nobody can reopen a shop with no owner.
    const admin = await makeUser();
    await expect(setShopStatus(s.shopId, admin.id, "reopen", null)).rejects.toMatchObject({ status: 409 });
  });

  it("keeps a declined request as a wiped record, so the 30-day wait still holds when switched on", async () => {
    const admin = await makeUser();
    const { clearSwitchCache, setSwitch } = await import("./switches");
    clearSwitchCache();
    await setSwitch(admin.id, "signup_reapply_wait", true, null);
    await db.insert(applications).values({
      userId: buyer.id,
      status: "declined",
      shopName: "Hana shop",
      phone: buyer.phone,
      decidedAt: new Date(),
      decisionNote: "Licence photo unreadable",
    });
    expect((await remove(buyer)).status).toBe(200);
    const [kept] = await db.select().from(applications).where(eq(applications.userId, buyer.id));
    expect(kept).toMatchObject({ status: "declined", phone: null });
    const back = await upsertTelegramUser({ id: buyer.id, first_name: "Hana", allows_write_to_pm: true });
    const again = await call("/v1/apply", back, { method: "PUT", body: JSON.stringify({ shopName: "New" }) });
    expect(again.status).toBe(409);
    expect(again.body.error.fields.reapplyAfter).toBeTruthy();
  });

  it("wipes an approved request's personal papers but keeps the shop's photo, and hides it from them", async () => {
    await db.update(shops).set({ status: "closed", statusBy: "platform" }).where(eq(shops.id, s.shopId));
    await db.insert(applications).values({
      userId: owner.id,
      status: "approved",
      shopName: "Bole Mobile",
      phone: owner.phone,
      proof: "id",
      proofKey: "a/1/proof/x.webp",
      shopPhotoKey: "a/1/shop/x.webp",
      feeReceiptKey: "a/1/fee/x.webp",
      decidedAt: new Date(),
    });
    expect((await remove(owner)).status).toBe(200);
    const [kept] = await db.select().from(applications).where(eq(applications.userId, owner.id));
    expect(kept).toMatchObject({
      status: "approved",
      phone: null,
      proofKey: null,
      feeReceiptKey: null,
      shopPhotoKey: "a/1/shop/x.webp",
    });
    const back = await upsertTelegramUser({ id: owner.id, first_name: "Owner", allows_write_to_pm: true });
    const mine = await call("/v1/apply", back);
    expect(mine.status).toBe(200);
    expect(mine.body.application).toBeNull(); // The old approved request is the closed shop's, not theirs.
  });

  it("clears the checkout key and team-join messages about them", async () => {
    const o = await order(buyer);
    await db.update(orders).set({ clientKey: "ck-123" }).where(eq(orders.id, o.id));
    await finish(o.id);
    const [inv] = await db
      .insert(shopInvites)
      .values({
        shopId: s.shopId,
        tokenHash: "x".repeat(64),
        role: "staff",
        createdBy: owner.id,
        expiresAt: new Date(Date.now() + 86_400_000),
        usedAt: new Date(),
        usedBy: buyer.id,
      })
      .returning();
    await db.insert(outbox).values({
      chatId: owner.id,
      method: "sendMessage",
      payload: { text: "Hana Tesfaye joined Bole Mobile" },
      dedupeKey: `invite${inv!.id}:joined:${owner.id}`,
      status: "sent",
    });
    expect((await remove(buyer)).status).toBe(200);
    const [kept] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(kept!.clientKey).toBeNull();
    const [joined] = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `invite${inv!.id}:joined:${owner.id}`));
    expect(joined!.payload).toEqual({ text: "(removed)" });
  });

  it("stops messages and the review ask about their orders", async () => {
    const o = await order(buyer);
    await finish(o.id);
    await db.insert(jobs).values({
      kind: "review.ask",
      runAt: new Date(Date.now() + 86_400_000),
      payload: { shopId: s.shopId, orderId: o.id },
      dedupeKey: `o${o.id}:review_ask`,
    });
    await db.insert(outbox).values({
      chatId: owner.id,
      method: "sendMessage",
      payload: { text: "Order #1 for Hana, Atlas building" },
      dedupeKey: `o${o.id}:staff:${owner.id}:test`,
    });
    expect((await remove(buyer)).status).toBe(200);
    const [staffMsg] = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `o${o.id}:staff:${owner.id}:test`));
    expect(staffMsg).toMatchObject({ status: "dead", payload: { text: "(removed)" } });
    const [job] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.dedupeKey, `o${o.id}:review_ask`));
    expect(job!.status).toBe("done");
    // Even if the ask runs anyway, nothing is sent about an order from before the deletion.
    const before = (await db.select().from(outbox)).length;
    await askForReview(s.shopId, o.id);
    expect((await db.select().from(outbox)).length).toBe(before);
  });

  it("a checkout that started before the deletion is refused", async () => {
    const stale = buyer; // Read at sign-in, before the deletion.
    expect((await remove(buyer)).status).toBe(200);
    await expect(
      placeOrder(s.shop, s.shopId, stale, {
        items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
        fulfilment: "pickup",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await db.select().from(orders)).toHaveLength(0);
  });
});
