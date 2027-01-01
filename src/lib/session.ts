import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The API's own session, issued after Telegram's signature is checked (plan section 9).
 *
 * Telegram's signed data is accepted only while it is at most 1 hour old, but an owner may keep
 * the app open all day. So the API hands out its own token: valid for 1 hour, renewed while the
 * app is in use, and never for longer than 12 hours after the Telegram check. Roles are NOT in
 * the token: they are looked up on every request, so a removed staff member loses access at once.
 */
export interface SessionClaims {
  /** Telegram user id. */
  uid: number;
  /** The signed start_param the app was opened with. */
  sp?: string;
  /** Signed in on a computer: its row in computer_logins (services/computer.ts). */
  pc?: number;
  /** When Telegram's data was checked (seconds). */
  auth: number;
  /** Expiry (seconds). */
  exp: number;
}

export const SESSION_TTL_SECONDS = 60 * 60;
export const SESSION_MAX_SECONDS = 12 * 60 * 60;

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest("base64url");

export function issueSession(
  claims: Omit<SessionClaims, "exp">,
  secret: string,
  now = Date.now(),
): { token: string; expiresAt: Date } {
  const nowS = Math.floor(now / 1000);
  const exp = Math.min(nowS + SESSION_TTL_SECONDS, claims.auth + SESSION_MAX_SECONDS);
  const body = b64(JSON.stringify({ ...claims, exp }));
  return { token: `${body}.${sign(body, secret)}`, expiresAt: new Date(exp * 1000) };
}

export function readSession(token: string, secret: string, now = Date.now()): SessionClaims | null {
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const got = Buffer.from(mac);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  let claims: SessionClaims;
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionClaims;
  } catch {
    return null;
  }
  if (typeof claims.uid !== "number" || typeof claims.exp !== "number" || typeof claims.auth !== "number")
    return null;
  if (claims.exp * 1000 <= now) return null;
  return claims;
}

/** Renew when less than half the lifetime is left and the 12-hour limit allows it. */
export function shouldRenew(claims: SessionClaims, now = Date.now()): boolean {
  const nowS = Math.floor(now / 1000);
  return claims.exp - nowS < SESSION_TTL_SECONDS / 2 && claims.auth + SESSION_MAX_SECONDS > claims.exp;
}
