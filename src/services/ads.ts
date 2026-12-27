/**
 * Ads (approved design 25 Dec, design-renders-2026-12-25/ads.png).
 *
 * Three paid places, on the Yene Store pages only (never inside a shop):
 *   banner   the home banner, up to `slots` (3) at a time, swiping
 *   search   the top product result for words the shop chose, one shop per word, and only
 *            when the product really matches the search
 *   listing  one card among the first new listings
 * Every ad is marked "Ad". A shop pays like the plan (Telebirr or bank, then the receipt: a
 * payments row of kind 'ad') and its ad runs only after Yene Store staff approve it. Staff can
 * also run Yene Store's own banner or another company's, free or for an agreed price.
 */
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  adSeen,
  adTaps,
  ads,
  auditLog,
  featureSwitches,
  payments,
  platformSettings,
  platformStaff,
  products,
  shopMembers,
  shops,
  users,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { formatEtb } from "../lib/money";
import { both, etbAm, lengthBoth, momentBoth, type Both } from "../lib/say";
import { adminAdLink, manageAdsLink } from "../lib/start-param";
import { normalizeSearch } from "../lib/text";
import {
  DUPLICATE,
  cleanReference,
  getBilling,
  payMethods,
  refuseOwnPayment,
  type PayMethod,
} from "./billing";
import { queueMessage } from "./queue";
import { reviewerName } from "./reviews";
import { keyBelongsTo, mediaUrl, objectExists, paperExists, receiptBelongsTo } from "./storage";
import { ADS_HIDDEN_KEY, isOn, requireOn } from "./switches";

export const AD_PLACES = ["banner", "search", "listing"] as const;
export type AdPlace = (typeof AD_PLACES)[number];
/** The lengths every place offered before lengths were set per place (25 Dec ads). */
export const AD_DAYS = [3, 7, 14, 30] as const;

// ── Prices and places (super admin) ──────────────────────────

/** One length shops can buy for a place, and its price. Off: not sold now (bought ads keep it). */
export interface AdLength {
  minutes: number;
  priceSantim: number;
  on: boolean;
}

export interface AdSettings {
  banner: { slots: number; lengths: AdLength[] };
  search: { lengths: AdLength[] };
  listing: { every: number; lengths: AdLength[] };
  /** How long each home banner shows before the next slides in, and the pause after a touch. */
  bannerEverySeconds: number;
  bannerHoldSeconds: number;
  /** How far ahead an owner may choose the start. */
  aheadDays: number;
}
const KEY = "ads";
export const MIN_AD_MINUTES = 15;
export const MAX_AD_MINUTES = 90 * 1440;
const MAX_LENGTHS = 12;
const MAX_SANTIM = 10_000_000_00; // 10 million birr: far above any real price.
const int = (v: unknown, min: number, max: number, fallback: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : fallback;

/** What `days` cost at a price per 7 days, in whole birr (how prices were set before lengths). */
export function adPrice(per7Santim: number, days: number): number {
  return Math.round((per7Santim * days) / 7 / 100) * 100;
}

/** Today's 3, 7, 14 and 30 days at the old price per 7 days: what a place starts with. */
function fromPer7(per7Santim: number): AdLength[] {
  return AD_DAYS.map((d) => ({ minutes: d * 1440, priceSantim: adPrice(per7Santim, d), on: per7Santim > 0 }));
}

function parseLengths(raw: unknown, per7: unknown): AdLength[] {
  if (!Array.isArray(raw)) return fromPer7(int(per7, 0, MAX_SANTIM, 0));
  const out: AdLength[] = [];
  for (const l of raw as Record<string, unknown>[]) {
    const minutes = int(l?.minutes, MIN_AD_MINUTES, MAX_AD_MINUTES, -1);
    const priceSantim = int(l?.priceSantim, 0, MAX_SANTIM, -1);
    if (minutes < 0 || priceSantim < 0 || out.some((o) => o.minutes === minutes)) continue;
    out.push({ minutes, priceSantim, on: l?.on === true && priceSantim > 0 });
  }
  return out.sort((a, b) => a.minutes - b.minutes).slice(0, MAX_LENGTHS);
}

export const AD_DEFAULTS: AdSettings = {
  banner: { slots: 3, lengths: fromPer7(0) },
  search: { lengths: fromPer7(0) },
  listing: { every: 6, lengths: fromPer7(0) },
  bannerEverySeconds: 4,
  bannerHoldSeconds: 8,
  aheadDays: 30,
};

function parse(raw: unknown): AdSettings {
  const v = (raw ?? {}) as Record<string, Record<string, unknown> | undefined> & Record<string, unknown>;
  return {
    banner: {
      slots: int(v.banner?.slots, 1, 5, 3),
      lengths: parseLengths(v.banner?.lengths, v.banner?.per7Santim),
    },
    search: { lengths: parseLengths(v.search?.lengths, v.search?.per7Santim) },
    listing: {
      every: int(v.listing?.every, 3, 20, 6),
      lengths: parseLengths(v.listing?.lengths, v.listing?.per7Santim),
    },
    bannerEverySeconds: int(v.bannerEverySeconds, 2, 15, 4),
    bannerHoldSeconds: int(v.bannerHoldSeconds, 2, 30, 8),
    aheadDays: int(v.aheadDays, 1, 90, 30),
  };
}

export async function getAdSettings(conn: Conn = db): Promise<AdSettings> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  return parse(row?.value);
}

/** The price of a length shops can buy now, or null if it isn't offered. */
export function lengthPrice(s: AdSettings, place: AdPlace, minutes: number): number | null {
  const l = s[place].lengths.find((x) => x.minutes === minutes);
  return l && l.on && l.priceSantim > 0 ? l.priceSantim : null;
}

export interface AdSettingsPatch {
  banner?: { slots?: number; lengths?: AdLength[] };
  search?: { lengths?: AdLength[] };
  listing?: { every?: number; lengths?: AdLength[] };
  bannerEverySeconds?: number;
  bannerHoldSeconds?: number;
  aheadDays?: number;
}

/** A place's new lengths, checked: 15 minutes to 90 days, each once, prices in whole birr. */
function checkLengths(raw: AdLength[] | undefined, before: AdLength[]): AdLength[] {
  if (raw === undefined) return before;
  if (raw.length > MAX_LENGTHS)
    throw new ApiError(422, "validation_failed", `Offer at most ${MAX_LENGTHS} lengths for a place.`, {
      lengths: "Invalid",
    });
  const out: AdLength[] = [];
  for (const l of raw) {
    if (!Number.isInteger(l.minutes) || l.minutes < MIN_AD_MINUTES || l.minutes > MAX_AD_MINUTES)
      throw new ApiError(422, "validation_failed", "Choose a length from 15 minutes to 90 days.", {
        lengths: "Invalid",
      });
    if (out.some((o) => o.minutes === l.minutes))
      throw new ApiError(422, "validation_failed", "Each length can be offered once.", {
        lengths: "Invalid",
      });
    if (
      !Number.isInteger(l.priceSantim) ||
      l.priceSantim < 0 ||
      l.priceSantim > MAX_SANTIM ||
      l.priceSantim % 100 !== 0
    )
      throw new ApiError(422, "validation_failed", "Type the price in whole birr.", { price: "Invalid" });
    if (l.on && l.priceSantim === 0)
      throw new ApiError(422, "validation_failed", "A length shops can buy needs a price.", {
        price: "Invalid",
      });
    out.push({ minutes: l.minutes, priceSantim: l.priceSantim, on: l.on === true });
  }
  return out.sort((a, b) => a.minutes - b.minutes);
}

/** Super admin only (checked by the route). Prices are whole birr. */
export async function setAdSettings(actorId: number, patch: AdSettingsPatch) {
  return db.transaction(async (tx) => {
    // Shared ads-view lock first, as approvals take it, then the place lock they take next, so a
    // change of places can't cross an approval (and the locks are always taken in one order).
    await lockAdsView(tx);
    await lockPlace(tx, "banner");
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: AD_DEFAULTS, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    const [row] = await tx.select().from(platformSettings).where(eq(platformSettings.key, KEY)).for("update");
    const before = parse(row?.value);
    const range = (
      v: number | undefined,
      min: number,
      max: number,
      was: number,
      msg: string,
      field: string,
    ) => {
      if (v === undefined) return was;
      if (!Number.isInteger(v) || v < min || v > max)
        throw new ApiError(422, "validation_failed", msg, { [field]: "Invalid" });
      return v;
    };
    const next: AdSettings = {
      banner: {
        slots: range(
          patch.banner?.slots,
          1,
          5,
          before.banner.slots,
          "Choose 1 to 5 banners at a time.",
          "slots",
        ),
        lengths: checkLengths(patch.banner?.lengths, before.banner.lengths),
      },
      search: { lengths: checkLengths(patch.search?.lengths, before.search.lengths) },
      listing: {
        every: range(
          patch.listing?.every,
          3,
          20,
          before.listing.every,
          "Choose one ad in 3 to 20 cards.",
          "every",
        ),
        lengths: checkLengths(patch.listing?.lengths, before.listing.lengths),
      },
      bannerEverySeconds: range(
        patch.bannerEverySeconds,
        2,
        15,
        before.bannerEverySeconds,
        "Choose 2 to 15 seconds.",
        "bannerEverySeconds",
      ),
      bannerHoldSeconds: range(
        patch.bannerHoldSeconds,
        2,
        30,
        before.bannerHoldSeconds,
        "Choose 2 to 30 seconds.",
        "bannerHoldSeconds",
      ),
      aheadDays: range(patch.aheadDays, 1, 90, before.aheadDays, "Choose 1 to 90 days ahead.", "aheadDays"),
    };
    if (next.banner.slots !== before.banner.slots)
      await requireShowing(tx, "Ads are switched off now. Change the banner places when ads are back on.");
    if (next.banner.slots < before.banner.slots) {
      // Banners already approved (running or booked to start) must still fit at every moment.
      const busy = await busiest(tx, "banner", new Date(), FAR_FUTURE, 0);
      if (busy.most > next.banner.slots)
        throw new ApiError(
          409,
          "conflict",
          `${busy.most} banners are running or booked at the same time. Lower the places when some of them have ended.`,
          { slots: "Invalid" },
        );
    }
    await tx
      .update(platformSettings)
      .set({ value: next, updatedBy: actorId, updatedAt: sql`now()` })
      .where(eq(platformSettings.key, KEY));
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.ads_settings",
      target: "ads",
      data: { before, after: next },
    });
    return next;
  });
}

// ── Words for the top of search ──────────────────────────────

/** "iPhone, Apple  iphone" → ["iphone", "apple"]: 1 to 5 words, each 2 to 30 letters. */
export function cleanWords(raw: string[] | string): string[] {
  const all = (Array.isArray(raw) ? raw.join(" ") : raw).split(/[\s,،፣]+/u);
  const out: string[] = [];
  for (const w of all) {
    const n = normalizeSearch(w);
    if (!n) continue;
    if (n.length < 2 || n.length > 30 || !/^[\p{L}\p{N}-]+$/u.test(n))
      throw new ApiError(422, "validation_failed", "Use words of 2 to 30 letters or numbers.", {
        words: "Invalid",
      });
    if (!out.includes(n)) out.push(n);
  }
  if (out.length === 0 || out.length > 5)
    throw new ApiError(422, "validation_failed", "Choose 1 to 5 words people search for.", {
      words: "Invalid",
    });
  return out;
}

// ── Places and words that are taken ──────────────────────────

const live = () => and(eq(ads.status, "approved"), lte(ads.startsAt, sql`now()`), gt(ads.endsAt, sql`now()`));
const FAR_FUTURE = new Date("9999-12-31T00:00:00Z");

/**
 * The most approved ads of a place running at the same moment between `from` and `to`, the
 * first moment that many run, and who they are (for "taken by …").
 */
async function busiest(conn: Conn, place: AdPlace, from: Date, to: Date, exceptAdId: number) {
  const rows = await conn
    .select({
      id: ads.id,
      startsAt: ads.startsAt,
      endsAt: ads.endsAt,
      name: shops.name,
      sponsor: ads.sponsor,
    })
    .from(ads)
    .leftJoin(shops, eq(shops.id, ads.shopId))
    .where(
      and(
        eq(ads.place, place),
        eq(ads.status, "approved"),
        lt(ads.startsAt, to),
        gt(ads.endsAt, from),
        ne(ads.id, exceptAdId),
      ),
    );
  // A sweep over starts and ends; an end and a start at the same moment don't overlap.
  const events = rows.flatMap((r) => [
    { at: Math.max(r.startsAt!.getTime(), from.getTime()), step: 1, id: r.id },
    { at: r.endsAt!.getTime(), step: -1, id: r.id },
  ]);
  events.sort((a, b) => a.at - b.at || a.step - b.step);
  let now = 0;
  let most = 0;
  let at: Date | null = null;
  let who: number[] = [];
  const on = new Set<number>();
  for (const e of events) {
    now += e.step;
    if (e.step > 0) on.add(e.id);
    else on.delete(e.id);
    if (now > most) {
      most = now;
      at = new Date(e.at);
      who = [...on];
    }
  }
  const names = rows.filter((r) => who.includes(r.id)).map((r) => r.name ?? r.sponsor ?? "Yene Store");
  return { most, at, names };
}

/** When a banner place is next free, as a hint on Promote (null if one is free now). */
async function bannerFreeFrom(conn: Conn, slots: number): Promise<Date | null> {
  const rows = await conn
    .select({ endsAt: ads.endsAt })
    .from(ads)
    .where(and(eq(ads.place, "banner"), live()))
    .orderBy(asc(ads.endsAt));
  if (rows.length < slots) return null;
  return rows[rows.length - slots]!.endsAt;
}

/** An approved search ad holding one of these words at some moment between `from` and `to`. */
async function wordTaken(conn: Conn, words: string[], from: Date, to: Date, exceptAdId?: number) {
  const [row] = await conn
    .select({ id: ads.id, shopId: ads.shopId, words: ads.words, startsAt: ads.startsAt, endsAt: ads.endsAt })
    .from(ads)
    .where(
      and(
        eq(ads.place, "search"),
        eq(ads.status, "approved"),
        lt(ads.startsAt, to),
        gt(ads.endsAt, from),
        sql`${ads.words} && ${sql`array[${sql.join(
          words.map((w) => sql`${w}`),
          sql`, `,
        )}]::text[]`}`,
        exceptAdId ? sql`${ads.id} <> ${exceptAdId}` : undefined,
      ),
    )
    .orderBy(asc(ads.startsAt))
    .limit(1);
  if (!row) return null;
  return {
    word: row.words!.find((w) => words.includes(w))!,
    from: row.startsAt!,
    until: row.endsAt!,
    shopId: row.shopId,
  };
}

// ── Words used in messages ───────────────────────────────────

const PLACE_WORD: Record<AdPlace, Both> = {
  banner: both("Home banner", "የመነሻ ገጽ ባነር"),
  search: both("Top of search", "የፍለጋ አናት"),
  listing: both("New listings", "አዲስ ዝርዝሮች"),
};
const MY_ADS = both("My ads", "ማስታወቂያዎቼ");

async function checkers(conn: Conn) {
  const rows = await conn
    .select({ userId: platformStaff.userId })
    .from(platformStaff)
    .where(inArray(platformStaff.role, ["super_admin", "reviewer"]));
  return rows.map((r) => r.userId);
}

async function ownersOf(shopId: number, conn: Conn) {
  const rows = await conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, trustedShopId(shopId), eq(shopMembers.role, "owner")));
  return rows.map((r) => r.userId);
}

// ── The owner: Promote and My ads ────────────────────────────

const MAX_WAITING = 3;
/** A chosen start a few minutes in the past (the time it took to pay) still counts as now. */
const START_GRACE_MS = 10 * 60_000;

export interface AdInput {
  place: AdPlace;
  /** One product's public id, or null for the whole shop. */
  productId: string | null;
  words?: string[];
  pictureKey?: string | null;
  /** One of the lengths offered for the place. */
  minutes: number;
  /** The start the owner chose (ISO time), or null for as soon as approved. */
  startAt?: string | null;
  method: PayMethod;
  reference: string;
  receiptKey: string;
  /** The price the owner saw and paid; refused if the price changed meanwhile. */
  amountSantim: number;
}

/** The owner sends an ad and its payment; it waits for staff. */
export async function createAd(shopId: ShopId, userId: number, raw: AdInput) {
  await requireOn("ads");
  if (!(AD_PLACES as readonly string[]).includes(raw.place))
    throw new ApiError(422, "validation_failed", "Choose where the ad shows.", { place: "Invalid" });
  const [settings, billing] = await Promise.all([getAdSettings(), getBilling()]);
  if (!settings[raw.place].lengths.some((l) => l.on && l.priceSantim > 0))
    throw new ApiError(409, "conflict", "This ad place isn't open yet.");
  const price = lengthPrice(settings, raw.place, raw.minutes);
  if (price === null)
    throw new ApiError(409, "conflict", "This length isn't offered now. Choose another and send again.", {
      minutes: "Changed",
    });
  let wantStartAt: Date | null = null;
  if (raw.startAt) {
    const at = new Date(raw.startAt);
    const now = Date.now();
    if (Number.isNaN(at.getTime()) || at.getTime() < now - START_GRACE_MS)
      throw new ApiError(422, "validation_failed", "Choose a start time from now on.", {
        startAt: "Invalid",
      });
    if (at.getTime() > now + settings.aheadDays * 86_400_000)
      throw new ApiError(
        422,
        "validation_failed",
        `Choose a start within the next ${settings.aheadDays} days.`,
        { startAt: "Invalid" },
      );
    // Whole minutes; a start in the grace minutes is "now".
    wantStartAt = at.getTime() <= now ? null : new Date(Math.floor(at.getTime() / 60_000) * 60_000);
  }
  if (raw.amountSantim !== price)
    throw new ApiError(
      409,
      "conflict",
      `The price for this ad is now ETB ${(price / 100).toLocaleString("en-US")}. Check it and send again.`,
      { amount: "Changed" },
    );
  if (!payMethods(billing).includes(raw.method))
    throw new ApiError(422, "validation_failed", "Choose how you paid.", { method: "Invalid" });
  const reference = cleanReference(raw.reference);
  const words = raw.place === "search" ? cleanWords(raw.words ?? []) : null;
  if (!receiptBelongsTo(raw.receiptKey, shopId) || !(await paperExists(raw.receiptKey, true)))
    throw new ApiError(422, "validation_failed", "The receipt photo didn't arrive. Add it again.", {
      receipt: "Missing",
    });

  let pictureKey: string | null = null;
  if (raw.place === "banner") {
    const key = raw.pictureKey ?? "";
    if (!keyBelongsTo(key, shopId, "ad"))
      throw new ApiError(422, "validation_failed", "Add the banner picture.", { picture: "Missing" });
    // A picture from one of this shop's earlier ads (Run again) is still kept; a new one must be fresh.
    const [earlier] = await db
      .select({ id: ads.id })
      .from(ads)
      .where(and(eq(ads.shopId, shopId), eq(ads.pictureKey, key)))
      .limit(1);
    if (!earlier && !(await objectExists(key)))
      throw new ApiError(422, "validation_failed", "The banner picture didn't arrive. Add it again.", {
        picture: "Missing",
      });
    pictureKey = key;
  }

  try {
    return await db.transaction(async (tx) => {
      // One at a time per shop, so the waiting limit can't be passed by sending many at once.
      const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
      if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
      if (shop.status !== "open")
        throw new ApiError(409, "conflict", "Your shop must be open to buyers to run an ad.");
      await requireShowing(
        tx,
        "Ads aren't showing right now, so new ads can't be sent. Please try again later.",
      );
      if (raw.place === "listing") {
        // One paid card per shop among new listings: two would compete for the same items.
        const [other] = await tx
          .select({ id: ads.id })
          .from(ads)
          .where(
            and(
              eq(ads.shopId, shopId),
              eq(ads.place, "listing"),
              or(eq(ads.status, "waiting"), and(eq(ads.status, "approved"), gt(ads.endsAt, sql`now()`))),
            ),
          )
          .limit(1);
        if (other)
          throw new ApiError(
            409,
            "conflict",
            "Your shop already has an ad among new listings. Send another when it has ended.",
          );
      }
      let productId: number | null = null;
      if (raw.productId) {
        const [p] = await tx
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              eq(products.shopId, shopId),
              eq(products.publicId, raw.productId),
              eq(products.status, "active"),
            ),
          )
          // Queues behind a delete of the same product, so no ad lands on a deleted item.
          .for("share");
        if (!p)
          throw new ApiError(422, "validation_failed", "Choose a product buyers can see.", {
            productId: "Invalid",
          });
        productId = p.id;
      }
      if (raw.place === "banner" && wantStartAt) {
        // Booked for a time: the places must be free then (approval checks again, for both kinds).
        const to = new Date(wantStartAt.getTime() + raw.minutes * 60_000);
        const busy = await busiest(tx, "banner", wantStartAt, to, 0);
        if (busy.most >= settings.banner.slots)
          throw new ApiError(
            409,
            "conflict",
            `All ${settings.banner.slots} banner places are taken at ${momentBoth(busy.at!).en}. Choose another start.`,
            { startAt: "Taken" },
          );
      }
      if (words) {
        const from = wantStartAt ?? new Date();
        const taken = await wordTaken(tx, words, from, new Date(from.getTime() + raw.minutes * 60_000));
        if (taken)
          throw new ApiError(
            409,
            "conflict",
            taken.shopId === shopId
              ? `Your shop already has "${taken.word}" at the top of search until ${momentBoth(taken.until).en}. Choose a start after that.`
              : `Another shop has "${taken.word}" at the top of search from ${momentBoth(taken.from).en} until ${momentBoth(taken.until).en}. Choose other words or another time.`,
            { words: "Taken" },
          );
      }
      const [waiting] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(ads)
        .where(and(eq(ads.shopId, shopId), eq(ads.status, "waiting")));
      if ((waiting?.n ?? 0) >= MAX_WAITING)
        throw new ApiError(
          409,
          "conflict",
          "Three ads are already waiting to be checked. Please wait for them.",
        );
      const [ad] = await tx
        .insert(ads)
        .values({
          place: raw.place,
          shopId,
          productId,
          words,
          pictureKey,
          minutes: raw.minutes,
          days: raw.minutes % 1440 === 0 ? raw.minutes / 1440 : null,
          wantStartAt,
          priceSantim: price,
          createdBy: userId,
        })
        .returning();
      const [pay] = await tx
        .insert(payments)
        .values({
          kind: "ad",
          shopId,
          adId: ad!.id,
          amountSantim: price,
          method: raw.method,
          reference,
          receiptKey: raw.receiptKey,
          submittedBy: userId,
        })
        .returning({ id: payments.id });
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: userId,
        action: "ads.create",
        target: `ad:${ad!.id}`,
        data: {
          place: raw.place,
          minutes: raw.minutes,
          startAt: wantStartAt?.toISOString() ?? null,
          amountSantim: price,
          payment: pay!.id,
        },
      });
      const how = raw.method === "telebirr" ? both("Telebirr", "Telebirr") : both("bank", "ባንክ");
      const long = lengthBoth(raw.minutes);
      const when = wantStartAt
        ? both(`, from ${momentBoth(wantStartAt).en}`, `፣ ከ${momentBoth(wantStartAt).am} ጀምሮ`)
        : both("", "");
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `ad${ad!.id}:staff:${id}`,
          text: both(
            `New ad to check: ${shop.name}, ${PLACE_WORD[raw.place].en} for ${long.en}${when.en}, ${formatEtb(price)} by ${how.en}.`,
            `የሚረጋገጥ አዲስ ማስታወቂያ፦ ${shop.name}፣ ${PLACE_WORD[raw.place].am} ለ${long.am}${when.am}፣ ${etbAm(price)} በ${how.am}።`,
          ),
          buttons: [
            [{ text: both("Check it", "ይመልከቱ"), url: adminAdLink(env.TELEGRAM_BOT_USERNAME, ad!.id) }],
          ],
        });
      return ad!.id;
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    throw err;
  }
}

type AdRow = typeof ads.$inferSelect;
export type AdState = "waiting" | "scheduled" | "running" | "ended" | "rejected" | "stopped";

export function adState(a: Pick<AdRow, "status" | "startsAt" | "endsAt">, now = new Date()): AdState {
  if (a.status === "approved") {
    if (!a.endsAt || a.endsAt.getTime() <= now.getTime()) return "ended";
    return a.startsAt && a.startsAt.getTime() > now.getTime() ? "scheduled" : "running";
  }
  return a.status;
}

/** Time changes staff made to these ads, newest first (from the record of actions). */
async function timeChanges(conn: Conn, adIds: number[]) {
  if (adIds.length === 0) return new Map<number, TimeChangeView[]>();
  const rows = await conn
    .select({ target: auditLog.target, data: auditLog.data, at: auditLog.createdAt })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, "ads.time"),
        inArray(
          auditLog.target,
          adIds.map((id) => `ad:${id}`),
        ),
      ),
    )
    .orderBy(desc(auditLog.id));
  const out = new Map<number, TimeChangeView[]>();
  for (const r of rows) {
    const id = Number((r.target ?? "").slice(3));
    const d = r.data as unknown as TimeChangeData;
    out.set(id, [...(out.get(id) ?? []), { at: r.at, ...d }]);
  }
  return out;
}

const LIST = 60;

/** My ads and what Promote needs: prices, how to pay, and when a banner place is free. */
export async function shopAds(shopId: ShopId) {
  const [settings, billing, on, marketplace, [shop]] = await Promise.all([
    getAdSettings(),
    getBilling(),
    isOn("ads"),
    isOn("marketplace"),
    db.select({ status: shops.status }).from(shops).where(eq(shops.id, shopId)),
  ]);
  const rows = await db
    .select({
      ad: ads,
      productName: products.name,
      productPublicId: products.publicId,
      paymentStatus: payments.status,
    })
    .from(ads)
    .leftJoin(products, and(eq(products.shopId, ads.shopId), eq(products.id, ads.productId)))
    .leftJoin(payments, eq(payments.adId, ads.id))
    .where(eq(ads.shopId, shopId))
    .orderBy(desc(ads.id))
    .limit(LIST);
  const now = new Date();
  const changes = await timeChanges(
    db,
    rows.map((r) => r.ad.id),
  );
  const offered = (place: AdPlace) =>
    settings[place].lengths.filter((l) => l.on).map(({ minutes, priceSantim }) => ({ minutes, priceSantim }));
  return {
    on,
    // Ads only show, and can only be bought, while the marketplace is on too.
    marketplace,
    // Only a shop open to buyers can run an ad.
    shopOpen: shop?.status === "open",
    lengths: { banner: offered("banner"), search: offered("search"), listing: offered("listing") },
    aheadDays: settings.aheadDays,
    methods: payMethods(billing),
    payTo: billing.payTo,
    bannerFreeFrom: await bannerFreeFrom(db, settings.banner.slots),
    ads: rows.map((r) => ({
      id: r.ad.id,
      place: r.ad.place,
      product: r.productPublicId ? { publicId: r.productPublicId, name: r.productName } : null,
      words: r.ad.words,
      pictureUrl: mediaUrl(r.ad.pictureKey),
      pictureKey: r.ad.pictureKey,
      minutes: r.ad.minutes,
      priceSantim: r.ad.priceSantim,
      state: adState(r.ad, now),
      paymentStatus: r.paymentStatus,
      note: r.ad.status === "rejected" || r.ad.status === "stopped" ? r.ad.note : null,
      wantStartAt: r.ad.wantStartAt,
      startsAt: r.ad.startsAt,
      endsAt: r.ad.endsAt,
      changes: (changes.get(r.ad.id) ?? []).map(({ by: _by, ...c }) => c),
      seen: r.ad.seen,
      tapped: r.ad.tapped,
      ordered: r.ad.ordered,
      createdAt: r.ad.createdAt,
    })),
  };
}

// ── Staff: the Ads page ──────────────────────────────────────

export type AdTab = "check" | "running" | "ended";

function tabWhere(tab: AdTab) {
  if (tab === "check") return eq(ads.status, "waiting");
  if (tab === "running") return and(eq(ads.status, "approved"), gt(ads.endsAt, sql`now()`));
  return or(
    and(eq(ads.status, "approved"), lte(ads.endsAt, sql`now()`)),
    inArray(ads.status, ["rejected", "stopped"]),
  );
}

export async function listAds(tab: AdTab) {
  const rows = await db
    .select({
      id: ads.id,
      place: ads.place,
      status: ads.status,
      startsAt: ads.startsAt,
      endsAt: ads.endsAt,
      minutes: ads.minutes,
      priceSantim: ads.priceSantim,
      sponsor: ads.sponsor,
      shopName: shops.name,
      shopCode: shops.code,
      accentColor: shops.accentColor,
      logoUrl: shops.logoUrl,
      method: payments.method,
      createdAt: ads.createdAt,
    })
    .from(ads)
    .leftJoin(shops, eq(shops.id, ads.shopId))
    .leftJoin(payments, eq(payments.adId, ads.id))
    .where(tabWhere(tab))
    .orderBy(tab === "check" ? asc(ads.id) : desc(ads.id))
    .limit(100);
  const [counts] = await db
    .select({
      check: sql<number>`count(*) filter (where ${ads.status} = 'waiting')::int`,
      running: sql<number>`count(*) filter (where ${ads.status} = 'approved' and ${ads.endsAt} > now())::int`,
    })
    .from(ads)
    .where(or(eq(ads.status, "waiting"), and(eq(ads.status, "approved"), gt(ads.endsAt, sql`now()`))));
  const now = new Date();
  return {
    ads: rows.map(({ logoUrl, ...r }) => ({ ...r, logoUrl: mediaUrl(logoUrl), state: adState(r, now) })),
    counts: counts!,
    settings: await getAdSettings(),
    on: await isOn("ads"),
    marketplace: await isOn("marketplace"),
    // Shops can only buy ads once there is somewhere to pay (the Paywall page's Telebirr or bank).
    methods: payMethods(await getBilling()),
  };
}

export async function adDetail(id: number) {
  const [r] = await db
    .select({
      ad: ads,
      shopName: shops.name,
      shopCode: shops.code,
      shopStatus: shops.status,
      accentColor: shops.accentColor,
      productName: products.name,
      productPublicId: products.publicId,
      payment: {
        id: payments.id,
        status: payments.status,
        method: payments.method,
        amountSantim: payments.amountSantim,
        reference: payments.reference,
        hasReceipt: sql<boolean>`${payments.receiptKey} is not null`,
      },
    })
    .from(ads)
    .leftJoin(shops, eq(shops.id, ads.shopId))
    .leftJoin(products, and(eq(products.shopId, ads.shopId), eq(products.id, ads.productId)))
    .leftJoin(payments, eq(payments.adId, ads.id))
    .where(eq(ads.id, id));
  if (!r) throw new ApiError(404, "not_found", "Ad not found.");
  const { pictureKey, ...ad } = r.ad;
  const changes = (await timeChanges(db, [id])).get(id) ?? [];
  const staffIds = [...new Set(changes.map((c) => c.by))];
  const staff = staffIds.length
    ? await db
        .select({ id: users.id, first: users.firstName, last: users.lastName })
        .from(users)
        .where(inArray(users.id, staffIds))
    : [];
  return {
    ...ad,
    pictureUrl: mediaUrl(pictureKey),
    state: adState(r.ad),
    changes: changes.map(({ by, ...c }) => {
      const s = staff.find((x) => x.id === by);
      return { ...c, by: s ? reviewerName(s.first, s.last) : "Yene Store" };
    }),
    shop: r.shopCode
      ? { name: r.shopName, code: r.shopCode, status: r.shopStatus, accentColor: r.accentColor }
      : null,
    product: r.productPublicId ? { publicId: r.productPublicId, name: r.productName } : null,
    payment: r.payment?.id ? r.payment : null,
  };
}

/**
 * While ads are hidden, nothing that takes a place may happen (sending, approving, staff banners,
 * changing banner places): the days given back when they return would otherwise over-fill places.
 * The shared lock waits for a switch change in progress (switches.ts holds it exclusively).
 */
/**
 * The ads switch's lock, shared. Taken before any ad row is locked: turning ads on or off holds
 * it alone and then moves ad rows, so the other order could deadlock.
 */
export async function lockAdsView(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext('yenestore:switch:ads-view'))`);
}

async function requireShowing(tx: Tx, message: string) {
  await lockAdsView(tx);
  if (!(await showingNow(tx))) throw new ApiError(409, "conflict", message);
}

/** Whether ads show, read now (not the 10-second switch cache). No row means on. */
async function showingNow(conn: Conn): Promise<boolean> {
  const rows = await conn
    .select({ key: featureSwitches.key, enabled: featureSwitches.enabled })
    .from(featureSwitches)
    .where(inArray(featureSwitches.key, ["ads", "marketplace"]));
  return rows.every((r) => r.enabled);
}

/** Serialises decisions per place, so two approvals can't both take the last banner or a word. */
async function lockPlace(tx: Tx, place: AdPlace) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ads:${place}`}))`);
}

/**
 * Whether an ad fits its place from `from` to `to`: a banner place free at every moment, and no
 * other ad holding one of its words then. `because` ends the message ("Approve it then…").
 */
async function checkRoom(
  tx: Tx,
  ad: Pick<AdRow, "id" | "place" | "words">,
  from: Date,
  to: Date,
  because: string,
) {
  if (ad.place === "banner") {
    const s = await getAdSettings(tx);
    const busy = await busiest(tx, "banner", from, to, ad.id);
    if (busy.most >= s.banner.slots)
      throw new ApiError(
        409,
        "conflict",
        `All ${s.banner.slots} banner places are taken at ${momentBoth(busy.at!).en} (${busy.names.join(", ")}). ${because}`,
      );
  }
  if (ad.place === "search" && ad.words) {
    const taken = await wordTaken(tx, ad.words, from, to, ad.id);
    if (taken)
      throw new ApiError(
        409,
        "conflict",
        `Another ad has "${taken.word}" at the top of search from ${momentBoth(taken.from).en} until ${momentBoth(taken.until).en}. ${because}`,
      );
  }
}

/**
 * Staff approve a shop's ad: its payment is confirmed and it runs for its length, from the start
 * the owner chose (or from now, if none or if that has passed).
 */
export async function approveAd(id: number, staffId: number) {
  return db.transaction(async (tx) => {
    await lockAdsView(tx);
    const [ad] = await tx.select().from(ads).where(eq(ads.id, id)).for("update");
    if (!ad) throw new ApiError(404, "not_found", "Ad not found.");
    if (ad.status !== "waiting") throw new ApiError(409, "conflict", "This ad was already checked.");
    const [p] = await tx.select().from(payments).where(eq(payments.adId, id)).for("update");
    if (!p || p.status !== "waiting")
      throw new ApiError(409, "conflict", "This ad's payment was already checked.");
    await refuseOwnPayment(tx, p, staffId);
    await requireShowing(
      tx,
      "Ads are switched off now, so this ad's days would run unseen. Approve it when ads are back on.",
    );
    const [shop] = await tx.select().from(shops).where(eq(shops.id, ad.shopId!));
    if (!shop || shop.status !== "open")
      throw new ApiError(
        409,
        "conflict",
        "This shop isn't open now. Reject the ad with the money sent back.",
      );
    if (ad.productId) {
      const [prod] = await tx
        .select({ status: products.status })
        .from(products)
        .where(and(eq(products.shopId, ad.shopId!), eq(products.id, ad.productId)));
      if (prod?.status !== "active")
        throw new ApiError(
          409,
          "conflict",
          "The shop has hidden this product. Reject the ad with the money sent back.",
        );
    }
    await lockPlace(tx, ad.place);
    const now = new Date();
    const start = ad.wantStartAt && ad.wantStartAt.getTime() > now.getTime() ? ad.wantStartAt : now;
    const end = new Date(start.getTime() + ad.minutes * 60_000);
    const later = start.getTime() > now.getTime();
    await checkRoom(
      tx,
      ad,
      start,
      end,
      ad.place === "search"
        ? "Reject this one with the money sent back."
        : "Approve it when there is room, or reject it.",
    );
    await tx
      .update(ads)
      .set({
        status: "approved",
        startsAt: start,
        endsAt: end,
        startToldAt: later ? null : now,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(ads.id, id));
    await tx
      .update(payments)
      .set({
        status: "confirmed",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        coveredFrom: start,
        coveredUntil: end,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, p.id));
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: staffId,
      action: "ads.approve",
      target: `ad:${id}`,
      data: { from: start.toISOString(), until: end.toISOString(), payment: p.id },
    });
    const [from, until] = [momentBoth(start), momentBoth(end)];
    for (const o of await ownersOf(shop.id, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `ad${id}:approved:${o}`,
        text: later
          ? both(
              `Your ad is approved: ${PLACE_WORD[ad.place].en} for ${shop.name} runs ${from.en} → ${until.en}. Payment received, thank you.`,
              `ማስታወቂያዎ ጸድቋል፦ ${PLACE_WORD[ad.place].am} ለ${shop.name} ከ${from.am} እስከ ${until.am} ይታያል። ክፍያው ደርሷል፣ እናመሰግናለን።`,
            )
          : both(
              `Your ad is running: ${PLACE_WORD[ad.place].en} for ${shop.name}, until ${until.en}. Payment received, thank you.`,
              `ማስታወቂያዎ እየታየ ነው፦ ${PLACE_WORD[ad.place].am} ለ${shop.name}፣ እስከ ${until.am}። ክፍያው ደርሷል፣ እናመሰግናለን።`,
            ),
        buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, shop.code) }]],
      });
    return id;
  });
}

/**
 * Staff reject a shop's ad. With `refund` the money did reach Yene Store, so the payment waits
 * in "To refund" until a super admin sends it back (as for a plan payment).
 */
export async function rejectAd(id: number, staffId: number, note: string, refund = false) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason for the owner.", { note: "Needed" });
  return db.transaction(async (tx) => {
    const [ad] = await tx.select().from(ads).where(eq(ads.id, id)).for("update");
    if (!ad) throw new ApiError(404, "not_found", "Ad not found.");
    if (ad.status !== "waiting") throw new ApiError(409, "conflict", "This ad was already checked.");
    const [p] = await tx.select().from(payments).where(eq(payments.adId, id)).for("update");
    if (!p || p.status !== "waiting")
      throw new ApiError(409, "conflict", "This ad's payment was already checked.");
    await refuseOwnPayment(tx, p, staffId);
    await tx
      .update(ads)
      .set({
        status: "rejected",
        note: reason,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(ads.id, id));
    await tx
      .update(payments)
      .set({
        status: refund ? "to_refund" : "rejected",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        note: reason,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, p.id));
    const [shop] = await tx
      .select({ id: shops.id, name: shops.name, code: shops.code })
      .from(shops)
      .where(eq(shops.id, ad.shopId!));
    await tx.insert(auditLog).values({
      shopId: ad.shopId,
      actorUserId: staffId,
      action: "ads.reject",
      target: `ad:${id}`,
      data: { note: reason, refund, payment: p.id },
    });
    for (const o of await ownersOf(shop!.id, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `ad${id}:rejected:${o}`,
        text: refund
          ? both(
              `We can't run your ad for ${shop!.name} (${PLACE_WORD[ad.place].en}).\n\nReason: ${reason}\n\nWe received your payment and will send the money back to you.`,
              `ለ${shop!.name} ማስታወቂያዎን (${PLACE_WORD[ad.place].am}) ማሳየት አንችልም።\n\nምክንያት፦ ${reason}\n\nክፍያዎን ተቀብለናል፤ ገንዘቡን መልሰን እንልክልዎታለን።`,
            )
          : both(
              `We couldn't approve your ad for ${shop!.name} (${PLACE_WORD[ad.place].en}).\n\nReason: ${reason}\n\nYou can send it again with the right details.`,
              `ለ${shop!.name} ማስታወቂያዎን (${PLACE_WORD[ad.place].am}) ማጽደቅ አልቻልንም።\n\nምክንያት፦ ${reason}\n\nትክክለኛውን መረጃ አስገብተው እንደገና መላክ ይችላሉ።`,
            ),
        buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }]],
      });
    return id;
  });
}

/** Staff stop a running ad early (for example a false claim found later). The owner is told why. */
export async function stopAd(id: number, staffId: number, note: string) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason.", { note: "Needed" });
  return db.transaction(async (tx) => {
    // Shared lock before the row, like every other ad decision, so "hidden" can't change under us.
    await lockAdsView(tx);
    const [ad] = await tx.select().from(ads).where(eq(ads.id, id)).for("update");
    if (!ad) throw new ApiError(404, "not_found", "Ad not found.");
    const state = adState(ad);
    // While ads are hidden, an ad whose end passed meanwhile still gets its time back when they
    // return (switches.ts), so it can still be stopped.
    let owedTime = false;
    if (ad.status === "approved" && ad.endToldAt === null && !(await showingNow(tx))) {
      // Only an ad that was still running when ads went off is owed time (as in switches.ts);
      // one that had already ended is told it ended, with its numbers, not that it was stopped.
      const [hidden] = await tx
        .select({ since: sql<string>`(${platformSettings.value} #>> '{}')` })
        .from(platformSettings)
        .where(eq(platformSettings.key, ADS_HIDDEN_KEY));
      owedTime = !hidden || (ad.endsAt !== null && ad.endsAt.getTime() > Date.parse(hidden.since));
    }
    if (state !== "running" && state !== "scheduled" && !owedTime)
      throw new ApiError(409, "conflict", "This ad isn't running.");
    const [stopped] = await tx
      .update(ads)
      .set({
        status: "stopped",
        note: reason,
        // A booked ad stopped before it started: it ran from now to now, not "3 Jan → 26 Dec".
        startsAt: sql`least(${ads.startsAt}, now())`,
        endsAt: sql`least(${ads.endsAt}, now())`,
        updatedAt: sql`now()`,
      })
      .where(eq(ads.id, id))
      .returning({ startsAt: ads.startsAt, endsAt: ads.endsAt });
    // The payment covers exactly what ran: from the ad's start to its end.
    await tx
      .update(payments)
      .set({ coveredFrom: stopped!.startsAt, coveredUntil: stopped!.endsAt, updatedAt: sql`now()` })
      .where(and(eq(payments.adId, id), eq(payments.status, "confirmed")));
    await tx.insert(auditLog).values({
      shopId: ad.shopId,
      actorUserId: staffId,
      action: "ads.stop",
      target: `ad:${id}`,
      data: { note: reason },
    });
    if (ad.shopId) {
      const [shop] = await tx
        .select({ name: shops.name, code: shops.code })
        .from(shops)
        .where(eq(shops.id, ad.shopId));
      for (const o of await ownersOf(ad.shopId, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `ad${id}:stopped:${o}`,
          text: both(
            `Yene Store stopped your ad for ${shop!.name} (${PLACE_WORD[ad.place].en}).\n\nReason: ${reason}`,
            `የኔ ስቶር ለ${shop!.name} ያወጡትን ማስታወቂያ (${PLACE_WORD[ad.place].am}) አቁሟል።\n\nምክንያት፦ ${reason}`,
          ),
          buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }]],
        });
    }
    return id;
  });
}

// ── Staff change an ad's time ────────────────────────────────

export type TimeChange =
  { kind: "add" | "remove"; minutes: number } | { kind: "end"; endAt: string } | { kind: "now" };

type TimeChangeData = {
  kind: TimeChange["kind"];
  minutes?: number;
  before: string;
  after: string;
  note: string;
  by: number;
};
export type TimeChangeView = TimeChangeData & { at: Date };

/**
 * Staff add or remove time, set an exact end, or end a running ad now, with a reason the owner
 * is told. Money doesn't move. More time must still fit the place (no 4th banner, no word held
 * twice). Recorded as "ads.time".
 */
export async function changeAdTime(id: number, staffId: number, change: TimeChange, note: string) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason.", { note: "Needed" });
  if (
    (change.kind === "add" || change.kind === "remove") &&
    (!Number.isInteger(change.minutes) || change.minutes < 1 || change.minutes > MAX_AD_MINUTES)
  )
    throw new ApiError(422, "validation_failed", "Choose an amount of time up to 90 days.", {
      minutes: "Invalid",
    });
  return db.transaction(async (tx) => {
    // While ads are hidden the time is given back to every ad when they return (switches.ts), so
    // an end set now would move then too: no time changes until ads are back (Stop still works).
    await requireShowing(
      tx,
      "Ads are switched off now. Change an ad's time when ads are back on, or stop it.",
    );
    const [ad] = await tx.select().from(ads).where(eq(ads.id, id)).for("update");
    if (!ad) throw new ApiError(404, "not_found", "Ad not found.");
    const state = adState(ad);
    if (state !== "running" && state !== "scheduled")
      throw new ApiError(409, "conflict", "Only a running or booked ad's time can change.");
    const now = new Date();
    const start = ad.startsAt!;
    const oldEnd = ad.endsAt!;
    let newEnd: Date;
    if (change.kind === "add") newEnd = new Date(oldEnd.getTime() + change.minutes * 60_000);
    else if (change.kind === "remove") newEnd = new Date(oldEnd.getTime() - change.minutes * 60_000);
    else if (change.kind === "end") {
      const at = new Date(change.endAt);
      if (Number.isNaN(at.getTime()))
        throw new ApiError(422, "validation_failed", "Choose the new end.", { endAt: "Invalid" });
      newEnd = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
    } else {
      if (state === "scheduled")
        throw new ApiError(409, "conflict", "This ad hasn't started yet. Stop it instead.");
      newEnd = now;
    }
    if (change.kind !== "now") {
      if (newEnd.getTime() <= Math.max(now.getTime(), start.getTime()))
        throw new ApiError(
          422,
          "validation_failed",
          state === "scheduled"
            ? "The ad would end before it starts. Stop it instead."
            : "That would end the ad in the past. Use End now.",
          { minutes: "Invalid" },
        );
      if (newEnd.getTime() > oldEnd.getTime() && newEnd.getTime() - start.getTime() > MAX_AD_MINUTES * 60_000)
        throw new ApiError(422, "validation_failed", "An ad can run at most 90 days in all.", {
          minutes: "Invalid",
        });
    }
    // Ends are chosen to the minute: the same minute is no change (and no message to the owner).
    if (
      change.kind !== "now" &&
      Math.floor(newEnd.getTime() / 60_000) === Math.floor(oldEnd.getTime() / 60_000)
    )
      throw new ApiError(422, "validation_failed", "That's the end it already has.", { endAt: "Invalid" });
    if (newEnd.getTime() > oldEnd.getTime()) {
      await lockPlace(tx, ad.place);
      await checkRoom(tx, ad, oldEnd, newEnd, "Choose less time, or end another ad first.");
    }
    await tx
      .update(ads)
      .set({ endsAt: newEnd, ...(change.kind === "now" ? { endToldAt: now } : {}), updatedAt: sql`now()` })
      .where(eq(ads.id, id));
    // What was paid now covers the new end (as for days given back after ads were off).
    await tx
      .update(payments)
      .set({ coveredUntil: newEnd, updatedAt: sql`now()` })
      .where(and(eq(payments.adId, id), eq(payments.status, "confirmed")));
    const data: TimeChangeData = {
      kind: change.kind,
      ...(change.kind === "add" || change.kind === "remove" ? { minutes: change.minutes } : {}),
      before: oldEnd.toISOString(),
      after: newEnd.toISOString(),
      note: reason,
      by: staffId,
    };
    const [rec] = await tx
      .insert(auditLog)
      .values({ shopId: ad.shopId, actorUserId: staffId, action: "ads.time", target: `ad:${id}`, data })
      .returning({ id: auditLog.id });
    if (ad.shopId) {
      const [shop] = await tx
        .select({ name: shops.name, code: shops.code })
        .from(shops)
        .where(eq(shops.id, ad.shopId));
      const what = both(
        `${PLACE_WORD[ad.place].en} for ${shop!.name}`,
        `${PLACE_WORD[ad.place].am} ለ${shop!.name}`,
      );
      const end = momentBoth(newEnd);
      const n = (x: number) => x.toLocaleString("en-US");
      const text =
        change.kind === "now"
          ? both(
              `Yene Store ended your ad now: ${what.en}. ${n(ad.seen)} saw it, ${n(ad.tapped)} tapped it, ${n(ad.ordered)} ordered after tapping.\n\nReason: ${reason}`,
              `የኔ ስቶር ማስታወቂያዎን አሁን አብቅቷል፦ ${what.am}። ${n(ad.seen)} አይተውታል፣ ${n(ad.tapped)} ነክተውታል፣ ${n(ad.ordered)} ከነኩ በኋላ አዝዘዋል።\n\nምክንያት፦ ${reason}`,
            )
          : change.kind === "add"
            ? both(
                `Yene Store added ${lengthBoth(change.minutes).en} to your ad: ${what.en}. It now ends ${end.en}.\n\nReason: ${reason}`,
                `የኔ ስቶር ለማስታወቂያዎ ${lengthBoth(change.minutes).am} ጨምሯል፦ ${what.am}። አሁን የሚያበቃው ${end.am} ነው።\n\nምክንያት፦ ${reason}`,
              )
            : change.kind === "remove"
              ? both(
                  `Yene Store took ${lengthBoth(change.minutes).en} off your ad: ${what.en}. It now ends ${end.en}.\n\nReason: ${reason}`,
                  `የኔ ስቶር ከማስታወቂያዎ ${lengthBoth(change.minutes).am} ቀንሷል፦ ${what.am}። አሁን የሚያበቃው ${end.am} ነው።\n\nምክንያት፦ ${reason}`,
                )
              : both(
                  `Yene Store changed when your ad ends: ${what.en}. It now ends ${end.en}.\n\nReason: ${reason}`,
                  `የኔ ስቶር ማስታወቂያዎ የሚያበቃበትን ቀይሯል፦ ${what.am}። አሁን የሚያበቃው ${end.am} ነው።\n\nምክንያት፦ ${reason}`,
                );
      for (const o of await ownersOf(ad.shopId, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `ad${id}:time${rec!.id}:${o}`,
          text,
          buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }]],
        });
    }
    return id;
  });
}

const TME_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{4,32}(\/[A-Za-z0-9_\-/]{0,80})?(\?[A-Za-z0-9_\-=&]{0,80})?$/;

export interface HouseBannerInput {
  /** Another company's name, or null for Yene Store's own banner. */
  sponsor: string | null;
  pictureKey: string;
  /** Where a tap goes: a t.me link, or nothing. */
  linkUrl: string | null;
  days: number;
  priceSantim: number;
}

/** A Yene Store banner or another company's: staff make it, and it runs from now. */
export async function createHouseBanner(staffId: number, raw: HouseBannerInput) {
  const sponsor = raw.sponsor?.trim().replace(/\s+/g, " ").slice(0, 60) || null;
  const linkUrl = raw.linkUrl?.trim() || null;
  if (linkUrl && !TME_RE.test(linkUrl))
    throw new ApiError(422, "validation_failed", "Use a Telegram link (https://t.me/…), or leave it empty.", {
      linkUrl: "Invalid",
    });
  if (!Number.isInteger(raw.days) || raw.days < 1 || raw.days > 90)
    throw new ApiError(422, "validation_failed", "Choose 1 to 90 days.", { days: "Invalid" });
  const minutes = raw.days * 1440;
  if (!Number.isInteger(raw.priceSantim) || raw.priceSantim < 0 || raw.priceSantim % 100 !== 0)
    throw new ApiError(422, "validation_failed", "Type the agreed price in whole birr (0 if free).", {
      price: "Invalid",
    });
  if (!keyBelongsTo(raw.pictureKey, 0 as ShopId, "ad") || !(await objectExists(raw.pictureKey)))
    throw new ApiError(422, "validation_failed", "Add the banner picture.", { picture: "Missing" });
  return db.transaction(async (tx) => {
    await requireShowing(tx, "Ads are switched off now. Add the banner when ads are back on.");
    await lockPlace(tx, "banner");
    const start = new Date();
    const end = new Date(start.getTime() + minutes * 60_000);
    await checkRoom(tx, { id: 0, place: "banner", words: null }, start, end, "Add it when there is room.");
    const [ad] = await tx
      .insert(ads)
      .values({
        place: "banner",
        sponsor,
        linkUrl,
        pictureKey: raw.pictureKey,
        days: raw.days,
        minutes,
        priceSantim: raw.priceSantim,
        status: "approved",
        startsAt: start,
        endsAt: end,
        startToldAt: start,
        decidedBy: staffId,
        decidedAt: start,
        createdBy: staffId,
      })
      .returning({ id: ads.id });
    await tx.insert(auditLog).values({
      actorUserId: staffId,
      action: "ads.house",
      target: `ad:${ad!.id}`,
      data: { sponsor, linkUrl, days: raw.days, priceSantim: raw.priceSantim },
    });
    return ad!.id;
  });
}

// ── Buyers: what the Yene Store pages show ───────────────────

/** Live ads of a place, from open shops (or Yene Store's own), whose product buyers can see. */
async function liveAds(place: AdPlace) {
  return db
    .select({
      id: ads.id,
      shopId: ads.shopId,
      productId: ads.productId,
      words: ads.words,
      pictureKey: ads.pictureKey,
      sponsor: ads.sponsor,
      linkUrl: ads.linkUrl,
      shopCode: shops.code,
      shopName: shops.name,
      shopType: shops.type,
      productPublicId: products.publicId,
      seen: ads.seen,
      startsAt: ads.startsAt,
    })
    .from(ads)
    .leftJoin(shops, eq(shops.id, ads.shopId))
    .leftJoin(products, and(eq(products.shopId, ads.shopId), eq(products.id, ads.productId)))
    .where(
      and(
        eq(ads.place, place),
        live(),
        or(sql`${ads.shopId} is null`, eq(shops.status, "open")),
        or(sql`${ads.productId} is null`, eq(products.status, "active")),
      ),
    )
    .orderBy(asc(ads.startsAt));
}

/** Whether ads show at all: both the ads switch and the marketplace must be on. */
export async function adsShowing(): Promise<boolean> {
  return (await isOn("ads")) && (await isOn("marketplace"));
}

type LiveAd = Awaited<ReturnType<typeof liveAds>>[number];
/** How much one person is drawn to an ad (For you); absent when personalised is off. */
export type AdInterest = (ad: { shopId: number | null; shopType: string | null }) => number;

/**
 * For you (foryou.png F5): an ad that has fallen behind its fair share of views (seen per hour
 * running, under 80% of the place's average) shows first, whatever the person likes; the rest
 * go by how much this person is drawn to each. Without `interest` the order is left alone.
 */
export function fairOrder<T extends Pick<LiveAd, "seen" | "startsAt" | "shopId" | "shopType">>(
  rows: T[],
  interest: AdInterest | undefined,
  now = Date.now(),
): T[] {
  if (!interest || rows.length < 2) return rows;
  const rate = (r: T) => r.seen / Math.max(1, (now - (r.startsAt?.getTime() ?? now)) / 3_600_000);
  const avg = rows.reduce((n, r) => n + rate(r), 0) / rows.length;
  const behind = rows.filter((r) => rate(r) < 0.8 * avg).sort((a, b) => rate(a) - rate(b));
  const rest = rows
    .filter((r) => !behind.includes(r))
    .map((r, i) => ({ r, w: interest(r), i }))
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .map((x) => x.r);
  return [...behind, ...rest];
}

export async function homeBanners(interest?: AdInterest) {
  const s = await getAdSettings();
  const rows = fairOrder(await liveAds("banner"), interest).slice(0, s.banner.slots);
  return rows.map((r) => ({
    adId: r.id,
    pictureUrl: mediaUrl(r.pictureKey),
    by: r.shopName ?? r.sponsor ?? "Yene Store",
    shopCode: r.shopCode,
    productId: r.productPublicId,
    linkUrl: r.shopCode ? null : r.linkUrl,
  }));
}

/** The listing ads running now, in a different order each time, so each gets its share. */
export async function listingAds(interest?: AdInterest) {
  const rows = await liveAds("listing");
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j]!, rows[i]!];
  }
  // Shuffled first, so ads equally liked (or with personalised off) still take turns.
  return fairOrder(rows, interest);
}

/** The search ads for these search words, oldest first; the first that really matches shows. */
export async function searchAds(words: string) {
  const tokens = words.split(" ").filter(Boolean);
  if (tokens.length === 0) return [];
  const rows = await liveAds("search");
  return rows.filter((r) => r.words?.some((w) => tokens.includes(w)));
}

/** Ads of these ids whose shop this person works at: their own views and taps don't count. */
async function ownTeamAds(conn: Conn, adIds: number[], userId: number) {
  if (adIds.length === 0) return new Set<number>();
  const rows = await conn
    .select({ id: ads.id })
    .from(ads)
    .innerJoin(shopMembers, and(eq(shopMembers.shopId, ads.shopId), eq(shopMembers.userId, userId)))
    .where(inArray(ads.id, adIds));
  return new Set(rows.map((r) => r.id));
}

/** Counts each ad once per person per Addis day ("Saw it"). */
export async function recordSeen(ids: number[], userId: number) {
  if (ids.length === 0) return;
  const own = await ownTeamAds(db, ids, userId).catch(() => null);
  if (!own) return;
  const adIds = [...new Set(ids)].filter((id) => !own.has(id));
  if (adIds.length === 0) return;
  // Counting must never break the page the buyer opened (for example a lock clash with a switch change).
  await db
    .transaction(async (tx) => {
      const fresh = await tx
        .insert(adSeen)
        .values(
          adIds.map((adId) => ({
            adId,
            userId,
            day: sql`to_char(now() at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD')`,
          })),
        )
        .onConflictDoNothing()
        .returning({ adId: adSeen.adId });
      if (fresh.length)
        await tx
          .update(ads)
          .set({ seen: sql`${ads.seen} + 1` })
          .where(
            inArray(
              ads.id,
              fresh.map((f) => f.adId),
            ),
          );
    })
    .catch((err: unknown) => log.warn("ad views not counted", { err }));
}

/**
 * A buyer tapped an ad: counted once per person per Addis day. An order from that shop within
 * 7 days, while the ad still runs, counts that person once as "Ordered". The shop's own team
 * isn't counted.
 */
export async function recordTap(adId: number, userId: number) {
  const [ad] = await db
    .select({ id: ads.id, shopId: ads.shopId })
    .from(ads)
    .where(and(eq(ads.id, adId), live()));
  if (!ad) return;
  if ((await ownTeamAds(db, [adId], userId)).size) return;
  await db.transaction(async (tx) => {
    const rows = await tx.execute<{ ad_id: number }>(sql`
      insert into ad_taps (ad_id, user_id, shop_id) values (${adId}, ${userId}, ${ad.shopId})
      on conflict (ad_id, user_id) do update set tapped_at = now()
        where to_char(ad_taps.tapped_at at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD')
           <> to_char(now() at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD')
      returning ad_id`);
    if (rows.length)
      await tx
        .update(ads)
        .set({ tapped: sql`${ads.tapped} + 1` })
        .where(eq(ads.id, adId));
  });
}

/**
 * Called when an order is placed: the running ad this buyer last tapped for the shop in 7 days
 * counts them as "Ordered", once per person (a second order doesn't count again).
 */
export async function countAdOrder(tx: Tx, userId: number, shopId: number) {
  await tx.execute(sql`
    with t as (
      update ad_taps set ordered = true
      where (ad_id, user_id) = (
        select t.ad_id, t.user_id from ${adTaps} t
        join ${ads} a on a.id = t.ad_id
        where t.user_id = ${userId} and t.shop_id = ${shopId}
          and t.tapped_at > now() - interval '7 days'
          and a.status = 'approved' and a.ends_at > now()
        order by t.tapped_at desc limit 1)
        and not ordered
      returning ad_id)
    update ads set ordered = ordered + 1 where id in (select ad_id from t)`);
}

// ── Ended ads: the owner hears how it went ───────────────────

export async function adSweep(): Promise<{ told: number; started: number }> {
  // While ads are switched off their days are given back when they return (see switches.ts),
  // so an ad that "ended" meanwhile hasn't really ended, and one booked meanwhile hasn't started.
  if (!(await showingNow(db))) return { told: 0, started: 0 };
  const starting = await db
    .select({
      id: ads.id,
      place: ads.place,
      shopId: ads.shopId,
      endsAt: ads.endsAt,
      shopName: shops.name,
      shopCode: shops.code,
    })
    .from(ads)
    .innerJoin(shops, eq(shops.id, ads.shopId))
    .where(and(live(), isNull(ads.startToldAt)))
    .orderBy(asc(ads.startsAt), asc(ads.id))
    .limit(200);
  let started = 0;
  for (const r of starting) {
    await db.transaction(async (tx) => {
      // Ads switched off since the list was read: they get time back, so they haven't started.
      await lockAdsView(tx);
      if (!(await showingNow(tx))) return;
      const [mine] = await tx
        .update(ads)
        .set({ startToldAt: sql`now()` })
        .where(and(eq(ads.id, r.id), isNull(ads.startToldAt), live()))
        .returning({ id: ads.id, endsAt: ads.endsAt });
      if (!mine) return;
      started++;
      const until = momentBoth(mine.endsAt!);
      for (const o of await ownersOf(r.shopId!, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `ad${r.id}:started:${o}`,
          text: both(
            `Your ad is now running: ${PLACE_WORD[r.place].en} for ${r.shopName}, until ${until.en}.`,
            `ማስታወቂያዎ አሁን እየታየ ነው፦ ${PLACE_WORD[r.place].am} ለ${r.shopName}፣ እስከ ${until.am}።`,
          ),
          buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, r.shopCode) }]],
        });
    });
  }
  const rows = await db
    .select({
      id: ads.id,
      place: ads.place,
      shopId: ads.shopId,
      seen: ads.seen,
      tapped: ads.tapped,
      ordered: ads.ordered,
      shopName: shops.name,
      shopCode: shops.code,
    })
    .from(ads)
    .innerJoin(shops, eq(shops.id, ads.shopId))
    .where(and(eq(ads.status, "approved"), lte(ads.endsAt, sql`now()`), isNull(ads.endToldAt)))
    .orderBy(asc(ads.endsAt), asc(ads.id))
    .limit(200);
  let told = 0;
  for (const r of rows) {
    await db.transaction(async (tx) => {
      // Ads switched off since the list was read: this one gets time back, so it hasn't ended.
      await lockAdsView(tx);
      if (!(await showingNow(tx))) return;
      // Marked first, so two server copies can't both tell the owner.
      const [mine] = await tx
        .update(ads)
        .set({ endToldAt: sql`now()` })
        .where(
          and(
            eq(ads.id, r.id),
            isNull(ads.endToldAt),
            eq(ads.status, "approved"),
            lte(ads.endsAt, sql`now()`),
          ),
        )
        .returning({ id: ads.id });
      if (!mine) return;
      told++;
      for (const o of await ownersOf(r.shopId!, tx)) {
        const n = (x: number) => x.toLocaleString("en-US");
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `ad${r.id}:ended:${o}`,
          text: both(
            `Your ad has ended: ${PLACE_WORD[r.place].en} for ${r.shopName}. ${n(r.seen)} saw it, ${n(r.tapped)} tapped it, ${n(r.ordered)} ordered after tapping.`,
            `ማስታወቂያዎ አብቅቷል፦ ${PLACE_WORD[r.place].am} ለ${r.shopName}። ${n(r.seen)} አይተውታል፣ ${n(r.tapped)} ነክተውታል፣ ${n(r.ordered)} ከነኩ በኋላ አዝዘዋል።`,
          ),
          buttons: [[{ text: MY_ADS, url: manageAdsLink(env.TELEGRAM_BOT_USERNAME, r.shopCode) }]],
        });
      }
    });
  }
  return { told, started };
}
