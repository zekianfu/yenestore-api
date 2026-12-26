import { describe, expect, it } from "vitest";
import { SESSION_MAX_SECONDS, issueSession, readSession, shouldRenew } from "./session";

const SECRET = "s".repeat(64);
const now = Date.parse("2026-12-24T10:00:00Z");
const auth = Math.floor(now / 1000);

describe("session tokens", () => {
  it("round-trips and expires after an hour", () => {
    const { token } = issueSession({ uid: 42, sp: "bole", auth }, SECRET, now);
    expect(readSession(token, SECRET, now)?.uid).toBe(42);
    expect(readSession(token, SECRET, now + 59 * 60_000)?.sp).toBe("bole");
    expect(readSession(token, SECRET, now + 61 * 60_000)).toBeNull();
  });

  it("refuses a changed token or another secret", () => {
    const { token } = issueSession({ uid: 42, auth }, SECRET, now);
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ uid: 1, auth, exp: auth + 999 })).toString("base64url");
    expect(readSession(`${forged}.${mac}`, SECRET, now)).toBeNull();
    expect(readSession(`${body}.${mac}x`, SECRET, now)).toBeNull();
    expect(readSession(token, "t".repeat(64), now)).toBeNull();
    expect(readSession("garbage", SECRET, now)).toBeNull();
  });

  it("is renewed while in use but never beyond 12 hours after the Telegram check", () => {
    let t = now;
    let { token } = issueSession({ uid: 42, auth }, SECRET, t);
    for (let i = 0; i < 40; i++) {
      t += 25 * 60_000;
      const claims = readSession(token, SECRET, t);
      if (!claims) break;
      if (shouldRenew(claims, t)) token = issueSession(claims, SECRET, t).token;
    }
    const last = readSession(token, SECRET, t);
    expect(last).toBeNull();
    expect(t - now).toBeGreaterThan(SESSION_MAX_SECONDS * 1000 - 60 * 60_000);
  });
});
