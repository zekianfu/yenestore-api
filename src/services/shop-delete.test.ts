import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  ads,
  auditLog,
  orders,
  outbox,
  payments,
  platformStaff,
  products,
  reports,
  shopCodes,
  shopMembers,
  shops,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder } from "./orders";
import { onOrWasOnTeam } from "./own-shop";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const del = (shopId: number, user: User, confirmName: string, note = "Sold fake phones to many buyers.") =>
  call(`/v1/admin/shops/${shopId}/delete`, user, {
    method: "POST",
    body: JSON.stringify({ confirmName, note }),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();
const textsTo = async (chatId: number) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, chatId))).map((m) => String(m.payload.text ?? ""));

let admin: User, reviewer: User, support: User, owner: User, buyer: User;
let A: TestShop;

beforeEach(async () => {
  await resetDb();
  [admin, reviewer, support, owner, buyer] = await Promise.all([
    makeUser({ name: "Zeki" }),
    makeUser(),
    makeUser(),
    makeUser({ name: "Kidus" }),
    makeUser(),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
  A = await makeShop(
    "bole-mobile",
    owner!,
    [
      { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
      { name: "Galaxy A54", priceSantim: 3_000_000, stock: 2 },
    ],
    { name: "Bole Mobile", phone: "+251911223344", openedAt: new Date() },
  );
});

const order = (who: User, variant = A.variants[0]!) =>
  placeOrder(A.shop, A.shopId, who, {
    items: [{ variantId: variant, qty: 1, priceSantim: variant === A.variants[0] ? 6_500_000 : 3_000_000 }],
    fulfilment: "pickup",
  });

describe("deleting a shop", () => {
  it("is for the super admin only, with the shop's name typed and a reason", async () => {
    for (const u of [reviewer, support, owner])
      expect((await del(A.shopId, u, "Bole Mobile")).status).toBe(403);
    expect((await del(A.shopId, admin, "Bole")).status).toBe(422);
    expect((await del(A.shopId, admin, "Bole Mobile", "bad")).status).toBe(422);
    expect((await del(999999, admin, "Bole Mobile")).status).toBe(404);
    const [s] = await db.select().from(shops).where(eq(shops.id, A.shopId));
    expect(s!.deletedAt).toBeNull();
    expect(s!.name).toBe("Bole Mobile");
  });

  it("cancels orders in progress, tells buyers and the owner, wipes the shop and frees its link", async () => {
    const waiting = await order(buyer);
    const confirmed = await order(buyer, A.variants[1]!);
    await changeStatus(A.shop, A.shopId, confirmed.id, "confirmed", { kind: "staff", userId: owner.id });
    const delivered = await order(admin);
    for (const to of ["confirmed", "ready_for_pickup", "delivered"] as const)
      await changeStatus(A.shop, A.shopId, delivered.id, to, { kind: "staff", userId: owner.id });
    expect((await stockOf(A.variants[1]!)).onHand).toBe(1);

    // Typed loosely: case and spaces don't matter.
    const res = await del(A.shopId, admin, "  bole   MOBILE ");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.ordersCancelled).toBe(2);
    expect(body.shop.deletedAt).not.toBeNull();
    expect(body.shop.canChange).toBe(false);
    expect(body.shop.canDelete).toBe(false);
    expect(body.shop.link).toBeNull();

    const rows = await db.select().from(orders).where(eq(orders.shopId, A.shopId));
    const by = (id: number) => rows.find((r) => r.id === id)!;
    expect(by(waiting.id).status).toBe("cancelled");
    expect(by(waiting.id).cancelReason).toBe("shop_deleted");
    expect(by(confirmed.id).status).toBe("cancelled");
    expect(by(delivered.id).status).toBe("delivered");
    // Stock taken by the confirmed order came back.
    expect((await stockOf(A.variants[1]!)).onHand).toBe(2);

    expect((await textsTo(buyer.id)).filter((t) => t.includes("left Yene Store"))).toHaveLength(2);
    // Their "View order" button opens the order under the code the shop keeps.
    const payloads = (await db.select().from(outbox).where(eq(outbox.chatId, buyer.id))).map((m) =>
      JSON.stringify(m.payload),
    );
    const cancelled = payloads.filter((x) => x.includes("left Yene Store"));
    expect(cancelled.every((x) => x.includes(`startapp=deleted-${A.shopId}_o`))).toBe(true);
    expect(cancelled.some((x) => x.includes("startapp=bole-mobile"))).toBe(false);
    const ownerTexts = await textsTo(owner.id);
    expect(
      ownerTexts.some((t) => t.includes("deleted your shop Bole Mobile") && t.includes("Sold fake phones")),
    ).toBe(true);

    const [s] = await db.select().from(shops).where(eq(shops.id, A.shopId));
    expect(s!.name).toBe("Deleted shop");
    expect(s!.code).toBe(`deleted-${A.shopId}`);
    expect(s!.status).toBe("closed");
    expect(s!.phone).toBeNull();
    expect(s!.searchListed).toBe(false);
    expect(await db.select().from(shopMembers).where(eq(shopMembers.shopId, A.shopId))).toHaveLength(0);
    // Only its new code is left (for buyers' past orders); old links are free.
    expect(
      (await db.select().from(shopCodes).where(eq(shopCodes.shopId, A.shopId))).map((r) => r.code),
    ).toEqual([`deleted-${A.shopId}`]);
    const left = await db.select().from(products).where(eq(products.shopId, A.shopId));
    expect(left.every((p) => p.deletedAt !== null && p.status === "hidden")).toBe(true);

    const [log] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.shopId, A.shopId), eq(auditLog.action, "platform.shop_delete")));
    expect(log!.data).toMatchObject({
      name: "Bole Mobile",
      code: "bole-mobile",
      ordersCancelled: 2,
      team: [{ userId: owner.id, role: "owner" }],
    });

    // A delivered order of a deleted shop can't be reviewed.
    const done = await json(call(`/v1/shops/deleted-${A.shopId}/orders/${delivered.publicId}`, admin));
    expect(done.canReview).toBe(false);
    const review = await call(`/v1/shops/deleted-${A.shopId}/orders/${delivered.publicId}/review`, admin, {
      method: "POST",
      body: JSON.stringify({ rating: 1 }),
    });
    expect(review.status).toBe(409);

    // The owner's team access is gone; the old link can be used by a new shop.
    expect((await call("/v1/manage/bole-mobile/orders", owner)).status).toBe(403);
    const again = await makeShop("bole-mobile", buyer, [], { name: "New Bole" });
    expect(again.shopId).not.toBe(A.shopId);

    // The buyer still sees their past order, from "Deleted shop".
    const mine = await json(call(`/v1/shops/deleted-${A.shopId}/orders/${waiting.publicId}`, buyer));
    expect(mine.status).toBe("cancelled");
  });

  it("uses another code when an old shop already took deleted-<id>", async () => {
    const other = await makeShop(`deleted-${A.shopId}`, buyer, [], { name: "Old odd code" });
    expect((await del(A.shopId, admin, "Bole Mobile")).status).toBe(200);
    const [s] = await db.select().from(shops).where(eq(shops.id, A.shopId));
    expect(s!.code).toBe(`deleted-${A.shopId}-2`);
    const [o] = await db.select().from(shops).where(eq(shops.id, other.shopId));
    expect(o!.code).toBe(`deleted-${A.shopId}`);
  });

  it("still treats the deleted shop's former owner as having worked there", async () => {
    expect((await del(A.shopId, admin, "Bole Mobile")).status).toBe(200);
    // Owners join without a team.join record; the delete's record keeps the team.
    expect(await db.transaction((tx) => onOrWasOnTeam(tx, A.shopId, owner.id))).toBe(true);
    expect(await db.transaction((tx) => onOrWasOnTeam(tx, A.shopId, buyer.id))).toBe(false);
  });

  it("can't be done by a super admin who works or worked at the shop", async () => {
    const insider = await makeUser();
    await db.insert(platformStaff).values({ userId: insider.id, role: "super_admin" });
    await db.insert(shopMembers).values({ shopId: A.shopId, userId: insider.id, role: "staff" });
    expect((await del(A.shopId, insider, "Bole Mobile")).status).toBe(403);
    expect(
      (
        await call(`/v1/admin/shops/${A.shopId}/products/${A.productPublicIds[0]}/delete`, insider, {
          method: "POST",
          body: JSON.stringify({ note: "Fake listing reported." }),
        })
      ).status,
    ).toBe(403);
    expect((await db.select().from(shops).where(eq(shops.id, A.shopId)))[0]!.deletedAt).toBeNull();
  });

  it("is hidden from lists and counts, and can't be reopened, changed or deleted again", async () => {
    expect((await del(A.shopId, admin, "Bole Mobile")).status).toBe(200);
    const list = await json(call("/v1/admin/shops", admin));
    expect(list.shops).toHaveLength(0);
    const d = await json(call("/v1/admin/dashboard", admin));
    expect(d.shops).toEqual({ setup: 0, open: 0, paused: 0, closed: 0 });
    const reopen = await call(`/v1/admin/shops/${A.shopId}/status`, admin, {
      method: "POST",
      body: JSON.stringify({ action: "reopen", note: null }),
    });
    expect(reopen.status).toBe(409);
    const billing = await call(`/v1/admin/shops/${A.shopId}/billing`, admin, {
      method: "PUT",
      body: JSON.stringify({ freeForever: true }),
    });
    expect(billing.status).toBe(409);
    expect((await del(A.shopId, admin, "Deleted shop")).status).toBe(409);
    // Its page still opens for the records.
    expect((await call(`/v1/admin/shops/${A.shopId}`, support)).status).toBe(200);
    expect((await json(call(`/v1/admin/shops/${A.shopId}/products`, admin))).products).toEqual([]);
  });

  it("stops its ads and sends receipts not yet checked to Refunds; confirmed time stays", async () => {
    const [p] = await db.select().from(products).where(eq(products.publicId, A.productPublicIds[0]!));
    const now = Date.now();
    const [running] = await db
      .insert(ads)
      .values({
        place: "listing",
        shopId: A.shopId,
        productId: p!.id,
        minutes: 7 * 24 * 60,
        priceSantim: 50_000,
        status: "approved",
        startsAt: new Date(now - 60_000),
        endsAt: new Date(now + 6 * 24 * 3600_000),
        createdBy: owner.id,
      })
      .returning();
    const [waitingAd] = await db
      .insert(ads)
      .values({
        place: "banner",
        shopId: A.shopId,
        pictureKey: "ads/test-banner.webp",
        minutes: 60,
        priceSantim: 10_000,
        status: "waiting",
        createdBy: owner.id,
      })
      .returning();
    // While the shop is live, a receipt waiting for a refund can't be closed as not received.
    const [live] = await db
      .insert(payments)
      .values({
        kind: "ad",
        shopId: A.shopId,
        adId: running!.id,
        amountSantim: 50_000,
        method: "telebirr",
        reference: "LIVE0001",
        status: "to_refund",
        submittedBy: owner.id,
      })
      .returning();
    expect(
      (
        await call(`/v1/admin/payments/${live!.id}/not-received`, admin, {
          method: "POST",
          body: JSON.stringify({ note: "No such transaction in our Telebirr." }),
        })
      ).status,
    ).toBe(409);
    const [paid] = await db
      .insert(payments)
      .values({
        kind: "ad",
        shopId: A.shopId,
        adId: running!.id,
        amountSantim: 50_000,
        method: "telebirr",
        reference: "AB12CD34",
        status: "confirmed",
        submittedBy: owner.id,
      })
      .returning();
    const [unchecked] = await db
      .insert(payments)
      .values({
        kind: "ad",
        shopId: A.shopId,
        adId: waitingAd!.id,
        amountSantim: 10_000,
        method: "telebirr",
        reference: "EF56GH78",
        submittedBy: owner.id,
      })
      .returning();

    // Ended while ads were switched off and never told: it would be owed time back, so it stops too.
    const [paused] = await db
      .insert(ads)
      .values({
        place: "listing",
        shopId: A.shopId,
        productId: p!.id,
        minutes: 60,
        priceSantim: 10_000,
        status: "approved",
        startsAt: new Date(now - 3 * 3600_000),
        endsAt: new Date(now - 2 * 3600_000),
        createdBy: owner.id,
      })
      .returning();

    const res = await json(del(A.shopId, admin, "Bole Mobile"));
    expect(res.receiptsToRefund).toBe(1);
    expect(res.adsStopped).toBe(2);
    expect((await db.select().from(ads).where(eq(ads.id, paused!.id)))[0]!.status).toBe("stopped");
    const adRows = await db.select().from(ads).where(eq(ads.shopId, A.shopId));
    expect(adRows.find((a) => a.id === running!.id)!.status).toBe("stopped");
    expect(adRows.find((a) => a.id === running!.id)!.endsAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(adRows.find((a) => a.id === waitingAd!.id)!.status).toBe("rejected");
    const pays = await db.select().from(payments).where(eq(payments.shopId, A.shopId));
    expect(pays.find((x) => x.id === paid!.id)!.status).toBe("confirmed");
    expect(pays.find((x) => x.id === unchecked!.id)!.status).toBe("to_refund");

    // Staff check the account: the money never came, so the receipt is closed and its sender told.
    const notReceived = (u: User, note = "No such transaction in our Telebirr.") =>
      call(`/v1/admin/payments/${unchecked!.id}/not-received`, u, {
        method: "POST",
        body: JSON.stringify({ note }),
      });
    expect((await notReceived(reviewer)).status).toBe(403);
    expect((await notReceived(admin, "no")).status).toBe(422);
    expect((await notReceived(admin)).status).toBe(200);
    const [closed] = await db.select().from(payments).where(eq(payments.id, unchecked!.id));
    expect(closed!.status).toBe("rejected");
    expect((await textsTo(owner.id)).some((t) => t.includes("didn't reach Yene Store"))).toBe(true);
    expect((await notReceived(admin)).status).toBe(409);
  });
});

describe("deleting one product of any shop", () => {
  const delProduct = (u: User, publicId: string, note = "Counterfeit item, reported twice.") =>
    call(`/v1/admin/shops/${A.shopId}/products/${publicId}/delete`, u, {
      method: "POST",
      body: JSON.stringify({ note }),
    });

  it("lists the shop's products for staff and lets only the super admin delete one", async () => {
    const list = await json(call(`/v1/admin/shops/${A.shopId}/products`, support));
    expect(list.products.map((p: { name: string }) => p.name).sort()).toEqual(["Galaxy A54", "iPhone 13"]);
    const id = A.productPublicIds[0]!;
    for (const u of [reviewer, support, owner]) expect((await delProduct(u, id)).status).toBe(403);
    expect((await delProduct(admin, id, "bad")).status).toBe(422);
    expect((await delProduct(admin, "ZZZZZZ")).status).toBe(404);

    const [prod] = await db.select().from(products).where(eq(products.publicId, id));
    await db
      .insert(reports)
      .values({ reporterId: buyer.id, shopId: A.shopId, productId: prod!.id, reason: "fake" });
    expect((await delProduct(admin, id)).status).toBe(200);
    const [rep] = await db.select().from(reports).where(eq(reports.productId, prod!.id));
    expect(rep!.status).toBe("closed");
    const after = await json(call(`/v1/admin/shops/${A.shopId}/products`, admin));
    expect(after.products.map((p: { name: string }) => p.name)).toEqual(["Galaxy A54"]);
    expect((await delProduct(admin, id)).status).toBe(404);
    expect((await textsTo(owner.id)).some((t) => t.includes('deleted "iPhone 13"'))).toBe(true);
    const [log] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.shopId, A.shopId), eq(auditLog.action, "platform.product_delete")));
    expect(log!.target).toBe(id);
    // Buyers can't open it any more.
    expect((await call(`/v1/shops/bole-mobile/products/${id}`, buyer)).status).toBe(404);
  });
});
