import { timingSafeEqual } from "node:crypto";
import { webhookCallback, type Bot } from "grammy";
import { Hono } from "hono";
import { env } from "../env";
import { errorBody } from "../lib/errors";

/**
 * POST /telegram/webhook. Telegram sends the secret we gave it in setWebhook back in
 * X-Telegram-Bot-Api-Secret-Token; anything without it is refused before the bot sees it.
 */
export const telegramWebhook = new Hono();
let handler: ((req: Request) => Promise<Response>) | null = null;

export function attachWebhookBot(bot: Bot) {
  handler = webhookCallback(bot, "std/http", { secretToken: env.TELEGRAM_WEBHOOK_SECRET });
}

telegramWebhook.post("/webhook", async (c) => {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  const got = c.req.header("x-telegram-bot-api-secret-token") ?? "";
  const ok =
    Boolean(secret) &&
    got.length === secret!.length &&
    timingSafeEqual(Buffer.from(got), Buffer.from(secret!));
  if (!ok || !handler) return c.json(errorBody("unauthorized", "Not available"), 401);
  return handler(c.req.raw);
});
