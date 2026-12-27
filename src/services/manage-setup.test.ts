import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auditLog,
  deliveryZones,
  outbox,
  products,
  shopCodes,
  shopMembers,
  shops,
  variantStock,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { qrPng } from "./manage-setup";
import { resolveShop } from "./shops";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const put = (path: string, user: User, data: unknown) =>
  call(path, user, { method: "PUT", body: JSON.stringify(data) });
const post = (path: string, user: User) => call(path, user, { method: "POST" });
// Test responses are read loosely; the assertions check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let owner: User, manager: User, staff: User, stranger: User;
let S: TestShop;

async function outboxFor(chatId: number) {
  return db.select().from(outbox).where(eq(outbox.chatId, chatId)).orderBy(outbox.id);
}

beforeEach(async () => {
  await resetDb();
  [owner, manager, staff, stranger] = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
  // A shop just approved: in setup, no phone yet, one product in stock, pickup on.
  S = await makeShop("kidus", owner!, [{ name: "Scarf", priceSantim: 50_000, stock: 2 }], {
    status: "setup",
    phone: null,
    type: "clothes",
  });
  await db.insert(shopMembers).values([
    { shopId: S.shopId, userId: manager!.id, role: "manager" },
    { shopId: S.shopId, userId: staff!.id, role: "staff" },
  ]);
});

describe("setup checklist", () => {
  it("shows what is done and what is left", async () => {
    const res = await call("/v1/manage/kidus/setup", staff);
    expect(res.status).toBe(200);
    const s = await json(res);
    expect(s.required).toEqual({ link: true, look: true, product: true, delivery: true, contact: false });
    expect(s.done).toBe(4);
    expect(s.total).toBe(5);
    expect(s.canOpen).toBe(false);
    expect(s.link).toBe("http://localhost:4100/kidus");
    expect(s.optional).toEqual({ logo: false, policies: false, team: true });
    expect((await call("/v1/manage/kidus/setup", stranger)).status).toBe(403);
  });

  it("counts only a visible product buyers can still order", async () => {
    const check = async () => (await json(await call("/v1/manage/kidus/setup", owner))).required.product;
    // All stock held by unconfirmed orders: nothing left to buy.
    await db.update(variantStock).set({ held: 2 }).where(eq(variantStock.variantId, S.variants[0]!));
    expect(await check()).toBe(false);
    await db.update(variantStock).set({ held: 0 }).where(eq(variantStock.variantId, S.variants[0]!));
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, S.shopId));
    expect(await check()).toBe(false);
    await db.update(products).set({ status: "active" }).where(eq(products.shopId, S.shopId));
    expect(await check()).toBe(true);
  });

  it("needs a delivery area that is on, or pickup with an address", async () => {
    const check = async () => (await json(await call("/v1/manage/kidus/setup", owner))).required.delivery;
    await db.update(shops).set({ pickupEnabled: false }).where(eq(shops.id, S.shopId));
    expect(await check()).toBe(true); // delivery on, Bole area on
    await db.update(deliveryZones).set({ active: false }).where(eq(deliveryZones.shopId, S.shopId));
    expect(await check()).toBe(false);
    await db.update(shops).set({ pickupEnabled: true, pickupAddress: " " }).where(eq(shops.id, S.shopId));
    expect(await check()).toBe(false);
    await db.update(shops).set({ pickupAddress: "Bole Road" }).where(eq(shops.id, S.shopId));
    expect(await check()).toBe(true);
  });
});

describe("contact and policies", () => {
  it("offers the owner's own number until a shop phone is chosen", async () => {
    const before = await json(call("/v1/manage/kidus/contact", owner));
    expect(before).toEqual({ phone: null, hoursText: null, suggestedPhone: owner.phone });
    const saved = await put("/v1/manage/kidus/contact", owner, {
      phone: "0911223344",
      hoursText: "Mon\nSat  9–19",
    });
    expect(await json(saved)).toMatchObject({ phone: "+251911223344", hoursText: "Mon Sat 9–19" });
    expect((await json(call("/v1/manage/kidus/contact", owner))).suggestedPhone).toBeNull();
  });

  it("never shows a manager the owner's own number", async () => {
    const seen = await json(call("/v1/manage/kidus/contact", manager));
    expect(seen).toEqual({ phone: null, hoursText: null, suggestedPhone: null });
    expect(JSON.stringify(seen)).not.toContain(owner.phone!);
  });

  it("saves the phone in one format and refuses a wrong one", async () => {
    const bad = await put("/v1/manage/kidus/contact", manager, { phone: "12345", hoursText: null });
    expect(bad.status).toBe(422);
    const ok = await put("/v1/manage/kidus/contact", manager, {
      phone: "0911 223 344",
      hoursText: "  Mon–Sat 9–19 ",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      phone: "+251911223344",
      hoursText: "Mon–Sat 9–19",
      suggestedPhone: null,
    });
    expect(
      (await put("/v1/manage/kidus/contact", staff, { phone: "0911223344", hoursText: null })).status,
    ).toBe(403);
    const long = await put("/v1/manage/kidus/policies", owner, { policyText: "x".repeat(1501) });
    expect(long.status).toBe(422);
    const p = await put("/v1/manage/kidus/policies", owner, { policyText: "  7 days to return.  " });
    expect(await p.json()).toEqual({ policyText: "7 days to return." });
    const cleared = await put("/v1/manage/kidus/policies", owner, { policyText: "   " });
    expect(await cleared.json()).toEqual({ policyText: null });
  });
});

describe("opening the shop", () => {
  it("refuses until the needed steps are done, then opens once and sends the share kit", async () => {
    const early = await post("/v1/manage/kidus/open", owner);
    expect(early.status).toBe(409);
    expect((await db.select().from(shops).where(eq(shops.id, S.shopId)))[0]!.status).toBe("setup");

    await put("/v1/manage/kidus/contact", owner, { phone: "0911223344", hoursText: null });
    expect((await post("/v1/manage/kidus/open", manager)).status).toBe(403);
    const res = await post("/v1/manage/kidus/open", owner);
    expect(res.status).toBe(200);
    expect((await json(res)).status).toBe("open");

    const [shop] = await db.select().from(shops).where(eq(shops.id, S.shopId));
    expect(shop!.status).toBe("open");
    expect(shop!.openedAt).not.toBeNull();
    const kit = await outboxFor(owner.id);
    expect(kit.map((m) => m.method)).toEqual(["sendMessage", "sendQrPhoto", "sendMessage"]);
    // The QR code prints the short link.
    expect(String(kit[1]!.payload.link)).toBe("http://localhost:4100/kidus");
    // The post to forward uses a plain link button, never a Mini App button.
    const buttons = (
      kit[2]!.payload.reply_markup as { inline_keyboard: Array<Array<Record<string, string>>> }
    ).inline_keyboard;
    expect(buttons[0]![0]!.url).toMatch(/\?startapp=kidus$/);
    expect(buttons[0]![0]).not.toHaveProperty("web_app");

    // Pressing again changes nothing and sends nothing more.
    expect((await post("/v1/manage/kidus/open", owner)).status).toBe(200);
    expect(await outboxFor(owner.id)).toHaveLength(3);
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, "shop.open"));
    expect(audits).toHaveLength(1);

    // Buyers now see it, with the contact details.
    const seen = await call("/v1/shops/kidus", stranger);
    expect(seen.status).toBe(200);
    expect((await json(seen)).shop.phone).toBe("+251911223344");
  });

  it("opens only once when pressed twice at the same moment", async () => {
    await put("/v1/manage/kidus/contact", owner, { phone: "0911223344", hoursText: null });
    const results = await Promise.all([
      post("/v1/manage/kidus/open", owner),
      post("/v1/manage/kidus/open", owner),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await outboxFor(owner.id)).toHaveLength(3);
  });

  it("opens a shop whose name has an emoji right where the bot's button text is cut", async () => {
    // "Open " + 54 letters + 📱 is 61 units: a plain cut at 60 would keep half of the emoji, and
    // the database would refuse the share kit, so the whole open would fail.
    await db
      .update(shops)
      .set({ name: `${"A".repeat(54)}📱` })
      .where(eq(shops.id, S.shopId));
    await put("/v1/manage/kidus/contact", owner, { phone: "0911223344", hoursText: null });
    const res = await post("/v1/manage/kidus/open", owner);
    expect(res.status).toBe(200);
    const kit = await outboxFor(owner.id);
    const buttons = (
      kit[2]!.payload.reply_markup as { inline_keyboard: Array<Array<Record<string, string>>> }
    ).inline_keyboard;
    expect(buttons[0]![0]!.text).toBe(`Open ${"A".repeat(54)}`);
  });

  it("keeps the shop hidden from buyers while it is set up", async () => {
    expect((await call("/v1/shops/kidus", stranger)).status).toBe(404);
  });
});

describe("share kit", () => {
  it("is ready only once the shop is open, and can be sent again", async () => {
    expect((await call("/v1/manage/kidus/share", owner)).status).toBe(409);
    await db.update(shops).set({ status: "open", phone: "+251911223344" }).where(eq(shops.id, S.shopId));
    const res = await call("/v1/manage/kidus/share", staff);
    expect(res.status).toBe(200);
    const kit = await json(res);
    expect(kit.link).toBe("http://localhost:4100/kidus");
    expect(kit.qr).toMatch(/^data:image\/png;base64,/);
    expect(kit.post).toContain(kit.link);

    expect((await post("/v1/manage/kidus/share/send", staff)).status).toBe(200);
    expect((await outboxFor(staff.id)).map((m) => m.method)).toEqual([
      "sendMessage",
      "sendQrPhoto",
      "sendMessage",
    ]);
    // Pressed again within the minute: queued once.
    await post("/v1/manage/kidus/share/send", staff);
    expect(await outboxFor(staff.id)).toHaveLength(3);
  });

  it("makes a real PNG QR picture", async () => {
    const png = await qrPng("https://t.me/yenestorebot?startapp=kidus");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.length).toBeGreaterThan(1000);
  });
});

describe("changing the shop link", () => {
  it("lets the owner pick a free code during setup; the old link keeps opening this shop", async () => {
    const free = await json(call("/v1/manage/kidus/setup/code-check?c=kidus-fashion", owner));
    expect(free).toMatchObject({ available: true, problem: null });
    expect((await call("/v1/manage/kidus/setup/code-check?c=x", manager)).status).toBe(403);

    const res = await put("/v1/manage/kidus/setup/code", owner, { code: "kidus-fashion" });
    expect(res.status).toBe(200);
    expect((await json(res)).code).toBe("kidus-fashion");
    expect((await resolveShop("kidus-fashion")).shopId).toBe(S.shopId);
    // The approval message gave out the old link: it must never open another shop.
    expect((await resolveShop("kidus")).shopId).toBe(S.shopId);
    const codes = await db.select().from(shopCodes).where(eq(shopCodes.shopId, S.shopId));
    expect(codes.map((c) => c.code).sort()).toEqual(["kidus", "kidus-fashion"]);
    const other = await makeUser();
    await makeShop("selam", other, [], { status: "setup" });
    expect((await put("/v1/manage/selam/setup/code", other, { code: "kidus" })).status).toBe(422);
    // Going back to its own old link needs no new name.
    expect((await put("/v1/manage/kidus-fashion/setup/code", owner, { code: "kidus" })).status).toBe(200);
    expect(await db.select().from(shopCodes).where(eq(shopCodes.shopId, S.shopId))).toHaveLength(2);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "shop.code")))[0]!.data).toEqual({
      from: "kidus",
      to: "kidus-fashion",
    });
  });

  it("refuses taken, reserved and badly formed codes", async () => {
    await makeShop("bole", stranger, []);
    for (const code of ["bole", "admin", "joinme", "Kidus", "ab", "a--b"]) {
      const check = await json(call(`/v1/manage/kidus/setup/code-check?c=${code}`, owner));
      expect(check.available, code).toBe(false);
      const res = await put("/v1/manage/kidus/setup/code", owner, { code });
      expect(res.status, code).toBe(422);
    }
    expect((await resolveShop("kidus")).shopId).toBe(S.shopId);
  });

  it("holds at most 5 links, and only the owner changes them", async () => {
    expect((await put("/v1/manage/kidus/setup/code", manager, { code: "kidus-two" })).status).toBe(403);
    let current = "kidus";
    for (const next of ["kidus-a", "kidus-b", "kidus-c", "kidus-d"]) {
      expect((await put(`/v1/manage/${current}/setup/code`, owner, { code: next })).status, next).toBe(200);
      current = next;
    }
    const sixth = await put(`/v1/manage/${current}/setup/code`, owner, { code: "kidus-e" });
    expect(sixth.status).toBe(422);
    expect(await db.select().from(shopCodes).where(eq(shopCodes.shopId, S.shopId))).toHaveLength(5);
    // The live check says so before the owner presses Save; an old link of its own is still fine.
    expect(await json(call(`/v1/manage/${current}/setup/code-check?c=kidus-e`, owner))).toMatchObject({
      available: false,
    });
    expect(await json(call(`/v1/manage/${current}/setup/code-check?c=kidus-a`, owner))).toMatchObject({
      available: true,
    });
  });

  it("can't be changed after the shop opens", async () => {
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, S.shopId));
    const res = await put("/v1/manage/kidus/setup/code", owner, { code: "kidus-two" });
    expect(res.status).toBe(409);
    expect((await resolveShop("kidus")).shopId).toBe(S.shopId);
  });

  it("gives one code to one shop when two ask at the same moment", async () => {
    const other = await makeUser();
    const T = await makeShop("selam", other, [], { status: "setup" });
    const results = await Promise.all([
      put("/v1/manage/kidus/setup/code", owner, { code: "addis-shop" }),
      put("/v1/manage/selam/setup/code", other, { code: "addis-shop" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    const holders = await db.select().from(shopCodes).where(eq(shopCodes.code, "addis-shop"));
    expect(holders).toHaveLength(1);
    const [n] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(shops)
      .where(and(eq(shops.code, "addis-shop")));
    expect(n!.n).toBe(1);
    expect([S.shopId, T.shopId]).toContain(holders[0]!.shopId);
  });
});
