/**
 * A photo someone sent the bot, fetched from Telegram and made like the shops' own photos.
 *
 * The address Telegram gives has the bot's key in it. It is built, used and forgotten in
 * `fetchFile`, and no error from there is passed on or logged as it came.
 */
import type { Api } from "grammy";
import sharp from "sharp";
import { env } from "../env";
import { log } from "../lib/logger";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 24_000_000;
const TIMEOUT_MS = 20_000;
const LONG_SIDE = 1600;

/** The file's bytes, or null when Telegram doesn't have it (any more) or it is too big. */
async function fetchFile(api: Api, fileId: string): Promise<Buffer | null> {
  const file = await api.getFile(fileId);
  const path = file.file_path;
  if (!path || !/^[\w.-]+(\/[\w.-]+)*$/.test(path) || path.includes("..")) return null;
  if ((file.file_size ?? 0) > MAX_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let status: number;
  try {
    const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    status = res.status;
    if (res.ok && res.body)
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_BYTES) return null;
        chunks.push(chunk);
      }
  } catch {
    throw new Error("photo not fetched from Telegram");
  }
  if (status === 404 || status === 400) return null;
  if (status !== 200) throw new Error(`photo not fetched from Telegram: ${status}`);
  return Buffer.concat(chunks);
}

/**
 * The picture itself, drawn again: turned the right way, at most 1600 wide or high, and without
 * where and when it was taken. Null when it isn't a photo, whatever its name says.
 */
export async function cleanPhoto(bytes: Buffer): Promise<Buffer | null> {
  try {
    const { format } = await sharp(bytes, { limitInputPixels: MAX_PIXELS }).metadata();
    if (format !== "jpeg" && format !== "png" && format !== "webp") return null;
    return await sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: "error" })
      .rotate()
      .resize({ width: LONG_SIDE, height: LONG_SIDE, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    return null;
  }
}

/**
 * Null when it can't be had at all: too big, gone, or not a photo. When Telegram doesn't answer,
 * also after two more tries, it throws, so whoever asks can try again later.
 */
export async function photoFromTelegram(api: Api, fileId: string, wait = 1000): Promise<Buffer | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const bytes = await fetchFile(api, fileId);
      return bytes && (await cleanPhoto(bytes));
    } catch (err) {
      // "file is too big", "wrong file_id": asking again changes nothing.
      const code = (err as { error_code?: number }).error_code;
      if (code === 400 || attempt === 3) {
        log.warn("photo of a message not read", { code: code ?? null, attempt });
        // Without its cause: an address of Telegram's has the bot's key in it, and causes are logged.
        // eslint-disable-next-line preserve-caught-error
        if (code !== 400) throw new Error("photo not fetched from Telegram");
        return null;
      }
      const after = (err as { parameters?: { retry_after?: number } }).parameters?.retry_after;
      await new Promise((r) => setTimeout(r, after ? Math.min(after, 30) * 1000 : wait * attempt));
    }
  }
}
