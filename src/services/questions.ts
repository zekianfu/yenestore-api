/**
 * Questions (2 January 2027): a buyer writes to a shop or a person about one item, without either
 * side showing a phone number.
 *
 * - One thread per buyer and item. Text only. The bot tells the other side, who answers in the app
 *   or by replying to the bot's message.
 * - A shop can show a question and its answer on the item's page, without the buyer's name.
 * - Either side can end the thread. A shop's blocked buyers can't write to it.
 * - Deleting an account, or a shop, removes its threads for both sides.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  outbox,
  products,
  questionMessages,
  questionThreads,
  shops,
  things,
  users,
  type QuestionKind,
} from "../db/schema";
import { trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { sharedRateLimit } from "../lib/rate-limit";
import { both, type Both } from "../lib/say";
import { questionLink } from "../lib/start-param";
import { cutText, withoutNumbers } from "../lib/text";
import { requireNotBanned } from "./bans";
import { lockPerson } from "./id-check";
import { assertNotBlocked } from "./orders";
import { queueMessage } from "./queue";
import { reviewerName } from "./reviews";
import { alertRecipients, resolveVisibleShop, roleIn } from "./shops";
import { mediaUrl } from "./storage";
import { isOn, requireOn } from "./switches";
import { shownThing } from "./things";
import { getUser, type User } from "./users";

const NEW_A_DAY = 20;
const WRITES = { limit: 30, windowMs: 10 * 60_000 };
/** This many in a row without an answer, then wait. */
const IN_A_ROW = 5;
const PAGE = 30;

type Thread = typeof questionThreads.$inferSelect;
type Side = "buyer" | "seller";

// ── What can be asked about ──────────────────────────────────

/** What a question is about: an item, a thing, or (later) an auction. */
export interface Subject {
  id: number;
  publicId: string;
  name: string;
  photo: string | null;
  shopId: number | null;
  sellerId: number | null;
}
interface Source {
  /** What buyers can see now. `shop` is the shop's code, for what belongs to one. */
  find(publicId: string, shop?: string): Promise<Subject | null>;
  /** Locks it against going away, and says whether it is still there. */
  hold(tx: Tx, id: number): Promise<boolean>;
  /** Names and photos for lists, whatever state they are in. */
  load(ids: number[]): Promise<Subject[]>;
}

const itemCols = {
  id: products.id,
  publicId: products.publicId,
  name: products.name,
  shopId: products.shopId,
  photo: sql<string | null>`(select url from product_photos pp
    where pp.product_id = products.id order by pp.sort limit 1)`,
};
const thingCols = {
  id: things.id,
  publicId: things.publicId,
  name: things.name,
  sellerId: things.sellerId,
  photo: sql<string | null>`(select key from thing_photos tp
    where tp.thing_id = things.id and tp.key is not null order by tp.sort limit 1)`,
};
const asItem = (r: Omit<Subject, "sellerId">): Subject => ({
  ...r,
  photo: mediaUrl(r.photo),
  sellerId: null,
});
const asThing = (r: Omit<Subject, "shopId">): Subject => ({ ...r, photo: mediaUrl(r.photo), shopId: null });

/** Another kind (auctions) adds itself here. */
export const SOURCES: Partial<Record<QuestionKind, Source>> = {
  item: {
    async find(publicId, shop) {
      const { shopId } = await resolveVisibleShop(shop ?? "");
      const [p] = await db
        .select(itemCols)
        .from(products)
        .where(
          and(eq(products.shopId, shopId), eq(products.publicId, publicId), eq(products.status, "active")),
        );
      return p ? asItem(p) : null;
    },
    async hold(tx, id) {
      const [p] = await tx
        .select({ deleted: shops.deletedAt })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(eq(products.id, id))
        .for("share", { of: shops });
      return p !== undefined && p.deleted === null;
    },
    load: async (ids) =>
      (await db.select(itemCols).from(products).where(inArray(products.id, ids))).map(asItem),
  },
  thing: {
    async find(publicId) {
      const t = await shownThing(publicId);
      if (!t) return null;
      const [row] = await db.select(thingCols).from(things).where(eq(things.id, t.id));
      return asThing(row!);
    },
    async hold(tx, id) {
      const [t] = await tx
        .select({ status: things.status })
        .from(things)
        .where(eq(things.id, id))
        .for("share");
      return t !== undefined && t.status !== "removed";
    },
    load: async (ids) =>
      (await db.select(thingCols).from(things).where(inArray(things.id, ids))).map(asThing),
  },
};

async function subjectsOf(threads: Thread[]) {
  const out = new Map<string, Subject>();
  for (const kind of new Set(threads.map((t) => t.kind))) {
    const ids = [...new Set(threads.filter((t) => t.kind === kind).map((t) => t.targetId))];
    for (const s of (await SOURCES[kind]?.load(ids)) ?? []) out.set(`${kind}:${s.id}`, s);
  }
  return out;
}

// ── Writing ──────────────────────────────────────────────────

function cleanBody(raw: string) {
  const text = cutText(
    raw
      .replace(/[^\S\n]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    500,
  ).trim();
  if (text.length < 2)
    throw new ApiError(422, "validation_failed", "Write your question first.", { body: "Needed" });
  return text;
}

/** Links, names with @ and phone numbers in a bot message stay plain text: an invisible mark breaks them. */
export const unlinked = (text: string) =>
  text.replace(/([.@/#$:])(?=\S)/g, "$1\u2060").replace(/\d(?=(?:[ -]?\d){4})/g, "$&\u2060");

/** The last line of the bot's message: replying to it answers the thread. */
export const replyMark = (id: number) => `Q${id}`;
export const threadOfMark = (text: string | undefined) => {
  const m = /(?:^|\n)Q([1-9]\d{0,8})$/.exec(text ?? "");
  return m ? Number(m[1]) : null;
};

async function writeLimit(userId: number) {
  const r = await sharedRateLimit(`question:${userId}`, WRITES);
  if (!r.ok) throw new ApiError(429, "rate_limited", "Too many messages. Please wait a few minutes.");
}

/** A buyer's first message about something, or one more in the same thread. */
export async function ask(
  user: User,
  about: { kind: QuestionKind; id: string; shop?: string },
  raw: string,
): Promise<number> {
  await requireOn("questions");
  const body = cleanBody(raw);
  const source = SOURCES[about.kind];
  const s = source && (await source.find(about.id, about.shop));
  if (!source || !s) throw new ApiError(404, "not_found", "This isn't for sale any more.");
  if (s.sellerId === user.id) throw new ApiError(403, "forbidden", "This is yours. You can't ask yourself.");
  if (s.shopId && (await roleIn(user.id, trustedShopId(s.shopId))))
    throw new ApiError(403, "forbidden", "You work at this shop. You can't ask it a question.");
  await writeLimit(user.id);
  const [had] = await db
    .select({ id: questionThreads.id })
    .from(questionThreads)
    .where(threadOf(about.kind, s.id, user.id));
  if (!had) {
    const r = await sharedRateLimit(`question-new:${user.id}`, { limit: NEW_A_DAY, windowMs: 86_400_000 });
    if (!r.ok)
      throw new ApiError(429, "rate_limited", "That's a lot for one day. Please try again tomorrow.");
  }
  return db.transaction(async (tx) => {
    await lockPerson(tx, user);
    if (!(await source.hold(tx, s.id))) throw new ApiError(404, "not_found", "This isn't for sale any more.");
    await tx
      .insert(questionThreads)
      .values({ kind: about.kind, targetId: s.id, buyerId: user.id, shopId: s.shopId, sellerId: s.sellerId })
      .onConflictDoNothing();
    const [t] = await tx
      .select()
      .from(questionThreads)
      .where(threadOf(about.kind, s.id, user.id))
      .for("update");
    await write(tx, t!, "buyer", user, body, s);
    return t!.id;
  });
}
const threadOf = (kind: QuestionKind, targetId: number, buyerId: number) =>
  and(
    eq(questionThreads.kind, kind),
    eq(questionThreads.targetId, targetId),
    eq(questionThreads.buyerId, buyerId),
  );

const gone = () => new ApiError(404, "not_found", "This question wasn't found.");

/** Which side of a thread someone is on, looked up now. Anyone else: not found. */
async function sideOf(t: Thread | undefined, userId: number): Promise<Side> {
  if (!t) throw gone();
  if (t.buyerId === userId) return "buyer";
  if (t.sellerId === userId) return "seller";
  if (t.shopId && (await roleIn(userId, trustedShopId(t.shopId)))) return "seller";
  throw gone();
}
const byId = async (id: number) =>
  (await db.select().from(questionThreads).where(eq(questionThreads.id, id)))[0];

/** Another message in a thread, by either side. */
export async function answer(user: User, threadId: number, raw: string) {
  await requireOn("questions");
  const body = cleanBody(raw);
  const side = await sideOf(await byId(threadId), user.id);
  await writeLimit(user.id);
  await db.transaction(async (tx) => {
    await lockPerson(tx, user);
    const [t] = await tx.select().from(questionThreads).where(eq(questionThreads.id, threadId)).for("update");
    if (!t) throw gone();
    const s = (await subjectsOf([t])).get(`${t.kind}:${t.targetId}`);
    await write(tx, t, side, user, body, s);
  });
}

async function write(tx: Tx, t: Thread, side: Side, user: User, body: string, s: Subject | undefined) {
  if (t.stoppedAt) throw new ApiError(409, "conflict", "This conversation was ended.");
  const [buyer] = side === "buyer" ? [user] : await tx.select().from(users).where(eq(users.id, t.buyerId));
  if (t.shopId)
    try {
      await assertNotBlocked(tx, trustedShopId(t.shopId), buyer!);
    } catch (err) {
      if (side === "seller" && err instanceof ApiError)
        throw new ApiError(409, "conflict", "You blocked this buyer. Take the block away first.");
      throw err;
    }
  // Nobody's shop: whoever writes must not be blocked by Yene Store.
  else await assertNotBlocked(tx, null, user);
  if (t.sellerId && side === "seller") await requireNotBanned(user, "sell", tx);
  const last = await tx
    .select({ side: questionMessages.side })
    .from(questionMessages)
    .where(eq(questionMessages.threadId, t.id))
    .orderBy(desc(questionMessages.id))
    .limit(IN_A_ROW);
  if (last.length === IN_A_ROW && last.every((m) => m.side === side))
    throw new ApiError(409, "conflict", "You wrote a few times already. Please wait for an answer.");
  const [m] = await tx
    .insert(questionMessages)
    .values({ threadId: t.id, side, authorId: user.id, body })
    .returning({ id: questionMessages.id });
  await tx
    .update(questionThreads)
    .set({
      waiting: side === "buyer",
      lastAt: sql`now()`,
      ...(side === "buyer"
        ? { newForSeller: sql`coalesce(${questionThreads.newForSeller}, now())` }
        : { newForBuyer: sql`coalesce(${questionThreads.newForBuyer}, now())` }),
    })
    .where(eq(questionThreads.id, t.id));

  const [shop] = t.shopId
    ? await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, t.shopId))
    : [];
  // Names are typed by people too: none of them may become a link in the bot's message.
  const from = unlinked(side === "seller" && shop ? shop.name : reviewerName(user.firstName, user.lastName));
  const to =
    side === "seller"
      ? [t.buyerId]
      : t.shopId
        ? await alertRecipients(trustedShopId(t.shopId), tx)
        : [t.sellerId!];
  const name = unlinked(s?.name ?? "");
  const text = both(
    `${side === "buyer" ? `${from} asks about` : `${from} answered about`} "${name}":\n\n${unlinked(body)}\n\nAnswer in the app, or reply to this message.\n${replyMark(t.id)}`,
    `${side === "buyer" ? `${from} ስለ «${name}» ይጠይቃል፦` : `${from} ስለ «${name}» መልሷል፦`}\n\n${unlinked(body)}\n\nበመተግበሪያው ይመልሱ፤ ወይም ለዚህ መልእክት ምላሽ (reply) ይስጡ።\n${replyMark(t.id)}`,
  );
  for (const chatId of to)
    await queueMessage(tx, {
      chatId,
      dedupeKey: `q${t.id}:${m!.id}:${chatId}`,
      text,
      buttons: [[{ text: both("Open", "ክፈት"), url: questionLink(env.TELEGRAM_BOT_USERNAME, t.id) }]],
    });
}

/** Someone replied to the bot's message with a mark. What the bot says back. */
export async function answerFromReply(userId: number, threadId: number, text: string): Promise<Both> {
  const user = await getUser(userId);
  if (!user) return both("Open Yene Store first.", "መጀመሪያ የኔ ስቶርን ይክፈቱ።");
  await answer(user, threadId, text);
  return both("Sent ✓", "ተልኳል ✓");
}

/** Either side ends it, for good. */
export async function stopThread(userId: number, threadId: number) {
  const side = await sideOf(await byId(threadId), userId);
  await db
    .update(questionThreads)
    .set({ stoppedAt: sql`now()`, stoppedBy: side, waiting: false, newForSeller: null })
    .where(and(eq(questionThreads.id, threadId), isNull(questionThreads.stoppedAt)));
}

// ── Reading ──────────────────────────────────────────────────

async function listOf(where: SQL | undefined, side: Side | "any", userId: number | null, after?: number) {
  // Newest first. `after` is how far the list got: new messages can move a thread up, never lose it.
  const rows = await db
    .select({
      t: questionThreads,
      first: users.firstName,
      last: users.lastName,
      shop: shops.name,
      body: sql<
        string | null
      >`(select body from question_messages m where m.thread_id = question_threads.id order by m.id desc limit 1)`,
    })
    .from(questionThreads)
    .innerJoin(users, eq(users.id, questionThreads.buyerId))
    .leftJoin(shops, eq(shops.id, questionThreads.shopId))
    .where(where)
    .orderBy(desc(questionThreads.lastAt), desc(questionThreads.id))
    .offset(after ?? 0)
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE);
  const subjects = await subjectsOf(page.map((r) => r.t));
  const sellers = new Map(
    (
      await db
        .select({ id: users.id, first: users.firstName, last: users.lastName })
        .from(users)
        .where(inArray(users.id, [0, ...page.flatMap((r) => r.t.sellerId ?? [])]))
    ).map((u) => [u.id, reviewerName(u.first, u.last)]),
  );
  return {
    threads: page.map(({ t, first, last, shop, body }) => {
      const my = side === "any" ? (t.buyerId === userId ? "buyer" : "seller") : side;
      const s = subjects.get(`${t.kind}:${t.targetId}`);
      return {
        id: t.id,
        kind: t.kind,
        name: s?.name ?? "",
        photo: s?.photo ?? null,
        who: my === "seller" ? reviewerName(first, last) : (shop ?? sellers.get(t.sellerId ?? 0) ?? ""),
        side: my,
        last: cutText(body ?? "", 120),
        at: t.lastAt.toISOString(),
        waiting: t.waiting && !t.stoppedAt,
        unread: (my === "buyer" ? t.newForBuyer : t.newForSeller) !== null,
      };
    }),
    next: rows.length > PAGE ? (after ?? 0) + PAGE : null,
  };
}

/** Everything someone asked, and what people ask about the things they sell. */
export const myQuestions = (userId: number, after?: number) =>
  listOf(or(eq(questionThreads.buyerId, userId), eq(questionThreads.sellerId, userId)), "any", userId, after);

/** The person's own thread about something, to carry on instead of starting over. */
export async function myThreadAbout(userId: number, kind: QuestionKind, target: number | string) {
  const id = typeof target === "number" ? target : sql`(select id from things where public_id = ${target})`;
  const [t] = await db
    .select({ id: questionThreads.id })
    .from(questionThreads)
    .where(
      and(
        eq(questionThreads.kind, kind),
        sql`${questionThreads.targetId} = ${id}`,
        eq(questionThreads.buyerId, userId),
      ),
    );
  return t?.id ?? null;
}

export async function myUnread(userId: number): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(questionThreads)
    .where(
      or(
        and(eq(questionThreads.buyerId, userId), isNotNull(questionThreads.newForBuyer)),
        and(eq(questionThreads.sellerId, userId), isNotNull(questionThreads.newForSeller)),
      ),
    );
  return r?.n ?? 0;
}

const SHOP_WAITS = and(eq(questionThreads.waiting, true), isNull(questionThreads.stoppedAt));
export async function shopQuestions(shopId: ShopId, onlyWaiting: boolean, after?: number) {
  const list = await listOf(
    and(eq(questionThreads.shopId, shopId), onlyWaiting ? SHOP_WAITS : undefined),
    "seller",
    null,
    after,
  );
  return { ...list, waiting: await shopWaiting(shopId) };
}
export async function shopWaiting(shopId: number, conn: Conn = db): Promise<number> {
  const [r] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(questionThreads)
    .where(and(eq(questionThreads.shopId, shopId), SHOP_WAITS));
  return r?.n ?? 0;
}

async function messagesOf(threadId: number) {
  const rows = await db
    .select({ m: questionMessages, first: users.firstName, last: users.lastName })
    .from(questionMessages)
    .innerJoin(users, eq(users.id, questionMessages.authorId))
    .where(eq(questionMessages.threadId, threadId))
    .orderBy(desc(questionMessages.id))
    .limit(200);
  return rows.reverse();
}

export async function readThread(userId: number, threadId: number) {
  const t = await byId(threadId);
  const side = await sideOf(t, userId);
  const [list, rows, role] = await Promise.all([
    listOf(eq(questionThreads.id, threadId), side, userId),
    messagesOf(threadId),
    t!.shopId && side === "seller" ? roleIn(userId, trustedShopId(t!.shopId)) : null,
  ]);
  await db
    .update(questionThreads)
    .set(side === "buyer" ? { newForBuyer: null } : { newForSeller: null })
    .where(
      and(
        eq(questionThreads.id, threadId),
        isNotNull(side === "buyer" ? questionThreads.newForBuyer : questionThreads.newForSeller),
      ),
    );
  const [shop] = t!.shopId
    ? await db.select({ code: shops.code }).from(shops).where(eq(shops.id, t!.shopId))
    : [];
  const s = (await subjectsOf([t!])).get(`${t!.kind}:${t!.targetId}`);
  return {
    ...list.threads[0]!,
    shop: shop?.code ?? null,
    publicId: s?.publicId ?? null,
    stopped: t!.stoppedBy,
    canWrite: !t!.stoppedAt && (await isOn("questions")),
    /** The shop can show an answer on the item's page. */
    canPublish: t!.kind !== "thing" && (role === "owner" || role === "manager"),
    messages: rows.map(({ m, first, last }) => ({
      id: m.id,
      mine: m.side === side,
      body: m.body,
      at: m.createdAt.toISOString(),
      public: m.publicFor !== null,
      // Who at the shop wrote it, for the shop's own team only.
      by: side === "seller" && m.side === "seller" && t!.shopId ? reviewerName(first, last) : null,
    })),
  };
}

/** For a report: the whole thread, as the team reads it. */
export async function threadForStaff(threadId: number) {
  const [list, rows] = await Promise.all([
    listOf(eq(questionThreads.id, threadId), "seller", null),
    messagesOf(threadId),
  ]);
  const t = list.threads[0];
  return t
    ? {
        id: t.id,
        kind: t.kind,
        name: t.name,
        messages: rows.map(({ m, first, last }) => ({
          id: m.id,
          side: m.side,
          name: reviewerName(first, last),
          body: m.body,
          at: m.createdAt.toISOString(),
        })),
      }
    : null;
}

/** The people of a thread, for who may report it and who may decide about it. */
export async function partiesOf(threadId: number, userId: number) {
  const t = await byId(threadId);
  const side = await sideOf(t, userId);
  return { thread: t!, side };
}

// ── Shown on the item's page ─────────────────────────────────

/** Shows an answer and the question before it on the item's page, or takes it off. */
export async function showAnswer(shopId: ShopId, userId: number, messageId: number, show: boolean) {
  await requireOn("questions");
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ m: questionMessages, kind: questionThreads.kind })
      .from(questionMessages)
      .innerJoin(questionThreads, eq(questionThreads.id, questionMessages.threadId))
      .where(
        and(
          eq(questionMessages.id, messageId),
          eq(questionMessages.side, "seller"),
          eq(questionThreads.shopId, shopId),
        ),
      )
      .for("update", { of: questionMessages });
    if (!row) throw gone();
    const [q] = await tx
      .select({ id: questionMessages.id })
      .from(questionMessages)
      .where(
        and(
          eq(questionMessages.threadId, row.m.threadId),
          eq(questionMessages.side, "buyer"),
          lt(questionMessages.id, messageId),
        ),
      )
      .orderBy(desc(questionMessages.id))
      .limit(1);
    if (!q) throw gone();
    await tx
      .update(questionMessages)
      .set({ publicFor: show ? q.id : null })
      .where(eq(questionMessages.id, messageId));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: show ? "question.show" : "question.hide",
      target: `question:${row.m.threadId}`,
    });
  });
}

/** Questions the shop chose to show, without who asked. */
export async function publicAnswers(kind: QuestionKind, targetId: number) {
  if (!(await isOn("questions"))) return [];
  const rows = await db.execute<{ id: number; question: string; answer: string; at: string }>(sql`
    select a.id, q.body as question, a.body as answer, a.created_at as at
    from question_messages a
    join question_threads t on t.id = a.thread_id
    join question_messages q on q.id = a.public_for
    where t.kind = ${kind} and t.target_id = ${targetId}
    order by a.id desc limit 20`);
  return rows.map((r) => ({
    id: r.id,
    question: withoutNumbers(r.question),
    answer: r.answer,
    at: new Date(r.at).toISOString(),
  }));
}

// ── Deleting ─────────────────────────────────────────────────

/** Removes threads and the words in bot messages about them, for both sides. */
async function dropThreads(tx: Tx, where: SQL) {
  const rows = await tx.delete(questionThreads).where(where).returning({ id: questionThreads.id });
  if (!rows.length) return;
  const ids = sql`array[${sql.join(
    rows.map((r) => sql`${r.id}`),
    sql`, `,
  )}]::int[]`;
  const about = sql`dedupe_key ~ '^q[0-9]+:' and substring(dedupe_key from '^q([0-9]+):')::int = any(${ids})`;
  await tx.execute(sql`
    update ${outbox} set status = 'dead', last_error = 'question removed' where status = 'pending' and ${about}`);
  await tx.execute(sql`update ${outbox} set payload = '{"text":"(removed)"}'::jsonb where ${about}`);
}
export const forgetQuestions = (tx: Tx, userId: number) =>
  dropThreads(tx, sql`${questionThreads.buyerId} = ${userId} or ${questionThreads.sellerId} = ${userId}`);
export const dropShopQuestions = (tx: Tx, shopId: number) =>
  dropThreads(tx, sql`${questionThreads.shopId} = ${shopId}`);
