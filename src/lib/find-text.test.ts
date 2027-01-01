import { describe, expect, it } from "vitest";
import {
  basesAmharic,
  cleanText,
  formsOf,
  latinTyped,
  lettersApart,
  lexeme,
  soundOf,
  stemLatin,
  tokensOf,
} from "./find-text";

const parts = (s: string) => tokensOf(s).map((t) => t.parts);

describe("one way to write a word", () => {
  it("joins numbers, drops accents and apostrophes, and reads the small signs", () => {
    expect(cleanText("  MEN'S  Café ")).toBe("mens cafe");
    expect(cleanText("5,000")).toBe("5000");
    expect(cleanText("12,500,000 birr")).toBe("12500000 birr");
    expect(cleanText('TV 55"')).toBe("tv 55 inch");
    expect(cleanText("S23+")).toBe("s23 plus");
  });

  it("splits where letters meet numbers, and where Amharic meets Latin", () => {
    expect(parts("iPhone 13 Pro 256GB")).toEqual([["iphone"], ["13"], ["pro"], ["256", "gb"]]);
    expect(parts("Samsung A54")).toEqual([["samsung"], ["a", "54"]]);
    expect(parts("ከ5000 በታች")).toEqual([["ከ", "5000"], ["በታች"]]);
    expect(parts("1.5 litre")).toEqual([["1.5"], ["litre"]]);
  });
});

describe("plurals and endings", () => {
  it("gives a Latin word and its plural one form", () => {
    for (const [one, many] of [
      ["shoe", "shoes"],
      ["dress", "dresses"],
      ["battery", "batteries"],
      ["hoodie", "hoodies"],
      ["watch", "watches"],
      ["man", "men"],
      ["woman", "womens"],
      ["scarf", "scarves"],
      ["potato", "potatoes"],
    ] as const)
      expect(stemLatin(one), one).toBe(stemLatin(many));
  });

  it("leaves words alone that only look like plurals", () => {
    for (const w of ["glass", "bus", "adidas", "gas"]) expect(stemLatin(w).length, w).toBeGreaterThan(2);
    expect(stemLatin("dress")).toBe("dress");
    expect(stemLatin("tennis")).toBe("tennis");
  });

  it("finds the base of an Amharic word with a plural or a joined small word", () => {
    expect(basesAmharic("ጫማዎች")).toContain("ጫማ");
    expect(basesAmharic("ስልኮች")).toContain("ስልክ");
    expect(basesAmharic("መኪኖች")).toContain("መኪና");
    expect(basesAmharic("የሴቶች")).toContain("ሴት");
    expect(basesAmharic("በቦሌ")).toContain("ቦሌ");
  });
});

describe("Amharic typed on a Latin keyboard", () => {
  it("writes the word the way people type it", () => {
    expect(latinTyped("ቦርሳ")).toBe("borsa");
    expect(latinTyped("ቀሚስ")).toBe("kemis");
    expect(latinTyped("ስልክ")).toBe("silk");
    expect(latinTyped("ጫማ")).toBe("chama");
  });

  it("adds that spelling to the forms, and marks the short ones that may be other words", () => {
    expect(formsOf("ቦርሳ")).toContain("borsa");
    expect(formsOf("ቦርሳ", false)).not.toContain("borsa");
    expect(formsOf("ማር")).toContain("~mar");
    expect(formsOf("ማር")).not.toContain("mar");
    expect(stemLatin("qemis")).toBe(stemLatin("kemis"));
  });
});

describe("mistakes", () => {
  it("hears words that sound the same", () => {
    expect(soundOf("ifone")).toBe(soundOf("iphone"));
    expect(soundOf("sneekers")).toBe(soundOf("sneakers"));
  });

  it("counts letters apart, with two swapped letters as one", () => {
    expect(lettersApart("iphnoe", "iphone", 2)).toBe(1);
    expect(lettersApart("por", "pro", 2)).toBe(1);
    expect(lettersApart("bag", "bag", 2)).toBe(0);
    expect(lettersApart("samsung", "sumsang", 2)).toBe(2);
    expect(lettersApart("shoe", "refrigerator", 2)).toBe(3);
  });
});

it("writes a word so it can never end the search early", () => {
  expect(lexeme("shoe")).toBe("'shoe'");
  expect(lexeme("a' | 'b")).toBe("'a | b'");
  expect(lexeme("a\\'b")).toBe("'a b'");
});
