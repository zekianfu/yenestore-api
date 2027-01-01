/**
 * Points the bot at this server's webhook (run once per deploy address):
 *   npx tsx scripts/set-webhook.ts          sets it
 *   npx tsx scripts/set-webhook.ts --check  only shows what Telegram has now
 * Uses PUBLIC_API_URL, TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from the environment.
 * Prints addresses and counts only, never the token or the secret.
 */
import "../src/config/load-dotenv";
import { Api } from "grammy";
import { env } from "../src/env";

async function main() {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  const api = new Api(env.TELEGRAM_BOT_TOKEN);
  if (!process.argv.includes("--check")) {
    if (!env.PUBLIC_API_URL?.startsWith("https://")) throw new Error("PUBLIC_API_URL must be https");
    if (!env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_WEBHOOK_SECRET.length < 32)
      throw new Error("TELEGRAM_WEBHOOK_SECRET must be at least 32 characters");
    await api.setWebhook(`${env.PUBLIC_API_URL.replace(/\/$/, "")}/telegram/webhook`, {
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query", "my_chat_member", "chat_join_request"],
      drop_pending_updates: false,
      max_connections: 40,
    });
  }
  const info = await api.getWebhookInfo();
  console.log({
    url: info.url || "(none)",
    pending: info.pending_update_count,
    lastError: info.last_error_message ?? null,
    allowed: info.allowed_updates ?? null,
  });
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
