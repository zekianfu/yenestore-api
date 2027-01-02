/**
 * Posts become items (approved 1 January 2027, design-renders-2027-01-01-six/1-posts.png).
 *
 * - An owner or a manager forwards old posts to the bot, or a connected channel's new posts arrive by
 *   themselves. Each message is only saved when it comes (Telegram asks again after 10 seconds, and
 *   sends up to 40 at once, in any order, to any server copy).
 * - A moment after the last one, one copy reads them: the photos of one post together, the words
 *   through lib/post-parse.ts, the photos from Telegram into the shop's own storage.
 * - What comes out waits in "From your posts", which only the shop sees. Putting one on sale makes a
 *   normal product, so a plan's limits count as for any other.
 * - The same post never makes two items: not when Telegram repeats itself, not when it is forwarded
 *   again. Posts Yene Store made itself are never read.
 */
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  categories,
  channelPosts,
  outbox,
  postBatches,
  postItems,
  postMessages,
  productPhotos,
  products,
  shopChannels,
  shopMembers,
  shops,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { categoryIn } from "../lib/find-words";
import { stemLatin, tokensOf } from "../lib/find-text";
import { log } from "../lib/logger";
import { readPost } from "../lib/post-parse";
import { sharedRateLimit } from "../lib/rate-limit";
import { both, pick, type Both } from "../lib/say";
import { managePostsLink, productLink } from "../lib/start-param";
import { cutText } from "../lib/text";
import type { KindRules } from "../lib/shop-types";
import { kindOf } from "./kinds";
import { createProduct, MAX_PHOTOS } from "./manage-catalogue";
import { languagesOf, queueMessage } from "./queue";
import { shopById, stockRecipients, type Shop } from "./shops";
import { keyBelongsTo, mediaUrl, objectExists } from "./storage";
import { isOn, requireOn } from "./switches";

type Batch = typeof postBatches.$inferSelect;
type Message = typeof postMessages.$inferSelect;
type Item = typeof postItems.$inferSelect;

/** Messages one chat can send in a day; an album is one for each photo. */
export const MESSAGES_PER_DAY = 1000;
/** Items that may wait in one shop's list. */
export const MAX_WAITING = 1000;
const MAX_WORDS = 4096;
/** No new part for this long: everything that was sent together is there. */
const QUIET_SECONDS = 5;
/** Our own post's number is saved only after Telegram answers, so a channel waits longer. */
const CHANNEL_QUIET_SECONDS = 30;
const LEASE_SECONDS = 120;
/** One batch's turn, so a person with a hundred posts doesn't make the next one wait. */
const POSTS_PER_TURN = 15;
const MAX_TRIES = 5;
const KEEP_WAITING_DAYS = 30;
const KEEP_DAYS = 180;
const DAY_MS = 86_400_000;

/** What reading needs from outside, so tests reach neither Telegram nor the storage. */
export interface PostTools {
  /** The photo as the shop's own would be, or null when it can't be had. */
  photo: (fileId: string) => Promise<Buffer | null>;
  save: (shopId: ShopId, webp: Buffer) => Promise<string>;
}

// ── Arriving ─────────────────────────────────────────────────

export interface Arrived {
  chatId: number;
  messageId: number;
  albumId: string | null;
  originChat: number | null;
  originMessage: number | null;
  postedAt: Date;
  words: string;
  struck: [number, number][];
  file: { id: string; uid: string } | null;
  /** It carries our own button or was sent through the bot. */
  ours: boolean;
}

/** Whether this person adds items in some shop. */
export async function editsAShop(userId: number, conn: Conn = db): Promise<boolean> {
  return (await shopsOf(userId, conn)).length > 0;
}
const shopsOf = (userId: number, conn: Conn = db) =>
  conn
    .select({ id: shops.id, name: shops.name, code: shops.code })
    .from(shopMembers)
    .innerJoin(shops, eq(shops.id, shopMembers.shopId))
    .where(
      and(
        eq(shopMembers.userId, userId),
        inArray(shopMembers.role, ["owner", "manager"]),
        ne(shops.status, "closed"),
        isNull(shops.deletedAt),
      ),
    )
    .orderBy(asc(shops.name), asc(shops.id));

/** Saves one message. Sent again by Telegram, it changes nothing. */
export async function keepPost(
  m: Arrived,
  from: { userId: number } | { channelId: number; shopId: number },
): Promise<void> {
  const [had] = await db
    .select({ id: postMessages.id })
    .from(postMessages)
    .where(and(eq(postMessages.chatId, m.chatId), eq(postMessages.messageId, m.messageId)));
  if (had) return;
  const { ok } = await sharedRateLimit(`posts:${m.chatId}`, { limit: MESSAGES_PER_DAY, windowMs: DAY_MS });
  await db.transaction(async (tx) => {
    const [batch] = await tx
      .insert(postBatches)
      .values({ chatId: m.chatId, ...from, over: ok ? 0 : 1 })
      .onConflictDoUpdate({
        target: postBatches.chatId,
        targetWhere: sql`${postBatches.status} = 'open'`,
        set: {
          lastAt: sql`clock_timestamp()`,
          ...(ok ? {} : { over: sql`${postBatches.over} + 1` }),
        },
      })
      .returning({ id: postBatches.id });
    if (!ok) return;
    await tx
      .insert(postMessages)
      .values({
        batchId: batch!.id,
        chatId: m.chatId,
        messageId: m.messageId,
        albumId: m.albumId,
        originChat: m.originChat,
        originMessage: m.originMessage,
        postedAt: m.postedAt,
        words: cutText(m.words, MAX_WORDS),
        struck: m.struck.length ? m.struck : null,
        fileId: m.file?.id ?? null,
        fileUid: m.file?.uid ?? null,
        ours: m.ours,
      })
      .onConflictDoNothing({ target: [postMessages.chatId, postMessages.messageId] });
  });
}

/**
 * A channel's post was changed. Not read yet: the new words are read. In the list and not looked at:
 * the item is read again. One that had no price and has one now is read as a new post. What the shop saved, or put on sale, stays as the shop has it.
 */
export async function editedPost(m: Arrived): Promise<void> {
  if (m.ours) return;
  const words = cutText(m.words, MAX_WORDS);
  await db.transaction(async (tx) => {
    const [had] = await tx
      .select()
      .from(postMessages)
      .where(and(eq(postMessages.chatId, m.chatId), eq(postMessages.messageId, m.messageId)))
      .for("update");
    if (!had || had.ours) return;
    if (!had.read) {
      await tx
        .update(postMessages)
        .set({ words, struck: m.struck.length ? m.struck : null })
        .where(eq(postMessages.id, had.id));
      return;
    }
    if (!words) return;
    if (had.itemId === null) {
      // It had nothing to sell, and now it has a name and a price: it is read again as a new post.
      const r = readPost(words, m.struck);
      const channel = await readingChannel(m.chatId, tx);
      if (!channel || !had.fileId || r.priceSantim === null || r.name === "") return;
      const [batch] = await tx
        .insert(postBatches)
        .values({ chatId: m.chatId, ...channel })
        .onConflictDoUpdate({
          target: postBatches.chatId,
          targetWhere: sql`${postBatches.status} = 'open'`,
          set: { lastAt: sql`clock_timestamp()` },
        })
        .returning({ id: postBatches.id });
      // The other photos of its album come along.
      if (had.albumId)
        await tx
          .update(postMessages)
          .set({ batchId: batch!.id, read: false, said: false })
          .where(
            and(
              eq(postMessages.chatId, had.chatId),
              eq(postMessages.albumId, had.albumId),
              eq(postMessages.read, true),
              eq(postMessages.ours, false),
              isNull(postMessages.itemId),
            ),
          );
      await tx
        .update(postMessages)
        .set({
          batchId: batch!.id,
          read: false,
          said: false,
          words,
          struck: m.struck.length ? m.struck : null,
        })
        .where(eq(postMessages.id, had.id));
      return;
    }
    const [item] = await tx
      .select()
      .from(postItems)
      .where(and(eq(postItems.id, had.itemId), eq(postItems.status, "waiting"), eq(postItems.checked, false)))
      .for("update");
    // Only a photo was changed.
    if (!item || item.words === words) return;
    // The item has the words of another message of the same post: these alone would wipe them.
    const [other] = await tx
      .select({ id: postMessages.id })
      .from(postMessages)
      .where(and(eq(postMessages.itemId, item.id), eq(postMessages.said, true), ne(postMessages.id, had.id)))
      .limit(1);
    if (other) return;
    await tx.update(postMessages).set({ said: true }).where(eq(postMessages.id, had.id));
    const shopId = trustedShopId(item.shopId);
    const [shop] = await tx.select({ type: shops.type }).from(shops).where(eq(shops.id, shopId));
    const r = readPost(words, m.struck);
    await tx
      .update(postItems)
      .set({
        words,
        marks: r.marks,
        name: r.name,
        priceSantim: r.priceSantim,
        unsure: r.unsure,
        sizes: takesSizes(await kindOf(shop!.type)) ? r.sizes : [],
        categoryId: await guessCategory(tx, shopId, r.name),
        sameAs: r.name ? await looksLike(tx, shopId, r.name, r.priceSantim, item.id) : null,
        updatedAt: sql`now()`,
      })
      .where(eq(postItems.id, item.id));
  });
}

/** The connected channel whose new posts become items, if this is one. */
export async function readingChannel(
  chatId: number,
  conn: Conn = db,
): Promise<{ channelId: number; shopId: number } | null> {
  const [c] = await conn
    .select({ channelId: shopChannels.id, shopId: shopChannels.shopId })
    .from(shopChannels)
    .where(
      and(eq(shopChannels.chatId, chatId), isNull(shopChannels.removedAt), eq(shopChannels.readPosts, true)),
    );
  return c ?? null;
}

/** A person with several shops said which one. Null when it isn't theirs to say, or too late. */
export async function chooseShop(userId: number, batchId: number, shopId: number): Promise<string | null> {
  const shop = (await shopsOf(userId)).find((s) => s.id === shopId);
  if (!shop) return null;
  const [done] = await db
    .update(postBatches)
    .set({ shopId, status: "reading", lockedUntil: null })
    .where(and(eq(postBatches.id, batchId), eq(postBatches.userId, userId), eq(postBatches.status, "asking")))
    .returning({ id: postBatches.id });
  return done ? shop.name : null;
}

// ── Reading ──────────────────────────────────────────────────

/** The messages of each post: an album together, and words sent right after their photos. */
export function postsOf<M extends Pick<Message, "albumId" | "originChat" | "postedAt" | "words" | "fileId">>(
  messages: M[],
): M[][] {
  const posts: M[][] = [];
  const albums = new Map<string, M[]>();
  for (const m of messages) {
    const album = m.albumId ? albums.get(m.albumId) : undefined;
    if (album) {
      album.push(m);
      continue;
    }
    const last = posts[posts.length - 1];
    if (
      last &&
      !m.albumId &&
      !m.fileId &&
      m.words &&
      last.some((x) => x.fileId) &&
      !last.some((x) => x.words) &&
      last[0]!.originChat === m.originChat &&
      Math.abs(m.postedAt.getTime() - last[0]!.postedAt.getTime()) <= 120_000
    ) {
      last.push(m);
      continue;
    }
    const post = [m];
    posts.push(post);
    if (m.albumId) albums.set(m.albumId, post);
  }
  return posts;
}

/** The same words in any order, capitals or plural: "Habesha kemis" is "habesha Kemis". */
const nameKey = (name: string) =>
  tokensOf(name)
    .flatMap((t) => t.parts)
    .map(stemLatin)
    .sort()
    .join(" ");

/** Takes the batch that has waited longest, for two minutes. */
async function claim(): Promise<Batch | null> {
  const [b] = await db
    .update(postBatches)
    .set({
      status: "reading",
      lockedUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS}::int)`,
      tries: sql`${postBatches.tries} + 1`,
    })
    .where(
      eq(
        postBatches.id,
        sql`(select b.id from post_batches b
          where (b.status = 'open' and b.last_at < now() - make_interval(secs =>
                  case when b.channel_id is null then ${QUIET_SECONDS}::int else ${CHANNEL_QUIET_SECONDS}::int end))
             or (b.status = 'reading' and (b.locked_until is null or b.locked_until < now()))
          order by coalesce(b.locked_until, b.last_at), b.id limit 1 for update skip locked)`,
      ),
    )
    .returning();
  return b ?? null;
}

/** Reads everything that is ready. Every server copy may run it. */
export async function postSweep(tools: PostTools, stop: () => boolean = () => false): Promise<number> {
  let read = 0;
  while (!stop()) {
    // Switched off: what came before waits until it is on again.
    if (!(await isOn("posts_to_items"))) return read;
    const batch = await claim();
    if (!batch) return read;
    try {
      read += await readBatch(batch, tools, stop);
    } catch (err) {
      log.warn("posts not read", { batchId: batch.id, tries: batch.tries, err });
      if (batch.tries < MAX_TRIES)
        await db
          .update(postBatches)
          .set({ lockedUntil: sql`now() + make_interval(secs => ${30 * batch.tries}::int)` })
          .where(eq(postBatches.id, batch.id));
      else await giveUp(batch);
    }
  }
  return read;
}

/** Nothing helped: whoever sent them hears it, and the words aren't kept for nothing. */
async function giveUp(batch: Batch): Promise<void> {
  const left = await unread(batch.id);
  await db.transaction(async (tx) => {
    if (left.length) await settle(tx, left);
    await tx
      .update(postBatches)
      .set({ failed: sql`${postBatches.failed} + ${postsOf(left).length}` })
      .where(eq(postBatches.id, batch.id));
  });
  try {
    await finish(batch);
  } catch (err) {
    log.error("posts given up without a word", { batchId: batch.id, err });
    await db
      .update(postBatches)
      .set({ status: "done", lockedUntil: null })
      .where(eq(postBatches.id, batch.id));
  }
}

const unread = (batchId: number, conn: Conn = db) =>
  conn
    .select()
    .from(postMessages)
    .where(and(eq(postMessages.batchId, batchId), eq(postMessages.read, false)))
    .orderBy(asc(postMessages.messageId));

async function readBatch(batch: Batch, tools: PostTools, stop: () => boolean): Promise<number> {
  const mine = batch.userId === null ? [] : await shopsOf(batch.userId);
  const channel = batch.channelId === null ? null : await channelNow(batch.channelId);
  // They left the shop, or the channel was disconnected, while the posts waited.
  if (batch.userId !== null ? !mine.length : !channel) {
    await db.delete(postBatches).where(eq(postBatches.id, batch.id));
    return 0;
  }
  const posts = postsOf(await unread(batch.id));

  // Which shop: the one whose channel the post comes from, the one they said, or their only one.
  const places = new Map<number, number>();
  if (batch.userId !== null && mine.length > 1) {
    const chats = [...new Set(posts.flatMap((p) => p[0]!.originChat ?? []))];
    if (chats.length)
      for (const c of await db
        .select({ chatId: shopChannels.chatId, shopId: shopChannels.shopId })
        .from(shopChannels)
        .where(and(inArray(shopChannels.chatId, chats), isNull(shopChannels.removedAt))))
        places.set(c.chatId, c.shopId);
  }
  const only = mine.length === 1 ? mine[0]!.id : null;
  const shopOf = (post: Message[]) => {
    const from = places.get(post[0]!.originChat ?? 0);
    if (batch.userId === null) return batch.shopId;
    // The shop they said, unless they left it while the posts waited.
    return [from, batch.shopId].find((id) => mine.some((s) => s.id === id)) ?? only;
  };
  if (batch.userId !== null && posts.some((p) => shopOf(p) === null)) {
    await askWhichShop(batch, batch.userId, mine, posts.length);
    return 0;
  }

  let n = 0;
  for (const post of posts) {
    if (stop() || n >= POSTS_PER_TURN) {
      // The rest at the next turn, after whoever else is waiting.
      await db
        .update(postBatches)
        .set({ lockedUntil: sql`now()`, tries: 0 })
        .where(eq(postBatches.id, batch.id));
      return n;
    }
    try {
      await readOne(batch, trustedShopId(shopOf(post)!), post, tools, channel);
    } catch (err) {
      if (batch.tries < MAX_TRIES) throw err;
      // The last try: only this post is given up, not the ones after it.
      log.warn("post given up", { batchId: batch.id, err });
      await db.transaction(async (tx) => {
        await settle(tx, post);
        await count(batch.id, "failed", tx);
      });
    }
    await db
      .update(postBatches)
      .set({ lockedUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS}::int)` })
      .where(eq(postBatches.id, batch.id));
    n++;
  }
  await finish(batch);
  return n;
}

async function channelNow(id: number) {
  const [c] = await db
    .select()
    .from(shopChannels)
    .where(and(eq(shopChannels.id, id), isNull(shopChannels.removedAt), eq(shopChannels.readPosts, true)));
  return c ?? null;
}
type Channel = NonNullable<Awaited<ReturnType<typeof channelNow>>>;

/** All that wait for an answer are one pile. More of them: asked again, with the new number. */
async function askWhichShop(
  batch: Batch,
  userId: number,
  mine: { id: number; name: string }[],
  posts: number,
) {
  await db.transaction(async (tx) => {
    const [asked] = await tx
      .select({ id: postBatches.id })
      .from(postBatches)
      .where(and(eq(postBatches.userId, userId), eq(postBatches.status, "asking")))
      .for("update");
    const id = asked?.id ?? batch.id;
    let n = posts;
    if (asked) {
      await tx.update(postMessages).set({ batchId: asked.id }).where(eq(postMessages.batchId, batch.id));
      await tx
        .update(postBatches)
        .set({ over: sql`${postBatches.over} + ${batch.over}`, lastAt: sql`now()` })
        .where(eq(postBatches.id, asked.id));
      await tx.delete(postBatches).where(eq(postBatches.id, batch.id));
      n = postsOf(await unread(id, tx)).length;
    } else
      await tx
        .update(postBatches)
        .set({ status: "asking", shopId: null, lockedUntil: null, tries: 0 })
        .where(eq(postBatches.id, id));
    await queueMessage(tx, {
      chatId: userId,
      dedupeKey: `posts${id}:shop:${n}:${mine.map((s) => s.id).join(",")}`.slice(0, 120),
      text: both(
        n === 1 ? "Which shop is this post for?" : `Which shop are these ${n} posts for?`,
        n === 1 ? "ይህ ልጥፍ ለየትኛው ሱቅ ነው?" : `እነዚህ ${n} ልጥፎች ለየትኛው ሱቅ ናቸው?`,
      ),
      buttons: mine.map((s) => [{ text: cutText(s.name, 60), callback_data: `ps:${id}:${s.id}` }]),
    });
  });
}

const count = (batchId: number, what: "known" | "ours" | "nothing" | "over" | "failed", conn: Conn) =>
  conn
    .update(postBatches)
    .set({ [what]: sql`${postBatches[what]} + 1` })
    .where(eq(postBatches.id, batchId));

const settle = (conn: Conn, post: Message[], itemId: number | null = null) =>
  conn
    .update(postMessages)
    // Told apart from here on by its numbers; the words stay only with the item.
    .set({
      read: true,
      itemId,
      said: sql`coalesce(${postMessages.words}, '') <> ''`,
      words: null,
      struck: null,
    })
    .where(
      inArray(
        postMessages.id,
        post.map((m) => m.id),
      ),
    );

/** The channel changed it while its photos were fetched: it is read again, with the new words. */
async function stillSame(tx: Tx, post: Message[]): Promise<void> {
  const now = await tx
    .select({ id: postMessages.id, words: postMessages.words, struck: postMessages.struck })
    .from(postMessages)
    .where(
      inArray(
        postMessages.id,
        post.map((m) => m.id),
      ),
    )
    .orderBy(asc(postMessages.id))
    .for("update");
  const text = (m: Pick<Message, "words" | "struck"> | undefined) => JSON.stringify([m?.words, m?.struck]);
  if (post.some((m) => text(m) !== text(now.find((x) => x.id === m.id))))
    throw new Error("the post was changed while it was read");
}

async function readOne(
  batch: Batch,
  shopId: ShopId,
  post: Message[],
  tools: PostTools,
  channel: Channel | null,
): Promise<void> {
  const files = post.filter((m) => m.fileId);
  // The rest of an album whose first photos were read already.
  if (post[0]!.albumId && (await joinAlbum(shopId, post, tools, batch.tries >= MAX_TRIES))) return;

  const from = post.find((m) => m.originChat !== null && m.originMessage !== null);
  if (post.some((m) => m.ours) || (from && (await weMade(post)))) {
    await db.transaction(async (tx) => {
      await settle(tx, post);
      await count(batch.id, "ours", tx);
    });
    return;
  }

  const said = post.filter((m) => m.words);
  const words = cutText(said.map((m) => m.words).join("\n"), MAX_WORDS);
  const struck = said.length === 1 ? (said[0]!.struck ?? []) : [];
  const r = readPost(words, struck);
  // A greeting, a notice: no price, and nothing that could be an item.
  const sells = channel
    ? files.length > 0 && r.priceSantim !== null && r.name !== ""
    : files.length > 0
      ? !words || r.name !== "" || r.priceSantim !== null || r.unsure
      : r.priceSantim !== null;
  if (!sells || (await sentBefore(db, shopId, post, words))) {
    await db.transaction(async (tx) => {
      await stillSame(tx, post);
      await settle(tx, post);
      await count(batch.id, sells ? "known" : "nothing", tx);
    });
    return;
  }

  const photos = await fetchPhotos(shopId, files.slice(0, MAX_PHOTOS), tools, batch.tries >= MAX_TRIES);
  const shop = await shopById(shopId);
  const kind = await kindOf(shop.type);
  // Photos of a post that turns out to be known, like all others no item uses any more, are removed
  // by the hourly photo cleaner (jobs/cleanup.ts): one place that looks at every use of a photo.
  const made = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yenestore:posts:${shopId}`}))`);
    await stillSame(tx, post);
    // Two copies can hold the same post in two batches.
    const known = await sentBefore(tx, shopId, post, words);
    const [waiting] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(postItems)
      .where(inShop(postItems.shopId, shopId, eq(postItems.status, "waiting")));
    if (known || waiting!.n >= MAX_WAITING) {
      await settle(tx, post);
      await count(batch.id, known ? "known" : "over", tx);
      return null;
    }
    const [item] = await tx
      .insert(postItems)
      .values({
        shopId,
        batchId: batch.id,
        userId: batch.userId,
        originChat: from?.originChat ?? null,
        postedAt: post[0]!.postedAt,
        words,
        marks: r.marks,
        name: r.name,
        priceSantim: r.priceSantim,
        unsure: r.unsure,
        sizes: takesSizes(kind) ? r.sizes : [],
        categoryId: await guessCategory(tx, shopId, r.name),
        photos,
        sameAs: r.name ? await looksLike(tx, shopId, r.name, r.priceSantim) : null,
      })
      .returning();
    await settle(tx, post, item!.id);
    return item!;
  });
  if (made && channel && !channel.readAskFirst && readyNow(made))
    await sellAtOnce(shop, shopId, made, channel.readPieces);
}

/**
 * A few at a time: one post can have ten, and each is made smaller here. One that Telegram no longer
 * has is left out. When Telegram or the storage doesn't answer, the whole post is tried again later;
 * only at the last try is it made without.
 */
async function fetchPhotos(
  shopId: ShopId,
  files: Message[],
  tools: PostTools,
  lastTry: boolean,
): Promise<string[]> {
  const keys: (string | null)[] = files.map(() => null);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length; i = next++) {
      try {
        const photo = await tools.photo(files[i]!.fileId!);
        if (photo) keys[i] = await tools.save(shopId, photo);
      } catch (err) {
        if (!lastTry) throw err;
        // The item is made without it, and the shop can add one.
        log.warn("photo of a post not saved", { err });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return keys.filter((k): k is string => k !== null);
}

/** Photos that arrived after the rest of their album was read. */
async function joinAlbum(
  shopId: ShopId,
  post: Message[],
  tools: PostTools,
  lastTry: boolean,
): Promise<boolean> {
  const [item] = await db
    .select({ id: postItems.id, photos: postItems.photos })
    .from(postItems)
    .innerJoin(postMessages, eq(postMessages.itemId, postItems.id))
    .where(
      and(
        eq(postMessages.chatId, post[0]!.chatId),
        eq(postMessages.albumId, post[0]!.albumId!),
        eq(postItems.shopId, shopId),
        eq(postItems.status, "waiting"),
      ),
    )
    .limit(1);
  if (!item) return false;
  const room = MAX_PHOTOS - item.photos.length;
  const more = await fetchPhotos(
    shopId,
    post.filter((m) => m.fileId).slice(0, Math.max(0, room)),
    tools,
    lastTry,
  );
  await db.transaction(async (tx) => {
    if (more.length)
      await tx
        .update(postItems)
        .set({ photos: sql`${postItems.photos} || ${JSON.stringify(more)}::jsonb` })
        .where(and(eq(postItems.id, item.id), eq(postItems.status, "waiting")));
    await settle(tx, post, item.id);
  });
  return true;
}

/** A post Yene Store put in one of the shops' channels. */
async function weMade(post: Message[]): Promise<boolean> {
  const pairs = post.filter((m) => m.originChat !== null && m.originMessage !== null);
  const [hit] = await db
    .select({ id: channelPosts.id })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .where(
      or(
        ...pairs.map((m) =>
          and(eq(shopChannels.chatId, m.originChat!), eq(channelPosts.messageId, m.originMessage!)),
        ),
      ),
    )
    .limit(1);
  return hit !== undefined;
}

/**
 * The same post is in the list or on sale already. One the shop left out, or whose item it deleted,
 * can be sent again.
 */
async function sentBefore(conn: Conn, shopId: ShopId, post: Message[], words: string): Promise<boolean> {
  const origins = post.filter((m) => m.originChat !== null && m.originMessage !== null);
  const files = post.flatMap((m) => m.fileUid ?? []);
  const same = or(
    ...origins.map((m) =>
      and(eq(postMessages.originChat, m.originChat!), eq(postMessages.originMessage, m.originMessage!)),
    ),
    // From someone whose posts can't be told by number: the same photo with the same words.
    files.length && !origins.length
      ? and(inArray(postMessages.fileUid, files), eq(postItems.words, words))
      : undefined,
  );
  if (!same) return false;
  const [hit] = await conn
    .select({ id: postItems.id })
    .from(postItems)
    .innerJoin(postMessages, eq(postMessages.itemId, postItems.id))
    .leftJoin(products, eq(products.id, postItems.productId))
    .where(
      inShop(
        postItems.shopId,
        shopId,
        same,
        or(eq(postItems.status, "waiting"), and(eq(postItems.status, "done"), isNull(products.deletedAt))),
      ),
    )
    .limit(1);
  return hit !== undefined;
}

/** An item of the shop with the same name, or one in the list with the same name and price. */
async function looksLike(
  conn: Conn,
  shopId: ShopId,
  name: string,
  priceSantim: number | null,
  but = 0,
): Promise<string | null> {
  const key = nameKey(name);
  const [have, waiting] = [
    await conn
      .select({ name: products.name })
      .from(products)
      .where(inShop(products.shopId, shopId, isNull(products.deletedAt))),
    await conn
      .select({ name: postItems.name, priceSantim: postItems.priceSantim })
      .from(postItems)
      .where(inShop(postItems.shopId, shopId, eq(postItems.status, "waiting"), ne(postItems.id, but))),
  ];
  return (
    have.find((p) => nameKey(p.name) === key)?.name ??
    waiting.find((p) => p.priceSantim === priceSantim && nameKey(p.name) === key)?.name ??
    null
  );
}

/** The shop's own category for the thing the name says, when only one fits. */
async function guessCategory(conn: Conn, shopId: ShopId, name: string): Promise<number | null> {
  const thing = categoryIn(name);
  if (!thing) return null;
  const own = await conn
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(inShop(categories.shopId, shopId));
  const fit = own.filter((c) => categoryIn(c.name) === thing);
  return fit.length === 1 ? fit[0]!.id : null;
}

const SIZE = "Size";
const takesSizes = (kind: KindRules) =>
  kind.mode === "order" && (kind.options.length === 0 || kind.options.includes(SIZE));

export type Needs = "price" | "prices" | "name" | "same" | "photo";
/** What the shop has to look at before it can be sold, the most important first. */
export function needsOf(
  i: Pick<Item, "name" | "priceSantim" | "unsure" | "photos" | "sameAs" | "checked">,
): Needs | null {
  if (i.priceSantim === null) return i.unsure ? "prices" : "price";
  if (i.name.length < 2) return "name";
  if (i.checked) return null;
  return i.sameAs !== null ? "same" : i.photos.length === 0 ? "photo" : null;
}
const readyNow = (i: Item) => needsOf(i) === null;

// ── The answer ───────────────────────────────────────────────

const posts = (n: number) => (n === 1 ? "1 post" : `${n} posts`);
const LINES: { key: string; say: (n: number) => Both }[] = [
  {
    key: "ready",
    say: (n) => both(n === 1 ? "1 item is ready." : `${n} items are ready.`, `${n} ዕቃ ዝግጁ ነው።`),
  },
  { key: "price", say: (n) => both(n === 1 ? "1 has no price." : `${n} have no price.`, `${n} ዋጋ የለውም።`) },
  {
    key: "prices",
    say: (n) =>
      both(
        n === 1 ? "1 has more than one price." : `${n} have more than one price.`,
        `${n} ከአንድ በላይ ዋጋ አለው።`,
      ),
  },
  { key: "name", say: (n) => both(n === 1 ? "1 has no name." : `${n} have no name.`, `${n} ስም የለውም።`) },
  {
    key: "same",
    say: (n) =>
      both(
        n === 1 ? "1 looks like an item you already have." : `${n} look like items you already have.`,
        `${n} ካለዎት ዕቃ ጋር ይመሳሰላል።`,
      ),
  },
  { key: "photo", say: (n) => both(n === 1 ? "1 has no photo." : `${n} have no photo.`, `${n} ፎቶ የለውም።`) },
  {
    key: "known",
    say: (n) => both(n === 1 ? "1 you sent before." : `${n} you sent before.`, `${n} ከዚህ በፊት ልከዋል።`),
  },
  {
    key: "ours",
    say: (n) =>
      both(
        n === 1
          ? "1 was made by Yene Store, so I left it out."
          : `${n} were made by Yene Store, so I left them out.`,
        `${n} በየኔ ስቶር የተሠራ ስለሆነ አልተካተተም።`,
      ),
  },
  {
    key: "nothing",
    say: (n) =>
      both(n === 1 ? "1 doesn't sell anything." : `${n} don't sell anything.`, `${n} የሚሸጥ ነገር የለውም።`),
  },
  {
    key: "failed",
    say: (n) =>
      both(
        n === 1
          ? "1 couldn't be read. Please send it again."
          : `${n} couldn't be read. Please send them again.`,
        `${n} ማንበብ አልተቻለም። እባክዎ እንደገና ይላኩ።`,
      ),
  },
  {
    key: "over",
    say: (n) =>
      both(
        `${n} more ${n === 1 ? "message was" : "messages were"} too many for one day. Put some of these on sale, and send the rest tomorrow.`,
        `${n} ተጨማሪ መልእክት ለአንድ ቀን በዛ። ከእነዚህ ለሽያጭ ያቅርቡና የቀሩትን ነገ ይላኩ።`,
      ),
  },
];

/** Everything of the batch is read: one answer for all of it. */
async function finish(batch: Batch): Promise<void> {
  await db.transaction(async (tx) => {
    const [b] = await tx.select().from(postBatches).where(eq(postBatches.id, batch.id)).for("update");
    if (!b || b.status === "done") return;
    await tx
      .update(postBatches)
      .set({ status: "done", lockedUntil: null })
      .where(eq(postBatches.id, batch.id));
    const items = await tx.select().from(postItems).where(eq(postItems.batchId, b.id));
    if (b.channelId !== null) return tellAboutChannel(tx, b, items);
    const read = items.length + b.known + b.ours + b.nothing;
    if (!read && !b.over && !b.failed) return;
    const n: Record<string, number> = {
      known: b.known,
      ours: b.ours,
      nothing: b.nothing,
      failed: b.failed,
      over: b.over,
    };
    for (const i of items) {
      const key = needsOf(i) ?? "ready";
      n[key] = (n[key] ?? 0) + 1;
    }
    const lang = (await languagesOf(tx, [b.userId!])).get(b.userId!) ?? "en";
    const head = pick(both(`I read ${posts(read)}.`, `${read} ልጥፍ አንብቤያለሁ።`), lang);
    const lines = LINES.filter((l) => n[l.key]).map((l) => pick(l.say(n[l.key]!), lang));
    const of = [...new Set(items.map((i) => i.shopId))];
    const where = of.length
      ? await tx
          .select({ id: shops.id, name: shops.name, code: shops.code })
          .from(shops)
          .where(inArray(shops.id, of))
      : [];
    const check = pick(both("Check them", "ይመልከቷቸው"), lang);
    await tx
      .insert(outbox)
      .values({
        chatId: b.userId!,
        method: "sendMessage",
        payload: {
          text: [head, ...lines].join("\n"),
          entities: [{ type: "bold", offset: 0, length: head.length }],
          ...(where.length
            ? {
                reply_markup: {
                  inline_keyboard: where.map((s) => [
                    {
                      text: where.length === 1 ? check : cutText(`${check}: ${s.name}`, 60),
                      url: managePostsLink(env.TELEGRAM_BOT_USERNAME, s.code),
                    },
                  ]),
                },
              }
            : {}),
        },
        dedupeKey: `posts${b.id}:read`,
      })
      .onConflictDoNothing({ target: outbox.dedupeKey });
  });
}

const addisHour = () => new Date(Date.now() + 3 * 3_600_000).getUTCHours();

async function tellAboutChannel(tx: Tx, b: Batch, items: Item[]) {
  if (!items.length && !b.failed) return;
  const shopId = trustedShopId(b.shopId!);
  const [[shop], [channel]] = [
    await tx.select({ code: shops.code }).from(shops).where(eq(shops.id, shopId)),
    await tx
      .select({ title: shopChannels.title })
      .from(shopChannels)
      .where(eq(shopChannels.id, b.channelId!)),
  ];
  const sold = items.filter((i) => i.status === "done");
  const wait = items.length - sold.length;
  const [product] = sold.length
    ? await tx
        .select({ publicId: products.publicId })
        .from(products)
        .where(inShop(products.shopId, shopId, eq(products.id, sold[0]!.productId!)))
    : [];
  const names = (sold.length ? sold : items)
    .slice(0, 5)
    .map((i) => i.name)
    .join("\n");
  const title = channel!.title;
  const bot = env.TELEGRAM_BOT_USERNAME;
  const hour = addisHour();
  const lost = b.failed
    ? both(
        `\n\n${b.failed === 1 ? "1 more post" : `${b.failed} more posts`} couldn't be read. Forward ${b.failed === 1 ? "it" : "them"} to me here, and I will try again.`,
        `\n\nሌላ ${b.failed} ልጥፍ ሊነበብ አልቻለም። እዚህ ያስተላልፉልኝና እንደገና እሞክራለሁ።`,
      )
    : both("", "");
  if (!items.length) {
    for (const userId of await stockRecipients(shopId, tx))
      await queueMessage(tx, {
        chatId: userId,
        dedupeKey: `posts${b.id}:failed:${userId}`,
        silent: hour >= 22 || hour < 7,
        text: both(
          `Your new post in ${title} couldn't be read. Forward it to me here, and I will try again.`,
          `በ${title} ያለው አዲስ ልጥፍዎ ሊነበብ አልቻለም። እዚህ ያስተላልፉልኝና እንደገና እሞክራለሁ።`,
        ),
      });
    return;
  }
  for (const userId of await stockRecipients(shopId, tx))
    await queueMessage(tx, {
      chatId: userId,
      dedupeKey: `posts${b.id}:read:${userId}`,
      silent: hour >= 22 || hour < 7,
      text: sold.length
        ? both(
            `On sale from your post in ${title}:\n${names}${wait ? `\n\n${wait} more ${wait === 1 ? "needs" : "need"} you.` : ""}${lost.en}`,
            `በ${title} ካለው ልጥፍዎ ለሽያጭ የቀረበ፦\n${names}${wait ? `\n\nተጨማሪ ${wait} እርስዎን ይፈልጋል።` : ""}${lost.am}`,
          )
        : both(
            `New from your post in ${title}:\n${names}\n\nCheck it, then put it on sale.${lost.en}`,
            `በ${title} ካለው ልጥፍዎ አዲስ፦\n${names}\n\nይመልከቱትና ለሽያጭ ያቅርቡ።${lost.am}`,
          ),
      buttons: [
        product && !wait && sold.length === 1
          ? [{ text: both("Open the item", "ዕቃውን ክፈት"), url: productLink(bot, shop!.code, product.publicId) }]
          : [{ text: both("Check them", "ይመልከቷቸው"), url: managePostsLink(bot, shop!.code) }],
      ],
    });
}

// ── The list ─────────────────────────────────────────────────

const view = (i: Item) => ({
  id: i.id,
  name: i.name,
  priceSantim: i.priceSantim,
  sizes: i.sizes,
  categoryId: i.categoryId,
  pieces: i.pieces,
  sameAs: i.sameAs,
  needs: needsOf(i),
  postedAt: i.postedAt?.toISOString() ?? null,
  photos: i.photos.map((key) => ({ key, url: mediaUrl(key) })),
});

const waitingIn = (shopId: ShopId) => inShop(postItems.shopId, shopId, eq(postItems.status, "waiting"));

export async function postList(shop: Shop, shopId: ShopId) {
  // Read first: what changes meanwhile then shows as a change.
  const { version } = await waitingPosts(shopId);
  const [rows, cats, kind, on, selling] = await Promise.all([
    // Newest posts first, as they stand in the channel.
    db
      .select()
      .from(postItems)
      .where(waitingIn(shopId))
      .orderBy(desc(postItems.postedAt), desc(postItems.id))
      .limit(MAX_WAITING),
    db
      .select({ id: categories.id, name: categories.name })
      .from(categories)
      .where(inShop(categories.shopId, shopId))
      .orderBy(asc(categories.sort), asc(categories.id)),
    kindOf(shop.type),
    isOn("posts_to_items"),
    isOn("products"),
  ]);
  return {
    on,
    /** Adding products is switched off for everyone: the list can be checked, not put on sale. */
    selling,
    bot: env.TELEGRAM_BOT_USERNAME,
    categories: cats,
    takesSizes: takesSizes(kind),
    /** Cars, rentals and houses have no number of pieces. */
    counted: kind.mode === "order",
    maxPhotos: MAX_PHOTOS,
    version,
    items: rows.map(view),
  };
}

/** The post as it was written, for the one item that is open: a list of a thousand would be heavy. */
export async function postWords(shopId: ShopId, id: number) {
  const [i] = await db
    .select({ words: postItems.words, marks: postItems.marks })
    .from(postItems)
    .where(and(waitingIn(shopId), eq(postItems.id, id)));
  if (!i) throw gone();
  return i;
}

/** For the rows that lead to the list. `version` changes when anything in the list does. */
export async function waitingPosts(shopId: ShopId): Promise<{ waiting: number; version: string }> {
  const [row] = await db
    .select({
      n: sql<number>`count(*)::int`,
      at: sql<string>`coalesce(extract(epoch from max(${postItems.updatedAt})), 0)::text`,
    })
    .from(postItems)
    .where(waitingIn(shopId));
  return { waiting: row!.n, version: `${row!.n}-${row!.at}` };
}

const gone = () => new ApiError(409, "conflict", "This is no longer in the list.");
const wrong = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

export interface PostPatch {
  name: string;
  priceSantim: number | null;
  sizes: string[];
  categoryId: number | null;
  pieces: number | null;
  photos: string[];
}

/** What the shop says it is. Saved once, it no longer needs anyone for looking like another item. */
export async function savePostItem(shop: Shop, shopId: ShopId, id: number, input: PostPatch) {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2) throw wrong("name", "Give the product a name.");
  if (input.priceSantim === null) throw wrong("priceSantim", "Add a price.");
  const sizes = [...new Set(input.sizes.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean))];
  if (sizes.length && !takesSizes(await kindOf(shop.type)))
    throw wrong("sizes", "These options can't be used here.");
  if (new Set(input.photos).size !== input.photos.length) throw wrong("photos", "A photo is listed twice.");
  if (input.photos.some((k) => !keyBelongsTo(k, shopId, "product")))
    throw wrong("photos", "A photo isn't from this shop.");
  if (input.categoryId !== null) {
    const [cat] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(inShop(categories.shopId, shopId, eq(categories.id, input.categoryId)));
    if (!cat) throw wrong("categoryId", "Pick a category from the list.");
  }
  const [now] = await db
    .select({ photos: postItems.photos })
    .from(postItems)
    .where(and(waitingIn(shopId), eq(postItems.id, id)));
  if (!now) throw gone();
  const fresh = input.photos.filter((k) => !now.photos.includes(k));
  const [used] = fresh.length
    ? await db
        .select({ id: productPhotos.id })
        .from(productPhotos)
        .where(inShop(productPhotos.shopId, shopId, inArray(productPhotos.url, fresh)))
        .limit(1)
    : [];
  if (used) throw wrong("photos", "A photo is already used by another product.");
  if ((await Promise.all(fresh.map(objectExists))).some((ok) => !ok))
    throw wrong("photos", "A photo didn't finish uploading. Add it again.");
  await db.transaction(async (tx) => {
    const [i] = await tx
      .select({ id: postItems.id })
      .from(postItems)
      .where(and(waitingIn(shopId), eq(postItems.id, id)))
      .for("update");
    if (!i) throw gone();
    await tx
      .update(postItems)
      .set({
        name,
        priceSantim: input.priceSantim,
        sizes,
        categoryId: input.categoryId,
        pieces: input.pieces,
        photos: input.photos,
        checked: true,
        updatedAt: sql`now()`,
      })
      .where(eq(postItems.id, id));
  });
}

/** Not an item, or not wanted: out of the list. */
export async function leaveOut(shopId: ShopId, id: number): Promise<void> {
  const [i] = await db
    .update(postItems)
    .set({ status: "skipped", updatedAt: sql`now()` })
    .where(and(waitingIn(shopId), eq(postItems.id, id)))
    .returning({ id: postItems.id });
  if (!i) throw gone();
}

// ── On sale ──────────────────────────────────────────────────

/** "45,000 birr per month": where a shop sells and rents, the post says which. */
const unitOf = (kind: KindRules, words: string) =>
  kind.units.length > 1 &&
  kind.units.includes("month") &&
  /\b(?:per|a|each|every)?\s*\/?\s*month|\brent\b|በወር|ኪራይ|የሚከራይ/iu.test(words)
    ? "month"
    : undefined;

async function sellOne(shop: Shop, shopId: ShopId, actorId: number, i: Item, pieces: number) {
  const kind = await kindOf(shop.type);
  const sizes = takesSizes(kind) ? i.sizes : [];
  const [cat] =
    i.categoryId === null
      ? []
      : await db
          .select({ id: categories.id })
          .from(categories)
          .where(inShop(categories.shopId, shopId, eq(categories.id, i.categoryId)));
  return createProduct(
    shop,
    shopId,
    actorId,
    {
      name: i.name,
      categoryId: cat?.id ?? null,
      description: null,
      facts: {},
      optionNames: sizes.length ? [SIZE] : [],
      variants: (sizes.length ? sizes.map((s) => [s]) : [[]]).map((options) => ({
        options,
        priceSantim: i.priceSantim!,
        onHand: i.pieces ?? pieces,
      })),
      photos: i.photos,
      status: "active",
      priceUnit: unitOf(kind, i.words),
    },
    {
      known: new Set(i.photos),
      // Two taps at once: the second finds it taken, and its product is not made.
      then: async (tx, productId) => {
        const [done] = await tx
          .update(postItems)
          .set({ status: "done", productId, updatedAt: sql`now()` })
          .where(
            and(
              waitingIn(shopId),
              eq(postItems.id, i.id), // Changed since it was read above: what was asked for is not what stands there now.
              sql`date_trunc('milliseconds', ${postItems.updatedAt}) = ${i.updatedAt.toISOString()}::timestamptz`,
            ),
          )
          .returning({ id: postItems.id });
        if (!done) throw gone();
      },
    },
  );
}

/** Puts these on sale, in the order of the list. What can't be stays there, and the answer says why. */
export async function sellPosts(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  ids: number[],
  pieces: number | null,
) {
  await requireOn("posts_to_items");
  await requireOn("products");
  const counted = (await kindOf(shop.type)).mode === "order";
  const rows = await db
    .select()
    .from(postItems)
    .where(and(waitingIn(shopId), inArray(postItems.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items = ids.flatMap((id) => byId.get(id) ?? []).filter(readyNow);
  if (counted && pieces === null && items.some((i) => i.pieces === null))
    throw wrong("pieces", "Say how many you have of each.");
  let sold = 0;
  let why: string | null = null;
  /** The item `why` is about; null when it is about all of them. */
  let which: string | null = null;
  /** The plan is full, or nothing can be added now: every other one would hear the same. */
  let stopped = false;
  for (const i of items) {
    try {
      await sellOne(shop, shopId, actorId, i, pieces ?? 1);
      sold++;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      stopped = err.code === "plan_limit" || err.code === "feature_off";
      if (stopped) {
        [why, which] = [err.message, null];
        break;
      }
      // The others go on.
      if (why === null) [why, which] = [err.message, i.name];
    }
  }
  return { sold, left: items.length - sold, why, which, stopped };
}

/** A channel's new post with "Ask me first" off. Refused (a full plan), it waits in the list. */
async function sellAtOnce(shop: Shop, shopId: ShopId, i: Item, pieces: number) {
  const [owner] = await db
    .select({ id: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.role, "owner")))
    .limit(1);
  if (!owner || !(await isOn("products"))) return;
  try {
    await sellOne(shop, shopId, owner.id, i, pieces);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    log.info("post kept for the shop", { itemId: i.id, why: err.code });
  }
}

// ── Cleaning up, and people and shops that go ────────────────

/** Once an hour. The photos of what goes here are then removed like any unused one. */
export async function cleanPosts(): Promise<void> {
  await db
    .delete(postItems)
    .where(
      and(
        eq(postItems.status, "waiting"),
        lt(postItems.updatedAt, sql`now() - make_interval(days => ${KEEP_WAITING_DAYS}::int)`),
      ),
    );
  await db
    .update(postItems)
    .set({ words: "", marks: [] })
    .where(
      and(
        ne(postItems.status, "waiting"),
        ne(postItems.words, ""),
        lt(postItems.updatedAt, sql`now() - make_interval(days => ${KEEP_WAITING_DAYS}::int)`),
      ),
    );
  await db
    .delete(postItems)
    .where(
      and(
        ne(postItems.status, "waiting"),
        lt(postItems.updatedAt, sql`now() - make_interval(days => ${KEEP_DAYS}::int)`),
      ),
    );
  // Nobody said which shop, for two days; or so old that no one sends it again. Messages go with it.
  await db
    .delete(postBatches)
    .where(
      or(
        and(eq(postBatches.status, "asking"), lt(postBatches.lastAt, sql`now() - interval '2 days'`)),
        lt(postBatches.lastAt, sql`now() - make_interval(days => ${KEEP_DAYS}::int)`),
      ),
    );
}

/** Inside the account's deletion. Items they sent are the shop's; the messages are theirs. */
export async function forgetPoster(tx: Tx, userId: number): Promise<void> {
  await tx.delete(postBatches).where(eq(postBatches.userId, userId));
  await tx.update(postItems).set({ userId: null }).where(eq(postItems.userId, userId));
}

/** Inside the shop's deletion. The photo cleaner removes the photos, which no row uses any more. */
export async function dropShopPosts(tx: Tx, shopId: ShopId): Promise<void> {
  await tx.delete(postItems).where(inShop(postItems.shopId, shopId));
  await tx.delete(postBatches).where(inShop(postBatches.shopId, shopId));
}
