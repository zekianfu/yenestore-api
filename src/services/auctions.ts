/**
 * Auctions (approved 1 January 2027, renders 7 and 8). A shop puts one piece aside, people bid, and
 * the highest bid wins it. The winner then has a day to finish a normal order at that price.
 *
 * Every change to an auction happens under its row lock, and its end is judged by the database
 * clock. Locks are always taken in this order: the person, the shop (for share), the auction, its
 * payment, stock.
 *
 * Before bidding a person pays a deposit (deposits.ts). Verified shops host for free; another shop
 * pays a fee for each auction, and it starts once the team has seen the money.
 */
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auctions,
  auditLog,
  bidLimits,
  bids,
  cheatFlags,
  orders,
  payments,
  platformSettings,
  productPhotos,
  products,
  requests,
  shopMembers,
  shops,
  users,
  variants,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { errorIn } from "../lib/i18n-errors";
import { randomId } from "../lib/ids";
import { log } from "../lib/logger";
import { both, etbBoth, momentBoth, type Both } from "../lib/say";
import { adminPaymentLink, auctionLink, manageAuctionLink } from "../lib/start-param";
import {
  addFlag,
  addStrike,
  bannedAccounts,
  banOf,
  onBan,
  openFlags,
  requireNotBanned,
  requireShopNotBanned,
} from "./bans";
import {
  checkers,
  cleanReference,
  DUPLICATE,
  getBilling,
  payMethods,
  refuseOwnPayment,
  type PayMethod,
} from "./billing";
import { heldFor, requireDeposit, walletOf } from "./deposit-wallet";
import { depositHere } from "./deposits";
import { kindOf } from "./kinds";
import { shopCard, shopCols } from "./marketplace";
import { seesProfit } from "./money";
import { assertNotBlocked, placeOrder, type PlaceOrderInput } from "./orders";
import { queueMessage } from "./queue";
import { reviewerName, worksAt } from "./reviews";
import { giveBack, putAside } from "./set-aside";
import { stockRecipients, type Shop } from "./shops";
import { mediaUrl, paperExists, receiptBelongsTo } from "./storage";
import { isOn, onSwitchedBack, requireOn } from "./switches";
import type { User } from "./users";

type Auction = typeof auctions.$inferSelect;
const MAX_SANTIM = 100_000_000_00;
/** A bid in the last minutes gives everyone this long to answer. */
export const LAST_MINUTES = 2;
/** The shop has this long to offer the piece to the next person. */
const DECIDE_HOURS = 48;
/** A shop that takes no orders (cars) has this long to say that the winner didn't buy. */
const SAY_DAYS = 14;
const OPEN_AT_ONCE = 20;
const MINUTE = 60_000;

// ── The team's rules ─────────────────────────────────────────

export interface AuctionRules {
  maxDays: number;
  finishHours: number;
  /** The deposit a bid needs, in percent of the bid. 0 = none. Running auctions keep the one they began with. */
  depositPct: number;
  /** What a shop without the verified badge pays for each auction. 0 = free for everyone. */
  hostFeeSantim: number;
  /** Shops with the verified badge host for free. */
  freeVerified: boolean;
}
type NumberRule = Exclude<keyof AuctionRules, "freeVerified">;
const RULE_LIMITS: Record<NumberRule, [number, number]> = {
  maxDays: [1, 30],
  finishHours: [2, 168],
  depositPct: [0, 50],
  hostFeeSantim: [0, 100_000_00],
};
const KEY = "auctions";

export async function auctionRules(conn: Conn = db): Promise<AuctionRules> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  const v = (row?.value ?? {}) as Partial<Record<keyof AuctionRules, unknown>>;
  const pick = (k: NumberRule, or: number) =>
    Number.isInteger(v[k]) && (v[k] as number) >= RULE_LIMITS[k][0] && (v[k] as number) <= RULE_LIMITS[k][1]
      ? (v[k] as number)
      : or;
  return {
    maxDays: pick("maxDays", 7),
    finishHours: pick("finishHours", 24),
    depositPct: pick("depositPct", 5),
    hostFeeSantim: pick("hostFeeSantim", 200_00),
    freeVerified: v.freeVerified !== false,
  };
}

export async function setAuctionRules(actorId: number, patch: Partial<AuctionRules>) {
  return db.transaction(async (tx) => {
    const next = { ...(await auctionRules(tx)), ...patch };
    if (next.hostFeeSantim % 100 !== 0) throw wrong("hostFeeSantim", "Use whole birr.");
    for (const k of Object.keys(RULE_LIMITS) as NumberRule[])
      if (!Number.isInteger(next[k]) || next[k] < RULE_LIMITS[k][0] || next[k] > RULE_LIMITS[k][1])
        throw new ApiError(
          422,
          "validation_failed",
          `Use a number from ${RULE_LIMITS[k][0]} to ${RULE_LIMITS[k][1]}.`,
          {
            [k]: "Out of range",
          },
        );
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: next, updatedBy: actorId })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: next, updatedBy: actorId, updatedAt: sql`now()` },
      });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.auction_rules",
      target: "setting:auctions",
      data: { ...next },
    });
    return next;
  });
}

// ── Who leads, and at what price ─────────────────────────────

export type Bidder = {
  userId: number;
  /** Their highest bid made by hand. */
  top: number;
  /** The most they would pay: their "Bid for me" limit, or the bid itself. */
  ceiling: number;
  /** When that ceiling was set: of two equal ones the earlier wins. */
  at: number;
};

/**
 * The leader and the price, from what everyone is ready to pay. The app bids one step at a time for
 * people with a limit, so the leader pays one step more than the next person's most, never more than
 * their own most, and never less than they bid by hand.
 */
export function standing(
  all: Bidder[],
  step: number,
): { leader: Bidder; price: number; next: Bidder | null } | null {
  const [leader, next] = [...all].sort((a, b) => b.ceiling - a.ceiling || a.at - b.at || a.userId - b.userId);
  if (!leader) return null;
  const price = next ? Math.max(leader.top, Math.min(leader.ceiling, next.ceiling + step)) : leader.top;
  return { leader, price, next: next ?? null };
}

async function biddersOf(tx: Tx, auctionId: number): Promise<Bidder[]> {
  // `made` counts the app's own bids too: a bid that was made stays made when its limit is dropped.
  const rows = await tx.execute<{
    user_id: number;
    top: number;
    made: number;
    at: Date;
    max: number | null;
    set_at: Date | null;
  }>(sql`
    select b.user_id,
      max(b.amount_santim) filter (where not b.auto) as top,
      max(b.amount_santim) as made,
      (array_agg(b.created_at order by b.amount_santim desc, b.id))[1] as at,
      l.max_santim as max, l.set_at
    from bids b left join bid_limits l on l.auction_id = b.auction_id and l.user_id = b.user_id
    where b.auction_id = ${auctionId} and b.removed_at is null
    group by b.user_id, l.max_santim, l.set_at`);
  return rows.map((r) => {
    const made = Number(r.made);
    const max = r.max === null ? 0 : Number(r.max);
    return {
      userId: Number(r.user_id),
      top: Number(r.top),
      ceiling: Math.max(made, max),
      at: new Date(max >= made ? r.set_at! : r.at).getTime(),
    };
  });
}

/** Works the auction out again after a bid, a new limit, or bids taken out. */
async function settle(tx: Tx, a: Auction): Promise<Auction> {
  const now = standing(await biddersOf(tx, a.id), a.stepSantim);
  // The bids the app made, shown like any other, so the list of bids explains the price.
  const shown = async (userId: number) => {
    const [r] = await tx
      .select({ top: sql<number>`max(${bids.amountSantim})`.mapWith(Number) })
      .from(bids)
      .where(and(eq(bids.auctionId, a.id), eq(bids.userId, userId), isNull(bids.removedAt)));
    return r?.top ?? 0;
  };
  if (now?.next) {
    const reached = Math.min(now.next.ceiling, now.price);
    if (reached > (await shown(now.next.userId)))
      await tx
        .insert(bids)
        .values({ auctionId: a.id, userId: now.next.userId, amountSantim: reached, auto: true });
  }
  if (now && now.price > (await shown(now.leader.userId)))
    await tx
      .insert(bids)
      .values({ auctionId: a.id, userId: now.leader.userId, amountSantim: now.price, auto: true });
  const [next] = await tx
    .update(auctions)
    .set({
      priceSantim: now?.price ?? null,
      leaderId: now?.leader.userId ?? null,
      bids: sql`(select count(*) from ${bids} where ${bids.auctionId} = ${a.id} and ${bids.removedAt} is null)`,
      updatedAt: sql`now()`,
    })
    .where(eq(auctions.id, a.id))
    .returning();
  return next!;
}

// ── Loading ──────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9]{10}$/;
const gone = () => new ApiError(404, "not_found", "This auction wasn't found.");

async function lockAuction(tx: Tx, where: SQL): Promise<Auction & { over: boolean; begun: boolean }> {
  const [row] = await tx.select().from(auctions).where(where).for("update");
  if (!row) throw gone();
  // Asked after the lock is held, so a bid that waited is judged by the time it is now.
  const [t] = await tx.execute<{ over: boolean; begun: boolean }>(
    sql`select clock_timestamp() >= ${row.endsAt.toISOString()}::timestamptz as over,
               clock_timestamp() >= ${row.startsAt.toISOString()}::timestamptz as begun`,
  );
  return { ...row, over: t!.over, begun: t!.begun };
}

const lockPerson = async (tx: Tx, user: User) => {
  const [now] = await tx.execute<{ phone: string | null }>(
    sql`select phone from users where id = ${user.id} for no key update`,
  );
  if (!now || now.phone !== user.phone)
    throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
};
async function lockShop(tx: Tx, shopId: number): Promise<Shop> {
  const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("share");
  if (!shop) throw gone();
  return shop;
}

/** The shop's own people, now or before, and anyone with the shop's or its team's number. */
export async function isShopsOwn(
  shop: Pick<Shop, "id" | "phone">,
  user: Pick<User, "id" | "phone">,
  conn: Conn = db,
) {
  if (await worksAt(shop.id, user.id, conn)) return true;
  if (!user.phone) return false;
  if (shop.phone === user.phone) return true;
  const [m] = await conn
    .select({ id: shopMembers.userId })
    .from(shopMembers)
    .innerJoin(users, eq(users.id, shopMembers.userId))
    .where(and(eq(shopMembers.shopId, shop.id), eq(users.phone, user.phone)))
    .limit(1);
  return !!m;
}

async function itemOf(a: Pick<Auction, "productId" | "variantId">, conn: Conn = db) {
  const [p] = await conn
    .select({
      publicId: products.publicId,
      name: products.name,
      description: products.description,
      facts: products.facts,
      options: variants.options,
      normalSantim: variants.priceSantim,
      costSantim: variants.costSantim,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(eq(variants.id, a.variantId));
  return p!;
}
const title = (i: { name: string; options: string[] }) => [i.name, ...i.options].join(", ");

// ── Making one ───────────────────────────────────────────────

export interface AuctionInput {
  productId: string;
  variantId: number;
  firstSantim: number;
  stepSantim: number;
  reserveSantim: number | null;
  buyNowSantim: number | null;
  /** Null = now. */
  startsAt: string | null;
  endsAt: string;
  /** The hosting fee, for a shop that has to pay it. */
  fee?: { method: PayMethod; reference: string; receiptKey: string; amountSantim: number } | null;
  /** Channels to post it in. Kept for later when the fee has to be checked first. */
  channels?: number[];
}

/** What this shop pays to host one auction. 0 = nothing. */
const hostFee = (shop: Pick<Shop, "verifiedAt">, rules: AuctionRules) =>
  rules.freeVerified && shop.verifiedAt ? 0 : rules.hostFeeSantim;

const wrong = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: "Check" });
const hourInAddis = (d: Date) =>
  Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone: "Africa/Addis_Ababa",
    }).format(d),
  );
const minuteInAddis = (d: Date) => d.getUTCMinutes();

/** Everything was fine: thrown to take a try back. */
class Fine extends Error {}

/** Before a shop sends money for it: would this auction be accepted? Nothing is kept. */
export async function checkAuction(shop: Shop, shopId: ShopId, actorId: number, input: AuctionInput) {
  try {
    await makeAuction(shop, shopId, actorId, { ...input, fee: null }, true);
  } catch (err) {
    if (!(err instanceof Fine)) throw err;
  }
}

export const createAuction = (shop: Shop, shopId: ShopId, actorId: number, input: AuctionInput) =>
  makeAuction(shop, shopId, actorId, input, false);

async function makeAuction(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  input: AuctionInput,
  onlyCheck: boolean,
) {
  // Once the fee is sent, what stands in the way is written down below instead of only said.
  const paid = input.fee != null;
  if (!paid) {
    await requireOn("auctions");
    if (shop.status !== "open") throw new ApiError(409, "shop_closed", "Open your shop first.");
  }
  for (const k of ["firstSantim", "stepSantim", "reserveSantim", "buyNowSantim"] as const) {
    const v = input[k];
    if (v !== null && (!Number.isInteger(v) || v <= 0 || v > MAX_SANTIM || v % 100 !== 0))
      throw wrong(k, "Use whole birr.");
  }
  if (input.reserveSantim !== null && input.reserveSantim < input.firstSantim)
    throw wrong("reserveSantim", "The lowest price can't be under the first price.");
  if (
    input.buyNowSantim !== null &&
    input.buyNowSantim < Math.max(input.firstSantim + input.stepSantim, input.reserveSantim ?? 0)
  )
    throw wrong("buyNowSantim", "The buy now price must be above the others.");
  const now = Date.now();
  const starts = input.startsAt ? new Date(input.startsAt) : new Date(now);
  let ends = new Date(input.endsAt);
  if (Number.isNaN(starts.getTime()) || starts.getTime() > now + 30 * 24 * 60 * MINUTE)
    throw wrong("startsAt", "Choose a start in the next 30 days.");
  const begin = Math.max(now, starts.getTime());
  const rules = await auctionRules();
  if (Number.isNaN(ends.getTime()) || (!paid && ends.getTime() < begin + 59 * MINUTE))
    throw wrong("endsAt", "An auction takes at least an hour.");
  // Once it is paid only the longest the rule can ever be: it may have been shortened meanwhile.
  if (ends.getTime() > begin + (paid ? RULE_LIMITS.maxDays[1] : rules.maxDays) * 24 * 60 * MINUTE + MINUTE)
    throw new ApiError(422, "validation_failed", `An auction takes at most ${rules.maxDays} days.`, {
      endsAt: "Check",
    });
  const h = hourInAddis(ends);
  if (h < 8 || h > 22 || (h === 22 && minuteInAddis(ends) > 0))
    throw wrong("endsAt", "It must end between 08:00 and 22:00, when people are awake.");
  // It was fine before the shop went to pay. The minutes that took aren't counted against it: it
  // starts when the team sees the money, and movedEnd keeps its length and the hours of the day.
  if (paid && ends.getTime() < begin + 60 * MINUTE) ends = new Date(begin + 60 * MINUTE);
  const fee = input.fee ? { ...input.fee, reference: cleanReference(input.fee.reference) } : null;
  if (fee) {
    if (!payMethods(await getBilling()).includes(fee.method)) throw wrong("method", "Choose how you paid.");
    if (!receiptBelongsTo(fee.receiptKey, shopId) || !(await paperExists(fee.receiptKey, true)))
      throw new ApiError(422, "validation_failed", "The receipt photo didn't arrive. Add it again.", {
        receipt: "Missing",
      });
  }

  const make = async (tx: Tx) => {
    if (paid) await requireOn("auctions");
    const at = await lockShop(tx, shop.id);
    if (at.status !== "open") throw new ApiError(409, "shop_closed", "Open your shop first.");
    await requireShopNotBanned(shop.id, "auction", tx);
    const [v] = await tx
      .select({ id: variants.id, productId: products.id, active: variants.active, status: products.status })
      .from(variants)
      .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
      .where(
        inShop(
          variants.shopId,
          shopId,
          eq(variants.id, input.variantId),
          eq(products.publicId, input.productId),
          isNull(products.deletedAt),
          isNull(products.platformHiddenAt),
        ),
      );
    if (!v || !v.active || v.status !== "active")
      throw new ApiError(409, "conflict", "Buyers can't see this item, so it can't be auctioned.");
    // One shop's auctions are made one at a time, so the limit below sees them all.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:auctions:" + shop.id}))`);
    const mine = await tx
      .select({ variantId: auctions.variantId })
      .from(auctions)
      .where(
        inShop(
          auctions.shopId,
          shopId,
          inArray(auctions.status, ["paying", "open", "checking", "won", "lapsed"]),
        ),
      );
    if (mine.some((m) => m.variantId === v.id))
      throw new ApiError(409, "conflict", "This item already has an auction that isn't finished.");
    if (mine.length >= OPEN_AT_ONCE)
      throw new ApiError(409, "conflict", `At most ${OPEN_AT_ONCE} auctions at a time.`);
    const due = hostFee(at, rules);
    if (due > 0 && !fee && !onlyCheck)
      throw new ApiError(409, "conflict", "Hosting an auction costs a fee.", {
        fee: "Due",
        amountSantim: due,
      });
    if (!(await putAside(tx, shopId, v.id, 1)))
      throw new ApiError(409, "out_of_stock", "None of this item is free. Check the stock.");
    if (onlyCheck) throw new Fine();
    const [a] = await tx
      .insert(auctions)
      .values({
        publicId: randomId(10),
        shopId,
        productId: v.productId,
        variantId: v.id,
        firstSantim: input.firstSantim,
        stepSantim: input.stepSantim,
        reserveSantim: input.reserveSantim,
        buyNowSantim: input.buyNowSantim,
        startsAt: new Date(begin),
        endsAt: ends,
        createdBy: actorId,
        depositPct: rules.depositPct,
        ...(due > 0 ? { status: "paying" as const, postTo: input.channels ?? [] } : {}),
      })
      .returning();
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "auction.start",
      target: `auction:${a!.id}`,
      data: { first: input.firstSantim, ends: ends.toISOString(), ...(due > 0 ? { fee: due } : {}) },
    });
    // The money is sent by now, so it is always written down. A badge that came meanwhile makes the
    // auction free and the fee goes back; with a new price the team decides about what was sent.
    if (fee) {
      const [pay] = await tx
        .insert(payments)
        .values({
          kind: "hosting",
          shopId,
          auctionId: a!.id,
          amountSantim: fee.amountSantim,
          method: fee.method,
          reference: fee.reference,
          receiptKey: fee.receiptKey,
          submittedBy: actorId,
          ...(due === 0
            ? { status: "to_refund" as const, note: "The shop got its badge: this auction is free." }
            : {}),
        })
        .returning({ id: payments.id });
      const item = title(await itemOf(a!, tx));
      const sum = etbBoth(fee.amountSantim);
      const now = etbBoth(due);
      if (due === 0)
        await tellShop(
          tx,
          a!,
          "free",
          both(
            `Your shop has the badge, so this auction is free: ${item}\nWe will send your fee back.`,
            `ሱቅዎ ባጅ ስላለው ይህ ጨረታ ነፃ ነው፦ ${item}\nክፍያዎን መልሰን እንልካለን።`,
          ),
        );
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pay${pay!.id}:staff:${id}`,
          text:
            due === 0
              ? both(
                  `Fee to send back: ${at.name}, ${sum.en}. Check that it arrived, then send it back. The shop has the badge now, so its auction is free.`,
                  `የሚመለስ ክፍያ፦ ${at.name}፣ ${sum.am}። መድረሱን ያረጋግጡና ይመልሱ። ሱቁ አሁን ባጅ ስላለው ጨረታው ነፃ ነው።`,
                )
              : fee.amountSantim === due
                ? both(
                    `New payment to check: ${at.name}, ${sum.en} to host an auction (${item}). It starts when you confirm it.`,
                    `የሚረጋገጥ አዲስ ክፍያ፦ ${at.name}፣ ጨረታ ለማካሄድ ${sum.am} (${item})። ሲያረጋግጡ ይጀምራል።`,
                  )
                : both(
                    `New payment to check: ${at.name}, ${sum.en} to host an auction (${item}). The fee is ${now.en} now. Confirm it, or send it back.`,
                    `የሚረጋገጥ አዲስ ክፍያ፦ ${at.name}፣ ጨረታ ለማካሄድ ${sum.am} (${item})። ክፍያው አሁን ${now.am} ነው። ያረጋግጡ ወይም ይመልሱ።`,
                  ),
          buttons: [
            [{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(env.TELEGRAM_BOT_USERNAME, pay!.id) }],
          ],
        });
    }
    return a!;
  };
  try {
    return await db.transaction(make);
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    if (!fee || !(err instanceof ApiError)) throw err;
    return keepFee(shop, shopId, actorId, input, { ...fee, begin: new Date(begin), ends }, err);
  }
}

/**
 * The shop sent the fee, and meanwhile the auction became impossible: the last piece was sold, the
 * item was hidden, the shop was banned. The auction is kept as stopped, with the reason, and the money
 * goes on the list to send back. Nothing of it is ever lost without a trace.
 */
async function keepFee(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  input: AuctionInput,
  fee: NonNullable<AuctionInput["fee"]> & { begin: Date; ends: Date },
  why: ApiError,
) {
  const reason = why.message.slice(0, 200);
  try {
    return await db.transaction(async (tx) => {
      const [v] = await tx
        .select({ id: variants.id, productId: products.id })
        .from(variants)
        .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
        .where(
          inShop(
            variants.shopId,
            shopId,
            eq(variants.id, input.variantId),
            eq(products.publicId, input.productId),
          ),
        );
      if (!v) throw why;
      const [a] = await tx
        .insert(auctions)
        .values({
          publicId: randomId(10),
          shopId,
          productId: v.productId,
          variantId: v.id,
          firstSantim: input.firstSantim,
          stepSantim: input.stepSantim,
          reserveSantim: input.reserveSantim,
          buyNowSantim: input.buyNowSantim,
          startsAt: fee.begin,
          endsAt: fee.ends,
          createdBy: actorId,
          status: "stopped",
          stoppedBy: "system",
          stopReason: reason,
        })
        .returning();
      const [pay] = await tx
        .insert(payments)
        .values({
          kind: "hosting",
          shopId,
          auctionId: a!.id,
          amountSantim: fee.amountSantim,
          method: fee.method,
          reference: fee.reference,
          receiptKey: fee.receiptKey,
          submittedBy: actorId,
          status: "to_refund",
          note: reason,
        })
        .returning({ id: payments.id });
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: actorId,
        action: "auction.start",
        target: `auction:${a!.id}`,
        data: { refused: reason, fee: fee.amountSantim },
      });
      const item = title(await itemOf(a!, tx));
      const sum = etbBoth(fee.amountSantim);
      await tellShop(
        tx,
        a!,
        "refused",
        both(
          `This auction can't start: ${item}\n\n${reason}\n\nWe will send your fee back.`,
          `ይህ ጨረታ ሊጀመር አይችልም፦ ${item}\n\n${errorIn("am", reason)}\n\nክፍያዎን መልሰን እንልካለን።`,
        ),
      );
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pay${pay!.id}:staff:${id}`,
          text: both(
            `Fee to send back: ${shop.name}, ${sum.en}. Check that it arrived, then send it back. The auction can't start: ${reason}`,
            `የሚመለስ ክፍያ፦ ${shop.name}፣ ${sum.am}። መድረሱን ያረጋግጡና ይመልሱ። ጨረታው ሊጀመር አይችልም፦ ${errorIn("am", reason)}`,
          ),
          buttons: [
            [{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(env.TELEGRAM_BOT_USERNAME, pay!.id) }],
          ],
        });
      return a!;
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    throw err;
  }
}

/** What this shop pays for an auction today: shown to the team beside what it sent. */
export async function hostFeeNow(shopId: number): Promise<number> {
  const [shop] = await db.select({ verifiedAt: shops.verifiedAt }).from(shops).where(eq(shops.id, shopId));
  return shop ? hostFee(shop, await auctionRules()) : 0;
}

/**
 * When it ends if it starts only now: as long as the shop had chosen. An end at night moves to the
 * next morning, never closer.
 */
export function movedEnd(starts: Date, ends: Date, now: Date): Date {
  const late = now.getTime() - starts.getTime();
  if (late <= 0) return ends;
  const end = new Date(ends.getTime() + late);
  const addis = new Date(end.getTime() + 3 * 3_600_000);
  const h = addis.getUTCHours() + addis.getUTCMinutes() / 60;
  if (h >= 8 && h <= 22) return end;
  const morning = new Date(addis);
  if (h > 22) morning.setUTCDate(morning.getUTCDate() + 1);
  morning.setUTCHours(8, 0, 0, 0);
  return new Date(morning.getTime() - 3 * 3_600_000);
}

const hostedBy = async (paymentId: number) => {
  const [p] = await db
    .select({ shopId: payments.shopId, auctionId: payments.auctionId })
    .from(payments)
    .where(and(eq(payments.id, paymentId), eq(payments.kind, "hosting")));
  if (!p) throw new ApiError(404, "not_found", "Payment not found.");
  return { shopId: p.shopId!, auctionId: p.auctionId! };
};

/** The team saw the hosting fee: the auction starts (called by billing.ts confirmPayment). */
export async function confirmHosting(paymentId: number, staffId: number): Promise<number> {
  const at = await hostedBy(paymentId);
  return db.transaction(async (tx) => {
    const shop = await lockShop(tx, at.shopId);
    const a = await lockAuction(tx, eq(auctions.id, at.auctionId));
    const [p] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update");
    if (p!.status !== "waiting") throw new ApiError(409, "conflict", "This payment was already checked.");
    await refuseOwnPayment(tx, p!, staffId);
    if (a.status !== "paying" || shop.status !== "open")
      throw new ApiError(
        409,
        "conflict",
        'This auction can\'t start any more. Reject this payment with "Money received, send it back" on.',
      );
    await requireShopNotBanned(shop.id, "auction", tx);
    const now = new Date();
    const [on] = await tx
      .update(auctions)
      .set({
        status: "open",
        startsAt: a.startsAt.getTime() > now.getTime() ? a.startsAt : now,
        endsAt: movedEnd(a.startsAt, a.endsAt, now),
        updatedAt: sql`now()`,
      })
      .where(eq(auctions.id, a.id))
      .returning();
    await tx
      .update(payments)
      .set({ status: "confirmed", decidedBy: staffId, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(payments.id, paymentId));
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: staffId,
      action: "billing.confirm",
      target: `payment:${paymentId}`,
      data: { auction: a.id },
    });
    const item = title(await itemOf(a, tx));
    const ends = momentBoth(on!.endsAt);
    await tellShop(
      tx,
      a,
      "started",
      both(
        `Payment received, thank you. Your auction is on: ${item}\nIt ends ${ends.en}.`,
        `ክፍያው ደርሷል፣ እናመሰግናለን። ጨረታዎ ተከፍቷል፦ ${item}\nየሚያበቃው፦ ${ends.am}`,
      ),
    );
    return paymentId;
  });
}

/** The team didn't find the money, or doesn't accept the auction and sends the fee back. */
export async function rejectHosting(
  paymentId: number,
  staffId: number,
  reason: string,
  refund: boolean,
): Promise<number> {
  const at = await hostedBy(paymentId);
  return db.transaction(async (tx) => {
    await lockShop(tx, at.shopId);
    const a = await lockAuction(tx, eq(auctions.id, at.auctionId));
    const [p] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update");
    if (p!.status !== "waiting") throw new ApiError(409, "conflict", "This payment was already checked.");
    await refuseOwnPayment(tx, p!, staffId);
    await tx
      .update(payments)
      .set({
        status: refund ? "to_refund" : "rejected",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        note: reason,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, paymentId));
    if (a.status === "paying")
      await endUnsold(tx, a, "stopped", { stoppedBy: "platform", stopReason: reason.slice(0, 200) });
    await tx.insert(auditLog).values({
      shopId: a.shopId,
      actorUserId: staffId,
      action: "billing.reject",
      target: `payment:${paymentId}`,
      data: { note: reason, refund, auction: a.id },
    });
    const item = title(await itemOf(a, tx));
    await tellShop(
      tx,
      a,
      "refused",
      refund
        ? both(
            `We can't host this auction: ${item}\n\nReason: ${reason}\n\nWe will send your fee back.`,
            `ይህን ጨረታ ማካሄድ አንችልም፦ ${item}\n\nምክንያት፦ ${reason}\n\nክፍያዎን መልሰን እንልካለን።`,
          )
        : both(
            `We couldn't find your hosting fee: ${item}\n\nReason: ${reason}\n\nYou can start the auction again with the right details.`,
            `የጨረታ ክፍያዎን ማግኘት አልቻልንም፦ ${item}\n\nምክንያት፦ ${reason}\n\nትክክለኛውን መረጃ አስገብተው ጨረታውን እንደገና መጀመር ይችላሉ።`,
          ),
    );
    return paymentId;
  });
}

// ── Bidding ──────────────────────────────────────────────────

const nextBid = (a: Auction) => (a.priceSantim === null ? a.firstSantim : a.priceSantim + a.stepSantim);

function mustBeOpen(a: Auction & { over: boolean; begun: boolean }) {
  if (a.status === "paying") throw gone();
  if (a.status === "stopped") throw new ApiError(409, "conflict", "This auction was stopped.");
  if (a.status !== "open" || a.over) throw new ApiError(409, "conflict", "This auction has ended.");
  if (!a.begun) throw new ApiError(409, "conflict", "This auction hasn't started yet.");
}

async function mayTakePart(tx: Tx, a: Pick<Auction, "shopId">, shop: Shop, user: User) {
  if (shop.status !== "open")
    throw new ApiError(409, "shop_closed", "This shop isn't taking orders right now.");
  await requireNotBanned(user, "auction", tx);
  await assertNotBlocked(tx, trustedShopId(a.shopId), user);
  if (await isShopsOwn(shop, user, tx))
    throw new ApiError(403, "forbidden", "People who work at the shop can't bid on its items.");
}
const needPhone = (user: User) => {
  if (!user.phone || !user.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number so the shop can reach you.");
};

export async function placeBid(
  user: User,
  publicId: string,
  input: { amountSantim: number; maxSantim: number | null; sure: boolean },
) {
  if (!ID_RE.test(publicId)) throw gone();
  await requireOn("auctions");
  needPhone(user);
  const { amountSantim: amount, maxSantim: max } = input;
  for (const v of [amount, max])
    if (v !== null && (!Number.isInteger(v) || v <= 0 || v > MAX_SANTIM || v % 100 !== 0))
      throw wrong("amountSantim", "Use whole birr.");
  if (max !== null && max < amount) throw wrong("maxSantim", "The most you'd pay can't be under your bid.");
  const [found] = await db
    .select({ shopId: auctions.shopId })
    .from(auctions)
    .where(eq(auctions.publicId, publicId));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    await lockPerson(tx, user);
    const shop = await lockShop(tx, found.shopId);
    await mayTakePart(tx, found, shop, user);
    const a = await lockAuction(tx, eq(auctions.publicId, publicId));
    mustBeOpen(a);
    const before = a.leaderId;
    // The limit stays under the buy now price: above it, buying now is cheaper.
    const limit = max !== null && a.buyNowSantim !== null ? Math.min(max, a.buyNowSantim - 100) : max;
    if (before === user.id) {
      // Already the highest: only the secret limit can change, never the price they pay.
      if (max === null || max < a.priceSantim!)
        throw new ApiError(409, "conflict", "Yours is the highest bid already.", { leading: true });
      await requireDeposit(tx, user.id, a, Math.max(a.priceSantim!, limit!));
    } else {
      const least = nextBid(a);
      if (amount < least)
        throw new ApiError(409, "price_changed", "Someone bid more. Look at the new price.", {
          nextSantim: least,
        });
      if (a.buyNowSantim !== null && amount >= a.buyNowSantim)
        throw new ApiError(409, "conflict", "You can buy it now for less than that.", {
          buyNowSantim: a.buyNowSantim,
        });
      // A slip of the finger (one zero too many) is asked about once more.
      if (!input.sure && amount >= least * 5)
        throw new ApiError(422, "validation_failed", "This is much more than the next bid. Is it right?", {
          sure: "Needed",
        });
      await requireDeposit(tx, user.id, a, Math.max(amount, limit ?? 0));
      await tx.insert(bids).values({ auctionId: a.id, userId: user.id, amountSantim: amount });
    }
    // The leader can also lower it, down to what they pay now.
    if (limit !== null && (before === user.id || limit > amount))
      await tx
        .insert(bidLimits)
        .values({ auctionId: a.id, userId: user.id, maxSantim: limit })
        .onConflictDoUpdate({
          target: [bidLimits.auctionId, bidLimits.userId],
          set: { maxSantim: limit, setAt: sql`clock_timestamp()` },
        });
    if (before === user.id) return;
    const next = await settle(tx, a);
    const [moved] = await tx
      .update(auctions)
      .set({
        endsAt: sql`greatest(${auctions.endsAt}, clock_timestamp() + make_interval(mins => ${LAST_MINUTES}))`,
      })
      .where(eq(auctions.id, a.id))
      .returning();
    await watchBid(tx, a, next, user, amount);
    if (before !== null && next.leaderId !== before) await tellOutbid(tx, moved!, before);
  });
  return auctionView(publicId, user);
}

/** Takes back "Bid for me". Bids already made stay. */
export async function dropLimit(user: User, publicId: string) {
  await db.transaction(async (tx) => {
    const a = await lockAuction(tx, eq(auctions.publicId, publicId));
    await tx.delete(bidLimits).where(and(eq(bidLimits.auctionId, a.id), eq(bidLimits.userId, user.id)));
  });
  return auctionView(publicId, user);
}

async function tellOutbid(tx: Tx, a: Auction, userId: number) {
  const item = title(await itemOf(a, tx));
  const price = etbBoth(a.priceSantim!);
  const ends = momentBoth(a.endsAt);
  const left = a.endsAt.getTime() - Date.now();
  const night = hourInAddis(new Date()) >= 22 || hourInAddis(new Date()) < 7;
  const nextPrice = etbBoth(nextBid(a));
  // At most one every 10 minutes, and always when the end is near.
  const turn = left < 10 * MINUTE ? `now${a.bids}` : String(Math.floor(Date.now() / (10 * MINUTE)));
  await queueMessage(tx, {
    chatId: userId,
    dedupeKey: `auc${a.id}:over:${userId}:${turn}`,
    silent: night,
    text: both(
      `Someone bid more\n${item}\nHighest bid: ${price.en}\nIt ends ${ends.en}.`,
      `ሌላ ሰው የበለጠ ዋጋ ሰጥቷል\n${item}\nከፍተኛው ዋጋ፦ ${price.am}\nየሚያበቃው፦ ${ends.am}`,
    ),
    buttons: [
      [
        {
          text: both(`Bid ${nextPrice.en}`, `${nextPrice.am} ይስጡ`),
          url: auctionLink(env.TELEGRAM_BOT_USERNAME, a.publicId),
        },
      ],
    ],
  });
}

/** Ends the auction at once at the shop's "buy now" price. */
export async function buyNow(user: User, publicId: string) {
  if (!ID_RE.test(publicId)) throw gone();
  await requireOn("auctions");
  needPhone(user);
  const [found] = await db
    .select({ shopId: auctions.shopId })
    .from(auctions)
    .where(eq(auctions.publicId, publicId));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    await lockPerson(tx, user);
    const shop = await lockShop(tx, found.shopId);
    await mayTakePart(tx, found, shop, user);
    const a = await lockAuction(tx, eq(auctions.publicId, publicId));
    mustBeOpen(a);
    if (a.buyNowSantim === null || (a.priceSantim ?? 0) >= a.buyNowSantim)
      throw new ApiError(409, "conflict", "It can't be bought at once any more. You can still bid.");
    await requireDeposit(tx, user.id, a, a.buyNowSantim);
    await win(tx, a, shop, user.id, a.buyNowSantim, 1);
  });
  return auctionView(publicId, user);
}

// ── What looks wrong while people bid ────────────────────────

/** Warnings that make the result wait for the team. The others are only for them to see. */
const HOLDS = ["jump", "only_this_shop", "same_pair"];

async function watchBid(tx: Tx, before: Auction, after: Auction, user: User, amount: number) {
  const about = {
    area: "auction" as const,
    about: `auction:${after.id}`,
    userId: user.id,
    shopId: after.shopId,
  };
  // A first price is often very low, so a big step counts only above what the item normally costs.
  if (
    before.priceSantim !== null &&
    amount >= before.priceSantim * 3 &&
    amount > (await itemOf(after, tx)).normalSantim
  )
    await addFlag(tx, { ...about, kind: "jump", data: { from: before.priceSantim, to: amount } });
  const [r] = await tx.execute<{ here: number; elsewhere: number; bought: number; days: number }>(sql`
    select
      (select count(distinct b.auction_id) from bids b join auctions a on a.id = b.auction_id
        where b.user_id = ${user.id} and a.shop_id = ${after.shopId})::int as here,
      (select count(distinct b.auction_id) from bids b join auctions a on a.id = b.auction_id
        where b.user_id = ${user.id} and a.shop_id <> ${after.shopId})::int as elsewhere,
      (select count(*) from orders where buyer_id = ${user.id} and status = 'delivered')::int as bought,
      extract(epoch from now() - (select created_at from users where id = ${user.id})) / 86400 as days`);
  const n = {
    here: Number(r!.here),
    elsewhere: Number(r!.elsewhere),
    bought: Number(r!.bought),
    days: Number(r!.days),
  };
  if (n.here >= 4 && n.elsewhere === 0 && n.bought === 0)
    await addFlag(tx, { ...about, kind: "only_this_shop", data: { auctions: n.here } });
  if (n.days < 2 && n.bought === 0 && amount >= 20_000_00)
    await addFlag(tx, { ...about, kind: "new_account", data: { days: Math.floor(n.days), amount } });
}

/** Two people who bid each other up in several auctions of this shop, and neither ever bought. */
async function watchPairs(tx: Tx, a: Auction) {
  const pairs = await tx.execute<{ one: number; two: number; n: number }>(sql`
    with people as (select distinct b.auction_id, b.user_id from bids b join auctions x on x.id = b.auction_id
                    where x.shop_id = ${a.shopId} and b.removed_at is null)
    select p.user_id as one, q.user_id as two, count(*)::int as n
    from people p join people q on q.auction_id = p.auction_id and q.user_id > p.user_id
    where exists (select 1 from people h where h.auction_id = ${a.id} and h.user_id = p.user_id)
      and exists (select 1 from people h where h.auction_id = ${a.id} and h.user_id = q.user_id)
      and not exists (select 1 from orders o where o.buyer_id in (p.user_id, q.user_id) and o.status = 'delivered')
    group by 1, 2 having count(*) >= 4 limit 5`);
  for (const p of pairs)
    await addFlag(tx, {
      area: "auction",
      kind: "same_pair",
      about: `auction:${a.id}`,
      userId: Number(p.one),
      shopId: a.shopId,
      data: { with: Number(p.two), auctions: Number(p.n) },
    });
}

async function mustWait(tx: Tx, auctionId: number): Promise<boolean> {
  const [f] = await tx
    .select({ id: cheatFlags.id })
    .from(cheatFlags)
    .where(
      and(
        eq(cheatFlags.about, `auction:${auctionId}`),
        eq(cheatFlags.status, "open"),
        inArray(cheatFlags.kind, HOLDS),
      ),
    )
    .limit(1);
  return !!f;
}

// ── The end ──────────────────────────────────────────────────

/** Gives the piece to someone: they have the team's number of hours to finish the order. */
async function win(tx: Tx, a: Auction, shop: Shop, userId: number, santim: number, offer: number) {
  const { finishHours } = await auctionRules(tx);
  const [w] = await tx
    .update(auctions)
    .set({
      status: "won",
      winnerId: userId,
      winSantim: santim,
      offers: offer,
      winUntil: sql`now() + make_interval(hours => ${finishHours})`,
      winBlockedAt: null,
      remindedAt: null,
      checkUntil: null,
      updatedAt: sql`now()`,
    })
    .where(eq(auctions.id, a.id))
    .returning();
  const item = title(await itemOf(a, tx));
  const price = etbBoth(santim);
  const until = momentBoth(w!.winUntil!);
  const link = auctionLink(env.TELEGRAM_BOT_USERNAME, a.publicId);
  const asks = (await kindOf(shop.type)).mode === "ask";
  await queueMessage(tx, {
    chatId: userId,
    dedupeKey: `auc${a.id}:won:${offer}`,
    text:
      offer > 1
        ? both(
            `You can still have it\n${item} for ${price.en}, your own bid.\nTake it before ${until.en}. If you don't want it, do nothing.`,
            `አሁንም ሊያገኙት ይችላሉ\n${item} በ${price.am}፣ እርስዎ በሰጡት ዋጋ።\nከ${until.am} በፊት ይውሰዱት። ካልፈለጉ ምንም አያድርጉ።`,
          )
        : both(
            `You won! 🎉\n${item} for ${price.en}.\nFinish your order before ${until.en}. ${asks ? "The shop will call you." : "You pay when you get it."}`,
            `አሸንፈዋል! 🎉\n${item} በ${price.am}።\nትዕዛዝዎን ከ${until.am} በፊት ያጠናቅቁ። ${asks ? "ሱቁ ይደውልልዎታል።" : "የሚከፍሉት ሲረከቡ ነው።"}`,
          ),
    buttons: [[{ text: both("Finish my order", "ትዕዛዜን አጠናቅቅ"), url: link }]],
  });
  const [u] = await tx
    .select({ f: users.firstName, l: users.lastName })
    .from(users)
    .where(eq(users.id, userId));
  const name = reviewerName(u!.f, u!.l);
  await tellShop(
    tx,
    a,
    `won:${offer}`,
    both(
      `Your auction ended: ${item}\n${name} ${offer > 1 ? "was offered it" : "won"} at ${price.en}. They have until ${until.en} to finish the order.`,
      `ጨረታዎ አብቅቷል፦ ${item}\n${offer > 1 ? `ለ${name} ቀርቦላቸዋል` : `${name} አሸንፈዋል`}፣ ዋጋ ${price.am}። ትዕዛዙን ለማጠናቀቅ እስከ ${until.am} ጊዜ አላቸው።`,
    ),
  );
  if (offer === 1) await tellLosers(tx, w!, item);
  return w!;
}

async function tellShop(tx: Tx, a: Auction, step: string, text: Both) {
  const [shop] = await tx.select({ code: shops.code }).from(shops).where(eq(shops.id, a.shopId));
  for (const chatId of await stockRecipients(trustedShopId(a.shopId), tx))
    await queueMessage(tx, {
      chatId,
      dedupeKey: `auc${a.id}:shop:${step}:${chatId}`,
      text,
      buttons: [
        [
          {
            text: both("See the auction", "ጨረታውን ይመልከቱ"),
            url: manageAuctionLink(env.TELEGRAM_BOT_USERNAME, shop!.code, a.id),
          },
        ],
      ],
    });
}

/** Everyone else who bid hears the end once, in the slow lane, so order alerts never wait for it. */
async function tellLosers(tx: Tx, a: Auction, item: string, stopped?: string) {
  const people = await tx
    .selectDistinct({ id: bids.userId })
    .from(bids)
    .where(
      and(
        eq(bids.auctionId, a.id),
        isNull(bids.removedAt),
        a.winnerId ? ne(bids.userId, a.winnerId) : undefined,
      ),
    )
    .limit(2000);
  const price = a.winSantim ? etbBoth(a.winSantim) : null;
  for (const p of people)
    await queueMessage(tx, {
      chatId: p.id,
      // The followers' lane (runner.ts): "f" and a number.
      dedupeKey: `f${a.shopId}:auction${a.id}:${stopped !== undefined ? "stop:" : ""}${p.id}`,
      silent: true,
      text:
        stopped !== undefined
          ? both(
              `The auction was stopped: ${item}\n${stopped}\nYou don't have to do anything.`,
              `ጨረታው ቆሟል፦ ${item}\n${stopped}\nምንም ማድረግ አያስፈልግዎትም።`,
            )
          : price
            ? both(
                `The auction ended: ${item}\nIt went for ${price.en}.`,
                `ጨረታው አብቅቷል፦ ${item}\nየተሸጠው በ${price.am} ነው።`,
              )
            : both(`The auction ended: ${item}\nIt wasn't sold.`, `ጨረታው አብቅቷል፦ ${item}\nአልተሸጠም።`),
    });
}

/** No sale: the piece goes back on the shelf. */
async function endUnsold(
  tx: Tx,
  a: Auction,
  status: "unsold" | "stopped",
  extra: Partial<typeof auctions.$inferInsert> = {},
) {
  await giveBack(tx, trustedShopId(a.shopId), a.variantId, 1);
  const [n] = await tx
    .update(auctions)
    .set({ status, winUntil: null, checkUntil: null, updatedAt: sql`now()`, ...extra })
    .where(eq(auctions.id, a.id))
    .returning();
  return n!;
}

/** Finishes an auction whose time is over. Safe to call at any moment, from anywhere. */
export async function closeIfOver(id: number): Promise<void> {
  if (!(await isOn("auctions"))) return;
  const [found] = await db.select({ shopId: auctions.shopId }).from(auctions).where(eq(auctions.id, id));
  if (!found) return;
  await db.transaction(async (tx) => {
    const shop = await lockShop(tx, found.shopId);
    const a = await lockAuction(tx, eq(auctions.id, id));
    if (a.status === "open" && a.over) {
      if (a.priceSantim === null || (a.reserveSantim !== null && a.priceSantim < a.reserveSantim)) {
        const n = await endUnsold(tx, a, "unsold");
        const item = title(await itemOf(a, tx));
        await tellShop(
          tx,
          a,
          "unsold",
          a.priceSantim === null
            ? both(
                `Your auction ended: ${item}\nNobody bid. You can start it again.`,
                `ጨረታዎ አብቅቷል፦ ${item}\nማንም ዋጋ አልሰጠም። እንደገና መጀመር ይችላሉ።`,
              )
            : both(
                `Your auction ended: ${item}\nThe highest bid, ${etbBoth(a.priceSantim).en}, was under your lowest price. You can start it again.`,
                `ጨረታዎ አብቅቷል፦ ${item}\nከፍተኛው ዋጋ ${etbBoth(a.priceSantim).am} ከዝቅተኛ ዋጋዎ በታች ነበር። እንደገና መጀመር ይችላሉ።`,
              ),
        );
        await tellLosers(tx, n, item);
        return;
      }
      await watchPairs(tx, a);
      if (await mustWait(tx, a.id)) {
        await tx
          .update(auctions)
          .set({ status: "checking", checkUntil: sql`now() + interval '24 hours'`, updatedAt: sql`now()` })
          .where(eq(auctions.id, a.id));
        return;
      }
      await win(tx, a, shop, a.leaderId!, a.priceSantim, 1);
    } else if (a.status === "checking") {
      const late = a.checkUntil !== null && a.checkUntil.getTime() <= Date.now();
      if (!late && (await mustWait(tx, a.id))) return;
      // Bids may have been taken out while the team looked.
      if (
        a.leaderId === null ||
        a.priceSantim === null ||
        (a.reserveSantim !== null && a.priceSantim < a.reserveSantim)
      ) {
        const n = await endUnsold(tx, a, "unsold");
        const item = title(await itemOf(a, tx));
        await tellShop(
          tx,
          a,
          "unsold",
          both(
            `Your auction ended: ${item}\nOur team took bids out, so it wasn't sold. You can start it again.`,
            `ጨረታዎ አብቅቷል፦ ${item}\nቡድናችን የተሰጡ ዋጋዎችን ስላወጣ አልተሸጠም። እንደገና መጀመር ይችላሉ።`,
          ),
        );
        await tellLosers(tx, n, item);
        return;
      }
      await win(tx, a, shop, a.leaderId, a.priceSantim, 1);
    }
  });
}

/** The winner didn't finish in time. Only the first winner had promised to buy. */
async function winnerLate(id: number) {
  const [found] = await db.select({ shopId: auctions.shopId }).from(auctions).where(eq(auctions.id, id));
  await db.transaction(async (tx) => {
    await lockShop(tx, found!.shopId);
    const a = await lockAuction(tx, eq(auctions.id, id));
    if (a.status !== "won" || !a.winUntil || a.winUntil.getTime() > Date.now()) return;
    await tx
      .update(auctions)
      .set({
        status: "lapsed",
        winUntil: sql`now() + make_interval(hours => ${DECIDE_HOURS})`,
        updatedAt: sql`now()`,
      })
      .where(eq(auctions.id, id));
    await tx
      .update(bids)
      .set({ passedAt: sql`now()` })
      .where(and(eq(bids.auctionId, id), eq(bids.userId, a.winnerId!)));
    const item = title(await itemOf(a, tx));
    await tellShop(
      tx,
      a,
      `late:${a.offers}`,
      both(
        `The order wasn't finished: ${item}\nYou can offer it to the next person, or start again. After 2 days it goes back on your shelf.`,
        `ትዕዛዙ አልተጠናቀቀም፦ ${item}\nለቀጣዩ ሰው ማቅረብ ወይም እንደገና መጀመር ይችላሉ። ከ2 ቀን በኋላ ወደ መደርደሪያዎ ይመለሳል።`,
      ),
    );
    if (a.offers === 1 && a.winBlockedAt === null)
      await addStrike(tx, {
        userId: a.winnerId!,
        shopId: a.shopId,
        about: `auction:${a.id}`,
        why: "no_order",
        counts: true,
        depositSantim: await heldFor(tx, a.winnerId!, `auction:${a.id}`),
      });
  });
}

/** The winner's order was cancelled: the shop can still offer the piece to the next person. */
async function winCancelled(id: number) {
  const [found] = await db.select({ shopId: auctions.shopId }).from(auctions).where(eq(auctions.id, id));
  await db.transaction(async (tx) => {
    await lockShop(tx, found!.shopId);
    const a = await lockAuction(tx, eq(auctions.id, id));
    const [o] = a.orderId
      ? await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, a.orderId))
      : [];
    if (a.status !== "sold" || o?.status !== "cancelled") return;
    await tx
      .update(bids)
      .set({ passedAt: sql`now()` })
      .where(and(eq(bids.auctionId, id), eq(bids.userId, a.winnerId!)));
    // The cancelled order put the piece back on the shelf. Sold meanwhile: there is nothing to offer.
    const held = await putAside(tx, trustedShopId(a.shopId), a.variantId, 1);
    await tx
      .update(auctions)
      .set({
        status: held ? "lapsed" : "unsold",
        orderId: null,
        winUntil: held ? sql`now() + make_interval(hours => ${DECIDE_HOURS})` : null,
        updatedAt: sql`now()`,
      })
      .where(eq(auctions.id, id));
    if (!held) return;
    const item = title(await itemOf(a, tx));
    await tellShop(
      tx,
      a,
      `cancelled:${a.offers}`,
      both(
        `The winner's order was cancelled: ${item}\nYou can offer it to the next person, or start again. After 2 days it goes back on your shelf.`,
        `የአሸናፊው ትዕዛዝ ተሰርዟል፦ ${item}\nለቀጣዩ ሰው ማቅረብ ወይም እንደገና መጀመር ይችላሉ። ከ2 ቀን በኋላ ወደ መደርደሪያዎ ይመለሳል።`,
      ),
    );
  });
}

// ── The winner's order ───────────────────────────────────────

export type FinishInput = Omit<PlaceOrderInput, "items" | "discountCode" | "discountSantim" | "clientKey">;

export async function finishAuction(user: User, publicId: string, input: FinishInput | null) {
  if (!ID_RE.test(publicId)) throw gone();
  const [found] = await db
    .select({ id: auctions.id, shopId: auctions.shopId })
    .from(auctions)
    .where(and(eq(auctions.publicId, publicId), eq(auctions.winnerId, user.id)));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    await lockPerson(tx, user);
    const shop = await lockShop(tx, found.shopId);
    const shopId = trustedShopId(shop.id);
    const a = await lockAuction(tx, eq(auctions.id, found.id));
    if (a.winnerId !== user.id) throw gone();
    if (a.status === "sold") return; // Sent twice: the first one made the order.
    if (a.status !== "won" || a.winUntil!.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "The time to finish this order is over.");
    const kind = await kindOf(shop.type);
    const item = await itemOf(a, tx);
    if (kind.mode === "ask") {
      // Cars, rentals and houses take no orders: the shop gets a request and calls.
      if (shop.status !== "open")
        throw new ApiError(409, "shop_closed", "This shop isn't taking orders right now.");
      await assertNotBlocked(tx, shopId, user);
      needPhone(user);
      const [r] = await tx
        .insert(requests)
        .values({
          shopId,
          productId: a.productId,
          buyerUserId: user.id,
          buyerName: reviewerName(user.firstName, user.lastName),
          phone: user.phone,
          productName: item.name,
          priceSantim: a.winSantim!,
          priceUnit: "item",
          message: `Won the auction · አሸናፊ`,
        })
        .returning({ id: requests.id });
      await giveBack(tx, shopId, a.variantId, 1);
      await tx
        .update(auctions)
        .set({
          status: "sold",
          requestId: r!.id,
          winUntil: null,
          // Only the first winner promised to buy, so only about them can the shop say they didn't.
          heldUntil: a.offers === 1 ? sql`now() + make_interval(days => ${SAY_DAYS})` : null,
          updatedAt: sql`now()`,
        })
        .where(eq(auctions.id, a.id));
      const price = etbBoth(a.winSantim!);
      await tellShop(
        tx,
        a,
        "request",
        both(
          `${reviewerName(user.firstName, user.lastName)} won ${title(item)} at ${price.en} and waits for your call.\nPhone: ${user.phone}\nHide the item once it is sold.`,
          `${reviewerName(user.firstName, user.lastName)} ${title(item)}ን በ${price.am} አሸንፈው ጥሪዎን እየጠበቁ ነው።\nስልክ፦ ${user.phone}\nከተሸጠ በኋላ ዕቃውን ይደብቁ።`,
        ),
      );
      return;
    }
    if (!input) throw new ApiError(422, "validation_failed", "Choose how you get it.");
    const order = await placeOrder(
      shop,
      shopId,
      user,
      {
        ...input,
        items: [{ variantId: a.variantId, qty: 1, priceSantim: a.winSantim! }],
        clientKey: `auction${a.id}-${a.offers}`,
      },
      {
        source: "auction",
        variantId: a.variantId,
        qty: 1,
        unitPriceSantim: a.winSantim!,
        normalPriceSantim: item.normalSantim,
        tx,
      },
    );
    await tx
      .update(auctions)
      .set({ status: "sold", orderId: order.id, winUntil: null, updatedAt: sql`now()` })
      .where(eq(auctions.id, a.id));
  });
  return auctionView(publicId, user);
}

// ── What the shop can do ─────────────────────────────────────

const cleanReason = (raw: string) => {
  const r = raw.replace(/\s+/g, " ").trim().slice(0, 200);
  if (r.length < 5)
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { reason: "Needed" });
  return r;
};

/** Stops a running auction. The bidders are told, with the reason. A fee nobody has checked yet goes back. */
async function stopLocked(tx: Tx, a: Auction, by: "shop" | "platform" | "system", reason: string) {
  if (a.status === "paying")
    await tx
      .update(payments)
      .set({ status: "to_refund", note: reason, updatedAt: sql`now()` })
      .where(and(eq(payments.auctionId, a.id), eq(payments.kind, "hosting"), eq(payments.status, "waiting")));
  const n = await endUnsold(tx, a, "stopped", {
    stoppedBy: by,
    stopReason: reason,
    winnerId: null,
    winSantim: null,
  });
  await tellLosers(tx, n, title(await itemOf(a, tx)), reason);
  return n;
}

export async function stopAuction(shopId: ShopId, actorId: number, id: number, rawReason: string) {
  const reason = cleanReason(rawReason);
  await db.transaction(async (tx) => {
    await lockShop(tx, shopId);
    const a = await lockAuction(tx, inShop(auctions.shopId, shopId, eq(auctions.id, id)));
    if (a.status !== "paying" && (a.status !== "open" || a.over))
      throw new ApiError(409, "conflict", "This auction has ended.");
    await stopLocked(tx, a, "shop", reason);
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "auction.stop",
      target: `auction:${id}`,
      data: { reason, bids: a.bids },
    });
    if (a.bids > 0)
      await addFlag(tx, {
        area: "auction",
        kind: "late_cancel",
        about: `auction:${id}`,
        shopId,
        data: { bids: a.bids, price: a.priceSantim, reason },
      });
  });
}

/** Who the piece can be offered to next: the highest bidder who hasn't had the chance yet. */
async function nextPerson(a: Auction, conn: Conn = db) {
  const rows = await conn.execute<{
    user_id: number;
    amount: number;
    first_name: string;
    last_name: string | null;
    phone: string | null;
  }>(sql`
    select b.user_id, max(b.amount_santim) as amount, u.first_name, u.last_name, u.phone
    from bids b join users u on u.id = b.user_id
    where b.auction_id = ${a.id} and b.removed_at is null and b.passed_at is null
      and b.user_id is distinct from ${a.winnerId}
    group by 1, 3, 4, 5 order by 2 desc, min(b.id) limit 20`);
  for (const r of rows) {
    const userId = Number(r.user_id);
    // Nobody who can't take part now, and the shop isn't told why.
    if (await banOf({ id: userId, phone: r.phone }, "auction", conn)) continue;
    return { userId, santim: Number(r.amount), name: reviewerName(r.first_name, r.last_name) };
  }
  return null;
}

export async function offerNext(shopId: ShopId, actorId: number, id: number) {
  await requireOn("auctions");
  await db.transaction(async (tx) => {
    const shop = await lockShop(tx, shopId);
    const a = await lockAuction(tx, inShop(auctions.shopId, shopId, eq(auctions.id, id)));
    if (a.status !== "lapsed")
      throw new ApiError(409, "conflict", "This can't be offered to someone else now.");
    const next = await nextPerson(a, tx);
    if (!next) throw new ApiError(409, "conflict", "Nobody else bid. You can start again.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "auction.offer",
      target: `auction:${id}`,
      data: { santim: next.santim },
    });
    await win(tx, a, shop, next.userId, next.santim, a.offers + 1);
  });
}

/** Puts the piece back on the shelf instead of offering it to someone else. */
export async function giveUp(shopId: ShopId, id: number) {
  await db.transaction(async (tx) => {
    const a = await lockAuction(tx, inShop(auctions.shopId, shopId, eq(auctions.id, id)));
    if (a.status !== "lapsed") throw new ApiError(409, "conflict", "This auction has ended.");
    await endUnsold(tx, a, "unsold");
  });
}

/** Cars, rentals and houses: the shop says whether the winner bought it. "No" waits for the team. */
export async function saidBought(shopId: ShopId, actorId: number, id: number, bought: boolean) {
  await db.transaction(async (tx) => {
    await lockShop(tx, shopId);
    const a = await lockAuction(tx, inShop(auctions.shopId, shopId, eq(auctions.id, id)));
    if (a.status !== "sold" || !a.heldUntil || a.heldUntil.getTime() <= Date.now())
      throw new ApiError(409, "conflict", "This auction has ended.");
    if (!bought)
      await addStrike(tx, {
        userId: a.winnerId!,
        shopId: a.shopId,
        about: `auction:${a.id}`,
        why: "refused",
        counts: false,
        depositSantim: await heldFor(tx, a.winnerId!, `auction:${a.id}`),
      });
    await tx
      .update(auctions)
      .set({ heldUntil: null, updatedAt: sql`now()` })
      .where(eq(auctions.id, id));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: bought ? "auction.bought" : "auction.not_bought",
      target: `auction:${id}`,
    });
  });
}

/** An owner can't take a break while people are bidding, or an auction they paid for runs (manage-pause.ts). */
export async function hasLiveAuction(shopId: ShopId, conn: Conn = db): Promise<boolean> {
  const [a] = await conn
    .select({ id: auctions.id })
    .from(auctions)
    .where(
      inShop(
        auctions.shopId,
        shopId,
        or(
          inArray(auctions.status, ["checking", "won"]),
          and(
            eq(auctions.status, "open"),
            or(
              gt(auctions.bids, 0),
              sql`exists (select 1 from ${payments} where ${payments.auctionId} = ${auctions.id}
                and ${payments.kind} = 'hosting' and ${payments.status} = 'confirmed')`,
            ),
          ),
        )!,
      ),
    )
    .limit(1);
  return !!a;
}

// ── The team ─────────────────────────────────────────────────

export async function platformStop(actorId: number, id: number, rawReason: string) {
  const reason = cleanReason(rawReason);
  await db.transaction(async (tx) => {
    const [found] = await tx.select({ shopId: auctions.shopId }).from(auctions).where(eq(auctions.id, id));
    if (!found) throw gone();
    await lockShop(tx, found.shopId);
    const a = await lockAuction(tx, eq(auctions.id, id));
    if (!["paying", "open", "checking", "won", "lapsed"].includes(a.status))
      throw new ApiError(409, "conflict", "This auction has ended.");
    if (await worksAt(a.shopId, actorId, tx))
      throw new ApiError(403, "forbidden", "You work or worked at this shop. Another person must decide.");
    await stopLocked(tx, a, "platform", reason);
    await tx
      .update(cheatFlags)
      .set({ status: "acted", decidedBy: actorId, decidedAt: sql`now()` })
      .where(and(eq(cheatFlags.about, `auction:${id}`), eq(cheatFlags.status, "open")));
    await tx.insert(auditLog).values({
      shopId: a.shopId,
      actorUserId: actorId,
      action: "platform.auction_stop",
      target: `auction:${id}`,
      data: { note: reason },
    });
    await tellShop(
      tx,
      a,
      "stopped",
      both(`Yene Store stopped your auction.\nReason: ${reason}`, `የኔ ስቶር ጨረታዎን አቁሟል።\nምክንያት፦ ${reason}`),
    );
  });
}

export async function adminAuctions(tab: "check" | "running") {
  const where =
    tab === "running"
      ? eq(auctions.status, "open")
      : sql`exists (select 1 from ${cheatFlags} where ${cheatFlags.about} = 'auction:' || ${auctions.id} and ${cheatFlags.status} = 'open')`;
  const rows = await cards(where, [asc(auctions.endsAt)], 100);
  const flags = rows.length
    ? await db
        .select({ f: cheatFlags, first: users.firstName, last: users.lastName })
        .from(cheatFlags)
        .leftJoin(users, eq(users.id, cheatFlags.userId))
        .where(
          and(
            eq(cheatFlags.status, "open"),
            inArray(
              cheatFlags.about,
              rows.map((r) => `auction:${r.number}`),
            ),
          ),
        )
    : [];
  const [n] = await db.execute<{ check: number; running: number }>(sql`
    select (select count(distinct about) from cheat_flags where area = 'auction' and status = 'open')::int as check,
           (select count(*) from auctions where status = 'open')::int as running`);
  return {
    auctions: rows.map((r) => ({
      ...r,
      flags: flags
        .filter((f) => f.f.about === `auction:${r.number}`)
        .map(({ f, first, last }) => ({
          id: f.id,
          kind: f.kind,
          data: f.data,
          userId: f.userId,
          name: first ? reviewerName(first, last) : null,
        })),
    })),
    check: Number(n?.check ?? 0),
    running: Number(n?.running ?? 0),
    rules: await auctionRules(),
  };
}

// ── Timed work ───────────────────────────────────────────────

const each = async (rows: Iterable<{ id: number }>, what: string, run: (id: number) => Promise<void>) => {
  for (const r of rows)
    try {
      await run(Number(r.id));
    } catch (err) {
      log.warn(what, { auction: r.id, err });
    }
};

export async function auctionSweep() {
  // A shop that can't sell now, or an item that is gone: nobody should go on bidding for it.
  const stop = await db.execute<{ id: number }>(sql`
    select a.id from auctions a join shops s on s.id = a.shop_id join products p on p.id = a.product_id
    where a.status in ('paying', 'open', 'checking', 'lapsed')
      and (s.status <> 'open' or p.deleted_at is not null or p.platform_hidden_at is not null) limit 100`);
  await each(stop, "stopping an auction failed", (id) =>
    db.transaction(async (tx) => {
      const [f] = await tx.select({ shopId: auctions.shopId }).from(auctions).where(eq(auctions.id, id));
      await lockShop(tx, f!.shopId);
      const a = await lockAuction(tx, eq(auctions.id, id));
      if (!["paying", "open", "checking", "lapsed"].includes(a.status)) return;
      await stopLocked(tx, a, "system", "The shop can't sell it now. · ሱቁ አሁን መሸጥ አይችልም።");
      const item = title(await itemOf(a, tx));
      await tellShop(
        tx,
        a,
        "stopped",
        both(
          `Your auction was stopped: ${item}\nYour shop or this item isn't open to buyers now.`,
          `ጨረታዎ ቆሟል፦ ${item}\nሱቅዎ ወይም ይህ ዕቃ አሁን ለገዢዎች ክፍት አይደለም።`,
        ),
      );
    }),
  );
  if (!(await isOn("auctions"))) return;
  await each(
    await db.execute<{ id: number }>(sql`
      select id from auctions where (status = 'open' and ends_at <= now()) or status = 'checking' order by ends_at limit 200`),
    "closing an auction failed",
    closeIfOver,
  );
  // Something in the winner's way that isn't theirs: the shop isn't open, it blocked them, ordering
  // is off, the item is gone, or there is no way to get it. Noted as it happens, because afterwards
  // nobody could tell.
  const ordering = await isOn("ordering");
  const delivery = await isOn("delivery");
  await db.execute(sql`
    update auctions a set win_blocked_at = now()
    from shops s, users u, products p, shop_kinds k
    where a.status = 'won' and a.win_blocked_at is null and s.id = a.shop_id and u.id = a.winner_id
      and p.id = a.product_id and k.key = s.type
      and (s.status <> 'open' or p.deleted_at is not null
        or (k.mode <> 'ask' and (${!ordering} or (not s.pickup_enabled and (${!delivery} or not s.delivery_enabled
          or not exists (select 1 from delivery_zones z where z.shop_id = s.id and z.active)))))
        or exists (select 1 from buyer_blocks b where (b.shop_id = a.shop_id or b.shop_id is null)
                   and (b.user_id = u.id or b.phone = u.phone)))`);
  await each(
    await db.execute<{ id: number }>(
      sql`select id from auctions where status = 'won' and win_until <= now() limit 200`,
    ),
    "a winner's time failed",
    winnerLate,
  );
  await each(
    await db.execute<{ id: number }>(sql`
      select a.id from auctions a join orders o on o.shop_id = a.shop_id and o.id = a.order_id
      where a.status = 'sold' and o.status = 'cancelled' limit 200`),
    "a cancelled win failed",
    winCancelled,
  );
  await each(
    await db.execute<{ id: number }>(
      sql`select id from auctions where status = 'lapsed' and win_until <= now() limit 200`,
    ),
    "giving an auction's piece back failed",
    (id) =>
      db.transaction(async (tx) => {
        const a = await lockAuction(tx, eq(auctions.id, id));
        if (a.status === "lapsed" && a.winUntil!.getTime() <= Date.now()) await endUnsold(tx, a, "unsold");
      }),
  );
  await remindWinners();
}

/** One reminder, 4 hours before the winner's time is over (or half way, when it is short). */
async function remindWinners() {
  const rows = await db.execute<{ id: number }>(sql`
    select id from auctions where status = 'won' and offers = 1 and reminded_at is null
      and win_until - now() < least(interval '4 hours', (win_until - updated_at) / 2) limit 100`);
  await each(rows, "reminding a winner failed", (id) =>
    db.transaction(async (tx) => {
      const a = await lockAuction(tx, eq(auctions.id, id));
      if (a.status !== "won" || a.remindedAt) return;
      await tx
        .update(auctions)
        .set({ remindedAt: sql`now()` })
        .where(eq(auctions.id, id));
      const until = momentBoth(a.winUntil!);
      const item = title(await itemOf(a, tx));
      await queueMessage(tx, {
        chatId: a.winnerId!,
        dedupeKey: `auc${id}:remind`,
        text: both(
          `You won ${item}. Finish your order before ${until.en}, or it counts as not buying${a.depositPct ? " and you can lose your deposit" : ""}.`,
          `${item} አሸንፈዋል። ትዕዛዝዎን ከ${until.am} በፊት ያጠናቅቁ፤ ካልሆነ እንዳልገዙ ይቆጠራል${a.depositPct ? "፣ መያዣዎንም ሊያጡ ይችላሉ" : ""}።`,
        ),
        buttons: [
          [
            {
              text: both("Finish my order", "ትዕዛዜን አጠናቅቅ"),
              url: auctionLink(env.TELEGRAM_BOT_USERNAME, a.publicId),
            },
          ],
        ],
      });
    }),
  );
}

/** Auctions don't lose time while the switch is off: every clock moves on by how long it was off. */
export async function auctionsSwitched(tx: Tx, hiddenSeconds: number) {
  const gap = sql`make_interval(secs => ${hiddenSeconds})`;
  await tx.execute(sql`
    update auctions set
      ends_at = ends_at + ${gap}, starts_at = case when starts_at > now() - ${gap} then starts_at + ${gap} else starts_at end
    where status = 'open' and ends_at > now() - ${gap}`);
  await tx.execute(
    sql`update auctions set win_until = win_until + ${gap} where status in ('won', 'lapsed') and win_until > now() - ${gap}`,
  );
  await tx.execute(
    sql`update auctions set held_until = held_until + ${gap} where held_until > now() - ${gap}`,
  );
}

onSwitchedBack("auctions", auctionsSwitched);
// A winner can't order while ordering is off.
onSwitchedBack("ordering", async (tx, secondsOff) => {
  const gap = sql`make_interval(secs => ${secondsOff})`;
  await tx.execute(
    sql`update auctions set win_until = win_until + ${gap} where status = 'won' and win_until > now() - ${gap}`,
  );
});

/** What people would have paid is nobody's business once an auction is long over. */
export async function cleanAuctions() {
  await db.execute(sql`
    delete from bid_limits l using auctions a
    where a.id = l.auction_id and a.status in ('sold', 'unsold', 'stopped') and a.updated_at < now() - interval '30 days'`);
}

// ── Bans and deleted accounts ────────────────────────────────

/** Takes someone's bids out of everything still running, and works the prices out again. */
export async function removeBidder(userId: number) {
  const rows = await db.execute<{ id: number }>(sql`
    select distinct a.id from auctions a join bids b on b.auction_id = a.id
    where b.user_id = ${userId} and b.removed_at is null and a.status in ('open', 'checking', 'won', 'lapsed')`);
  for (const r of rows) await db.transaction((tx) => removeFrom(tx, Number(r.id), userId));
}

/**
 * After bids were taken out: what the app had bid against them, above the price that is right now,
 * goes too. Otherwise a person would stay bound to a bid that answered someone who isn't there.
 */
async function settleAfterRemoval(tx: Tx, a: Auction): Promise<Auction> {
  const now = await settle(tx, a);
  if (now.leaderId === null || now.priceSantim === null) return now;
  const over = await tx
    .update(bids)
    .set({ removedAt: sql`now()` })
    .where(
      and(
        eq(bids.auctionId, a.id),
        eq(bids.auto, true),
        isNull(bids.removedAt),
        gt(bids.amountSantim, now.priceSantim),
      ),
    )
    .returning({ id: bids.id });
  if (!over.length) return now;
  // The leader's bid at this price may have been only one of those.
  const [top] = await tx
    .select({ n: sql<number>`coalesce(max(${bids.amountSantim}), 0)`.mapWith(Number) })
    .from(bids)
    .where(and(eq(bids.auctionId, a.id), eq(bids.userId, now.leaderId), isNull(bids.removedAt)));
  if (top!.n < now.priceSantim)
    await tx
      .insert(bids)
      .values({ auctionId: a.id, userId: now.leaderId, amountSantim: now.priceSantim, auto: true });
  return settle(tx, now);
}

async function removeFrom(tx: Tx, auctionId: number, userId: number) {
  const a = await lockAuction(tx, eq(auctions.id, auctionId));
  const running = a.status === "open" || a.status === "checking";
  if (!running && a.status !== "won" && a.status !== "lapsed") return;
  await tx
    .update(bids)
    .set({ removedAt: sql`now()` })
    .where(and(eq(bids.auctionId, a.id), eq(bids.userId, userId), isNull(bids.removedAt)));
  await tx.delete(bidLimits).where(and(eq(bidLimits.auctionId, a.id), eq(bidLimits.userId, userId)));
  if (running) {
    let now = await settleAfterRemoval(tx, a);
    // Someone who was passed leads again. Their deposit was free meanwhile: if it is used or sent
    // back by now, they aren't held to that old bid.
    while (now.leaderId !== null && now.depositPct > 0) {
      const w = await walletOf(now.leaderId, tx);
      if (w.inUse <= w.balance) break;
      const passed = now.leaderId;
      await tx
        .update(bids)
        .set({ removedAt: sql`now()` })
        .where(and(eq(bids.auctionId, a.id), eq(bids.userId, passed), isNull(bids.removedAt)));
      await tx.delete(bidLimits).where(and(eq(bidLimits.auctionId, a.id), eq(bidLimits.userId, passed)));
      now = await settleAfterRemoval(tx, a);
    }
  }
  // A banned winner's time is over now. The shop can offer it to the next person, and no mark is
  // added: the ban is there already.
  else if (a.status === "won" && a.winnerId === userId)
    await tx
      .update(auctions)
      .set({ winUntil: sql`now()`, winBlockedAt: sql`now()` })
      .where(eq(auctions.id, a.id));
}

onBan(async (ban) => {
  if (!ban.areas.includes("auction")) return;
  for (const id of await bannedAccounts(ban)) await removeBidder(id);
  if (!ban.shopId) return;
  const mine = await db
    .select({ id: auctions.id })
    .from(auctions)
    .where(
      and(
        eq(auctions.shopId, ban.shopId),
        inArray(auctions.status, ["paying", "open", "checking", "lapsed"]),
      ),
    );
  for (const m of mine)
    await db.transaction(async (tx) => {
      await lockShop(tx, ban.shopId!);
      const a = await lockAuction(tx, eq(auctions.id, m.id));
      if (["paying", "open", "checking", "lapsed"].includes(a.status))
        await stopLocked(tx, a, "platform", "Yene Store stopped it. · የኔ ስቶር አቁሞታል።");
    });
});

/**
 * An account can't be deleted while it has a bid in a running auction, or has won one (account.ts).
 * Others count on that bid, and taking a high one back this way would bring the price down again.
 */
export async function owesAuction(userId: number, conn: Conn = db): Promise<boolean> {
  const [a] = await conn
    .select({ id: auctions.id })
    .from(auctions)
    .where(
      or(
        and(
          inArray(auctions.status, ["open", "checking"]),
          sql`exists (select 1 from ${bids} where ${bids.auctionId} = ${auctions.id}
            and ${bids.userId} = ${userId} and ${bids.removedAt} is null)`,
        ),
        and(eq(auctions.winnerId, userId), eq(auctions.status, "won")),
      ),
    )
    .limit(1);
  return !!a;
}
/** Inside the deletion: bids in auctions waiting for the shop are taken out, and limits forgotten. */
export async function forgetBidder(tx: Tx, userId: number) {
  const rows = await tx.execute<{ id: number }>(sql`
    select distinct a.id from auctions a join bids b on b.auction_id = a.id
    where b.user_id = ${userId} and b.removed_at is null and a.status in ('open', 'checking', 'lapsed') order by a.id`);
  for (const r of rows) await removeFrom(tx, Number(r.id), userId);
  await tx.delete(bidLimits).where(eq(bidLimits.userId, userId));
}

// ── What people see ──────────────────────────────────────────

/** "L••• A.": other people never learn who bid. */
export const hiddenName = (first: string, last: string | null) => {
  const [f, l] = reviewerName(first, last).split(" ");
  return `${[...f!][0]}•••${l ? ` ${l}` : ""}`;
};

const photo = sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
  where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`;

async function cards(where: SQL | undefined, order: SQL[], limit: number) {
  const rows = await db
    .select({ a: auctions, name: products.name, options: variants.options, photo, shop: shopCols })
    .from(auctions)
    .innerJoin(shops, eq(shops.id, auctions.shopId))
    .innerJoin(products, eq(products.id, auctions.productId))
    .innerJoin(variants, eq(variants.id, auctions.variantId))
    .where(where)
    .orderBy(...order)
    .limit(limit);
  const seals = await isOn("verified");
  return rows.map((r) => ({
    number: r.a.id,
    id: r.a.publicId,
    name: title(r),
    photoUrl: mediaUrl(r.photo),
    status: r.a.status,
    firstSantim: r.a.firstSantim,
    priceSantim: r.a.priceSantim,
    bids: r.a.bids,
    startsAt: r.a.startsAt.toISOString(),
    endsAt: r.a.endsAt.toISOString(),
    shop: shopCard(r.shop, seals),
  }));
}

const LISTED = sql`${shops.status} = 'open' and ${products.status} = 'active' and ${products.platformHiddenAt} is null`;
const live = sql`${auctions.status} = 'open' and ${auctions.endsAt} > now() and ${LISTED}`;
const PAGE = 20;

export async function auctionList(opts: { tab: "ending" | "new"; kind?: string; page: number }) {
  await requireOn("auctions");
  await requireOn("marketplace");
  const where = and(
    live,
    opts.kind ? eq(shops.type, opts.kind) : undefined,
    opts.tab === "ending" ? sql`${auctions.startsAt} <= now()` : undefined,
  );
  const order = opts.tab === "ending" ? [asc(auctions.endsAt), asc(auctions.id)] : [desc(auctions.id)];
  const rows = await db
    .select({ id: auctions.id })
    .from(auctions)
    .innerJoin(shops, eq(shops.id, auctions.shopId))
    .innerJoin(products, eq(products.id, auctions.productId))
    .where(where)
    .orderBy(...order)
    .limit(PAGE + 1)
    .offset(opts.page * PAGE);
  const ids = rows.slice(0, PAGE).map((r) => r.id);
  const kinds = await db
    .selectDistinct({ type: shops.type })
    .from(auctions)
    .innerJoin(shops, eq(shops.id, auctions.shopId))
    .innerJoin(products, eq(products.id, auctions.productId))
    .where(live);
  return {
    auctions: ids.length ? await cards(inArray(auctions.id, ids), order, PAGE) : [],
    more: rows.length > PAGE,
    kinds: kinds.map((k) => k.type),
    now: new Date().toISOString(),
  };
}

/** The auction running for an item, for its page. */
export async function auctionFor(shopId: ShopId, productPublicId: string) {
  if (!(await isOn("auctions"))) return null;
  const [a] = await db
    .select({
      id: auctions.publicId,
      priceSantim: auctions.priceSantim,
      firstSantim: auctions.firstSantim,
      endsAt: auctions.endsAt,
    })
    .from(auctions)
    .innerJoin(products, eq(products.id, auctions.productId))
    .where(
      inShop(
        auctions.shopId,
        shopId,
        eq(products.publicId, productPublicId),
        eq(auctions.status, "open"),
        sql`${auctions.endsAt} > now() and ${auctions.startsAt} <= now()`,
      ),
    )
    .orderBy(asc(auctions.endsAt))
    .limit(1);
  return a ? { ...a, endsAt: a.endsAt.toISOString() } : null;
}

/** One auction as anyone sees it, with what is the viewer's own. */
export async function auctionView(publicId: string, viewer: User) {
  if (!ID_RE.test(publicId)) throw gone();
  const load = async () => (await db.select().from(auctions).where(eq(auctions.publicId, publicId)))[0];
  let a = await load();
  if (!a) throw gone();
  // Nobody waits for the timed round: looking at an auction that is over finishes it.
  if (a.status === "open" && a.endsAt.getTime() <= Date.now()) {
    await closeIfOver(a.id).catch((err: unknown) =>
      log.warn("closing an auction failed", { auction: a!.id, err }),
    );
    a = (await load())!;
  }
  const [shop] = await db
    .select({ ...shopCols, id: shops.id, status: shops.status, phone: shops.phone })
    .from(shops)
    .where(eq(shops.id, a.shopId));
  const own = await isShopsOwn(shop!, viewer);
  if (a.status === "paying" && !own) throw gone();
  const item = await itemOf(a);
  const photos = await db
    .select({ url: productPhotos.url })
    .from(productPhotos)
    .where(eq(productPhotos.productId, a.productId))
    .orderBy(asc(productPhotos.sort));
  const [limit] = await db
    .select()
    .from(bidLimits)
    .where(and(eq(bidLimits.auctionId, a.id), eq(bidLimits.userId, viewer.id)));
  const [top] = await db
    .select({ n: sql<number | null>`max(${bids.amountSantim})`.mapWith(Number) })
    .from(bids)
    .where(and(eq(bids.auctionId, a.id), eq(bids.userId, viewer.id), isNull(bids.removedAt)));
  const last = await bidRows(a.id, 3);
  const won = a.winnerId === viewer.id && (a.status === "won" || a.status === "sold");
  const order =
    won && a.orderId
      ? (await db.select({ publicId: orders.publicId }).from(orders).where(eq(orders.id, a.orderId)))[0]
      : undefined;
  const kind = await kindOf(shop!.type);
  return {
    id: a.publicId,
    /** For the Share button. */
    link: auctionLink(env.TELEGRAM_BOT_USERNAME, a.publicId),
    status: a.status,
    item: {
      publicId: item.publicId,
      name: title(item),
      description: item.description,
      facts: item.facts,
      photos: photos.map((p) => mediaUrl(p.url)),
    },
    shop: { ...shopCard(shop!, await isOn("verified")), open: shop!.status === "open" },
    asks: kind.mode === "ask",
    firstSantim: a.firstSantim,
    stepSantim: a.stepSantim,
    priceSantim: a.priceSantim,
    nextSantim: nextBid(a),
    buyNowSantim:
      a.status === "open" && a.buyNowSantim !== null && (a.priceSantim ?? 0) < a.buyNowSantim
        ? a.buyNowSantim
        : null,
    /** Whether the shop's hidden lowest price is reached, never what it is. */
    reserveMet: a.reserveSantim === null || (a.priceSantim ?? 0) >= a.reserveSantim,
    bids: a.bids,
    lastBids: last.map((b) => shownBid(b, viewer.id)),
    startsAt: a.startsAt.toISOString(),
    endsAt: a.endsAt.toISOString(),
    now: new Date().toISOString(),
    soldSantim: a.status === "sold" || a.status === "won" ? a.winSantim : null,
    stopReason: a.stopReason,
    own,
    deposit: own || a.status !== "open" ? null : await depositHere(viewer, a),
    mine: {
      topSantim: top?.n || null,
      maxSantim: limit?.maxSantim ?? null,
      leading: a.leaderId === viewer.id && (a.status === "open" || a.status === "checking"),
      won,
      winUntil: won && a.winUntil ? a.winUntil.toISOString() : null,
      orderId: order?.publicId ?? null,
    },
  };
}

const bidRows = (auctionId: number, limit: number) =>
  db
    .select({
      id: bids.id,
      userId: bids.userId,
      amountSantim: bids.amountSantim,
      at: bids.createdAt,
      first: users.firstName,
      last: users.lastName,
    })
    .from(bids)
    .innerJoin(users, eq(users.id, bids.userId))
    .where(and(eq(bids.auctionId, auctionId), isNull(bids.removedAt)))
    .orderBy(desc(bids.amountSantim), desc(bids.id))
    .limit(limit);
const shownBid = (b: Awaited<ReturnType<typeof bidRows>>[number], viewerId: number) => ({
  id: b.id,
  name: b.userId === viewerId ? null : hiddenName(b.first, b.last),
  amountSantim: b.amountSantim,
  at: b.at.toISOString(),
});
export async function auctionBids(publicId: string, viewerId: number) {
  const [a] = await db.select({ id: auctions.id }).from(auctions).where(eq(auctions.publicId, publicId));
  if (!a) throw gone();
  return { bids: (await bidRows(a.id, 200)).map((b) => shownBid(b, viewerId)) };
}

/** Counted once per visit by the app, for "opened it" on the shop's page. */
export const countOpen = (publicId: string) =>
  db
    .update(auctions)
    .set({ opened: sql`${auctions.opened} + 1` })
    .where(and(eq(auctions.publicId, publicId), eq(auctions.status, "open")));

export async function myAuctions(userId: number) {
  const since = sql`${auctions.updatedAt} > now() - interval '60 days'`;
  const rows = await cards(
    and(
      since,
      sql`exists (select 1 from ${bids} where ${bids.auctionId} = ${auctions.id} and ${bids.userId} = ${userId} and ${bids.removedAt} is null)
      or (${auctions.winnerId} = ${userId} and ${since})`,
    ),
    [desc(auctions.endsAt)],
    100,
  );
  if (!rows.length) return { auctions: [], now: new Date().toISOString() };
  const ids = rows.map((r) => r.number);
  const tops = await db
    .select({ id: bids.auctionId, n: sql<number>`max(${bids.amountSantim})`.mapWith(Number) })
    .from(bids)
    .where(and(inArray(bids.auctionId, ids), eq(bids.userId, userId), isNull(bids.removedAt)))
    .groupBy(bids.auctionId);
  const states = await db
    .select({
      id: auctions.id,
      leaderId: auctions.leaderId,
      winnerId: auctions.winnerId,
      winSantim: auctions.winSantim,
      winUntil: auctions.winUntil,
    })
    .from(auctions)
    .where(inArray(auctions.id, ids));
  const top = new Map(tops.map((t) => [t.id, t.n]));
  const state = new Map(states.map((s) => [s.id, s]));
  return {
    auctions: rows.map(({ number, ...r }) => {
      const s = state.get(number)!;
      const won = s.winnerId === userId && (r.status === "won" || r.status === "sold");
      return {
        ...r,
        topSantim: top.get(number) ?? null,
        leading: s.leaderId === userId && r.status === "open",
        won,
        soldSantim: r.status === "sold" || r.status === "won" ? s.winSantim : null,
        winUntil: won && r.status === "won" ? (s.winUntil?.toISOString() ?? null) : null,
      };
    }),
    now: new Date().toISOString(),
  };
}

export async function shopAuctions(shopId: ShopId) {
  const [rules, billing, [shop]] = await Promise.all([
    auctionRules(),
    getBilling(),
    db.select({ verifiedAt: shops.verifiedAt }).from(shops).where(eq(shops.id, shopId)),
  ]);
  const rows = await cards(
    eq(auctions.shopId, shopId),
    [
      sql`case when ${auctions.status} in ('paying', 'open', 'checking', 'won', 'lapsed') then 0 else 1 end`,
      desc(auctions.id),
    ],
    100,
  );
  return {
    auctions: rows,
    /** Versions that already have an auction that isn't finished: they can't have a second one. */
    busy: (
      await db
        .select({ variantId: auctions.variantId })
        .from(auctions)
        .where(
          inShop(
            auctions.shopId,
            shopId,
            inArray(auctions.status, ["paying", "open", "checking", "won", "lapsed"]),
          ),
        )
    ).map((r) => r.variantId),
    on: await isOn("auctions"),
    rules,
    /** What hosting one costs this shop now, and how it can pay. */
    feeSantim: hostFee(shop!, rules),
    verified: shop!.verifiedAt !== null,
    payTo: billing.payTo,
    methods: payMethods(billing),
    now: new Date().toISOString(),
  };
}

export async function shopAuction(
  shopId: ShopId,
  id: number,
  actor: { id: number; role: "owner" | "manager" | "staff" },
) {
  const load = async () =>
    (
      await db
        .select()
        .from(auctions)
        .where(inShop(auctions.shopId, shopId, eq(auctions.id, id)))
    )[0];
  let a = await load();
  if (!a) throw gone();
  if (a.status === "open" && a.endsAt.getTime() <= Date.now()) {
    await closeIfOver(a.id).catch((err: unknown) =>
      log.warn("closing an auction failed", { auction: id, err }),
    );
    a = (await load())!;
  }
  const item = await itemOf(a);
  const [card] = await cards(eq(auctions.id, id), [asc(auctions.id)], 1);
  const list = await bidRows(a.id, 100);
  const people = [...new Set([...list.map((b) => b.userId), ...(a.winnerId ? [a.winnerId] : [])])];
  const bought = people.length
    ? await db
        .select({ id: orders.buyerId, n: sql<number>`count(*)::int` })
        .from(orders)
        .where(inShop(orders.shopId, shopId, inArray(orders.buyerId, people), eq(orders.status, "delivered")))
        .groupBy(orders.buyerId)
    : [];
  const times = new Map(bought.map((b) => [b.id, b.n]));
  const [winner] = a.winnerId
    ? await db.select({ f: users.firstName, l: users.lastName }).from(users).where(eq(users.id, a.winnerId))
    : [];
  const [order] = a.orderId
    ? await db.select({ number: orders.number }).from(orders).where(eq(orders.id, a.orderId))
    : [];
  const next = a.status === "won" || a.status === "lapsed" ? await nextPerson(a) : null;
  const cost = (await seesProfit(shopId, actor.role)) ? item.costSantim : null;
  const { number: _n, ...shown } = card!;
  return {
    ...shown,
    number: a.id,
    productId: item.publicId,
    variantId: a.variantId,
    stepSantim: a.stepSantim,
    reserveSantim: a.reserveSantim,
    buyNowSantim: a.buyNowSantim,
    costSantim: cost,
    opened: a.opened,
    people: new Set(list.map((b) => b.userId)).size,
    bidList: list.map((b) => ({
      id: b.id,
      name: reviewerName(b.first, b.last),
      times: times.get(b.userId) ?? 0,
      amountSantim: b.amountSantim,
      at: b.at.toISOString(),
    })),
    winner:
      winner && a.winSantim
        ? { name: reviewerName(winner.f, winner.l), santim: a.winSantim, times: times.get(a.winnerId!) ?? 0 }
        : null,
    winUntil: a.winUntil?.toISOString() ?? null,
    orderNumber: order?.number ?? null,
    next: next ? { name: next.name, santim: next.santim } : null,
    checking: (await openFlags(`auction:${a.id}`)) > 0 && a.status === "checking",
    /** Cars and houses: until then the shop can say that the winner didn't buy. */
    sayUntil:
      a.status === "sold" && a.heldUntil && a.heldUntil.getTime() > Date.now()
        ? a.heldUntil.toISOString()
        : null,
    stopReason: a.stopReason,
    now: new Date().toISOString(),
  };
}
