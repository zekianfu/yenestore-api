import { eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  applications,
  auditLog,
  featureSwitches,
  outbox,
  platformStaff,
  shopMembers,
  shops,
  verifyRequests,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { clearSwitchCache } from "./switches";
import type { User } from "./users";
import { nextCheck, verifySweep } from "./verify";

/** Verified badge: hard to earn but possible, staff confirm, checked every month. */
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
let reviewer: User;
let s: TestShop;
let orderNo = 0;

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  orderNo = 0;
  owner = await makeUser({ name: "Owner" });
  reviewer = await makeUser({ name: "Rev" });
  await db.insert(platformStaff).values({ userId: reviewer.id, role: "reviewer" });
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }], {
    openedAt: new Date(Date.now() - 70 * 86_400_000),
  });
});

/** Adds orders straight to the table: `n` of them, each from its own buyer unless `buyer` is given. */
async function orders(n: number, o: { status: string; reason?: string; claimed?: boolean; buyers?: User[] }) {
  for (let i = 0; i < n; i++) {
    orderNo++;
    const buyer = o.buyers ? o.buyers[i % o.buyers.length]! : await makeUser();
    await db.execute(sql`
      insert into orders (shop_id, number, public_id, buyer_id, branch_id, status, fulfilment, phone, buyer_name,
        language, subtotal_santim, total_santim, stock_state, delivered_at, cancelled_at, cancel_reason, buyer_received_at)
      values (${s.shopId}, ${orderNo}, ${`t${String(orderNo).padStart(10, "0")}`}, ${buyer.id}, ${s.branchId},
        ${o.status}, 'pickup', '+251911000000', 'B', 'en', 100000, 100000,
        ${o.status === "delivered" ? "taken" : "returned"},
        ${o.status === "delivered" ? sql`now()` : null}, ${o.status === "cancelled" ? sql`now()` : null},
        ${o.reason ?? null}, ${o.claimed ? sql`now()` : null})`);
  }
}
async function licence(proof: "licence" | "id" = "licence") {
  await db.insert(applications).values({ userId: owner.id, status: "approved", proof, shopId: s.shopId });
}
async function rating(avg: number, count: number) {
  await db
    .update(shops)
    .set({ ratingCount: count, ratingTotal: Math.round(avg * count) })
    .where(eq(shops.id, s.shopId));
}
/** Every rule met: 70 days open, 50 delivered to 30 buyers, 4.5 ★ from 20, a licence. */
async function goodShop() {
  const buyers: User[] = [];
  for (let i = 0; i < 30; i++) buyers.push(await makeUser());
  await orders(50, { status: "delivered", buyers });
  await rating(4.5, 20);
  await licence();
}
const view = () => call("/v1/manage/bole-mobile/verify", owner);
const badgeMessages = async () =>
  (
    await db
      .select()
      .from(outbox)
      .where(like(outbox.dedupeKey, `verify${s.shopId}:%`))
  ).map((m) => ({
    chatId: m.chatId,
    text: String((m.payload as { text?: string }).text),
  }));
const ruleOf = (body: Loose, key: string) => body.progress.rules.find((r: Loose) => r.key === key);

async function applyAndApprove() {
  expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
  const [req] = await db.select().from(verifyRequests);
  expect((await post(`/v1/admin/verify/${req!.id}/approve`, reviewer)).status).toBe(200);
  return req!.id;
}

describe("earning the badge", () => {
  it("a new shop sees how far it is and can't apply", async () => {
    const r = await view();
    expect(r.status).toBe(200);
    expect(r.body.canApply).toBe(false);
    expect(ruleOf(r.body, "days")).toMatchObject({ met: true, value: 70, target: 60 });
    expect(ruleOf(r.body, "delivered")).toMatchObject({ met: false, value: 0, target: 50 });
    expect(ruleOf(r.body, "licence")).toMatchObject({ met: false, proof: null });
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(409);
  });

  it("50 orders from 29 buyers isn't enough: buyers must be different people", async () => {
    const buyers: User[] = [];
    for (let i = 0; i < 29; i++) buyers.push(await makeUser());
    await orders(50, { status: "delivered", buyers });
    await rating(4.5, 20);
    await licence();
    const r = await view();
    expect(ruleOf(r.body, "buyers")).toMatchObject({ met: false, value: 29 });
    expect(r.body.canApply).toBe(false);
  });

  it("a home seller who signed up with only an ID can't be verified", async () => {
    const buyers: User[] = [];
    for (let i = 0; i < 30; i++) buyers.push(await makeUser());
    await orders(50, { status: "delivered", buyers });
    await rating(4.5, 20);
    await licence("id");
    const r = await view();
    expect(ruleOf(r.body, "licence")).toMatchObject({ met: false, proof: "id" });
    expect(r.body.canApply).toBe(false);
  });

  it("4.3 ★ needs 20 reviews; cancels under 10% and at most 2 disputes in 90 days", async () => {
    await goodShop();
    await rating(4.8, 19);
    expect(ruleOf((await view()).body, "rating")).toMatchObject({ met: false, count: 19, needCount: 20 });
    await rating(4.2, 25);
    expect(ruleOf((await view()).body, "rating").met).toBe(false);
    // 85 stars from 20 reviews is 4.25: not 4.3, even though it would round to it.
    await db.update(shops).set({ ratingCount: 20, ratingTotal: 85 }).where(eq(shops.id, s.shopId));
    expect(ruleOf((await view()).body, "rating")).toMatchObject({ met: false, value: 4.2 });
    await rating(4.3, 20);
    expect(ruleOf((await view()).body, "rating").met).toBe(true);

    // 5 shop cancels of 55 orders = 9.09%: under 10%. A 6th (6 of 56 = 10.7%) is not.
    await orders(5, { status: "cancelled", reason: "out_of_stock" });
    expect(ruleOf((await view()).body, "cancels")).toMatchObject({ met: true, value: 9 });
    await orders(1, { status: "cancelled", reason: "not_confirmed" });
    expect(ruleOf((await view()).body, "cancels").met).toBe(false);
    // A buyer's own cancel isn't the shop's fault.
    await db.execute(
      sql`update orders set cancel_reason = 'buyer_cancelled' where shop_id = ${s.shopId} and cancel_reason = 'not_confirmed'`,
    );
    expect(ruleOf((await view()).body, "cancels").met).toBe(true);

    // A refusal counts as a dispute only when the buyer had said they got the order.
    await orders(3, { status: "cancelled", reason: "buyer_refused" });
    expect(ruleOf((await view()).body, "disputes")).toMatchObject({ met: true, value: 0 });
    await orders(3, { status: "cancelled", reason: "no_answer", claimed: true });
    expect(ruleOf((await view()).body, "disputes")).toMatchObject({ met: false, value: 3, target: 2 });
  });

  it("orders from the shop's own team, now or before, don't count as sales or buyers", async () => {
    const buyers: User[] = [];
    for (let i = 0; i < 30; i++) buyers.push(await makeUser());
    await orders(49, { status: "delivered", buyers });
    await rating(4.5, 20);
    await licence();
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
    const former = await makeUser();
    await db.execute(
      sql`insert into audit_log (shop_id, actor_user_id, action) values (${s.shopId}, ${former.id}, 'team.join')`,
    );
    // Someone the shop removed from its team (the record names them as the target).
    const removed = await makeUser();
    await db.execute(
      sql`insert into audit_log (shop_id, actor_user_id, action, target) values (${s.shopId}, ${owner.id}, 'team.remove', ${`user:${removed.id}`})`,
    );
    await orders(1, { status: "delivered", buyers: [manager] });
    await orders(1, { status: "delivered", buyers: [former] });
    await orders(1, { status: "delivered", buyers: [owner] });
    await orders(1, { status: "delivered", buyers: [removed] });
    expect(ruleOf((await view()).body, "delivered")).toMatchObject({ met: false, value: 49 });
    expect(ruleOf((await view()).body, "buyers")).toMatchObject({ value: 30 });
    await orders(1, { status: "delivered" });
    expect(ruleOf((await view()).body, "delivered")).toMatchObject({ met: true, value: 50 });
    // 6 shop cancels of 56 real orders is 10.7%: the team's own orders don't water it down.
    await orders(6, { status: "cancelled", reason: "out_of_stock" });
    await orders(12, { status: "delivered", buyers: [manager] });
    expect(ruleOf((await view()).body, "cancels").met).toBe(false);
  });

  it("a Yene Store close drops a waiting request, says closed, and leaves no 30-day wait", async () => {
    await goodShop();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    const boss = await makeUser();
    await db.insert(platformStaff).values({ userId: boss.id, role: "super_admin" });
    expect(
      (await post(`/v1/admin/shops/${s.shopId}/status`, boss, { action: "close", note: "Fraud reports" }))
        .status,
    ).toBe(200);
    const [req] = await db.select().from(verifyRequests);
    expect(req).toMatchObject({ status: "declined", decidedBy: null });
    expect((await badgeMessages()).some((m) => m.text.includes("because Yene Store closed the shop"))).toBe(
      true,
    );
    const body = (await view()).body;
    expect(body.pending).toBeNull();
    expect(new Date(body.declined.againAt).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("a Yene Store pause in the last 90 days blocks applying", async () => {
    await goodShop();
    expect((await view()).body.canApply).toBe(true);
    await db.execute(
      sql`insert into audit_log (shop_id, action, created_at) values (${s.shopId}, 'platform.shop_pause', now() - interval '80 days')`,
    );
    expect(ruleOf((await view()).body, "pause").met).toBe(false);
    await db.execute(
      sql`update audit_log set created_at = now() - interval '91 days' where shop_id = ${s.shopId}`,
    );
    expect(ruleOf((await view()).body, "pause").met).toBe(true);
  });

  it("only the owner applies, once; staff approve and buyers see the seal", async () => {
    await goodShop();
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
    expect((await call("/v1/manage/bole-mobile/verify", manager)).body.canApply).toBe(false);
    expect((await post("/v1/manage/bole-mobile/verify", manager)).status).toBe(403);

    const applied = await post("/v1/manage/bole-mobile/verify", owner);
    expect(applied.status).toBe(200);
    expect(applied.body.pending).not.toBeNull();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(409);

    const support = await makeUser();
    await db.insert(platformStaff).values({ userId: support.id, role: "support" });
    const [req] = await db.select().from(verifyRequests);
    expect((await post(`/v1/admin/verify/${req!.id}/approve`, support)).status).toBe(403);
    expect((await call("/v1/admin/dashboard", reviewer)).body.badgeRequests).toBe(1);

    const detail = await call(`/v1/admin/verify/${req!.id}`, reviewer);
    expect(detail.body.now.allMet).toBe(true);
    expect((await post(`/v1/admin/verify/${req!.id}/approve`, reviewer)).status).toBe(200);

    const buyer = await makeUser();
    expect((await call("/v1/shops/bole-mobile", buyer)).body.shop.verified).toBe(true);
    const msgs = await badgeMessages();
    expect(msgs.map((m) => m.text)).toEqual([
      "✅ bole-mobile is now verified. Buyers see the blue seal beside your name.",
    ]);
    expect(msgs[0]!.chatId).toBe(owner.id);
    expect((await view()).body.verifiedAt).not.toBeNull();
  });

  it("staff who work or worked for the shop can't decide its badge", async () => {
    await goodShop();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    const [req] = await db.select().from(verifyRequests);
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: reviewer.id, role: "staff" });
    expect((await post(`/v1/admin/verify/${req!.id}/approve`, reviewer)).status).toBe(403);
    expect(
      (await post(`/v1/admin/verify/${req!.id}/decline`, reviewer, { note: "Many complaints from buyers." }))
        .status,
    ).toBe(403);
    // Removed from the team: still not theirs to decide.
    await db.delete(shopMembers).where(eq(shopMembers.userId, reviewer.id));
    await db
      .insert(auditLog)
      .values({
        shopId: s.shopId,
        actorUserId: owner.id,
        action: "team.remove",
        target: `user:${reviewer.id}`,
      });
    expect((await post(`/v1/admin/verify/${req!.id}/approve`, reviewer)).status).toBe(403);
  });

  it("staff can't approve a shop that slipped below a rule after applying", async () => {
    await goodShop();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    await rating(3.9, 30);
    const [req] = await db.select().from(verifyRequests);
    expect((await post(`/v1/admin/verify/${req!.id}/approve`, reviewer)).status).toBe(409);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.verifiedAt).toBeNull();
  });

  it("a decline gives the reason and a 30-day wait", async () => {
    await goodShop();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    const [req] = await db.select().from(verifyRequests);
    expect(
      (await post(`/v1/admin/verify/${req!.id}/decline`, reviewer, { note: "Many complaints from buyers." }))
        .status,
    ).toBe(200);
    const [msg] = await badgeMessages();
    expect(msg!.text).toContain("wasn't approved: Many complaints from buyers.");
    const v = await view();
    expect(v.body.declined.note).toBe("Many complaints from buyers.");
    expect(v.body.canApply).toBe(false);
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(409);
    await db.update(verifyRequests).set({ decidedAt: new Date(Date.now() - 31 * 86_400_000) });
    expect((await view()).body.canApply).toBe(true);
  });
});

describe("losing the badge", () => {
  it("a Yene Store pause removes it at once", async () => {
    await goodShop();
    await applyAndApprove();
    const boss = await makeUser();
    await db.insert(platformStaff).values({ userId: boss.id, role: "super_admin" });
    expect(
      (
        await post(`/v1/admin/shops/${s.shopId}/status`, boss, {
          action: "pause",
          note: "Checking complaints",
        })
      ).status,
    ).toBe(200);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.verifiedAt).toBeNull();
    expect((await badgeMessages()).some((m) => m.text.includes("because Yene Store paused the shop"))).toBe(
      true,
    );
  });

  it("staff can remove it with a reason", async () => {
    await goodShop();
    await applyAndApprove();
    const r = await post(`/v1/admin/shops/${s.shopId}/badge/remove`, reviewer, {
      note: "Selling copies as originals.",
    });
    expect(r.status).toBe(200);
    expect(r.body.verifiedAt).toBeNull();
    expect(
      (await badgeMessages()).some((m) =>
        m.text.includes("removed the verified badge from bole-mobile: Selling copies"),
      ),
    ).toBe(true);
    expect(
      (await post(`/v1/admin/shops/${s.shopId}/badge/remove`, reviewer, { note: "Again please." })).status,
    ).toBe(409);
  });

  it("the monthly check warns first, removes a month later, and clears a warning when fixed", async () => {
    await goodShop();
    await applyAndApprove();
    const feb8am = new Date("2027-02-01T05:00:00Z"); // 08:00 in Addis: too early.
    const feb = new Date("2027-02-01T07:00:00Z");
    const mar = new Date("2027-03-01T07:00:00Z");
    const apr = new Date("2027-04-01T07:00:00Z");
    expect(await verifySweep(() => false, feb8am)).toBeNull();
    expect(await verifySweep(() => false, feb)).toEqual({ checked: 1, warned: 0, removed: 0 });
    expect(await verifySweep(() => false, feb)).toEqual({ checked: 0, warned: 0, removed: 0 });

    await rating(4.0, 25);
    expect(await verifySweep(() => false, mar)).toEqual({ checked: 1, warned: 1, removed: 0 });
    let [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.verifiedAt).not.toBeNull();
    const warn = (await badgeMessages()).find((m) => m.text.startsWith("⚠️"));
    expect(warn!.text).toBe(
      "⚠️ Monthly check for bole-mobile: your rating is 4.0 ★, under 4.3. Bring it back up by 1 Apr 2027 to keep the badge.",
    );
    expect((await view()).body.keepBy).toBe(nextCheck(mar).toISOString());

    expect(await verifySweep(() => false, apr)).toEqual({ checked: 1, warned: 0, removed: 1 });
    [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.verifiedAt).toBeNull();
    expect(
      (await badgeMessages()).some((m) =>
        m.text.startsWith("The verified badge was removed from bole-mobile: your rating is 4.0"),
      ),
    ).toBe(true);
  });

  it("a shop that fixes it within the month keeps the badge", async () => {
    await goodShop();
    await applyAndApprove();
    await rating(4.0, 25);
    await verifySweep(() => false, new Date("2027-03-01T07:00:00Z"));
    await rating(4.6, 40);
    expect(await verifySweep(() => false, new Date("2027-04-01T07:00:00Z"))).toEqual({
      checked: 1,
      warned: 0,
      removed: 0,
    });
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.verifiedAt).not.toBeNull();
    expect(shop!.verifyWarnedAt).toBeNull();
  });
});

describe("switch and rules", () => {
  it("with the switch off nobody can apply or be approved, the seal is hidden, and the monthly check waits", async () => {
    await goodShop();
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    await db.update(verifyRequests).set({ status: "approved" });
    await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, s.shopId));
    const buyer = await makeUser();
    expect((await call("/v1/shops/bole-mobile", buyer)).body.shop.verified).toBe(true);
    await db.update(verifyRequests).set({ status: "declined", decidedAt: new Date(0), decidedBy: null });
    await db.update(shops).set({ verifiedAt: null }).where(eq(shops.id, s.shopId));
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(200);
    const [waiting] = await db.select().from(verifyRequests).where(eq(verifyRequests.status, "pending"));
    await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, s.shopId));
    await db.insert(featureSwitches).values({ key: "verified", enabled: false });
    clearSwitchCache();
    expect((await call("/v1/shops/bole-mobile", buyer)).body.shop.verified).toBe(false);
    expect((await post(`/v1/admin/verify/${waiting!.id}/approve`, reviewer)).status).toBe(503);
    await db.delete(verifyRequests);
    await db.update(shops).set({ verifiedAt: null }).where(eq(shops.id, s.shopId));
    expect((await post("/v1/manage/bole-mobile/verify", owner)).status).toBe(503);
    expect((await view()).body.on).toBe(false);
    expect(await verifySweep(() => false, new Date("2027-02-01T07:00:00Z"))).toBeNull();
  });

  it("only a super admin changes the numbers, within limits, and they apply at once", async () => {
    const boss = await makeUser();
    await db.insert(platformStaff).values({ userId: boss.id, role: "super_admin" });
    expect((await post("/v1/admin/verify-rules", reviewer, { days: 30 }, "PUT")).status).toBe(403);
    expect((await post("/v1/admin/verify-rules", boss, { ratingTenths: 60 }, "PUT")).status).toBe(422);
    const r = await post("/v1/admin/verify-rules", boss, { delivered: 10 }, "PUT");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ delivered: 10, days: 60 });
    expect(ruleOf((await view()).body, "delivered").target).toBe(10);
  });
});
