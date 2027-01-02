/**
 * How much of a person's deposit to bid is there, in use and free (deposits.ts has the rest).
 *
 * What they have is the sum of deposit_moves. What is in use is never stored: it is read from their
 * bids and wins in the same statement as the sum, so both are from the same moment.
 * Whoever lowers what is free (a bid, asking for it back) holds the person's row first.
 */
import { and, eq, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { auctions, depositMoves, depositReturns, strikes } from "../db/schema";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both, etbBoth } from "../lib/say";
import { depositLink } from "../lib/start-param";
import { queueMessage } from "./queue";

const BOT = env.TELEGRAM_BOT_USERNAME;
export const MY_DEPOSIT = both("My deposit", "መያዣዬ");

/** What a bid needs, in whole birr, rounded up. */
export const depositFor = (santim: number, pct: number) => Math.ceil((santim * pct) / 10_000) * 100;
/** The highest bid a deposit covers, in whole birr. */
export const coveredBy = (santim: number, pct: number) =>
  pct > 0 ? Math.floor(Math.max(0, santim) / pct) * 100 : 0;

// ── What someone has ─────────────────────────────────────────

export interface Hold {
  auctionId: number | null;
  /** lead: the highest bid, or their limit. won: until they bought it. mark: the team decides. */
  why: "lead" | "won" | "mark";
  /** What it is 5% of. */
  ofSantim: number;
  santim: number;
}
export interface Wallet {
  balance: number;
  inUse: number;
  free: number;
  holds: Hold[];
}

export async function walletOf(userId: number, conn: Conn = db): Promise<Wallet> {
  const [r] = await conn.execute<{ balance: string; holds: Hold[] | null }>(sql`
    with h as (
      select a.id as auction, 'lead' as why, a.deposit_pct as pct,
             greatest(a.price_santim, coalesce(l.max_santim, 0)) as santim
      from auctions a left join bid_limits l on l.auction_id = a.id and l.user_id = a.leader_id
      where a.leader_id = ${userId} and a.status in ('open', 'checking') and a.deposit_pct > 0
      union all
      select a.id, 'won', a.deposit_pct, a.win_santim
      from auctions a
      where a.winner_id = ${userId} and a.offers = 1 and a.deposit_pct > 0
        and (a.status = 'won' or (a.status = 'sold' and (a.held_until > now() or exists (
          select 1 from orders o where o.shop_id = a.shop_id and o.id = a.order_id
            and o.status not in ('delivered', 'cancelled')))))
    ), held as (
      select auction, why, santim as of, ((santim * pct + 9999) / 10000) * 100 as santim from h
      union all
      select case when about ~ '^auction:[0-9]+$' then substring(about from 9)::int end, 'mark', 0, deposit_santim
      from strikes where user_id = ${userId} and deposit_state = 'held'
    )
    select (select coalesce(sum(santim), 0) from deposit_moves where user_id = ${userId}) as balance,
           (select json_agg(json_build_object('auctionId', auction, 'why', why, 'ofSantim', of, 'santim', santim)) from held) as holds`);
  const holds = (r?.holds ?? []).map((h) => ({
    ...h,
    ofSantim: Number(h.ofSantim),
    santim: Number(h.santim),
  }));
  const balance = Number(r?.balance ?? 0);
  const inUse = holds.reduce((n, h) => n + h.santim, 0);
  return { balance, inUse, free: Math.max(0, balance - inUse), holds };
}

/** What can go to this auction: what is free, and what this person already has in it. */
export async function spendable(userId: number, auctionId: number, conn: Conn = db): Promise<number> {
  const w = await walletOf(userId, conn);
  const others = w.holds.filter((h) => !(h.auctionId === auctionId && h.why === "lead"));
  return Math.max(0, w.balance - others.reduce((n, h) => n + h.santim, 0));
}

/** Call with the person's row locked. */
export async function requireDeposit(
  tx: Tx,
  userId: number,
  a: { id: number; depositPct: number },
  santim: number,
) {
  if (a.depositPct === 0) return;
  const needs = depositFor(santim, a.depositPct);
  const has = await spendable(userId, a.id, tx);
  if (has < needs)
    throw new ApiError(409, "deposit_needed", "Pay a deposit first, then you can bid.", {
      needSantim: needs,
      haveSantim: has,
    });
}

// ── Won and didn't buy ───────────────────────────────────────

/** The deposit behind a win, kept aside until a person from the team decides (bans.ts addStrike). */
export async function heldFor(tx: Tx, userId: number, about: string): Promise<number> {
  const [kind, n] = about.split(":");
  const id = Number(n);
  const [a] = await tx
    .select({ pct: auctions.depositPct, santim: auctions.winSantim, offers: auctions.offers })
    .from(auctions)
    .where(
      and(kind === "auction" ? eq(auctions.id, id) : eq(auctions.orderId, id), eq(auctions.winnerId, userId)),
    );
  // Only the first winner had promised to buy.
  return a && a.offers === 1 && a.santim ? depositFor(a.santim, a.pct) : 0;
}

/** The team's answer. Returns what happened to the money, or null when there was none to decide. */
export async function decideDeposit(tx: Tx, s: typeof strikes.$inferSelect, take: boolean) {
  if (s.depositState !== "held") return null;
  // Never more than they have: a limit given to a person who was passed can come back uncovered.
  const { balance } = await walletOf(s.userId, tx);
  const lost = take ? Math.min(s.depositSantim, balance) : 0;
  await tx
    .update(strikes)
    .set({ depositState: take ? "lost" : "back" })
    .where(eq(strikes.id, s.id));
  if (lost > 0)
    await tx.insert(depositMoves).values({ userId: s.userId, kind: "lost", santim: -lost, strikeId: s.id });
  const sum = etbBoth(take ? lost : s.depositSantim);
  if (!take || lost > 0)
    await queueMessage(tx, {
      chatId: s.userId,
      dedupeKey: `deposit:mark${s.id}`,
      text: take
        ? both(
            `You won and didn't buy, so Yene Store kept your deposit of ${sum.en}.`,
            `አሸንፈው ስላልገዙ የኔ ስቶር ${sum.am} መያዣዎን ይዟል።`,
          )
        : both(
            `Our team looked at it: your deposit of ${sum.en} is yours again.`,
            `ቡድናችን አይቶታል፦ የ${sum.am} መያዣዎ እንደገና የእርስዎ ነው።`,
          ),
      buttons: [[{ text: MY_DEPOSIT, url: depositLink(BOT) }]],
    });
  return take ? lost : 0;
}

// ── Deleted accounts ─────────────────────────────────────────

/** Their money is still here, or on its way: the account waits for it (account.ts). */
export async function hasDeposit(userId: number, conn: Conn): Promise<boolean> {
  const w = await walletOf(userId, conn);
  if (w.balance > 0 || w.holds.some((h) => h.why === "mark")) return true;
  const [r] = await conn
    .select({ id: depositReturns.id })
    .from(depositReturns)
    .where(and(eq(depositReturns.userId, userId), eq(depositReturns.status, "waiting")))
    .limit(1);
  return !!r;
}
export const forgetDeposit = (tx: Tx, userId: number) =>
  tx.update(depositReturns).set({ phone: null }).where(eq(depositReturns.userId, userId));
