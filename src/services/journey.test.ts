import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { outbox, platformStaff, shops, variantStock } from "../db/schema";
import { bearer, makeUser, resetDb } from "../test/fixtures";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

// Storage isn't running in tests: pretend the applicant's licence photo was uploaded.
const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    paperExists: async (key: string) => uploaded.has(key),
    deletePapers: async () => {},
    prunePapers: async () => {},
  };
});

const app = createApp();
async function call<T = Record<string, unknown>>(u: User, method: string, path: string, data?: unknown) {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}
const messagesTo = async (u: User) =>
  (await db.select({ payload: outbox.payload }).from(outbox).where(eq(outbox.chatId, u.id))).map(
    (r) => (r.payload as { text: string }).text,
  );

beforeEach(async () => {
  await resetDb();
  uploaded.clear();
});

describe("the whole journey", () => {
  it("apply → approve → set up → open → order → deliver → review, with a bot message at each step", async () => {
    const seller = await makeUser({ name: "Kidus" });
    const admin = await makeUser({ name: "Rahel" });
    const buyer = await makeUser({ name: "Hana" });
    await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
    clearSwitchCache();
    for (const k of ["signup_proof", "signup_tin", "signup_terms", "signup_approval"] as const)
      await setSwitch(admin.id, k, true, null);

    // 1. A business applies with a licence.
    const draft = await call<{ application: { id: number } }>(seller, "PUT", "/apply", {
      shopName: "Kidus Phones",
      shopType: "phones",
      city: "Addis Ababa",
      area: "Piassa",
      proof: "licence",
      tin: "0012345678",
      lat: 9.03,
      lng: 38.75,
    });
    expect(draft.status).toBe(200);
    const id = draft.body.application.id;
    const key = `a/${id}/licence/00000000-0000-4000-8000-000000000001.webp`;
    uploaded.add(key);
    expect((await call(seller, "PUT", "/apply", { proofKey: key })).status).toBe(200);
    expect((await call(seller, "POST", "/apply/submit", { agree: true })).status).toBe(200);

    // 2. The super admin approves: a shop in setup, hidden from buyers.
    const approved = await call<{ shop: { code: string; status: string } }>(
      admin,
      "POST",
      `/admin/requests/${id}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    const code = approved.body.shop.code;
    expect(approved.body.shop.status).toBe("setup");
    expect((await call(buyer, "GET", `/shops/${code}`)).status).toBe(404);

    // 3. The owner adds a product and a phone number, then opens.
    const product = await call(seller, "POST", `/manage/${code}/products`, {
      name: "iPhone 13",
      categoryId: null,
      description: null,
      facts: { brand: "Apple" },
      optionNames: ["Storage"],
      variants: [{ options: ["128 GB"], priceSantim: 7_000_000, onHand: 2 }],
      photos: [],
      status: "active",
    });
    expect(product.status).toBe(201);
    expect(
      (await call(seller, "PUT", `/manage/${code}/contact`, { phone: "0911223344", hoursText: null })).status,
    ).toBe(200);
    const d = await call<Record<string, unknown> & { zones: Array<Record<string, unknown>> }>(
      seller,
      "GET",
      `/manage/${code}/delivery`,
    );
    const delivery = await call(seller, "PUT", `/manage/${code}/delivery`, {
      version: d.body.version,
      deliveryEnabled: false,
      pickupEnabled: true,
      pickupAddress: "Piassa, next to the post office",
      pickupHours: "Mon–Sat 9–19",
      freeDeliveryAboveSantim: null,
      deliveryTimeText: null,
      zones: [],
    });
    expect(delivery.status, JSON.stringify(delivery.body)).toBe(200);
    const opened = await call(seller, "POST", `/manage/${code}/open`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);

    // 4. A buyer finds it and orders for pickup.
    const page = await call<{ items: Array<{ publicId: string }> }>(buyer, "GET", `/shops/${code}/products`);
    const publicId = page.body.items[0]!.publicId;
    const detail = await call<{ variants: Array<{ id: number; priceSantim: number }> }>(
      buyer,
      "GET",
      `/shops/${code}/products/${publicId}`,
    );
    const v = detail.body.variants[0]!;
    const order = await call<{ publicId: string; number: number; status: string }>(
      buyer,
      "POST",
      `/shops/${code}/orders`,
      {
        items: [{ variantId: v.id, qty: 1, priceSantim: v.priceSantim }],
        fulfilment: "pickup",
        clientKey: "journey-key-000000001",
      },
    );
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.status).toBe("new");

    // 5. The owner takes it to "delivered".
    for (const to of ["confirmed", "ready_for_pickup", "delivered"]) {
      const step = await call(seller, "POST", `/manage/${code}/orders/${order.body.number}/status`, { to });
      expect(step.status, `${to}: ${JSON.stringify(step.body)}`).toBe(200);
    }

    // 6. The buyer reviews it; the shop's average shows to buyers.
    const review = await call(buyer, "POST", `/shops/${code}/orders/${order.body.publicId}/review`, {
      rating: 5,
      body: "Fast and honest.",
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    const shopPage = await call<{ shop: { rating: { count: number; average: number } } }>(
      buyer,
      "GET",
      `/shops/${code}`,
    );
    expect(shopPage.body.shop.rating).toEqual({ count: 1, average: 5 });

    // Every step told the right person.
    const toSeller = await messagesTo(seller);
    const toBuyer = await messagesTo(buyer);
    expect(toSeller.some((t) => /approved/i.test(t))).toBe(true);
    expect(toSeller.some((t) => /order #1/i.test(t))).toBe(true);
    expect(toBuyer.some((t) => /Order #1 sent to Kidus Phones/.test(t))).toBe(true);
    expect(toBuyer.some((t) => /confirmed order #1/.test(t))).toBe(true);
    expect(toBuyer.some((t) => /ready for pickup/.test(t))).toBe(true);
    expect(toBuyer.some((t) => /is complete/.test(t))).toBe(true);
    // Exactly one message per step, and the stock left is right.
    expect(toBuyer.filter((t) => /is complete/.test(t))).toHaveLength(1);
    expect(toBuyer.filter((t) => /Order #1 sent to/.test(t))).toHaveLength(1);
    expect(toBuyer.find((t) => /Order #1 sent to/.test(t))).toContain("70,000 ETB");
    const [stock] = await db
      .select({ onHand: variantStock.onHand, held: variantStock.held })
      .from(variantStock)
      .where(eq(variantStock.variantId, v.id));
    expect(stock).toEqual({ onHand: 1, held: 0 });
    const [row] = await db.select({ status: shops.status }).from(shops).where(eq(shops.code, code));
    expect(row!.status).toBe("open");
  });
});
