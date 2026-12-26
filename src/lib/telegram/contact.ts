import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeEtPhone } from "../text";

/**
 * Checks the `response` string a Mini App receives from requestContact: query-string fields
 * (`contact`, `auth_date`, `hash`) signed the same way as initData. Returns the phone in E.164
 * only if the signature is right, it is fresh, the contact is the same Telegram account and the
 * number is an Ethiopian mobile. Anything else → null (the bot's contact message is the fallback).
 *
 * Not yet proven on a real phone: step 1's phone test confirms or rules out this path.
 */
export function verifySignedContact(
  raw: string,
  botToken: string,
  userId: number,
  now = Date.now(),
): string | null {
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return null;
  const dataCheckString = [...params.entries()]
    .filter(([k]) => k !== "hash")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(dataCheckString).digest();
  const got = Buffer.from(hash, "hex");
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;

  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || now / 1000 - authDate > 600) return null;

  try {
    const contact = JSON.parse(params.get("contact") ?? "") as { user_id?: number; phone_number?: string };
    if (contact.user_id !== userId || !contact.phone_number) return null;
    return normalizeEtPhone(contact.phone_number);
  } catch {
    return null;
  }
}
