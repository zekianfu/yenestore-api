/**
 * "Problem with my order" (2 January 2027): the buyer says what is wrong, with photos, and the shop
 * answers what it will do. No money moves through Yene Store.
 *
 * - From when the shop confirmed the order until 7 days after it was delivered; one per order.
 * - open → answered by the shop → solved, which only the buyer says. The buyer can also ask Yene
 *   Store to look: after an answer, or when the shop said nothing for a day. The team then writes
 *   what it decided, and both sides read it.
 * - The photos are in the private bucket: the buyer, the shop's team and Yene Store see them.
 */
import { and, asc, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  orderItems,
  orderProblems,
  orders,
  platformStaff,
  shops,
  users,
  type ProblemAnswer,
  type ProblemReason,
  type ProblemStatus,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { both, type Both } from "../lib/say";
import { adminProblemLink, manageProblemsLink, orderLink } from "../lib/start-param";
import { cutText, maskPhone } from "../lib/text";
import { sinceForgotten } from "./account";
import { lockPerson } from "./id-check";
import { refuseOwnShop } from "./own-shop";
import { queueMessage } from "./queue";
import { shortName } from "./reviews";
import { alertRecipients } from "./shops";
import { createPersonUpload, paperExists, personKeyOk, readPaper, type ImageType } from "./storage";
import type { User } from "./users";

export const PROBLEM_DAYS = 7;
/** Without an answer from the shop, the buyer can ask Yene Store after this long. */
export const WAIT_HOURS = 24;
/** An answer the buyer says nothing about counts as agreed after this long. */
export const ANSWER_DAYS = 7;
export const MAX_PROBLEM_PHOTOS = 3;
const PAGE = 30;
const BOT = env.TELEGRAM_BOT_USERNAME;

type Row = typeof orderProblems.$inferSelect;
type Order = typeof orders.$inferSelect;

const words = (raw: string | null | undefined, max: number) =>
  cutText(
    (raw ?? "")
      .replace(/[^\S\n]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    max,
  ).trim() || null;

/** Whether a problem can be told about this order now. */
export function canTell(
  o: Pick<Order, "status" | "deliveredAt" | "buyerReceivedAt">,
  now = Date.now(),
): boolean {
  if (["confirmed", "out_for_delivery", "ready_for_pickup"].includes(o.status)) return true;
  if (o.status !== "delivered") return false;
  const at = (o.deliveredAt ?? o.buyerReceivedAt)?.getTime();
  return at !== undefined && now - at < PROBLEM_DAYS * 86_400_000;
}

const REASON_WORDS: Record<ProblemReason, Both> = {
  wrong: both("It's the wrong item", "የተሳሳተ ዕቃ ነው"),
  broken: both("It's broken or damaged", "የተሰበረ ወይም የተበላሸ ነው"),
  missing: both("Something is missing", "የጎደለ ነገር አለ"),
  other: both("Something else", "ሌላ ነገር"),
};
const ANSWER_WORDS: Record<ProblemAnswer, Both> = {
  replace: both("The shop will bring another one.", "ሱቁ ሌላ ያመጣል።"),
  refund: both("The shop will give the money back.", "ሱቁ ገንዘቡን ይመልሳል።"),
  explain: both("The shop explained.", "ሱቁ ማብራሪያ ሰጥቷል።"),
};

/** When the buyer may ask the team: now, or at a time still to come, or never (already over). */
const teamFrom = (p: Row): Date | null =>
  p.status === "answered"
    ? p.answeredAt
    : p.status === "open"
      ? new Date(p.createdAt.getTime() + WAIT_HOURS * 3_600_000)
      : null;

const view = (p: Row) => ({
  id: p.id,
  reason: p.reason,
  body: p.body,
  photos: p.photos.length,
  status: p.status,
  answer: p.answer,
  answerNote: p.answerNote,
  answeredAt: p.answeredAt?.toISOString() ?? null,
  teamAt: p.teamAt?.toISOString() ?? null,
  teamFrom: teamFrom(p)?.toISOString() ?? null,
  outcome: p.outcome,
  closedAt: p.closedAt?.toISOString() ?? null,
  at: p.createdAt.toISOString(),
});

// ── The buyer ────────────────────────────────────────────────

async function buyersOrder(conn: Conn, shopId: ShopId, buyerId: number, publicId: string) {
  const [o] = await conn
    .select()
    .from(orders)
    .where(
      inShop(
        orders.shopId,
        shopId,
        eq(orders.publicId, publicId),
        eq(orders.buyerId, buyerId),
        sinceForgotten(buyerId),
      ),
    );
  if (!o) throw new ApiError(404, "not_found", "Order not found.");
  return o;
}

/** For the order page: what was told, or whether something can be. */
export async function problemOfOrder(shopId: ShopId, buyerId: number, publicId: string) {
  const o = await buyersOrder(db, shopId, buyerId, publicId);
  const [p] = await db.select().from(orderProblems).where(eq(orderProblems.orderId, o.id));
  return { problem: p ? view(p) : null, canTell: !p && canTell(o) };
}

export async function createProblemUpload(
  user: User,
  shopId: ShopId,
  publicId: string,
  contentType: ImageType,
) {
  const o = await buyersOrder(db, shopId, user.id, publicId);
  if (!canTell(o)) throw tooLate();
  return createPersonUpload(user.id, "problem", contentType);
}
const tooLate = () =>
  new ApiError(409, "conflict", "You can tell about a problem until 7 days after the order was delivered.");

export async function tellProblem(
  user: User,
  shopId: ShopId,
  publicId: string,
  input: { reason: ProblemReason; body?: string | null; photos?: string[] },
) {
  const body = words(input.body, 1000);
  if (input.reason === "other" && (!body || body.length < 5))
    throw new ApiError(422, "validation_failed", "Write what is wrong.", { body: "Needed" });
  const photos = [...new Set(input.photos ?? [])];
  if (photos.length > MAX_PROBLEM_PHOTOS)
    throw new ApiError(422, "validation_failed", "Add up to 3 photos.", { photos: "Too many" });
  for (const key of photos)
    if (!personKeyOk(key, "problem", user.id) || !(await paperExists(key, true)))
      throw new ApiError(422, "validation_failed", "A photo didn't arrive. Add it again.", {
        photos: "Missing",
      });
  try {
    await db.transaction(async (tx) => {
      await lockPerson(tx, user);
      const [shop] = await tx
        .select({ name: shops.name, code: shops.code, deletedAt: shops.deletedAt })
        .from(shops)
        .where(eq(shops.id, shopId))
        .for("share");
      const o = await buyersOrder(tx, shopId, user.id, publicId);
      if (!canTell(o)) throw tooLate();
      if (!shop || shop.deletedAt) throw new ApiError(409, "conflict", "This shop was deleted.");
      const [p] = await tx
        .insert(orderProblems)
        .values({ shopId, orderId: o.id, buyerId: user.id, reason: input.reason, body, photos })
        .returning();
      const why = REASON_WORDS[input.reason];
      const more = body ? `\n\n${body}` : "";
      for (const id of await alertRecipients(shopId, tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pb${p!.id}:shop:${id}`,
          text: both(
            `A problem with order #${o.number} at ${shop.name}: ${why.en}.${more}\n\nPlease answer what you will do.`,
            `በ${shop.name} በትዕዛዝ #${o.number} ላይ ችግር አለ፦ ${why.am}።${more}\n\nእባክዎ ምን እንደሚያደርጉ ይመልሱ።`,
          ),
          buttons: [[{ text: both("Answer", "ይመልሱ"), url: manageProblemsLink(BOT, shop.code) }]],
        });
    });
  } catch (err) {
    if (isUniqueViolation(err, "order_problems_orderId_unique"))
      throw new ApiError(409, "conflict", "You already told about a problem with this order.");
    throw err;
  }
}

/** "It's solved", or "Ask Yene Store to look". */
export async function buyerSays(user: User, shopId: ShopId, publicId: string, what: "solved" | "team") {
  await db.transaction(async (tx) => {
    const o = await buyersOrder(tx, shopId, user.id, publicId);
    const [p] = await tx.select().from(orderProblems).where(eq(orderProblems.orderId, o.id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "This problem wasn't found.");
    if (p.status === "solved" || p.status === "closed")
      throw new ApiError(409, "conflict", "This problem is already closed.");
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId));
    if (what === "solved") {
      await tx
        .update(orderProblems)
        .set({ status: "solved", closedAt: sql`now()`, closedBy: user.id })
        .where(eq(orderProblems.id, p.id));
      for (const id of await alertRecipients(shopId, tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pb${p.id}:solved:${id}`,
          text: both(
            `The buyer says the problem with order #${o.number} is solved. Thank you.`,
            `ገዢው በትዕዛዝ #${o.number} ላይ የነበረው ችግር ተፈትቷል ብለዋል። እናመሰግናለን።`,
          ),
        });
      return;
    }
    if (p.status === "team") throw new ApiError(409, "conflict", "Yene Store is already looking at it.");
    if (teamFrom(p)!.getTime() > Date.now())
      throw new ApiError(409, "conflict", "Give the shop a day to answer first.");
    await tx
      .update(orderProblems)
      .set({ status: "team", teamAt: sql`now()` })
      .where(eq(orderProblems.id, p.id));
    for (const { id } of await tx.select({ id: platformStaff.userId }).from(platformStaff))
      await queueMessage(tx, {
        chatId: id,
        dedupeKey: `pb${p.id}:staff:${id}`,
        text: both(
          `A buyer asks Yene Store to look at a problem with order #${o.number} from ${shop!.name}.`,
          `አንድ ገዢ ከ${shop!.name} በተገዛው ትዕዛዝ #${o.number} ላይ ያለውን ችግር የኔ ስቶር እንዲያይ ጠይቋል።`,
        ),
        buttons: [[{ text: both("Look", "ይመልከቱ"), url: adminProblemLink(BOT, p.id) }]],
      });
  });
}

// ── The shop ─────────────────────────────────────────────────

async function listOf(where: SQL | undefined, oldest = false) {
  const rows = await db
    .select({
      p: orderProblems,
      o: orders,
      shopName: shops.name,
      shopCode: shops.code,
      first: users.firstName,
      last: users.lastName,
    })
    .from(orderProblems)
    .innerJoin(orders, eq(orders.id, orderProblems.orderId))
    .innerJoin(shops, eq(shops.id, orderProblems.shopId))
    .innerJoin(users, eq(users.id, orderProblems.buyerId))
    .where(where)
    .orderBy(oldest ? asc(orderProblems.teamAt) : desc(orderProblems.id))
    .limit(PAGE + 1);
  const ids = rows.map((r) => r.o.id);
  const items = ids.length
    ? await db
        .select({ orderId: orderItems.orderId, name: orderItems.productName, qty: orderItems.qty })
        .from(orderItems)
        .where(inArray(orderItems.orderId, ids))
        .orderBy(asc(orderItems.id))
    : [];
  const next = rows.length > PAGE ? rows[PAGE - 1]!.p.id : null;
  return { rows: rows.slice(0, PAGE), items, next };
}

/** Problems that wait for the shop first, then the rest. */
export async function shopProblems(shopId: ShopId, tab: "open" | "all", after?: number) {
  const { rows, items, next } = await listOf(
    and(
      eq(orderProblems.shopId, shopId),
      tab === "open" ? inArray(orderProblems.status, ["open", "answered", "team"]) : undefined,
      after ? lt(orderProblems.id, after) : undefined,
    ),
  );
  return {
    problems: rows.map(({ p, o }) => ({
      ...view(p),
      orderNumber: o.number,
      buyerName: o.buyerName,
      items: items.filter((i) => i.orderId === o.id),
    })),
    next,
    open: await shopOpenProblems(shopId),
  };
}

/** How many wait for the shop's answer. */
export async function shopOpenProblems(shopId: number, conn: Conn = db): Promise<number> {
  const [r] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(orderProblems)
    .where(and(eq(orderProblems.shopId, shopId), eq(orderProblems.status, "open")));
  return r?.n ?? 0;
}

/**
 * Owner or manager (checked by the route). The answer can be changed until the problem is over, or for
 * a week: then it counts as agreed (earn.ts). The week counts from the first answer, so changing it
 * again and again puts nothing off.
 */
export async function shopAnswers(
  shopId: ShopId,
  userId: number,
  id: number,
  input: { answer: ProblemAnswer; note?: string | null },
) {
  const note = words(input.note, 500);
  if (input.answer === "explain" && (!note || note.length < 5))
    throw new ApiError(422, "validation_failed", "Write your explanation.", { note: "Needed" });
  await db.transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(orderProblems)
      .where(and(eq(orderProblems.id, id), eq(orderProblems.shopId, shopId)))
      .for("update");
    if (!p) throw new ApiError(404, "not_found", "This problem wasn't found.");
    if (p.status === "solved" || p.status === "closed")
      throw new ApiError(409, "conflict", "This problem is already closed.");
    if (p.status === "answered" && p.answeredAt!.getTime() < Date.now() - ANSWER_DAYS * 86_400_000)
      throw new ApiError(409, "conflict", "Your answer is a week old. It can't be changed any more.");
    const [next] = await tx
      .update(orderProblems)
      .set({
        // With the team looking already, it stays with them: they read the new answer too.
        status: p.status === "team" ? "team" : "answered",
        answer: input.answer,
        answerNote: note,
        answeredBy: userId,
        answeredAt: p.answeredAt ?? sql`now()`,
      })
      .where(eq(orderProblems.id, id))
      .returning();
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: "order.problem_answer",
      target: `problem:${id}`,
      data: { answer: input.answer },
    });
    const a = ANSWER_WORDS[input.answer];
    await tellBuyer(tx, next!, `answer${Date.now()}`, (n, shop) =>
      both(
        `${shop} answered about order #${n}: ${a.en}${note ? `\n\n${note}` : ""}\n\nTell us when it's solved, or ask Yene Store to look.`,
        `${shop} ስለ ትዕዛዝ #${n} መልሷል፦ ${a.am}${note ? `\n\n${note}` : ""}\n\nሲፈታ ይንገሩን፤ ወይም የኔ ስቶር እንዲያየው ይጠይቁ።`,
      ),
    );
  });
}

async function tellBuyer(tx: Tx, p: Row, step: string, say: (number: number, shop: string) => Both) {
  const [r] = await tx
    .select({ number: orders.number, publicId: orders.publicId, shop: shops.name, code: shops.code })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .where(eq(orders.id, p.orderId));
  await queueMessage(tx, {
    chatId: p.buyerId,
    dedupeKey: `pb${p.id}:${step}`,
    text: say(r!.number, r!.shop),
    buttons: [[{ text: both("Open my order", "ትዕዛዜን ክፈት"), url: orderLink(BOT, r!.code, r!.publicId) }]],
  });
}

// ── The team ─────────────────────────────────────────────────

export async function teamProblems(tab: "waiting" | "all", after?: number) {
  const { rows, next } = await listOf(
    and(
      tab === "waiting" ? eq(orderProblems.status, "team") : undefined,
      after ? lt(orderProblems.id, after) : undefined,
    ),
    tab === "waiting",
  );
  return {
    problems: rows.map(({ p, o, shopName, first, last }) => ({
      ...view(p),
      orderNumber: o.number,
      shop: shopName,
      buyer: shortName(first, last),
    })),
    // Waiting: who waited longest comes first, and the list shows the first 30.
    next: tab === "waiting" ? null : next,
  };
}
export async function teamProblemCount(): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(orderProblems)
    .where(eq(orderProblems.status, "team"));
  return r?.n ?? 0;
}

export async function teamProblem(id: number) {
  const { rows, items } = await listOf(eq(orderProblems.id, id));
  const r = rows[0];
  if (!r) throw new ApiError(404, "not_found", "This problem wasn't found.");
  const [more] = await db.execute<{ shop: number; buyer: number }>(sql`
    select count(*) filter (where shop_id = ${r.p.shopId})::int as shop,
           count(*) filter (where buyer_id = ${r.p.buyerId})::int as buyer
    from order_problems where id <> ${id} and created_at > now() - interval '180 days'`);
  return {
    ...view(r.p),
    orderNumber: r.o.number,
    orderStatus: r.o.status,
    deliveredAt: r.o.deliveredAt?.toISOString() ?? null,
    totalSantim: r.o.totalSantim,
    phone: r.o.phone ? maskPhone(r.o.phone) : null,
    shop: { id: r.p.shopId, name: r.shopName, code: r.shopCode },
    buyer: shortName(r.first, r.last),
    items,
    /** Other problems in the last 180 days. */
    others: more!,
  };
}

/** What the team decided. Both sides read it. `moneyBack`: then nobody earns from the order (earn.ts). */
export async function closeProblem(
  staffId: number,
  id: number,
  raw: string,
  moneyBack: boolean | null = null,
) {
  const outcome = words(raw, 500);
  if (!outcome || outcome.length < 5)
    throw new ApiError(422, "validation_failed", "Write what you decided.", { outcome: "Needed" });
  await db.transaction(async (tx) => {
    const [p] = await tx.select().from(orderProblems).where(eq(orderProblems.id, id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "This problem wasn't found.");
    if (p.buyerId === staffId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
    await refuseOwnShop(
      tx,
      p.shopId,
      staffId,
      "You work or worked at this shop. Another person must decide.",
    );
    if (p.status !== "team") throw new ApiError(409, "conflict", "Someone already decided this.");
    await tx
      .update(orderProblems)
      .set({ status: "closed", outcome, moneyBack, closedBy: staffId, closedAt: sql`now()` })
      .where(eq(orderProblems.id, id));
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: staffId,
      action: "platform.problem_close",
      target: `user:${p.buyerId}`,
      data: { problem: id, note: outcome, ...(moneyBack === null ? {} : { moneyBack }) },
    });
    await tellBuyer(tx, p, "closed", (n) =>
      both(
        `Yene Store looked at the problem with order #${n}.\n\n${outcome}`,
        `የኔ ስቶር በትዕዛዝ #${n} ላይ የነበረውን ችግር አይቷል።\n\n${outcome}`,
      ),
    );
    const [o] = await tx.select({ number: orders.number }).from(orders).where(eq(orders.id, p.orderId));
    const [shop] = await tx.select({ code: shops.code }).from(shops).where(eq(shops.id, p.shopId));
    for (const to of await alertRecipients(trustedShopId(p.shopId), tx))
      await queueMessage(tx, {
        chatId: to,
        dedupeKey: `pb${id}:closed:shop:${to}`,
        text: both(
          `Yene Store looked at the problem with order #${o!.number}.\n\n${outcome}`,
          `የኔ ስቶር በትዕዛዝ #${o!.number} ላይ የነበረውን ችግር አይቷል።\n\n${outcome}`,
        ),
        buttons: [[{ text: both("Open", "ክፈት"), url: manageProblemsLink(BOT, shop!.code) }]],
      });
  });
}

/** One photo, passed through after the route checked who asks. */
export async function problemPhoto(where: SQL | undefined, at: number) {
  const [p] = await db.select({ photos: orderProblems.photos }).from(orderProblems).where(where);
  const key = p?.photos[at];
  if (!key) throw new ApiError(404, "not_found", "Photo not found.");
  return readPaper(key);
}
export const photoForBuyer = async (shopId: ShopId, buyerId: number, publicId: string, at: number) =>
  problemPhoto(eq(orderProblems.orderId, (await buyersOrder(db, shopId, buyerId, publicId)).id), at);
export const photoForShop = (shopId: ShopId, id: number, at: number) =>
  problemPhoto(and(eq(orderProblems.id, id), eq(orderProblems.shopId, shopId)), at);
export const photoForTeam = (id: number, at: number) => problemPhoto(eq(orderProblems.id, id), at);

// ── Deleting ─────────────────────────────────────────────────

const OVER: ProblemStatus[] = ["open", "answered", "team"];

/** The buyer deletes their account: no words or photos stay. Photo keys to remove after the commit. */
export async function forgetProblems(tx: Tx, userId: number): Promise<string[]> {
  const rows = await tx
    .select({ id: orderProblems.id, photos: orderProblems.photos })
    .from(orderProblems)
    .where(eq(orderProblems.buyerId, userId))
    .for("update");
  if (!rows.length) return [];
  await tx
    .update(orderProblems)
    .set({
      body: null,
      photos: [],
      status: sql`case when ${orderProblems.status} in ('open', 'answered', 'team') then 'closed' else ${orderProblems.status} end`,
      outcome: sql`case when ${orderProblems.status} in ('open', 'answered', 'team') then 'The buyer deleted their account.' else ${orderProblems.outcome} end`,
      closedAt: sql`coalesce(${orderProblems.closedAt}, now())`,
    })
    .where(eq(orderProblems.buyerId, userId));
  // What the bot told the shop in the buyer's words.
  const ids = sql`array[${sql.join(
    rows.map((r) => sql`${r.id}`),
    sql`, `,
  )}]::int[]`;
  await tx.execute(sql`
    update outbox set payload = '{"text":"(removed)"}'::jsonb,
      status = case when status = 'pending' then 'dead' else status end
    where dedupe_key ~ '^pb[0-9]+:' and substring(dedupe_key from '^pb([0-9]+):')::int = any(${ids})`);
  return rows.flatMap((r) => r.photos);
}

/** The shop is deleted: what was still open ends, and the buyer keeps what was written. */
export async function closeShopProblems(tx: Tx, shopId: number, staffId: number) {
  await tx
    .update(orderProblems)
    .set({
      status: "closed",
      outcome: "Shop deleted by Yene Store.",
      closedBy: staffId,
      closedAt: sql`now()`,
    })
    .where(and(eq(orderProblems.shopId, shopId), inArray(orderProblems.status, OVER)));
}
