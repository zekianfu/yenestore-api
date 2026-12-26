import { describe, expect, it } from "vitest";
import { cutText, maskPhone, normalizeEtPhone, normalizeSearch } from "./text";

describe("cutText", () => {
  it("cuts to the length, but never leaves half of an emoji", () => {
    expect(cutText("Charger", 60)).toBe("Charger");
    expect(cutText("abcdef", 3)).toBe("abc");
    // 📱 is two units: cutting at 3 would keep only its first half.
    expect(cutText("ab📱cd", 3)).toBe("ab");
    expect(cutText("ab📱cd", 4)).toBe("ab📱");
    expect(cutText("የኔ ስቶር", 3)).toBe("የኔ ");
  });
});

describe("normalizeSearch", () => {
  it("makes same-sounding Amharic letters the same, in every vowel form", () => {
    expect(normalizeSearch("ሠዓት")).toBe(normalizeSearch("ሰአት"));
    expect(normalizeSearch("ሐበሻ")).toBe("ሀበሻ");
    expect(normalizeSearch("ኀይል")).toBe("ሀይል");
    expect(normalizeSearch("ፀሐይ")).toBe("ጸሀይ");
    expect(normalizeSearch("ሑ")).toBe("ሁ");
    expect(normalizeSearch("ዖ")).toBe("ኦ");
    expect(normalizeSearch("ሃገር")).toBe("ሀገር");
    expect(normalizeSearch("ሓ")).toBe("ሀ");
  });

  it("leaves other letters alone, lower-cases Latin and tidies spaces", () => {
    expect(normalizeSearch("  iPhone   13 ")).toBe("iphone 13");
    expect(normalizeSearch("ቀሚስ")).toBe("ቀሚስ");
    expect(normalizeSearch("ሏ")).toBe("ሏ");
  });
});

describe("normalizeEtPhone", () => {
  it("accepts the usual ways of writing an Ethiopian mobile number", () => {
    for (const v of ["0911234567", "+251911234567", "251911234567", "911234567", "+251 91 123 4567"]) {
      expect(normalizeEtPhone(v)).toBe("+251911234567");
    }
    expect(normalizeEtPhone("0711234567")).toBe("+251711234567");
  });

  it("refuses landlines, short numbers and other countries", () => {
    for (const v of ["0111234567", "09112345", "+254711234567", "", "abc"]) {
      expect(normalizeEtPhone(v)).toBeNull();
    }
  });
});

describe("maskPhone", () => {
  it("shows only the first digit and the last two", () => {
    expect(maskPhone("+251911234567")).toBe("+251 9•• ••• •67");
  });
});
