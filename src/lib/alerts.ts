/**
 * Telegram alerts to the people in ALERT_CHAT_IDS when something breaks (R7).
 *
 * Sent straight to Telegram, not through the outbox, so an alert still goes out when the
 * database is the thing that broke. The same kind of alert goes at most once per window; the
 * next one says how many were held back. Only short words go out: never a stack, a phone number
 * or anything a buyer typed.
 */
import { env, telegramOnline } from "../env";
import { cutText } from "./text";
import { log, safeMessage } from "./logger";

const DEFAULT_WINDOW_MS = 15 * 60_000;
const last = new Map<string, { at: number; held: number }>();

export function alertsOn(): boolean {
  return telegramOnline && env.ALERT_CHAT_IDS.length > 0;
}

/** For tests: forget what was sent. */
export function resetAlerts() {
  last.clear();
}

export async function alert(
  kind: string,
  text: string,
  opts: { windowMs?: number; now?: number } = {},
): Promise<boolean> {
  if (!alertsOn()) return false;
  const now = opts.now ?? Date.now();
  const seen = last.get(kind);
  if (seen && now - seen.at < (opts.windowMs ?? DEFAULT_WINDOW_MS)) {
    seen.held += 1;
    return false;
  }
  const held = seen?.held ?? 0;
  last.set(kind, { at: now, held: 0 });
  const body =
    cutText(`⚠️ Yene Store: ${text}`, 900) + (held ? `\n(${held} more like this in the last while)` : "");
  // An alert Telegram refused (wrong chat id, bot not started there) is written to the log, so a
  // broken alert list is seen instead of staying silent. The log line names only the status.
  const results = await Promise.all(
    env.ALERT_CHAT_IDS.map((chatId) =>
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: body, link_preview_options: { is_disabled: true } }),
        signal: AbortSignal.timeout(10_000),
      }).then(
        (res) => res.status,
        () => 0,
      ),
    ),
  );
  const failed = results.filter((s) => s !== 200);
  if (failed.length) log.warn("alert not delivered", { kind, failed: failed.length, statuses: failed });
  return true;
}

/**
 * The short, safe part of an error: its name and first line, nothing else. For an error with a
 * cause (a failed database query wraps the real reason, such as "connection refused"), the
 * innermost cause is the one that says what went wrong.
 */
export function errorWords(err: unknown): string {
  let e = err;
  for (let i = 0; i < 3 && e instanceof Error && e.cause instanceof Error; i++) e = e.cause;
  if (e instanceof Error) {
    const code = "severity" in e && "code" in e ? ` ${String(e.code)}` : "";
    return `${e.name}${code}: ${safeMessage(e).split("\n")[0]!.slice(0, 200)}`;
  }
  if (typeof err === "string") return err.split("\n")[0]!.slice(0, 200);
  return "";
}
