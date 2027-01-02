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
import { etbAm, momentBoth } from "../lib/say";
import { YENE_CARD_JPEG } from "../lib/share-card";
import {
  auctionLink,
  groupLink,
  homeLink,
  productLink,
  sharedLink,
  shopLink,
  thingLink,
} from "../lib/start-param";
import { pricedNow } from "./prices";
import { readPublicImage } from "./storage";
import { coverOf, shownThing } from "./things";

export type ShareTarget =
  | { kind: "market" }
  | { kind: "shop"; code: string }
  // sharer: whose link it is, with Share and earn (services/earn.ts).
  | { kind: "product"; code: string; productId: string; sharer?: string }
  /** People buying an item together, and an auction (2 Jan 2027). */
  | { kind: "group"; id: string }
  | { kind: "auction"; id: string }
  | { kind: "thing"; thingId: string };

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
  const [now] = await pricedNow([
    { id: p.id, priceFrom: range.low, priceTo: range.high ?? range.low, wasFrom: null, salePct: null },
  ]);
  return { ...p, low: now!.priceFrom, high: now!.priceTo };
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

/** The JPEG share picture's address: also the web pages' preview picture (routes/short.ts). */
export const shareImageUrl = (kind: "y" | "s" | "p" | "t", id: string, key: string | null) =>
  `${env.PUBLIC_API_URL}/v1/share/img/${kind}/${encodeURIComponent(id)}.jpg?v=${tag(key)}`;

const WORDS = {
  open: { en: "Open", am: "ክፈት" },
  openShop: { en: "Open the shop", am: "ሱቁን ክፈት" },
  openYene: { en: "Open Yene Store", am: "የኔ ስቶርን ክፈት" },
  from: { en: "from", am: "ከ" },
  person: { en: "Sold by a person, not a shop", am: "የሚሸጠው ሱቅ ሳይሆን ሰው ነው" },
  market: {
    en: "Yene Store · Breaking the limits\nShops in Telegram: order, pay on delivery.",
    am: "የኔ ስቶር · ገደቡን መስበር\nሱቆች በቴሌግራም፦ ይዘዙ፣ ሲደርስ ይክፈሉ።",
  },
} as const;

const place = (s: { area: string | null; city: string | null }) =>
  [s.area, s.city].filter(Boolean).join(", ");

/** Only what anyone who has the link sees: no names of the people in it. */
async function groupCard(id: string) {
  const [r] = await db.execute<Record<string, unknown>>(sql`
    select s.code, p.public_id as product, g.people, g.ends_at, g.off_santim as off,
      (select min(price_santim) from variants v where v.product_id = p.id and v.active) as low,
      (select count(*) from group_members m where m.group_id = g.id and m.status <> 'out') as joined
    from groups g join shops s on s.id = g.shop_id join products p on p.id = g.product_id
    where g.public_id = ${id} and g.status = 'open' and g.ends_at > now()`);
  if (!r) return null;
  const alone = Number(r.low);
  return {
    code: String(r.code),
    productId: String(r.product),
    people: Number(r.people),
    joined: Number(r.joined),
    alone,
    price: alone - Number(r.off),
    endsAt: new Date(r.ends_at as string),
  };
}
async function auctionCard(id: string) {
  const [r] = await db.execute<Record<string, unknown>>(sql`
    select s.code, p.public_id as product, a.bids, a.ends_at, coalesce(a.price_santim, a.first_santim) as price
    from auctions a join shops s on s.id = a.shop_id join products p on p.id = a.product_id
    where a.public_id = ${id} and a.status = 'open' and a.ends_at > now()`);
  return r
    ? {
        code: String(r.code),
        productId: String(r.product),
        bids: Number(r.bids),
        price: Number(r.price),
        endsAt: new Date(r.ends_at as string),
      }
    : null;
}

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
    return card(shareImageUrl("y", "home", null), WORDS.market[lang], WORDS.openYene[lang], homeLink(bot));

  if (target.kind === "group" || target.kind === "auction") {
    const am = lang === "am";
    const money = am ? etbAm : formatEtb;
    const x = target.kind === "group" ? await groupCard(target.id) : await auctionCard(target.id);
    const shop = x && (await openShop(x.code));
    const p = shop && (await liveProduct(shop.id, x.productId));
    if (!x || !shop || !p) throw new ApiError(404, "not_found", "Product not found.");
    const ends = momentBoth(x.endsAt)[lang];
    const words =
      "people" in x
        ? am
          ? `አብረን እንግዛ፦ ${p.name}\n${x.people} ሰው ከገዛ እያንዳንዱ ${money(x.price)}፣ በ${money(x.alone)} ፋንታ።\n\nእስካሁን ${x.joined} ከ${x.people}። የሚያበቃው፦ ${ends}`
          : `Buy this with me: ${p.name}\n${money(x.price)} each instead of ${money(x.alone)}, if ${x.people} of us buy.\n\n${x.joined} of ${x.people} so far. It ends ${ends}.`
        : am
          ? `ጨረታ፦ ${p.name}\nአሁን ከፍተኛው፦ ${money(x.price)}\nየሚያበቃው፦ ${ends}`
          : `Auction: ${p.name}\n${x.bids ? "Highest bid" : "First price"}: ${money(x.price)}\nIt ends ${ends}.`;
    const button =
      "people" in x ? (am ? `ተቀላቀል · ${money(x.price)}` : `Join · ${money(x.price)}`) : am ? "ዋጋ ይስጡ" : "Bid";
    return card(
      shareImageUrl("p", p.publicId, (await firstPhoto(shop.id, p.id)) ?? shop.logo),
      words,
      button,
      "people" in x ? groupLink(bot, target.id) : auctionLink(bot, target.id),
    );
  }

  if (target.kind === "thing") {
    const t = await shownThing(target.thingId);
    if (!t) throw new ApiError(404, "not_found", "This isn't for sale any more.");
    return card(
      shareImageUrl("t", t.publicId, await coverOf(t.id)),
      [t.name, formatEtb(t.priceSantim), WORDS.person[lang]].join("\n"),
      WORDS.open[lang],
      thingLink(bot, t.publicId),
    );
  }
  const shop = await openShop(target.code);
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  if (target.kind === "shop") {
    const where = place(shop);
    return card(
      shareImageUrl("s", shop.code, shop.logo),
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
  const link = productLink(bot, shop.code, p.publicId);
  return card(
    shareImageUrl("p", p.publicId, photo ?? shop.logo),
    [p.name, [price, shop.name].filter(Boolean).join(" · ")].join("\n"),
    WORDS.open[lang],
    target.sharer ? sharedLink(link, target.sharer) : link,
  );
}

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

async function toJpeg(input: Buffer, grey: boolean): Promise<Buffer | null> {
  try {
    return await sharp(input, { limitInputPixels: 24_000_000 })
      .rotate()
      .greyscale(grey)
      .resize({ width: 1000, height: 1000, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

/**
 * The JPEG of one stored photo: kept copy, or converted now. Null if it can't be had.
 * `address` is who asks (limited); null is the server itself, for a channel post (channels.ts),
 * which sends the picture itself so it never depends on the shop being open when Telegram looks.
 */
export async function jpegOf(photo: string, address: string | null, grey = false): Promise<Buffer | null> {
  const key = grey ? `grey:${photo}` : photo;
  const hit = kept(key);
  if (hit) return hit;
  const under = converting.get(key);
  if (under) return under;
  if (address !== null && !rateLimit(`share-img:${address}`, { limit: 60, windowMs: 60_000 }).ok) return null;
  const job = oneAtATime(async () => {
    const raw = await readPublicImage(photo);
    return raw ? toJpeg(raw, grey) : null;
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
  if (kind === "t") {
    const t = await shownThing(id);
    const photo = t && (await coverOf(t.id));
    if (photo) keys.push(photo);
  }
  for (const key of keys) {
    const jpeg = await jpegOf(key, address);
    if (jpeg) return { jpeg, own: true };
  }
  return { jpeg: YENE_CARD_JPEG, own: kind === "y" };
}
