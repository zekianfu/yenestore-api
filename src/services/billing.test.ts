import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  applications,
  auditLog,
  outbox,
  payments,
  plans,
  platformSettings,
  platformStaff,
  products,
  shopMembers,
  shops,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import {
  addMonths,
  billingSweep,
  coverage,
  getBilling,
  priceFor,
  setBilling,
  type BillingSettings,
} from "./billing";
import { createProduct, deleteProduct, manageProduct, updateProduct } from "./manage-catalogue";
import { removeMember } from "./manage-team";
import { ApiError } from "../lib/errors";
import { errorIn } from "../lib/i18n-errors";
import type { User } from "./users";

// Storage is not running in tests: pretend uploaded keys exist.
const uploaded = new Set<string>();
/** Receipts uploaded too long ago: only a "fresh" check refuses them, as storage does. */
const stale = new Set<string>();
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    paperExists: async (key: string, fresh = false) => uploaded.has(key) && !(fresh && stale.has(key)),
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
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const paper = (id: number, kind: string, n = 1) => `a/${id}/${kind}/${uuid(n)}.webp`;
const receipt = (shopId: number, n = 1) => `b/${shopId}/${uuid(n)}.webp`;
const messagesTo = async (u: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, u.id))).map(
    (m) => (m.payload as { text: string }).text,
  );

let seller: User, admin: User, reviewer: User, owner: User, manager: User;
let s: TestShop;
let basic: number;

const PAY_TO = { telebirrNumber: "0911000000", telebirrName: "Yene Store" };

/** Paywall on: 500 ETB opening fee, Basic 300 ETB a month (2,400 a year), 1 free month, 3 days of grace. */
async function switchOn(extra: Partial<BillingSettings> = {}) {
  await setBilling(admin.id, {
    enabled: true,
    openingFeeSantim: 50_000,
    freeMonths: 1,
    graceDays: 3,
    payTo: PAY_TO,
    ...extra,
  });
}

beforeEach(async () => {
  await resetDb();
  uploaded.clear();
  stale.clear();
  [seller, admin, reviewer, owner, manager] = await Promise.all([
    makeUser({ name: "Selam" }),
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Rahel" }),
    makeUser({ name: "Owner" }),
    makeUser({ name: "Manager" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }], {
    openedAt: new Date(),
  });
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
  const [p] = await db
    .insert(plans)
    .values({ name: "Basic", monthlySantim: 30_000, yearlySantim: 240_000, sort: 1 })
    .returning();
  basic = p!.id;
});

/** A plan payment as the app sends it: with the price shown for that plan and length. */
async function planBody(b: Record<string, unknown>) {
  if (b.amountSantim !== undefined) return b;
  const [plan] = await db
    .select()
    .from(plans)
    .where(eq(plans.id, Number(b.planId)));
  return { ...b, amountSantim: plan ? priceFor(plan, Number(b.months)) : 0 };
}

/** Fills and sends an application, with the fee when one is due. Returns its id and the response. */
async function apply(
  u: User,
  fee?: { reference: string; seen?: number; beforeSend?: () => Promise<unknown> },
) {
  const res = await call(
    "/v1/apply",
    as(u, "PUT", {
      shopName: "Kidus Fashion",
      shopType: "clothes",
      city: "Addis Ababa",
      area: "Piassa",
      proof: "licence",
      tin: "0012345678",
      lat: 9.03,
      lng: 38.75,
    }),
  );
  expect(res.status).toBe(200);
  const id = ((await res.json()) as { application: { id: number } }).application.id;
  uploaded.add(paper(id, "licence"));
  expect((await call("/v1/apply", as(u, "PUT", { proofKey: paper(id, "licence") }))).status).toBe(200);
  if (fee) {
    uploaded.add(paper(id, "receipt"));
    const r = await call(
      "/v1/apply",
      as(u, "PUT", {
        feeMethod: "telebirr",
        feeReference: fee.reference,
        feeReceiptKey: paper(id, "receipt"),
      }),
    );
    expect(r.status).toBe(200);
  }
  await fee?.beforeSend?.();
  return {
    id,
    submit: await call(
      "/v1/apply/submit",
      as(u, "POST", { agree: true, ...(fee ? { feeSantim: fee.seen ?? 50_000 } : {}) }),
    ),
  };
}

describe("switching the paywall on", () => {
  it("is off at first: no fee, no limits, no pauses", async () => {
    const { submit } = await apply(seller);
    expect(submit.status).toBe(200);
    expect(((await submit.json()) as { fee: unknown }).fee).toBeNull();
    expect(await billingSweep(addMonths(new Date(), 24))).toEqual({ reminded: 0, paused: 0 });
  });

  it("needs a complete account and a priced plan", async () => {
    await expect(setBilling(admin.id, { enabled: true })).rejects.toMatchObject({ status: 422 });
    await db.update(plans).set({ monthlySantim: 0 });
    await expect(setBilling(admin.id, { enabled: true, payTo: PAY_TO })).rejects.toMatchObject({
      status: 422,
    });
    await db.update(plans).set({ monthlySantim: 30_000 });
    await expect(setBilling(admin.id, { enabled: true, payTo: PAY_TO })).resolves.toMatchObject({
      enabled: true,
    });
  });

  it("only a super admin sees or changes it", async () => {
    for (const u of [reviewer, owner]) {
      expect((await call("/v1/admin/billing", as(u))).status).toBe(403);
      expect((await call("/v1/admin/billing", as(u, "PUT", { enabled: false }))).status).toBe(403);
    }
    expect((await call("/v1/admin/billing", as(admin))).status).toBe(200);
  });
});

describe("the opening fee", () => {
  beforeEach(switchOn);

  it("must be sent with the application, and becomes a waiting payment", async () => {
    const first = await apply(seller);
    expect(first.submit.status).toBe(422);
    expect(
      ((await first.submit.json()) as { error: { fields: { missing: string[] } } }).error.fields.missing,
    ).toContain("fee");

    const r = await call(
      "/v1/apply",
      as(seller, "PUT", { feeMethod: "bank" }), // no bank account is set
    );
    expect(r.status).toBe(422);

    uploaded.add(paper(first.id, "receipt"));
    await call(
      "/v1/apply",
      as(seller, "PUT", {
        feeMethod: "telebirr",
        feeReference: "ab 12 cd 34",
        feeReceiptKey: paper(first.id, "receipt"),
      }),
    );
    const sent = await call("/v1/apply/submit", as(seller, "POST", { agree: true, feeSantim: 50_000 }));
    expect(sent.status).toBe(200);
    const [p] = await db.select().from(payments).where(eq(payments.applicationId, first.id));
    expect(p).toMatchObject({
      kind: "opening",
      status: "waiting",
      amountSantim: 50_000,
      reference: "AB12CD34",
    });
    const [a] = await db.select().from(applications).where(eq(applications.id, first.id));
    expect(a!.feeSantim).toBe(50_000);
  });

  it("refuses a transaction number already used by someone else", async () => {
    expect((await apply(seller, { reference: "TX10001" })).submit.status).toBe(200);
    const other = await makeUser({ name: "Other" });
    const second = await apply(other, { reference: "tx10001" });
    expect(second.submit.status).toBe(409);
  });

  it("is confirmed by approving, and marked for refund by declining", async () => {
    const one = await apply(seller, { reference: "TX20001" });
    expect(one.submit.status).toBe(200);
    expect((await call(`/v1/admin/requests/${one.id}/approve`, as(reviewer, "POST", {}))).status).toBe(200);
    const [paid] = await db.select().from(payments).where(eq(payments.applicationId, one.id));
    expect(paid!.status).toBe("confirmed");
    expect(paid!.shopId).not.toBeNull();
    expect(paid!.decidedBy).toBe(reviewer.id);

    const other = await makeUser({ name: "Other" });
    const two = await apply(other, { reference: "TX20002" });
    const declined = await call(
      `/v1/admin/requests/${two.id}/decline`,
      as(reviewer, "POST", { note: "We couldn't check your licence.", refund: true }),
    );
    expect(declined.status).toBe(200);
    const [back] = await db.select().from(payments).where(eq(payments.applicationId, two.id));
    expect(back!.status).toBe("to_refund");
    expect((await messagesTo(other)).some((t) => t.includes("opening fee will be sent back"))).toBe(true);
    // Only the super admin marks it sent back.
    expect((await call(`/v1/admin/payments/${back!.id}/refunded`, as(reviewer, "POST", {}))).status).toBe(
      403,
    );
    expect((await call(`/v1/admin/payments/${back!.id}/refunded`, as(admin, "POST", {}))).status).toBe(200);
  });

  it("declining without 'money received' rejects the fee and promises no refund", async () => {
    const one = await apply(seller, { reference: "TX20003" });
    expect(one.submit.status).toBe(200);
    const declined = await call(
      `/v1/admin/requests/${one.id}/decline`,
      as(reviewer, "POST", { note: "This receipt isn't a real payment." }),
    );
    expect(declined.status).toBe(200);
    const [fee] = await db.select().from(payments).where(eq(payments.applicationId, one.id));
    expect(fee!.status).toBe("rejected");
    const said = await messagesTo(seller);
    expect(said.some((m) => m.includes("was not approved"))).toBe(true);
    expect(said.some((m) => m.includes("opening fee will be sent back"))).toBe(false);
  });

  it("a resend after 'ask for more' updates the same payment, and the amount stays as first sent", async () => {
    const one = await apply(seller, { reference: "TX30001" });
    await call(
      `/v1/admin/requests/${one.id}/ask`,
      as(reviewer, "POST", { note: "The receipt is unreadable." }),
    );
    await setBilling(admin.id, { openingFeeSantim: 90_000 });
    uploaded.add(paper(one.id, "receipt", 2));
    await call(
      "/v1/apply",
      as(seller, "PUT", { feeReference: "TX30002", feeReceiptKey: paper(one.id, "receipt", 2) }),
    );
    expect((await call("/v1/apply/submit", as(seller, "POST", { agree: true }))).status).toBe(200);
    const rows = await db.select().from(payments).where(eq(payments.applicationId, one.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reference: "TX30002", amountSantim: 50_000, status: "waiting" });
  });

  it("an opening fee changed while the applicant was paying is refused on sending", async () => {
    const one = await apply(seller, { reference: "TX40001", seen: 40_000 });
    expect(one.submit.status).toBe(409);
    expect(await db.select().from(payments).where(eq(payments.applicationId, one.id))).toHaveLength(0);
    const again = await call("/v1/apply/submit", as(seller, "POST", { agree: true, feeSantim: 50_000 }));
    expect(again.status).toBe(200);
  });

  it("a fee paid, then removed by Yene Store before sending, is kept for sending back", async () => {
    const one = await apply(seller, {
      reference: "TX40002",
      beforeSend: () => setBilling(admin.id, { openingFeeSantim: 0 }),
    });
    expect(one.submit.status).toBe(200);
    const [p] = await db.select().from(payments).where(eq(payments.applicationId, one.id));
    expect(p).toMatchObject({
      kind: "opening",
      status: "to_refund",
      amountSantim: 50_000,
      reference: "TX40002",
    });
  });

  it("can't be confirmed or rejected on the payments page", async () => {
    const one = await apply(seller, { reference: "TX40001" });
    const [p] = await db.select().from(payments).where(eq(payments.applicationId, one.id));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(admin, "POST", {}))).status).toBe(409);
    expect(
      (await call(`/v1/admin/payments/${p!.id}/reject`, as(admin, "POST", { note: "Wrong number" }))).status,
    ).toBe(409);
  });
});

describe("plan payments", () => {
  beforeEach(switchOn);
  const pay = async (u: User, over: Record<string, unknown> = {}) => {
    uploaded.add(receipt(s.shopId));
    return call(
      "/v1/manage/bole-mobile/billing/payments",
      as(
        u,
        "POST",
        await planBody({
          planId: basic,
          months: 3,
          method: "telebirr",
          reference: "PLAN0001",
          receiptKey: receipt(s.shopId),
          ...over,
        }),
      ),
    );
  };

  it("only the owner pays; the price comes from the plan", async () => {
    expect((await pay(manager)).status).toBe(403);
    expect((await pay(owner, { receiptKey: receipt(s.shopId + 1) })).status).toBe(422);
    expect((await pay(owner, { months: 2 })).status).toBe(422);
    const res = await pay(owner);
    expect(res.status).toBe(200);
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect(p).toMatchObject({ kind: "plan", months: 3, amountSantim: 90_000, status: "waiting" });
    // A year uses the yearly price.
    expect((await pay(owner, { months: 12, reference: "PLAN0002" })).status).toBe(200);
    const year = await db
      .select()
      .from(payments)
      .where(and(eq(payments.shopId, s.shopId), eq(payments.months, 12)));
    expect(year[0]!.amountSantim).toBe(240_000);
    // At most two wait at a time.
    expect((await pay(owner, { reference: "PLAN0003" })).status).toBe(409);
  });

  it("confirming adds the months after the time already covered", async () => {
    await pay(owner);
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(owner, "POST", {}))).status).toBe(403);
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(reviewer, "POST", {}))).status).toBe(200);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    // The free month runs first (from when the paywall came on, later than the opening here),
    // then the three paid months.
    const { enabledAt } = await getBilling();
    const trialEnd = addMonths(new Date(Math.max(shop!.openedAt!.getTime(), Date.parse(enabledAt!))), 1);
    expect(shop!.paidUntil!.getTime()).toBe(addMonths(trialEnd, 3).getTime());
    expect(shop!.planId).toBe(basic);
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(reviewer, "POST", {}))).status).toBe(409);
  });

  it("a payment for another plan is refused while the paid time on this one runs", async () => {
    const [big] = await db
      .insert(plans)
      .values({ name: "Business", monthlySantim: 150_000, yearlySantim: 1_500_000, sort: 3 })
      .returning();
    await pay(owner, { months: 12 });
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(reviewer, "POST", {}))).status).toBe(200);
    // One month of the big plan must not turn the twelve paid months into it.
    const other = await pay(owner, { planId: big!.id, months: 1, reference: "PLAN0002" });
    expect(other.status).toBe(409);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.planId).toBe(basic);
    // The same plan can still be paid on.
    expect((await pay(owner, { months: 1, reference: "PLAN0003" })).status).toBeLessThan(300);
  });

  it("two waiting payments for different plans: the second can't be confirmed over the first", async () => {
    const [big] = await db
      .insert(plans)
      .values({ name: "Business", monthlySantim: 150_000, yearlySantim: 1_500_000, sort: 3 })
      .returning();
    // Nothing is paid yet, so both are accepted and wait to be checked.
    expect((await pay(owner, { months: 12 })).status).toBeLessThan(300);
    expect((await pay(owner, { planId: big!.id, months: 1, reference: "PLAN0002" })).status).toBeLessThan(
      300,
    );
    const waiting = await db
      .select()
      .from(payments)
      .where(eq(payments.shopId, s.shopId))
      .orderBy(payments.id);
    expect(waiting.map((p) => p.status)).toEqual(["waiting", "waiting"]);
    expect(
      (await call(`/v1/admin/payments/${waiting[0]!.id}/confirm`, as(reviewer, "POST", {}))).status,
    ).toBe(200);
    const [paid] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    // One month of the big plan must not turn the twelve paid months into it.
    expect(
      (await call(`/v1/admin/payments/${waiting[1]!.id}/confirm`, as(reviewer, "POST", {}))).status,
    ).toBe(409);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.planId).toBe(basic);
    expect(shop!.paidUntil!.getTime()).toBe(paid!.paidUntil!.getTime());
    const [still] = await db.select().from(payments).where(eq(payments.id, waiting[1]!.id));
    expect(still!.status).toBe("waiting");
    // Staff reject it as money received: it waits to be sent back, and the owner is told so.
    expect(
      (
        await call(
          `/v1/admin/payments/${waiting[1]!.id}/reject`,
          as(reviewer, "POST", { note: "You already paid for the Basic plan.", refund: true }),
        )
      ).status,
    ).toBe(200);
    const [owed] = await db.select().from(payments).where(eq(payments.id, waiting[1]!.id));
    expect(owed!.status).toBe("to_refund");
    const told = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `pay${waiting[1]!.id}:rejected:${owner.id}`));
    const said = String(told[0]!.payload.text);
    expect(said).toContain("We will send the money back");
    expect(said).not.toContain("send it again");
    // Only a super admin marks it as sent back.
    expect(
      (await call(`/v1/admin/payments/${waiting[1]!.id}/refunded`, as(reviewer, "POST", {}))).status,
    ).toBe(403);
    expect((await call(`/v1/admin/payments/${waiting[1]!.id}/refunded`, as(admin, "POST", {}))).status).toBe(
      200,
    );
    const [back] = await db.select().from(payments).where(eq(payments.id, waiting[1]!.id));
    expect(back!.status).toBe("refunded");
    // The owner is told, and it is in the shop's history.
    expect((await messagesTo(owner)).some((t) => t.includes("We sent back your payment"))).toBe(true);
    const [logged] = await db.select().from(auditLog).where(eq(auditLog.action, "billing.refunded"));
    expect(logged!.shopId).toBe(s.shopId);
  });

  it("rejecting needs a reason, and the owner is told", async () => {
    await pay(owner);
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/reject`, as(admin, "POST", { note: "no" }))).status).toBe(
      422,
    );
    expect(
      (
        await call(
          `/v1/admin/payments/${p!.id}/reject`,
          as(admin, "POST", { note: "The number isn't on our statement." }),
        )
      ).status,
    ).toBe(200);
    expect((await messagesTo(owner)).some((t) => t.includes("isn't on our statement"))).toBe(true);
    // A rejected number may be sent again.
    expect((await pay(owner)).status).toBe(200);
  });

  it("a plan price changed while the owner was paying is refused, never recorded as paid", async () => {
    expect((await pay(owner, { amountSantim: 60_000 })).status).toBe(409);
    expect(await db.select().from(payments).where(eq(payments.shopId, s.shopId))).toHaveLength(0);
  });

  it("a shop that is free for life pays nothing", async () => {
    expect(
      (await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeForever: true }))).status,
    ).toBe(200);
    expect((await pay(owner)).status).toBe(409);
    expect(
      (await call(`/v1/admin/shops/${s.shopId}/billing`, as(reviewer, "PUT", { freeForever: false }))).status,
    ).toBe(403);
  });

  it("a payment sent before the shop was made free for life can't be confirmed, only sent back", async () => {
    expect((await pay(owner)).status).toBe(200);
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeForever: true }));
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(admin, "POST", {}))).status).toBe(409);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop!.paidUntil).toBeNull();
  });
});

describe("when paid time runs out", () => {
  beforeEach(switchOn);

  it("reminds once, then pauses after the grace days; a confirmed payment reopens", async () => {
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    const { enabledAt } = await getBilling();
    const end = addMonths(new Date(Math.max(shop!.openedAt!.getTime(), Date.parse(enabledAt!))), 1);
    const twoDaysBefore = new Date(end.getTime() - 2 * 86_400_000);
    await billingSweep(twoDaysBefore);
    await billingSweep(twoDaysBefore);
    // Still in its free month: the reminder says so.
    const reminders = (await messagesTo(owner)).filter((t) => t.includes("is free until"));
    expect(reminders).toHaveLength(1);

    // In the grace days: still open, told it ended.
    await billingSweep(new Date(end.getTime() + 86_400_000));
    expect((await db.select().from(shops).where(eq(shops.id, s.shopId)))[0]!.status).toBe("open");

    // After them: paused for billing.
    const after = new Date(end.getTime() + 4 * 86_400_000);
    expect(await billingSweep(after)).toMatchObject({ paused: 1 });
    const [paused] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(paused).toMatchObject({ status: "paused", statusBy: "billing" });

    uploaded.add(receipt(s.shopId));
    await call(
      "/v1/manage/bole-mobile/billing/payments",
      as(
        owner,
        "POST",
        await planBody({
          planId: basic,
          months: 1,
          method: "telebirr",
          reference: "LATE0001",
          receiptKey: receipt(s.shopId),
        }),
      ),
    );
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    await call(`/v1/admin/payments/${p!.id}/confirm`, as(admin, "POST", {}));
    const [back] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(back).toMatchObject({ status: "open", statusBy: null });
  });

  it("never pauses a shop that is free for life, or free until a later date", async () => {
    const later = addMonths(new Date(), 6);
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeUntil: later.toISOString() }));
    expect(await billingSweep(addMonths(new Date(), 2))).toMatchObject({ paused: 0 });
    await call(
      `/v1/admin/shops/${s.shopId}/billing`,
      as(admin, "PUT", { freeForever: true, freeUntil: null }),
    );
    expect(await billingSweep(addMonths(new Date(), 24))).toMatchObject({ paused: 0 });
  });

  it("counts free months from the day the paywall came on, for shops already open", () => {
    const openedLongAgo = new Date("2025-01-01T00:00:00Z");
    const on = "2026-12-25T00:00:00Z";
    const cov = coverage(
      { status: "open", openedAt: openedLongAgo, paidUntil: null, freeUntil: null, freeForever: false },
      {
        enabled: true,
        enabledAt: on,
        resumedAt: on,
        openingFeeSantim: 0,
        freeMonths: 1,
        graceDays: 3,
        freeFollowerReach: null,
        channelsFree: false,
        freeTools: [],
        searchWordsFree: false,
        payTo: { ...PAY_TO, bankName: null, bankAccount: null, bankAccountName: null },
      },
      new Date("2027-01-10T00:00:00Z"),
    );
    expect(cov).toMatchObject({ state: "active", by: "trial" });
  });
});

describe("plan limits", () => {
  beforeEach(switchOn);

  it("stops new products at the plan's limit, only while the paywall is on", async () => {
    await db.update(plans).set({ maxProducts: 1 }).where(eq(plans.id, basic));
    await db.update(shops).set({ planId: basic }).where(eq(shops.id, s.shopId));
    const input = {
      name: "Galaxy A15",
      categoryId: null,
      description: null,
      facts: { brand: "Samsung" },
      optionNames: ["Storage"],
      variants: [{ options: ["128 GB"], priceSantim: 1_850_000, onHand: 2 }],
      photos: [] as string[],
      status: "active" as const,
    };
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    await expect(createProduct(shop!, s.shopId, owner.id, input)).rejects.toMatchObject({
      code: "plan_limit",
    });
    await setBilling(admin.id, { enabled: false });
    await expect(createProduct(shop!, s.shopId, owner.id, input)).resolves.toBeTruthy();
  });
});

describe("review fixes", () => {
  beforeEach(switchOn);
  const pay = async (u: User, over: Record<string, unknown> = {}) => {
    uploaded.add(receipt(s.shopId));
    return call(
      "/v1/manage/bole-mobile/billing/payments",
      as(
        u,
        "POST",
        await planBody({
          planId: basic,
          months: 1,
          method: "telebirr",
          reference: "PLAN0001",
          receiptKey: receipt(s.shopId),
          ...over,
        }),
      ),
    );
  };
  /** Pretends the paywall came on a year ago, so the shop's free month is long over. */
  const onAYearAgo = async () => {
    const b = await getBilling();
    const ago = addMonths(new Date(), -12).toISOString();
    await db
      .update(platformSettings)
      .set({ value: { ...b, enabledAt: ago, resumedAt: ago } })
      .where(eq(platformSettings.key, "billing"));
    await db
      .update(shops)
      .set({ openedAt: new Date(ago) })
      .where(eq(shops.id, s.shopId));
  };

  it("switching the paywall off opens shops it paused, and tells the owner", async () => {
    await onAYearAgo();
    expect(await billingSweep()).toMatchObject({ paused: 1 });
    await setBilling(admin.id, { enabled: false });
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(shop).toMatchObject({ status: "open", statusBy: null });
    expect((await messagesTo(owner)).some((m) => m.includes("open to buyers again"))).toBe(true);
  });

  it("switching it off and on again gives no new free months, only the days of grace", async () => {
    await onAYearAgo();
    const { enabledAt } = await getBilling();
    await setBilling(admin.id, { enabled: false });
    await setBilling(admin.id, { enabled: true });
    const b = await getBilling();
    expect(b.enabledAt).toBe(enabledAt);
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    const cov = coverage(shop!, b);
    expect(cov.state).toBe("grace");
    expect(await billingSweep()).toMatchObject({ paused: 0 });
    expect(await billingSweep(new Date(Date.now() + 4 * 86_400_000))).toMatchObject({ paused: 1 });
  });

  it("taking away free months or days of grace pauses nobody before the old grace, counted from the change", async () => {
    // Free month gone: the shop's free time ends now, but it still gets its 3 days of grace.
    await setBilling(admin.id, { freeMonths: 0 });
    expect(await billingSweep()).toMatchObject({ paused: 0 });
    expect(await billingSweep(new Date(Date.now() + 2 * 86_400_000))).toMatchObject({ paused: 0 });
    // Grace cut to 0 too: the 3 days it had are still kept from this change.
    await setBilling(admin.id, { graceDays: 0 });
    expect(await billingSweep(new Date(Date.now() + 2 * 86_400_000))).toMatchObject({ paused: 0 });
    expect(await billingSweep(new Date(Date.now() + 4 * 86_400_000))).toMatchObject({ paused: 1 });
  });

  it("lowering again, or switching off and on, never pulls a promised grace end earlier", async () => {
    await setBilling(admin.id, { graceDays: 10, freeMonths: 0 });
    // Free time over now, 10 days of grace. Grace lowered to 5, then to 0: still 10 days.
    await setBilling(admin.id, { graceDays: 5 });
    await setBilling(admin.id, { graceDays: 0 });
    await setBilling(admin.id, { enabled: false });
    await setBilling(admin.id, { enabled: true });
    const day = 86_400_000;
    expect(await billingSweep(new Date(Date.now() + 6 * day))).toMatchObject({ paused: 0 });
    expect(await billingSweep(new Date(Date.now() + 9 * day))).toMatchObject({ paused: 0 });
    expect(await billingSweep(new Date(Date.now() + 11 * day))).toMatchObject({ paused: 1 });
  });

  it("staff can't confirm or reject a payment for their own shop", async () => {
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: reviewer.id, role: "manager" });
    await pay(owner);
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(reviewer, "POST", {}))).status).toBe(403);
    expect(
      (await call(`/v1/admin/payments/${p!.id}/reject`, as(reviewer, "POST", { note: "Looks fine to me" })))
        .status,
    ).toBe(403);
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(admin, "POST", {}))).status).toBe(200);
  });

  it("staff who left the shop's team still can't check its payments", async () => {
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: reviewer.id, role: "manager" });
    await removeMember(s.shopId, owner.id, reviewer.id);
    await pay(owner);
    const [p] = await db.select().from(payments).where(eq(payments.shopId, s.shopId));
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(reviewer, "POST", {}))).status).toBe(403);
    expect((await call(`/v1/admin/payments/${p!.id}/confirm`, as(admin, "POST", {}))).status).toBe(200);
  });

  it("a receipt photo uploaded long ago is refused, a fresh one is taken", async () => {
    stale.add(receipt(s.shopId));
    expect((await pay(owner)).status).toBe(422);
    stale.delete(receipt(s.shopId));
    expect((await pay(owner)).status).toBe(200);
  });

  it("one transaction number counts once, whether sent as Telebirr or bank", async () => {
    await setBilling(admin.id, {
      payTo: { bankName: "Sample Bank", bankAccount: "1000", bankAccountName: "Yene Store" },
    });
    expect((await pay(owner, { reference: "TXN00001" })).status).toBe(200);
    expect((await pay(owner, { reference: "TXN00001", method: "bank" })).status).toBe(409);
  });

  it("a payment sent in the grace days stops the pause while it waits", async () => {
    await onAYearAgo();
    // The paywall came back on yesterday: grace until 2 days from now. The owner pays today.
    const b = await getBilling();
    await db
      .update(platformSettings)
      .set({ value: { ...b, resumedAt: new Date(Date.now() - 86_400_000).toISOString() } })
      .where(eq(platformSettings.key, "billing"));
    expect((await pay(owner)).status).toBe(200);
    // Four days on, the grace has ended but the payment still waits for staff: no pause.
    expect(await billingSweep(new Date(Date.now() + 4 * 86_400_000))).toMatchObject({ paused: 0 });
    expect((await db.select().from(shops).where(eq(shops.id, s.shopId)))[0]!.status).toBe("open");
  });

  it("taking free time away gives the days of grace from now, with a notice", async () => {
    await onAYearAgo();
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeForever: true }));
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeForever: false }));
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    expect(coverage(shop!, await getBilling()).state).toBe("grace");
    expect(await billingSweep()).toMatchObject({ paused: 0 });
    expect((await messagesTo(owner)).some((m) => m.includes("free time of"))).toBe(true);
  });

  it("taking free time away sends one notice, no 'good news', and clearing it again keeps the grace", async () => {
    await onAYearAgo();
    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeUntil: soon }));
    await db.delete(outbox);
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeUntil: null }));
    await billingSweep();
    const msgs = await messagesTo(owner);
    expect(msgs.filter((m) => m.includes("Good news"))).toHaveLength(0);
    expect(msgs.filter((m) => m.includes("has ended"))).toHaveLength(1);
    // The admin clears it a second time: the days of grace stay.
    await call(`/v1/admin/shops/${s.shopId}/billing`, as(admin, "PUT", { freeUntil: null }));
    expect(await billingSweep()).toMatchObject({ paused: 0 });
    const card = await call(`/v1/admin/shops/${s.shopId}`, as(admin));
    expect(((await card.json()) as { billing: { freeUntil: string | null } }).billing.freeUntil).toBeNull();
  });

  it("after a switch-off and on, owners are told the new pay-by date", async () => {
    await onAYearAgo();
    await billingSweep(); // paused
    await setBilling(admin.id, { enabled: false });
    await setBilling(admin.id, { enabled: true });
    await db.delete(outbox);
    await billingSweep();
    expect((await messagesTo(owner)).filter((m) => m.includes("Please pay by"))).toHaveLength(1);
  });

  it("a payment sent after the grace ended doesn't stop the pause", async () => {
    await onAYearAgo();
    expect((await pay(owner)).status).toBe(200);
    // Pretend it was sent a week after the grace ended, then sweep later still.
    const later = new Date(Date.now() + 20 * 86_400_000);
    await db.update(payments).set({ createdAt: new Date(Date.now() + 10 * 86_400_000) });
    await setBilling(admin.id, { graceDays: 3 });
    const b = await getBilling();
    const ago = addMonths(new Date(), -12).toISOString();
    await db
      .update(platformSettings)
      .set({ value: { ...b, resumedAt: ago } })
      .where(eq(platformSettings.key, "billing"));
    expect(await billingSweep(later)).toMatchObject({ paused: 1 });
  });

  it("a shop not open yet can't pay: its free time starts at opening", async () => {
    await db.update(shops).set({ openedAt: null, status: "setup" }).where(eq(shops.id, s.shopId));
    expect((await pay(owner)).status).toBe(409);
  });

  it("hidden and draft products don't count against the limit; showing one again does", async () => {
    await db.update(plans).set({ maxProducts: 1 }).where(eq(plans.id, basic));
    await db.update(shops).set({ planId: basic }).where(eq(shops.id, s.shopId));
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    const input = {
      name: "Galaxy A15",
      categoryId: null,
      description: null,
      facts: { brand: "Samsung" },
      optionNames: ["Storage"],
      variants: [{ options: ["128 GB"], priceSantim: 1_850_000, onHand: 2 }],
      photos: [] as string[],
      status: "draft" as const,
    };
    // At the limit (the iPhone shows), a draft can still be made.
    await expect(createProduct(shop!, s.shopId, owner.id, input)).resolves.toBeTruthy();
    // Hiding the iPhone frees the place for a new shown product.
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, s.shopId));
    await expect(
      createProduct(shop!, s.shopId, owner.id, { ...input, name: "Galaxy S24", status: "active" }),
    ).resolves.toBeTruthy();
  });

  it("showing a draft through the editor counts too: refused at the limit, taken once there's room", async () => {
    await db.update(plans).set({ maxProducts: 1 }).where(eq(plans.id, basic));
    await db.update(shops).set({ planId: basic }).where(eq(shops.id, s.shopId));
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    const { publicId } = await createProduct(shop!, s.shopId, owner.id, {
      name: "Galaxy A15",
      categoryId: null,
      description: null,
      facts: { brand: "Samsung" },
      optionNames: ["Storage"],
      variants: [{ options: ["128 GB"], priceSantim: 1_850_000, onHand: 2 }],
      photos: [],
      status: "draft",
    });
    const show = async () => {
      const p = await manageProduct(s.shopId, publicId);
      return updateProduct(shop!, s.shopId, owner.id, publicId, {
        name: p.name,
        categoryId: p.categoryId,
        description: p.description,
        facts: p.facts,
        optionNames: p.optionNames,
        status: "active",
        version: p.version,
        photos: p.photos.map((ph) => ph.key),
        variants: p.variants.map((v) => ({
          id: v.id,
          options: v.options,
          priceSantim: v.priceSantim,
          onHand: v.onHand,
          onHandSeen: v.onHand,
        })),
      });
    };
    // The iPhone already shows: the one place is taken.
    await expect(show()).rejects.toMatchObject({ code: "plan_limit" });
    await db
      .update(products)
      .set({ status: "hidden" })
      .where(and(eq(products.shopId, s.shopId), eq(products.name, "iPhone 13")));
    await expect(show()).resolves.toBeTruthy();
  });
});

describe("deleting products and the plan's limit", () => {
  beforeEach(switchOn);
  const galaxy = (status: "active" | "draft" | "hidden" = "active") => ({
    name: "Galaxy A15",
    categoryId: null,
    description: null,
    facts: { brand: "Samsung" },
    optionNames: ["Storage"],
    variants: [{ options: ["128 GB"], priceSantim: 1_850_000, onHand: 2 }],
    photos: [] as string[],
    status,
  });
  const atLimitOfOne = async () => {
    await db.update(plans).set({ maxProducts: 1 }).where(eq(plans.id, basic));
    await db.update(shops).set({ planId: basic }).where(eq(shops.id, s.shopId));
    const [shop] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    return shop!;
  };

  it("deleting a shown product doesn't free its place this month; hiding still does", async () => {
    const shop = await atLimitOfOne();
    await deleteProduct(s.shopId, owner.id, s.productPublicIds[0]!);
    // The deleted iPhone still takes the one place: a new shown product is refused...
    await expect(createProduct(shop, s.shopId, owner.id, galaxy())).rejects.toMatchObject({
      code: "plan_limit",
    });
    // ...and so is showing a draft, but a draft can still be made.
    const { publicId } = await createProduct(shop, s.shopId, owner.id, galaxy("draft"));
    const p = await manageProduct(s.shopId, publicId);
    await expect(
      updateProduct(shop, s.shopId, owner.id, publicId, {
        name: p.name,
        categoryId: p.categoryId,
        description: p.description,
        facts: p.facts,
        optionNames: p.optionNames,
        status: "active",
        version: p.version,
        photos: [],
        variants: p.variants.map((v) => ({
          id: v.id,
          options: v.options,
          priceSantim: v.priceSantim,
          onHand: v.onHand,
          onHandSeen: v.onHand,
        })),
      }),
    ).rejects.toMatchObject({ code: "plan_limit" });
    // On the 1st of next month the place comes back.
    await db
      .update(products)
      .set({ limitHeldUntil: new Date(Date.now() - 1000) })
      .where(eq(products.publicId, s.productPublicIds[0]!));
    await expect(createProduct(shop, s.shopId, owner.id, galaxy())).resolves.toBeTruthy();
  });

  it("deleting a hidden or draft product holds no place", async () => {
    const shop = await atLimitOfOne();
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, s.shopId));
    await deleteProduct(s.shopId, owner.id, s.productPublicIds[0]!);
    const draft = await createProduct(shop, s.shopId, owner.id, galaxy("draft"));
    await deleteProduct(s.shopId, owner.id, draft.publicId);
    await expect(createProduct(shop, s.shopId, owner.id, galaxy())).resolves.toBeTruthy();
  });

  it("the limit message says deleted products still count, in English and Amharic", async () => {
    const shop = await atLimitOfOne();
    await deleteProduct(s.shopId, owner.id, s.productPublicIds[0]!);
    const e = await createProduct(shop, s.shopId, owner.id, galaxy()).catch((x: unknown) => x as ApiError);
    expect(e).toMatchObject({
      code: "plan_limit",
      message: expect.stringContaining("deleted this month still count"),
    });
    // The exact sentence the server throws has its Amharic line.
    expect(errorIn("am", (e as ApiError).message)).toBe(
      "የBasic ዕቅድዎ እስከ 1 ምርቶች ያሳያል፤ በዚህ ወር የተሰረዙ ምርቶችም ይቆጠራሉ። አንዱን ይደብቁ፣ ወይም ትልቅ ዕቅድ ይምረጡ።",
    );
  });
});
