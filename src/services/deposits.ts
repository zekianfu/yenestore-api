/**
 * The deposit to bid (owner's rule, 2 January 2027): before bidding, a person pays 5% of the most
 * they want to bid. They send it by hand (Telebirr or bank) and the team checks it, like every other
 * payment. It is one balance for all auctions: in use where they lead or have won, free again when
 * someone bids more or they bought it. Won and didn't buy: a person from the team decides, and Yene
 * Store keeps it, never the shop.
 *
 * How much they have and what is in use: deposit-wallet.ts.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, type Tx } from "../db";
import { auctions, auditLog, depositMoves, depositReturns, payments, users } from "../db/schema";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { both, etbBoth } from "../lib/say";
import { adminPaymentLink, adminReturnLink, auctionLink, depositLink } from "../lib/start-param";
import { auctionRules } from "./auctions";
import { banOf } from "./bans";
import {
  checkers,
  cleanReference,
  DUPLICATE,
  getBilling,
  payMethods,
  type Payment,
  type PayMethod,
} from "./billing";
import { coveredBy, MY_DEPOSIT, spendable, walletOf } from "./deposit-wallet";
import { queueMessage } from "./queue";
import { createPersonUpload, mediaUrl, paperExists, personKeyOk, type ImageType } from "./storage";
import { isOn } from "./switches";
import type { User } from "./users";

const BOT = env.TELEGRAM_BOT_USERNAME;
const MIN = 10_00;
const MAX = 1_000_000_00;
/** The app stops offering to pay at 2. Money sent anyway is still written down, up to this many. */
const MAX_WAITING = 5;

// ── Paying it ────────────────────────────────────────────────

const needPhone = (user: User) => {
  if (!user.phone || !user.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number first. Telegram checks it.");
};
const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: "Check" });

export async function createDepositUpload(user: User, contentType: ImageType) {
  needPhone(user);
  return createPersonUpload(user.id, "fee", contentType);
}

/**
 * The money is sent by now, so it is written down even if auctions were switched off or the person
 * was banned meanwhile: they can always ask for it back.
 */
export async function submitDeposit(
  user: User,
  raw: {
    amountSantim: number;
    method: PayMethod;
    reference: string;
    receiptKey: string;
    /** The auction they came from, so the bot's answer can take them back to it. */
    auctionId: string | null;
  },
): Promise<void> {
  needPhone(user);
  const amount = raw.amountSantim;
  if (!Number.isInteger(amount) || amount % 100 !== 0) throw invalid("amountSantim", "Use whole birr.");
  if (amount < MIN || amount > MAX)
    throw invalid("amountSantim", "A deposit is from ETB 10 to ETB 1,000,000.");
  if (!payMethods(await getBilling()).includes(raw.method)) throw invalid("method", "Choose how you paid.");
  const reference = cleanReference(raw.reference);
  if (!personKeyOk(raw.receiptKey, "fee", user.id) || !(await paperExists(raw.receiptKey, true)))
    throw new ApiError(422, "validation_failed", "The photo didn't arrive. Add it again.", {
      receiptKey: "Missing",
    });
  const [from] = raw.auctionId
    ? await db.select({ id: auctions.id }).from(auctions).where(eq(auctions.publicId, raw.auctionId))
    : [];
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from users where id = ${user.id} for no key update`);
      const waiting = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.submittedBy, user.id),
            eq(payments.kind, "deposit"),
            eq(payments.status, "waiting"),
          ),
        );
      if (waiting.length >= MAX_WAITING)
        throw new ApiError(
          409,
          "conflict",
          "Some payments are already waiting to be checked. Please wait for them.",
        );
      const [pay] = await tx
        .insert(payments)
        .values({
          kind: "deposit",
          auctionId: from?.id ?? null,
          amountSantim: amount,
          method: raw.method,
          reference,
          receiptKey: raw.receiptKey,
          submittedBy: user.id,
        })
        .returning({ id: payments.id });
      const a = etbBoth(amount);
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pay${pay!.id}:staff:${id}`,
          text: both(
            `New payment to check: a deposit of ${a.en} to bid. The person waits for it.`,
            `የሚረጋገጥ አዲስ ክፍያ፦ ለጨረታ መያዣ ${a.am}። ሰውየው እየጠበቁ ነው።`,
          ),
          buttons: [[{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(BOT, pay!.id) }]],
        });
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    throw err;
  }
}

/** The team saw the money (billing.ts confirmPayment, with the payment locked). */
export async function depositConfirmed(tx: Tx, p: Payment) {
  await tx
    .insert(depositMoves)
    .values({ userId: p.submittedBy, kind: "paid", santim: p.amountSantim, paymentId: p.id });
  const { free } = await walletOf(p.submittedBy, tx);
  const { depositPct } = await auctionRules(tx);
  const [a] = p.auctionId
    ? await tx
        .select({ publicId: auctions.publicId, pct: auctions.depositPct })
        .from(auctions)
        .where(
          and(eq(auctions.id, p.auctionId), eq(auctions.status, "open"), sql`${auctions.endsAt} > now()`),
        )
    : [];
  const [who] = await tx
    .select({ id: users.id, phone: users.phone })
    .from(users)
    .where(eq(users.id, p.submittedBy));
  const canBid = (await isOn("auctions", tx)) && (await banOf(who!, "auction", tx)) === null;
  const upTo = etbBoth(coveredBy(free, a?.pct || depositPct || 5));
  await queueMessage(tx, {
    chatId: p.submittedBy,
    dedupeKey: `pay${p.id}:confirmed:${p.submittedBy}`,
    text: canBid
      ? both(
          `Your deposit arrived, thank you. You can now bid up to ${upTo.en}.`,
          `መያዣዎ ደርሷል፣ እናመሰግናለን። አሁን እስከ ${upTo.am} ድረስ ዋጋ መስጠት ይችላሉ።`,
        )
      : both(
          "Your deposit arrived, thank you. You can't bid right now, but you can ask for it back at any time.",
          "መያዣዎ ደርሷል፣ እናመሰግናለን። አሁን ዋጋ መስጠት አይችሉም፤ ገንዘቡ እንዲመለስልዎ በማንኛውም ጊዜ መጠየቅ ይችላሉ።",
        ),
    buttons: [
      [
        a
          ? { text: both("Back to the auction", "ወደ ጨረታው"), url: auctionLink(BOT, a.publicId) }
          : { text: MY_DEPOSIT, url: depositLink(BOT) },
      ],
    ],
  });
}

export async function depositRejected(tx: Tx, p: Payment, reason: string, refund: boolean) {
  await queueMessage(tx, {
    chatId: p.submittedBy,
    dedupeKey: `pay${p.id}:rejected:${p.submittedBy}`,
    text: refund
      ? both(
          `We received your deposit but can't use it.\n\nReason: ${reason}\n\nWe will send the money back to you.`,
          `መያዣዎን ተቀብለናል፣ ግን ልንጠቀምበት አንችልም።\n\nምክንያት፦ ${reason}\n\nገንዘቡን መልሰን እንልክልዎታለን።`,
        )
      : both(
          `We couldn't find your deposit.\n\nReason: ${reason}\n\nYou can send it again with the right details.`,
          `መያዣዎን ማግኘት አልቻልንም።\n\nምክንያት፦ ${reason}\n\nትክክለኛውን መረጃ አስገብተው እንደገና መላክ ይችላሉ።`,
        ),
    buttons: [[{ text: MY_DEPOSIT, url: depositLink(BOT) }]],
  });
}

// ── Sending it back ──────────────────────────────────────────

/** "Send my money back": everything that is free now. Works for banned people and while auctions are off. */
export async function askDepositBack(user: User): Promise<void> {
  needPhone(user);
  await db.transaction(async (tx) => {
    const [now] = await tx.execute<{ phone: string | null }>(
      sql`select phone from users where id = ${user.id} for no key update`,
    );
    const { free } = await walletOf(user.id, tx);
    const [had] = await tx
      .select({ id: depositReturns.id })
      .from(depositReturns)
      .where(and(eq(depositReturns.userId, user.id), eq(depositReturns.status, "waiting")));
    if (had)
      throw new ApiError(409, "conflict", "We are already sending your money back. Please wait for it.");
    if (free <= 0) throw new ApiError(409, "conflict", "Nothing of your deposit is free right now.");
    const [r] = await tx
      .insert(depositReturns)
      .values({ userId: user.id, phone: now!.phone, santim: free })
      .returning();
    await tx.insert(depositMoves).values({ userId: user.id, kind: "back", santim: -free, returnId: r!.id });
    const a = etbBoth(free);
    for (const id of await checkers(tx))
      await queueMessage(tx, {
        chatId: id,
        dedupeKey: `deposit:return${r!.id}:${id}`,
        text: both(
          `Someone asks for their deposit back: ${a.en}. Please send it.`,
          `አንድ ሰው መያዣቸው እንዲመለስ ጠይቀዋል፦ ${a.am}። እባክዎ ይላኩላቸው።`,
        ),
        buttons: [[{ text: both("See it", "ይመልከቱ"), url: adminReturnLink(BOT, r!.id) }]],
      });
  });
}

/** What the team has to send back, oldest first. */
export async function waitingReturns() {
  const rows = await db
    .select({
      id: depositReturns.id,
      userId: depositReturns.userId,
      santim: depositReturns.santim,
      at: depositReturns.createdAt,
      first: users.firstName,
      last: users.lastName,
    })
    .from(depositReturns)
    .innerJoin(users, eq(users.id, depositReturns.userId))
    .where(eq(depositReturns.status, "waiting"))
    .orderBy(depositReturns.id)
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    name: [r.first, r.last].filter(Boolean).join(" "),
    santim: r.santim,
    at: r.at.toISOString(),
  }));
}
export const waitingReturnCount = async () =>
  (
    await db.execute<{ n: number }>(
      sql`select count(*)::int as n from deposit_returns where status = 'waiting'`,
    )
  )[0]!.n;

/** One of them, with what the person paid before, to compare the number and the name. */
export async function returnDetail(id: number) {
  const [r] = await db
    .select({ r: depositReturns, first: users.firstName, last: users.lastName })
    .from(depositReturns)
    .innerJoin(users, eq(users.id, depositReturns.userId))
    .where(eq(depositReturns.id, id));
  if (!r) throw new ApiError(404, "not_found", "Payment not found.");
  const paid = await db
    .select({
      id: payments.id,
      amountSantim: payments.amountSantim,
      method: payments.method,
      reference: payments.reference,
      at: payments.createdAt,
    })
    .from(payments)
    .where(
      and(
        eq(payments.submittedBy, r.r.userId),
        eq(payments.kind, "deposit"),
        eq(payments.status, "confirmed"),
      ),
    )
    .orderBy(desc(payments.id))
    .limit(5);
  return {
    id: r.r.id,
    userId: r.r.userId,
    name: [r.first, r.last].filter(Boolean).join(" "),
    phone: r.r.phone,
    santim: r.r.santim,
    status: r.r.status,
    reference: r.r.reference,
    note: r.r.note,
    at: r.r.createdAt.toISOString(),
    decidedAt: r.r.decidedAt?.toISOString() ?? null,
    paid,
  };
}

/** The team sent it, or couldn't: then it is in the deposit again and the person is told why. */
export async function decideReturn(
  staffId: number,
  id: number,
  answer: { sent: true; reference: string } | { sent: false; note: string },
) {
  const reference = answer.sent ? cleanReference(answer.reference) : null;
  const note = answer.sent ? null : answer.note.replace(/\s+/g, " ").trim().slice(0, 300);
  if (note !== null && note.length < 5)
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { note: "Needed" });
  await db.transaction(async (tx) => {
    const [r] = await tx.select().from(depositReturns).where(eq(depositReturns.id, id)).for("update");
    if (!r) throw new ApiError(404, "not_found", "Payment not found.");
    if (r.status !== "waiting") throw new ApiError(409, "conflict", "Someone already decided this.");
    if (r.userId === staffId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
    await tx
      .update(depositReturns)
      .set({
        status: answer.sent ? "sent" : "failed",
        reference,
        note,
        decidedBy: staffId,
        decidedAt: sql`now()`,
      })
      .where(eq(depositReturns.id, id));
    if (!answer.sent)
      await tx
        .insert(depositMoves)
        .values({ userId: r.userId, kind: "kept", santim: r.santim, returnId: id });
    await tx.insert(auditLog).values({
      actorUserId: staffId,
      action: answer.sent ? "platform.deposit_sent" : "platform.deposit_not_sent",
      target: `user:${r.userId}`,
      data: { return: id, santim: r.santim, reference, note },
    });
    const a = etbBoth(r.santim);
    await queueMessage(tx, {
      chatId: r.userId,
      dedupeKey: `deposit:return${id}:done`,
      text: answer.sent
        ? both(
            `We sent your deposit back: ${a.en}. Transaction number: ${reference}.`,
            `መያዣዎን መልሰን ልከናል፦ ${a.am}። የግብይት ቁጥር፦ ${reference}።`,
          )
        : both(
            `We couldn't send your ${a.en} back, so it is in your deposit again.\n\nReason: ${note}`,
            `${a.am} መልሰን መላክ አልቻልንም፣ ስለዚህ እንደገና በመያዣዎ ውስጥ ነው።\n\nምክንያት፦ ${note}`,
          ),
      buttons: [[{ text: MY_DEPOSIT, url: depositLink(BOT) }]],
    });
  });
}

// ── The person's page ────────────────────────────────────────

/** For the bid page: what this person could bid here now. */
export async function depositHere(user: User, a: { id: number; depositPct: number }) {
  if (a.depositPct === 0) return null;
  const has = await spendable(user.id, a.id);
  const [w] = await db
    .select({ n: sql<number>`coalesce(sum(${payments.amountSantim}), 0)`.mapWith(Number) })
    .from(payments)
    .where(
      and(eq(payments.submittedBy, user.id), eq(payments.kind, "deposit"), eq(payments.status, "waiting")),
    );
  return { pct: a.depositPct, upToSantim: coveredBy(has, a.depositPct), hasSantim: has, waitingSantim: w!.n };
}

export async function myDeposit(user: User) {
  const [wallet, rules, billing] = await Promise.all([walletOf(user.id), auctionRules(), getBilling()]);
  const since = sql`coalesce((select forgotten_at from users where id = ${user.id}), '-infinity'::timestamptz)`;
  const moves = await db
    .select({
      id: depositMoves.id,
      kind: depositMoves.kind,
      santim: depositMoves.santim,
      at: depositMoves.createdAt,
    })
    .from(depositMoves)
    .where(and(eq(depositMoves.userId, user.id), sql`${depositMoves.createdAt} > ${since}`))
    .orderBy(desc(depositMoves.id))
    .limit(30);
  const waiting = await db
    .select({ id: payments.id, santim: payments.amountSantim, at: payments.createdAt })
    .from(payments)
    .where(
      and(eq(payments.submittedBy, user.id), eq(payments.kind, "deposit"), eq(payments.status, "waiting")),
    )
    .orderBy(payments.id);
  const [going] = await db
    .select({ santim: depositReturns.santim })
    .from(depositReturns)
    .where(and(eq(depositReturns.userId, user.id), eq(depositReturns.status, "waiting")));
  const ids = [...new Set(wallet.holds.flatMap((h) => (h.auctionId ? [h.auctionId] : [])))];
  const names = ids.length
    ? await db.execute<{ id: number; public_id: string; name: string; photo: string | null }>(sql`
        select a.id, a.public_id, p.name,
          (select url from product_photos f where f.product_id = p.id order by f.sort limit 1) as photo
        from auctions a join products p on p.id = a.product_id where ${inArray(sql`a.id`, ids)}`)
    : [];
  const of = new Map(names.map((n) => [Number(n.id), n]));
  return {
    pct: rules.depositPct,
    balanceSantim: wallet.balance,
    inUseSantim: Math.min(wallet.inUse, wallet.balance),
    freeSantim: wallet.free,
    upToSantim: coveredBy(wallet.free, rules.depositPct),
    holds: wallet.holds.map((h) => {
      const a = h.auctionId ? of.get(h.auctionId) : undefined;
      return {
        why: h.why,
        santim: h.santim,
        ofSantim: h.ofSantim,
        auctionId: a?.public_id ?? null,
        name: a?.name ?? null,
        photoUrl: mediaUrl(a?.photo ?? null),
      };
    }),
    moves: moves.map((m) => ({ ...m, at: m.at.toISOString() })),
    waiting: waiting.map((p) => ({ ...p, at: p.at.toISOString() })),
    goingBackSantim: going?.santim ?? 0,
    payTo: billing.payTo,
    methods: payMethods(billing),
  };
}
