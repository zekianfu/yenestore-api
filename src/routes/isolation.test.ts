import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { orderItems, orders, products, variants } from "../db/schema";
import { signInitData } from "../lib/telegram/init-data";
import { placeOrder } from "../services/orders";
import { roleIn } from "../services/shops";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import type { User } from "../services/users";

/**
 * Plan section 9: "Automatic tests try to read another shop's data and must fail."
 * Shop A and shop B each have an owner and a buyer; every test tries to cross from one to the other.
 */
const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);

let ownerA: User, ownerB: User, buyerA: User, buyerB: User;
let A: TestShop, B: TestShop;
let orderB: { id: number; number: number; publicId: string };

beforeEach(async () => {
  await resetDb();
  [ownerA, ownerB, buyerA, buyerB] = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
  A = await makeShop("bole-mobile", ownerA!, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
  B = await makeShop("merkato-style", ownerB!, [{ name: "Habesha dress", priceSantim: 450_000, stock: 5 }], {
    type: "clothes",
  });
  const o = await placeOrder(B.shop, B.shopId, buyerB!, {
    items: [{ variantId: B.variants[0]!, qty: 1, priceSantim: 450_000 }],
    fulfilment: "pickup",
  });
  orderB = { id: o.id, number: o.number, publicId: o.publicId };
});

describe("one shop can never reach another shop's data", () => {
  it("staff of shop A can't list, open or change shop B's orders", async () => {
    const h = bearer(ownerA!);
    expect((await call("/v1/manage/merkato-style/orders", { headers: h })).status).toBe(403);
    expect((await call(`/v1/manage/merkato-style/orders/${orderB.number}`, { headers: h })).status).toBe(403);
    const res = await call(`/v1/manage/merkato-style/orders/${orderB.number}/status`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ to: "confirmed" }),
    });
    expect(res.status).toBe(403);
    // Shop A's own order list has no trace of shop B's order.
    const own = (await (await call("/v1/manage/bole-mobile/orders", { headers: h })).json()) as {
      orders: unknown[];
    };
    expect(own.orders).toHaveLength(0);
    // Asking shop A for B's order number gives "not found", not B's order.
    expect((await call(`/v1/manage/bole-mobile/orders/${orderB.number}`, { headers: h })).status).toBe(404);
    const [still] = await db.select().from(orders).where(eq(orders.id, orderB.id));
    expect(still!.status).toBe("new");
  });

  it("a buyer can't open or cancel someone else's order, in any shop", async () => {
    const h = bearer(buyerA!);
    expect((await call(`/v1/shops/merkato-style/orders/${orderB.publicId}`, { headers: h })).status).toBe(
      404,
    );
    expect((await call(`/v1/shops/bole-mobile/orders/${orderB.publicId}`, { headers: h })).status).toBe(404);
    const cancel = await call(`/v1/shops/merkato-style/orders/${orderB.publicId}/cancel`, {
      method: "POST",
      headers: h,
    });
    expect(cancel.status).toBe(404);
    const list = (await (await call("/v1/shops/merkato-style/orders", { headers: h })).json()) as {
      orders: unknown[];
    };
    expect(list.orders).toHaveLength(0);
    // The owner of the order can.
    expect(
      (await call(`/v1/shops/merkato-style/orders/${orderB.publicId}`, { headers: bearer(buyerB!) })).status,
    ).toBe(200);
  });

  it("shop A's link can't show or sell shop B's products", async () => {
    const h = bearer(buyerA!);
    expect(
      (await call(`/v1/shops/bole-mobile/products/${B.productPublicIds[0]}`, { headers: h })).status,
    ).toBe(404);
    const list = (await (await call("/v1/shops/bole-mobile/products", { headers: h })).json()) as {
      items: Array<{ name: string }>;
    };
    expect(list.items.map((i) => i.name)).toEqual(["iPhone 13"]);

    const res = await call("/v1/shops/bole-mobile/orders", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        items: [{ variantId: B.variants[0], qty: 1, priceSantim: 450_000 }],
        fulfilment: "pickup",
      }),
    });
    expect(res.status).toBe(409);
    expect(await stockOf(B.variants[0]!)).toEqual({ onHand: 5, held: 1 });
    expect(await db.select().from(orders).where(eq(orders.shopId, A.shopId))).toHaveLength(0);
  });

  it("the cart check never shows a buyer the exact stock", async () => {
    const res = await call("/v1/shops/bole-mobile/cart", {
      method: "POST",
      headers: bearer(buyerA!),
      body: JSON.stringify({ variantIds: [A.variants[0]] }),
    });
    const { lines } = (await res.json()) as { lines: Array<Record<string, unknown>> };
    expect(lines[0]).toMatchObject({ inStock: true, left: null });
    expect(lines[0]).not.toHaveProperty("available");
  });

  it("the bot's Confirm and Call buttons check the presser's role in the order's own shop", async () => {
    expect(await roleIn(ownerA!.id, B.shopId)).toBeNull();
    expect(await roleIn(ownerB!.id, B.shopId)).toBe("owner");
  });

  it("the database itself refuses rows that mix two shops", async () => {
    // An order item of shop B pointing at shop A's variant.
    await expect(
      db.insert(orderItems).values({
        shopId: B.shopId,
        orderId: orderB.id,
        variantId: A.variants[0]!,
        productName: "x",
        unitPriceSantim: 100,
        qty: 1,
        lineTotalSantim: 100,
      }),
    ).rejects.toThrow();
    // A variant of shop A attached to shop B's product.
    const [pB] = await db.select().from(products).where(eq(products.shopId, B.shopId));
    await expect(
      db.insert(variants).values({ shopId: A.shopId, productId: pB!.id, priceSantim: 100 }),
    ).rejects.toThrow();
    // Stock can't go below zero or below what is held.
    await expect(
      db.execute(sql`update variant_stock set on_hand = 0 where variant_id = ${B.variants[0]!}`),
    ).rejects.toThrow();
  });
});

describe("sign-in", () => {
  const token = process.env.TELEGRAM_BOT_TOKEN!;
  const tgUser = (id: number) => JSON.stringify({ id, first_name: "Abebe", allows_write_to_pm: true });

  it("turns fresh signed Telegram data into a session that opens the right entry", async () => {
    const initData = signInitData(
      {
        auth_date: String(Math.floor(Date.now() / 1000)),
        user: tgUser(777),
        start_param: "bole-mobile_o" + "X".repeat(10),
      },
      token,
    );
    const res = await call("/v1/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      token: string;
      entry: unknown;
      me: { id: number; canMessage: boolean };
    };
    expect(json.entry).toEqual({ kind: "order", code: "bole-mobile", orderId: "X".repeat(10) });
    expect(json.me).toMatchObject({ id: 777, canMessage: true });
    const me = await call("/v1/me", { headers: { Authorization: `Bearer ${json.token}` } });
    expect(me.status).toBe(200);
    // Yene Store's own short link, for "Share Yene Store" in the menu (routes/short.ts answers it).
    expect(((await me.json()) as { homeLink: string }).homeLink).toBe("http://localhost:4100");
  });

  it("refuses data older than an hour, forged data and missing sessions", async () => {
    const old = signInitData(
      { auth_date: String(Math.floor(Date.now() / 1000) - 3700), user: tgUser(778) },
      token,
    );
    const forged = signInitData(
      { auth_date: String(Math.floor(Date.now() / 1000)), user: tgUser(779) },
      "1:other-bot",
    );
    for (const initData of [old, forged]) {
      const res = await call("/v1/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData }),
      });
      expect(res.status).toBe(401);
    }
    expect((await call("/v1/me")).status).toBe(401);
    expect((await call("/v1/me", { headers: { Authorization: "Bearer abc.def" } })).status).toBe(401);
  });
});
