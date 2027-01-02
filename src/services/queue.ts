import { and, eq, inArray, sql } from "drizzle-orm";
import type { Conn } from "../db";
import { jobs, outbox, users } from "../db/schema";
import { isBoth, langOf, pick, type Lang, type Say } from "../lib/say";

/**
 * Bot messages and timed work are written in the same transaction as the change that causes
 * them, so an order can never be saved without its alert, and an alert never goes out for an
 * order that was rolled back. The job runner sends and runs them afterwards (src/jobs/runner.ts).
 */
export interface OutgoingMessage {
  chatId: number;
  /** Words in both languages (lib/say.ts), or plain text that goes out as it is. */
  text: Say;
  /** Inline keyboard rows: callback buttons or links. */
  buttons?: Array<Array<{ text: Say; callback_data: string } | { text: Say; url: string }>>;
  /** Same key twice → queued once. */
  dedupeKey?: string;
  /** No sound: for news that can wait until morning. */
  silent?: boolean;
}

/** Each person's bot language (lib/say.ts): Amharic if they chose it, otherwise English. */
export async function languagesOf(conn: Conn, chatIds: number[]): Promise<Map<number, Lang>> {
  const ids = [...new Set(chatIds)];
  if (ids.length === 0) return new Map();
  const rows = await conn
    .select({ id: users.id, language: users.language })
    .from(users)
    .where(inArray(users.id, ids));
  const found = new Map(rows.map((r) => [r.id, langOf(r.language)]));
  // A group chat or someone not in users (never signed in) gets English.
  return new Map(ids.map((id) => [id, found.get(id) ?? "en"]));
}

/** The message's words in one language, ready to store. */
export function inLanguage(msg: OutgoingMessage, lang: Lang) {
  return {
    text: pick(msg.text, lang),
    buttons: msg.buttons?.map((row) => row.map((b) => ({ ...b, text: pick(b.text, lang) }))),
  };
}

const needsLanguage = (msg: OutgoingMessage) =>
  isBoth(msg.text) || (msg.buttons ?? []).some((row) => row.some((b) => isBoth(b.text)));

export async function queueMessage(conn: Conn, msg: OutgoingMessage): Promise<void> {
  // Chosen now, in the recipient's language at the time the message is made.
  const lang = needsLanguage(msg) ? ((await languagesOf(conn, [msg.chatId])).get(msg.chatId) ?? "en") : "en";
  const { text, buttons } = inLanguage(msg, lang);
  await conn
    .insert(outbox)
    .values({
      chatId: msg.chatId,
      method: "sendMessage",
      payload: {
        text,
        link_preview_options: { is_disabled: true },
        ...(msg.silent ? { disable_notification: true } : {}),
        ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
      },
      dedupeKey: msg.dedupeKey ?? null,
    })
    .onConflictDoNothing({ target: outbox.dedupeKey });
}

export type JobKind = "order.release_hold" | "order.remind" | "order.auto_cancel" | "review.ask";

export async function scheduleJob(
  conn: Conn,
  job: { kind: JobKind; runAt: Date; payload: Record<string, unknown>; dedupeKey: string },
): Promise<void> {
  await conn
    .insert(jobs)
    .values({ kind: job.kind, runAt: job.runAt, payload: job.payload, dedupeKey: job.dedupeKey })
    .onConflictDoNothing({ target: jobs.dedupeKey });
}

/**
 * Marks pending jobs as done when they no longer apply (e.g. order confirmed). Exact keys, so the
 * unique index on dedupe_key finds them at once.
 */
export async function cancelJobs(conn: Conn, dedupeKeys: string[]): Promise<void> {
  if (dedupeKeys.length === 0) return;
  await conn
    .update(jobs)
    .set({ status: "done", doneAt: sql`now()`, lastError: "not needed" })
    .where(and(eq(jobs.status, "pending"), inArray(jobs.dedupeKey, dedupeKeys)));
}
