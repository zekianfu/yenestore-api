import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { deliveryZones, users } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import type { User } from "./users";

/** The delivery address a buyer asks to remember at checkout, and the area checkout starts with. */
const app = createApp();
// Test responses are read loosely; the assertions check their shape.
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

let owner: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, buyer] = await Promise.all([makeUser({ name: "Owner" }), makeUser({ name: "Buyer" })]);
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
});

const order = (who: User, extra: Record<string, unknown>, shop = s) =>
  call(`/v1/shops/${shop.shop.code}/orders`, who, {
    method: "POST",
    body: JSON.stringify({
      items: [{ variantId: shop.variants[0], qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "delivery",
      zoneId: shop.zoneId,
      address: "Bole, Atlas building, 3rd floor",
      deliveryFeeSantim: 10_000,
      ...extra,
    }),
  });
const saved = async (who: User) =>
  (await db.select({ a: users.savedAddress }).from(users).where(eq(users.id, who.id)))[0]!.a;

describe("remembering the address", () => {
  it("is saved with the order when asked, and comes back with the signed-in person", async () => {
    expect((await call("/v1/me", buyer)).body.savedAddress).toBeNull();
    const placed = await order(buyer, { saveAddress: true });
    expect(placed.status).toBe(201);
    expect(await saved(buyer)).toBe("Bole, Atlas building, 3rd floor");
    expect((await call("/v1/me", buyer)).body.savedAddress).toBe("Bole, Atlas building, 3rd floor");
  });

  it("is not saved when not asked, or for a pickup", async () => {
    expect((await order(buyer, {})).status).toBe(201);
    expect((await order(buyer, { saveAddress: false })).status).toBe(201);
    expect(
      (
        await order(buyer, {
          fulfilment: "pickup",
          zoneId: undefined,
          address: undefined,
          deliveryFeeSantim: undefined,
          saveAddress: true,
        })
      ).status,
    ).toBe(201);
    expect(await saved(buyer)).toBeNull();
  });

  it("an order that fails saves nothing", async () => {
    const res = await order(buyer, { saveAddress: true, deliveryFeeSantim: 5 });
    expect(res.status).toBe(409);
    expect(await saved(buyer)).toBeNull();
  });

  it("a checkout sent again keeps the address of the first one", async () => {
    const key = "resend-key-0123456789";
    const first = await order(buyer, { saveAddress: true, clientKey: key });
    expect(first.status).toBe(201);
    const again = await order(buyer, { saveAddress: true, clientKey: key, address: "CMC, house 12" });
    expect(again.body.publicId).toBe(first.body.publicId);
    expect(again.body.address).toBe("Bole, Atlas building, 3rd floor");
    expect(await saved(buyer)).toBe("Bole, Atlas building, 3rd floor");
  });

  it("a newer address replaces the old one, and Remove forgets it", async () => {
    await order(buyer, { saveAddress: true });
    await order(buyer, { saveAddress: true, address: "CMC, house 12" });
    expect(await saved(buyer)).toBe("CMC, house 12");
    const removed = await call("/v1/me/address", buyer, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await saved(buyer)).toBeNull();
    expect((await call("/v1/me", buyer)).body.savedAddress).toBeNull();
  });
});

describe("the area checkout starts with", () => {
  it("is the buyer's last delivery area at this shop, while the shop still offers it", async () => {
    expect((await call("/v1/shops/bole-mobile", buyer)).body.myZoneId).toBeNull();
    const [cmc] = await db
      .insert(deliveryZones)
      .values({ shopId: s.shopId, name: "CMC", feeSantim: 15_000 })
      .returning();
    await order(buyer, {});
    await order(buyer, { zoneId: cmc!.id, deliveryFeeSantim: 15_000 });
    expect((await call("/v1/shops/bole-mobile", buyer)).body.myZoneId).toBe(cmc!.id);

    // Someone else sees nothing of it.
    const other = await makeUser();
    expect((await call("/v1/shops/bole-mobile", other)).body.myZoneId).toBeNull();

    // The shop stops delivering there: checkout starts with no area chosen.
    await db.update(deliveryZones).set({ active: false }).where(eq(deliveryZones.id, cmc!.id));
    expect((await call("/v1/shops/bole-mobile", buyer)).body.myZoneId).toBeNull();
  });

  it("comes from this shop only", async () => {
    const other = await makeShop("piassa", owner, [{ name: "Galaxy", priceSantim: 6_500_000, stock: 5 }]);
    await order(buyer, {}, other);
    expect((await call("/v1/shops/bole-mobile", buyer)).body.myZoneId).toBeNull();
    expect((await call("/v1/shops/piassa", buyer)).body.myZoneId).toBe(other.zoneId);
  });
});
