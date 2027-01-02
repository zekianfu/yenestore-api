import "./config/load-dotenv";
import { z } from "zod";
import { applyS3Aliases } from "./config/s3-aliases";

// A bucket linked in the AletCloud console arrives as AWS_* variables.
applyS3Aliases();

/**
 * Environment, validated once at startup. A missing or malformed variable stops the process
 * with a readable message instead of failing later in a confusing way.
 */
const bool = (fallback: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(fallback)
    .transform((v) => v === "true");

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const origin = z.url().transform((v) => v.replace(/\/$/, ""));
/** A full URL, or a path on the Mini App's own address (local development through the Vite proxy). */
const urlOrPath = z
  .string()
  .optional()
  .transform((v) => (v ? v.replace(/\/$/, "") : undefined))
  .refine((v) => !v || v.startsWith("/") || URL.canParse(v), "must be a URL or a path starting with /");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /** Public URL of this API (no trailing slash). */
  PUBLIC_API_URL: origin,
  /** Public URL of the Mini App. Also the CORS allow-list. */
  MINIAPP_URL: origin,
  /**
   * Where short links live: <this>/apply, <this>/<shop>, <this>/<shop>/<item>. This server answers
   * them, so the address must point here. Empty = PUBLIC_API_URL; later, for example,
   * https://yenestore.net (old links on the earlier address keep working: same server).
   */
  SHORT_LINK_URL: z.preprocess((v) => (v === "" ? undefined : v), origin.optional()),

  DATABASE_URL: z.url(),
  DATABASE_PREPARED_STATEMENTS: bool("true"),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** verify-full also checks the database's certificate and name (use it when the host's certificate is public). */
  DATABASE_SSL: z.enum(["disable", "require", "prefer", "verify-full"]).default("disable"),

  /** Proxies in front of the API that append to X-Forwarded-For. 0 = ignore the header. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),

  /** The platform bot (@yenestorebot). A token starting with "0:" is an offline placeholder. */
  TELEGRAM_BOT_TOKEN: z.string().min(3),
  TELEGRAM_BOT_USERNAME: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
  TELEGRAM_WEBHOOK_SECRET: optional,
  /** How the bot gets updates: webhook (production), polling (local phone tests) or off. */
  BOT_MODE: z.enum(["webhook", "polling", "off"]).default("off"),

  /**
   * One-time: the Telegram id to make super admin on a fresh database, only while there is no
   * super admin at all (src/services/first-admin.ts). Remove it once that person is in.
   */
  FIRST_SUPER_ADMIN: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .regex(/^[1-9]\d{0,14}$/, "a Telegram id (digits only)")
      .transform(Number)
      .optional(),
  ),

  /** Signs the API's own session tokens. openssl rand -hex 32 */
  SESSION_SECRET: z.string().min(32, "must be at least 32 characters"),

  /** Seconds a Telegram signature stays valid (plan section 9: 1 hour). */
  INIT_DATA_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),

  /**
   * Photo storage: any S3-compatible bucket (AletCloud in production, RustFS locally). Leave
   * S3_BUCKET empty to run without photos: uploads then answer "not set up".
   */
  S3_ENDPOINT: optional,
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: optional,
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  S3_FORCE_PATH_STYLE: bool("true"),
  /** Where buyers' phones read photos from. Defaults to <endpoint>/<bucket>. */
  S3_PUBLIC_URL: urlOrPath,
  /** Where phones send uploads, if not the endpoint itself (local: the Vite proxy path). */
  S3_UPLOAD_URL: urlOrPath,
  /**
   * A second bucket, never public, for application papers (licence, ID, shop photo). Same
   * endpoint and keys. Only platform staff see these, and only through this server.
   */
  S3_PRIVATE_BUCKET: optional,

  /** Runs the job runner (outbox, reminders, auto-cancel, stock holds) inside this process. */
  JOBS_ENABLED: bool("true"),

  /**
   * Telegram ids (comma separated) that get a message when something breaks: serious errors,
   * a crash, failed messages or jobs piling up, a failed backup (R7). Empty = no alerts.
   */
  ALERT_CHAT_IDS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    )
    // A group's id starts with a minus sign.
    .refine(
      (ids) => ids.every((x) => /^-?\d{1,15}$/.test(x)),
      "comma-separated Telegram ids (digits, a group's with -)",
    )
    .transform((ids) => ids.map(Number)),

  /**
   * A daily database backup to the private bucket, folder db-backups/, kept 14 days (R7). Needs
   * pg_dump (in the Docker image) and S3_PRIVATE_BUCKET.
   */
  BACKUP_ENABLED: bool("false"),
  PG_DUMP_PATH: z.string().min(1).default("pg_dump"),
  /**
   * Where photo search gets its model (24 MB, once after each start, only while its switch is on).
   * Any other address must hold the very same file: it is checked (services/photo-model.ts).
   */
  PHOTO_MODEL_URL: z
    .url()
    .default(
      "https://huggingface.co/Xenova/dinov2-small/resolve/c2bb04a51fab207c420665f1946016107bffc701/onnx/model_quantized.onnx",
    ),
});

export type Env = z.infer<typeof schema>;

function load(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  • ${i.path.join(".")}: ${i.message}`);
    console.error(`Invalid environment variables:\n${issues.join("\n")}`);
    process.exit(1);
  }
  const e = parsed.data;
  // Storage is on when a bucket is named. Stray keys without a bucket (left by the platform)
  // leave it off rather than stopping the server.
  const problems: string[] = [];
  // Papers (licences, IDs) must never land in the public photo bucket.
  if (e.S3_PRIVATE_BUCKET && e.S3_PRIVATE_BUCKET === e.S3_BUCKET)
    problems.push("S3_PRIVATE_BUCKET: must be a different bucket from S3_BUCKET");
  // The private bucket (papers, receipts, backups) uses the same storage account as the public one.
  if (e.S3_BUCKET || e.S3_PRIVATE_BUCKET) {
    if (!e.S3_ENDPOINT || !URL.canParse(e.S3_ENDPOINT))
      problems.push("S3_ENDPOINT: must be a URL when a bucket is set");
    if (!e.S3_ACCESS_KEY_ID || !e.S3_SECRET_ACCESS_KEY)
      problems.push("S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY: needed when a bucket is set");
    // Paths only work behind the local Vite proxy; real phones need full addresses.
    if (e.NODE_ENV === "production") {
      for (const [k, v] of [
        ["S3_PUBLIC_URL", e.S3_PUBLIC_URL],
        ["S3_UPLOAD_URL", e.S3_UPLOAD_URL],
      ] as const) {
        if (v && !v.startsWith("https://")) problems.push(`${k}: must be a full https address in production`);
      }
      // Without S3_UPLOAD_URL, phones upload straight to the endpoint, so it must be https too.
      if (!e.S3_UPLOAD_URL && e.S3_ENDPOINT && !e.S3_ENDPOINT.startsWith("https://"))
        problems.push("S3_ENDPOINT: must be https in production when S3_UPLOAD_URL is not set");
    }
  }
  // Without path-style addressing the bucket is in the host name, so the default
  // <endpoint>/<bucket> photo address would be wrong: it must be set by hand.
  if (
    e.S3_BUCKET &&
    !e.S3_FORCE_PATH_STYLE &&
    e.S3_PUBLIC_URL === `${e.S3_ENDPOINT?.replace(/\/+$/, "")}/${e.S3_BUCKET}`
  )
    problems.push("S3_PUBLIC_URL: set it to the bucket's own address when S3_FORCE_PATH_STYLE=false");
  // Short links are answered at the root of this server, so the address can't carry a path.
  if (e.SHORT_LINK_URL && new URL(e.SHORT_LINK_URL).pathname !== "/")
    problems.push("SHORT_LINK_URL: must be an address only, like https://yenestore.net (no path)");
  // The bot only takes updates by webhook with a long secret, so nobody can post fake updates.
  if (e.BOT_MODE === "webhook" && (!e.TELEGRAM_WEBHOOK_SECRET || e.TELEGRAM_WEBHOOK_SECRET.length < 32))
    problems.push("TELEGRAM_WEBHOOK_SECRET: at least 32 random characters when BOT_MODE=webhook");
  // Production never starts with example or placeholder secrets: with either one, anyone could
  // sign in as anyone, staff included.
  if (e.NODE_ENV === "production") {
    if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(e.TELEGRAM_BOT_TOKEN))
      problems.push("TELEGRAM_BOT_TOKEN: must be the real token from @BotFather in production");
    if (!/^[0-9a-f]{64,}$/i.test(e.SESSION_SECRET))
      problems.push(
        "SESSION_SECRET: must be at least 64 hex characters in production (openssl rand -hex 32)",
      );
    if (e.BOT_MODE !== "webhook") problems.push("BOT_MODE: must be webhook in production");
    for (const [k, v] of [
      ["MINIAPP_URL", e.MINIAPP_URL],
      ["PUBLIC_API_URL", e.PUBLIC_API_URL],
      ["SHORT_LINK_URL", e.SHORT_LINK_URL ?? e.PUBLIC_API_URL],
    ] as const) {
      if (!v.startsWith("https://")) problems.push(`${k}: must be https in production`);
    }
    if (e.BACKUP_ENABLED && !e.S3_PRIVATE_BUCKET)
      problems.push("BACKUP_ENABLED: needs S3_PRIVATE_BUCKET, where backups are kept");
    // prefer may fall back to no encryption at all, so production needs require or verify-full.
    if (e.DATABASE_SSL === "disable" || e.DATABASE_SSL === "prefer")
      problems.push("DATABASE_SSL: must be require or verify-full in production");
  }
  if (problems.length) {
    console.error(`Invalid environment variables:\n${problems.map((p) => `  • ${p}`).join("\n")}`);
    process.exit(1);
  }
  return e;
}

export const env = load();
export const isProd = env.NODE_ENV === "production";
/** Offline placeholder token: sessions can be signed locally, nothing is ever sent to Telegram. */
export const telegramOnline = !env.TELEGRAM_BOT_TOKEN.startsWith("0:");
/** The start of every short link (no trailing slash). */
export const shortLinkBase = env.SHORT_LINK_URL ?? env.PUBLIC_API_URL;
/** Photo uploads work only when a bucket is configured. */
export const storageReady = Boolean(env.S3_BUCKET);
