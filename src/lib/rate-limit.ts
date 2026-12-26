import { sql } from "drizzle-orm";
import { db } from "../db";

/**
 * Two kinds of limit (R6, several server copies):
 * - `rateLimit`: in this copy's memory. For the very frequent checks (every request, sign-in,
 *   app error reports): fast, and with N copies at most N times looser, which is fine for them.
 * - `sharedRateLimit`: in the database, the same count on every copy. For the few actions that
 *   matter (orders, payments, reviews, uploads, reports, join links), where looser isn't fine.
 */
interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();
const MAX_BUCKETS = 50_000;

export function rateLimit(
  key: string,
  { limit, windowMs }: { limit: number; windowMs: number },
): { ok: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  // A flood of new addresses can't grow memory without end: sweep now, and if still too many,
  // drop the oldest windows (a little leniency under attack beats running out of memory).
  if (buckets.size > MAX_BUCKETS) {
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    for (const k of buckets.keys()) {
      if (buckets.size <= MAX_BUCKETS * 0.8) break;
      buckets.delete(k);
    }
    lastSweep = now;
  }
  if (now - lastSweep > 60_000) {
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    lastSweep = now;
  }
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSeconds: 0 };
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    return { ok: false, retryAfterSeconds: Math.ceil((bucket.resetAt - now) / 1000) };
  }
  return { ok: true, retryAfterSeconds: 0 };
}

/**
 * Client IP behind `hops` trusted proxies. Each proxy appends the address it received the
 * request from, so the entry `hops` places from the right was written by our outermost
 * proxy and can't be forged. Entries further left come from the client and are ignored.
 */
export function clientIp(headers: Headers, hops = 1): string {
  const chain = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (hops > 0) {
    // Behind our proxy X-Forwarded-For is always there. Without it the request didn't come
    // through the proxy, and any other header (X-Real-IP) is whatever the caller typed: trusting
    // it would let them pick a new "address" for every try and never meet a limit.
    return chain.length > 0 ? chain[Math.max(0, chain.length - hops)]! : "unknown";
  }
  // No proxy in front (local runs): nothing to read but what the caller says.
  return headers.get("x-real-ip") || "unknown";
}

/**
 * The same fixed window, counted in the database so every server copy shares it. One row per key;
 * the row is locked for the moment of the update, so two copies counting at once both count.
 */
export async function sharedRateLimit(
  key: string,
  { limit, windowMs }: { limit: number; windowMs: number },
): Promise<{ ok: boolean; retryAfterSeconds: number }> {
  const [row] = await db.execute<{ hits: number; wait: number }>(sql`
    insert into rate_limits (key, hits, reset_at)
    values (${key}, 1, now() + make_interval(secs => ${windowMs / 1000}))
    on conflict (key) do update set
      hits = case when rate_limits.reset_at <= now() then 1 else rate_limits.hits + 1 end,
      reset_at = case when rate_limits.reset_at <= now() then excluded.reset_at else rate_limits.reset_at end
    returning hits, greatest(ceil(extract(epoch from reset_at - now())), 1)::int as wait`);
  const hits = Number(row!.hits);
  return hits > limit
    ? { ok: false, retryAfterSeconds: Number(row!.wait) }
    : { ok: true, retryAfterSeconds: 0 };
}
