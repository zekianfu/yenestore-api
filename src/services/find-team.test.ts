import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auditLog,
  outbox,
  plans,
  platformSettings,
  platformStaff,
  products,
  searchDays,
  searchTotals,
  shopMembers,
  shops,
  shopSearchDays,
  shopSearchWords,
} from "../db/schema";
import { bearer, makeUser, resetDb } from "../test/fixtures";
import { makeMarket } from "../test/market";
import { BILLING_DEFAULTS } from "./billing";
import { find } from "./find";
import { indexProducts } from "./find-index";
import { clearLexicon } from "./find-lexicon";
import { addisDate } from "./find-stats";
import { amharicName, sameGroups } from "./find-team";
import type { User } from "./users";

const app = createApp();
let owner: User, staff: User, support: User, seller: User, stranger: User;
// Test answers are read loosely; the assertions check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;
async function call(u: User, method: string, path: string, data?: unknown) {
  const r = await app.request(`/v1${path}`, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: r.status, body: (await r.json()) as Body };
}
const names = async (q: string) => (await find({ q, count: false })).items.map((i) => i.name);
const publicId = async (name: string) =>
  (await db.select({ id: products.publicId }).from(products).where(eq(products.name, name)))[0]!.id;
const today = addisDate();
const searched = (words: string, searches: number, items: number, category: string | null = null) =>
  db
    .insert(searchDays)
    .values({ day: today, words, searches, nothing: items ? 0 : searches, items, category });

let SHOP = "";
let shopId = 0;
async function open() {
  await resetDb();
  owner = await makeUser({ name: "Owner" });
  staff = await makeUser({ name: "Zeki" });
  support = await makeUser({ name: "Support" });
  seller = await makeUser({ name: "Seller" });
  stranger = await makeUser({ name: "Stranger" });
  await db.insert(platformStaff).values([
    { userId: staff.id, role: "super_admin" },
    { userId: support.id, role: "support" },
  ]);
  await makeMarket(owner);
  await indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
  clearLexicon();
  const [tote] = await db
    .select({ shopId: products.shopId, code: shops.code })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(eq(products.name, "Leather tote"));
  SHOP = tote!.code;
  shopId = tote!.shopId;
  await db.insert(shopMembers).values({ shopId, userId: seller.id, role: "staff" });
}

describe("easy to find", () => {
  beforeAll(open);
  const path = async (name: string) => `/manage/${SHOP}/products/${await publicId(name)}/find`;

  it("says what the item has, and what is worth adding", async () => {
    const r = await call(owner, "GET", await path("Leather tote"));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      shown: true,
      category: { key: "bags", chosen: false },
      nameAm: null,
      words: [],
    });
    expect(r.body.nameAmIdea).toMatch(/ቦርሳ$/);
    expect(r.body.auto).toEqual(expect.arrayContaining(["leather", "tote", "ቦርሳ"]));
  });

  it("words the owner adds find it at once, and only on this item", async () => {
    expect(await names("weekender")).toEqual([]);
    const r = await call(owner, "PUT", await path("Leather tote"), {
      words: [" Weekender ", "weekender", "", "office  bag"],
    });
    expect(r.body.words).toEqual(["Weekender", "office bag"]);
    clearLexicon();
    expect(await names("weekender")).toEqual(["Leather tote"]);
    await call(owner, "PUT", await path("Leather tote"), { words: [] });
    clearLexicon();
    expect(await names("weekender")).toEqual([]);
  });

  it("the category the owner chooses counts more than the guess, and can go back to it", async () => {
    const at = await path("Leather tote");
    expect((await call(owner, "PUT", at, { category: "shoes" })).body.category).toMatchObject({
      key: "shoes",
      chosen: true,
    });
    const tags = { cat: ["shoes"] };
    const found = async () =>
      (await find({ q: "", chosen: { ...NONE, tags }, count: false })).items.map((i) => i.name);
    expect(await found()).toContain("Leather tote");
    expect((await call(owner, "PUT", at, { category: null })).body.category).toMatchObject({
      key: "bags",
      chosen: false,
    });
    expect(await found()).not.toContain("Leather tote");
    expect((await call(owner, "PUT", at, { category: "spaceships" })).status).toBe(422);
  });

  it("a name in Amharic must be in Amharic letters, and finds it", async () => {
    const at = await path("Leather tote");
    expect((await call(owner, "PUT", at, { nameAm: "borsa" })).status).toBe(422);
    expect((await call(owner, "PUT", at, { nameAm: "ዘንቢል" })).body).toMatchObject({
      nameAm: "ዘንቢል",
      nameAmIdea: null,
    });
    clearLexicon();
    expect(await names("ዘንቢል")).toEqual(["Leather tote"]);
  });

  it("doesn't send back someone who is editing the product", async () => {
    const id = await publicId("Leather tote");
    const before = (await call(owner, "GET", `/manage/${SHOP}/products/${id}`)).body.version;
    await call(owner, "PUT", await path("Leather tote"), { words: ["satchel"] });
    expect((await call(owner, "GET", `/manage/${SHOP}/products/${id}`)).body.version).toBe(before);
  });

  it("only the shop's own people see it, and only the owner and managers change it", async () => {
    const at = await path("Leather tote");
    expect((await call(seller, "GET", at)).status).toBe(200);
    expect((await call(seller, "PUT", at, { words: ["x bag"] })).status).toBe(403);
    expect((await call(stranger, "GET", at)).status).toBeGreaterThanOrEqual(403);
    // Another shop's item, asked through this shop.
    const [other] = await db
      .select({ id: products.publicId })
      .from(products)
      .where(sql`${products.shopId} <> ${shopId}`)
      .limit(1);
    expect((await call(owner, "GET", `/manage/${SHOP}/products/${other!.id}/find`)).status).toBe(404);
    expect(
      (await call(owner, "PUT", at, { words: Array.from({ length: 13 }, (_, i) => `word${i}`) })).status,
    ).toBe(422);
    expect((await call(owner, "PUT", at, { words: ["a".repeat(41)] })).status).toBe(422);
  });

  it("offers a name in Amharic only when it knows every word", () => {
    const groups = [
      ["bag", "ቦርሳ"],
      ["leather", "ቆዳ"],
    ];
    expect(amharicName("Leather bag", groups)).toBe("የቆዳ ቦርሳ");
    expect(amharicName("Black bag 15", groups)).toBe("ጥቁር ቦርሳ 15");
    expect(amharicName("Leather thingamajig", groups)).toBeNull();
    expect(amharicName("Samsung A54", groups)).toBeNull();
    expect(amharicName("የቆዳ ቦርሳ", groups)).toBeNull();
  });
});

const NONE = {
  tags: {},
  min: null,
  max: null,
  sale: false,
  rated: false,
  verified: false,
  stock: false,
};

describe("what people search for", () => {
  beforeEach(open);
  const at = () => `/manage/${SHOP}/searches`;

  it("shows what is wanted here and rarely sold, and what led to the shop; never words of one person", async () => {
    await searched("school bag", 214, 3, "bags");
    await searched("travel bag", 2, 0, "bags");
    await searched("winter jacket", 30, 0, "clothes");
    await searched("bags under 1000", 30, 2, "bags");
    await searched("leather bag", 90, 40, "bags");
    await searched("piano", 50, 0, null);
    await db.insert(searchTotals).values({ day: today, searches: 1240, found: 1100 });
    await db.insert(shopSearchDays).values({ shopId, day: today, shown: 86, opened: 12 });
    await db.insert(shopSearchWords).values([
      { shopId, day: today, words: "leather bag", opened: 9 },
      { shopId, day: today, words: "travel bag", opened: 2 },
    ]);
    const { body } = await call(owner, "GET", at());
    expect(body).toMatchObject({ allowed: true, searches: 1240, shown: 86, opened: 12 });
    const wanted = body.wanted.map((w: Body) => w.words);
    expect(wanted).toContain("school bag");
    expect(wanted).toContain("winter jacket");
    // A price is no thing to sell; two people are too few.
    expect(wanted).not.toContain("bags under 1000");
    expect(wanted).not.toContain("travel bag");
    expect(wanted).not.toContain("leather bag");
    expect(body.found).toEqual([{ words: "leather bag", opened: 9 }]);
    // Not for the sales team or strangers.
    expect((await call(seller, "GET", at())).status).toBe(403);
    expect((await call(stranger, "GET", at())).status).toBeGreaterThanOrEqual(403);
  });

  it("is part of a paid plan, unless the admin makes it free for every shop", async () => {
    const view = () => call(owner, "GET", at()).then((r) => r.body);
    // While charging is off nothing is held back.
    expect((await view()).allowed).toBe(true);
    await db
      .insert(platformSettings)
      .values({ key: "billing", value: { ...BILLING_DEFAULTS, enabled: true } })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: { ...BILLING_DEFAULTS, enabled: true } },
      });
    const [plan] = await db.insert(plans).values({ name: "Shop", monthlySantim: 50_000 }).returning();
    await db
      .update(shops)
      .set({ planId: plan!.id, paidUntil: new Date(Date.now() + 86_400_000) })
      .where(eq(shops.id, shopId));
    expect(await view()).toEqual({ allowed: false });
    await db.update(plans).set({ searchWords: true });
    expect((await view()).allowed).toBe(true);
    // An app that doesn't know the switch leaves it as it was.
    const body = { name: "Shop", monthlySantim: 50_000, yearlySantim: 0, maxProducts: null, maxTeam: null };
    const old = await call(staff, "PUT", `/admin/plans/${plan!.id}`, {
      ...body,
      hideOtherShops: false,
      active: true,
      sort: 0,
    });
    expect(old.status, JSON.stringify(old.body)).toBe(200);
    expect((await view()).allowed).toBe(true);
    await db.update(plans).set({ searchWords: false });
    const payTo = { telebirrNumber: "0911000000", telebirrName: "Yene Store" };
    expect((await call(staff, "PUT", "/admin/billing", { searchWordsFree: true, payTo })).status).toBe(200);
    expect((await view()).allowed).toBe(true);
  });

  it("staff can hide a search from every owner and from Popular", async () => {
    await searched("school bag", 20, 1, "bags");
    expect(
      (await call(support, "POST", "/admin/searches/hidden", { words: "school bag", hidden: true })).status,
    ).toBe(403);
    expect(
      (await call(staff, "POST", "/admin/searches/hidden", { words: "School Bag", hidden: true })).status,
    ).toBe(200);
    expect((await call(owner, "GET", at())).body.wanted).toEqual([]);
    const list = (await call(staff, "GET", "/admin/searches")).body.rows;
    expect(list).toEqual([expect.objectContaining({ words: "school bag", hidden: true })]);
    await call(staff, "POST", "/admin/searches/hidden", { words: "school bag", hidden: false });
    expect((await call(owner, "GET", at())).body.wanted).toHaveLength(1);
  });
});

describe("staff: searches and words that mean the same", () => {
  beforeEach(open);

  it("shows the week, and searches that found nothing with what they may have meant", async () => {
    await searched("air frayer", 61, 0, "home");
    await searched("bags", 300, 7, "bags");
    await db
      .insert(searchTotals)
      .values({ day: today, searches: 400, found: 376, waits: [10, 300, 80, 5, 5, 0, 0] });
    const top = (await call(support, "GET", "/admin/searches")).body;
    expect(top.week).toEqual({ searches: 400, foundPct: 94, waitMs: 100 });
    expect(top.rows[0]).toMatchObject({ words: "bags", searches: 300, items: 7 });
    const none = (await call(support, "GET", "/admin/searches?show=nothing")).body.rows;
    expect(none.map((r: Body) => r.words)).toEqual(["air frayer"]);
    expect(none[0].meant).toBe("air fryer");
    expect((await call(owner, "GET", "/admin/searches")).status).toBe(403);
  });

  it("'Same as' puts a word in the group, and the search finds the items", async () => {
    expect(await names("zenbil")).toEqual([]);
    const r = await call(staff, "POST", "/admin/searches/same", { words: "zenbil", as: "bag" });
    expect(r.status).toBe(200);
    expect(r.body.words).toEqual(expect.arrayContaining(["bag", "zenbil"]));
    expect(await names("zenbil")).toContain("Leather tote");
    // Twice changes nothing; a word nobody has yet starts a group.
    const again = await call(staff, "POST", "/admin/searches/same", { words: "zenbil", as: "bag" });
    expect(again.body.words).toEqual(r.body.words);
    const fresh = await call(staff, "POST", "/admin/searches/same", { words: "gojo", as: "straw hut" });
    expect(fresh.body.words).toEqual(["straw hut", "gojo"]);
    expect((await call(support, "POST", "/admin/searches/same", { words: "a b", as: "bag" })).status).toBe(
      403,
    );
    expect((await call(staff, "POST", "/admin/searches/same", { words: "bag", as: "Bags" })).status).toBe(
      422,
    );
  });

  it("groups can be found, changed, added and deleted, and every change is in the record", async () => {
    const [group] = (await call(support, "GET", "/admin/same?q=laptop")).body.groups;
    expect(group.words).toContain("laptop");
    expect((await call(staff, "PUT", `/admin/same/${group.id}`, { words: ["laptop"] })).status).toBe(422);
    const changed = await call(staff, "PUT", `/admin/same/${group.id}`, {
      words: [...group.words, "macbook air"],
    });
    expect(changed.body.words).toContain("macbook air");
    const made = await call(staff, "POST", "/admin/same", { words: ["sofa bed", "ሶፋ አልጋ"] });
    expect(made.status).toBe(201);
    expect((await sameGroups("ሶፋ አልጋ"))[0]!.id).toBe(made.body.id);
    expect((await call(staff, "DELETE", `/admin/same/${made.body.id}`)).status).toBe(200);
    expect((await call(staff, "DELETE", `/admin/same/${made.body.id}`)).status).toBe(404);
    const actions = (await db.select({ a: auditLog.action }).from(auditLog)).map((r) => r.a);
    expect(actions).toEqual(
      expect.arrayContaining(["search.same_change", "search.same_add", "search.same_delete"]),
    );
  });

  it("tells each owner of a fitting open shop once, and only about a real search", async () => {
    await searched("duffel bag", 38, 0, null);
    await searched("rude words", 2, 0, null);
    const tell = (words: string, send: boolean, category = "bags") =>
      call(staff, "POST", "/admin/searches/tell", { words, category, send });
    const ask = await tell("duffel bag", false);
    expect(ask.body).toMatchObject({ sent: false });
    expect(ask.body.shops).toBeGreaterThan(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
    expect((await tell("duffel bag", true)).body.sent).toBe(true);
    await tell("duffel bag", true);
    const sent = await db.select().from(outbox);
    expect(sent).toHaveLength(ask.body.shops);
    expect(JSON.stringify(sent[0]!.payload)).toContain("duffel bag");
    expect((await call(staff, "GET", "/admin/searches?show=nothing")).body.rows[0].told).toBe(true);
    expect((await tell("rude words", true)).status).toBe(409);
    expect((await tell("never searched", true)).status).toBe(409);
    expect((await tell("duffel bag", true, "spaceships")).status).toBe(422);
    expect(
      (
        await call(support, "POST", "/admin/searches/tell", {
          words: "duffel bag",
          category: "bags",
          send: true,
        })
      ).status,
    ).toBe(403);
  });
});
