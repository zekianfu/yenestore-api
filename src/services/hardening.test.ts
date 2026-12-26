import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { jobs, orders, outbox, products, users } from "../db/schema";
import { cleanup, removeOldRows } from "../jobs/cleanup";
import { dbSsl } from "../config/db-ssl";
import { ApiError } from "../lib/errors";
import { makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { adminOrder, listBuyers } from "./admin-orders";
import { priceCart } from "./catalogue";
import { shortItems } from "./messages";
import { cancelByBuyer, changeStatus, placeOrder, staffOrders } from "./orders";
import type { User } from "./users";

let owner: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  owner = await makeUser({ name: "Owner" });
  buyer = await makeUser({ name: "Buyer" });
  s = await makeShop("bole-mobile", owner, [
    { name: "iPhone 13", priceSantim: 6_500_000, stock: 5 },
    { name: "Galaxy A15", priceSantim: 1_850_000, stock: 10 },
  ]);
});

const pickup = (extra: object = {}) => ({
  items: [{ variantId: s.variants[1]!, qty: 1, priceSantim: 1_850_000 }],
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

describe("the same checkout sent twice", () => {
  it("makes one order and gives the first one back, even sent at the same moment", async () => {
    const key = "k".repeat(24);
    const [a, b] = await Promise.all([
      placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: key })),
      placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: key })),
    ]);
    expect(a.id).toBe(b.id);
    const again = await placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: key }));
    expect(again.id).toBe(a.id);
    expect(await db.select({ id: orders.id }).from(orders)).toHaveLength(1);
    expect(await stockOf(s.variants[1]!)).toEqual({ onHand: 10, held: 1 });
    // A new checkout (new key) is a new order.
    const other = await placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: "z".repeat(24) }));
    expect(other.id).not.toBe(a.id);
  });

  it("refuses a key already used at another shop, and another buyer's same key is their own", async () => {
    const key = "q".repeat(24);
    await placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: key }));
    const two = await makeShop("merkato", owner, [{ name: "Dress", priceSantim: 100_000, stock: 3 }], {
      type: "clothes",
    });
    expect(
      await codeOf(
        placeOrder(two.shop, two.shopId, buyer, {
          items: [{ variantId: two.variants[0]!, qty: 1, priceSantim: 100_000 }],
          fulfilment: "pickup",
          clientKey: key,
        }),
      ),
    ).toBe("validation_failed");
    const someone = await makeUser({ name: "Someone" });
    const theirs = await placeOrder(s.shop, s.shopId, someone, pickup({ clientKey: key }));
    expect(theirs.buyerId).toBe(someone.id);
  });
});

describe("cancelling again and again", () => {
  it("stops a buyer after 3 own cancels at one shop in a day", async () => {
    for (let i = 0; i < 3; i++) {
      const o = await placeOrder(s.shop, s.shopId, buyer, pickup());
      await cancelByBuyer(s.shop, s.shopId, buyer.id, o.publicId);
    }
    expect(await codeOf(placeOrder(s.shop, s.shopId, buyer, pickup()))).toBe("too_many_cancels");
    // Cancels by the shop don't count against the buyer.
    const other = await makeUser({ name: "Other" });
    for (let i = 0; i < 3; i++) {
      const o = await placeOrder(s.shop, s.shopId, other, pickup());
      await changeStatus(
        s.shop,
        s.shopId,
        o.id,
        "cancelled",
        { kind: "staff", userId: owner.id },
        {
          reason: "out_of_stock",
        },
      );
    }
    expect(await codeOf(placeOrder(s.shop, s.shopId, other, pickup()))).toBe("ok");
  });
});

describe("hidden products in a saved cart", () => {
  it("are left out of the cart's prices", async () => {
    const [first] = await db
      .select({ productId: products.id })
      .from(products)
      .where(eq(products.shopId, s.shopId))
      .orderBy(products.id)
      .limit(1);
    await db.update(products).set({ status: "hidden" }).where(eq(products.id, first!.productId));
    const lines = await priceCart(s.shopId, [s.variants[0]!, s.variants[1]!]);
    expect(lines.map((l) => l.variantId)).toEqual([s.variants[1]]);
  });
});

describe("support staff", () => {
  it("don't see a buyer's address on an order", async () => {
    await db.execute(sql`update shops set delivery_enabled = true where id = ${s.shopId}`);
    const o = await placeOrder(s.shop, s.shopId, buyer, pickup());
    await db
      .update(orders)
      .set({ address: "Bole, near the school", lat: 9.0, lng: 38.7 })
      .where(eq(orders.id, o.id));
    const asSupport = await adminOrder(o.id, "support");
    expect(asSupport.address).toBeNull();
    expect(asSupport.lat).toBeNull();
    const asSuper = await adminOrder(o.id, "super_admin");
    expect(asSuper.address).toBe("Bole, near the school");
  });
});

describe("buyers list", () => {
  it("is ordered by the saved last-order time", async () => {
    const early = await makeUser({ name: "Early" });
    await placeOrder(s.shop, s.shopId, early, pickup());
    await placeOrder(s.shop, s.shopId, buyer, pickup());
    const [u] = await db.select({ at: users.lastOrderAt }).from(users).where(eq(users.id, buyer.id));
    expect(u!.at).toBeInstanceOf(Date);
    await db
      .update(users)
      .set({ lastOrderAt: sql`now() - interval '1 day'` })
      .where(eq(users.id, buyer.id));
    const list = await listBuyers("", "super_admin");
    expect(list.buyers.map((b) => b.id)).toEqual([early.id, buyer.id]);
    expect(list.buyers[0]!.orders).toBe(1);
    // People who never ordered aren't listed.
    expect(list.buyers.some((b) => b.id === owner.id)).toBe(false);
  });
});

describe("cleanup", () => {
  it("removes old sent messages and finished jobs, and keeps recent and pending ones", async () => {
    await db.insert(outbox).values([
      { chatId: buyer.id, method: "sendMessage", payload: {}, status: "sent", dedupeKey: "old-sent" },
      { chatId: buyer.id, method: "sendMessage", payload: {}, status: "sent", dedupeKey: "new-sent" },
      { chatId: buyer.id, method: "sendMessage", payload: {}, status: "pending", dedupeKey: "old-pending" },
    ]);
    await db.execute(
      sql`update outbox set created_at = now() - interval '40 days', sent_at = now() - interval '40 days'
          where dedupe_key in ('old-sent', 'old-pending')`,
    );
    await db.insert(jobs).values([
      { kind: "order.remind", runAt: new Date(), payload: {}, status: "done", dedupeKey: "j-old" },
      { kind: "order.remind", runAt: new Date(), payload: {}, status: "pending", dedupeKey: "j-pending" },
    ]);
    await db.execute(
      sql`update jobs set created_at = now() - interval '10 days', done_at = now() - interval '10 days'
          where dedupe_key in ('j-old', 'j-pending')`,
    );
    expect(await removeOldRows()).toEqual({ outbox: 1, jobs: 1 });
    const left = await db.select({ k: outbox.dedupeKey }).from(outbox);
    expect(left.map((r) => r.k).sort()).toEqual(["new-sent", "old-pending"]);
    const jobsLeft = await db.select({ k: jobs.dedupeKey }).from(jobs);
    expect(jobsLeft.map((r) => r.k)).toEqual(["j-pending"]);
  });
});

describe("a checkout sent again after a change at the shop", () => {
  it("still gets its order back when the shop was paused in between", async () => {
    const key = "p".repeat(24);
    const first = await placeOrder(s.shop, s.shopId, buyer, pickup({ clientKey: key }));
    const paused = { ...s.shop, status: "paused" as const };
    const again = await placeOrder(paused, s.shopId, buyer, pickup({ clientKey: key }));
    expect(again.id).toBe(first.id);
  });
});

describe("cleanup turns", () => {
  it("runs once per hour across all server copies", async () => {
    await cleanup();
    await db.insert(outbox).values({
      chatId: buyer.id,
      method: "sendMessage",
      payload: {},
      status: "sent",
      dedupeKey: "late-old",
    });
    await db.execute(
      sql`update outbox set created_at = now() - interval '40 days', sent_at = now() - interval '40 days'`,
    );
    // Another copy asking a minute later doesn't get a turn: the old row stays.
    await cleanup();
    expect(await db.select({ k: outbox.dedupeKey }).from(outbox)).toHaveLength(1);
    // An hour later it does.
    await db.execute(
      sql`update platform_settings set value = jsonb_build_object('at', now() - interval '2 hours') where key = 'cleanup_lease'`,
    );
    await cleanup();
    expect(await db.select({ k: outbox.dedupeKey }).from(outbox)).toHaveLength(0);
  });
});

describe("database encryption setting", () => {
  it("refuses a misspelt value instead of turning encryption off", () => {
    expect(dbSsl("verify-full")).toBe("verify-full");
    expect(dbSsl("disable")).toBe(false);
    expect(dbSsl(undefined)).toBe(false);
    expect(() => dbSsl("verify_full")).toThrow();
  });
});

describe("audit fixes, 25 Dec", () => {
  it("waiting orders hold up to half a well-stocked item, so one order can't close it", async () => {
    const other = await makeUser({ name: "Second buyer" });
    const big = await makeShop("big-stock", owner, [{ name: "Charger", priceSantim: 100_000, stock: 50 }]);
    const line = (qty: number) => ({
      items: [{ variantId: big.variants[0]!, qty, priceSantim: 100_000 }],
      fulfilment: "pickup" as const,
    });
    await placeOrder(big.shop, big.shopId, buyer, line(3));
    // Before: the limit of 3 was reached and everyone else got "Many people are ordering this".
    expect(await codeOf(placeOrder(big.shop, big.shopId, other, line(1)))).toBe("ok");
    // A small stock keeps the shop's own limit of 3.
    const small = await makeShop("small-stock", owner, [{ name: "Case", priceSantim: 50_000, stock: 4 }]);
    const few = (qty: number) => ({
      items: [{ variantId: small.variants[0]!, qty, priceSantim: 50_000 }],
      fulfilment: "pickup" as const,
    });
    await placeOrder(small.shop, small.shopId, buyer, few(3));
    expect(await codeOf(placeOrder(small.shop, small.shopId, other, few(1)))).not.toBe("ok");
  });

  it("the owner's order list continues after the 50th order", async () => {
    const made: number[] = [];
    for (let i = 0; i < 4; i++) {
      const someone = await makeUser({ name: `Buyer ${i}` });
      made.push((await placeOrder(s.shop, s.shopId, someone, pickup())).id);
    }
    const all = await staffOrders(s.shopId, { limit: 2 });
    expect(all.map((o) => o.id)).toEqual([made[3], made[2]]);
    const older = await staffOrders(s.shopId, { limit: 2, before: all[1]!.id });
    expect(older.map((o) => o.id)).toEqual([made[1], made[0]]);
  });

  it("a very long item list is cut so Telegram still takes the message", () => {
    const long = Array.from(
      { length: 20 },
      (_, i) => `2 × ${"A very long product name ".repeat(8)}${i}`,
    ).join("\n");
    expect(long.length).toBeGreaterThan(3500);
    const cut = shortItems(long);
    expect(cut.length).toBeLessThanOrEqual(3002);
    expect(cut.endsWith("…")).toBe(true);
    expect(shortItems("1 × Charger")).toBe("1 × Charger");
  });
});
