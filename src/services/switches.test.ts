import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { applications, auditLog, outbox, platformStaff, shops } from "../db/schema";
import { ApiError } from "../lib/errors";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder } from "./orders";
import { createProduct } from "./manage-catalogue";
import { createUpload } from "./storage";
import { clearSwitchCache, isOn, setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
const call = (path: string, u: User, method = "GET", data?: unknown) =>
  app.request(path, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
const flip = (u: User, key: string, on: boolean, note?: string) =>
  call(`/v1/admin/switches/${key}`, u, "PUT", { on, note: note ?? null });

let boss: User, reviewer: User, owner: User, buyer: User;
let s: TestShop;

const order = () => ({
  items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: 50_000 }],
  fulfilment: "pickup" as const,
});

async function failsWith(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
}

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  [boss, reviewer, owner, buyer] = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
  await db.insert(platformStaff).values([
    { userId: boss.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  s = await makeShop("bole", owner, [{ name: "Case", priceSantim: 50_000, stock: 5 }]);
});

describe("feature switches", () => {
  it("has expected defaults (core features on, optional sign-up checks off), and only a super admin can see or change them", async () => {
    const pub = await call("/v1/switches", buyer);
    expect(await pub.json()).toEqual({
      off: [
        "signup_proof",
        "signup_tin",
        "signup_pin",
        "signup_shop_photo",
        "signup_review",
        "signup_terms",
        "signup_approval",
        "signup_reapply_wait",
        "photo_search",
      ],
    });
    const list = (await (await call("/v1/admin/switches", boss)).json()) as {
      switches: Array<{ key: string; on: boolean }>;
    };
    expect(list.switches.map((x) => x.key)).toEqual([
      "signups",
      "no_licence",
      "signup_proof",
      "signup_tin",
      "signup_pin",
      "signup_shop_photo",
      "signup_review",
      "signup_terms",
      "signup_approval",
      "signup_reapply_wait",
      "ordering",
      "opening",
      "team_invites",
      "uploads",
      "share_kit",
      "new_buyers",
      "delivery",
      "products",
      "excel",
      "order_alerts",
      "marketplace",
      "reviews",
      "item_alerts",
      "follows",
      "verified",
      "ads",
      "foryou",
      "channels",
      "questions",
      "saved",
      "posts_to_items",
      "group_buy",
      "deals",
      "share_earn",
      "wholesale",
      "sell_one",
      "auctions",
      "photo_search",
    ]);
    const startsOff = (key: string) => key.startsWith("signup_") || key === "photo_search";
    expect(list.switches.filter((x) => !startsOff(x.key)).every((x) => x.on)).toBe(true);
    expect(list.switches.filter((x) => startsOff(x.key)).every((x) => !x.on)).toBe(true);

    for (const u of [reviewer, owner, buyer]) {
      expect((await call("/v1/admin/switches", u)).status).toBe(403);
      expect((await flip(u, "ordering", false)).status).toBe(403);
    }
    expect(await isOn("ordering")).toBe(true);
    expect((await flip(boss, "everything", false)).status).toBe(404);
  });

  it("ordering off stops new orders everywhere, but orders already placed carry on", async () => {
    const before = await placeOrder(s.shop, s.shopId, buyer, order());
    const res = await flip(boss, "ordering", false, "  Fixing a stock problem ");
    expect(res.status).toBe(200);
    const row = (
      (await res.json()) as { switches: Array<{ key: string; on: boolean; note: string | null }> }
    ).switches.find((x) => x.key === "ordering");
    expect(row).toMatchObject({ on: false, note: "Fixing a stock problem" });
    expect(await (await call("/v1/switches", buyer)).json()).toEqual({
      off: [
        "signup_proof",
        "signup_tin",
        "signup_pin",
        "signup_shop_photo",
        "signup_review",
        "signup_terms",
        "signup_approval",
        "signup_reapply_wait",
        "ordering",
        "photo_search",
      ],
    });

    await failsWith(placeOrder(s.shop, s.shopId, buyer, order()), "feature_off");
    // The shop can still move the order it already has.
    await changeStatus(s.shop, s.shopId, before.id, "confirmed", { kind: "staff", userId: owner.id });

    // The same position pressed again records nothing new.
    await flip(boss, "ordering", false, "Fixing a stock problem");
    await flip(boss, "ordering", true);
    const placed = await placeOrder(s.shop, s.shopId, buyer, order());
    expect(placed.number).toBe(2);
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, "platform.switch"));
    expect(rows.map((r) => r.data)).toEqual([
      { key: "ordering", on: false, note: "Fixing a stock problem" },
      { key: "ordering", on: true, note: null },
    ]);
  });

  it("sign-ups and no-licence sellers", async () => {
    const seller = await makeUser();
    await flip(boss, "signups", false);
    const closed = await call("/v1/apply", seller, "PUT", { shopName: "Kidus Fashion" });
    expect(closed.status).toBe(503);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe("feature_off");

    await flip(boss, "signups", true);
    await flip(boss, "no_licence", false);
    expect((await call("/v1/apply", seller, "PUT", { shopName: "Kidus Fashion", proof: "id" })).status).toBe(
      503,
    );
    expect(
      (await call("/v1/apply", seller, "PUT", { shopName: "Kidus Fashion", proof: "licence" })).status,
    ).toBe(200);
  });

  it("someone already on the ID path keeps it, and a request asked for more can send its photo", async () => {
    const seller = await makeUser();
    expect((await call("/v1/apply", seller, "PUT", { shopName: "Selam Kitchen", proof: "id" })).status).toBe(
      200,
    );
    await flip(boss, "no_licence", false);
    // Saving the form again (the app always sends the proof it shows) still works.
    expect((await call("/v1/apply", seller, "PUT", { proof: "id", area: "Piassa" })).status).toBe(200);

    await db.update(applications).set({ status: "needs_info" }).where(eq(applications.userId, seller.id));
    await flip(boss, "uploads", false);
    const res = await call("/v1/apply/uploads", seller, "POST", { kind: "id", contentType: "image/webp" });
    // Storage isn't running in tests, so it fails later, but never because of the switch.
    expect(((await res.json()) as { error?: { code: string } }).error?.code).not.toBe("feature_off");
    await db.update(applications).set({ status: "draft" }).where(eq(applications.userId, seller.id));
    const draft = await call("/v1/apply/uploads", seller, "POST", { kind: "id", contentType: "image/webp" });
    expect(((await draft.json()) as { error: { code: string } }).error.code).toBe("feature_off");
  });

  it("with sign-ups and no-licence closed, a request asked for more still comes back; a new ID one doesn't", async () => {
    await setSwitch(boss.id, "signup_proof", true, null);
    await setSwitch(boss.id, "signup_approval", true, null);
    const [back, fresh] = await Promise.all([makeUser(), makeUser()]);
    const done = {
      shopName: "Selam Kitchen",
      shopType: "general" as const,
      city: "Adama",
      proof: "id" as const,
    };
    await db.insert(applications).values([
      { ...done, userId: back.id, proofKey: "papers/x.webp", lat: 8.54, lng: 39.27, status: "needs_info" },
      { ...done, userId: fresh.id, proofKey: "papers/y.webp", lat: 8.54, lng: 39.27, status: "draft" },
    ]);
    await flip(boss, "signups", false);
    await flip(boss, "no_licence", false);
    expect((await call("/v1/apply/submit", back, "POST", { agree: true })).status).toBe(200);
    const refused = await call("/v1/apply/submit", fresh, "POST", { agree: true });
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("feature_off");
    // Sign-ups back on, ID still closed: the ID draft is still refused.
    await flip(boss, "signups", true);
    const still = await call("/v1/apply/submit", fresh, "POST", { agree: true });
    expect(((await still.json()) as { error: { code: string } }).error.code).toBe("feature_off");
  });

  it("new buyers, delivery, new products, Excel files and bot order alerts", async () => {
    // Someone who has ordered before keeps ordering; a first order is refused.
    await placeOrder(s.shop, s.shopId, buyer, order());
    await flip(boss, "new_buyers", false);
    const newcomer = await makeUser();
    await failsWith(placeOrder(s.shop, s.shopId, newcomer, order()), "feature_off");
    await placeOrder(s.shop, s.shopId, buyer, order());
    // An earlier order at any shop counts, not only this one.
    const elsewhere = await makeShop("elsewhere", await makeUser(), [
      { name: "Cap", priceSantim: 50_000, stock: 5 },
    ]);
    await placeOrder(elsewhere.shop, elsewhere.shopId, buyer, {
      items: [{ variantId: elsewhere.variants[0]!, qty: 1, priceSantim: 50_000 }],
      fulfilment: "pickup",
    });
    await flip(boss, "new_buyers", true);

    // Delivery off: pickup still works, delivery is refused.
    await flip(boss, "delivery", false);
    const delivery = {
      ...order(),
      fulfilment: "delivery" as const,
      zoneId: s.zoneId,
      address: "Bole",
      deliveryFeeSantim: 0,
    };
    await failsWith(placeOrder(s.shop, s.shopId, buyer, delivery), "feature_off");
    await placeOrder(s.shop, s.shopId, buyer, order());
    await flip(boss, "delivery", true);

    await flip(boss, "products", false);
    await failsWith(createProduct(s.shop, s.shopId, owner.id, {} as never), "feature_off");

    await flip(boss, "excel", false);
    const file = await call("/v1/admin/reports/excel", boss, "POST", {
      from: "2026-12-01",
      to: "2026-12-31",
    });
    expect(((await file.json()) as { error: { code: string } }).error.code).toBe("feature_off");

    // Bot order alerts off: the buyer still hears, the shop doesn't.
    await db.delete(outbox);
    await flip(boss, "order_alerts", false);
    // A second shop, so the first one's held stock doesn't get in the way.
    const [fresh, owner2] = await Promise.all([makeUser(), makeUser()]);
    const s2 = await makeShop("kidus", owner2, [{ name: "Shirt", priceSantim: 50_000, stock: 5 }]);
    await placeOrder(s2.shop, s2.shopId, fresh, {
      items: [{ variantId: s2.variants[0]!, qty: 1, priceSantim: 50_000 }],
      fulfilment: "pickup",
    });
    const to = (await db.select().from(outbox)).map((r) => r.chatId);
    expect(to).toContain(fresh.id);
    expect(to).not.toContain(owner2.id);
  });

  it("opening new shops, and the share kit", async () => {
    await db.update(shops).set({ status: "setup", phone: "+251911223344" }).where(eq(shops.id, s.shopId));
    await flip(boss, "opening", false);
    expect((await call("/v1/manage/bole/open", owner, "POST")).status).toBe(503);

    // Opening works again, but with the share kit off the bot sends nothing.
    await flip(boss, "opening", true);
    await flip(boss, "share_kit", false);
    expect((await call("/v1/manage/bole/open", owner, "POST")).status).toBe(200);
    expect(await db.select().from(outbox).where(eq(outbox.chatId, owner.id))).toEqual([]);
    expect((await call("/v1/manage/bole/share/send", owner, "POST")).status).toBe(503);
    // The page with the link and QR code still opens.
    expect((await call("/v1/manage/bole/share", owner)).status).toBe(200);
  });

  it("team invites: no new links, and unused ones stop working", async () => {
    const made = await call("/v1/manage/bole/team/invites", owner, "POST", { role: "staff" });
    const token = ((await made.json()) as { link: string }).link.split("join_")[1]!;
    await flip(boss, "team_invites", false);
    expect((await call("/v1/manage/bole/team/invites", owner, "POST", { role: "staff" })).status).toBe(503);
    const joiner = await makeUser();
    expect((await call(`/v1/join/${token}`, joiner)).status).toBe(503);
    expect((await call(`/v1/join/${token}`, joiner, "POST")).status).toBe(503);
    await flip(boss, "team_invites", true);
    expect((await call(`/v1/join/${token}`, joiner, "POST")).status).toBe(200);
  });

  it("photo uploads", async () => {
    await flip(boss, "uploads", false);
    await failsWith(createUpload(s.shopId, "product", "image/webp"), "feature_off");
  });
});
