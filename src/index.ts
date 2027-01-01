import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { createBot, showOpenButton } from "./bot/bot";
import { sql } from "./db";
import { env, isProd, telegramOnline } from "./env";
import { alert, alertsOn, errorWords } from "./lib/alerts";
import { startRunner } from "./jobs/runner";
import { log, setErrorListener } from "./lib/logger";
import { attachWebhookBot } from "./routes/telegram";
import { flushSearches } from "./services/find-stats";
import { grantFirstSuperAdmin } from "./services/first-admin";

// Every error line also goes to the alert list (each kind at most once per 15 minutes).
setErrorListener((msg, fields) => {
  void alert(`error:${msg}`, [msg, errorWords(fields.err)].filter(Boolean).join(": "));
});

const app = createApp();
const bot = createBot();

if (env.BOT_MODE === "webhook") {
  if (!env.TELEGRAM_WEBHOOK_SECRET) throw new Error("BOT_MODE=webhook needs TELEGRAM_WEBHOOK_SECRET");
  attachWebhookBot(bot);
} else if (env.BOT_MODE === "polling" && telegramOnline) {
  // Local phone tests only: one process may poll a bot at a time.
  void bot.start({
    allowed_updates: ["message", "callback_query", "my_chat_member", "chat_join_request"],
    drop_pending_updates: false,
  });
  log.info("bot polling for updates");
}

// The Open button in the bot's chat: only by the real server (webhook), so a phone test with
// polling never leaves its temporary address on the button for everyone.
if (env.BOT_MODE === "webhook" && telegramOnline) void showOpenButton(bot.api);

// FIRST_SUPER_ADMIN: tried now, then every minute until it is done or not needed (the person may
// open the Mini App for the first time after this server started).
let firstAdminTimer: NodeJS.Timeout | undefined;
if (env.FIRST_SUPER_ADMIN) {
  const id = env.FIRST_SUPER_ADMIN;
  let waitingLogged = false;
  const tryGrant = async () => {
    try {
      const result = await grantFirstSuperAdmin(id);
      if (result === "no_account") {
        if (!waitingLogged) log.info("FIRST_SUPER_ADMIN: waiting for that person to open the Mini App once");
        waitingLogged = true;
        return;
      }
      clearInterval(firstAdminTimer);
      log.info(
        result === "granted"
          ? "FIRST_SUPER_ADMIN: made super admin; remove the setting now"
          : "FIRST_SUPER_ADMIN: a super admin already exists, nothing done; remove the setting",
      );
    } catch (err) {
      log.error("FIRST_SUPER_ADMIN failed", { err });
    }
  };
  firstAdminTimer = setInterval(() => void tryGrant(), 60_000);
  firstAdminTimer.unref();
  void tryGrant();
}

const stopRunner = env.JOBS_ENABLED ? startRunner(telegramOnline ? bot.api : null) : async () => {};

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "0.0.0.0" }, (info) => {
  log.info(`Yene Store API listening on :${info.port}`, {
    env: env.NODE_ENV,
    bot: env.BOT_MODE,
    online: telegramOnline,
  });
});

// Longer than the load balancer's idle time, so it never sends to a connection just closed here.
const http = server as unknown as {
  keepAliveTimeout: number;
  headersTimeout: number;
  requestTimeout: number;
};
http.keepAliveTimeout = 65_000;
http.headersTimeout = 66_000;
http.requestTimeout = 30_000;

/** Graceful shutdown: stop taking requests, finish the current runner round, close the pool. */
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 25_000);
  force.unref();
  if (env.BOT_MODE === "polling" && bot.isRunning()) await bot.stop();
  clearInterval(firstAdminTimer);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopRunner();
  await flushSearches();
  await sql.end({ timeout: 5 });
  log.info("shutdown complete");
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (err) => log.error("unhandled rejection", { err }));
// After an uncaught error the process state can't be trusted: alert, then stop so the platform
// starts a fresh copy. The 3 seconds let the alert leave.
process.on("uncaughtException", (err) => {
  log.error("crashed (uncaught error), restarting", { err });
  setTimeout(() => process.exit(1), 3000);
});

if (isProd) {
  if (!alertsOn())
    log.warn("alerts are off: set ALERT_CHAT_IDS to get a Telegram message when something breaks");
  if (!env.BACKUP_ENABLED) log.warn("daily backups are off: set BACKUP_ENABLED=true");
  void alert(
    "started",
    "the server started. One start after a deploy is normal; several in a row mean it keeps crashing.",
  );
}
