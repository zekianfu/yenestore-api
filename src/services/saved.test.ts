import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  deliveryZones,
  orders,
  outbox,
  products,
  savedItems,
  shops,
  variants,
  variantStock,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import { savedSweep } from "./saved";
import { clearSwitchCache } from "./switches";
import type { User } from "./users";

const app = createApp();
let owner: User, buyer: User, other: User, a: TestShop, b: TestShop;
const etb = (n: number) => n * 100;
beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  [owner, buyer, other] = [await makeUser(), await makeUser(), await makeUser()];
  a = await makeShop("hana-bags", owner, [{ name: "Leather tote", priceSantim: etb(1200), stock: 2 }]);
  b = await makeShop("kidus-fashion", owner, [
    { name: "Netela", priceSantim: etb(900), stock: 10 },
    { name: "Sunglasses", priceSantim: etb(850), stock: 0 },
  ]);
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const json = async (r: Response | Promise<Response>) => (await r).json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const tote = () => `/saved/hana-bags/${a.productPublicIds[0]}`;
const glasses = () => `/saved/kidus-fashion/${b.productPublicIds[1]}`;

describe("saved items", () => {
  it("keeps the price of the day it was saved, and only for that person", async () => {
    expect((await call(buyer, "PUT", tote())).status).toBe(200);
    await db
      .update(variants)
      .set({ priceSantim: etb(1000) })
      .where(eq(variants.id, a.variants[0]!));
    await call(buyer, "PUT", tote()); // again: the first price stays
    const { items } = await json(call(buyer, "GET", "/saved"));
    expect(items).toMatchObject([
      {
        name: "Leather tote",
        wasSantim: etb(1200),
        priceFrom: etb(1000),
        left: 2,
        only: { id: a.variants[0] },
      },
    ]);
    expect((await json(call(buyer, "GET", "/saved/keys"))).saved).toEqual([
      `hana-bags/${a.productPublicIds[0]}`,
    ]);
    expect((await json(call(other, "GET", "/saved"))).items).toEqual([]);
    await call(other, "DELETE", tote());
    expect(await db.$count(savedItems)).toBe(1);
    await call(buyer, "DELETE", tote());
    expect(await db.$count(savedItems)).toBe(0);
  });

  it("refuses an item nobody can see, and leaves out one that was hidden since", async () => {
    await call(buyer, "PUT", tote());
    await db.update(products).set({ status: "hidden" }).where(eq(products.publicId, a.productPublicIds[0]!));
    expect((await json(call(buyer, "GET", "/saved"))).items).toEqual([]);
    expect((await call(other, "PUT", tote())).status).toBe(404);
  });

  it("tells once when a sold-out item is back", async () => {
    expect((await call(buyer, "PUT", `${glasses()}/back`, { on: true })).status).toBe(404); // not saved
    await call(buyer, "PUT", glasses());
    await call(other, "PUT", glasses()); // saved, but didn't ask
    expect((await call(buyer, "PUT", `${glasses()}/back`, { on: true })).status).toBe(200);
    await savedSweep();
    expect(await db.$count(outbox)).toBe(0);
    await db.update(variantStock).set({ onHand: 3 }).where(eq(variantStock.variantId, b.variants[1]!));
    await savedSweep();
    await savedSweep();
    const sent = await db.select().from(outbox);
    expect(sent.map((m) => m.chatId)).toEqual([buyer.id]);
    expect((await json(call(buyer, "GET", "/saved"))).items[0].wantBack).toBe(false);
  });

  it("goes with the account", async () => {
    await call(buyer, "PUT", tote());
    await deleteAccount(buyer.id);
    expect(await db.$count(savedItems)).toBe(0);
  });
});

describe("the cart of all shops", () => {
  const lines = (...v: Array<[number, number]>) => v.map(([variantId, qty]) => ({ variantId, qty }));

  it("prices each shop's part with its own delivery areas", async () => {
    await db.insert(deliveryZones).values({ shopId: b.shopId, name: "Piassa", feeSantim: etb(80) });
    const { shops: parts } = await json(
      call(buyer, "POST", "/cart", {
        shops: [
          { code: "hana-bags", lines: lines([a.variants[0]!, 1]) },
          // The other shop's item is not this shop's: it is simply missing.
          { code: "kidus-fashion", lines: lines([b.variants[0]!, 2], [a.variants[0]!, 1]) },
          { code: "no-such-shop", lines: lines([1, 1]) },
        ],
      }),
    );
    expect(parts[0]).toMatchObject({ gone: false, quote: { subtotalSantim: etb(1200) } });
    expect(parts[1].quote.lines).toHaveLength(1);
    expect(parts[1].quote.subtotalSantim).toBe(etb(1800));
    expect(parts[1].zones.map((z: { name: string }) => z.name)).toContain("Piassa");
    expect(parts[2]).toEqual({ code: "no-such-shop", gone: true });
  });

  it("leaves out a closed shop", async () => {
    await db.update(shops).set({ status: "closed" }).where(eq(shops.id, a.shopId));
    const { shops: parts } = await json(
      call(buyer, "POST", "/cart", { shops: [{ code: "hana-bags", lines: lines([a.variants[0]!, 1]) }] }),
    );
    expect(parts).toEqual([{ code: "hana-bags", gone: true }]);
  });
});

describe("ordering again", () => {
  it("offers what is still sold, at today's price, and only to the buyer", async () => {
    const order = await json(
      call(buyer, "POST", "/shops/kidus-fashion/orders", {
        items: [{ variantId: b.variants[0], qty: 2, priceSantim: etb(900) }],
        fulfilment: "pickup",
        clientKey: "again-key-0123456789",
      }),
    );
    expect(order.publicId).toBeTruthy();
    await db
      .update(variants)
      .set({ priceSantim: etb(950) })
      .where(eq(variants.id, b.variants[0]!));
    const again = `/shops/kidus-fashion/orders/${order.publicId}/again`;
    expect(await json(call(buyer, "POST", again))).toMatchObject({
      lines: [{ variantId: b.variants[0], qty: 2, priceSantim: etb(950) }],
      missing: [],
    });
    expect((await call(other, "POST", again)).status).toBe(404);
    await db.execute(sql`update variant_stock set on_hand = held where variant_id = ${b.variants[0]!}`);
    expect(await json(call(buyer, "POST", again))).toEqual({ lines: [], missing: ["Netela"] });
    expect(await db.$count(orders)).toBe(1); // nothing was ordered by looking
  });
});
