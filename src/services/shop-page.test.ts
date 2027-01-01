import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { discountCodes, orders, outbox, plans, platformSettings, shopMembers, shops } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { discountOf } from "./discounts";
import { startingPage, type PageDoc, type Part } from "./shop-page";
import type { User } from "./users";

const app = createApp();
let owner: User, staff: User, buyer: User, other: User, s: TestShop;

const call = async (who: User, method: string, path: string, body?: unknown, lang = "en") => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { ...bearer(who), "Accept-Language": lang },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const m = (path: string) => `/manage/kidus${path}`;
let key = 0;
const order = (who: User, over: Record<string, unknown> = {}, qty = 1) =>
  call(who, "POST", "/shops/kidus/orders", {
    clientKey: `page-order-key-${++key}-0000`,
    items: [{ variantId: s.variants[0], qty, priceSantim: 100_000 }],
    fulfilment: "pickup",
    ...over,
  });
const code = (over: Record<string, unknown> = {}) =>
  call(owner, "POST", m("/discounts"), {
    code: "genna10",
    percent: 10,
    amountSantim: null,
    minSantim: 0,
    endsAt: null,
    maxUses: null,
    oncePerBuyer: true,
    ...over,
  });
const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
/** Saves these parts as the draft (version as it is now) and, unless told not to, publishes. */
async function page(parts: Part[], looks: PageDoc["looks"] = {}, publish = true) {
  const { version } = (await call(owner, "GET", m("/page"))).body;
  const saved = await call(owner, "PUT", m("/page"), { version, parts, looks });
  if (!publish || saved.status !== 200) return saved;
  return call(owner, "POST", m("/page/publish"), { version: saved.body.version });
}
const shown = async () => (await call(buyer, "GET", "/shops/kidus")).body;
const banner = (
  id: string,
  title: string,
  from: string | null = null,
  until: string | null = null,
): Part => ({
  id,
  kind: "banner",
  on: true,
  photo: null,
  title,
  sub: "",
  opens: null,
  from,
  until,
});
/** The paywall on, and the shop on a plan without (or with) the owner tools. */
async function onPlan(ownerTools: boolean) {
  const [p] = await db.insert(plans).values({ name: "Basic", monthlySantim: 50_000, ownerTools }).returning();
  await db.update(shops).set({ planId: p!.id, freeForever: true }).where(eq(shops.id, s.shopId));
  await db
    .insert(platformSettings)
    .values({ key: "billing", value: { enabled: true } })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: { value: sql`${platformSettings.value} || '{"enabled":true}'::jsonb` },
    });
}

beforeEach(async () => {
  await resetDb();
  [owner, staff, buyer, other] = [await makeUser(), await makeUser(), await makeUser(), await makeUser()];
  s = await makeShop("kidus", owner, [
    { name: "Dress", priceSantim: 100_000, stock: 10 },
    { name: "Shoes", priceSantim: 250_000, stock: 5 },
  ]);
  await db.insert(shopMembers).values([{ shopId: s.shopId, userId: staff.id, role: "staff" }]);
});

describe("the shop page", () => {
  it("nothing changes for buyers until the owner publishes", async () => {
    expect((await shown()).front).toBeNull();
    await page([{ id: "line", kind: "line", on: true, text: "Genna orders until 5 January" }], {}, false);
    expect((await shown()).front).toBeNull();
    const draft = (await call(owner, "GET", m("/page"))).body;
    expect(draft).toMatchObject({ changed: true, published: false, version: 1 });
    expect(draft.front.parts).toHaveLength(1);
    await call(owner, "POST", m("/page/publish"), { version: 1 });
    expect((await shown()).front).toEqual([
      { id: "line", kind: "line", text: "Genna orders until 5 January" },
    ]);
    expect((await call(owner, "GET", m("/page"))).body.changed).toBe(false);
  });

  it("parts show in the owner's order; empty and switched-off ones don't", async () => {
    const [dress, shoes] = s.productPublicIds as [string, string];
    await page([
      { id: "picks", kind: "collection", on: true, title: "Genna picks", items: [shoes, dress, shoes] },
      { id: "empty", kind: "collection", on: true, title: "Nothing yet", items: [] },
      { id: "new", kind: "new", on: true },
      { id: "about", kind: "about", on: false, text: "Since 1998", photo: null },
      {
        id: "faq",
        kind: "faq",
        on: true,
        items: [
          { q: "Do you deliver?", a: "Yes." },
          { q: "No answer yet", a: "" },
        ],
      },
    ]);
    const { front } = await shown();
    expect(front.map((p: { id: string }) => p.id)).toEqual(["picks", "new", "faq"]);
    expect(front[0].items.map((i: { name: string }) => i.name)).toEqual(["Shoes", "Dress"]);
    expect(front[1].items.map((i: { name: string }) => i.name)).toEqual(["Shoes", "Dress"]);
    expect(front[2].items).toHaveLength(1);
    const all = await call(buyer, "GET", "/shops/kidus/front/picks");
    expect(all.body).toMatchObject({ kind: "collection", title: "Genna picks" });
    expect((await call(buyer, "GET", "/shops/kidus/front/faq")).status).toBe(404);
  });

  it("another shop's items never get in", async () => {
    const hana = await makeShop("hana", other, [{ name: "Tote", priceSantim: 1000, stock: 1 }]);
    const r = await page([
      {
        id: "picks",
        kind: "collection",
        on: true,
        title: "Mine",
        items: [hana.productPublicIds[0]!, s.productPublicIds[0]!],
      },
    ]);
    expect(r.body.parts[0].items).toEqual([s.productPublicIds[0]]);
  });

  it("best sellers count orders and shop sales, and leave out what is sold out", async () => {
    await call(owner, "POST", m("/sales"), {
      clientKey: "best-sale-key-1",
      items: [{ variantId: s.variants[1], qty: 5 }],
      discountSantim: 0,
      totalSantim: 1_250_000,
      cashSantim: 1_250_000,
      telebirrSantim: 0,
      creditSantim: 0,
    });
    await call(owner, "POST", m("/sales"), {
      clientKey: "best-sale-key-2",
      items: [{ variantId: s.variants[0], qty: 1 }],
      discountSantim: 0,
      totalSantim: 100_000,
      cashSantim: 100_000,
      telebirrSantim: 0,
      creditSantim: 0,
    });
    await page([{ id: "best", kind: "best", on: true }]);
    // Shoes sold most, but the last five are gone.
    expect((await shown()).front[0].items.map((i: { name: string }) => i.name)).toEqual(["Dress"]);
  });

  it("a banner with dates takes the usual one's place, then the usual one comes back", async () => {
    const titles = async () => (await shown()).front.map((p: { title: string }) => p.title);
    await page([banner("usual", "Welcome"), banner("genna", "Ready for Genna", days(-1), days(1))]);
    expect(await titles()).toEqual(["Ready for Genna"]);
    await page([banner("usual", "Welcome"), banner("genna", "Ready for Genna", days(-3), days(-1))]);
    expect(await titles()).toEqual(["Welcome"]);
    await page([banner("usual", "Welcome"), banner("genna", "Ready for Genna", days(1), days(3))]);
    expect(await titles()).toEqual(["Welcome"]);
    expect((await page([banner("x1", "Backwards", days(3), days(1))])).status).toBe(422);
  });

  it("a holiday look changes the colour and banner until it ends", async () => {
    const look = { photo: null, title: "Happy Genna", sub: "", opens: null, from: days(-1), until: days(1) };
    await page([banner("usual", "Welcome")], { genna: look });
    let now = await shown();
    expect(now.shop.accentColor).toBe("#D70015");
    expect(now.front.map((p: { title: string }) => p.title)).toEqual(["Happy Genna"]);
    await page([banner("usual", "Welcome")], { genna: { ...look, from: days(-3), until: days(-1) } });
    now = await shown();
    expect(now.shop.accentColor).toBe("#2A78C0");
    expect(now.front[0].title).toBe("Welcome");
  });

  it("a second editor can't undo the first, and Undo goes back to what buyers see", async () => {
    await page([banner("one", "First")]);
    const { version } = (await call(owner, "GET", m("/page"))).body;
    const both = await Promise.all(
      ["A", "B"].map((t) =>
        call(owner, "PUT", m("/page"), { version, parts: [banner("one", t)], looks: {} }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const back = await call(owner, "POST", m("/page/reset"), { version: version + 1 });
    expect(back.body.parts[0].title).toBe("First");
    expect(back.body.changed).toBe(false);
  });

  it("only the owner and managers edit; strange photos and too many parts are refused", async () => {
    expect((await call(staff, "GET", m("/page"))).status).toBe(403);
    expect((await call(buyer, "GET", m("/page"))).status).toBe(403);
    const with_ = (photo: string) => page([{ ...banner("one", "x"), photo } as Part]);
    expect((await with_("s/999/page/00000000-0000-0000-0000-000000000000.jpg")).status).toBe(422);
    expect((await with_("https://elsewhere.example/x.jpg")).status).toBe(422);
    expect((await page([1, 2, 3, 4, 5].map((n) => banner(`b${n}`, "x")))).status).toBe(422);
    expect((await page([banner("same", "a"), banner("same", "b")])).status).toBe(422);
  });

  it("without the tools in its plan, looks can't be added and a running one stops", async () => {
    const look = { photo: null, title: "Happy Genna", sub: "", opens: null, from: days(-1), until: days(1) };
    await page(startingPage().parts, { genna: look });
    expect((await shown()).shop.accentColor).toBe("#D70015");
    await onPlan(false);
    expect((await shown()).shop.accentColor).toBe("#2A78C0");
    const r = await page(startingPage().parts, { genna: look, timket: look });
    expect(r.body.error.code).toBe("plan_limit");
    // The rest of the page still saves.
    expect((await page([banner("one", "Hi")], { genna: look })).status).toBe(200);
  });
});

describe("discount codes", () => {
  it("takes the percent off the items, not the delivery fee, and the shop sees it", async () => {
    expect((await code()).status).toBe(201);
    const check = await call(buyer, "POST", "/shops/kidus/discount", {
      code: " Genna10 ",
      subtotalSantim: 200_000,
    });
    expect(check.body).toMatchObject({ code: "GENNA10", percent: 10, discountSantim: 20_000 });
    expect(check.body.id).toBeUndefined();
    const r = await order(buyer, { discountCode: "GENNA10", discountSantim: 20_000 }, 2);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      subtotalSantim: 200_000,
      discountSantim: 20_000,
      totalSantim: 180_000,
      discountCode: "GENNA10",
    });
    const [o] = await db.select().from(orders);
    expect((await call(owner, "GET", m(`/orders/${o!.number}`))).body).toMatchObject({
      discountSantim: 20_000,
      totalSantim: 180_000,
    });
    const texts = (await db.select().from(outbox)).map((x) => JSON.stringify(x.payload)).join();
    expect(texts).toContain("1,800 ETB");
    expect(texts).not.toContain("2,000 ETB");
  });

  it("more buyers at once than database connections still all get an answer", async () => {
    await code();
    const buyers = await Promise.all(Array.from({ length: 15 }, () => makeUser()));
    const got = await Promise.all(
      buyers.map((b) => order(b, { discountCode: "GENNA10", discountSantim: 10_000 }, 1)),
    );
    // Unconfirmed orders may hold half of the ten in stock. Nobody waits for a connection that never comes.
    expect(got.filter((r) => r.status === 201)).toHaveLength(5);
    expect(got.filter((r) => r.status === 409)).toHaveLength(10);
  }, 12_000);

  it("is refused when it changed, ended, is off, unknown or for bigger orders", async () => {
    await code({ minSantim: 150_000 });
    const use = (over: Record<string, unknown> = {}, qty = 2) =>
      order(buyer, { discountCode: "GENNA10", discountSantim: 20_000, ...over }, qty);
    expect((await use({ discountSantim: 30_000 })).body.error).toMatchObject({
      code: "price_changed",
      fields: { discountSantim: 20_000 },
    });
    expect((await use({}, 1)).body.error.message).toBe(
      "This discount code is for orders of 1,500 ETB or more.",
    );
    const am = await call(
      buyer,
      "POST",
      "/shops/kidus/discount",
      { code: "GENNA10", subtotalSantim: 100 },
      "am",
    );
    expect(am.body.error.message).toContain("1,500 ብር");
    expect((await use({ discountCode: "NOPE" })).status).toBe(422);
    const [c] = await db.select().from(discountCodes);
    const shown = async () => (await call(buyer, "GET", "/shops/kidus")).body.hasCodes;
    expect(await shown()).toBe(true);
    await call(owner, "PATCH", m(`/discounts/${c!.id}`), { active: false });
    expect(await shown()).toBe(false);
    expect((await use()).status).toBe(422);
    await call(owner, "PATCH", m(`/discounts/${c!.id}`), { active: true });
    await db.update(discountCodes).set({ endsAt: new Date(Date.now() - 1000) });
    expect((await use()).body.error.message).toBe("This discount code has ended.");
    // Nothing was held or ordered by any refused try.
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it("the last use goes to one buyer when two order at the same moment", async () => {
    await code({ maxUses: 1 });
    const both = await Promise.all(
      [buyer, other].map((who) => order(who, { discountCode: "GENNA10", discountSantim: 10_000 })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 422]);
  });

  it("once per buyer, and a cancelled order gives the use back", async () => {
    await code();
    const first = await order(buyer, { discountCode: "GENNA10", discountSantim: 10_000 });
    expect((await order(buyer, { discountCode: "GENNA10", discountSantim: 10_000 })).body.error.message).toBe(
      "You already used this discount code.",
    );
    await call(buyer, "POST", `/shops/kidus/orders/${first.body.publicId}/cancel`);
    expect((await order(buyer, { discountCode: "GENNA10", discountSantim: 10_000 })).status).toBe(201);
    const list = (await call(owner, "GET", m("/discounts"))).body;
    expect(list.codes[0]).toMatchObject({ uses: 1, givenSantim: 0, on: true });
  });

  it("another shop's code doesn't work here", async () => {
    await makeShop("hana", other, [{ name: "Tote", priceSantim: 1000, stock: 1 }]);
    await code();
    const r = await call(buyer, "POST", "/shops/hana/discount", { code: "GENNA10", subtotalSantim: 1000 });
    expect(r.status).toBe(422);
  });

  it("checks what the owner types, and never gives items away", async () => {
    expect((await code({ code: "ገና" })).status).toBe(422);
    expect((await code({ percent: 95 })).status).toBe(422);
    expect((await code({ percent: null, amountSantim: 50_000, minSantim: 60_000 })).status).toBe(422);
    expect((await code({ percent: null, amountSantim: 50_000, minSantim: 100_000 })).status).toBe(201);
    expect((await code()).status).toBe(409);
    expect((await call(staff, "GET", m("/discounts"))).status).toBe(403);
    expect(discountOf({ percent: 90, amountSantim: null }, 1_000)).toBe(900);
    expect(discountOf({ percent: 15, amountSantim: null }, 99_900)).toBe(14_900);
    expect(discountOf({ percent: null, amountSantim: 50_000 }, 20_000)).toBe(19_900);
    // A removed code can be made again.
    const [c] = await db.select().from(discountCodes);
    expect((await call(owner, "DELETE", m(`/discounts/${c!.id}`))).body.codes).toEqual([]);
    expect((await code()).status).toBe(201);
  });

  it("needs the tools in the shop's plan", async () => {
    await code();
    await onPlan(false);
    expect((await code({ code: "MORE" })).body.error.code).toBe("plan_limit");
    expect(
      (await call(buyer, "POST", "/shops/kidus/discount", { code: "GENNA10", subtotalSantim: 100_000 }))
        .status,
    ).toBe(422);
    expect((await call(owner, "GET", m("/discounts"))).body.tools).toBe(false);
  });
});

describe("customers", () => {
  const delivered = async (who: User, ago = 0) => {
    const r = await order(who);
    await db
      .update(orders)
      .set({ status: "delivered", stockState: "taken", deliveredAt: new Date(Date.now() - ago * 86_400_000) })
      .where(eq(orders.publicId, r.body.publicId));
  };
  const list = async (q = "") => (await call(owner, "GET", m(`/customers${q}`))).body;

  it("joins orders and credit sales of one phone into one customer", async () => {
    await delivered(buyer);
    await delivered(other, 90);
    await order(other);
    await call(owner, "POST", m("/sales"), {
      clientKey: "cust-sale-key-1",
      items: [{ variantId: s.variants[1], qty: 1 }],
      discountSantim: 0,
      totalSantim: 250_000,
      cashSantim: 50_000,
      telebirrSantim: 0,
      creditSantim: 200_000,
      person: { name: "Hana", phone: buyer.phone!.replace("+251", "0") },
      dueDay: null,
    });
    const all = await list();
    expect(all.total).toBe(2);
    expect(all.customers[0]).toMatchObject({ name: "Hana", times: 2, santim: 350_000, phone: buyer.phone });
    // The open order of the other buyer isn't a purchase yet.
    expect(all.customers[1]).toMatchObject({ times: 1, santim: 100_000 });
    expect((await list("?filter=quiet")).customers.map((c: { phone: string }) => c.phone)).toEqual([
      other.phone,
    ]);
    expect((await list("?filter=regular")).total).toBe(0);
    expect((await list(`?q=${encodeURIComponent(buyer.phone!.replace("+251", "0"))}`)).total).toBe(1);
    expect((await list("?q=hana")).total).toBe(1);
    expect((await list("?q=%25")).total).toBe(0);
    const one = (await call(owner, "GET", m(`/customers/${all.customers[0].ref}`))).body;
    expect(one).toMatchObject({ times: 2, credit: { owesSantim: 200_000 } });
    expect(one.bought.map((b: { what: string }) => b.what).sort()).toEqual(["order", "sale"]);
  });

  it("is for the owner and managers of this shop only, and forgets deleted accounts", async () => {
    await delivered(buyer);
    expect((await call(staff, "GET", m("/customers"))).status).toBe(403);
    const hana = await makeShop("hana", other, [{ name: "Tote", priceSantim: 1000, stock: 1 }]);
    expect(hana.shopId).not.toBe(s.shopId);
    expect((await call(other, "GET", "/manage/hana/customers")).body.total).toBe(0);
    const ref = (await list()).customers[0].ref;
    expect((await call(other, "GET", `/manage/hana/customers/${ref}`)).status).toBe(404);
    await db.update(orders).set({ phone: "", buyerName: "Deleted user" });
    expect((await list()).total).toBe(0);
  });
});
