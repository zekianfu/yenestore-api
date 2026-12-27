/**
 * Share cards: sharing Yene Store, a shop or an item sends a card with its picture, name and an
 * Open button, not a bare link (Telegram's prepared message, Bot API 8.0: the Mini App calls
 * Telegram.WebApp.shareMessage with the id made here). Telegram fetches the picture itself and
 * only takes JPEG, so /v1/share/img/… turns the stored photo into a JPEG with sharp.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { Api, GrammyError } from "grammy";
import type { InlineQueryResultPhoto } from "grammy/types";
import { db } from "../db";
import { productPhotos, products, shops, variants } from "../db/schema";
import { env, telegramOnline } from "../env";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { formatEtb } from "../lib/money";
import { rateLimit } from "../lib/rate-limit";
import { YENE_CARD_JPEG } from "../lib/share-card";
import { homeLink, productLink, shopLink } from "../lib/start-param";
import { readPublicImage } from "./storage";

export type ShareTarget =
  { kind: "market" } | { kind: "shop"; code: string } | { kind: "product"; code: string; productId: string };

type Lang = "en" | "am";

/** Only what buyers can already see is ever put on a card: open shops, items on sale. */
async function openShop(code: string) {
  const [s] = await db
    .select({
      id: shops.id,
      code: shops.code,
      name: shops.name,
      logo: shops.logoUrl,
      area: shops.area,
      city: shops.city,
    })
    .from(shops)
    .where(and(eq(shops.code, code), eq(shops.status, "open")));
  return s ?? null;
}

async function liveProduct(shopId: number, publicId: string) {
  const [p] = await db
    .select({ id: products.id, publicId: products.publicId, name: products.name })
    .from(products)
    .where(and(eq(products.shopId, shopId), eq(products.publicId, publicId), eq(products.status, "active")));
  if (!p) return null;
  const [range] = await db
    .select({
      low: sql<number | null>`min(${variants.priceSantim})`.mapWith((v) => (v === null ? null : Number(v))),
      high: sql<number | null>`max(${variants.priceSantim})`.mapWith((v) => (v === null ? null : Number(v))),
    })
    .from(variants)
    .where(and(eq(variants.shopId, shopId), eq(variants.productId, p.id), eq(variants.active, true)));
  // Like the item page: an item with no version on sale isn't shown, so it gets no card.
  if (range?.low == null) return null;
  return { ...p, low: range.low, high: range.high };
}

async function firstPhoto(shopId: number, productId: number) {
  const [ph] = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .where(and(eq(productPhotos.shopId, shopId), eq(productPhotos.productId, productId)))
    .orderBy(asc(productPhotos.sort), asc(productPhotos.id))
    .limit(1);
  return ph?.url ?? null;
}

/** A short tag for the picture's address, so a new photo gets a new address (Telegram keeps old ones). */
const tag = (key: string | null) =>
  createHash("sha256")
    .update(key ?? "yene")
    .digest("hex")
    .slice(0, 10);

const imageUrl = (kind: "y" | "s" | "p", id: string, key: string | null) =>
  `${env.PUBLIC_API_URL}/v1/share/img/${kind}/${encodeURIComponent(id)}.jpg?v=${tag(key)}`;

const WORDS = {
  open: { en: "Open", am: "ክፈት" },
  openShop: { en: "Open the shop", am: "ሱቁን ክፈት" },
  openYene: { en: "Open Yene Store", am: "የኔ ስቶርን ክፈት" },
  from: { en: "from", am: "ከ" },
  market: {
    en: "Yene Store · Breaking the limits\nShops in Telegram: order, pay on delivery.",
    am: "የኔ ስቶር · ገደቡን መስበር\nሱቆች በቴሌግራም፦ ይዘዙ፣ ሲደርስ ይክፈሉ።",
  },
} as const;

const place = (s: { area: string | null; city: string | null }) =>
  [s.area, s.city].filter(Boolean).join(", ");

/** The card for a target, as Telegram's inline photo result. Throws 404 for anything not public. */
export async function shareResult(target: ShareTarget, lang: Lang): Promise<InlineQueryResultPhoto> {
  const bot = env.TELEGRAM_BOT_USERNAME;
  const card = (photoUrl: string, caption: string, button: string, url: string): InlineQueryResultPhoto => ({
    type: "photo",
    id: randomUUID().replace(/-/g, ""),
    photo_url: photoUrl,
    thumbnail_url: photoUrl,
    caption: caption.slice(0, 1024),
    reply_markup: { inline_keyboard: [[{ text: button, url }]] },
  });
  if (target.kind === "market")
    return card(imageUrl("y", "home", null), WORDS.market[lang], WORDS.openYene[lang], homeLink(bot));

  const shop = await openShop(target.code);
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  if (target.kind === "shop") {
    const where = place(shop);
    return card(
      imageUrl("s", shop.code, shop.logo),
      where ? `${shop.name}\n${where}` : shop.name,
      WORDS.openShop[lang],
      shopLink(bot, shop.code),
    );
  }
  const p = await liveProduct(shop.id, target.productId);
  if (!p) throw new ApiError(404, "not_found", "Product not found.");
  const price =
    p.low && p.high && p.low !== p.high
      ? `${WORDS.from[lang]} ${formatEtb(p.low)}`
      : p.low
        ? formatEtb(p.low)
        : "";
  const photo = await firstPhoto(shop.id, p.id);
  return card(
    imageUrl("p", p.publicId, photo ?? shop.logo),
    [p.name, [price, shop.name].filter(Boolean).join(" · ")].join("\n"),
    WORDS.open[lang],
    productLink(bot, shop.code, p.publicId),
  );
}

/**
 * What a short link's page shows in a preview (Telegram, WhatsApp, Facebook) and where it then
 * sends the visitor. Null for anything buyers can't see (a missing, hidden, paused or closed
 * shop; an item not on sale), so the page can't tell those apart from a mistyped link.
 */
export interface LinkPreview {
  title: string;
  description: string;
  image: string;
  /** Telegram's start parameter for the Mini App, checked against the shop code format. */
  startapp: string;
}

export async function linkPreview(code: string, productId?: string): Promise<LinkPreview | null> {
  const shop = await openShop(code);
  if (!shop) return null;
  if (productId === undefined) {
    const where = place(shop);
    return {
      title: shop.name,
      description: where ? `${where} · Yene Store` : "Yene Store",
      image: imageUrl("s", shop.code, shop.logo),
      startapp: shop.code,
    };
  }
  const p = await liveProduct(shop.id, productId);
  if (!p) return null;
  const photo = await firstPhoto(shop.id, p.id);
  const price =
    p.low && p.high && p.low !== p.high ? `from ${formatEtb(p.low)}` : p.low ? formatEtb(p.low) : "";
  return {
    title: p.name,
    description: [price, shop.name].filter(Boolean).join(" · "),
    image: imageUrl("p", p.publicId, photo ?? shop.logo),
    startapp: `${shop.code}_p${p.publicId}`,
  };
}

/** The Yene Store card picture, for the home and sign-up links. */
export const yeneCardImage = () => imageUrl("y", "home", null);

let api: Api | null = null;

/** Saves the card with Telegram for this person to send; the Mini App then opens the share box. */
export async function prepareShare(userId: number, target: ShareTarget, lang: Lang): Promise<{ id: string }> {
  if (!telegramOnline) throw new ApiError(503, "feature_off", "Sharing a card isn't available right now.");
  const result = await shareResult(target, lang);
  api ??= new Api(env.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 15 });
  try {
    const prepared = await api.savePreparedInlineMessage(userId, result, {
      allow_user_chats: true,
      allow_bot_chats: true,
      allow_group_chats: true,
      allow_channel_chats: true,
    });
    return { id: prepared.id };
  } catch (err) {
    // Only Telegram's own reason is logged (never the request, which carries the bot key).
    log.warn("share card not saved", {
      reason: err instanceof GrammyError ? `${err.error_code} ${err.description}` : (err as Error)?.name,
    });
    throw new ApiError(503, "feature_off", "Sharing a card isn't available right now.");
  }
}

// ── The picture Telegram fetches ─────────────────────────────

/**
 * Converting a photo is the costly part, and anyone can ask for these pictures, so:
 * each stored photo is converted once and kept (a storage key is never reused, so a kept copy
 * never goes stale), at most two conversions run at a time, and one address can start at most
 * 60 conversions a minute. Telegram fetches a picture once per send and keeps its own copy.
 */
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const cache = new Map<string, Buffer>();
let cacheBytes = 0;

function keep(key: string, jpeg: Buffer) {
  const old = cache.get(key);
  if (old) {
    cache.delete(key);
    cacheBytes -= old.length;
  }
  cache.set(key, jpeg);
  cacheBytes += jpeg.length;
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_MAX_BYTES) break;
    cache.delete(k);
    cacheBytes -= v.length;
  }
}

function kept(key: string) {
  const jpeg = cache.get(key);
  if (jpeg) {
    // Most recently used goes to the end, so the least used is dropped first.
    cache.delete(key);
    cache.set(key, jpeg);
  }
  return jpeg ?? null;
}

/** For tests. */
export function clearShareImageCache() {
  cache.clear();
  cacheBytes = 0;
}

/** For tests. */
export function shareImageCacheBytes() {
  return cacheBytes;
}

const MAX_RUNNING = 2;
const MAX_WAITING = 20;
let running = 0;
const waiting: (() => void)[] = [];

/**
 * At most two conversions at once. A finishing one hands its turn straight to the next in line
 * (so a newcomer can't slip in between), and when the line is full the picture isn't converted.
 */
async function oneAtATime<T>(work: () => Promise<T>): Promise<T | null> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) return null;
    await new Promise<void>((go) => waiting.push(go));
  } else running++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Conversions under way, so two fetches of one photo at once share a single conversion. */
const converting = new Map<string, Promise<Buffer | null>>();

async function toJpeg(input: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(input, { limitInputPixels: 24_000_000 })
      .rotate()
      .resize({ width: 1000, height: 1000, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

/** The JPEG of one stored photo: kept copy, or converted now. Null if it can't be had. */
async function jpegOf(key: string, address: string): Promise<Buffer | null> {
  const hit = kept(key);
  if (hit) return hit;
  const under = converting.get(key);
  if (under) return under;
  if (!rateLimit(`share-img:${address}`, { limit: 60, windowMs: 60_000 }).ok) return null;
  const job = oneAtATime(async () => {
    const raw = await readPublicImage(key);
    return raw ? toJpeg(raw) : null;
  })
    .then((jpeg) => {
      if (jpeg) keep(key, jpeg);
      return jpeg;
    })
    .finally(() => converting.delete(key));
  converting.set(key, job);
  return job;
}

/**
 * The JPEG for a card: an item's first photo (else its shop's logo), a shop's logo, or the
 * Yene Store card. Anything hidden, closed or missing gets the Yene Store card, never a 404,
 * so a card already sent still shows a picture. `own` says whether it's the real picture.
 */
export async function shareImage(
  kind: string,
  id: string,
  address: string,
): Promise<{ jpeg: Buffer; own: boolean }> {
  const keys: string[] = [];
  if (kind === "s") {
    const logo = (await openShop(id))?.logo;
    if (logo) keys.push(logo);
  } else if (kind === "p" && /^[A-Za-z0-9]{6}$/.test(id)) {
    const [row] = await db
      .select({ shopId: products.shopId, productId: products.id, logo: shops.logoUrl })
      .from(products)
      .innerJoin(shops, eq(shops.id, products.shopId))
      .where(
        and(
          eq(products.publicId, id),
          eq(products.status, "active"),
          eq(shops.status, "open"),
          sql`exists (select 1 from ${variants} where ${variants.productId} = ${products.id} and ${variants.active})`,
        ),
      );
    if (row) {
      const photo = await firstPhoto(row.shopId, row.productId);
      if (photo) keys.push(photo);
      if (row.logo) keys.push(row.logo);
    }
  }
  for (const key of keys) {
    const jpeg = await jpegOf(key, address);
    if (jpeg) return { jpeg, own: true };
  }
  return { jpeg: YENE_CARD_JPEG, own: kind === "y" };
}
