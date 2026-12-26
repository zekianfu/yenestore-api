import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import {
  auditLog,
  buyerBlocks,
  jobs,
  outbox,
  platformSettings,
  platformStaff,
  shopCodes,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { makeShop, makeUser, resetDb } from "../test/fixtures";
import { both, pick } from "../lib/say";
import { buyerOrderPlaced, buyerStatusChanged, type OrderInfo } from "./messages";
import { cancelJobs, queueMessage, scheduleJob } from "./queue";
import { cityList, getSetting, OTHER_CITY, setSetting } from "./settings";
import {
  alertRecipients,
  isPlatformStaff,
  membershipsOf,
  publicShop,
  requireMember,
  resolveShop,
  resolveVisibleShop,
  roleIn,
} from "./shops";
import { getUser, setCanMessage, setVerifiedPhone, upsertTelegramUser } from "./users";

beforeEach(resetDb);

describe("users", () => {
  it("creates a user from Telegram and refreshes the name without touching phone or language", async () => {
    const u = await upsertTelegramUser({ id: 77, first_name: "Abel", allows_write_to_pm: true });
    expect(u).toMatchObject({ id: 77, firstName: "Abel", canMessage: true, phone: null });
    await db
      .update((await import("../db/schema")).users)
      .set({ language: "am", phone: "+251911111111" })
      .where(sql`id = 77`);
    const again = await upsertTelegramUser({ id: 77, first_name: "Abel K", last_name: "Kebede" });
    expect(again).toMatchObject({
      firstName: "Abel K",
      lastName: "Kebede",
      language: "am",
      phone: "+251911111111",
    });
  });

  it("never turns 'can message' off from Telegram's sign-in (Telegram only reports it when true)", async () => {
    await upsertTelegramUser({ id: 78, first_name: "A", allows_write_to_pm: true });
    const again = await upsertTelegramUser({ id: 78, first_name: "A" });
    expect(again.canMessage).toBe(true);
  });

  it("cuts very long Telegram names to the column size", async () => {
    const u = await upsertTelegramUser({ id: 79, first_name: "x".repeat(300), username: "u".repeat(100) });
    expect(u.firstName).toHaveLength(128);
    expect(u.username).toHaveLength(64);
  });

  it("marks someone unreachable and reachable again", async () => {
    const u = await makeUser();
    await setCanMessage(u.id, false);
    expect((await getUser(u.id))!.unreachableAt).not.toBeNull();
    await setCanMessage(u.id, true);
    expect(await getUser(u.id)).toMatchObject({ canMessage: true, unreachableAt: null });
  });

  it("a person blocked on all shops who checks a new number gets that number blocked too", async () => {
    const u = await makeUser({ phone: "+251911000001" });
    await db.insert(buyerBlocks).values({ shopId: null, userId: u.id, phone: u.phone, reason: "platform" });
    await setVerifiedPhone(u.id, "+251911000002");
    const phones = (
      await db.select({ phone: buyerBlocks.phone }).from(buyerBlocks).where(eq(buyerBlocks.userId, u.id))
    ).map((r) => r.phone);
    expect(phones.sort()).toEqual(["+251911000001", "+251911000002"]);
  });

  it("a number the super admin freed stays free when the person shares it again", async () => {
    // Blocked on all shops under an old number; the admin removed the block on the current one.
    const u = await makeUser({ phone: "+251911000012" });
    await db
      .insert(buyerBlocks)
      .values({ shopId: null, userId: u.id, phone: "+251911000011", reason: "platform" });
    await setVerifiedPhone(u.id, "+251911000012");
    const phones = (
      await db.select({ phone: buyerBlocks.phone }).from(buyerBlocks).where(eq(buyerBlocks.userId, u.id))
    ).map((r) => r.phone);
    expect(phones).toEqual(["+251911000011"]);
  });

  it("a block by one shop never spreads to a new number", async () => {
    const owner = await makeUser();
    const s = await makeShop("block-shop", owner, []);
    const u = await makeUser({ phone: "+251911000013" });
    await db.insert(buyerBlocks).values({ shopId: s.shopId, userId: u.id, phone: u.phone, reason: "shop" });
    await setVerifiedPhone(u.id, "+251911000014");
    expect(await db.select().from(buyerBlocks).where(eq(buyerBlocks.userId, u.id))).toHaveLength(1);
  });

  it("opening the app with messages allowed makes an unreachable person reachable again", async () => {
    const u = await makeUser();
    await setCanMessage(u.id, false);
    await upsertTelegramUser({ id: u.id, first_name: "Back", allows_write_to_pm: true });
    expect(await getUser(u.id)).toMatchObject({ canMessage: true, unreachableAt: null });
    await setCanMessage(u.id, false);
    await upsertTelegramUser({ id: u.id, first_name: "Back" });
    expect((await getUser(u.id))!.unreachableAt).not.toBeNull();
  });

  it("checking the same number again adds nothing, and unblocked people add nothing", async () => {
    const blocked = await makeUser({ phone: "+251911000003" });
    await db
      .insert(buyerBlocks)
      .values({ shopId: null, userId: blocked.id, phone: blocked.phone, reason: "platform" });
    await setVerifiedPhone(blocked.id, "+251911000003");
    const free = await makeUser({ phone: "+251911000004" });
    await setVerifiedPhone(free.id, "+251911000005");
    expect((await db.select().from(buyerBlocks)).length).toBe(1);
    expect((await getUser(free.id))!.phone).toBe("+251911000005");
  });
});

describe("message queue and timed jobs", () => {
  it("queues a message once per key, as plain text with no link previews", async () => {
    const msg = {
      chatId: 5,
      text: "<b>hi</b>",
      dedupeKey: "k1",
      buttons: [[{ text: "Open", url: "https://t.me/x" }]],
    };
    await queueMessage(db, msg);
    await queueMessage(db, msg);
    const rows = await db.select().from(outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({
      text: "<b>hi</b>",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: msg.buttons },
    });
    expect(rows[0]!.payload).not.toHaveProperty("parse_mode");
  });

  it("messages without a key are all queued", async () => {
    await queueMessage(db, { chatId: 5, text: "a" });
    await queueMessage(db, { chatId: 5, text: "a" });
    expect(await db.select().from(outbox)).toHaveLength(2);
  });

  it("a message queued in a transaction that fails is never sent", async () => {
    await expect(
      db.transaction(async (tx) => {
        await queueMessage(tx, { chatId: 5, text: "ghost" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(outbox)).toHaveLength(0);
  });

  it("schedules a job once per key, and cancels only pending jobs", async () => {
    const runAt = new Date(Date.now() + 60_000);
    await scheduleJob(db, { kind: "order.remind", runAt, payload: { orderId: 1 }, dedupeKey: "o1:remind" });
    await scheduleJob(db, { kind: "order.remind", runAt, payload: { orderId: 1 }, dedupeKey: "o1:remind" });
    await scheduleJob(db, {
      kind: "order.auto_cancel",
      runAt,
      payload: { orderId: 1 },
      dedupeKey: "o1:cancel",
    });
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.dedupeKey, "o1:cancel"));
    await cancelJobs(db, ["o1:remind", "o1:cancel", "missing"]);
    await cancelJobs(db, []);
    const rows = await db
      .select({ key: jobs.dedupeKey, status: jobs.status })
      .from(jobs)
      .orderBy(jobs.dedupeKey);
    expect(rows).toEqual([
      { key: "o1:cancel", status: "failed" },
      { key: "o1:remind", status: "done" },
    ]);
  });
});

describe("platform settings", () => {
  it("uses the built-in lists until someone edits one; Other always ends the cities", async () => {
    expect(await getSetting("cities")).toContain("Addis Ababa");
    const cities = await cityList();
    expect(cities.at(-1)).toBe(OTHER_CITY);
    expect(cities.filter((c) => c === OTHER_CITY)).toHaveLength(1);
  });

  it("cleans a new list: trims, drops empty lines, repeats (any case) and Other; records who changed it", async () => {
    const admin = await makeUser();
    const out = await setSetting(admin.id, "cities", ["  Adama ", "", "adama", "Other", "Bahir   Dar"]);
    expect(out.cities).toEqual(["Adama", "Bahir Dar"]);
    expect(await cityList()).toEqual(["Adama", "Bahir Dar", OTHER_CITY]);
    const [log] = await db.select().from(auditLog);
    expect(log).toMatchObject({
      actorUserId: admin.id,
      action: "platform.setting",
      target: "setting:cities",
    });
  });

  it("refuses an empty list, too many lines and too long lines", async () => {
    const admin = await makeUser();
    await expect(setSetting(admin.id, "ask_reasons", ["   ", ""])).rejects.toMatchObject({ status: 422 });
    await expect(setSetting(admin.id, "cities", ["x".repeat(41)])).rejects.toMatchObject({ status: 422 });
    const many = Array.from({ length: 13 }, (_, i) => `Reason ${i}`);
    await expect(setSetting(admin.id, "decline_reasons", many)).rejects.toMatchObject({ status: 422 });
    expect(await db.select().from(platformSettings)).toHaveLength(0);
  });
});

describe("shops", () => {
  it("finds a shop by any code it has had, and 404s for unknown or malformed codes", async () => {
    const owner = await makeUser();
    const s = await makeShop("bole-mobile", owner, []);
    await db.insert(shopCodes).values({ code: "old-name", shopId: s.shopId });
    expect((await resolveShop("old-name")).shopId).toBe(s.shopId);
    await expect(resolveShop("nope")).rejects.toMatchObject({ status: 404 });
    await expect(resolveShop("../etc")).rejects.toMatchObject({ status: 404 });
  });

  it("buyers see open and paused shops, never shops in setup or closed", async () => {
    const owner = await makeUser();
    await makeShop("open-shop", owner, []);
    await makeShop("paused-shop", owner, [], { status: "paused" });
    await makeShop("setup-shop", owner, [], { status: "setup" });
    await makeShop("closed-shop", owner, [], { status: "closed" });
    await expect(resolveVisibleShop("open-shop")).resolves.toBeTruthy();
    await expect(resolveVisibleShop("paused-shop")).resolves.toBeTruthy();
    await expect(resolveVisibleShop("setup-shop")).rejects.toMatchObject({ status: 404 });
    await expect(resolveVisibleShop("closed-shop")).rejects.toMatchObject({ status: 404 });
  });

  it("checks the role at the moment of asking, with the same answer whether the shop exists or not", async () => {
    const owner = await makeUser();
    const staff = await makeUser();
    const s = await makeShop("team-shop", owner, []);
    await db.insert(shopMembers).values({ shopId: s.shopId, userId: staff.id, role: "staff" });
    expect((await requireMember(staff.id, "team-shop")).role).toBe("staff");
    await expect(requireMember(staff.id, "team-shop", ["owner"])).rejects.toMatchObject({ status: 403 });
    await expect(requireMember(staff.id, "no-such-shop")).rejects.toMatchObject({
      status: 403,
      message: "Not available.",
    });
    await db.delete(shopMembers).where(eq(shopMembers.userId, staff.id));
    await expect(requireMember(staff.id, "team-shop")).rejects.toMatchObject({ status: 403 });
    expect(await roleIn(staff.id, s.shopId)).toBeNull();
    expect(await roleIn(owner.id, s.shopId)).toBe("owner");
  });

  it("alerts go to the shop's team only", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const [manager, staff] = [await makeUser(), await makeUser()];
    const sa = await makeShop("shop-a", a, []);
    await makeShop("shop-b", b, []);
    await db.insert(shopMembers).values([
      { shopId: sa.shopId, userId: manager.id, role: "manager" },
      { shopId: sa.shopId, userId: staff.id, role: "staff" },
    ]);
    expect((await alertRecipients(sa.shopId)).sort()).toEqual([a.id, manager.id, staff.id].sort());
  });

  it("lists the shops a person works in, by name", async () => {
    const u = await makeUser();
    await makeShop("zeta-shop", u, [], { name: "Zeta" });
    await makeShop("alpha-shop", u, [], { name: "Alpha" });
    expect((await membershipsOf(u.id)).map((m) => m.name)).toEqual(["Alpha", "Zeta"]);
  });

  it("only super admins and reviewers decide on requests; support staff don't", async () => {
    const [sa, rv, sp, none] = [await makeUser(), await makeUser(), await makeUser(), await makeUser()];
    await db.insert(platformStaff).values([
      { userId: sa.id, role: "super_admin" },
      { userId: rv.id, role: "reviewer" },
      { userId: sp.id, role: "support" },
    ]);
    expect([
      await isPlatformStaff(sa.id),
      await isPlatformStaff(rv.id),
      await isPlatformStaff(sp.id),
      await isPlatformStaff(none.id),
    ]).toEqual([true, true, false, false]);
  });

  it("the buyer view of a shop hides pickup and delivery details that are switched off", async () => {
    const owner = await makeUser();
    const s = await makeShop("view-shop", owner, [], {
      pickupEnabled: false,
      deliveryEnabled: false,
      freeDeliveryAboveSantim: 100,
    });
    const [row] = await db.select().from(shops).where(eq(shops.id, s.shopId));
    const view = publicShop(row!);
    expect(view.pickupAddress).toBeNull();
    expect(view.freeDeliveryAboveSantim).toBeNull();
    expect(Object.keys(view)).not.toContain("id");
    // Exactly these fields reach buyers: a new internal field (plan, limits…) must be added here on purpose.
    expect(Object.keys(view).sort()).toMatchInlineSnapshot(`
      [
        "accentColor",
        "area",
        "city",
        "code",
        "deliveryEnabled",
        "deliveryTimeText",
        "freeDeliveryAboveSantim",
        "hoursText",
        "languages",
        "logoUrl",
        "maxQtyPerItem",
        "name",
        "pausedUntil",
        "phone",
        "pickupAddress",
        "pickupEnabled",
        "pickupHours",
        "policyText",
        "status",
        "type",
        "verified",
        "welcomeText",
      ]
    `);
    const [on] = await db
      .update(shops)
      .set({ pickupEnabled: true, deliveryEnabled: true, pickupAddress: "Bole Road" })
      .where(eq(shops.id, s.shopId))
      .returning();
    expect(publicShop(on!)).toMatchObject({ pickupAddress: "Bole Road", freeDeliveryAboveSantim: 100 });
  });
});

describe("bot message texts", () => {
  const shop = { code: "bole-mobile", name: "Bole <Mobile>", pickupAddress: "Bole Road" };
  const order: OrderInfo = {
    id: 9,
    publicId: "Ab12Cd34Ef",
    number: 3,
    status: "out_for_delivery",
    fulfilment: "delivery",
    totalSantim: 7175000,
    buyerName: "Hana",
    zoneName: "Bole",
    address: "Near Edna Mall",
    itemsLine: "1 × iPhone 13",
  };

  it("an order message keeps the shop's name exactly as typed and links to the order", () => {
    const m = buyerOrderPlaced(42, shop, order);
    expect(pick(m.text, "en")).toContain("Order #3 sent to Bole <Mobile>.");
    expect(pick(m.text, "en")).toContain("Total: 71,750 ETB, cash on delivery");
    // The same in Amharic, with the amount in birr and the shop name untouched.
    expect(pick(m.text, "am")).toContain("ትዕዛዝ #3 ወደ Bole <Mobile> ተልኳል።");
    expect(pick(m.text, "am")).toContain("71,750 ብር");
    expect(m.dedupeKey).toBe("o9:buyer:placed");
    const btn = m.buttons![0]![0] as { url: string };
    expect(btn.url).toContain("startapp=bole-mobile");
    expect(btn.url).toContain(order.publicId);
  });

  it("goes out in the language each person chose: Amharic, or English for everyone else", async () => {
    const am = await makeUser();
    const en = await makeUser();
    const om = await makeUser();
    await db.update(users).set({ language: "am" }).where(eq(users.id, am.id));
    await db.update(users).set({ language: "om" }).where(eq(users.id, om.id));
    // A group chat or someone never signed in: English.
    for (const chatId of [am.id, en.id, om.id, -100123, 999_999_999]) {
      await queueMessage(db, { ...buyerOrderPlaced(chatId, shop, order), dedupeKey: `lang-${chatId}` });
    }
    const rows = await db
      .select()
      .from(outbox)
      .where(sql`${outbox.dedupeKey} like 'lang-%'`);
    const textOf = (id: number) => {
      const p = rows.find((r) => r.chatId === id)!.payload as {
        text: string;
        reply_markup: { inline_keyboard: Array<Array<{ text: string }>> };
      };
      return { text: p.text, button: p.reply_markup.inline_keyboard[0]![0]!.text };
    };
    expect(textOf(am.id).text).toContain("ትዕዛዝ #3 ወደ Bole <Mobile> ተልኳል።");
    expect(textOf(am.id).button).toBe("ትዕዛዙን ይመልከቱ");
    for (const id of [en.id, om.id, -100123, 999_999_999]) {
      expect(textOf(id).text).toContain("Order #3 sent to Bole <Mobile>.");
      expect(textOf(id).button).toBe("View order");
    }
    // Plain text (typed by a person) goes out exactly as it is, in any language.
    await queueMessage(db, { chatId: am.id, text: "Hello from Yene Store", dedupeKey: "lang-plain" });
    const [plain] = await db.select().from(outbox).where(eq(outbox.dedupeKey, "lang-plain"));
    expect((plain!.payload as { text: string }).text).toBe("Hello from Yene Store");
  });

  it("a status message says the cash to have ready, once per status", () => {
    const m = buyerStatusChanged(42, shop, order, both("Rider: Abebe", "ጋላቢ፦ Abebe"));
    expect(pick(m.text, "am")).toMatch(/በመንገድ ላይ ነው። እባክዎ 71,750 ብር በጥሬ ገንዘብ ያዘጋጁ።\n\nጋላቢ፦ Abebe$/);
    expect(pick(m.text, "en")).toMatch(
      /on the way\. Please have 71,750 ETB in cash ready\.\n\nRider: Abebe$/,
    );
    expect(m.dedupeKey).toBe("o9:buyer:out_for_delivery");
    const unknown = buyerStatusChanged(42, shop, { ...order, status: "weird" });
    expect(pick(unknown.text, "en")).toBe("Order #3: weird");
  });
});
