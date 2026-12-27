import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, outbox, platformStaff, products, reports, shopMembers, users } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteProduct, manageProduct, updateProduct } from "./manage-catalogue";
import type { User } from "./users";

/** Reports from buyers, the staff Reports page, staff hiding an item, and Help's contact. */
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
const post = (path: string, user: User, body: unknown) =>
  call(path, user, { method: "POST", body: JSON.stringify(body) });

let owner: User;
let buyer: User;
let other: User;
let admin: User;
let support: User;
let reviewer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, buyer, other, admin, support, reviewer] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Hana" }),
    makeUser({ name: "Abel" }),
    makeUser({ name: "Admin" }),
    makeUser({ name: "Support" }),
    makeUser({ name: "Reviewer" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: support.id, role: "support" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  s = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
    { name: "Galaxy S24", priceSantim: 7_000_000, stock: 5 },
  ]);
});

const report = (who: User, extra: Record<string, unknown> = {}) =>
  post(`/v1/shops/bole-mobile/reports`, who, { product: s.productPublicIds[0], reason: "fake", ...extra });
const openRows = () => db.select().from(reports).where(eq(reports.status, "open"));

describe("a buyer reporting", () => {
  it("sends one report per item, and a second tap says it was already sent", async () => {
    const first = await report(buyer, { note: "  Looks   like a copy  " });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ already: false });
    expect((await report(buyer)).body).toEqual({ already: true });
    const rows = await openRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.note).toBe("Looks like a copy");
    // The whole shop and another item are separate reports.
    expect((await report(buyer, { product: undefined, reason: "scam" })).body.already).toBe(false);
    expect((await report(buyer, { product: s.productPublicIds[1] })).body.already).toBe(false);
    expect((await report(other)).body.already).toBe(false);
    expect(await openRows()).toHaveLength(4);
  });

  it("refuses the shop's own team, hidden items, unknown shops and bad reasons", async () => {
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
    expect((await report(owner)).status).toBe(403);
    expect((await report(manager)).status).toBe(403);
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, s.productPublicIds[1]!));
    expect((await report(buyer, { product: s.productPublicIds[1] })).status).toBe(404);
    expect((await post(`/v1/shops/nowhere/reports`, buyer, { reason: "fake" })).status).toBe(404);
    expect((await report(buyer, { reason: "boring" })).status).toBe(422);
    expect((await report(buyer, { note: "x".repeat(501) })).status).toBe(422);
    expect(await openRows()).toHaveLength(0);
  });

  it("can't send more than 10 in an hour", async () => {
    for (let i = 0; i < 10; i++) {
      await db.delete(reports);
      expect((await report(buyer)).status).toBe(201);
    }
    expect((await report(buyer)).status).toBe(429);
  });
});

describe("staff and reports", () => {
  it("only staff see them; any staff member closes one with what was done", async () => {
    // The whole name in the first-name field, as Telegram often sends it: staff see "Hana T.".
    await db.update(users).set({ firstName: "Hana Tesfaye", lastName: null }).where(eq(users.id, buyer.id));
    await report(buyer, { note: "Fake box" });
    expect((await call("/v1/admin/buyer-reports", buyer)).status).toBe(403);
    const list = await call("/v1/admin/buyer-reports", reviewer);
    expect(list.status).toBe(200);
    expect(list.body.reports).toHaveLength(1);
    const r = list.body.reports[0];
    expect(r).toMatchObject({
      reason: "fake",
      note: "Fake box",
      reporter: "Hana T.",
      openOnSame: 1,
      shop: { code: "bole-mobile" },
      product: { name: "iPhone 13", hiddenByStaff: false },
    });
    expect((await call("/v1/admin/dashboard", reviewer)).body.openReports).toBe(1);

    expect((await post(`/v1/admin/buyer-reports/${r.id}/close`, reviewer, {})).status).toBe(422);
    const closed = await post(`/v1/admin/buyer-reports/${r.id}/close`, reviewer, {
      outcome: "Real item, photos checked",
    });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: "closed", outcome: "Real item, photos checked" });
    expect((await post(`/v1/admin/buyer-reports/${r.id}/close`, reviewer, { outcome: "Again" })).status).toBe(
      409,
    );
    expect((await call("/v1/admin/buyer-reports?status=closed", reviewer)).body.reports).toHaveLength(1);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "report.close"));
    expect(audit?.actorUserId).toBe(reviewer.id);
    // Once closed, the same buyer may report it again.
    expect((await report(buyer)).body.already).toBe(false);
  });

  it("a moderator hides the item: buyers can't see it, the owner can't show it, the owner is told", async () => {
    await report(buyer);
    await report(other);
    const [first] = await openRows();
    expect(
      (await post(`/v1/admin/buyer-reports/${first!.id}/hide-item`, reviewer, { reason: "Fake item" }))
        .status,
    ).toBe(403);
    expect((await post(`/v1/admin/buyer-reports/${first!.id}/hide-item`, support, {})).status).toBe(422);
    const hid = await post(`/v1/admin/buyer-reports/${first!.id}/hide-item`, support, {
      reason: "Fake item, not original",
    });
    expect(hid.status).toBe(200);
    expect(hid.body.product).toMatchObject({ hiddenByStaff: true, hiddenReason: "Fake item, not original" });
    expect(await openRows()).toHaveLength(0); // Both reports about it are closed.

    const publicId = s.productPublicIds[0]!;
    expect((await call(`/v1/shops/bole-mobile/products/${publicId}`, buyer)).status).toBe(404);
    const toOwner = await db.select().from(outbox).where(eq(outbox.chatId, owner.id));
    expect(toOwner.some((m) => String(m.payload.text).includes("Fake item, not original"))).toBe(true);

    const p = await manageProduct(s.shopId, publicId);
    expect(p).toMatchObject({
      status: "hidden",
      hiddenByYeneStore: true,
      hiddenReason: "Fake item, not original",
    });
    const showIt = async () => {
      const now = await manageProduct(s.shopId, publicId);
      return updateProduct(s.shop, s.shopId, owner.id, publicId, {
        name: now.name,
        categoryId: now.categoryId,
        description: now.description,
        facts: now.facts,
        optionNames: now.optionNames,
        status: "active",
        version: now.version,
        photos: [],
        variants: now.variants.map((v) => ({
          id: v.id,
          options: v.options,
          priceSantim: v.priceSantim,
          onHand: v.onHand,
          onHandSeen: v.onHand,
        })),
      } as Loose);
    };
    await expect(showIt()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Yene Store hid"),
    });

    const [row] = await db.select({ id: products.id }).from(products).where(eq(products.publicId, publicId));
    expect((await post(`/v1/admin/products/${row!.id}/allow`, reviewer, {})).status).toBe(403);
    expect((await post(`/v1/admin/products/${row!.id}/allow`, admin, {})).status).toBe(200);
    expect((await post(`/v1/admin/products/${row!.id}/allow`, admin, {})).status).toBe(409);
    // Still hidden until the owner shows it again, which now works.
    expect((await manageProduct(s.shopId, publicId)).status).toBe("hidden");
    await showIt();
    expect((await call(`/v1/shops/bole-mobile/products/${publicId}`, buyer)).status).toBe(200);
    const actions = (await db.select({ a: auditLog.action }).from(auditLog)).map((x) => x.a);
    expect(actions).toEqual(expect.arrayContaining(["product.platform_hide", "product.platform_allow"]));
  });

  it("an item the shop deleted after the report: staff see it, can't hide it, the owner isn't told", async () => {
    await report(buyer);
    const [r] = await openRows();
    await deleteProduct(s.shopId, owner.id, s.productPublicIds[0]!);
    const list = await call("/v1/admin/buyer-reports", support);
    expect(list.body.reports[0].product).toMatchObject({ deletedByShop: true, hiddenByStaff: false });
    const res = await post(`/v1/admin/buyer-reports/${r!.id}/hide-item`, support, { reason: "Fake item" });
    expect(res.status).toBe(409);
    const [p] = await db.select().from(products).where(eq(products.id, r!.productId!));
    expect(p!.platformHiddenAt).toBeNull();
    expect(await openRows()).toHaveLength(1); // The report stays open for staff to close.
    expect(await db.select().from(outbox).where(eq(outbox.chatId, owner.id))).toHaveLength(0);
  });

  it("an item staff hid and the shop then deleted can't be allowed back", async () => {
    await report(buyer);
    const [r] = await openRows();
    await post(`/v1/admin/buyer-reports/${r!.id}/hide-item`, support, { reason: "Fake item, not original" });
    await deleteProduct(s.shopId, owner.id, s.productPublicIds[0]!);
    const before = (await db.select().from(outbox).where(eq(outbox.chatId, owner.id))).length;
    expect((await post(`/v1/admin/products/${r!.productId}/allow`, admin, {})).status).toBe(409);
    const [p] = await db.select().from(products).where(eq(products.id, r!.productId!));
    expect(p!.platformHiddenAt).not.toBeNull();
    expect(await db.select().from(outbox).where(eq(outbox.chatId, owner.id))).toHaveLength(before);
  });

  it("a shop report has no item to hide", async () => {
    await report(buyer, { product: undefined });
    const [r] = await openRows();
    expect(
      (await post(`/v1/admin/buyer-reports/${r!.id}/hide-item`, admin, { reason: "Not an item" })).status,
    ).toBe(409);
  });
});

describe("Help's contact", () => {
  it("is empty until a super admin saves a Telegram username", async () => {
    expect((await call("/v1/help", buyer)).body).toEqual({ contact: null });
    const put = (who: User, values: string[]) =>
      call("/v1/admin/settings/support_contact", who, { method: "PUT", body: JSON.stringify({ values }) });
    expect((await put(support, ["@yenestore_help"])).status).toBe(403);
    expect((await put(admin, ["not a username"])).status).toBe(422);
    expect((await put(admin, ["a", "b"])).status).toBe(422);
    const saved = await put(admin, ["  @yenestore_help "]);
    expect(saved.status).toBe(200);
    expect(saved.body.support_contact).toEqual(["yenestore_help"]);
    expect((await call("/v1/help", buyer)).body).toEqual({ contact: "yenestore_help" });
    expect((await put(admin, ["https://t.me/YeneHelp"])).body.support_contact).toEqual(["YeneHelp"]);
    // Taken away again: allowed for this one list.
    expect((await put(admin, [])).status).toBe(200);
    expect((await call("/v1/help", buyer)).body).toEqual({ contact: null });
    // The other lists still need at least one line.
    expect(
      (
        await put(admin, []).then(() =>
          call("/v1/admin/settings/cities", admin, { method: "PUT", body: JSON.stringify({ values: [] }) }),
        )
      ).status,
    ).toBe(422);
  });
});
