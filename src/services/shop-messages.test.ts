import { asc, eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { jobs, orders, outbox, products, shopMembers, variants } from "../db/schema";
import { overdueOrders, runJobs } from "../jobs/runner";
import { formatEtb } from "../lib/money";
import { makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { removeMember } from "./manage-team";
import * as msg from "./messages";
import { cancelByBuyer, changeStatus, placeOrder, releaseHold } from "./orders";
import { queueMessage } from "./queue";
import { setSwitch } from "./switches";
import { setCanMessage, type User } from "./users";

/**
 * The bot's own messages to a shop: an item left low or sold out by a confirmed order, and an
 * order the automatic cancel took. The shop "bole-mobile" counts an item as low at 1 (the default).
 */
let owner: User;
let manager: User;
let staff: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, manager, staff, buyer] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Manager" }),
    makeUser({ name: "Staff" }),
    makeUser({ name: "Buyer" }),
  ]);
  s = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 2 },
    { name: "Galaxy A15", priceSantim: 1_850_000, stock: 10 },
    { name: "Charger", priceSantim: 80_000, stock: 1 },
  ]);
  await db.insert(shopMembers).values([
    { shopId: s.shopId, userId: manager.id, role: "manager" },
    { shopId: s.shopId, userId: staff.id, role: "staff" },
  ]);
});

const PRICES = [6_500_000, 1_850_000, 80_000];
/** An order for one or more of the shop's items, by their place in the list above. */
const place = (who: User, items: Array<[item: number, qty: number]>, shop = s) =>
  placeOrder(shop.shop, shop.shopId, who, {
    items: items.map(([i, qty]) => ({ variantId: shop.variants[i]!, qty, priceSantim: PRICES[i]! })),
    fulfilment: "pickup",
  });
const confirm = (orderId: number, shop = s) =>
  changeStatus(shop.shop, shop.shopId, orderId, "confirmed", { kind: "staff", userId: owner.id });

/** Queued bot messages of one kind (the end of their key), oldest first. */
async function sent(kind: "low" | "auto_cancelled") {
  const rows = await db.select().from(outbox).orderBy(asc(outbox.id));
  return rows
    .filter((r) => r.dedupeKey?.endsWith(`:${kind}`))
    .map((r) => ({ to: r.chatId, text: String(r.payload.text), all: JSON.stringify(r.payload) }));
}
const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
const low = (text: string, orderNumber: number, title = "Running low") =>
  `${title} at bole-mobile\n\n${text}\n\nCounted after order #${orderNumber} was confirmed.`;

/** Runs the automatic cancel of an order now, as the job runner would after 24 hours. */
async function autoCancel(orderId: number) {
  await db
    .update(jobs)
    .set({ runAt: new Date(Date.now() - 1000) })
    .where(eq(jobs.dedupeKey, `o${orderId}:auto_cancel`));
  await runJobs();
}

describe("running low", () => {
  it("tells the owner and managers, once, when a confirmed order leaves the shop's number", async () => {
    const o = await place(buyer, [[0, 1]]);
    // Placing the order only holds the item: nothing is said yet.
    expect(await sent("low")).toEqual([]);
    await confirm(o.id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });

    const msgs = await sent("low");
    // Staff members can't change stock, and the buyer has nothing to do with it.
    expect(sorted(msgs.map((m) => m.to))).toEqual(sorted([owner.id, manager.id]));
    for (const m of msgs) {
      expect(m.text).toBe(low("iPhone 13: 1 in stock", 1));
      expect(m.all).toContain('"text":"Open shop"');
      expect(m.all).toContain('?startapp=manage_bole-mobile"');
    }
  });

  it("says nothing while more than the shop's number is left", async () => {
    const o = await place(buyer, [[1, 4]]);
    await confirm(o.id);
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 6, held: 0 });
    expect(await sent("low")).toEqual([]);
  });

  it("tells once more when the last one goes, as sold out", async () => {
    await confirm((await place(buyer, [[0, 1]])).id);
    await confirm((await place(buyer, [[0, 1]])).id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 0, held: 0 });
    expect((await sent("low")).filter((m) => m.to === owner.id).map((m) => m.text)).toEqual([
      low("iPhone 13: 1 in stock", 1),
      low("iPhone 13: sold out", 2, "Sold out"),
    ]);
  });

  it("a staff member's confirm tells the owner and managers, not the staff member", async () => {
    const o = await place(buyer, [[0, 1]]);
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff", userId: staff.id });
    expect(sorted((await sent("low")).map((m) => m.to))).toEqual(sorted([owner.id, manager.id]));
  });

  it("with a higher number: told on the way down past it, not again until it sells out", async () => {
    const shirts = await makeShop(
      "kidus",
      owner,
      [
        { name: "Shirt", priceSantim: 50_000, stock: 5 },
        { name: "Cap", priceSantim: 20_000, stock: 9 },
      ],
      { lowStockAt: 3 },
    );
    const buy = async (item: number, qty: number, price: number) => {
      const o = await placeOrder(shirts.shop, shirts.shopId, buyer, {
        items: [{ variantId: shirts.variants[item]!, qty, priceSantim: price }],
        fulfilment: "pickup",
      });
      await confirm(o.id, shirts);
    };
    await buy(0, 2, 50_000); // 5 → 3: now at the number
    await buy(0, 1, 50_000); // 3 → 2: already told
    await buy(0, 2, 50_000); // 2 → 0: the last ones
    expect((await sent("low")).map((m) => m.text)).toEqual([
      "Running low at kidus\n\nShirt: 3 in stock\n\nCounted after order #1 was confirmed.",
      "Sold out at kidus\n\nShirt: sold out\n\nCounted after order #3 was confirmed.",
    ]);

    // Straight from above the number to none: one message, not two.
    const more = await makeUser({ name: "More" });
    const o = await placeOrder(shirts.shop, shirts.shopId, more, {
      items: [{ variantId: shirts.variants[1]!, qty: 5, priceSantim: 20_000 }],
      fulfilment: "pickup",
    });
    await confirm(o.id, shirts); // 9 → 4: nothing
    const last = await placeOrder(shirts.shop, shirts.shopId, more, {
      items: [{ variantId: shirts.variants[1]!, qty: 4, priceSantim: 20_000 }],
      fulfilment: "pickup",
    });
    await confirm(last.id, shirts); // 4 → 0
    expect((await sent("low")).map((m) => m.text).slice(2)).toEqual([
      "Sold out at kidus\n\nCap: sold out\n\nCounted after order #5 was confirmed.",
    ]);
  });

  it("puts every item of one order in one message, with its choices as they are named today", async () => {
    const o = await place(buyer, [
      [0, 1],
      [1, 1],
      [2, 1],
    ]);
    // Both changed after the order was placed: the message uses what the owner sees now, not the
    // order's own copy.
    await db
      .update(variants)
      .set({ options: ["128 GB", "Black"] })
      .where(eq(variants.id, s.variants[0]!));
    await db
      .update(products)
      .set({ name: "Fast charger" })
      .where(eq(products.publicId, s.productPublicIds[2]!));
    await confirm(o.id);
    const msgs = await sent("low");
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.text).toBe(low("iPhone 13 (128 GB, Black): 1 in stock\nFast charger: sold out", 1));
  });

  it("leaves out a product the shop has hidden and a version it has removed", async () => {
    const o = await place(buyer, [
      [0, 1],
      [2, 1],
    ]);
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, s.productPublicIds[0]!));
    await db.update(variants).set({ active: false }).where(eq(variants.id, s.variants[2]!));
    await confirm(o.id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });
    expect(await sent("low")).toEqual([]);
  });

  it("counts a confirm made after the 2-hour hold ran out", async () => {
    const o = await place(buyer, [[0, 1]]);
    await db
      .update(orders)
      .set({ holdExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(orders.id, o.id));
    expect(await releaseHold(s.shopId, o.id)).toBe(true);
    await confirm(o.id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });
    expect((await sent("low")).map((m) => m.text)).toEqual([
      low("iPhone 13: 1 in stock", 1),
      low("iPhone 13: 1 in stock", 1),
    ]);
  });

  it("two orders confirmed at the same moment each report the level they left, once", async () => {
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    // 2 in stock: whichever confirm lands first leaves 1, the other leaves none.
    const [o1, o2] = [await place(a, [[0, 1]]), await place(b, [[0, 1]])];
    await Promise.all([confirm(o1.id), confirm(o2.id)]);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 0, held: 0 });
    const lines = (await sent("low")).filter((m) => m.to === owner.id).map((m) => m.text.split("\n")[2]);
    expect(lines.sort()).toEqual([
      "iPhone 13: 1 in stock (1 of them held, not confirmed yet)",
      "iPhone 13: sold out",
    ]);
  });

  it("says how many of the ones in stock are held for orders still waiting", async () => {
    // 10 in stock, and this shop counts 7 as low. Two new orders hold 1 each; a third takes 3.
    const shop = await makeShop("merkato", owner, [{ name: "Cable", priceSantim: 10_000, stock: 10 }], {
      lowStockAt: 7,
    });
    const order = (who: User, qty: number) =>
      placeOrder(shop.shop, shop.shopId, who, {
        items: [{ variantId: shop.variants[0]!, qty, priceSantim: 10_000 }],
        fulfilment: "pickup",
      });
    for (const who of await Promise.all([makeUser(), makeUser()])) await order(who, 1);
    const big = await order(buyer, 3);
    await confirm(big.id, shop);
    expect(await stockOf(shop.variants[0]!)).toEqual({ onHand: 7, held: 2 });
    // The owner's "Running low" list says 5 left (what buyers can still order): this explains why.
    expect((await sent("low")).map((m) => m.text)).toEqual([
      "Running low at merkato\n\nCable: 7 in stock (2 of them held, not confirmed yet)\n\n" +
        "Counted after order #3 was confirmed.",
    ]);
  });

  it("with the number set to 0, only sold out is told", async () => {
    const shop = await makeShop("zero", owner, [{ name: "Case", priceSantim: 10_000, stock: 2 }], {
      lowStockAt: 0,
    });
    const buy = async () => {
      const o = await placeOrder(shop.shop, shop.shopId, buyer, {
        items: [{ variantId: shop.variants[0]!, qty: 1, priceSantim: 10_000 }],
        fulfilment: "pickup",
      });
      await confirm(o.id, shop);
    };
    await buy(); // 2 → 1
    expect(await sent("low")).toEqual([]);
    await buy(); // 1 → 0
    expect((await sent("low")).map((m) => m.text)).toEqual([
      "Sold out at zero\n\nCase: sold out\n\nCounted after order #2 was confirmed.",
    ]);
  });

  it("an order of several that lands under the number says what is left", async () => {
    const shop = await makeShop("under", owner, [{ name: "Shirt", priceSantim: 50_000, stock: 5 }], {
      lowStockAt: 3,
    });
    const o = await placeOrder(shop.shop, shop.shopId, buyer, {
      items: [{ variantId: shop.variants[0]!, qty: 3, priceSantim: 50_000 }],
      fulfilment: "pickup",
    });
    await confirm(o.id, shop); // 5 → 2: past the number in one step
    expect((await sent("low")).map((m) => m.text)).toEqual([
      "Running low at under\n\nShirt: 2 in stock\n\nCounted after order #1 was confirmed.",
    ]);
  });

  it("an order that can't be confirmed says nothing", async () => {
    const o = await place(buyer, [[0, 1]]);
    await db
      .update(orders)
      .set({ holdExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(orders.id, o.id));
    await releaseHold(s.shopId, o.id);
    // Someone else's two phones are confirmed first, so this one has no stock left to take.
    const other = await makeUser();
    await confirm((await place(other, [[0, 2]])).id);
    await expect(confirm(o.id)).rejects.toMatchObject({ code: "out_of_stock" });
    expect((await sent("low")).filter((m) => m.to === owner.id).map((m) => m.text)).toEqual([
      low("iPhone 13: sold out", 2, "Sold out"),
    ]);
  });

  it("a confirm that fails on a later item says nothing about an earlier one", async () => {
    // Phone and charger in one order; its hold runs out, and someone else takes the only charger.
    const o = await place(buyer, [
      [0, 1],
      [2, 1],
    ]);
    await db
      .update(orders)
      .set({ holdExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(orders.id, o.id));
    await releaseHold(s.shopId, o.id);
    const other = await makeUser();
    await confirm((await place(other, [[2, 1]])).id);

    await expect(confirm(o.id)).rejects.toMatchObject({ code: "out_of_stock" });
    // The phone would have gone from 2 to 1, but the whole confirm was undone.
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
    expect((await sent("low")).filter((m) => m.to === owner.id).map((m) => m.text)).toEqual([
      low("Charger: sold out", 2, "Sold out"),
    ]);
  });

  it("removing a manager stops the messages still waiting to go to them", async () => {
    await confirm((await place(buyer, [[0, 1]])).id);
    await autoCancel((await place(buyer, [[1, 1]])).id);
    await removeMember(s.shopId, owner.id, manager.id);
    const rows = await db.select().from(outbox);
    const mine = (who: User) =>
      rows
        .filter((r) => r.chatId === who.id && /:(low|auto_cancelled)$/.test(r.dedupeKey ?? ""))
        .map((r) => r.status);
    expect(mine(manager)).toEqual(["dead", "dead"]);
    expect(mine(owner)).toEqual(["pending", "pending"]);
  });
});

describe("a very long list", () => {
  it("is cut so Telegram takes it, and the confirm still goes through", async () => {
    // 20 items with the longest names a shop can give, each the last one in stock.
    const names = Array.from(
      { length: 20 },
      (_, i) => `${String(i).padStart(2, "0")} ${"📱 phone ".repeat(13)}`,
    );
    expect(Math.max(...names.map((n) => n.length))).toBeLessThanOrEqual(120);
    const shop = await makeShop(
      "long",
      owner,
      names.map((name) => ({ name, priceSantim: 10_000, stock: 1 })),
    );
    await db
      .update(variants)
      .set({ options: ["x".repeat(40), "y".repeat(40)] })
      .where(inArray(variants.id, shop.variants));
    const o = await placeOrder(shop.shop, shop.shopId, buyer, {
      items: shop.variants.map((variantId) => ({ variantId, qty: 1, priceSantim: 10_000 })),
      fulfilment: "pickup",
    });
    await confirm(o.id, shop);
    const [m] = await sent("low");
    const shown = m!.text.split("\n").filter((l) => l.endsWith(": sold out"));
    // 13 of the 20 fit; the rest are behind the "…".
    expect(shown).toHaveLength(13);
    expect(shown[0]!.startsWith("00 ")).toBe(true);
    expect(m!.text.startsWith("Sold out at long\n\n00 ")).toBe(true);
    expect(m!.text.endsWith("\n…\n\nCounted after order #1 was confirmed.")).toBe(true);
    expect(m!.text.length).toBeLessThanOrEqual(4096);
  });

  it("is never cut inside an emoji, which the database would refuse", async () => {
    // One line longer than the cut, with an emoji sitting right on it.
    const line = `${"a".repeat(2799)}📱${"b".repeat(500)}`;
    const halves = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    // Cut without the care: half of the emoji is left, and the message can't even be saved.
    const careless = `${line.slice(0, 2800)}\n…`;
    expect(halves.test(careless)).toBe(true);
    await expect(queueMessage(db, { chatId: owner.id, text: careless })).rejects.toThrow();

    const cut = msg.shortItems(line);
    expect(cut).toBe(`${"a".repeat(2799)}\n…`);
    expect(halves.test(cut)).toBe(false);
    await queueMessage(db, { chatId: owner.id, text: cut });
    expect(await db.select().from(outbox)).toHaveLength(1);
  });
});

describe("the automatic cancel", () => {
  it("tells the shop's whole team, with a way to open the order", async () => {
    const o = await place(buyer, [[0, 1]]);
    await autoCancel(o.id);
    const [after] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(after!.status).toBe("cancelled");

    const msgs = await sent("auto_cancelled");
    expect(sorted(msgs.map((m) => m.to))).toEqual(sorted([owner.id, manager.id, staff.id]));
    for (const m of msgs) {
      expect(m.text).toBe(
        `Order #1 at bole-mobile was cancelled automatically: it wasn't confirmed within 24 hours ` +
          `(${formatEtb(6_500_000)}, ${o.buyerName}). The bot is letting the buyer know.`,
      );
      expect(m.all).toContain('"text":"Open order"');
      expect(m.all).toContain('?startapp=manage_bole-mobile_o1"');
    }
    // The buyer still gets their own message, and only that one.
    const toBuyer = (await db.select().from(outbox).where(eq(outbox.chatId, buyer.id))).map(
      (r) => r.dedupeKey,
    );
    expect(toBuyer).toContain(`o${o.id}:buyer:cancelled`);
    expect(toBuyer.filter((k) => k?.endsWith(":auto_cancelled"))).toEqual([]);
  });

  it("says so when the bot can't message the buyer", async () => {
    // The buyer blocked the bot after ordering: their own message can't arrive.
    const o = await place(buyer, [[0, 1]]);
    await setCanMessage(buyer.id, false);
    await autoCancel(o.id);
    const msgs = await sent("auto_cancelled");
    expect(msgs).toHaveLength(3);
    for (const m of msgs) {
      expect(m.text).toBe(
        `Order #1 at bole-mobile was cancelled automatically: it wasn't confirmed within 24 hours ` +
          `(${formatEtb(6_500_000)}, ${o.buyerName}). ` +
          `The bot can't message this buyer, so they may not know yet. Please call them.`,
      );
    }
  });

  it("a team member who ordered from their own shop hears as the buyer and as the team", async () => {
    const o = await place(staff, [[1, 1]]);
    await autoCancel(o.id);
    const keys = (await db.select().from(outbox).where(eq(outbox.chatId, staff.id))).map((r) => r.dedupeKey);
    expect(keys).toContain(`o${o.id}:buyer:cancelled`);
    expect(keys).toContain(`o${o.id}:staff:${staff.id}:auto_cancelled`);
  });

  it("is not what a cancel by the buyer or by the shop is called", async () => {
    const byBuyer = await place(buyer, [[1, 1]]);
    await cancelByBuyer(s.shop, s.shopId, buyer.id, byBuyer.publicId);
    const byShop = await place(buyer, [[1, 1]]);
    await changeStatus(
      s.shop,
      s.shopId,
      byShop.id,
      "cancelled",
      { kind: "staff", userId: owner.id },
      { reason: "out_of_stock" },
    );
    expect(await sent("auto_cancelled")).toEqual([]);
  });

  it("running it twice doesn't tell the team twice", async () => {
    const o = await place(buyer, [[0, 1]]);
    await autoCancel(o.id);
    await db
      .update(jobs)
      .set({ status: "pending", runAt: new Date(Date.now() - 1000) })
      .where(eq(jobs.dedupeKey, `o${o.id}:auto_cancel`));
    await runJobs();
    expect(await sent("auto_cancelled")).toHaveLength(3);
  });

  it("the same message queued twice is kept once", async () => {
    const shop = { code: s.shop.code, name: s.shop.name, pickupAddress: null };
    const o = await place(buyer, [[0, 1]]);
    const info: msg.OrderInfo = {
      id: o.id,
      publicId: o.publicId,
      number: o.number,
      status: "cancelled",
      fulfilment: "pickup",
      totalSantim: o.totalSantim,
      buyerName: o.buyerName,
      zoneName: null,
      address: null,
      itemsLine: "",
    };
    for (let i = 0; i < 2; i++) {
      await queueMessage(db, msg.staffAutoCancelled(owner.id, shop, info, 24, true));
      await queueMessage(
        db,
        msg.staffLowStock(owner.id, shop, info, [{ name: "iPhone 13", options: [], left: 1, held: 0 }]),
      );
    }
    expect(await sent("auto_cancelled")).toHaveLength(1);
    expect(await sent("low")).toHaveLength(1);
  });
});

describe("with bot order alerts switched off", () => {
  it("the shop gets neither message, and the buyer still hears", async () => {
    await setSwitch(owner.id, "order_alerts", false, null);

    const gone = await place(buyer, [[1, 1]]);
    await autoCancel(gone.id);
    expect(await sent("auto_cancelled")).toEqual([]);

    const kept = await place(buyer, [[0, 1]]);
    await confirm(kept.id);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });
    expect(await sent("low")).toEqual([]);

    const toBuyer = (await db.select().from(outbox).where(eq(outbox.chatId, buyer.id))).map(
      (r) => r.dedupeKey,
    );
    expect(toBuyer).toContain(`o${gone.id}:buyer:cancelled`);
    expect(toBuyer).toContain(`o${kept.id}:buyer:confirmed`);
    // For these two orders nobody in the shop was sent anything by the bot. (A cancel by the buyer
    // and "the buyer says they got it" are told whatever the switch says.)
    const toTeam = await db.select().from(outbox);
    expect(toTeam.filter((r) => [owner.id, manager.id, staff.id].includes(r.chatId))).toEqual([]);
  });
});

describe("when an order's own jobs were lost or skipped", () => {
  it("the safety net releases the hold and cancels it, once, and leaves orders still in time alone", async () => {
    const late = await place(buyer, [[0, 1]]);
    const fresh = await place(buyer, [[1, 1]]);
    // Their jobs are gone (as when skipped by hand), and the late one is 25 hours old.
    await db.delete(jobs);
    await db
      .update(orders)
      .set({
        createdAt: new Date(Date.now() - 25 * 3_600_000),
        holdExpiresAt: new Date(Date.now() - 23 * 3_600_000),
      })
      .where(eq(orders.id, late.id));
    expect(await overdueOrders()).toEqual({ released: 1, cancelled: 1 });
    expect(await overdueOrders()).toEqual({ released: 0, cancelled: 0 });
    const [a] = await db.select().from(orders).where(eq(orders.id, late.id));
    expect(a).toMatchObject({ status: "cancelled", stockState: "released" });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
    expect((await sent("auto_cancelled")).length).toBeGreaterThan(0);
    const [b] = await db.select().from(orders).where(eq(orders.id, fresh.id));
    expect(b).toMatchObject({ status: "new", stockState: "held" });
  });
});
