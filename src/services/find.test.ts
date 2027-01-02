import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  interestEvents,
  plans,
  platformStaff,
  products,
  productSearch,
  searchDays,
  searchTotals,
  shops,
  shopSearchDays,
  shopSearchWords,
  variants,
  variantStock,
} from "../db/schema";
import { trustedShopId } from "../db/scope";
import { bearer, makeUser, resetDb } from "../test/fixtures";
import { MARKET, makeMarket } from "../test/market";
import { setBilling } from "./billing";
import { find, findFilters, NOTHING_CHOSEN, readAddress, type Found } from "./find";
import { findSweep, indexProducts } from "./find-index";
import { clearLexicon } from "./find-lexicon";
import {
  clearSearchCounts,
  countOpened,
  countSearch,
  flushSearches,
  looksPrivate,
  topSearches,
} from "./find-stats";
import { clearSuggestions, homeExtras, searchStart, suggest } from "./find-suggest";
import { resolveShop } from "./shops";
import { setSwitch } from "./switches";
import type { User } from "./users";

const app = createApp();
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const json = async <T = Record<string, unknown>>(r: Response | Promise<Response>) =>
  (await (await r).json()) as T;
const names = (list: readonly { name: string }[]) => list.map((i) => i.name);
const look = (q: string, more: Partial<Parameters<typeof find>[0]> = {}) =>
  find({ q, count: false, ...more });
const chips = (r: Found) => r.chips.map((c) => `${c.group}:${c.key}`);

let owner: User, buyer: User, admin: User;
let ids: Awaited<ReturnType<typeof makeMarket>>;
async function open() {
  await resetDb();
  [owner, buyer, admin] = [
    await makeUser({ name: "Owner" }),
    await makeUser(),
    await makeUser({ name: "Zeki" }),
  ];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  ids = await makeMarket(owner);
  await indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
  clearLexicon();
}
const shopOf = async (code: string) => {
  const { shop, shopId } = await resolveShop(code);
  return { row: shop, id: shopId };
};

describe("what a search finds", () => {
  beforeAll(open);

  /** The first result, and what else must be (or not be) among them. */
  it.each<[string, string, string[]?, string[]?]>([
    // The everyday searches the old search found nothing for.
    ["bag", "", ["Leather tote", "Laptop bag 15 inch", "የቆዳ ቦርሳ"], ["Shoe rack"]],
    ["leather bag", "Leather tote", ["የቆዳ ቦርሳ"], ["Canvas backpack"]],
    ["tote leather", "Leather tote"],
    ["white shoes", "", ["White sneakers", "Nike Air Max 270", "Running shoes"], ["Converse All Star"]],
    ["sneekers", "White sneakers"],
    ["ቦርሳ", "", ["Leather tote", "Ladies hand bag"]],
    ["dress", "Evening dress", ["ቀሚስ", "Habesha kemis"]],
    ["iphnoe 13 por", "iPhone 13 Pro", [], ["iPhone 12 128GB"]],
    // Any spelling of the same thing.
    ["borsa", "", ["የቆዳ ቦርሳ", "Ladies hand bag"]],
    ["chama", "", ["የወንዶች ቆዳ ጫማ", "Running shoes"], ["Football socks"]],
    ["qemis", "", ["ቀሚስ", "Habesha kemis"]],
    ["ሀበሻ ቀሚስ", "", ["Habesha kemis", "Habesha kemis long"], ["Evening dress"]],
    ["airfryer", "Air fryer 5L"],
    ["power bank", "Oraimo powerbank 20000mAh"],
    ["hand bag", "Ladies hand bag"],
    ["handbag", "Ladies hand bag"],
    ["shito", "ሽቶ 50ml", ["Sauvage perfume 100ml"]],
    ["blanket", "ብርድ ልብስ"],
    ["bird libs", "ብርድ ልብስ"],
    ["mar", "ንጹህ ማር 1 ኪሎ"],
    ["አይፎን 13", "iPhone 13 Pro"],
    ["samsung", "Samsung Galaxy A54", ["Sumsung A14"]],
    // What is meant, not only what is written.
    ["iphone 13", "iPhone 13 Pro", ["iPhone 13 Pro silicone case"]],
    ["iphone case", "iPhone 13 Pro silicone case"],
    ["laptop", "HP laptop 15 i5", ["Laptop bag 15 inch"]],
    ["tv", "Smart TV 55 inch", ['TV stand 55"']],
    ["coffee", "Yirgacheffe coffee 1kg", [], ["Green tea"]],
    ["coffee table", "Coffee table", [], ["Yirgacheffe coffee 1kg"]],
    ["green tea", "Green tea"],
    ["phone", "", ["Redmi Note 13", "iPhone 12 128GB"], ["iPhone 13 Pro silicone case", "AirPods Pro 2"]],
    ["ስልክ", "", ["Redmi Note 13"], ["Samsung 25W fast charger"]],
    [
      "shoes",
      "",
      ["Nike Air Max 270", "Timberland boots"],
      ["Shoe rack", "Shoe polish black", "Football socks"],
    ],
    ["house", "", ["Villa with garden"], ["Wall clock"]],
    ["women shoes", "Running shoes", [], ["Nike Air Max 270", "Shoe rack"]],
    ["kids", "Kids school shoes", [], ["HP laptop 15 i5"]],
    ["used iphone", "iPhone 12 128GB", [], ["iPhone 13 Pro"]],
    ["new iphone", "iPhone 13 Pro", [], ["iPhone 12 128GB"]],
    ["clothes", "", ["Evening dress", "Men's suit"]],
    ["silk", "", ["Redmi Note 13"]],
    // Filters in the words.
    ["white shoes under 4300", "", ["Nike Air Max 270", "Running shoes"], ["White sneakers"]],
    ["red shoes size 42", "Converse All Star", [], ["Nike Air Max 270"]],
    ["shoes on sale", "Running shoes", [], ["White sneakers"]],
    ["ነጭ ጫማ", "", ["White sneakers", "Nike Air Max 270"], ["Converse All Star"]],
    ["cheap phone", "Tecno Spark 20"],
    ["2-bedroom in Bole", "Two bedroom apartment", [], ["ባለ 2 መኝታ ቤት"]],
    ["ባለ 2 መኝታ", "", ["Two bedroom apartment", "ባለ 2 መኝታ ቤት"], ["Villa with garden"]],
    ["house for rent in bole", "Two bedroom apartment", [], ["Villa with garden"]],
    ["car for sell", "", ["Toyota Vitz"], ["Toyota Corolla with driver"]],
    ["toyota 2015", "Toyota Vitz", [], ["Toyota Corolla 2018"]],
    ["automatic car under 2 million", "Toyota Vitz", [], ["Toyota Corolla 2018", "Suzuki Dzire"]],
    // A shop's name beside a word; never on its own for everything it sells.
    ["selam shoes", "", ["Nike Air Max 270"], ["White sneakers", "Football socks"]],
  ])("%s", async (q, first, some = [], none = []) => {
    const r = await look(q);
    const found = names(r.items);
    if (first) expect(found[0]).toBe(first);
    for (const n of some) expect(found).toContain(n);
    for (const n of none) expect(found).not.toContain(n);
    expect(r.total).toBe(r.items.length);
  });

  it("says what it fixed, and searches the words as typed when asked", async () => {
    const r = await look("iphnoe 13 por");
    expect(r.fixed).toEqual({ from: "iphnoe 13 por", to: "iphone 13 pro" });
    const typed = await look("iphnoe 13 por", { exact: true });
    expect(typed.fixed).toBeNull();
    expect(typed.total).toBe(0);
  });

  it("never fixes a word that finds something, or one from a shop's name", async () => {
    expect((await look("netela")).fixed).toBeNull();
    const r = await look("hana");
    expect(r.fixed).toBeNull();
    expect(names(r.shops)).toEqual(["Hana Bags"]);
    // No item says "hana": some of that shop's items instead of nothing.
    expect(r.near[0]).toMatchObject({ shop: "hana-bags", total: 5 });
  });

  it("shows the filters it read, each with the search without it", async () => {
    const r = await look("white shoes under 5000");
    expect(chips(r)).toEqual(["cat:shoes", "colour:white", "price:price"]);
    expect(r.chips[1]!.without).toBe("shoes under 5000");
    expect(r.chips[2]).toMatchObject({ min: null, max: 500_000, without: "white shoes" });
    expect(r.rest).toBe("shoes");
  });

  it("gives the closest items when nothing has everything", async () => {
    const r = await look("white shoes size 46");
    expect(r.total).toBe(0);
    expect(r.near.map((n) => n.title.en)).toEqual(["White, other sizes", "Size 46, other colours"]);
    for (const n of r.near) {
      expect(n.items.length).toBeGreaterThan(0);
      // "See all" opens exactly those.
      expect((await look(n.q)).total).toBe(n.total);
    }
    // One version must have both: it has red in 42, and navy in 46. The same pair is offered once.
    expect((await look("red shoes size 42")).total).toBe(1);
    const red = await look("red shoes size 46");
    expect(red.total).toBe(0);
    expect(red.near.map((n) => n.title.en)).toEqual(["Red, other sizes"]);
  });

  it("falls back to items with any of the words", async () => {
    const r = await look("leather laptop");
    expect(r.total).toBe(0);
    expect(names(r.near[0]!.items)).toEqual(expect.arrayContaining(["Leather tote", "HP laptop 15 i5"]));
  });

  it("sorts by price and by newest, and the cheapest first for 'cheap'", async () => {
    const up = (await look("shoes", { sort: "up" })).items.map((i) => i.priceFrom);
    expect(up).toEqual([...up].sort((a, b) => a - b));
    const down = (await look("shoes", { sort: "down" })).items.map((i) => i.priceFrom);
    expect(down).toEqual([...down].sort((a, b) => b - a));
    expect((await look("cheap phone")).sort).toBe("up");
    expect((await look("cheap phone", { sort: "new" })).sort).toBe("new");
  });

  it("nothing asked but the newest: every item that may show", async () => {
    const shown = MARKET.filter((s) => (s.status ?? "open") === "open").flatMap((s) =>
      s.items.filter((i) => (i.status ?? "active") === "active"),
    ).length;
    const r = await look("", { sort: "new" });
    expect(r.total).toBe(shown);
    expect(r.items.length).toBe(24);
    expect(r.next).toBe(2);
    expect((await findFilters({ q: "", sort: "new" })).total).toBe(shown);
    expect((await look("", { sort: "up" })).total).toBe(0);
  });

  it("reads anything without breaking", async () => {
    for (const q of [
      "'",
      "\\",
      "a & b | !c",
      "<->",
      ":*",
      "%",
      "_",
      "💥",
      "'); drop table products; --",
      "   ",
      "ሀ",
      "0",
      "-5",
    ])
      expect(await look(q), q).toMatchObject({ next: null });
    expect((await look("")).total).toBe(0);
  });

  it("puts a category the owner chose above the guess", async () => {
    const id = ids.publicIds.get("Wall clock")!;
    const [p] = await db
      .update(products)
      .set({ findCategory: "gifts" })
      .where(eq(products.publicId, id))
      .returning();
    await indexProducts([p!.id]);
    expect(names((await look("gifts")).items)).toEqual(["Wall clock"]);
    await db.update(products).set({ findCategory: null }).where(eq(products.publicId, id));
    await indexProducts([p!.id]);
    expect((await look("gifts")).total).toBe(0);
  });
});

describe("filters", () => {
  beforeAll(open);
  const chosen = (f: string, more: Record<string, string> = {}) =>
    readAddress((name) => (name === "f" ? f : more[name])).chosen;

  it("counts what each choice would leave, as if nothing in its own group were chosen", async () => {
    const f = await findFilters({ q: "shoes" });
    const group = (key: string) =>
      Object.fromEntries(f.groups.find((g) => g.key === key)!.values.map((v) => [v.key, v.items]));
    expect(f.total).toBe(7);
    expect(group("colour")).toMatchObject({ white: 3, red: 1, black: 1 });
    expect(group("size")).toMatchObject({ "42": 3, "46": 1 });
    expect(group("brand")).toMatchObject({ nike: 1, adidas: 1 });
    expect(f.sale).toBe(1);

    const white = await findFilters({ q: "shoes", chosen: chosen("colour:white") });
    const colours = white.groups.find((g) => g.key === "colour")!.values;
    // White is on, and the others still say how many they would show.
    expect(Object.fromEntries(colours.map((v) => [v.key, v.items]))).toMatchObject({ white: 3, red: 1 });
    expect(colours.find((v) => v.key === "white")).toMatchObject({
      label: { en: "White" },
      hex: expect.any(String),
    });
    // Sizes are only those a white pair has: 38 to 43, and not the navy 46.
    const sizes = white.groups.find((g) => g.key === "size")!.values.map((v) => v.key);
    expect(sizes).toContain("42");
    expect(sizes).not.toContain("46");
  });

  it("every count is what the search then shows", async () => {
    for (const q of ["shoes", "phone", "house", "bag"]) {
      const f = await findFilters({ q });
      for (const g of f.groups)
        for (const v of g.values.slice(0, 6)) {
          const r = await look(q, { chosen: chosen(`${g.key}:${v.key}`) });
          expect(r.total, `${q} ${g.key}:${v.key}`).toBe(v.items);
        }
    }
  });

  it("joins choices: any of a group, all of the groups, one version with both colour and size", async () => {
    expect((await look("shoes", { chosen: chosen("colour:white,colour:red") })).total).toBe(4);
    expect((await look("shoes", { chosen: chosen("colour:white,size:44") })).total).toBe(0);
    expect((await look("shoes", { chosen: chosen("colour:black,size:44") })).total).toBe(1);
    expect((await look("", { chosen: chosen("cat:cars", { max: "2000000" }) })).total).toBe(1);
    expect((await look("phone", { chosen: chosen("", { rated: "1", verified: "1" }) })).total).toBe(7);
    expect((await look("bag", { chosen: chosen("", { stock: "1" }) })).total).toBe(6);
    expect(names((await look("", { chosen: chosen("", { sale: "1" }) })).items).sort()).toEqual(
      ["Air fryer 5L", "Evening dress", "Running shoes", "Samsung Galaxy A54"].sort(),
    );
  });

  it("reads an address and leaves out what it doesn't know", () => {
    const a = readAddress(
      (n) =>
        ({
          q: "shoes",
          f: "colour:white,evil:1,size:42,size:42,brand:<b>",
          min: "-5",
          max: "5000",
          sort: "up",
          page: "2",
        })[n],
    );
    expect(a).toMatchObject({ q: "shoes", sort: "up", page: 2, exact: false });
    expect(a.chosen).toEqual({ ...NOTHING_CHOSEN, tags: { colour: ["white"], size: ["42"] }, max: 500_000 });
  });
});

describe("while typing, and before", () => {
  beforeAll(open);

  it("finishes the words, narrows them, and every row finds something", async () => {
    for (const q of [
      "s",
      "sh",
      "sne",
      "iph",
      "iphone 1",
      "leather b",
      "ቦ",
      "ነጭ ጫ",
      "toy",
      "women sh",
      "hou",
      "bor",
      "sneek",
    ]) {
      const s = await suggest({ q });
      expect(s.words.length, q).toBeGreaterThan(0);
      for (const w of s.words) expect((await look(w)).total, `${q} → ${w}`).toBeGreaterThan(0);
      expect(s.items.length, q).toBeGreaterThan(0);
    }
    expect((await suggest({ q: "sh" })).words[0]).toBe("shoes");
    expect((await suggest({ q: "iph" })).words).toContain("iphone 13");
    expect((await suggest({ q: "sneek" })).words[0]).toBe("sneakers");
    expect((await suggest({ q: "shoes" })).words).toEqual([
      "shoes",
      "shoes white",
      "shoes size 42",
      "shoes under 4,000",
    ]);
  });

  it("names the category and the shops", async () => {
    const s = await suggest({ q: "sneak" });
    expect(s.category).toMatchObject({ key: "shoes", words: "sneakers", items: 2 });
    expect((await suggest({ q: "shoes" })).category).toMatchObject({ key: "shoes", words: null, items: 7 });
    expect(names((await suggest({ q: "sel" })).shops)).toEqual(["Selam Shoes"]);
  });

  it("offers nothing for nothing, and never a phone number", async () => {
    for (const q of ["", "  ", "zzzz", "0911223344", "@someone"])
      expect(await suggest({ q }), q).toMatchObject({ words: [], items: [] });
  });

  it("the home: categories with items, and what got cheaper", async () => {
    const h = await homeExtras();
    expect(h.categories[0]!.items).toBeGreaterThanOrEqual(h.categories[1]!.items);
    expect(h.categories.map((c) => c.key)).toEqual(
      expect.arrayContaining(["shoes", "phones", "cars", "houses"]),
    );
    expect(h.categories.map((c) => c.key)).not.toContain("other");
    expect(names(h.drops).sort()).toEqual(
      ["Air fryer 5L", "Evening dress", "Running shoes", "Samsung Galaxy A54"].sort(),
    );
  });

  it("before typing: popular searches, filled with the biggest categories, and what the buyer opened", async () => {
    const quiet = await searchStart(null, "en");
    expect(quiet.popular.length).toBe(8);
    expect(quiet.popular).toContain("shoes");
    expect((await searchStart(null, "am")).popular).toContain("ጫማ");

    const [p] = await db.select().from(products).where(eq(products.name, "Nike Air Max 270"));
    await db
      .insert(interestEvents)
      .values({ userId: buyer.id, kind: "view", shopId: p!.shopId, productId: p!.id });
    expect(names((await searchStart(buyer, "en")).looked)).toEqual(["Nike Air Max 270"]);
    expect((await searchStart({ id: buyer.id, personalised: false }, "en")).looked).toEqual([]);
  });
});

describe("inside one shop", () => {
  beforeAll(open);

  it("searches only that shop, and offers the other shops' items when it has none", async () => {
    const kidus = await shopOf("kidus-fashion");
    const r = await look("dress", { shop: kidus });
    expect(new Set(r.items.map((i) => i.shop.code))).toEqual(new Set(["kidus-fashion"]));
    expect(r.allShops).toBe(true);
    const none = await look("iphone", { shop: kidus });
    expect(none.total).toBe(0);
    expect(names(none.others!.items)).toContain("iPhone 13 Pro");
    expect(none.others!.total).toBe(4);
    const s = await suggest({ q: "ke", shop: kidus });
    expect(s.words[0]).toBe("kemis");
    expect(s.shops).toEqual([]);
  });

  it("says nothing of other shops when the shop's plan hides them", async () => {
    const [plan] = await db
      .insert(plans)
      .values({ name: "Own", monthlySantim: 100_000, hideOtherShops: true })
      .returning();
    await db
      .update(shops)
      .set({ planId: plan!.id, paidUntil: new Date(Date.now() + 30 * 86_400_000) })
      .where(eq(shops.code, "kidus-fashion"));
    await setBilling(admin.id, {
      enabled: true,
      payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" },
    });
    const r = await look("iphone", { shop: await shopOf("kidus-fashion") });
    expect(r.others).toBeNull();
    expect(r.allShops).toBe(false);
    expect(r.near).toEqual([]);
  });

  it("a paused shop's own search works there, and nowhere else", async () => {
    const r = await look("sneakers", { shop: await shopOf("closed-today") });
    expect(names(r.items)).toEqual(["Paused sneakers"]);
    expect(names((await look("sneakers")).items)).not.toContain("Paused sneakers");
  });
});

describe("only open shops and active products", () => {
  beforeEach(open);

  it("never shows a paused, unopened or closed shop, or a hidden product, anywhere", async () => {
    const hidden = ["Paused sneakers", "Early sneakers", "Berbere 1kg"];
    const everywhere = async () => {
      const r = await look("sneakers");
      const s = await suggest({ q: "sneakers" });
      return [
        ...names(r.items),
        ...names((await look("berbere")).items),
        ...names(s.items),
        ...names((await look("paused")).items),
        ...names((await look("early")).items),
        ...names((await homeExtras()).drops),
      ];
    };
    for (const n of hidden) expect(await everywhere()).not.toContain(n);
    expect(names((await look("closed today")).shops)).toEqual([]);
    expect((await findFilters({ q: "sneakers" })).total).toBe(2);
  });

  it("a shop that closes, and an item that is hidden, are gone at once, before the next sweep", async () => {
    await db.update(shops).set({ status: "closed" }).where(eq(shops.code, "selam-shoes"));
    const r = await look("nike");
    expect(r.total).toBe(0);
    await db.update(products).set({ status: "hidden" }).where(eq(products.name, "Leather tote"));
    expect(names((await look("leather tote")).items)).not.toContain("Leather tote");
  });

  it("the marketplace switch closes it; a shop's own search still works", async () => {
    await setSwitch(admin.id, "marketplace", false, null);
    await expect(look("shoes")).rejects.toMatchObject({ status: 503 });
    await expect(suggest({ q: "shoes" })).rejects.toMatchObject({ status: 503 });
    expect((await look("shoes", { shop: await shopOf("selam-shoes") })).total).toBe(6);
  });
});

describe("staying in step with the shops", () => {
  beforeEach(open);
  const manage = (method: string, path: string, data?: unknown) =>
    app.request(`/v1/manage/${path}`, as(owner, method, data));

  it("finds a new item at once, its new name after an edit, and not once it is hidden or deleted", async () => {
    const item = {
      name: "Garden hose 20m",
      categoryId: null,
      description: null,
      facts: {},
      optionNames: [],
      variants: [{ options: [], priceSantim: 90_000, onHand: 3 }],
      photos: [],
      status: "active",
    };
    const made = await json<{ publicId: string }>(manage("POST", "mule-home/products", item));
    expect(names((await look("garden hose")).items)).toEqual(["Garden hose 20m"]);

    const now = await json<{ version: string; variants: { id: number }[] }>(
      manage("GET", `mule-home/products/${made.publicId}`),
    );
    const edited = await manage("PUT", `mule-home/products/${made.publicId}`, {
      ...item,
      name: "Water pipe 20m",
      variants: [{ ...item.variants[0], id: now.variants[0]!.id, onHandSeen: 3 }],
      version: now.version,
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    expect((await look("garden hose", { exact: true })).total).toBe(0);
    expect(names((await look("water pipe")).items)).toEqual(["Water pipe 20m"]);

    expect((await manage("DELETE", `mule-home/products/${made.publicId}`)).status).toBe(200);
    expect(await db.select().from(productSearch).where(eq(productSearch.name, "water pipe 20m"))).toEqual([]);
  });

  it("the sweep follows stock, prices, a shop's new name and rows written by older rules", async () => {
    await findSweep();
    const [nike] = await db.select().from(products).where(eq(products.name, "Nike Air Max 270"));
    const rows = await db.select().from(variants).where(eq(variants.productId, nike!.id));
    const has = async (q: string) => names((await look(q)).items).includes("Nike Air Max 270");
    expect(await has("nike size 41")).toBe(true);
    // The only white 41 is sold.
    await db
      .update(variantStock)
      .set({ onHand: 0, updatedAt: sql`now()` })
      .where(eq(variantStock.variantId, rows.find((v) => v.options[0] === "41")!.id));
    await findSweep();
    expect(await has("nike size 41")).toBe(false);
    expect(await has("nike size 42")).toBe(true);

    await db
      .update(shops)
      .set({ name: "Abebe Shoes", updatedAt: sql`now()` })
      .where(eq(shops.code, "selam-shoes"));
    await findSweep();
    clearLexicon();
    expect(await has("abebe nike")).toBe(true);

    await db.update(productSearch).set({ version: 0 }).where(eq(productSearch.productId, nike!.id));
    await db.execute(sql`update platform_settings set value = value - 'checkedAt' where key = 'find.sweep'`);
    await findSweep();
    const [row] = await db.select().from(productSearch).where(eq(productSearch.productId, nike!.id));
    expect(row!.version).toBeGreaterThan(0);
  });

  it("one server copy sweeps at a time, and a second look with no change writes nothing", async () => {
    const both = await Promise.all([findSweep(), findSweep()]);
    expect(both.filter((x) => x === null)).toHaveLength(1);
    const before = await db
      .select({ id: productSearch.productId, at: productSearch.indexedAt })
      .from(productSearch);
    await indexProducts(before.map((b) => b.id));
    const after = await db
      .select({ id: productSearch.productId, at: productSearch.indexedAt })
      .from(productSearch);
    expect(after.sort((a, b) => a.id - b.id)).toEqual(before.sort((a, b) => a.id - b.id));
  });

  it("has one row for each active product with a version for sale, in every shop", async () => {
    const active = MARKET.flatMap((s) => s.items).filter((i) => (i.status ?? "active") === "active").length;
    expect((await db.select().from(productSearch)).length).toBe(active);
  });
});

describe("over the web address", () => {
  beforeEach(open);

  it("answers a search, its filters, suggestions and the home", async () => {
    const r = await json<Found>(app.request("/v1/find?q=white%20shoes&f=size:42&sort=up", as(buyer)));
    expect(names(r.items)).toEqual(["Nike Air Max 270", "White sneakers"]);
    expect(r.items[0]).toMatchObject({ ad: null, shop: { code: "selam-shoes" } });
    expect((await app.request("/v1/find/filters?q=shoes", as(buyer))).status).toBe(200);
    expect((await json<{ words: string[] }>(app.request("/v1/find/suggest?q=iph", as(buyer)))).words[0]).toBe(
      "iphone",
    );
    expect((await app.request("/v1/find/start", as(buyer))).status).toBe(200);
    expect((await app.request("/v1/find/home", as(buyer))).status).toBe(200);
    expect((await app.request("/v1/find?q=x&shop=closed-today", as(buyer))).status).toBe(200);
    for (const shop of ["not-open-yet", "no-such-shop", "../x"])
      expect((await app.request(`/v1/find?q=x&shop=${shop}`, as(buyer))).status, shop).toBe(404);
    expect((await app.request("/v1/find?q=shoes")).status).toBe(401);
  });

  it("gives further pages without repeating an item", async () => {
    const [shop] = await db.select().from(shops).where(eq(shops.code, "mule-home"));
    const shopId = trustedShopId(shop!.id);
    const made = await db
      .insert(products)
      .values(
        Array.from({ length: 60 }, (_, i) => ({
          shopId,
          publicId: `Cup${String(i).padStart(3, "0")}`,
          name: `Clay cup ${i}`,
          searchText: `clay cup ${i}`,
          status: "active" as const,
          publishedAt: new Date(),
        })),
      )
      .returning({ id: products.id });
    await db
      .insert(variants)
      .values(made.map((p) => ({ shopId, productId: p.id, options: [], priceSantim: 5000 })));
    await indexProducts(made.map((p) => p.id));
    clearLexicon();
    const seen: string[] = [];
    for (let page: number | null = 1; page;) {
      const r: Found = await look("clay cup", { page });
      expect(r.total).toBe(60);
      seen.push(...r.items.map((i) => i.publicId));
      page = r.next;
    }
    expect(seen.length).toBe(60);
    expect(new Set(seen).size).toBe(60);
  });

  it("the older search answers exactly as before", async () => {
    const r = await json<{ items: { name: string }[]; shops: { name: string }[] }>(
      app.request("/v1/market/search?q=shoe", as(buyer)),
    );
    expect(names(r.items).sort()).toEqual(
      ["Kids school shoes", "Running shoes", "Shoe polish black", "Shoe rack"].sort(),
    );
    expect(names(r.shops)).toEqual(["Selam Shoes"]);
    const own = await json<{ items: { name: string }[] }>(
      app.request("/v1/shops/selam-shoes/products?q=shoe", as(buyer)),
    );
    expect(names(own.items).sort()).toEqual(
      ["Kids school shoes", "Running shoes", "Shoe polish black"].sort(),
    );
  });
});

describe("counting, without saying who", () => {
  beforeEach(open);

  it("counts a search once a day for each person, and what it found", async () => {
    for (const person of [1, 1, 2, 3])
      countSearch({
        words: "White Shoes",
        person,
        total: 4,
        category: "shoes",
        shops: ["selam-shoes", "selam-shoes"],
        ms: 30,
        inShop: false,
      });
    countSearch({
      words: "sofa",
      person: 1,
      total: 0,
      category: "furniture",
      shops: [],
      ms: 700,
      inShop: false,
    });
    countSearch({ words: "inside", person: 1, total: 0, category: null, shops: [], ms: 90, inShop: true });
    await flushSearches();
    const [white, sofa, ...more] = await topSearches({ days: 7, limit: 10 });
    expect(white).toMatchObject({
      words: "white shoes",
      searches: 3,
      nothing: 0,
      items: 4,
      category: "shoes",
    });
    expect(sofa).toMatchObject({ words: "sofa", searches: 1, nothing: 1, items: 0 });
    expect(more).toEqual([]);
    const [t] = await db.select().from(searchTotals);
    expect(t).toMatchObject({ searches: 4, found: 3, waits: [4, 1, 0, 0, 1, 0, 0] });
    expect(await db.select().from(shopSearchDays)).toMatchObject([{ shown: 3, opened: 0 }]);

    // Written again later the same day: added up, not replaced.
    countSearch({ words: "sofa", person: 9, total: 2, category: null, shops: [], ms: 20, inShop: false });
    await flushSearches();
    expect((await topSearches({ days: 1, limit: 10 })).find((s) => s.words === "sofa")).toMatchObject({
      searches: 2,
      nothing: 1,
      items: 2,
      category: "furniture",
    });
  });

  it("keeps nothing that looks like a person's", async () => {
    for (const q of [
      "0911 22 33 44",
      "+251911223344",
      "me@example.com",
      "t.me/someone",
      "https://x.et",
      "@hana",
    ]) {
      expect(looksPrivate(q), q).toBe(true);
      countSearch({ words: q, person: 1, total: 0, category: null, shops: [], ms: 5, inShop: false });
    }
    for (const q of ["iphone 13 pro max 256gb", "toyota 2015", "under 1,500,000", "samsung a54 5g"])
      expect(looksPrivate(q), q).toBe(false);
    await flushSearches();
    expect(await db.select().from(searchDays)).toEqual([]);
  });

  it("a real search is counted; its table says nothing about who", async () => {
    await app.request("/v1/find?q=leather%20bag", as(buyer));
    await app.request("/v1/find?q=leather%20bag", as(buyer));
    await app.request("/v1/find?q=leather%20bag&page=2", as(buyer));
    await flushSearches();
    expect(await topSearches({ days: 7, limit: 5 })).toMatchObject([{ words: "leather bag", searches: 1 }]);
    const cols = await db.execute<{ column_name: string }>(sql`
      select column_name from information_schema.columns
      where table_name in ('search_days', 'search_totals', 'shop_search_days', 'shop_search_words')`);
    expect(cols.map((c) => c.column_name).join(" ")).not.toMatch(/user|person|who/);
  });

  it("counts an item opened from a search, once, only with words it has, and not by its own shop", async () => {
    const { row, id } = await shopOf("selam-shoes");
    const publicId = ids.publicIds.get("Nike Air Max 270")!;
    const opened = (userId: number, words: string, fits = true) =>
      countOpened({ shop: { id, code: row.code }, publicId, words, userId }, async () => fits);
    await opened(buyer.id, "nike");
    await opened(buyer.id, "nike");
    await opened(admin.id, "nike");
    await opened(owner.id, "nike");
    await opened(admin.id, "a rude word", false);
    await flushSearches();
    expect(await db.select().from(shopSearchWords)).toMatchObject([{ shopId: id, words: "nike", opened: 2 }]);
    expect(await db.select().from(shopSearchDays)).toMatchObject([{ opened: 2 }]);
    clearSearchCounts();
  });

  it("offers what many people searched for, in real words, as popular", async () => {
    const many = (words: string, n: number, total = 3) => {
      for (let i = 0; i < n; i++)
        countSearch({
          words,
          person: `${words}${i}`,
          total,
          category: null,
          shops: [],
          ms: 5,
          inShop: false,
        });
    };
    many("habesha kemis", 5);
    many("nike", 2); // too few people
    many("sofa", 6, 0); // finds nothing
    many("qwerty kemis", 6); // not words shops use
    await flushSearches();
    clearSuggestions();
    const s = await searchStart(null, "en");
    expect(s.popular[0]).toBe("habesha kemis");
    for (const w of ["nike", "sofa", "qwerty kemis"]) expect(s.popular).not.toContain(w);
  });
});
