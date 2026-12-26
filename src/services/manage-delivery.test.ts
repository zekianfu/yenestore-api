import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, deliveryZones, orders, shopMembers } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { deliveryFee, getDelivery, updateDelivery, type DeliveryInput } from "./manage-delivery";
import { placeOrder } from "./orders";
import type { User } from "./users";

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);

let owner: User, buyer: User, otherOwner: User;
let A: TestShop, B: TestShop;

/** What the page sends back: what it loaded, with changes. */
async function draft(shopId: TestShop["shopId"], over: Partial<DeliveryInput> = {}): Promise<DeliveryInput> {
  const d = await getDelivery(shopId);
  return {
    version: d.version,
    deliveryEnabled: d.deliveryEnabled,
    pickupEnabled: d.pickupEnabled,
    pickupAddress: d.pickupAddress,
    pickupHours: d.pickupHours,
    freeDeliveryAboveSantim: d.freeDeliveryAboveSantim,
    deliveryTimeText: d.deliveryTimeText,
    zones: d.zones.map(({ id, name, feeSantim, active }) => ({ id, name, feeSantim, active })),
    ...over,
  };
}

const delivered = (variantId: number, zoneId: number, priceSantim: number, qty = 1) => ({
  items: [{ variantId, qty, priceSantim }],
  fulfilment: "delivery" as const,
  zoneId,
  address: "Near Edna Mall",
});

beforeEach(async () => {
  await resetDb();
  [owner, buyer, otherOwner] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  A = await makeShop("bole-mobile", owner!, [{ name: "Charger", priceSantim: 100_000, stock: 9 }]);
  B = await makeShop("merkato-style", otherOwner!, []);
});

describe("delivery areas", () => {
  it("adds areas, changes fees and switches areas off; buyers see only areas that are on", async () => {
    const d = await draft(A.shopId);
    const out = await updateDelivery(A.shopId, owner!.id, {
      ...d,
      zones: [
        { ...d.zones[0]!, feeSantim: 15_000 },
        { name: "  Kirkos ", feeSantim: 20_000, active: true },
        { name: "Yeka", feeSantim: 25_000, active: false },
      ],
    });
    expect(out.zones.map((z) => [z.name, z.feeSantim, z.active])).toEqual([
      ["Bole", 15_000, true],
      ["Kirkos", 20_000, true],
      ["Yeka", 25_000, false],
    ]);
    const res = await call("/v1/shops/bole-mobile", { headers: bearer(buyer!) });
    const page = (await res.json()) as { zones: Array<{ name: string }> };
    expect(page.zones.map((z) => z.name)).toEqual(["Bole", "Kirkos"]);
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "shop.delivery"));
    expect(audit).toHaveLength(1);
  });

  it("an area is never removed (old orders point at it), and the same name can't be listed twice", async () => {
    const d = await draft(A.shopId);
    await expect(
      updateDelivery(A.shopId, owner!.id, { ...d, zones: [], deliveryEnabled: false }),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      updateDelivery(A.shopId, owner!.id, {
        ...d,
        zones: [...d.zones, { name: "bole", feeSantim: 1, active: true }],
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses another shop's area, a negative fee and too many areas", async () => {
    const theirs = (await getDelivery(B.shopId)).zones[0]!;
    const d = await draft(A.shopId);
    await expect(
      updateDelivery(A.shopId, owner!.id, { ...d, zones: [...d.zones, { ...theirs, name: "Theirs" }] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      updateDelivery(A.shopId, owner!.id, { ...d, zones: [{ ...d.zones[0]!, feeSantim: -1 }] }),
    ).rejects.toMatchObject({ status: 422 });
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `Area ${i}`, feeSantim: 100, active: true }));
    await expect(
      updateDelivery(A.shopId, owner!.id, { ...d, zones: [...d.zones, ...many] }),
    ).rejects.toMatchObject({ status: 422 });
    // B's area is untouched.
    const [still] = await db.select().from(deliveryZones).where(eq(deliveryZones.id, theirs.id));
    expect(still?.name).toBe("Bole");
  });
});

describe("buyers always have a way to get their order", () => {
  it("refuses both off, delivery with no area on, and pickup without an address", async () => {
    const d = await draft(A.shopId);
    for (const bad of [
      { deliveryEnabled: false, pickupEnabled: false },
      { zones: d.zones.map((z) => ({ ...z, active: false })), pickupEnabled: false },
      { pickupEnabled: true, pickupAddress: "  " },
    ])
      await expect(updateDelivery(A.shopId, owner!.id, { ...d, ...bad })).rejects.toMatchObject({
        status: 422,
      });
    // Pickup only is fine, with every area off.
    const out = await updateDelivery(A.shopId, owner!.id, {
      ...d,
      deliveryEnabled: false,
      zones: d.zones.map((z) => ({ ...z, active: false })),
    });
    expect(out).toMatchObject({ deliveryEnabled: false, pickupEnabled: true });
  });

  it("an order placed after delivery was switched off is refused, by the settings at that moment", async () => {
    const loaded = A.shop; // the order request loaded the shop while delivery was still on
    await updateDelivery(A.shopId, owner!.id, await draft(A.shopId, { deliveryEnabled: false }));
    await expect(
      placeOrder(loaded, A.shopId, buyer!, delivered(A.variants[0]!, A.zoneId, 100_000)),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("free delivery and the delivery note", () => {
  it("delivery is free when the items reach the amount, and costs the area's fee below it", async () => {
    await updateDelivery(
      A.shopId,
      owner!.id,
      await draft(A.shopId, {
        freeDeliveryAboveSantim: 200_000,
        deliveryTimeText: " Same day before 16:00 ",
      }),
    );
    const below = await placeOrder(A.shop, A.shopId, buyer!, delivered(A.variants[0]!, A.zoneId, 100_000, 1));
    const at = await placeOrder(A.shop, A.shopId, buyer!, delivered(A.variants[0]!, A.zoneId, 100_000, 2));
    expect(below.deliveryFeeSantim).toBe(10_000);
    expect(at.deliveryFeeSantim).toBe(0);

    const res = await call("/v1/shops/bole-mobile", { headers: bearer(buyer!) });
    const page = (await res.json()) as { shop: Record<string, unknown> };
    expect(page.shop).toMatchObject({
      freeDeliveryAboveSantim: 200_000,
      deliveryTimeText: "Same day before 16:00",
    });
  });

  it("an order is refused when the delivery fee changed after the cart showed it", async () => {
    // The cart showed Bole at 100 ETB; the owner then raises it to 150 ETB.
    const d = await draft(A.shopId);
    await updateDelivery(A.shopId, owner!.id, { ...d, zones: [{ ...d.zones[0]!, feeSantim: 15_000 }] });
    await expect(
      placeOrder(A.shop, A.shopId, buyer!, {
        ...delivered(A.variants[0]!, A.zoneId, 100_000),
        deliveryFeeSantim: 10_000,
      }),
    ).rejects.toMatchObject({ status: 409, code: "delivery_changed", fields: { deliveryFeeSantim: 15_000 } });
    expect(await stockOf(A.variants[0]!)).toMatchObject({ held: 0 });
    expect(await db.select().from(orders)).toHaveLength(0);
    // With the fee it now shows, the order goes through.
    const o = await placeOrder(A.shop, A.shopId, buyer!, {
      ...delivered(A.variants[0]!, A.zoneId, 100_000),
      deliveryFeeSantim: 15_000,
    });
    expect(o.deliveryFeeSantim).toBe(15_000);
  });

  it("the app must say which delivery fee it showed", async () => {
    const res = await call("/v1/shops/bole-mobile/orders", {
      method: "POST",
      headers: { ...bearer(buyer!), "content-type": "application/json" },
      body: JSON.stringify(delivered(A.variants[0]!, A.zoneId, 100_000)),
    });
    expect(res.status).toBe(422);
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it("refuses a zero or negative free-delivery amount", async () => {
    for (const v of [0, -5, 1.5])
      await expect(
        updateDelivery(A.shopId, owner!.id, await draft(A.shopId, { freeDeliveryAboveSantim: v })),
      ).rejects.toMatchObject({ status: 422 });
  });

  it("deliveryFee", () => {
    expect(deliveryFee(5_000, 100, null)).toBe(5_000);
    expect(deliveryFee(5_000, 99, 100)).toBe(5_000);
    expect(deliveryFee(5_000, 100, 100)).toBe(0);
  });
});

describe("editing", () => {
  it("a second editor can't undo the first, but a Look change doesn't make this page out of date", async () => {
    const first = await draft(A.shopId, { pickupHours: "9–19" });
    const second = await draft(A.shopId, { pickupHours: "10–18" });
    await updateDelivery(A.shopId, owner!.id, first);
    await expect(updateDelivery(A.shopId, owner!.id, second)).rejects.toMatchObject({ status: 409 });

    const { getLook, updateLook } = await import("./manage-look");
    const open = await draft(A.shopId, { deliveryTimeText: "Same day" });
    const l = await getLook(A.shopId);
    await updateLook(A.shopId, owner!.id, {
      version: l.version,
      name: "Renamed",
      type: l.type,
      accentColor: l.accentColor,
      logo: null,
      welcomeText: null,
    });
    await expect(updateDelivery(A.shopId, owner!.id, open)).resolves.toMatchObject({
      deliveryTimeText: "Same day",
    });
  });

  it("the team may look; only owner and managers may save; other shops get nothing", async () => {
    const staff = await makeUser();
    await db.insert(shopMembers).values({ shopId: A.shopId, userId: staff.id, role: "staff" });
    const path = "/v1/manage/bole-mobile/delivery";
    expect((await call(path, { headers: bearer(staff) })).status).toBe(200);
    const body = JSON.stringify(await draft(A.shopId, { pickupHours: "Always" }));
    expect((await call(path, { method: "PUT", headers: bearer(staff), body })).status).toBe(403);
    expect((await call(path, { headers: bearer(otherOwner!) })).status).toBe(403);
    expect((await call(path, { method: "PUT", headers: bearer(otherOwner!), body })).status).toBe(403);
    expect((await call(path, { method: "PUT", headers: bearer(owner!), body })).status).toBe(200);
  });
});
