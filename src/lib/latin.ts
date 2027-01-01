/**
 * Amharic letters spelled in Latin ones, for a shop link made from the shop's name: "ዘኪ መኪና" →
 * "zeki mekina". Simple everyday spelling, not an official standard; the owner can change the link.
 *
 * The Ethiopic block is laid out in rows of 8: one consonant with its vowel forms.
 */
const ROWS =
  "h l h m s r s sh q qw qh qhw b v t ch h hw n gn a k kw kh khw w a z zh y d dd j g gw gg t ch p ts ts f p".split(
    " ",
  );
const VOWELS = ["e", "u", "i", "a", "e", "", "o", "wa"];

export function latinFromAmharic(text: string): string {
  let out = "";
  for (const ch of text) {
    const at = ch.codePointAt(0)! - 0x1200;
    const row = ROWS[at >> 3];
    if (at < 0 || at > 0x157 || row === undefined) {
      out += /[\u1361-\u1368]/.test(ch) ? " " : ch;
      continue;
    }
    const form = at & 7;
    // አ and ዐ carry only their vowel: አ → a, ኢ → i, እ → e.
    if (row === "a") out += ["a", "u", "i", "a", "e", "e", "o", "wa"][form];
    // Rows of h sounds are said "ha" in their first form: ሀ, ሐ, ኀ → ha.
    else if (row === "h" && form === 0) out += "ha";
    else out += row + VOWELS[form];
  }
  return out;
}
