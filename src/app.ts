import { sql as dsql } from "drizzle-orm";
import { runnerSecondsAgo } from "./jobs/runner";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { db } from "./db";
import { env } from "./env";
import { isLockConflict } from "./lib/db-errors";
import { ApiError, errorBody } from "./lib/errors";
import { errorIn, fieldsIn, langOf } from "./lib/i18n-errors";
import { log } from "./lib/logger";
import { mountShortLinks } from "./routes/short";
import { telegramWebhook } from "./routes/telegram";
import { v1 } from "./routes/v1";

/**
 * The Yene Store API.
 *
 *   /health              liveness + database check
 *   /v1/session          Telegram initData → API session
 *   /v1/...              Mini App endpoints (buyer and manage), session required
 *   /telegram/webhook    bot updates (production; local development polls instead)
 *   /, /apply, /<shop>, /<shop>/<item>   short links: a preview page that opens the bot
 */
/** A join link's token and a computer's sign-in code are secrets until used: never logged. */
export const logPath = (path: string) => path.replace(/^(\/v1\/(?:(?:staff-)?join|computer)\/)[^/]+/, "$1…");

export function createApp() {
  const app = new Hono();

  app.use("*", requestId());
  app.use("*", async (c, next) => {
    const start = performance.now();
    await next();
    if (c.req.path === "/health") return;
    log.info("request", {
      id: c.get("requestId"),
      method: c.req.method,
      path: logPath(c.req.path),
      status: c.res.status,
      ms: Math.round(performance.now() - start),
    });
  });
  // Share pictures are public and shown on short link pages, which may live on another address
  // (SHORT_LINK_URL). Registered before secureHeaders, so this runs after it and has the last word.
  app.use("/v1/share/img/*", async (c, next) => {
    await next();
    c.res.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  });
  app.use("*", secureHeaders({ crossOriginResourcePolicy: "same-site", xFrameOptions: "DENY" }));
  app.use(
    "/v1/*",
    cors({
      origin: [env.MINIAPP_URL],
      // Accept-Language picks Amharic error messages; named here for WebViews that ask first.
      allowHeaders: ["Content-Type", "Authorization", "Accept-Language"],
      exposeHeaders: ["X-Session-Token"],
      // PATCH: follow settings (new items, discounts, posts, mute).
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      maxAge: 600,
    }),
  );

  // After cors: a "too large" answer must carry the CORS headers, or the app only sees a network error.
  app.use(
    "*",
    bodyLimit({
      maxSize: 64 * 1024,
      onError: (c) =>
        c.json(
          errorBody("bad_request", errorIn(langOf(c.req.header("accept-language")), "Request too large")),
          413,
        ),
    }),
  );
  // Answers carry phones, addresses and private photos: never kept by a browser or a proxy.
  app.use("/v1/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "private, no-store");
  });

  app.get("/health", async (c) => {
    const ago = runnerSecondsAgo();
    const runner = ago === null ? "off" : ago > 120 ? "stale" : "ok";
    try {
      // A database that hangs counts as unreachable after 3 seconds.
      await Promise.race([
        db.execute(dsql`select 1`),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000).unref()),
      ]);
      return c.json({ status: "ok", runner, time: new Date().toISOString() });
    } catch {
      return c.json({ status: "degraded", database: "unreachable" }, 503);
    }
  });

  app.route("/v1", v1);
  app.route("/telegram", telegramWebhook);
  // Last: short links (/apply, /<shop>, /<shop>/<item>) never answer for the paths above.
  mountShortLinks(app);

  app.notFound((c) => c.json(errorBody("not_found", "Not found"), 404));
  app.onError((err, c) => {
    // In the language the app asked for (Accept-Language); English when there is no translation.
    const lang = langOf(c.req.header("accept-language"));
    if (err instanceof ApiError)
      return c.json(errorBody(err.code, errorIn(lang, err.message), fieldsIn(lang, err.fields)), err.status);
    if (err instanceof HTTPException)
      return c.json(errorBody("bad_request", errorIn(lang, err.message || "Bad request")), err.status);
    // Two changes waited for each other and Postgres cancelled this one: nothing was saved.
    if (isLockConflict(err)) {
      log.error("lock conflict", { id: c.get("requestId"), method: c.req.method, path: logPath(c.req.path) });
      return c.json(
        errorBody("conflict", errorIn(lang, "Something changed at the same moment. Please try again.")),
        409,
      );
    }
    log.error("unhandled error", {
      id: c.get("requestId"),
      method: c.req.method,
      path: logPath(c.req.path),
      err,
    });
    return c.json(
      errorBody("internal", errorIn(lang, "Something went wrong on our side. Please try again.")),
      500,
    );
  });

  return app;
}
