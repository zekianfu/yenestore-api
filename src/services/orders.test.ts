import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { buyerBlocks, jobs, orders, outbox } from "../db/schema";
import { runJobs } from "../jobs/runner";
import { ApiError } from "../lib/errors";
import { makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder, releaseHold, staffOrders, todaySummary } from "./orders";
import type { User } from "./users";

let owner: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  owner = await makeUser({ name: "Owner" });
  buyer = await makeUser({ name: "Buyer" });
  s = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 2 },
    { name: "Galaxy A15", priceSantim: 1_850_000, stock: 10 },
  ]);
});

const order = (variantId: number, qty = 1, priceSantim?: number, extra: object = {}) => ({
  items: [
    { variantId, qty, priceSantim: priceSantim ?? (variantId === s.variants[0] ? 6_500_000 : 1_850_000) },
  ],
  fulfilment: "pickup" as const,
  ...extra,
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof ApiError) return err.code;
    throw err;
  }
}

describe("placing an order", () => {
  it("holds the stock, numbers orders per shop, and queues the buyer and shop messages", async () => {
    const o1 = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!));
    expect(o1.number).toBe(1);
    expect(o1.stockState).toBe("held");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 1 });

    const other = await makeShop(
      "merkato-style",
      owner,
      [{ name: "Dress", priceSantim: 120_000, stock: 5 }],
      { type: "clothes" },
    );
    const o2 = await placeOrder(other.shop, other.shopId, buyer, {
      items: [{ variantId: other.variants[0]!, qty: 1, priceSantim: 120_000 }],
      fulfilment: "pickup",
    });
    const o3 = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    expect(o2.number).toBe(1);
    expect(o3.number).toBe(2);

    const msgs = await db.select({ chatId: outbox.chatId, key: outbox.dedupeKey }).from(outbox);
    expect(msgs.filter((m) => m.chatId === buyer.id)).toHaveLength(3);
    expect(msgs.filter((m) => m.chatId === owner.id)).toHaveLength(3);
    const timed = await db
      .select({ kind: jobs.kind })
      .from(jobs)
      .where(sql`${jobs.payload}->>'orderId' = ${String(o1.id)}`);
    expect(timed.map((j) => j.kind).sort()).toEqual([
      "order.auto_cancel",
      "order.release_hold",
      "order.remind",
      "order.remind",
    ]);
  });

  it("never sells the last item twice, even at the same moment", async () => {
    const buyers = await Promise.all([1, 2, 3, 4].map(() => makeUser()));
    const results = await Promise.all(
      buyers.map((b) => codeOf(placeOrder(s.shop, s.shopId, b, order(s.variants[0]!, 1)))),
    );
    // Stock 2, and unconfirmed orders may hold at most 3: exactly two succeed.
    expect(results.filter((r) => r === "ok")).toHaveLength(2);
    expect(results.filter((r) => r === "out_of_stock")).toHaveLength(2);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 2 });
  });

  it("limits how much unconfirmed orders hold together, but one order can always hold its full amount", async () => {
    const a = await makeUser();
    const b = await makeUser();
    expect(await codeOf(placeOrder(s.shop, s.shopId, a, order(s.variants[1]!, 5)))).toBe("ok");
    expect(await codeOf(placeOrder(s.shop, s.shopId, b, order(s.variants[1]!, 1)))).toBe("out_of_stock");
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 10, held: 5 });
  });

  it("refuses changed prices, a missing phone, too many open orders and a closed shop", async () => {
    expect(await codeOf(placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!, 1, 1_700_000)))).toBe(
      "price_changed",
    );
    const noPhone = await makeUser({ phone: null });
    expect(await codeOf(placeOrder(s.shop, s.shopId, noPhone, order(s.variants[1]!)))).toBe("phone_required");
    for (let i = 0; i < 3; i++) await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!, 1));
    expect(await codeOf(placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!)))).toBe(
      "too_many_open_orders",
    );
    expect(
      await codeOf(placeOrder({ ...s.shop, status: "paused" }, s.shopId, buyer, order(s.variants[1]!))),
    ).toBe("shop_closed");
    expect(await codeOf(placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!, 11)))).toBe(
      "validation_failed",
    );
  });

  it("charges the zone's delivery fee and requires an address", async () => {
    expect(
      await codeOf(
        placeOrder(
          s.shop,
          s.shopId,
          buyer,
          order(s.variants[1]!, 1, undefined, { fulfilment: "delivery", zoneId: s.zoneId }),
        ),
      ),
    ).toBe("validation_failed");
    const o = await placeOrder(
      s.shop,
      s.shopId,
      buyer,
      order(s.variants[1]!, 2, undefined, {
        fulfilment: "delivery",
        zoneId: s.zoneId,
        address: "Near Edna Mall",
      }),
    );
    expect(o.subtotalSantim).toBe(3_700_000);
    expect(o.deliveryFeeSantim).toBe(10_000);
    expect(o.totalSantim).toBe(3_710_000);
  });

  it("leaves nothing behind when a later item fails", async () => {
    const result = await codeOf(
      placeOrder(s.shop, s.shopId, buyer, {
        items: [
          { variantId: s.variants[1]!, qty: 1, priceSantim: 1_850_000 },
          { variantId: s.variants[0]!, qty: 3, priceSantim: 6_500_000 },
        ],
        fulfilment: "pickup",
      }),
    );
    expect(result).toBe("out_of_stock");
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 10, held: 0 });
    expect(await db.select().from(orders)).toHaveLength(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
  });
});

describe("running an order", () => {
  it("confirm takes the held stock; staff cancel after that puts it back", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!));
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff", userId: owner.id });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });
    expect(await codeOf(changeStatus(s.shop, s.shopId, o.id, "delivered", { kind: "staff" }))).toBe(
      "invalid_transition",
    );
    await changeStatus(
      s.shop,
      s.shopId,
      o.id,
      "cancelled",
      { kind: "staff", userId: owner.id },
      { reason: "out_of_stock" },
    );
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
  });

  it("goes new → confirmed → ready for pickup → delivered, and the buyer can cancel only while new", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff" });
    expect(
      await codeOf(
        changeStatus(
          s.shop,
          s.shopId,
          o.id,
          "cancelled",
          { kind: "buyer", userId: buyer.id },
          { reason: "buyer_cancelled" },
        ),
      ),
    ).toBe("invalid_transition");
    expect(await codeOf(changeStatus(s.shop, s.shopId, o.id, "out_for_delivery", { kind: "staff" }))).toBe(
      "invalid_transition",
    );
    await changeStatus(s.shop, s.shopId, o.id, "ready_for_pickup", { kind: "staff" });
    const done = await changeStatus(s.shop, s.shopId, o.id, "delivered", { kind: "staff" });
    expect(done.status).toBe("delivered");
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 9, held: 0 });
    // Timed work for a confirmed order is switched off; only the review request (a day later) waits.
    const pending = await db.select().from(jobs).where(eq(jobs.status, "pending"));
    expect(pending.map((j) => j.kind)).toEqual(["review.ask"]);
  });

  it("releases a hold after 2 hours, and confirming then checks the stock again", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!, 2));
    await db
      .update(orders)
      .set({ holdExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(orders.id, o.id));
    expect(await releaseHold(s.shopId, o.id)).toBe(true);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });

    // Someone else buys one in the meantime: this order can no longer be confirmed.
    const other = await makeUser();
    const o2 = await placeOrder(s.shop, s.shopId, other, order(s.variants[0]!, 1));
    await changeStatus(s.shop, s.shopId, o2.id, "confirmed", { kind: "staff" });
    expect(await codeOf(changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff" }))).toBe(
      "out_of_stock",
    );
    // Cancelling it then returns nothing (it holds nothing).
    await changeStatus(s.shop, s.shopId, o.id, "cancelled", { kind: "staff" }, { reason: "out_of_stock" });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 1, held: 0 });
  });

  it("blocks a buyer at that shop after 3 refusals, by account and phone", async () => {
    for (let i = 0; i < 3; i++) {
      const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
      await changeStatus(
        s.shop,
        s.shopId,
        o.id,
        "cancelled",
        { kind: "staff" },
        { reason: i % 2 ? "no_answer" : "buyer_refused" },
      );
    }
    const blocks = await db.select().from(buyerBlocks);
    expect(blocks).toHaveLength(1);
    expect(await codeOf(placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!)))).toBe("blocked");
    // A new Telegram account with the same phone is blocked too.
    const sameP = await makeUser({ phone: buyer.phone });
    expect(await codeOf(placeOrder(s.shop, s.shopId, sameP, order(s.variants[1]!)))).toBe("blocked");
    // Other shops are not affected.
    const other = await makeShop("merkato-style", owner, [{ name: "Dress", priceSantim: 120_000, stock: 5 }]);
    expect(
      await codeOf(
        placeOrder(other.shop, other.shopId, buyer, {
          items: [{ variantId: other.variants[0]!, qty: 1, priceSantim: 120_000 }],
          fulfilment: "pickup",
        }),
      ),
    ).toBe("ok");
  });

  it("the job runner cancels an order nobody confirmed in 24 hours and tells the buyer", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!));
    await db
      .update(jobs)
      .set({ runAt: new Date(Date.now() - 1000) })
      .where(eq(jobs.dedupeKey, `o${o.id}:auto_cancel`));
    await runJobs();
    const [after] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(after!.status).toBe("cancelled");
    expect(after!.cancelReason).toBe("not_confirmed");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 2, held: 0 });
    const toBuyer = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `o${o.id}:buyer:cancelled`));
    expect(toBuyer).toHaveLength(1);
  });

  it("the job runner reminds the shop only while the order is still new", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!));
    await db
      .update(jobs)
      .set({ runAt: new Date(Date.now() - 1000) })
      .where(eq(jobs.dedupeKey, `o${o.id}:remind:15m`));
    await runJobs();
    expect(
      await db
        .select()
        .from(outbox)
        .where(eq(outbox.dedupeKey, `o${o.id}:staff:${owner.id}:remind:15m`)),
    ).toHaveLength(1);
  });
});

describe("review findings (24 Dec)", () => {
  it("one buyer sending 5 orders at the same moment still gets at most 3 open orders", async () => {
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map(() => codeOf(placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!, 1)))),
    );
    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results.filter((r) => r === "too_many_open_orders")).toHaveLength(2);
  });

  it("the automatic cancel never cancels an order staff already confirmed", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[0]!));
    await changeStatus(s.shop, s.shopId, o.id, "confirmed", { kind: "staff" });
    expect(
      await codeOf(
        changeStatus(s.shop, s.shopId, o.id, "cancelled", { kind: "system" }, { reason: "not_confirmed" }),
      ),
    ).toBe("invalid_transition");
    // And the job itself finishes quietly.
    await db
      .update(jobs)
      .set({ status: "pending", runAt: new Date(Date.now() - 1000) })
      .where(eq(jobs.dedupeKey, `o${o.id}:auto_cancel`));
    await runJobs();
    const [after] = await db.select().from(orders).where(eq(orders.id, o.id));
    expect(after!.status).toBe("confirmed");
    const [job] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.dedupeKey, `o${o.id}:auto_cancel`));
    expect(job!.status).toBe("done");
  });

  it("handles totals above 21.4 million ETB (cars, large orders)", async () => {
    const car = await makeShop("addis-cars", owner, [
      { name: "Toyota Land Cruiser", priceSantim: 2_500_000_000, stock: 2 },
    ]);
    const o = await placeOrder(car.shop, car.shopId, buyer, {
      items: [{ variantId: car.variants[0]!, qty: 2, priceSantim: 2_500_000_000 }],
      fulfilment: "pickup",
    });
    expect(o.totalSantim).toBe(5_000_000_000);
  });
});

describe("today so far (owner's orders page)", () => {
  it("counts every order placed today, not ones from before, and only this shop's", async () => {
    await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    const old = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    await db
      .update(orders)
      .set({ createdAt: sql`now() - interval '2 days'` })
      .where(eq(orders.publicId, old.publicId));
    const other = await makeShop(
      "merkato-style",
      owner,
      [{ name: "Dress", priceSantim: 120_000, stock: 5 }],
      {
        type: "clothes",
      },
    );
    await placeOrder(other.shop, other.shopId, buyer, {
      items: [{ variantId: other.variants[0]!, qty: 1, priceSantim: 120_000 }],
      fulfilment: "pickup",
    });
    const today = await todaySummary(s.shopId);
    expect(today.ordersToday).toBe(1);
    expect(today.newCount).toBe(2);
  });
});

describe("owner's order search", () => {
  it("looks through every status by number, full phone or name, and only in this shop", async () => {
    const selam = await makeUser({ name: "Selam" });
    const o1 = await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    await placeOrder(s.shop, s.shopId, buyer, order(s.variants[1]!));
    await placeOrder(s.shop, s.shopId, selam, order(s.variants[1]!));
    await changeStatus(s.shop, s.shopId, o1.id, "confirmed", { kind: "staff", userId: owner.id });
    const other = await makeShop("merkato", owner, [{ name: "Dress", priceSantim: 120_000, stock: 5 }]);
    await placeOrder(other.shop, other.shopId, selam, {
      items: [{ variantId: other.variants[0]!, qty: 1, priceSantim: 120_000 }],
      fulfilment: "pickup",
    });

    const numbers = async (q: string) =>
      (await staffOrders(s.shopId, { q, status: ["new"] })).map((o) => o.number);
    // #1 is confirmed, but a search ignores the "New" tab it was asked from.
    expect(await numbers("#1")).toEqual([1]);
    expect(await numbers("1")).toEqual([1]);
    // The full number as people type it ("09…"), though lists only show it hidden.
    expect(await numbers("0" + buyer.phone!.slice(4))).toEqual([2, 1]);
    expect(await numbers(buyer.phone!.slice(-4))).toEqual([2, 1]);
    expect(await numbers("sel")).toEqual([3]);
    expect(await numbers("%_")).toEqual([]);
  });
});
