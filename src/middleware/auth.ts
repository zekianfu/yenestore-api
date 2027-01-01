import { createMiddleware } from "hono/factory";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { rateLimit } from "../lib/rate-limit";
import { issueSession, readSession, shouldRenew, type SessionClaims } from "../lib/session";
import { checkComputer } from "../services/computer";
import { getUser, type User } from "../services/users";

export type AuthEnv = { Variables: { session: SessionClaims; user: User } };

/**
 * Every /v1 request except POST /v1/session carries `Authorization: Bearer <session token>`.
 * The user row is read on every request (blocks and roles are never cached in the token).
 * A session close to expiry is renewed through the `X-Session-Token` response header.
 */
export const requireSession = createMiddleware<AuthEnv>(async (c, next) => {
  const [scheme, token] = (c.req.header("authorization") ?? "").split(" ");
  const claims = scheme === "Bearer" && token ? readSession(token, env.SESSION_SECRET) : null;
  if (!claims) throw new ApiError(401, "unauthorized", "Your session ended. Close and reopen the shop.");

  const limited = rateLimit(`u:${claims.uid}`, { limit: 120, windowMs: 60_000 });
  if (!limited.ok) {
    c.header("Retry-After", String(limited.retryAfterSeconds));
    throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.");
  }

  if (claims.pc !== undefined) await checkComputer(claims, c.req.method, c.req.path);
  const user = await getUser(claims.uid);
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Close and reopen the shop.");

  if (shouldRenew(claims)) {
    c.header("X-Session-Token", issueSession(claims, env.SESSION_SECRET).token);
  }
  c.set("session", claims);
  c.set("user", user);
  await next();
});
