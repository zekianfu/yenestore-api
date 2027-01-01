import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  computerLogins,
  outbox,
  plans,
  platformSettings,
  products,
  shopMembers,
  shops,
  variants,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { deviceOf, mayOpen } from "./computer";
import type { User } from "./users";

const app = createApp();
let owner: User, manager: User, staff: User, buyer: User, s: TestShop;
const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

const send = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { "Content-Type": "application/json", "User-Agent": WINDOWS, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.clone().text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // an Excel file
  }
  return { status: res.status, body: json, res };
};
const call = (who: User, method: string, path: string, body?: unknown) =>
  send(bearer(who), method, path, body);
const pc = (token: string, method: string, path: string, body?: unknown) =>
  send({ Authorization: `Bearer ${token}` }, method, path, body);
const m = (path: string) => `/manage/kidus${path}`;

/** The code is only in the picture, so the test puts a known one in its place. */
let made = 0;
async function newCode() {
  const r = await send({}, "POST", "/computer");
  expect(r.status).toBe(201);
  const code = (++made).toString(16).padStart(32, "0");
  const { createHash } = await import("node:crypto");
  const h = (x: string) => createHash("sha256").update(x).digest("hex");
  await db
    .update(computerLogins)
    .set({ codeHash: h(code) })
    .where(eq(computerLogins.secretHash, h(r.body.secret)));
  return { code, ...(r.body as { secret: string; number: number; qr: string }) };
}
async function signIn(who: User): Promise<string> {
  const c = await newCode();
  expect((await call(who, "POST", `/computer/${c.code}/approve`, { number: c.number })).status).toBe(200);
  const r = await send({}, "POST", "/computer/check", { secret: c.secret });
  expect(r.body.state).toBe("ready");
  return r.body.token;
}

/** The paywall on, and the shop on a plan without (or with) the owner tools. */
async function onPlan(ownerTools: boolean) {
  const [p] = await db
    .insert(plans)
    .values({ name: ownerTools ? "Big" : "Basic", monthlySantim: 50_000, ownerTools })
    .returning();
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
  owner = await makeUser({ name: "Kidus" });
  manager = await makeUser({ name: "Meron" });
  staff = await makeUser({ name: "Biruk" });
  buyer = await makeUser({ name: "Abel" });
  s = await makeShop("kidus", owner, [
    { name: "Shirt", priceSantim: 100_000, stock: 5 },
    { name: "Shoes", priceSantim: 200_000, stock: 5 },
  ]);
  await db.insert(shopMembers).values([
    { shopId: s.shopId, userId: manager.id, role: "manager" },
    { shopId: s.shopId, userId: staff.id, role: "staff" },
  ]);
});

describe("signing in on a computer", () => {
  it("waits, then gives the browser a session once the right number is picked", async () => {
    const c = await newCode();
    expect(c.qr).toMatch(/^data:image\/png/);
    expect((await send({}, "POST", "/computer/check", { secret: c.secret })).body).toEqual({
      state: "waiting",
    });
    const asked = await call(owner, "GET", `/computer/${c.code}`);
    expect(asked.body.device).toBe("Chrome on Windows");
    expect(asked.body.numbers).toHaveLength(3);
    expect(asked.body.numbers).toContain(c.number);
    expect((await call(owner, "GET", `/computer/${c.code}`)).body).toEqual(asked.body);

    await call(owner, "POST", `/computer/${c.code}/approve`, { number: c.number });
    const r = (await send({}, "POST", "/computer/check", { secret: c.secret })).body;
    expect(r.state).toBe("ready");
    expect(r.me.shops[0].code).toBe("kidus");
    expect((await pc(r.token, "GET", m("/money?period=month"))).status).toBe(200);
    // Nothing that could be used is kept as it is.
    const [row] = await db.select().from(computerLogins);
    expect(JSON.stringify(row)).not.toContain(c.secret);
    expect(JSON.stringify(row)).not.toContain(c.code);
  });

  it("ends the code when a wrong number is picked", async () => {
    const c = await newCode();
    const wrong = c.number === 10 ? 11 : 10;
    expect((await call(owner, "POST", `/computer/${c.code}/approve`, { number: wrong })).status).toBe(409);
    expect((await call(owner, "POST", `/computer/${c.code}/approve`, { number: c.number })).status).toBe(404);
    expect((await send({}, "POST", "/computer/check", { secret: c.secret })).body.state).toBe("over");
  });

  it("is over after three minutes, and can't be approved twice", async () => {
    const c = await newCode();
    await db.update(computerLogins).set({ createdAt: sql`now() - interval '4 minutes'` });
    expect((await call(owner, "GET", `/computer/${c.code}`)).status).toBe(404);
    expect((await send({}, "POST", "/computer/check", { secret: c.secret })).body.state).toBe("over");
    const d = await newCode();
    await call(owner, "POST", `/computer/${d.code}/approve`, { number: d.number });
    expect((await call(manager, "POST", `/computer/${d.code}/approve`, { number: d.number })).status).toBe(
      404,
    );
    // The browser can't come back for it much later either.
    await db.update(computerLogins).set({ approvedAt: sql`now() - interval '3 minutes'` });
    expect((await send({}, "POST", "/computer/check", { secret: d.secret })).body.state).toBe("over");
  });

  it("is for people who run a shop, and nobody can guess a secret", async () => {
    const c = await newCode();
    expect((await call(buyer, "POST", `/computer/${c.code}/approve`, { number: c.number })).status).toBe(403);
    expect((await send({}, "POST", "/computer/check", { secret: "x".repeat(43) })).body.state).toBe("over");
    expect((await call(owner, "GET", "/computer/not-a-code")).status).toBe(404);
  });

  it("tells the person in Telegram", async () => {
    await db.execute(sql`update users set can_message = true where id = ${owner.id}`);
    await signIn(owner);
    const [msg] = await db.select().from(outbox);
    expect(JSON.stringify(msg!.payload)).toContain("Chrome on Windows");
  });

  it("ends at once when signed out here or on the phone", async () => {
    const a = await signIn(owner);
    const b = await signIn(owner);
    expect((await call(owner, "GET", "/computers")).body.computers).toHaveLength(2);
    expect((await pc(a, "DELETE", "/computers/this")).status).toBe(200);
    expect((await pc(a, "GET", "/me")).status).toBe(401);
    expect((await pc(b, "GET", "/me")).status).toBe(200);
    // Another person's computers can't be touched.
    const [row] = (await call(owner, "GET", "/computers")).body.computers;
    await call(manager, "DELETE", `/computers/${row.id}`);
    expect((await pc(b, "GET", "/me")).status).toBe(200);
    await call(owner, "DELETE", "/computers");
    expect((await pc(b, "GET", "/me")).status).toBe(401);
    expect((await call(owner, "GET", "/computers")).body.computers).toEqual([]);
  });

  it("opens the shop's own pages only", async () => {
    const t = await signIn(owner);
    for (const path of [
      "/manage/kidus/team",
      "/manage/kidus/billing",
      "/manage/kidus/ads",
      "/admin/switches",
    ])
      expect((await pc(t, "GET", path)).status, path).toBe(403);
    expect((await pc(t, "DELETE", "/me", { confirm: "delete" })).status).toBe(403);
    expect((await pc(t, "POST", "/shops/kidus/orders", {})).status).toBe(403);
    expect((await pc(t, "GET", "/computers")).status).toBe(403);
    expect((await pc(t, "GET", "/shops/kidus")).status).toBe(200);
    expect(mayOpen("GET", "/v1/manage/kidus/teams")).toBe(true);
    expect(mayOpen("GET", "/v1/manage/kidus/billing/")).toBe(false);
  });

  it("needs a plan that has it", async () => {
    await onPlan(true);
    const t = await signIn(owner);
    expect((await pc(t, "GET", m("/home"))).status).toBe(200);
    await onPlan(false);
    const r = await pc(t, "GET", m("/home"));
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("plan_limit");
    // The phone goes on working.
    expect((await call(owner, "GET", m("/home"))).status).toBe(200);
  });

  it("names the computer", () => {
    expect(deviceOf(WINDOWS)).toBe("Chrome on Windows");
    expect(deviceOf(undefined)).toBe("Browser");
    expect(deviceOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/18 Safari/605")).toBe(
      "Safari on Mac",
    );
  });
});

describe("products like a spreadsheet", () => {
  const sheet = (who: User, changes: unknown[]) => call(who, "PUT", m("/sheet"), { changes });
  const variant = async (id: number) => (await db.select().from(variants).where(eq(variants.id, id)))[0]!;

  it("saves many prices, costs and stock numbers together", async () => {
    const [a, b] = s.variants as [number, number];
    const r = await sheet(owner, [
      { variantId: b, onHand: 9, onHandSeen: 5 },
      { variantId: a, priceSantim: 150_000, costSantim: 90_000 },
    ]);
    expect(r.status).toBe(200);
    expect(await variant(a)).toMatchObject({ priceSantim: 150_000, costSantim: 90_000 });
    expect((await stockOf(b)).onHand).toBe(9);
  });

  it("saves nothing when one of them can't be saved", async () => {
    const [a, b] = s.variants as [number, number];
    const before = (await variant(a)).priceSantim;
    const r = await sheet(owner, [
      { variantId: a, priceSantim: 777_00 },
      { variantId: b, onHand: 9, onHandSeen: 4 },
    ]);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("stock_changed");
    expect((await variant(a)).priceSantim).toBe(before);
  });

  it("refuses another shop's items, staff, and costs from people who may not see them", async () => {
    const [a] = s.variants as [number];
    const other = await makeShop("other", buyer, [{ name: "Bag", priceSantim: 100_000, stock: 5 }]);
    expect((await sheet(owner, [{ variantId: other.variants[0], priceSantim: 100 }])).status).toBe(404);
    expect((await sheet(staff, [{ variantId: a, priceSantim: 100 }])).status).toBe(403);
    expect((await sheet(manager, [{ variantId: a, costSantim: 100 }])).status).toBe(403);
    expect((await sheet(manager, [{ variantId: a, priceSantim: 120_000 }])).status).toBe(200);
    expect((await sheet(owner, [{ variantId: a, onHand: 3 }])).status).toBe(422);
  });

  it("drops a discount the new price has passed, and keeps one it hasn't", async () => {
    const [a] = s.variants as [number];
    await db.update(variants).set({ priceSantim: 80_000, wasPriceSantim: 100_000 }).where(eq(variants.id, a));
    await sheet(owner, [{ variantId: a, priceSantim: 70_000 }]);
    expect(await variant(a)).toMatchObject({ priceSantim: 70_000, wasPriceSantim: 100_000 });
    expect((await variant(a)).discountSince).not.toBeNull();
    await sheet(owner, [{ variantId: a, priceSantim: 100_000 }]);
    expect(await variant(a)).toMatchObject({ wasPriceSantim: null, discountSince: null });
    // Undo brings the crossed-out price back.
    expect(
      (await sheet(owner, [{ variantId: a, priceSantim: 70_000, wasPriceSantim: 100_000 }])).status,
    ).toBe(200);
    expect(await variant(a)).toMatchObject({ priceSantim: 70_000, wasPriceSantim: 100_000 });
  });

  it("makes a phone's open editor reload", async () => {
    const [a] = s.variants as [number];
    const [p] = await db.select().from(products).where(eq(products.shopId, s.shopId)).orderBy(products.id);
    const before = (await call(owner, "GET", m(`/products/${p!.publicId}`))).body.version;
    await sheet(owner, [{ variantId: a, priceSantim: 123_000 }]);
    expect((await call(owner, "GET", m(`/products/${p!.publicId}`))).body.version).not.toBe(before);
  });

  it("hides and shows an item, but not one Yene Store hid", async () => {
    const [p] = await db.select().from(products).where(eq(products.shopId, s.shopId)).orderBy(products.id);
    const show = (shown: boolean) => call(owner, "PUT", m("/sheet/shown"), { publicId: p!.publicId, shown });
    expect((await show(false)).status).toBe(200);
    expect((await db.select().from(products).where(eq(products.id, p!.id)))[0]!.status).toBe("hidden");
    expect((await show(true)).status).toBe(200);
    await show(false);
    await db.update(products).set({ platformHiddenAt: new Date() }).where(eq(products.id, p!.id));
    expect((await show(true)).status).toBe(409);
  });

  it("adds new items from Excel as drafts, once", async () => {
    const items = [
      { name: "Leather belt", priceSantim: 90_000, costSantim: 50_000, onHand: 4 },
      { name: "  leather   BELT ", priceSantim: 90_000, onHand: 4 },
    ];
    const r = await call(owner, "POST", m("/sheet/items"), { items });
    expect(r.body.done.map((d: { state: string }) => d.state)).toEqual(["added", "there"]);
    const again = await call(owner, "POST", m("/sheet/items"), { items });
    expect(again.body.done.every((d: { state: string }) => d.state === "there")).toBe(true);
    const stock = (await call(owner, "GET", m("/stock"))).body.items;
    expect(stock.find((i: { name: string }) => i.name === "Leather belt")).toMatchObject({
      shown: false,
      onHand: 4,
      costSantim: 50_000,
    });
    expect((await call(manager, "POST", m("/sheet/items"), { items })).status).toBe(403);
  });

  it("gives the items, the money and the menu's numbers", async () => {
    const f = await call(owner, "GET", m("/sheet/file"));
    expect(f.status).toBe(200);
    expect(f.res.headers.get("content-disposition")).toContain("kidus-items.xlsx");
    expect((await call(owner, "GET", m("/money/file?period=month"))).status).toBe(200);
    expect((await call(manager, "GET", m("/money/file?period=month"))).status).toBe(403);
    expect((await call(staff, "GET", m("/sheet/file"))).status).toBe(403);
    expect((await call(owner, "GET", m("/counts"))).body).toMatchObject({ products: 2, orders: 0 });
    expect((await call(staff, "GET", m("/counts"))).status).toBe(200);
    expect((await call(owner, "GET", m("/money/days?period=today"))).body.days).toHaveLength(1);
  });

  it("says who wrote an entry down", async () => {
    await call(manager, "POST", m("/entries"), {
      kind: "expense",
      category: "rent",
      amountSantim: 50_000,
      day: new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10),
      paidWith: "cash",
    });
    const r = await call(owner, "GET", m("/entries?period=month"));
    expect(r.body.entries[0].by).toBe("Meron");
  });
});

describe("see it on my phone", () => {
  it("sends one button to the page editor", async () => {
    await db.execute(sql`update users set can_message = false where id = ${owner.id}`);
    expect((await call(owner, "POST", m("/page/phone"), {})).status).toBe(409);
    await db.execute(sql`update users set can_message = true where id = ${owner.id}`);
    expect((await call(owner, "POST", m("/page/phone"), {})).status).toBe(200);
    await call(owner, "POST", m("/page/phone"), {});
    const sent = await db.select().from(outbox);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.payload)).toContain("startapp=manage_kidus_page");
    expect((await call(staff, "POST", m("/page/phone"), {})).status).toBe(403);
  });
});

describe("yenestore.net/manage", () => {
  it("sends to the app's own address", async () => {
    for (const path of ["/manage", "/manage/money"]) {
      const res = await app.request(path);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toMatch(/\/manage$/);
    }
  });
});
