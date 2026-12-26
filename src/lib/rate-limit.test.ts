import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { resetDb } from "../test/fixtures";
import { clientIp, sharedRateLimit } from "./rate-limit";

beforeEach(resetDb);

describe("limits shared by every server copy", () => {
  it("counts in the database: the (limit + 1)th try in the window is refused, with a wait", async () => {
    const w = { limit: 3, windowMs: 60_000 };
    for (let i = 0; i < 3; i++) expect((await sharedRateLimit("order:1", w)).ok).toBe(true);
    const no = await sharedRateLimit("order:1", w);
    expect(no.ok).toBe(false);
    expect(no.retryAfterSeconds).toBeGreaterThan(50);
    expect(no.retryAfterSeconds).toBeLessThanOrEqual(60);
    // Another person, or another kind of action, has its own count.
    expect((await sharedRateLimit("order:2", w)).ok).toBe(true);
    expect((await sharedRateLimit("pay:1", w)).ok).toBe(true);
  });

  it("many tries at the same instant (as from two server copies) are all counted", async () => {
    const w = { limit: 10, windowMs: 60_000 };
    const results = await Promise.all(Array.from({ length: 25 }, () => sharedRateLimit("review:7", w)));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
  });

  it("starts again once the window has ended", async () => {
    const w = { limit: 1, windowMs: 60_000 };
    await sharedRateLimit("upload:9", w);
    expect((await sharedRateLimit("upload:9", w)).ok).toBe(false);
    await db.execute(
      sql`update rate_limits set reset_at = now() - interval '1 second' where key = 'upload:9'`,
    );
    expect((await sharedRateLimit("upload:9", w)).ok).toBe(true);
  });
});

describe("client address behind the proxy", () => {
  const h = (xff: string) => new Headers({ "x-forwarded-for": xff });
  it("takes the address our own proxy wrote, never one the client typed", () => {
    expect(clientIp(h("6.6.6.6, 1.2.3.4"), 1)).toBe("1.2.3.4");
    expect(clientIp(h("6.6.6.6, 1.2.3.4, 10.0.0.1"), 2)).toBe("1.2.3.4");
    expect(clientIp(h("1.2.3.4"), 3)).toBe("1.2.3.4");
    // X-Real-IP is typed by the caller when the proxy didn't add X-Forwarded-For: not trusted.
    expect(clientIp(new Headers({ "x-real-ip": "5.5.5.5" }), 1)).toBe("unknown");
    expect(clientIp(new Headers({ "x-real-ip": "5.5.5.6", "x-forwarded-for": "1.2.3.4" }), 1)).toBe(
      "1.2.3.4",
    );
    expect(clientIp(new Headers(), 1)).toBe("unknown");
  });
});
