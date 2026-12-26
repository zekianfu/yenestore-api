/**
 * App errors sent by the Mini App, cleaned before they reach the log. A Mini App's address
 * carries Telegram's sign-in data after "#" and links can carry join tokens after "?", so both
 * are cut from every URL; long digit runs (phone numbers, Telegram ids) are hidden.
 */
export function scrubClientText(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const cleaned = text
    .replace(/[?#][^\s)'"]*/g, "")
    // Sign-in data or join links written without a "?" or "#" in front.
    .replace(/\b(tgWebAppData|query_id|user|auth_date|hash|signature)=[^\s&)'"]*/gi, "$1=…")
    .replace(/\/(staff-)?join\/[^\s/)'"]+/g, "/$1join/…")
    .replace(/\+?\d[\d\s-]{6,}\d/g, "…")
    .replace(/[\r\n]+/g, " | ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}
