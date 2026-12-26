import { createHmac, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";

/**
 * Validates Telegram Mini App `initData` on the server.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *
 *   secret_key = HMAC_SHA256(key="WebAppData", message=bot_token)
 *   hash       = hex(HMAC_SHA256(key=secret_key, message=data_check_string))
 *
 * where data_check_string is every field except `hash`, sorted by key, joined as "key=value" with "\n".
 * Without this check anyone could impersonate any Telegram user.
 *
 * Telegram also signs every initData with its own Ed25519 key, over
 * "<bot_id>:WebAppData\n" + every field except `hash` and `signature`, sorted the same way:
 * https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
 * Data passing either check is genuine. The second one is used when the first fails, which was
 * seen on a real phone on 25 Dec 2026 (fresh data, signed for this bot, hash not matching).
 */

/** Telegram's public key for production Mini Apps (from the page above). */
const TELEGRAM_PUBLIC_KEY_HEX = "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function ed25519PublicKey(rawHex: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawHex, "hex")]),
    format: "der",
    type: "spki",
  });
}
let telegramKey: KeyObject | null = null;

/** True when Telegram's Ed25519 `signature` fits these fields for this bot. */
function telegramSigned(params: URLSearchParams, botId: string, key: KeyObject): boolean {
  const signature = params.get("signature");
  if (!signature || !/^\d+$/.test(botId)) return false;
  const fields = [...params.entries()]
    .filter(([k]) => k !== "hash" && k !== "signature")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  try {
    return verify(
      null,
      Buffer.from(`${botId}:WebAppData\n${fields}`),
      key,
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export interface TelegramUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  is_premium?: boolean;
  allows_write_to_pm?: boolean;
}

export interface VerifiedInitData {
  user: TelegramUser;
  authDate: Date;
  queryId?: string;
  startParam?: string;
  /** Which check passed: the bot-token hash, or only Telegram's own Ed25519 signature. */
  via: "hash" | "signature";
}

export class InitDataError extends Error {
  constructor(
    message: string,
    readonly code: "missing" | "malformed" | "bad_signature" | "expired" | "no_user",
  ) {
    super(message);
    this.name = "InitDataError";
  }
}

export function verifyInitData(
  raw: string,
  botToken: string,
  options: { maxAgeSeconds?: number; now?: Date; telegramKey?: KeyObject } = {},
): VerifiedInitData {
  const { maxAgeSeconds = 24 * 60 * 60, now = new Date() } = options;
  if (!raw) throw new InitDataError("initData is empty", "missing");

  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new InitDataError("hash missing", "malformed");

  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secretKey).update(dataCheckString).digest();
  const received = Buffer.from(hash, "hex");
  const hashOk = received.length === expected.length && timingSafeEqual(received, expected);
  if (!hashOk) {
    const key = options.telegramKey ?? (telegramKey ??= ed25519PublicKey(TELEGRAM_PUBLIC_KEY_HEX));
    const botId = botToken.split(":")[0] ?? "";
    if (!telegramSigned(params, botId, key)) throw new InitDataError("Signature mismatch", "bad_signature");
  }

  const authDateSeconds = Number(params.get("auth_date"));
  if (!Number.isFinite(authDateSeconds) || authDateSeconds <= 0) {
    throw new InitDataError("auth_date missing", "malformed");
  }
  const ageSeconds = now.getTime() / 1000 - authDateSeconds;
  if (maxAgeSeconds > 0 && ageSeconds > maxAgeSeconds) {
    throw new InitDataError("initData expired", "expired");
  }

  const userRaw = params.get("user");
  if (!userRaw) throw new InitDataError("user missing", "no_user");
  let user: TelegramUser;
  try {
    user = JSON.parse(userRaw) as TelegramUser;
  } catch {
    throw new InitDataError("user is not valid JSON", "malformed");
  }
  if (typeof user.id !== "number") throw new InitDataError("user.id missing", "no_user");

  return {
    user,
    authDate: new Date(authDateSeconds * 1000),
    queryId: params.get("query_id") ?? undefined,
    startParam: params.get("start_param") ?? undefined,
    via: hashOk ? "hash" : "signature",
  };
}

/** Builds a correctly signed initData string. Used by tests and the local dev simulator only. */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}
