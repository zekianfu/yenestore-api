import { and, eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  alertItems,
  itemAlerts,
  outbox,
  platformStaff,
  products,
  shops,
  users,
  variants,
  variantStock,
} from "../db/schema";
import { newProductPublicId } from "../lib/ids";
import { parseStartParam } from "../lib/start-param";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import {
  alertMessage,
  alertSweep,
  cursorAfter,
  decide,
  saveCursor,
  keepFromBot,
  letEndFromBot,
  ALERT_LIMIT,
} from "./alerts";
import { productSearchText } from "./catalogue";
import { FIND_VERSION, indexProducts } from "./find-index";
import { pick } from "../lib/say";
import { setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const json = async <T = Record<string, unknown>>(r: Response) => (await r.json()) as T;

let owner: User, buyer: User, other: User, admin: User;
let bole: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, buyer, other, admin] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Hana" }),
    makeUser({ name: "Other" }),
    makeUser({ name: "Zeki" }),
  ]);
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  bole = await makeShop(
    "bole-mobile",
    owner,
    [{ name: "iPhone 13 128 GB", priceSantim: 5_800_000, stock: 3 }],
    {
      area: "Bole",
      city: "Addis Ababa",
    },
  );
  // The sweep's cursor starts ten minutes back, so every aged change below is read.
  await db.execute(sql`insert into platform_settings (key, value) values ('alerts.sweep',
    jsonb_build_object('at', '2000-01-01T00:00:00Z', 'cursorAt', now() - interval '10 minutes', 'cursorId', 0))`);
});

/** Ages every change past the 30-second settle time and lets the sweep take its turn now. */
async function sweep() {
  await db.execute(sql`update products set updated_at = least(updated_at, now() - interval '40 seconds')`);
  await db.execute(
    sql`update variant_stock set updated_at = least(updated_at, now() - interval '40 seconds')`,
  );
  await db.execute(sql`update shops set updated_at = least(updated_at, now() - interval '40 seconds')`);
  await db.execute(
    sql`update platform_settings set value = value || '{"at":"2000-01-01T00:00:00Z"}' where key = 'alerts.sweep'`,
  );
  return alertSweep();
}

/** A product listed now (after any alert made before this call). */
async function addProduct(s: TestShop, name: string, priceSantim: number, stock: number) {
  const [p] = await db
    .insert(products)
    .values({
      shopId: s.shopId,
      publicId: newProductPublicId(),
      name,
      searchText: productSearchText(name),
      status: "active",
    })
    .returning();
  const [v] = await db
    .insert(variants)
    .values({ shopId: s.shopId, productId: p!.id, priceSantim })
    .returning();
  await db
    .insert(variantStock)
    .values({ shopId: s.shopId, variantId: v!.id, branchId: s.branchId, onHand: stock });
  return { productId: p!.id, variantId: v!.id, publicId: p!.publicId };
}

async function setStock(variantId: number, onHand: number) {
  await db
    .update(variantStock)
    .set({ onHand, updatedAt: sql`now()` })
    .where(eq(variantStock.variantId, variantId));
}

async function alertMessages() {
  return db
    .select({ chatId: outbox.chatId, payload: outbox.payload, key: outbox.dedupeKey })
    .from(outbox)
    .where(like(outbox.dedupeKey, "alert:%"))
    .orderBy(outbox.id);
}
const textOf = (m: { payload: unknown }) => (m.payload as { text: string }).text;

const save = (u: User, label: string, more: Record<string, unknown> = {}) =>
  call("/v1/alerts", as(u, "POST", { label, ...more }));

/**
 * Makes the alert look saved five minutes ago and every product so far listed ten minutes ago, so
 * only products added after this call are "new".
 */
async function backdate(id: number) {
  await db.execute(sql`update products set created_at = now() - interval '10 minutes'`);
  await db.execute(sql`update item_alerts set created_at = now() - interval '5 minutes',
    watch_from = now() - interval '5 minutes' where id = ${id}`);
}

describe("item alerts", () => {
  it("records what already matches without a message, and shows it in the app", async () => {
    const r = await save(buyer, "iPhone 13");
    expect(r.status).toBe(201);
    const { id } = await json<{ id: number }>(r);
    const [row] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(row).toMatchObject({ qualifies: true, reason: "existing" });
    expect(row!.notifiedAt).not.toBeNull();
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    const one = await json<{ items: Array<{ name: string; reason: string | null }> }>(
      await call(`/v1/alerts/${id}`, as(buyer)),
    );
    expect(one.items).toEqual([expect.objectContaining({ name: "iPhone 13 128 GB", reason: null })]);
  });

  it("a new listing is told within one round; a second one that day waits for the next morning", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    const mini = await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    const r = await sweep();
    expect(r).toMatchObject({ matched: 1, sent: 1 });
    const [m] = await alertMessages();
    expect(m!.chatId).toBe(buyer.id);
    expect(textOf(m!)).toContain('New for "iphone 13"');
    expect(textOf(m!)).toContain("iPhone 13 mini");
    expect(textOf(m!)).toContain("ETB 49,500 at bole-mobile");
    const buttons = (m!.payload as { reply_markup: { inline_keyboard: Array<Array<{ url: string }>> } })
      .reply_markup.inline_keyboard[0]!;
    expect(buttons[0]!.url).toBe(
      `https://t.me/${process.env.TELEGRAM_BOT_USERNAME}?startapp=bole-mobile_p${mini.publicId}`,
    );
    expect(parseStartParam(new URL(buttons[1]!.url).searchParams.get("startapp")!)).toEqual({
      kind: "alerts",
    });

    // A second match the same day: recorded, not sent.
    await addProduct(bole, "iPhone 13 Pro", 7_000_000, 1);
    expect(await sweep()).toMatchObject({ matched: 1, sent: 0 });
    expect(await alertMessages()).toHaveLength(1);

    // The next day: owed since yesterday, so it goes at 09:00 (Addis Ababa) or later.
    await db.execute(sql`update item_alerts set last_message_at = now() - interval '1 day' where id = ${id}`);
    // (Yesterday's message had yesterday's key: one message per alert per day.)
    await db.execute(
      sql`update outbox set dedupe_key = dedupe_key || ':yesterday' where dedupe_key like 'alert:%'`,
    );
    await db.execute(
      sql`update alert_items set matched_at = matched_at - interval '1 day' where alert_id = ${id}`,
    );
    const [{ morning }] = (await db.execute<{ morning: boolean }>(sql`select now() >=
      (date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa') + interval '9 hours'
      as morning`)) as unknown as [{ morning: boolean }];
    await sweep();
    const all = await alertMessages();
    expect(all).toHaveLength(morning ? 2 : 1);
    if (morning) expect(textOf(all[1]!)).toContain("iPhone 13 Pro");
  });

  it("back in stock is told; a product first seen without stock is told as new, not back in stock", async () => {
    const sold = await addProduct(bole, "iPhone 13 blue", 5_000_000, 0);
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    const later = await addProduct(bole, "iPhone 13 red", 5_100_000, 0);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    await setStock(sold.variantId, 2);
    await setStock(later.variantId, 1);
    await sweep();
    const rows = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(rows.find((r) => r.productId === sold.productId)!.reason).toBe("restock");
    expect(rows.find((r) => r.productId === later.productId)!.reason).toBe("new");
    const [m] = await alertMessages();
    expect(textOf(m!)).toContain(`2 more for "iphone 13"\n• `);
    expect(textOf(m!)).toContain("iPhone 13 blue, back in stock at bole-mobile");
  });

  it("dropping under the top price is told with the old price", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13", { maxPrice: 50_000 }));
    const [before] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(before).toMatchObject({ qualifies: false, inStock: true, priceSantim: 5_800_000 });
    await db.update(variants).set({ priceSantim: 4_900_000 }).where(eq(variants.id, bole.variants[0]!));
    await db
      .update(products)
      .set({ updatedAt: sql`now()` })
      .where(eq(products.shopId, bole.shopId));
    await sweep();
    const [m] = await alertMessages();
    expect(textOf(m!)).toContain('Cheaper for "iphone 13"');
    expect(textOf(m!)).toContain("ETB 49,000 (was ETB 58,000)");
    const one = await json<{ items: Array<{ reason: string; wasPrice: number | null; isNew: boolean }> }>(
      await call(`/v1/alerts/${id}`, as(buyer)),
    );
    expect(one.items[0]).toMatchObject({ reason: "cheaper", wasPrice: 58_000, isNew: true });
    // Opening it marks it seen.
    const again = await json<{ items: Array<{ isNew: boolean }> }>(await call(`/v1/alerts/${id}`, as(buyer)));
    expect(again.items[0]!.isNew).toBe(false);
  });

  it("type and area must match, and % and _ in the words are taken literally", async () => {
    await makeShop("merkato-style", owner, [{ name: "iPhone 13 shirt", priceSantim: 45_000, stock: 9 }], {
      type: "clothes",
      area: "Merkato",
    });
    const a = await json<{ id: number }>(await save(buyer, "iphone 13", { shopType: "phones" }));
    const b = await json<{ id: number }>(await save(buyer, "iphone 13", { area: "merkato" }));
    const c = await json<{ id: number }>(await save(buyer, "100%"));
    const count = async (id: number) =>
      (await db.select().from(alertItems).where(eq(alertItems.alertId, id))).map((r) => r.productId).length;
    expect(await count(a.id)).toBe(1);
    expect(await count(b.id)).toBe(1);
    await addProduct(bole, "100x cable", 10_000, 5);
    await backdate(c.id);
    await sweep();
    expect(await count(c.id)).toBe(0);
  });

  it("a paused shop's items stop qualifying, and reopening tells nothing", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await db
      .update(shops)
      .set({ status: "paused", updatedAt: sql`now()` })
      .where(eq(shops.id, bole.shopId));
    await sweep();
    const [paused] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(paused!.qualifies).toBe(false);
    await db
      .update(shops)
      .set({ status: "open", updatedAt: sql`now()` })
      .where(eq(shops.id, bole.shopId));
    await sweep();
    const [open] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(open!.qualifies).toBe(true);
    expect(await alertMessages()).toHaveLength(0);
  });

  it("nothing is sent to someone who hasn't allowed messages, or while the switch is off", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    await db.update(users).set({ canMessage: false }).where(eq(users.id, buyer.id));
    await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    await db.update(users).set({ canMessage: true }).where(eq(users.id, buyer.id));
    await setSwitch(admin.id, "item_alerts", false, null);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    expect((await save(buyer, "galaxy")).status).toBe(503);
    expect((await call("/v1/alerts", as(buyer))).status).toBe(200);
    await setSwitch(admin.id, "item_alerts", true, null);
    await sweep();
    expect(await alertMessages()).toHaveLength(1);
  });

  it("a match from before yesterday is never sent late, but still shows in the app", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    await setSwitch(admin.id, "item_alerts", false, null);
    await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    await sweep();
    // Alerts stayed off for three days.
    await db.execute(
      sql`update alert_items set matched_at = now() - interval '3 days' where notified_at is null`,
    );
    await setSwitch(admin.id, "item_alerts", true, null);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    const rows = await db.select().from(alertItems).where(eq(alertItems.reason, "new"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.notifiedAt).not.toBeNull();
    const page = await json<{ items: { reason: string | null }[] }>(
      await call(`/v1/alerts/${id}`, as(buyer)),
    );
    expect(page.items.map((i) => i.reason)).toContain("new");
    // A fresh match afterwards is sent alone: the old one is not added to it.
    await addProduct(bole, "iPhone 13 Pro", 6_500_000, 1);
    await sweep();
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("iPhone 13 Pro");
    expect(textOf(sent[0]!)).not.toContain("mini");
  });

  it("an item in a shop that opens after the alert was saved is told as new", async () => {
    // The shop is still being set up when the buyer saves the alert: its phone is there, unseen.
    const piassa = await makeShop(
      "piassa-phones",
      other,
      [{ name: "iPhone 13 Pro", priceSantim: 7_000_000, stock: 2 }],
      { area: "Piassa", city: "Addis Ababa" },
    );
    await db
      .update(shops)
      .set({ status: "setup", updatedAt: sql`now()` })
      .where(eq(shops.id, piassa.shopId));
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    const hidden = (await db.select().from(alertItems).where(eq(alertItems.alertId, id))).find(
      (r) => r.everListed === false,
    );
    expect(hidden).toMatchObject({ qualifies: false, everListed: false });
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    await db
      .update(shops)
      .set({ status: "open", updatedAt: sql`now()` })
      .where(eq(shops.id, piassa.shopId));
    await sweep();
    const [row] = await db
      .select()
      .from(alertItems)
      .where(and(eq(alertItems.alertId, id), eq(alertItems.productId, hidden!.productId)));
    expect(row).toMatchObject({ qualifies: true, reason: "new", everListed: true });
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("iPhone 13 Pro");
  });

  it("a restock made while the shop was paused is told when it reopens", async () => {
    const sold = await addProduct(bole, "iPhone 13 blue", 5_000_000, 0);
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    const setShop = (status: "paused" | "open") =>
      db
        .update(shops)
        .set({ status, updatedAt: sql`now()` })
        .where(eq(shops.id, bole.shopId));
    await setShop("paused");
    await sweep();
    await setStock(sold.variantId, 2);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    await setShop("open");
    await sweep();
    const [row] = await db
      .select()
      .from(alertItems)
      .where(and(eq(alertItems.alertId, id), eq(alertItems.productId, sold.productId)));
    expect(row).toMatchObject({ qualifies: true, reason: "restock" });
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    // One match: the reason is the message's first line.
    expect(textOf(sent[0]!)).toContain('Back in stock for "iphone 13"');
    expect(textOf(sent[0]!)).toContain("iPhone 13 blue");
  });

  it("an order holding the last unit doesn't read as sold out and back in stock", async () => {
    const one = await addProduct(bole, "iPhone 13 green", 5_000_000, 1);
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13 green"));
    await backdate(id);
    const hold = (held: number) =>
      db
        .update(variantStock)
        .set({ held, updatedAt: sql`now()` })
        .where(eq(variantStock.variantId, one.variantId));
    await hold(1);
    await sweep();
    const [during] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(during).toMatchObject({ qualifies: true, inStock: true });
    // The order was never confirmed: the hold ran out.
    await hold(0);
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
  });

  it("a match hidden while another is sent stays owed, and is told when it shows again", async () => {
    const piassa = await makeShop("piassa-phones", other, [], { area: "Piassa", city: "Addis Ababa" });
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    // Two new matches wait, because the buyer hasn't allowed messages yet.
    await db.update(users).set({ canMessage: false }).where(eq(users.id, buyer.id));
    await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    const pro = await addProduct(piassa, "iPhone 13 Pro", 7_000_000, 2);
    await sweep();
    const setShop = (status: "paused" | "open") =>
      db
        .update(shops)
        .set({ status, updatedAt: sql`now()` })
        .where(eq(shops.id, piassa.shopId));
    await setShop("paused");
    await sweep();
    await db.update(users).set({ canMessage: true }).where(eq(users.id, buyer.id));
    await sweep();
    const first = await alertMessages();
    expect(first).toHaveLength(1);
    expect(textOf(first[0]!)).toContain("iPhone 13 mini");
    expect(textOf(first[0]!)).not.toContain("iPhone 13 Pro");
    const owed = () =>
      db
        .select()
        .from(alertItems)
        .where(and(eq(alertItems.alertId, id), eq(alertItems.productId, pro.productId)));
    // The paused shop's phone wasn't in that message, so it is still owed.
    expect((await owed())[0]).toMatchObject({ qualifies: false, notifiedAt: null });
    // The next day the shop is open again: its phone is told.
    await db.execute(sql`update item_alerts set last_message_at = null where id = ${id}`);
    await db.execute(
      sql`update outbox set dedupe_key = dedupe_key || ':earlier' where dedupe_key like 'alert:%'`,
    );
    await setShop("open");
    await sweep();
    const second = (await alertMessages()).filter((m) => !m.key!.endsWith(":earlier"));
    expect(second).toHaveLength(1);
    expect(textOf(second[0]!)).toContain("iPhone 13 Pro");
    expect((await owed())[0]!.notifiedAt).not.toBeNull();
  });

  it("an item whose last unit is held still shows on the alert page, marked sold out", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13 green"));
    await backdate(id);
    const one = await addProduct(bole, "iPhone 13 green", 5_000_000, 1);
    // Another buyer's unconfirmed order holds the only one before the round runs.
    await db.update(variantStock).set({ held: 1 }).where(eq(variantStock.variantId, one.variantId));
    await sweep();
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("iPhone 13 green");
    const page = await json<{ items: Array<{ publicId: string; inStock: boolean }> }>(
      await call(`/v1/alerts/${id}`, as(buyer)),
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ publicId: one.publicId, inStock: false });
  });

  it("first shown without stock when its shop opens, then stocked: told as new, not back in stock", async () => {
    const piassa = await makeShop(
      "piassa-phones",
      other,
      [{ name: "iPhone 13 Pro", priceSantim: 7_000_000, stock: 0 }],
      { area: "Piassa", city: "Addis Ababa" },
    );
    await db
      .update(shops)
      .set({ status: "setup", updatedAt: sql`now()` })
      .where(eq(shops.id, piassa.shopId));
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13 pro"));
    await backdate(id);
    await db
      .update(shops)
      .set({ status: "open", updatedAt: sql`now()` })
      .where(eq(shops.id, piassa.shopId));
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    const row = async () => (await db.select().from(alertItems).where(eq(alertItems.alertId, id)))[0]!;
    // Listed, but nobody could buy it yet.
    expect(await row()).toMatchObject({ qualifies: false, everListed: false });
    await setStock(piassa.variants[0]!, 2);
    await sweep();
    expect(await row()).toMatchObject({ qualifies: true, reason: "new", everListed: true });
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain('New for "iphone 13 pro"');
  });

  it("a look-back that hits its page limit isn't repeated from the same cursor", async () => {
    await addProduct(bole, "Charger", 50_000, 5);
    await addProduct(bole, "Cable", 20_000, 5);
    const lease = async () =>
      (
        await db.execute<{ value: { more?: boolean; stuckAt?: string | null; cursorAt: string } }>(
          sql`select value from platform_settings where key = 'alerts.sweep'`,
        )
      )[0]!.value;
    // Three products changed 40 seconds ago, just before the cursor (20 seconds ago).
    await db.execute(sql`update platform_settings set value = value ||
      jsonb_build_object('cursorAt', now() - interval '20 seconds', 'cursorId', 0, 'more', false)
      where key = 'alerts.sweep'`);
    const round = async () => {
      await db.execute(sql`update products set updated_at = now() - interval '40 seconds'`);
      await db.execute(sql`update variant_stock set updated_at = now() - interval '40 seconds'`);
      await db.execute(sql`update shops set updated_at = now() - interval '40 seconds'`);
      await db.execute(
        sql`update platform_settings set value = value || '{"at":"2000-01-01T00:00:00Z"}' where key = 'alerts.sweep'`,
      );
      // One product a page, two pages a round: the look-back can't get through three.
      await alertSweep(() => false, { pageSize: 1, pages: 2 });
      return lease();
    };
    const start = await lease();
    const first = await round();
    expect(first.more).toBe(true);
    expect(first.stuckAt).toBeTruthy();
    expect(first.cursorAt).toBe(start.cursorAt);
    // The next round carries on from the cursor and finds nothing newer.
    const second = await round();
    expect(second.more).toBe(false);
    // And the one after doesn't look back at the same three again.
    const third = await round();
    expect(third.more).toBe(false);
    expect(third.stuckAt).toBe(first.stuckAt);
    expect(third.cursorAt).toBe(start.cursorAt);
  });

  it("the saved cursor can't be put back, even by a copy that lost its turn", async () => {
    const lease = async () =>
      (
        await db.execute<{ value: { at: string; cursorAt: string; cursorId: number } }>(
          sql`select value from platform_settings where key = 'alerts.sweep'`,
        )
      )[0]!.value;
    // Dates far ahead, so they are after the cursor every test starts with.
    await saveCursor("2099-01-01T10:00:00.500000Z", 7);
    await saveCursor("2099-01-01T10:00:00.400000Z", 9);
    await saveCursor("2099-01-01T10:00:00.500000Z", 3);
    expect(await lease()).toMatchObject({ cursorAt: "2099-01-01T10:00:00.500000Z", cursorId: 7 });
    // The turn is still renewed by a save that doesn't move the cursor.
    await db.execute(
      sql`update platform_settings set value = value || '{"at":"2000-01-01T00:00:00Z"}' where key = 'alerts.sweep'`,
    );
    await saveCursor("2099-01-01T10:00:00.400000Z", 9);
    expect(Date.parse((await lease()).at)).toBeGreaterThan(Date.parse("2026-01-01T00:00:00Z"));
    await saveCursor("2099-01-01T10:00:00.500000Z", 8);
    expect(await lease()).toMatchObject({ cursorAt: "2099-01-01T10:00:00.500000Z", cursorId: 8 });
  });

  it("a round cut short carries on from where it stopped, and the cursor never goes back", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    await addProduct(bole, "iPhone 13 case", 20_000, 5);
    const lease = async () =>
      (
        await db.execute<{ value: { cursorAt: string; cursorId: number; more?: boolean } }>(
          sql`select value from platform_settings where key = 'alerts.sweep'`,
        )
      )[0]!.value;
    // The last round stopped at its page limit, 20 seconds ago: the change from 40 seconds ago was
    // already read, and this round doesn't go back for it.
    await db.execute(sql`update platform_settings set value = value ||
      jsonb_build_object('cursorAt', now() - interval '20 seconds', 'cursorId', 0, 'more', true)
      where key = 'alerts.sweep'`);
    const before = await lease();
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
    const after = await lease();
    expect(after.more).toBe(false);
    expect(cursorAfter(before.cursorAt, before.cursorId, after.cursorAt, after.cursorId)).toBe(false);
    // A round after one that read everything looks back two minutes, and finds it.
    await sweep();
    expect(await alertMessages()).toHaveLength(1);
    const end = await lease();
    expect(cursorAfter(after.cursorAt, after.cursorId, end.cursorAt, end.cursorId)).toBe(false);
    // Asked to stop before reading anything, the round says there is more to read.
    await db.execute(
      sql`update platform_settings set value = value || '{"at":"2000-01-01T00:00:00Z"}' where key = 'alerts.sweep'`,
    );
    await alertSweep(() => true);
    expect((await lease()).more).toBe(true);
  });

  it("a save that committed late is still read (the round looks back two minutes)", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    await addProduct(bole, "iPhone 13 case", 20_000, 5);
    await sweep();
    expect(await alertMessages()).toHaveLength(1);
    await db.execute(sql`update item_alerts set last_message_at = null where id = ${id}`);
    await db.execute(
      sql`update outbox set dedupe_key = dedupe_key || ':earlier' where dedupe_key like 'alert:%'`,
    );
    // Its change time is before the cursor (the transaction began earlier and finished late).
    const late = await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    await db.execute(
      sql`update products set updated_at = now() - interval '100 seconds' where id = ${late.productId}`,
    );
    await db.execute(
      sql`update variant_stock set updated_at = now() - interval '100 seconds' where variant_id = ${late.variantId}`,
    );
    await sweep();
    const sent = await alertMessages();
    expect(sent).toHaveLength(2);
    expect(textOf(sent[1]!)).toContain("iPhone 13 mini");
  });

  it("after an edit, an item listed before the edit comes back as a restock, not as new", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    // Listed after the alert was first saved, without stock.
    const mini = await addProduct(bole, "iPhone 13 mini", 4_950_000, 0);
    await sweep();
    expect(
      (await call(`/v1/alerts/${id}`, as(buyer, "PUT", { label: "iphone 13", maxPrice: 60000 }))).status,
    ).toBe(200);
    await setStock(mini.variantId, 2);
    await sweep();
    const sent = await alertMessages();
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("Back in stock");
  });

  it("a shop's area saved with spaces around it still matches", async () => {
    await db.execute(sql`update shops set area = ' Bole ' where id = ${bole.shopId}`);
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13", { area: "bole" }));
    expect(await db.select().from(alertItems).where(eq(alertItems.alertId, id))).toHaveLength(1);
    await backdate(id);
    await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    await sweep();
    expect(await alertMessages()).toHaveLength(1);
  });

  it("the buyer isn't asked to keep an alert, and none is deleted, while alerts are off", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "ps5"));
    await setSwitch(admin.id, "item_alerts", false, null);
    await db.execute(sql`update item_alerts set expires_at = now() - interval '31 days' where id = ${id}`);
    expect(await sweep()).toMatchObject({ removed: 0, asked: 0 });
    expect(await db.select().from(itemAlerts)).toHaveLength(1);
  });

  it("an owed match that sold out before the message is dropped quietly", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    await backdate(id);
    await db.update(users).set({ canMessage: false }).where(eq(users.id, buyer.id));
    const mini = await addProduct(bole, "iPhone 13 mini", 4_950_000, 2);
    await sweep();
    await setStock(mini.variantId, 0);
    await db.update(users).set({ canMessage: true }).where(eq(users.id, buyer.id));
    await sweep();
    expect(await alertMessages()).toHaveLength(0);
  });

  it("each buyer sees and changes only their own alerts", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "iphone 13"));
    expect((await call(`/v1/alerts/${id}`, as(other))).status).toBe(404);
    expect((await call(`/v1/alerts/${id}`, as(other, "DELETE"))).status).toBe(404);
    expect((await call(`/v1/alerts/${id}/renew`, as(other, "POST"))).status).toBe(404);
    expect((await call(`/v1/alerts/${id}`, as(other, "PUT", { label: "x y" }))).status).toBe(404);
    expect(await json<{ alerts: unknown[] }>(await call("/v1/alerts", as(other)))).toMatchObject({
      alerts: [],
    });
    expect((await call(`/v1/alerts/${id}`, as(buyer, "DELETE"))).status).toBe(200);
    expect(await db.select().from(itemAlerts)).toHaveLength(0);
  });

  it("at most 10 alerts; the same alert twice is the same one; an ended one counts again when restarted", async () => {
    const first = await json<{ id: number }>(await save(buyer, "iphone 13"));
    expect((await json<{ id: number }>(await save(buyer, " iPhone  13 "))).id).toBe(first.id);
    for (let i = 1; i < ALERT_LIMIT; i++) expect((await save(buyer, `phone ${i}`)).status).toBe(201);
    expect((await save(buyer, "one more")).status).toBe(409);
    await db.execute(
      sql`update item_alerts set expires_at = now() - interval '1 day' where id = ${first.id}`,
    );
    expect((await save(buyer, "one more")).status).toBe(201);
    expect((await call(`/v1/alerts/${first.id}/renew`, as(buyer, "POST"))).status).toBe(409);
    const list = await json<{ alerts: Array<{ id: number; ended: boolean }> }>(
      await call("/v1/alerts", as(buyer)),
    );
    expect(list.alerts.at(-1)).toMatchObject({ id: first.id, ended: true });
  });

  it("asks once before the end; Keep renews for 60 days, only for its own buyer", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "ps5"));
    await db.execute(sql`update item_alerts set expires_at = now() + interval '2 days' where id = ${id}`);
    expect(await sweep()).toMatchObject({ asked: 1 });
    expect(await sweep()).toMatchObject({ asked: 0 });
    const [m] = await alertMessages();
    expect(textOf(m!)).toBe('⏳ Your alert "ps5" ends in 3 days. Keep it for 60 more days?');
    expect(pick(await keepFromBot(other.id, id), "en")).toBe("This alert isn't there any more.");
    expect(await letEndFromBot(other.id, id)).toBeNull();
    expect(pick(await keepFromBot(buyer.id, id), "en")).toMatch(/^Kept until \d{1,2} \w+ \d{4}\.$/);
    expect(pick(await keepFromBot(buyer.id, id), "am")).toMatch(/^እስከ .+ ይቆያል።$/);
    const [a] = await db.select().from(itemAlerts).where(eq(itemAlerts.id, id));
    expect(a!.expiryAskedAt).toBeNull();
    expect(a!.expiresAt.getTime() - Date.now()).toBeGreaterThan(59 * 86_400_000);
  });

  it("ended alerts are kept 30 days, then deleted", async () => {
    const { id } = await json<{ id: number }>(await save(buyer, "ps5"));
    await db.execute(sql`update item_alerts set expires_at = now() - interval '29 days' where id = ${id}`);
    await sweep();
    expect(await db.select().from(itemAlerts)).toHaveLength(1);
    await db.execute(sql`update item_alerts set expires_at = now() - interval '31 days' where id = ${id}`);
    expect(await sweep()).toMatchObject({ removed: 1 });
    expect(
      await db
        .select()
        .from(alertItems)
        .where(and(eq(alertItems.alertId, id))),
    ).toHaveLength(0);
  });

  it("only one server copy takes the turn at a time", async () => {
    await sweep();
    expect(await alertSweep()).toBeNull();
  });

  it("bad input is refused", async () => {
    expect((await save(buyer, "a")).status).toBe(422);
    expect((await save(buyer, "iphone", { maxPrice: -5 })).status).toBe(422);
    expect((await save(buyer, "iphone", { shopType: "spaceships" })).status).toBe(422);
    expect((await call("/v1/alerts/abc", as(buyer))).status).toBe(404);
  });
});

describe("alerts saved from a search", () => {
  type Want = { q: string; f: string; minPrice: number | null; sale: boolean };
  const want = (q: string, more: Partial<Want> = {}): Want => ({
    q,
    f: "",
    minPrice: null,
    sale: false,
    ...more,
  });
  const saveSearch = async (label: string, find: Want, more: Record<string, unknown> = {}) => {
    await index();
    const r = await save(buyer, label, { ...more, find });
    expect(r.status, await r.clone().text()).toBe(201);
    const { id } = await json<{ id: number }>(r);
    await backdate(id);
    await db.execute(sql`update products set published_at = created_at where published_at is not null`);
    return id;
  };
  const index = async () =>
    indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
  const told = async () => (await alertMessages()).map(textOf).join("\n");

  let shoes: TestShop;
  beforeEach(async () => {
    shoes = await makeShop("selam-shoes", owner, [], {
      type: "clothes",
      name: "Selam Shoes",
      area: "Piassa",
    });
  });
  /** Shoes with one version for each "colour size" and how many of it there are. */
  async function pair(name: string, versions: Record<string, number>, priceSantim = 400_000) {
    const [p] = await db
      .insert(products)
      .values({
        shopId: shoes.shopId,
        publicId: newProductPublicId(),
        name,
        searchText: productSearchText(name),
        status: "active",
        publishedAt: new Date(),
        optionNames: ["Colour", "Size"],
      })
      .returning();
    const ids: Record<string, number> = {};
    for (const [o, n] of Object.entries(versions)) ids[o] = await version(p!.id, o, n, priceSantim);
    return { id: p!.id, versions: ids };
  }
  async function version(productId: number, option: string, stock: number, priceSantim = 400_000) {
    const [v] = await db
      .insert(variants)
      .values({ shopId: shoes.shopId, productId, options: option.split(" "), priceSantim })
      .returning();
    await db
      .insert(variantStock)
      .values({ shopId: shoes.shopId, variantId: v!.id, branchId: shoes.branchId, onHand: stock });
    return v!.id;
  }
  const touch = (id: number) =>
    db
      .update(products)
      .set({ updatedAt: sql`now()` })
      .where(eq(products.id, id));

  it("matches as the search does: any word order, the colour and size of one version, not the phrase", async () => {
    await pair("Leather sneakers", { "White 42": 2 });
    await saveSearch("White shoes, size 46", want("white shoes size 46"));
    await sweep();
    expect(await alertMessages()).toEqual([]);

    await pair("Sneakers, leather", { "White 42": 1, "Black 46": 1 });
    await pair("Sneakers in black", { "Black 42": 1 });
    await sweep();
    expect(await alertMessages()).toEqual([]);

    await pair("Air Max", { "White 46": 1 }, 510_000);
    await sweep();
    expect(await told()).toMatch(/Air Max.*ETB 5,100/s);
    expect(await alertMessages()).toHaveLength(1);
  });

  it("tells when the size comes in to an item the shop had already, added or back in stock", async () => {
    const a = await pair("Old runners", { "White 42": 3 });
    const b = await pair("Old boots", { "White 42": 3, "White 46": 0 });
    await saveSearch("White shoes, size 46", want("white shoes size 46"));
    await sweep();
    // Sold, edited: nothing about the size.
    await setStock(a.versions["White 42"]!, 2);
    await touch(b.id);
    await sweep();
    expect(await alertMessages()).toEqual([]);

    await version(a.id, "White 46", 1);
    await touch(a.id);
    await setStock(b.versions["White 46"]!, 2);
    await sweep();
    expect(await told()).toMatch(/Old runners/);
    expect(await told()).toMatch(/Old boots/);
  });

  it("a size that sells out and comes back is told as back in stock", async () => {
    const a = await pair("Runners", { "White 46": 1, "White 42": 5 });
    const id = await saveSearch("White shoes, size 46", want("white shoes size 46"));
    await sweep();
    await setStock(a.versions["White 46"]!, 0);
    await sweep();
    expect(await alertMessages()).toEqual([]);
    const [gone] = await db.select().from(alertItems).where(eq(alertItems.alertId, id));
    expect(gone).toMatchObject({ qualifies: false, inStock: false });
    await setStock(a.versions["White 46"]!, 3);
    await sweep();
    expect(await told()).toMatch(/Back in stock/);
  });

  it("a price said in the words counts, and a lower price is told", async () => {
    const a = await pair("Runners", { "White 42": 1 }, 600_000);
    const id = await saveSearch("White shoes up to 5,000", want("white shoes under 5000"));
    const [saved] = await db.select().from(itemAlerts).where(eq(itemAlerts.id, id));
    expect(saved).toMatchObject({ maxPriceSantim: 500_000, find: { q: "white shoes", f: "" } });
    await sweep();
    expect(await alertMessages()).toEqual([]);
    await db.update(variants).set({ priceSantim: 480_000 }).where(eq(variants.productId, a.id));
    await touch(a.id);
    await sweep();
    expect(await told()).toMatch(/ETB 4,800 \(was ETB 6,000\)/);
  });

  it("items on sale: told when one goes on sale, and again at the next sale, as a lower price", async () => {
    const a = await pair("Runners", { "White 42": 1 }, 500_000);
    const id = await saveSearch("Shoes on sale", want("shoes", { sale: true }));
    await sweep();
    expect(await alertMessages()).toEqual([]);
    const price = async (priceSantim: number, wasPriceSantim: number | null) => {
      await db.update(variants).set({ priceSantim, wasPriceSantim }).where(eq(variants.productId, a.id));
      await touch(a.id);
      await sweep();
    };
    await price(420_000, 500_000);
    expect(await told()).toMatch(/Runners/);
    expect(await alertMessages()).toHaveLength(1);
    await price(500_000, null);
    // As on another day: one message a day for each alert.
    await db.execute(
      sql`update item_alerts set last_message_at = now() - interval '2 days' where id = ${id}`,
    );
    await db.delete(outbox);
    await price(400_000, 500_000);
    const last = textOf((await alertMessages()).at(-1)!);
    expect(last).toMatch(/ETB 4,000 \(was ETB 5,000\)/);
    expect(last).not.toMatch(/Back in stock/);
  });

  it("a draft shown later, and an item in a shop that opens later, are new", async () => {
    const d = await pair("Draft runners", { "White 46": 1 });
    await db.update(products).set({ status: "draft", publishedAt: null }).where(eq(products.id, d.id));
    await saveSearch("White shoes, size 46", want("white shoes size 46"));
    await sweep();
    expect(await alertMessages()).toEqual([]);
    await db
      .update(products)
      .set({ status: "active", publishedAt: new Date(), updatedAt: sql`now()` })
      .where(eq(products.id, d.id));
    await sweep();
    expect(await told()).toMatch(/Draft runners/);
  });

  it("an edit keeps it a search alert; the same one twice is the same one", async () => {
    const id = await saveSearch("White shoes, size 46", want("white shoes", { f: "size:46" }));
    const again = await save(buyer, "White shoes, size 46", { find: want("white shoes", { f: "size:46" }) });
    expect(await json(again)).toEqual({ id });
    const edit = await call(
      `/v1/alerts/${id}`,
      as(buyer, "PUT", { label: "White shoes, size 46", maxPrice: 3000, shopType: null, area: null }),
    );
    expect(edit.status).toBe(200);
    const [row] = await db.select().from(itemAlerts).where(eq(itemAlerts.id, id));
    expect(row).toMatchObject({ maxPriceSantim: 300_000, find: { q: "white shoes", f: "size:46" } });
  });

  it("an older alert beside it still matches its words as one phrase", async () => {
    await save(other, "white shoes");
    await saveSearch("White shoes", want("white shoes"));
    await pair("Shoes, white", { "White 42": 1 });
    await sweep();
    const sent = await alertMessages();
    expect(sent.map((m) => m.chatId)).toEqual([buyer.id]);
  });

  it("new rules of the search rewrite it, and what they newly find is not told", async () => {
    await pair("Runners", { "White 46": 1 });
    const id = await saveSearch("White shoes, size 46", want("white shoes size 46"));
    // As if the old rules hadn't found it.
    await db.delete(alertItems).where(eq(alertItems.alertId, id));
    await db.execute(sql`update item_alerts set find = find || '{"v":0,"query":"''zzz''"}' where id = ${id}`);
    await sweep();
    expect(await alertMessages()).toEqual([]);
    const [row] = await db.select().from(itemAlerts).where(eq(itemAlerts.id, id));
    expect(row!.find).toMatchObject({ v: FIND_VERSION, q: "white shoes size 46" });
    expect(row!.find!.query).toMatch(/46/);
    expect(await db.select().from(alertItems).where(eq(alertItems.alertId, id))).toMatchObject([
      { reason: "existing", qualifies: true },
    ]);
  });

  it("nothing to look for is refused, and odd words break nothing", async () => {
    expect((await save(buyer, "of the", { find: want("") })).status).toBe(422);
    await saveSearch("odd", want("o'clock & (b | !c):* \\ <->"));
    await pair("O'clock", { "White 42": 1 });
    await sweep();
  });
});

describe("decide", () => {
  const base = { inStock: true, price: 100, maxPrice: null, productIsNewer: false, prev: null };
  it("never tells something that doesn't qualify", () => {
    expect(decide({ ...base, qualifies: false })).toEqual({ tell: false });
  });
  it("new only when listed after the alert", () => {
    expect(decide({ ...base, qualifies: true, productIsNewer: true })).toMatchObject({ reason: "new" });
    expect(decide({ ...base, qualifies: true })).toEqual({ tell: false });
  });
  it("something buyers could never see before is new, even if it was there when the alert was saved", () => {
    const prev = { qualifies: false, inStock: true, price: 100, reason: "existing" as const };
    expect(decide({ ...base, qualifies: true, prev: { ...prev, everListed: false } })).toEqual({
      tell: true,
      reason: "new",
      wasPrice: null,
    });
    expect(decide({ ...base, qualifies: true, prev: { ...prev, everListed: true } })).toEqual({
      tell: false,
    });
  });
  it("listed without stock doesn't count as seen: the first stock is new", () => {
    const prev = { qualifies: false, inStock: false, price: null, reason: "existing" as const };
    expect(decide({ ...base, qualifies: true, prev: { ...prev, everListed: false } })).toMatchObject({
      reason: "new",
    });
    expect(decide({ ...base, qualifies: true, prev: { ...prev, everListed: true } })).toMatchObject({
      reason: "restock",
    });
  });
  it("still qualifying tells nothing", () => {
    const prev = { qualifies: true, inStock: true, price: 120, reason: "new" as const };
    expect(decide({ ...base, qualifies: true, maxPrice: 150, prev })).toEqual({ tell: false });
  });
  it("restock beats cheaper; cheaper only when it crossed the top price", () => {
    const prev = { qualifies: false, inStock: false, price: 200, reason: "existing" as const };
    expect(decide({ ...base, qualifies: true, maxPrice: 150, prev })).toMatchObject({ reason: "restock" });
    const prev2 = { qualifies: false, inStock: true, price: 200, reason: "existing" as const };
    expect(decide({ ...base, qualifies: true, maxPrice: 150, prev: prev2 })).toEqual({
      tell: true,
      reason: "cheaper",
      wasPrice: 200,
    });
    // Listed after the alert, first seen above the top price: told as cheaper, with the old price.
    expect(decide({ ...base, qualifies: true, maxPrice: 150, productIsNewer: true, prev: prev2 })).toEqual({
      tell: true,
      reason: "cheaper",
      wasPrice: 200,
    });
    const prev3 = { qualifies: false, inStock: true, price: 100, reason: "existing" as const };
    expect(decide({ ...base, qualifies: true, maxPrice: 150, prev: prev3 })).toEqual({ tell: false });
  });
});

describe("cursorAfter", () => {
  it("compares times to the microsecond, however many decimals they are written with", () => {
    // As text, ".345Z" would sort after ".345678Z".
    expect(cursorAfter("2026-12-25T10:00:00.345678Z", 1, "2026-12-25T10:00:00.345Z", 9)).toBe(true);
    expect(cursorAfter("2026-12-25T10:00:00.345Z", 9, "2026-12-25T10:00:00.345678Z", 1)).toBe(false);
    expect(cursorAfter("2026-12-25T10:00:00.345678+00:00", 1, "2026-12-25T10:00:00.345678Z", 1)).toBe(false);
    expect(cursorAfter("2026-12-25T13:00:01+03:00", 1, "2026-12-25T10:00:00.999999Z", 1)).toBe(true);
  });
  it("the same moment is ordered by id", () => {
    expect(cursorAfter("2026-12-25T10:00:00.5Z", 8, "2026-12-25T10:00:00.500000Z", 7)).toBe(true);
    expect(cursorAfter("2026-12-25T10:00:00.5Z", 7, "2026-12-25T10:00:00.500000Z", 7)).toBe(false);
  });
});

describe("alertMessage", () => {
  const item = {
    name: "iPhone 13",
    detail: null,
    price: 5_800_000,
    reason: "new" as const,
    wasPrice: null,
    shopName: "Bole Mobile",
    shopCode: "bole-mobile",
    publicId: "AbC123",
  };
  it("adds how many more when over five", () => {
    const items = Array.from({ length: 5 }, () => item);
    const m = alertMessage(1, { id: 7, label: "iphone" }, items, 8, "2026-12-25");
    expect(pick(m.text, "en")).toContain('8 more for "iphone"');
    expect(pick(m.text, "en")).toContain("…and 3 more");
    expect(pick(m.text, "am")).toContain('ለ"iphone" ተጨማሪ 8');
    expect(m.dedupeKey).toBe("alert:7:2026-12-25");
  });
});
