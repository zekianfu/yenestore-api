/**
 * Search text: lower case, single spaces, and the Amharic letters that sound the same made
 * the same (plan section 7): ሐ/ኀ → ሀ, ሠ → ሰ, ዐ → አ, ፀ → ጸ. Each Ethiopic letter family is
 * 8 code points (the base letter and its vowel forms), so a whole family moves by one offset.
 * Also, for ሀ and አ the first and fourth forms sound the same and are written both ways
 * (ሰዓት / ሰአት, ሃገር / ሀገር), so ሃ → ሀ and ኣ → አ.
 * Stored next to product names and applied to the search words, so "ሰአት" finds "ሠዓት".
 */
const FAMILY_SHIFTS: ReadonlyArray<readonly [from: number, to: number]> = [
  [0x1210, 0x1200], // ሐ → ሀ
  [0x1280, 0x1200], // ኀ → ሀ
  [0x1220, 0x1230], // ሠ → ሰ
  [0x12d0, 0x12a0], // ዐ → አ
  [0x1340, 0x1338], // ፀ → ጸ
];

export function normalizeSearch(input: string): string {
  let out = "";
  for (const ch of input.normalize("NFC").toLowerCase()) {
    const cp = ch.codePointAt(0)!;
    const shift = FAMILY_SHIFTS.find(([from]) => cp >= from && cp < from + 8);
    let mapped = shift ? cp - shift[0] + shift[1] : cp;
    if (mapped === 0x1203 || mapped === 0x12a3) mapped -= 3; // ሃ → ሀ, ኣ → አ
    out += String.fromCodePoint(mapped);
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * The first `max` UTF-16 units of a text, never ending on half of an emoji. Postgres refuses such
 * text in jsonb (bot messages are queued there), and Telegram may refuse it too.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Ethiopian mobile number in E.164 (+2519XXXXXXXX or +2517XXXXXXXX), or null. */
export function normalizeEtPhone(input: string): string | null {
  const digits = input.replace(/[^\d+]/g, "");
  const m = /^(?:\+?251|0)?([79]\d{8})$/.exec(digits);
  return m ? `+251${m[1]}` : null;
}

/** "+251911234567" → "+251 9•• ••• •67" for lists (plan section 9). */
export function maskPhone(phone: string): string {
  const m = /^\+251(\d)(\d{6})(\d{2})$/.exec(phone);
  return m ? `+251 ${m[1]}•• ••• •${m[3]}` : "••••";
}

/** A phone number or @name someone typed isn't shown to everyone. */
export const withoutNumbers = (text: string) =>
  text
    .replace(/(?:\+?\s*251|(?<!\d)0?)[\s().-]*[79](?:[\s().-]*\d){8}(?!\d)/g, "•••")
    .replace(/@\w{4,}/g, "•••");
