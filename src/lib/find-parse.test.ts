import { describe, expect, it } from "vitest";
import { readSearch, termQuery, type Lexicon } from "./find-parse";
import { stemLatin } from "./find-text";
import { guessCategory, phraseKey } from "./find-words";

/** The words some made-up shops use, and a few groups that mean the same. */
const USED = (
  "iphone 13 pro max samsung galaxy a54 sneakers shoe shoes leather tote bag bags white dress kemis laptop table " +
  "coffee tea green air fryer powerbank borsa kids school honey running"
).split(" ");
const STEMS = new Map(USED.map((w) => [stemLatin(w), 5]));
const FIXES: Record<string, string> = { iphnoe: "iphone", por: "pro", sneekers: "sneakers" };
const GROUPS = [
  ["phone", "ስልክ", "mobile"],
  ["bag", "ቦርሳ"],
  ["kemis", "ቀሚስ", "dress"],
];
const lex: Lexicon = {
  items: (w) => STEMS.get(stemLatin(w)) ?? 0,
  near: (w) => FIXES[w] ?? null,
  same: (p, at) => {
    const g = GROUPS.find((x) => x.some((w) => phraseKey(w) === phraseKey(p[at]!)));
    return g ? { phrases: g.filter((w) => w !== p[at]).map((w) => [w]), length: 1 } : null;
  },
};
const read = (q: string, exact = false) => readSearch(q, lex, { exact });
/** The filters as "group:key", and the price in birr. */
const filters = (q: string) =>
  read(q).filters.map((f) => (f.group === "price" ? "price" : `${f.group}:${f.key}`));
const price = (q: string) => {
  const p = read(q).price;
  return p && [p.min === null ? null : p.min / 100, p.max === null ? null : p.max / 100];
};
const words = (q: string) => read(q).terms.map((t) => t.typed);

describe("prices in the words", () => {
  it.each([
    ["white shoes under 5000", [null, 5000]],
    ["shoes up to 5,000 birr", [null, 5000]],
    ["iphone below 60k", [null, 60_000]],
    ["bag 2000-4000", [2000, 4000]],
    ["bag from 2000 to 4000", [2000, 4000]],
    ["phone between 10k and 20k", [10_000, 20_000]],
    ["3 to 5k shoes", [3000, 5000]],
    ["house above 2 million", [2_000_000, null]],
    ["<5000 shoes", [null, 5000]],
    ["ከ5000 በታች ጫማ", [null, 5000]],
    ["እስከ 3 ሺ ብር ቦርሳ", [null, 3000]],
    ["5000 birr shoes", [null, 5000]],
  ] as const)("%s", (q, want) => {
    expect(price(q)).toEqual(want);
  });

  it("does not take a model, a size or a count for a price", () => {
    for (const q of ["iphone 13", "samsung a54", "shoes 40 to 42", "powerbank 20000mah", "galaxy 5"])
      expect(price(q), q).toBeNull();
  });
});

describe("colours, sizes, who it is for", () => {
  it.each([
    ["white shoes", ["cat:shoes", "colour:white"]],
    ["ነጭ ጫማ", ["cat:shoes", "colour:white"]],
    ["shoes size 42", ["cat:shoes", "size:42"]],
    ["shoes 42", ["cat:shoes", "size:42"]],
    ["ጫማ ቁጥር 42", ["cat:shoes", "size:42"]],
    ["dress xl", ["size:xl"]],
    ["women shoes", ["cat:shoes", "for:women"]],
    ["የሴቶች ቦርሳ", ["cat:bags", "for:women"]],
    ["red or blue shoes", ["cat:shoes", "colour:red", "colour:blue"]],
    ["used iphone", ["cond:used"]],
    ["shoes on sale", ["cat:shoes", "sale:yes"]],
  ])("%s", (q, want) => {
    expect(filters(q)).toEqual(want);
  });

  it("keeps words together that are one thing", () => {
    expect(filters("green tea")).toEqual([]);
    expect(words("green tea")).toEqual(["green", "tea"]);
  });
});

describe("houses and cars", () => {
  it.each([
    ["2-bedroom in Bole", ["beds:2", "area:bole"]],
    ["2 bedroom house in bole", ["cat:houses", "beds:2", "area:bole"]],
    ["ባለ 2 መኝታ ቤት ቦሌ", ["cat:houses", "beds:2", "area:bole"]],
    ["ባለ ሁለት መኝታ", ["beds:2"]],
    ["house for rent", ["cat:houses", "deal:rent"]],
    ["car for sell", ["cat:cars", "deal:sale"]],
  ])("%s", (q, want) => {
    expect(filters(q)).toEqual(want);
  });
});

describe("mistakes", () => {
  it("fixes words nobody uses and says what it did", () => {
    const r = read("iphnoe 13 por");
    expect(r.text).toBe("iphone 13 pro");
    expect(r.fixed).toEqual({ from: "iphnoe 13 por", to: "iphone 13 pro" });
  });

  it("leaves the words alone when asked to, and never touches a word some shop uses", () => {
    expect(read("iphnoe", true).fixed).toBeNull();
    expect(read("iphnoe", true).text).toBe("iphnoe");
    expect(read("tote").fixed).toBeNull();
    expect(read("zzzzqq").fixed).toBeNull();
  });
});

describe("what is left typed", () => {
  it("takes one filter's words out, with the small words that hung on them", () => {
    const r = read("white shoes under 5000 in Bole");
    const without = Object.fromEntries(r.filters.map((f) => [f.group, f.without]));
    expect(without.colour).toBe("shoes under 5000 in Bole");
    expect(without.price).toBe("white shoes in Bole");
    expect(without.area).toBe("white shoes under 5000");
    expect(r.rest).toBe("shoes");
  });

  it("leaves nothing when everything was a filter", () => {
    expect(read("2-bedroom in Bole").rest).toBe("");
  });
});

describe("whole categories", () => {
  it("becomes the category alone, or one of the words beside another", () => {
    expect(read("bags").filters[0]).toMatchObject({ group: "cat", key: "bags" });
    expect(filters("leather bag")).toEqual([]);
    expect(read("leather bag").terms.map((t) => t.cat)).toEqual([undefined, "bags"]);
  });

  it("knows what the words are about", () => {
    expect(read("laptop bag").about).toBe("bags");
    expect(read("coffee table").about).toBe("furniture");
    expect(read("iphone 13").about).toBe("phones");
  });

  it("puts phone cases after phones, unless a case was asked for", () => {
    expect(read("iphone 13").partsLast).toBe("phone_parts");
    expect(read("iphone 13 case").partsLast).toBeNull();
  });
});

describe("for the database", () => {
  it("looks for every form and every word that means the same", () => {
    const [t] = read("ቦርሳ").terms;
    const q = termQuery(t!);
    for (const w of ["'ቦርሳ'", "'borsa'", "'bag'", "'cat:bags'"]) expect(q).toContain(w);
  });

  it("finds a model number written together or apart", () => {
    expect(termQuery(read("a54").terms[0]!)).toBe("(('a' <-> '54') | 'a54')");
  });

  it("is safe with anything typed", () => {
    for (const q of [
      "'",
      "\\",
      "a & b | !c",
      "<->",
      ":*",
      "()",
      "💥",
      "'); drop table products; --",
      "a'b'c",
      "  ",
    ]) {
      const r = read(q);
      for (const t of r.terms) expect(termQuery(t)).toMatch(/^[('!]/);
    }
    expect(read("x".repeat(500)).text.length).toBeLessThanOrEqual(80);
  });
});

describe("the category of an item", () => {
  it.each([
    ["Nike Air Max 270", "clothes", "nike", "shoes"],
    ["Leather tote", "clothes", null, "bags"],
    ["iPhone 13 Pro silicone case", "phones", "apple", "phone_parts"],
    ["Laptop bag 15 inch", "general", null, "bags"],
    ["Coffee table", "general", null, "furniture"],
    ["Shoe rack", "clothes", null, "home"],
    ["Evening dress", "clothes", null, "women"],
    ["Toyota Vitz", "cars", "toyota", "cars"],
    ["Two bedroom apartment", "houses", null, "houses"],
  ])("%s", (name, kind, brand, want) => {
    const guess = guessCategory({
      kind,
      name,
      nameAm: null,
      shopCategory: null,
      shopName: "A shop",
      brand,
      forWhom: null,
    });
    expect(guess).toBe(want);
  });
});
