/**
 * A shop's own Telegram channels and groups (approved design, 1 Jan 2027).
 *
 * - The owner taps Connect, then adds the bot to the channel or group in Telegram. Telegram tells
 *   the bot who added it where (my_chat_member), and that is matched to the tap.
 * - Nothing is posted by itself until the owner turns a kind on, and then at most a few a day
 *   between the hours they chose.
 * - Telegram never gives a list of members, only how many. People become followers themselves, in
 *   the shop, after tapping a post's button; what they did after that tap is counted here.
 * - It comes with plans that include it (plans.channel_posts), or is free for every shop when the
 *   super admin says so (billing settings, channelsFree).
 *
 * Posts go through the outbox like every bot message, as the methods channelPost, channelEdit and
 * channelLeave: the words are made at sending, so a price or an item that changed is right.
 */
import { and, desc, eq, gt, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { GrammyError, HttpError, InputFile, type Api } from "grammy";
import type { ChatMember } from "grammy/types";
import { db, type Conn, type Tx } from "../db";
import {
  auctions,
  auditLog,
  channelConnects,
  channelPosts,
  discountCodes,
  outbox,
  platformSettings,
  products,
  shopChannels,
  shopMembers,
  payments,
  shops,
  type ChannelPostItem,
  users,
  variants,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/ids";
import { log } from "../lib/logger";
import { formatEtb } from "../lib/money";
import { both, etbAm, momentBoth, type Lang } from "../lib/say";
import { auctionLink, fromPost, manageChannelsLink, productLink, shopLink } from "../lib/start-param";
import { cutText } from "../lib/text";
import { planAllowsChannels, planEnded, planAllowsTools } from "./billing";
import { ensureFollowerCode, followGift } from "./discounts";
import { addisDay } from "./follows";
import { languagesOf, queueMessage } from "./queue";
import { roleIn, type Role, type Shop } from "./shops";
import { jpegOf } from "./share";
import { keyBelongsTo, mediaUrl, objectExists } from "./storage";
import { isOn, requireOn } from "./switches";

export const MAX_CHANNELS = 10;
const CONNECT_MS = 30 * 60_000;
const HOUR = 3600_000;
const ADDIS_OFFSET_MS = 3 * HOUR;
/** News older than this is never posted. */
const LOOK_BACK_MS = 2 * 24 * HOUR;
/** New items wait for more: until half an hour has passed since the last, or three since the first. */
const SETTLE_MS = HOUR / 2;
const SETTLE_MAX_MS = 3 * HOUR;
/** Posts waiting for a yes, or for the bot's right to post, are dropped after a day. */
const WAIT_MS = 24 * HOUR;
/** A post is changed to "Sold out" for this long after it was sent. */
const EDIT_DAYS = 30;
const MAX_EDITS = 50;
/** So a shop that hides everything at once doesn't flood its channel's queue. */
const EDITS_PER_SWEEP = 30;
/** A follow or an order counts for the post that brought the person, for a week. */
const VISIT_DAYS = 7;
const LINES = 8;
const LEASE_KEY = "channel_sweep";
const MANUAL_PER_DAY = 20;

type Channel = typeof shopChannels.$inferSelect;
type Post = typeof channelPosts.$inferSelect;
type Kind = Channel["kind"];

const addisHour = (now: Date) => new Date(now.getTime() + ADDIS_OFFSET_MS).getUTCHours();
/** One change at a time per chat: a connect, a lost right and a migration can arrive together. */
const lockChat = (tx: Tx, chatId: number) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:chat:" + chatId}))`);
const lockChannel = (tx: Tx, id: number) =>
  tx.select().from(shopChannels).where(eq(shopChannels.id, id)).for("update");

// ── What the owner sees ──────────────────────────────────────

const channelView = (c: Channel) => ({
  id: c.id,
  kind: c.kind,
  title: c.title,
  members: c.members,
  language: c.language,
  canPost: c.canPost,
  canPin: c.canPin,
  canInvite: c.canInvite,
  newItems: c.newItems,
  discounts: c.discounts,
  reopen: c.reopen,
  soldOut: c.soldOut,
  askFirst: c.askFirst,
  readPosts: c.readPosts,
  readAskFirst: c.readAskFirst,
  readPieces: c.readPieces,
  welcome: c.welcome,
  maxPerDay: c.maxPerDay,
  fromHour: c.fromHour,
  toHour: c.toHour,
});

const activeChannels = (shopId: ShopId, conn: Conn = db) =>
  conn
    .select()
    .from(shopChannels)
    .where(inShop(shopChannels.shopId, shopId, isNull(shopChannels.removedAt)))
    .orderBy(shopChannels.id);

export async function listChannels(shop: Shop, shopId: ShopId, role: Role) {
  const [rows, allowed, tools, on, gift, pinned] = await Promise.all([
    activeChannels(shopId),
    planAllowsChannels(shopId),
    planAllowsTools(shopId),
    isOn("channels"),
    followGift(shopId),
    db
      .selectDistinct({ id: channelPosts.channelId })
      .from(channelPosts)
      .where(
        inShop(channelPosts.shopId, shopId, eq(channelPosts.kind, "follow"), eq(channelPosts.status, "sent")),
      ),
  ]);
  const followed = new Set(pinned.map((p) => p.id));
  return {
    on,
    /** The shop's plan includes it (or it is free for everyone). */
    allowed,
    /** Discount codes come with the plan too: the gift for following can be offered. */
    gifts: tools,
    /** The gift that a new one with another percent would replace. */
    gift,
    /** A shop that isn't open yet, or is closed, can't post. */
    open: await mayPost(shop),
    canChange: role === "owner",
    max: MAX_CHANNELS,
    channels: rows.map((c) => ({ ...channelView(c), followPost: followed.has(c.id) })),
  };
}

async function needed(shopId: ShopId, conn: Conn = db) {
  await requireOn("channels", conn);
  if (!(await planAllowsChannels(shopId, conn)))
    throw new ApiError(409, "plan_limit", "Posting in your channel or group comes with a bigger plan.");
}

async function channelOf(shopId: ShopId, id: number, conn: Conn = db): Promise<Channel> {
  const [c] = await conn
    .select()
    .from(shopChannels)
    .where(inShop(shopChannels.shopId, shopId, eq(shopChannels.id, id), isNull(shopChannels.removedAt)));
  if (!c) throw new ApiError(404, "not_found", "This channel or group isn't connected any more.");
  return c;
}

// ── Connecting ───────────────────────────────────────────────

/** Telegram's own "choose a channel/group" screen, asking only for what posting needs. */
function addBotLink(kind: Kind, token: string, invite = false): string {
  const bot = env.TELEGRAM_BOT_USERNAME;
  return kind === "channel"
    ? `https://t.me/${bot}?startchannel&admin=post_messages+edit_messages${invite ? "+invite_users" : ""}`
    : `https://t.me/${bot}?startgroup=c${token}${invite ? "&admin=invite_users+pin_messages" : ""}`;
}

export async function startConnect(
  shopId: ShopId,
  userId: number,
  kind: Kind,
  invite = false,
): Promise<{ id: number; url: string }> {
  await needed(shopId);
  const [c] = await db
    .insert(channelConnects)
    .values({ shopId, userId, kind, token: randomId(20), expiresAt: new Date(Date.now() + CONNECT_MS) })
    .returning();
  return { id: c!.id, url: addBotLink(kind, c!.token, invite) };
}

/** Asked by the page while the owner is in Telegram's own screen. */
export async function connectState(shopId: ShopId, userId: number, id: number) {
  const [c] = await db
    .select({ result: channelConnects.result, channelId: channelConnects.channelId })
    .from(channelConnects)
    .where(
      inShop(channelConnects.shopId, shopId, eq(channelConnects.id, id), eq(channelConnects.userId, userId)),
    );
  if (!c) throw new ApiError(404, "not_found", "Not found.");
  return c;
}

export interface Rights {
  canPost: boolean;
  canPin: boolean;
  canInvite: boolean;
}
export function rightsOf(kind: Kind, m: ChatMember): Rights {
  if (m.status === "administrator")
    return {
      canPost: kind === "group" || m.can_post_messages === true,
      // In a channel pinning comes with the right to edit; in a group it is its own right.
      canPin: kind === "channel" ? m.can_edit_messages === true : m.can_pin_messages === true,
      canInvite: m.can_invite_users === true,
    };
  const canPost =
    kind === "group" &&
    (m.status === "member" || (m.status === "restricted" && m.can_send_messages === true));
  return { canPost, canPin: false, canInvite: false };
}

interface Chat {
  id: number;
  type: string;
  title?: string;
}
const kindOfChat = (chat: Chat): Kind | null =>
  chat.type === "channel" ? "channel" : chat.type === "group" || chat.type === "supergroup" ? "group" : null;

const managersOf = (shopId: number, conn: Conn) =>
  conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(and(eq(shopMembers.shopId, shopId), inArray(shopMembers.role, ["owner", "manager"])));

const OPEN_CHANNELS = both("Channel and groups", "ቻናል እና ግሩፕ");

/**
 * The bot was added, removed, or its rights changed in a channel or group. Only a channel's admins
 * can add it there, but in many groups any member can: `isAdmin` says whether they run the group.
 */
export async function botMembership(
  chat: Chat,
  fromId: number,
  member: ChatMember,
  isAdmin: () => Promise<boolean>,
): Promise<number | null> {
  const kind = kindOfChat(chat);
  if (!kind) return null;
  const rights = rightsOf(kind, member);
  const runs = kind === "channel" || !rights.canPost || (await isAdmin());
  return db.transaction(async (tx) => {
    await lockChat(tx, chat.id);
    const row = await activeByChat(tx, chat.id);
    if (!rights.canPost) {
      if (row) await lose(tx, row);
      const wait = await waitingConnect(tx, fromId, kind);
      // Added without the right to post: the page says so. Giving the right later still connects it.
      if (wait && (member.status === "administrator" || member.status === "restricted"))
        await finish(tx, wait.id, "rights");
      return null;
    }
    const wait = await waitingConnect(tx, fromId, kind);
    if (row && (!wait || wait.shopId === row.shopId || row.canPost)) {
      await restore(tx, row, rights, chat.title);
      if (wait) await finish(tx, wait.id, wait.shopId === row.shopId ? "connected" : "taken", row.id);
      return row.id;
    }
    if (!wait) return null;
    if (!runs) {
      await finish(tx, wait.id, "rights");
      return null;
    }
    return connect(tx, wait, chat, kind, rights, row);
  });
}

/**
 * "/start c<token>" in a group: Telegram sends it after adding the bot with the Connect link, and
 * it is the only sign when the bot was already in that group. Then the sender must run the group.
 */
export async function groupStart(
  chat: Chat,
  token: string,
  /** Who wrote it; null for an admin who hides behind the group's name. */
  from: { id: number | null; isAdmin: () => Promise<boolean> },
  rights: () => Promise<Rights>,
): Promise<number | null> {
  const kind = kindOfChat(chat);
  if (kind !== "group") return null;
  const [found] = await db
    .select()
    .from(channelConnects)
    .where(and(eq(channelConnects.token, token), gt(channelConnects.expiresAt, sql`now()`)));
  if (!found || found.kind !== "group" || found.result === "connected") return null;
  // Only the owner who tapped Connect: a link passed on must not bind someone else's group.
  if (from.id !== null && from.id !== found.userId) return null;
  const allowed = from.id !== null && (await from.isAdmin());
  const may = await rights();
  return db.transaction(async (tx) => {
    await lockChat(tx, chat.id);
    const row = await activeByChat(tx, chat.id);
    const mine = row?.shopId === found.shopId;
    if (row?.canPost) {
      await finish(tx, found.id, mine ? "connected" : "taken", row.id);
      return mine ? row.id : null;
    }
    if (!allowed || !may.canPost) {
      await finish(tx, found.id, "rights");
      return null;
    }
    if (row && mine) {
      await restore(tx, row, may, chat.title);
      await finish(tx, found.id, "connected", row.id);
      return row.id;
    }
    return connect(tx, found, chat, kind, may, row);
  });
}

async function activeByChat(tx: Tx, chatId: number): Promise<Channel | undefined> {
  const [row] = await tx
    .select()
    .from(shopChannels)
    .where(and(eq(shopChannels.chatId, chatId), isNull(shopChannels.removedAt)))
    .for("update");
  return row;
}

async function waitingConnect(tx: Tx, userId: number, kind: Kind) {
  const [wait] = await tx
    .select()
    .from(channelConnects)
    .where(
      and(
        eq(channelConnects.userId, userId),
        eq(channelConnects.kind, kind),
        gt(channelConnects.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(channelConnects.id))
    .limit(1);
  return wait && (wait.result === null || wait.result === "rights") ? wait : undefined;
}

const finish = (
  tx: Tx,
  id: number,
  result: "connected" | "taken" | "rights" | "limit" | "plan",
  channelId: number | null = null,
) => tx.update(channelConnects).set({ result, channelId }).where(eq(channelConnects.id, id));

async function connect(
  tx: Tx,
  wait: typeof channelConnects.$inferSelect,
  chat: Chat,
  kind: Kind,
  rights: Rights,
  old: Channel | undefined,
): Promise<number | null> {
  const shopId = trustedShopId(wait.shopId);
  // Only an owner connects, and they may have left the shop since tapping Connect.
  const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
  if (!shop || shop.deletedAt || (await roleIn(wait.userId, shopId, tx)) !== "owner") {
    await finish(tx, wait.id, "rights");
    return null;
  }
  if (!(await isOn("channels", tx)) || !(await planAllowsChannels(shopId, tx))) {
    await finish(tx, wait.id, "plan");
    return null;
  }
  if ((await activeChannels(shopId, tx)).length >= MAX_CHANNELS) {
    await finish(tx, wait.id, "limit");
    return null;
  }
  // Another shop's old connection the bot can no longer post through gives way.
  if (old) await remove(tx, old);
  const lang = (await languagesOf(tx, [wait.userId])).get(wait.userId) ?? "en";
  const title = cutText((chat.title ?? "").trim() || shop.name, 255);
  const [made] = await tx
    .insert(shopChannels)
    .values({
      shopId,
      chatId: chat.id,
      kind,
      title,
      language: lang,
      ...rights,
      shopOpen: shop.status === "open",
      connectedBy: wait.userId,
    })
    .returning();
  await finish(tx, wait.id, "connected", made!.id);
  await tx.insert(auditLog).values({
    shopId,
    actorUserId: wait.userId,
    action: "channel.connect",
    target: `channel:${made!.id}`,
    data: { kind, title },
  });
  await queueMessage(tx, {
    chatId: wait.userId,
    dedupeKey: `chan${made!.id}:connected`,
    text: both(
      `${title} is connected to ${shop.name}. Nothing is posted until you say so.`,
      `${title} ከ${shop.name} ጋር ተገናኝቷል። እርስዎ እስኪፈቅዱ ድረስ ምንም አይለጠፍም።`,
    ),
    buttons: [[{ text: OPEN_CHANNELS, url: manageChannelsLink(env.TELEGRAM_BOT_USERNAME, shop.code) }]],
  });
  return made!.id;
}

/** The bot can't post there any more: the owner hears it once, and posts wait for a day. */
async function lose(tx: Tx, c: Channel) {
  const [done] = await tx
    .update(shopChannels)
    .set({ canPost: false, canPin: false, canInvite: false, lostAt: sql`now()` })
    .where(and(eq(shopChannels.id, c.id), eq(shopChannels.canPost, true)))
    .returning();
  if (!done) return;
  await tx
    .update(channelPosts)
    .set({ status: "held" })
    .where(and(eq(channelPosts.channelId, c.id), eq(channelPosts.status, "queued")));
  const [shop] = await tx.select({ code: shops.code }).from(shops).where(eq(shops.id, c.shopId));
  const people = await managersOf(c.shopId, tx);
  for (const p of people)
    await queueMessage(tx, {
      chatId: p.userId,
      dedupeKey: `chan${c.id}:lost:${done.lostAt!.getTime()}:${p.userId}`,
      text: both(
        `Yene Store can't post in ${c.title} any more. Your shop, items and followers are not changed.`,
        `የኔ ስቶር በ${c.title} ላይ ከእንግዲህ መለጠፍ አይችልም። ሱቅዎ፣ ዕቃዎችዎ እና ተከታዮችዎ አልተቀየሩም።`,
      ),
      buttons: [
        [{ text: both("Fix it", "አስተካክል"), url: manageChannelsLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }],
      ],
    });
}

async function restore(tx: Tx, c: Channel, rights: Rights, title?: string) {
  await tx
    .update(shopChannels)
    .set({ ...rights, lostAt: null, ...(title?.trim() ? { title: cutText(title.trim(), 255) } : {}) })
    .where(eq(shopChannels.id, c.id));
  const held = await tx
    .update(channelPosts)
    .set({ status: "queued" })
    .where(
      and(
        eq(channelPosts.channelId, c.id),
        eq(channelPosts.status, "held"),
        gt(channelPosts.createdAt, new Date(Date.now() - WAIT_MS)),
      ),
    )
    .returning({ id: channelPosts.id });
  for (const p of held) await queuePost(tx, c.chatId, p.id);
}

/** A group that became a supergroup has a new number in Telegram. */
export async function chatMoved(from: number, to: number) {
  await db.transaction(async (tx) => {
    await lockChat(tx, from);
    const row = await activeByChat(tx, from);
    if (!row) return;
    const taken = await activeByChat(tx, to);
    if (taken && taken.id !== row.id) return remove(tx, row);
    await tx.update(shopChannels).set({ chatId: to }).where(eq(shopChannels.id, row.id));
  });
}

async function remove(tx: Tx, c: Channel) {
  await tx
    .update(shopChannels)
    .set({ removedAt: sql`now()`, canPost: false })
    .where(eq(shopChannels.id, c.id));
  await tx
    .update(channelPosts)
    .set({ status: "skipped" })
    .where(
      and(eq(channelPosts.channelId, c.id), inArray(channelPosts.status, ["waiting", "queued", "held"])),
    );
}

const queueLeave = (tx: Tx, c: Channel) =>
  tx
    .insert(outbox)
    .values({
      chatId: c.chatId,
      method: "channelLeave",
      payload: { text: "" },
      dedupeKey: `chan${c.id}:leave`,
    })
    .onConflictDoNothing({ target: outbox.dedupeKey });

export async function disconnect(shopId: ShopId, userId: number, id: number) {
  await db.transaction(async (tx) => {
    await channelOf(shopId, id, tx);
    const [c] = await lockChannel(tx, id);
    if (!c || c.removedAt) return;
    await remove(tx, c);
    await queueLeave(tx, c);
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: "channel.disconnect",
      target: `channel:${id}`,
      data: { kind: c.kind, title: c.title },
    });
  });
}

/** A deleted shop: the bot leaves its channels and groups. */
export async function dropShopChannels(tx: Tx, shopId: ShopId) {
  for (const c of await activeChannels(shopId, tx)) {
    await remove(tx, c);
    await queueLeave(tx, c);
  }
  // Its words and pictures go too; the photo itself is then cleaned up like any unused one.
  await tx
    .update(channelPosts)
    .set({ text: null, photoKey: null })
    .where(inShop(channelPosts.shopId, shopId));
}

// ── Settings ─────────────────────────────────────────────────

export interface ChannelPatch {
  language?: Lang;
  newItems?: boolean;
  discounts?: boolean;
  reopen?: boolean;
  soldOut?: boolean;
  askFirst?: boolean;
  /** Its new posts become items (services/posts.ts): free, unlike posting into it. */
  readPosts?: boolean;
  readAskFirst?: boolean;
  readPieces?: number;
  welcome?: boolean;
  maxPerDay?: number;
  fromHour?: number;
  toHour?: number;
}

export async function changeChannel(shopId: ShopId, userId: number, id: number, patch: ChannelPatch) {
  if (patch.newItems || patch.discounts || patch.reopen || patch.soldOut || patch.welcome)
    await needed(shopId);
  return db.transaction(async (tx) => {
    await channelOf(shopId, id, tx);
    const [c] = await lockChannel(tx, id);
    if (Object.values(patch).every((v) => v === undefined)) return channelView(c!);
    const from = patch.fromHour ?? c!.fromHour;
    const to = patch.toHour ?? c!.toHour;
    if (from >= to)
      throw new ApiError(422, "validation_failed", "The first hour must be before the last.", {
        toHour: "Invalid",
      });
    if (patch.welcome && !c!.canInvite)
      throw new ApiError(409, "conflict", "The bot needs the right to add members for this.");
    const [shop] = await tx.select({ status: shops.status }).from(shops).where(eq(shops.id, shopId));
    const [saved] = await tx
      .update(shopChannels)
      .set({
        ...patch,
        // Turned on now: only what comes after this is news.
        ...(patch.newItems && !c!.newItems ? { itemsSince: sql`now()` } : {}),
        ...(patch.discounts && !c!.discounts ? { discountsSince: sql`now()` } : {}),
        ...(patch.reopen && !c!.reopen ? { shopOpen: shop!.status === "open" } : {}),
      })
      .where(eq(shopChannels.id, id))
      .returning();
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: userId,
      action: "channel.settings",
      target: `channel:${id}`,
      data: { ...patch },
    });
    return channelView(saved!);
  });
}

// ── Posts ────────────────────────────────────────────────────

/** One row per post, ever: queued again (after a fix), the same row is used again. */
const queuePost = (tx: Conn, chatId: number, postId: number) =>
  tx
    .insert(outbox)
    .values({
      chatId,
      method: "channelPost",
      payload: { postId },
      dedupeKey: `chan:post:${postId}`,
    })
    .onConflictDoUpdate({
      target: outbox.dedupeKey,
      set: { chatId, status: "pending", attempts: 0, nextAttemptAt: sql`now()`, lockedUntil: null },
      setWhere: eq(outbox.status, "dead"),
    });

type ItemRow = ChannelPostItem & { photo: string | null; left: number; shown: boolean };

/** These products as they are now: price, first photo, how many are in stock, whether buyers see them. */
async function itemsNow(conn: Conn, shopId: number, ids: number[]): Promise<Map<number, ItemRow>> {
  if (ids.length === 0) return new Map();
  const rows = await conn.execute<{
    id: number;
    public_id: string;
    name: string;
    unit: string;
    shown: boolean;
    low: string | null;
    high: string | null;
    was: string | null;
    left: string;
    photo: string | null;
  }>(sql`
    select p.id, p.public_id, p.name, p.price_unit as unit,
      (p.status = 'active' and p.platform_hidden_at is null and p.deleted_at is null) as shown,
      min(v.price_santim) as low, max(v.price_santim) as high, max(v.was_price_santim) as was,
      coalesce(sum(st.on_hand), 0) as left,
      (select ph.url from product_photos ph where ph.shop_id = p.shop_id and ph.product_id = p.id
        order by ph.sort, ph.id limit 1) as photo
    from products p
    left join variants v on v.shop_id = p.shop_id and v.product_id = p.id and v.active
    left join lateral (select sum(s.on_hand) as on_hand from variant_stock s where s.variant_id = v.id) st on true
    where p.shop_id = ${shopId} and p.id in (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})
    group by p.id`);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        productId: r.id,
        publicId: r.public_id,
        name: r.name,
        low: Number(r.low ?? 0),
        high: Number(r.high ?? 0),
        was: r.was === null ? null : Number(r.was),
        unit: r.unit,
        photo: r.photo,
        left: Number(r.left),
        shown: r.shown && r.low !== null,
      },
    ]),
  );
}
const snapshot = ({ productId, publicId, name, low, high, was, unit }: ItemRow): ChannelPostItem => ({
  productId,
  publicId,
  name,
  low,
  high,
  was,
  unit,
});

/** The channels asked for, ready to post in; refuses with a plain reason. */
async function targets(tx: Tx, shopId: ShopId, ids: number[]): Promise<Channel[]> {
  const out: Channel[] = [];
  // Always in the same order, so two posts at once never wait for each other.
  for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
    await channelOf(shopId, id, tx);
    const [c] = await lockChannel(tx, id);
    if (!c!.canPost)
      throw new ApiError(409, "conflict", "The bot can't post in one of these any more. Fix it first.");
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(channelPosts)
      .where(
        and(
          eq(channelPosts.channelId, id),
          eq(channelPosts.auto, false),
          gt(channelPosts.createdAt, new Date(Date.now() - 24 * HOUR)),
        ),
      );
    if (n!.n >= MANUAL_PER_DAY)
      throw new ApiError(429, "rate_limited", "That's a lot of posts for one day. Try again tomorrow.");
    out.push(c!);
  }
  return out;
}

/** Open, or on the owner's own break. A shop paused for an unpaid plan, or by Yene Store, can't post. */
const mayPost = async (shop: Shop) =>
  shop.status === "open" ||
  (shop.status === "paused" && shop.statusBy === "owner" && !(await planEnded(shop)));

export const needOpen = async (shop: Shop) => {
  if (await mayPost(shop)) return;
  throw new ApiError(
    409,
    "conflict",
    shop.status === "paused" && shop.statusBy !== "platform"
      ? "Your shop is paused because its plan has ended, so it can't post. It can again when your payment is confirmed."
      : "Your shop isn't open, so it can't post.",
  );
};

/** Tapped twice, or sent again after a lost answer: exactly the same post within ten minutes is made once. */
const justMade = (tx: Tx, channelId: number, same: ReturnType<typeof sql>) =>
  tx
    .select({ id: channelPosts.id })
    .from(channelPosts)
    .where(
      and(
        eq(channelPosts.channelId, channelId),
        gt(channelPosts.createdAt, new Date(Date.now() - 10 * 60_000)),
        inArray(channelPosts.status, ["queued", "sent", "held"]),
        same,
      ),
    );

/** "Post now" for one item, in the channels and groups chosen. */
export async function postItem(shop: Shop, shopId: ShopId, userId: number, publicId: string, ids: number[]) {
  await needed(shopId);
  await needOpen(shop);
  await db.transaction(async (tx) => {
    const channels = await targets(tx, shopId, ids);
    const [p] = await tx.execute<{ id: number }>(
      sql`select id from products where shop_id = ${shopId} and public_id = ${publicId}`,
    );
    const item = p && (await itemsNow(tx, shopId, [p.id])).get(p.id);
    if (!item?.shown)
      throw new ApiError(409, "conflict", "Buyers can't see this item, so it can't be posted.");
    for (const c of channels) {
      if (
        (
          await justMade(
            tx,
            c.id,
            sql`${channelPosts.items} @> ${JSON.stringify([{ productId: item.productId }])}::jsonb`,
          )
        ).length
      )
        continue;
      const [post] = await tx
        .insert(channelPosts)
        .values({ shopId, channelId: c.id, kind: "items", items: [snapshot(item)], createdBy: userId })
        .returning();
      await queuePost(tx, c.chatId, post!.id);
    }
  });
}

/** An auction, in the channels and groups chosen. Its post then follows the price by itself. */
export async function postAuction(
  shop: Shop,
  shopId: ShopId,
  userId: number,
  auctionId: number,
  ids: number[],
) {
  if (ids.length === 0) return;
  await needed(shopId);
  await needOpen(shop);
  await db.transaction(async (tx) => {
    const channels = await targets(tx, shopId, ids);
    const [a] = await tx
      .select({ productId: auctions.productId, status: auctions.status })
      .from(auctions)
      .where(inShop(auctions.shopId, shopId, eq(auctions.id, auctionId)));
    const item = a && (await itemsNow(tx, shopId, [a.productId])).get(a.productId);
    if (!item?.shown || a?.status !== "open")
      throw new ApiError(409, "conflict", "Buyers can't see this item, so it can't be posted.");
    for (const c of channels) {
      if ((await justMade(tx, c.id, sql`${channelPosts.auctionId} = ${auctionId}`)).length) continue;
      const [post] = await tx
        .insert(channelPosts)
        .values({
          shopId,
          channelId: c.id,
          kind: "auction",
          items: [snapshot(item)],
          auctionId,
          createdBy: userId,
        })
        .returning();
      await queuePost(tx, c.chatId, post!.id);
    }
  });
}

/** An auction whose hosting fee was just seen: posted where the shop had chosen. Never stops the payment. */
export async function postHosted(paymentId: number) {
  const [a] = await db
    .select({ id: auctions.id, postTo: auctions.postTo, by: auctions.createdBy, shop: shops })
    .from(payments)
    .innerJoin(auctions, eq(auctions.id, payments.auctionId))
    .innerJoin(shops, eq(shops.id, auctions.shopId))
    .where(and(eq(payments.id, paymentId), eq(payments.kind, "hosting"), eq(payments.status, "confirmed")));
  if (!a || a.postTo.length === 0) return;
  try {
    await postAuction(a.shop, trustedShopId(a.shop.id), a.by, a.id, a.postTo);
  } catch (err) {
    log.warn("posting a hosted auction failed", { auction: a.id, err });
  }
}

/** The owner's own words, sent to followers too or only here (services/follows.ts). */
export async function postOwn(
  tx: Tx,
  shopId: ShopId,
  userId: number,
  ids: number[],
  text: string,
  photoKey: string | null,
): Promise<number> {
  if (ids.length === 0) return 0;
  await needed(shopId, tx);
  let made = 0;
  for (const c of await targets(tx, shopId, ids)) {
    if (
      (
        await justMade(
          tx,
          c.id,
          sql`${channelPosts.kind} = 'own' and ${channelPosts.text} = ${text} and ${channelPosts.photoKey} is not distinct from ${photoKey}`,
        )
      ).length
    )
      continue;
    const [post] = await tx
      .insert(channelPosts)
      .values({ shopId, channelId: c.id, kind: "own", text, photoKey, createdBy: userId })
      .returning();
    await queuePost(tx, c.chatId, post!.id);
    made++;
  }
  return made;
}

/** The pinned post that asks members to follow the shop, with a gift for it if the owner wants. */
export async function postFollow(
  shop: Shop,
  shopId: ShopId,
  userId: number,
  id: number,
  input: { text: string; photo: string | null; giftPercent: number | null },
) {
  await needed(shopId);
  await needOpen(shop);
  const text = input.text.trim().replace(/\n{3,}/g, "\n\n");
  if (text.length < 2 || text.length > 500)
    throw new ApiError(422, "validation_failed", "Write 2 to 500 letters.", { text: "Invalid" });
  if (input.photo && (!keyBelongsTo(input.photo, shopId, "post") || !(await objectExists(input.photo))))
    throw new ApiError(422, "validation_failed", "Upload the photo again.", { photo: "Invalid" });
  await db.transaction(async (tx) => {
    const [c] = await targets(tx, shopId, [id]);
    const discountId =
      input.giftPercent === null ? null : await ensureFollowerCode(tx, shopId, userId, input.giftPercent);
    const same = sql`${channelPosts.kind} = 'follow' and ${channelPosts.text} = ${text}
      and ${channelPosts.photoKey} is not distinct from ${input.photo}
      and ${channelPosts.discountId} is not distinct from ${discountId}::int`;
    if ((await justMade(tx, id, same)).length) return;
    const [post] = await tx
      .insert(channelPosts)
      .values({
        shopId,
        channelId: id,
        kind: "follow",
        text,
        photoKey: input.photo,
        discountId,
        createdBy: userId,
      })
      .returning();
    await queuePost(tx, c!.chatId, post!.id);
  });
}

/** The answer to "post this?", from the app or the bot's buttons. Null: too late, or answered already. */
export async function decidePost(
  shopId: ShopId,
  postId: number,
  yes: boolean,
): Promise<"queued" | "skipped" | null> {
  if (yes) await needed(shopId);
  return db.transaction(async (tx) => {
    // The channel first, as everywhere, so this and a disconnect never wait for each other.
    await tx.execute(sql`select 1 from shop_channels c join channel_posts p on p.channel_id = c.id
      where p.id = ${postId} and p.shop_id = ${shopId} for update of c`);
    const [row] = await tx
      .select({ post: channelPosts, channel: shopChannels })
      .from(channelPosts)
      .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
      .where(
        inShop(
          channelPosts.shopId,
          shopId,
          eq(channelPosts.id, postId),
          eq(channelPosts.status, "waiting"),
          isNull(shopChannels.removedAt),
        ),
      )
      .for("update");
    if (!row) return null;
    const status = yes ? (row.channel.canPost ? "queued" : "held") : "skipped";
    await tx.update(channelPosts).set({ status }).where(eq(channelPosts.id, postId));
    if (status === "queued") await queuePost(tx, row.channel.chatId, postId);
    return yes ? "queued" : "skipped";
  });
}

export async function decideFromBot(userId: number, postId: number, yes: boolean) {
  const [p] = await db
    .select({ shopId: channelPosts.shopId })
    .from(channelPosts)
    .where(eq(channelPosts.id, postId));
  if (!p) return null;
  const shopId = trustedShopId(p.shopId);
  const role = await roleIn(userId, shopId);
  if (role !== "owner" && role !== "manager") return null;
  return decidePost(shopId, postId, yes);
}

const monthStart = () => `${addisDay().slice(0, 7)}-01T00:00:00+03:00`;

/** Which posts bring people: this month's numbers, and every post with its own. */
export async function listPosts(
  shopId: ShopId,
  channelId: number | null,
  before: number | null,
  /** The 30 that brought most, out of the last 90 days, instead of the newest first. */
  best = false,
) {
  if (channelId !== null) await channelOf(shopId, channelId);
  const rows = await db
    .select({
      id: channelPosts.id,
      kind: channelPosts.kind,
      status: channelPosts.status,
      items: channelPosts.items,
      text: channelPosts.text,
      pinned: channelPosts.pinned,
      soldOut: channelPosts.soldOut,
      /** Telegram never answered, so it may be up: the owner is told to look before posting again. */
      unsure: sql<boolean>`${channelPosts.status} = 'failed' and ${channelPosts.sentAt} is not null`,
      at: sql<string>`coalesce(${channelPosts.sentAt}, ${channelPosts.createdAt})`,
      channel: shopChannels.title,
      opened:
        sql<number>`(select count(*)::int from channel_visits cv where cv.post_id = "channel_posts"."id")`.as(
          "opened",
        ),
      follows:
        sql<number>`(select count(*)::int from channel_visits cv where cv.post_id = "channel_posts"."id" and cv.followed_at is not null)`.as(
          "follows",
        ),
      orders:
        sql<number>`(select count(*)::int from orders o where o.channel_post_id = "channel_posts"."id" and o.status <> 'cancelled')`.as(
          "orders",
        ),
    })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .where(
      inShop(
        channelPosts.shopId,
        shopId,
        channelId === null ? undefined : eq(channelPosts.channelId, channelId),
        before === null ? undefined : sql`${channelPosts.id} < ${before}`,
        sql`${channelPosts.status} <> 'skipped'`,
        best
          ? sql`${channelPosts.status} = 'sent' and ${channelPosts.sentAt} > now() - interval '90 days'`
          : undefined,
      ),
    )
    .orderBy(...(best ? [sql`orders desc`, sql`follows desc`, sql`opened desc`] : []), desc(channelPosts.id))
    .limit(31);
  const [month] = await db.execute<{ opened: number; follows: number; orders: number }>(sql`
    select
      (select count(distinct cv.user_id)::int from channel_visits cv join channel_posts p on p.id = cv.post_id
        where cv.shop_id = ${shopId} and cv.last_at >= ${monthStart()}::timestamptz
          and (${channelId}::int is null or p.channel_id = ${channelId}::int)) as opened,
      (select count(*)::int from channel_visits cv join channel_posts p on p.id = cv.post_id
        where cv.shop_id = ${shopId} and cv.followed_at >= ${monthStart()}::timestamptz
          and (${channelId}::int is null or p.channel_id = ${channelId}::int)) as follows,
      (select count(*)::int from orders o join channel_posts p on p.id = o.channel_post_id
        where o.shop_id = ${shopId} and o.status <> 'cancelled' and o.created_at >= ${monthStart()}::timestamptz
          and (${channelId}::int is null or p.channel_id = ${channelId}::int)) as orders`);
  const page = rows.slice(0, 30);
  const photos = await itemsNow(
    db,
    shopId,
    page.flatMap((p) => p.items.slice(0, 1).map((i) => i.productId)),
  );
  return {
    month: month!,
    more: !best && rows.length > 30,
    posts: page.map(({ items, soldOut, at, ...p }) => ({
      ...p,
      at: new Date(at).toISOString(),
      name: items[0]?.name ?? null,
      count: items.length,
      soldOut: items.length > 0 && soldOut.length >= items.length,
      photo: mediaUrl(items[0] ? (photos.get(items[0].productId)?.photo ?? null) : null),
    })),
  };
}

// ── The words of a post ──────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const WORDS = {
  en: {
    openItem: "Open the item",
    seeThem: "See them",
    openShop: "Open the shop",
    follow: "Open and follow",
    more: "See more",
    soldOut: "Sold out",
    from: (p: string) => `from ${p}`,
    nNew: (n: number) => `${n} new items`,
    nOff: (n: number) => `${n} discounts`,
    nMore: (n: number) => `and ${n} more`,
    open: (s: string) => `<b>${s} is open again.</b>\nYou can order now.`,
    onYene: (s: string) => `${s} is on Yene Store`,
    gift: (v: string) => `Follow us and get ${v} off one order.`,
    day: " / day",
    month: " / month",
  },
  am: {
    openItem: "ዕቃውን ክፈት",
    seeThem: "ተመልከት",
    openShop: "ሱቁን ክፈት",
    follow: "ክፈትና ተከተል",
    more: "ሌሎችን ተመልከት",
    soldOut: "አልቋል",
    from: (p: string) => `ከ${p} ጀምሮ`,
    nNew: (n: number) => `${n} አዲስ ዕቃዎች`,
    nOff: (n: number) => `${n} ቅናሾች`,
    nMore: (n: number) => `እና ሌሎች ${n}`,
    open: (s: string) => `<b>${s} እንደገና ተከፍቷል።</b>\nአሁን ማዘዝ ይችላሉ።`,
    onYene: (s: string) => `${s} በየኔ ስቶር ላይ`,
    gift: (v: string) => `ይከተሉን፤ ለአንድ ትዕዛዝ የ${v} ቅናሽ ያግኙ።`,
    day: " / ቀን",
    month: " / ወር",
  },
} as const;

function priceWords(i: ChannelPostItem, lang: Lang): string {
  const w = WORDS[lang];
  const money = lang === "am" ? etbAm : formatEtb;
  const unit = i.unit === "day" ? w.day : i.unit === "month" ? w.month : "";
  const one = `${money(i.low)}${unit}`;
  const price = i.high > i.low ? w.from(one) : one;
  return i.was && i.was > i.low && i.high === i.low ? `${price} <s>${money(i.was)}</s>` : price;
}

/** The post as Telegram gets it. Names typed by the shop are escaped; the length always fits a caption. */
export function wordsOf(
  p: Pick<Post, "kind" | "items" | "text">,
  sold: ReadonlySet<number>,
  shopName: string,
  kind: Kind,
  lang: Lang,
  gift: string | null = null,
): { text: string; button: string } {
  const w = WORDS[lang];
  const shop = esc(shopName);
  // In the shop's own channel the name is already on top; in a group it says who is selling.
  const by = kind === "group" ? `\n${shop}` : "";
  if (p.kind === "reopen") return { text: w.open(shop), button: w.openShop };
  if (p.kind === "own") return { text: esc(p.text ?? "") + by, button: w.openShop };
  if (p.kind === "follow")
    return {
      text: `<b>${w.onYene(shop)}</b>\n${esc(p.text ?? "")}${gift ? `\n\n${w.gift(gift)}` : ""}`,
      button: w.follow,
    };
  if (p.items.length === 1) {
    const i = p.items[0]!;
    return sold.has(i.productId)
      ? { text: `<b>${w.soldOut}</b>\n${esc(i.name)}${by}`, button: w.more }
      : { text: `<b>${esc(i.name)}</b>\n${priceWords(i, lang)}${by}`, button: w.openItem };
  }
  const lines = p.items.slice(0, LINES).map((i) => {
    // Eight long names would pass Telegram's 1,024 letters.
    const name = esc(cutText(i.name, 60));
    return sold.has(i.productId) ? `<s>${name}</s> · ${w.soldOut}` : `${name}, ${priceWords(i, lang)}`;
  });
  const head = p.kind === "discounts" ? w.nOff(p.items.length) : w.nNew(p.items.length);
  const rest = p.items.length > LINES ? `\n${w.nMore(p.items.length - LINES)}` : "";
  return { text: `<b>${head}</b>\n${lines.join("\n")}${rest}${by}`, button: w.seeThem };
}

/** What an auction's post says. `shown` changes exactly when these words do. */
type LiveAuction = typeof auctions.$inferSelect & { name: string; options: string[] };
async function auctionOf(id: number): Promise<LiveAuction | undefined> {
  const [r] = await db
    .select({ a: auctions, name: products.name, options: variants.options })
    .from(auctions)
    .innerJoin(products, eq(products.id, auctions.productId))
    .innerJoin(variants, eq(variants.id, auctions.variantId))
    .where(eq(auctions.id, id));
  return r && { ...r.a, name: r.name, options: r.options };
}
const shownOf = (a: Pick<LiveAuction, "status" | "priceSantim" | "winSantim" | "endsAt">) =>
  a.status === "open"
    ? `open:${a.priceSantim ?? 0}:${Math.floor(a.endsAt.getTime() / 60_000)}`
    : `${a.status}:${a.winSantim ?? 0}`;

export function auctionWords(a: LiveAuction, shopName: string, kind: Kind, lang: Lang) {
  const am = lang === "am";
  const name = esc(cutText([a.name, ...a.options].join(", "), 120));
  const money = am ? etbAm : formatEtb;
  const by = kind === "group" ? `\n${esc(shopName)}` : "";
  const see = am ? "ጨረታውን ተመልከት" : "See the auction";
  if (a.status === "open") {
    const ends = momentBoth(a.endsAt)[am ? "am" : "en"];
    const top =
      a.priceSantim === null
        ? ""
        : am
          ? `\nአሁን ከፍተኛው፦ <b>${money(a.priceSantim)}</b>`
          : `\nHighest bid: <b>${money(a.priceSantim)}</b>`;
    return {
      text: am
        ? `<b>ጨረታ · ${name}</b>\nመነሻ ዋጋ፦ ${money(a.firstSantim)}${top}\nየሚያበቃው፦ ${ends}${by}`
        : `<b>Auction · ${name}</b>\nFirst price: ${money(a.firstSantim)}${top}\nEnds: ${ends}${by}`,
      button: am ? "ዋጋ ይስጡ" : "Bid",
    };
  }
  const word =
    {
      sold: am ? "ተሸጧል" : "Sold",
      stopped: am ? "ጨረታው ቆሟል" : "Auction stopped",
      unsold: am ? "አልተሸጠም" : "Not sold",
    }[a.status as string] ?? (am ? "ጨረታው አብቅቷል" : "The auction ended");
  const last =
    a.winSantim !== null && a.status !== "unsold" && a.status !== "stopped"
      ? am
        ? `\nየመጨረሻ ዋጋ፦ ${money(a.winSantim)}`
        : `\nFinal price: ${money(a.winSantim)}`
      : "";
  return { text: `<b>${word} · ${name}</b>${last}${by}`, button: see };
}

/**
 * Keeps the posts of auctions right: the newest price at most once a minute for each post (Telegram
 * limits how often a channel's posts may change), and the end at once.
 */
export async function auctionPostTurn(): Promise<void> {
  if (!(await isOn("channels"))) return;
  const rows = await db
    .select({ post: channelPosts, chatId: shopChannels.chatId, a: auctions })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .innerJoin(auctions, eq(auctions.id, channelPosts.auctionId))
    .where(
      and(
        eq(channelPosts.kind, "auction"),
        eq(channelPosts.status, "sent"),
        gt(channelPosts.sentAt, sql`now() - make_interval(days => 45)`),
        eq(shopChannels.canPost, true),
        isNull(shopChannels.removedAt),
        or(
          isNull(channelPosts.shownAt),
          ne(auctions.status, "open"),
          sql`${channelPosts.shownAt} < now() - interval '1 minute'`,
        ),
        sql`${channelPosts.shown} is distinct from case when ${auctions.status} = 'open'
          then 'open:' || coalesce(${auctions.priceSantim}, 0) || ':' || floor(extract(epoch from ${auctions.endsAt}) / 60)::bigint
          else ${auctions.status} || ':' || coalesce(${auctions.winSantim}, 0) end`,
      ),
    )
    .limit(30);
  for (const { post, chatId, a } of rows) {
    if (!(await planAllowsChannels(trustedShopId(post.shopId)))) continue;
    await db.transaction(async (tx) => {
      const [done] = await tx
        .update(channelPosts)
        .set({ shown: shownOf(a), shownAt: sql`now()`, edits: sql`${channelPosts.edits} + 1` })
        .where(and(eq(channelPosts.id, post.id), eq(channelPosts.edits, post.edits)))
        .returning({ edits: channelPosts.edits });
      if (!done) return;
      await tx
        .insert(outbox)
        .values({
          chatId,
          method: "channelEdit",
          payload: { postId: post.id },
          dedupeKey: `chan:edit${done.edits}:${post.id}`,
        })
        .onConflictDoNothing({ target: outbox.dedupeKey });
    });
  }
}

// ── Sending (called by the job runner) ───────────────────────

const LOST =
  /chat not found|not enough rights|need administrator rights|have no rights|CHAT_WRITE_FORBIDDEN|CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|CHAT_SEND_|bot is not a member|bot was kicked/i;

/** Sending stopped for good on purpose; the row isn't tried again or shown as a failure. */
export class ChannelStopped extends Error {}

async function loadPost(id: number) {
  const [row] = await db
    .select({ post: channelPosts, channel: shopChannels, shop: shops, percent: discountCodes.percent })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .innerJoin(shops, eq(shops.id, channelPosts.shopId))
    .leftJoin(
      discountCodes,
      and(eq(discountCodes.shopId, channelPosts.shopId), eq(discountCodes.id, channelPosts.discountId)),
    )
    .where(eq(channelPosts.id, id));
  return row;
}

const setPost = (id: number, set: Partial<typeof channelPosts.$inferInsert>) =>
  db.update(channelPosts).set(set).where(eq(channelPosts.id, id));

function buttonUrl(shop: Shop, post: Post, auction?: LiveAuction): string {
  const bot = env.TELEGRAM_BOT_USERNAME;
  if (auction) return fromPost(auctionLink(bot, auction.publicId), post.id);
  const link =
    post.items.length === 1 ? productLink(bot, shop.code, post.items[0]!.publicId) : shopLink(bot, shop.code);
  return fromPost(link, post.id);
}

/** The picture's own bytes, so what Telegram shows never depends on what our address answers later. */
async function picture(key: string, grey = false): Promise<Picture | null> {
  const jpeg = await jpegOf(key, null, grey);
  if (jpeg) return new InputFile(jpeg, "photo.jpg");
  return /^https:\/\//.test(key) && !grey ? key : null;
}
type Picture = InputFile | string;

async function photoOf(shop: Shop, post: Post, items: Map<number, ItemRow>, sold: ReadonlySet<number>) {
  if (post.photoKey) return picture(post.photoKey);
  const first = post.items[0];
  if (first) {
    const now = items.get(first.productId);
    // Hidden or deleted: only the words change, its picture stays as it was sent.
    if (!now?.photo || !now.shown) return null;
    // One item that sold out is shown in grey.
    return picture(now.photo, post.items.length === 1 && sold.has(first.productId));
  }
  return post.kind === "follow" && shop.logoUrl ? picture(shop.logoUrl) : null;
}

/**
 * Sends, changes or leaves. Without `api` (no internet to Telegram: local work and tests) the post
 * counts as sent. Errors that a retry can't help end as ChannelStopped; others go up to be retried.
 */
export async function deliverChannel(
  api: Api | null,
  row: { chatId: number; method: string; payload: Record<string, unknown>; lastTry: boolean },
): Promise<void> {
  if (row.method === "channelLeave") {
    const [again] = await db
      .select({ id: shopChannels.id })
      .from(shopChannels)
      .where(and(eq(shopChannels.chatId, row.chatId), isNull(shopChannels.removedAt)));
    if (again) throw new ChannelStopped("connected again");
    try {
      await api?.leaveChat(row.chatId);
    } catch (err) {
      if (err instanceof GrammyError && (err.error_code === 403 || err.error_code === 400))
        throw new ChannelStopped("not in that chat");
      throw err;
    }
    return;
  }
  const found = await loadPost(Number(row.payload.postId));
  if (!found) throw new ChannelStopped("post gone");
  const { post, channel, shop, percent } = found;
  if (channel.removedAt) throw new ChannelStopped("disconnected");
  const shopId = trustedShopId(shop.id);
  const edit = row.method === "channelEdit";
  if (edit && !((await isOn("channels")) && (await planAllowsChannels(shopId)))) {
    // Forgotten, so the next look sees the difference again once posting is back.
    await setPost(post.id, { soldOut: [], shown: null });
    throw new ChannelStopped("posting is off for this shop");
  }
  if (edit ? post.status !== "sent" : post.status !== "queued" && post.status !== "failed")
    throw new ChannelStopped("not waiting to be sent");
  // An earlier try started and never heard back (a slow answer, or the server stopped in between):
  // the post may be up already, so it is never sent a second time by itself.
  if (!edit && post.sentAt) {
    await setPost(post.id, { status: "failed" });
    throw new ChannelStopped("may have been posted already");
  }
  if (!edit) {
    const ok =
      (await isOn("channels")) &&
      (await planAllowsChannels(shopId)) &&
      (post.auto ? shop.status === "open" : await mayPost(shop)) &&
      (!post.auto || autoIsOn(channel, post.kind));
    if (!ok) {
      await setPost(post.id, { status: "skipped" });
      throw new ChannelStopped("posting is off for this shop");
    }
  }
  const items = await itemsNow(
    db,
    shop.id,
    post.items.map((i) => i.productId),
  );
  let sold: ReadonlySet<number> = new Set(post.soldOut);
  if (!edit && post.items.length) {
    // As it is at this moment: today's prices, without what buyers can't see any more.
    const now = post.items.map((i) => items.get(i.productId)).filter((i): i is ItemRow => !!i?.shown);
    const keep = post.auto ? now.filter((i) => i.left > 0) : now;
    if (keep.length === 0) {
      await setPost(post.id, { status: "skipped" });
      throw new ChannelStopped("nothing left to post");
    }
    post.items = keep.map(snapshot);
    sold = new Set(keep.filter((i) => i.left <= 0).map((i) => i.productId));
  }
  const auction = post.auctionId ? await auctionOf(post.auctionId) : undefined;
  if (auction) {
    sold = new Set();
    if (!edit && (auction.status !== "open" || auction.endsAt.getTime() <= Date.now())) {
      await setPost(post.id, { status: "skipped" });
      throw new ChannelStopped("the auction is over");
    }
  }
  const { text, button } = auction
    ? auctionWords(auction, shop.name, channel.kind, channel.language)
    : wordsOf(
        post,
        sold,
        shop.name,
        channel.kind,
        channel.language,
        post.kind === "follow" && percent ? `${percent}%` : null,
      );
  const url = buttonUrl(shop, post, auction);
  const other = {
    parse_mode: "HTML" as const,
    reply_markup: { inline_keyboard: [[{ text: button, url }]] },
  };
  // Only the words of an auction's post ever change.
  const photo = auction && edit ? null : await photoOf(shop, post, items, sold);
  if (!edit && api) await setPost(post.id, { sentAt: new Date() });
  let messageId: number | null = null;
  try {
    if (edit) {
      if (!api || post.messageId === null) return;
      await change(api, channel.chatId, post, text, photo, other);
      return;
    }
    let hasPhoto = photo !== null;
    if (api) {
      if (photo) {
        try {
          messageId = (await api.sendPhoto(channel.chatId, photo, { caption: text, ...other })).message_id;
        } catch (err) {
          // The picture was refused (or the group allows words only): the words still go. When the
          // bot may not write at all, that is refused too and says so.
          if (!(err instanceof GrammyError) || err.error_code !== 400 || movedTo(err)) throw err;
          log.warn("channel photo refused, sent as text", { postId: post.id, err: err.description });
          hasPhoto = false;
        }
      }
      if (messageId === null)
        messageId = (
          await api.sendMessage(channel.chatId, text, {
            ...other,
            link_preview_options: { is_disabled: true },
          })
        ).message_id;
    }
    await setPost(post.id, {
      status: "sent",
      sentAt: new Date(),
      messageId,
      hasPhoto,
      items: post.items,
      soldOut: [...sold],
      ...(auction ? { shown: shownOf(auction), shownAt: new Date() } : {}),
    });
  } catch (err) {
    if (!edit) {
      if (!surelyNotSent(err)) {
        // `sentAt` stays: the list then says to look in the channel (listPosts).
        await setPost(post.id, { status: "failed" });
        log.warn("channel post unconfirmed, not sent again", { postId: post.id, err });
        throw new ChannelStopped("may have been posted already");
      }
      await setPost(post.id, { sentAt: null });
    }
    const to = movedTo(err);
    if (to) await chatMoved(channel.chatId, to);
    else if (stopsPosting(err)) {
      await db.transaction(async (tx) => {
        await lockChat(tx, channel.chatId);
        await lose(tx, channel);
      });
      throw new ChannelStopped("the bot can't post there");
    } else if (row.lastTry && !edit) await setPost(post.id, { status: "failed" });
    throw err;
  }
  if (post.kind === "follow") await pin(api, channel, post.id, messageId);
}

/**
 * Telegram refused it, or was never reached. Anything else (no answer in time, trouble on Telegram's
 * side) may have gone out. ETIMEDOUT is a connection that never opened, unless it says read or write.
 */
const NOT_REACHED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);
function surelyNotSent(err: unknown): boolean {
  if (err instanceof GrammyError) return err.error_code < 500;
  if (!(err instanceof HttpError)) return false;
  const e = err.error as { code?: unknown; message?: unknown } | null;
  if (e?.code === "ETIMEDOUT") return !/\b(read|write) ETIMEDOUT/.test(String(e.message));
  return NOT_REACHED.has(String(e?.code));
}

const stopsPosting = (err: unknown) =>
  err instanceof GrammyError &&
  (err.error_code === 403 || (err.error_code === 400 && LOST.test(err.description)));
const movedTo = (err: unknown) =>
  err instanceof GrammyError ? (err.parameters?.migrate_to_chat_id ?? null) : null;

/** Pinning is a bonus: without the right the post still stands, and the app says to pin it by hand. */
async function pin(api: Api | null, channel: Channel, postId: number, messageId: number | null) {
  let ok = !api && channel.canPin;
  if (api && messageId !== null && channel.canPin) {
    try {
      await api.pinChatMessage(channel.chatId, messageId, { disable_notification: true });
      ok = true;
    } catch (err) {
      log.warn("channel post not pinned", { postId, err });
    }
  }
  if (!ok) return;
  await db
    .update(channelPosts)
    .set({ pinned: false })
    .where(and(eq(channelPosts.channelId, channel.id), eq(channelPosts.pinned, true)));
  await setPost(postId, { pinned: true });
}

async function change(
  api: Api,
  chatId: number,
  post: Post,
  text: string,
  photo: Picture | null,
  other: { parse_mode: "HTML"; reply_markup: { inline_keyboard: { text: string; url: string }[][] } },
) {
  const id = post.messageId!;
  const caption = () => api.editMessageCaption(chatId, id, { caption: text, ...other });
  try {
    if (!post.hasPhoto)
      await api.editMessageText(chatId, id, text, { ...other, link_preview_options: { is_disabled: true } });
    else if (photo && post.items.length === 1) {
      try {
        await api.editMessageMedia(
          chatId,
          id,
          { type: "photo", media: photo, caption: text, parse_mode: "HTML" },
          { reply_markup: other.reply_markup },
        );
      } catch (err) {
        if (!(err instanceof GrammyError) || err.error_code !== 400 || /not modified/i.test(err.description))
          throw err;
        await caption();
      }
    } else await caption();
  } catch (err) {
    if (!(err instanceof GrammyError) || err.error_code !== 400) throw err;
    // Already so, or the owner deleted the post in Telegram: nothing to do.
    if (/not modified/i.test(err.description)) return;
    if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(err.description))
      throw new ChannelStopped("the post was deleted");
    throw err;
  }
}

// ── What people do after a tap ───────────────────────────────

/** Someone opened the shop from a post's button. Never stops them from getting in. */
export async function noteAuctionVisit(
  userId: number,
  auctionPublicId: string,
  postId: number,
): Promise<void> {
  const [a] = await db
    .select({ code: shops.code })
    .from(auctions)
    .innerJoin(shops, eq(shops.id, auctions.shopId))
    .where(eq(auctions.publicId, auctionPublicId));
  if (a) await noteVisit(userId, a.code, postId);
}

export async function noteVisit(userId: number, code: string, postId: number): Promise<void> {
  try {
    await db.execute(sql`
      insert into channel_visits (post_id, user_id, shop_id)
      select p.id, ${userId}, p.shop_id from channel_posts p
        join shop_codes sc on sc.shop_id = p.shop_id and sc.code = ${code}
      where p.id = ${postId} and p.status = 'sent'
        and not exists (select 1 from shop_members m where m.shop_id = p.shop_id and m.user_id = ${userId})
      on conflict (post_id, user_id) do update set last_at = now()`);
  } catch (err) {
    log.warn("channel visit not counted", { err, postId });
  }
}

const lastVisit = (shopId: ShopId, userId: number) => sql`
  select post_id from channel_visits
  where user_id = ${userId} and shop_id = ${shopId} and last_at > now() - make_interval(days => ${VISIT_DAYS})
  order by last_at desc limit 1`;

/** A new follower counts for the post that brought them. */
export const noteFollow = (tx: Tx, shopId: ShopId, userId: number) =>
  tx.execute(sql`
    update channel_visits set followed_at = now()
    where user_id = ${userId} and followed_at is null and post_id = (${lastVisit(shopId, userId)})`);

export async function postBehindOrder(tx: Tx, shopId: ShopId, userId: number): Promise<number | null> {
  const [v] = await tx.execute<{ post_id: number }>(lastVisit(shopId, userId));
  return v?.post_id ?? null;
}

// ── People asking to join ────────────────────────────────────

/** A hello with the shop's link. Telegram lets the bot write to them for 5 minutes after they ask. */
export async function welcomeJoiner(chatId: number, userId: number, userChatId: number, language?: string) {
  const [row] = await db
    .select({ channel: shopChannels, shop: shops })
    .from(shopChannels)
    .innerJoin(shops, eq(shops.id, shopChannels.shopId))
    .where(
      and(eq(shopChannels.chatId, chatId), isNull(shopChannels.removedAt), eq(shopChannels.welcome, true)),
    );
  if (!row || row.shop.status !== "open") return;
  if (!(await isOn("channels")) || !(await planAllowsChannels(trustedShopId(row.shop.id)))) return;
  const [person] = await db.select({ language: users.language }).from(users).where(eq(users.id, userId));
  const said = person?.language ?? (language === "am" ? "am" : row.channel.language);
  const am = said === "am";
  const words = both(
    `Thanks for asking to join ${row.channel.title}.\nThe shop will answer you soon. Until then, you can look at what they sell.`,
    `${row.channel.title}ን ለመቀላቀል ስለጠየቁ እናመሰግናለን።\nሱቁ በቅርቡ ይመልስልዎታል። እስከዚያ የሚሸጡትን ማየት ይችላሉ።`,
  );
  await queueMessage(db, {
    chatId: userChatId,
    dedupeKey: `chan${row.channel.id}:join:${userId}:${addisDay()}`,
    text: am ? words.am : words.en,
    buttons: [
      [
        {
          text: am ? WORDS.am.openShop : WORDS.en.openShop,
          url: shopLink(env.TELEGRAM_BOT_USERNAME, row.shop.code),
        },
      ],
    ],
  });
}

// ── By itself ────────────────────────────────────────────────

async function takeTurn(): Promise<boolean> {
  const rows = await db.execute(sql`
    insert into platform_settings (key, value) values (${LEASE_KEY}, jsonb_build_object('at', now()))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('at', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'at')::timestamptz, 'epoch') < now() - interval '90 seconds'
    returning 1`);
  return rows.length > 0;
}
const renewTurn = () =>
  db
    .update(platformSettings)
    .set({ value: sql`jsonb_build_object('at', now())`, updatedAt: sql`now()` })
    .where(eq(platformSettings.key, LEASE_KEY));

interface Fresh {
  id: number;
  at: Date;
}
/** Items shown to buyers since then and in stock, that weren't posted in this channel already. */
async function freshItems(tx: Tx, c: Channel, since: Date): Promise<Fresh[]> {
  const rows = await tx.execute<{ id: number; at: Date }>(sql`
    select p.id, p.published_at as at from products p
    where p.shop_id = ${c.shopId} and p.status = 'active' and p.platform_hidden_at is null and p.deleted_at is null
      and p.published_at > ${since.toISOString()}::timestamptz
      and ${inStock} and ${notPosted(c, since)}
      -- Made from a post that stands there already (services/posts.ts).
      and not exists (select 1 from post_items pi where pi.product_id = p.id and pi.origin_chat = ${c.chatId})
    order by p.published_at desc limit 200`);
  return rows.map((r) => ({ id: r.id, at: new Date(r.at) }));
}
async function freshDiscounts(tx: Tx, c: Channel, since: Date): Promise<Fresh[]> {
  const rows = await tx.execute<{ id: number; at: Date }>(sql`
    select p.id, max(v.discount_since) as at from variants v
      join products p on p.shop_id = v.shop_id and p.id = v.product_id
    where v.shop_id = ${c.shopId} and v.active and p.status = 'active' and p.platform_hidden_at is null
      and p.deleted_at is null and v.was_price_santim > v.price_santim
      and v.discount_since > ${since.toISOString()}::timestamptz
      and ${inStock} and ${notPosted(c, sql`v.discount_since`)}
    group by p.id order by max(v.discount_since) desc limit 200`);
  return rows.map((r) => ({ id: r.id, at: new Date(r.at) }));
}
const inStock = sql`exists (select 1 from variants sv join variant_stock ss on ss.variant_id = sv.id
  where sv.shop_id = p.shop_id and sv.product_id = p.id and sv.active and ss.on_hand > 0)`;
/** Not in a post made after `since`; for a discount, after the price went down. */
const notPosted = (c: Channel, since: Date | SQL) => sql`not exists (select 1 from channel_posts cp
  where cp.channel_id = ${c.id} and cp.created_at > ${since instanceof Date ? sql`${since.toISOString()}::timestamptz` : since}
    and cp.status not in ('skipped', 'failed')
    and cp.items @> jsonb_build_array(jsonb_build_object('productId', p.id)))`;

/** Is this kind of automatic post still switched on? It may have waited a day for a lost right. */
const autoIsOn = (c: Channel, kind: Post["kind"]) =>
  kind === "items" ? c.newItems : kind === "discounts" ? c.discounts : kind === "reopen" ? c.reopen : true;

/** Makes a post by itself: queued, or waiting for the owner's yes. */
async function makeAuto(tx: Tx, c: Channel, kind: Post["kind"], items: ChannelPostItem[], shop: Shop) {
  const [post] = await tx
    .insert(channelPosts)
    .values({
      shopId: c.shopId,
      channelId: c.id,
      kind,
      items,
      auto: true,
      status: c.askFirst ? "waiting" : "queued",
    })
    .returning();
  if (!c.askFirst) return queuePost(tx, c.chatId, post!.id);
  const plain = (lang: Lang) =>
    wordsOf(post!, new Set(), shop.name, c.kind, lang)
      .text.replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  for (const p of await managersOf(c.shopId, tx))
    await queueMessage(tx, {
      chatId: p.userId,
      dedupeKey: `chan${c.id}:ask${post!.id}:${p.userId}`,
      text: both(`Post this in ${c.title}?\n\n${plain("en")}`, `ይህ በ${c.title} ላይ ይለጠፍ?\n\n${plain("am")}`),
      buttons: [
        [
          { text: both("Post it", "ለጥፍ"), callback_data: `cp:${post!.id}:y` },
          { text: both("Not this one", "ይህን አይደለም"), callback_data: `cp:${post!.id}:n` },
        ],
      ],
    });
}

/** One channel's turn: at most one post. Returns whether it made one. */
async function channelTurn(id: number, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [c] = await lockChannel(tx, id);
    if (!c || c.removedAt) return false;
    const [shop] = await tx.select().from(shops).where(eq(shops.id, c.shopId));
    if (!shop) return false;
    const open = shop.status === "open";
    if (!open) {
      if (c.shopOpen) await tx.update(shopChannels).set({ shopOpen: false }).where(eq(shopChannels.id, id));
      return false;
    }
    const hour = addisHour(now);
    if (!c.canPost || hour < c.fromHour || hour >= c.toHour) return false;
    const shopId = trustedShopId(c.shopId);
    if (!(await planAllowsChannels(shopId, tx))) return false;
    const day = `${addisDay(now)}T00:00:00+03:00`;
    const [today] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(channelPosts)
      .where(
        and(
          eq(channelPosts.channelId, id),
          eq(channelPosts.auto, true),
          sql`${channelPosts.createdAt} >= ${day}::timestamptz`,
          sql`${channelPosts.status} not in ('skipped', 'failed')`,
        ),
      );
    const room = today!.n < c.maxPerDay;
    if (!c.shopOpen) {
      await tx.update(shopChannels).set({ shopOpen: true }).where(eq(shopChannels.id, id));
      if (c.reopen && room) {
        await makeAuto(tx, c, "reopen", [], shop);
        return true;
      }
    }
    if (!room) return false;
    const floor = new Date(now.getTime() - LOOK_BACK_MS);
    for (const [kind, on, mark, find] of [
      ["items", c.newItems, c.itemsSince, freshItems],
      ["discounts", c.discounts, c.discountsSince, freshDiscounts],
    ] as const) {
      if (!on) continue;
      const fresh = await find(tx, c, mark > floor ? mark : floor);
      if (fresh.length === 0) continue;
      const times = fresh.map((f) => f.at.getTime());
      const newest = Math.max(...times);
      if (now.getTime() - newest < SETTLE_MS && now.getTime() - Math.min(...times) < SETTLE_MAX_MS) continue;
      const rows = await itemsNow(
        tx,
        c.shopId,
        fresh.map((f) => f.id),
      );
      const items = fresh.flatMap((f) => (rows.get(f.id)?.shown ? [snapshot(rows.get(f.id)!)] : []));
      // JS dates drop microseconds: a millisecond more, so the newest item isn't news again.
      const upTo = new Date(newest + 1);
      await tx
        .update(shopChannels)
        .set(kind === "items" ? { itemsSince: upTo } : { discountsSince: upTo })
        .where(eq(shopChannels.id, id));
      if (items.length === 0) continue;
      await makeAuto(tx, c, kind, items, shop);
      return true;
    }
    return false;
  });
}

/** Posts of the last month whose items ran out, or came back: changed to say so. */
async function soldOutTurn(): Promise<number> {
  const posts = await db
    .select({ post: channelPosts, chatId: shopChannels.chatId })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .innerJoin(shops, eq(shops.id, channelPosts.shopId))
    .where(
      and(
        eq(channelPosts.status, "sent"),
        or(eq(channelPosts.kind, "items"), eq(channelPosts.kind, "discounts")),
        gt(channelPosts.sentAt, sql`now() - make_interval(days => ${EDIT_DAYS})`),
        sql`${channelPosts.edits} < ${MAX_EDITS}`,
        eq(shopChannels.soldOut, true),
        eq(shopChannels.canPost, true),
        isNull(shopChannels.removedAt),
        isNull(shops.deletedAt),
      ),
    );
  const byShop = new Map<number, typeof posts>();
  for (const p of posts) byShop.set(p.post.shopId, [...(byShop.get(p.post.shopId) ?? []), p]);
  let changed = 0;
  for (const [shopId, list] of byShop) {
    if (!(await planAllowsChannels(trustedShopId(shopId)))) continue;
    const now = await itemsNow(db, shopId, [
      ...new Set(list.flatMap((p) => p.post.items.map((i) => i.productId))),
    ]);
    for (const { post, chatId } of list) {
      if (changed >= EDITS_PER_SWEEP) return changed;
      const sold = post.items
        .filter((i) => {
          const r = now.get(i.productId);
          return !r || !r.shown || r.left <= 0;
        })
        .map((i) => i.productId);
      if (sold.length === post.soldOut.length && sold.every((id) => post.soldOut.includes(id))) continue;
      await db.transaction(async (tx) => {
        const [done] = await tx
          .update(channelPosts)
          .set({ soldOut: sold, edits: post.edits + 1 })
          .where(and(eq(channelPosts.id, post.id), eq(channelPosts.edits, post.edits)))
          .returning({ edits: channelPosts.edits });
        if (!done) return;
        await tx
          .insert(outbox)
          .values({
            chatId,
            method: "channelEdit",
            payload: { postId: post.id },
            dedupeKey: `chan:edit${done.edits}:${post.id}`,
          })
          .onConflictDoNothing({ target: outbox.dedupeKey });
        changed++;
      });
    }
  }
  return changed;
}

/** Each channel's name and number of members, once a day. */
async function refreshMembers(api: Api, stop: () => boolean) {
  const due = await db
    .select()
    .from(shopChannels)
    .where(
      and(
        isNull(shopChannels.removedAt),
        eq(shopChannels.canPost, true),
        or(isNull(shopChannels.membersAt), sql`${shopChannels.membersAt} < now() - interval '1 day'`),
      ),
    )
    .limit(50);
  for (const c of due) {
    if (stop()) return;
    let members = c.members;
    let title = c.title;
    try {
      // The bot itself isn't one of the shop's people.
      members = Math.max(0, (await api.getChatMemberCount(c.chatId)) - (c.kind === "group" ? 1 : 0));
      title = (await api.getChat(c.chatId)).title ?? title;
    } catch (err) {
      log.warn("channel members not counted", { channelId: c.id, err });
    }
    await db
      .update(shopChannels)
      .set({ members, title: cutText(title, 255), membersAt: sql`now()` })
      .where(eq(shopChannels.id, c.id));
  }
}

/** Every 2 minutes, one server copy at a time. */
export async function channelSweep(
  api: Api | null,
  stop: () => boolean = () => false,
  now: Date = new Date(),
): Promise<{ made: number; changed: number } | null> {
  if (!(await isOn("channels"))) return null;
  if (!(await takeTurn())) return null;
  await db
    .update(channelPosts)
    .set({ status: "skipped" })
    .where(
      and(
        inArray(channelPosts.status, ["waiting", "held"]),
        sql`${channelPosts.createdAt} < ${new Date(now.getTime() - WAIT_MS).toISOString()}::timestamptz`,
      ),
    );
  // A post whose sending was given up just as the channel was fixed: sent after all.
  for (const p of await db
    .select({ id: channelPosts.id, chatId: shopChannels.chatId })
    .from(channelPosts)
    .innerJoin(shopChannels, eq(shopChannels.id, channelPosts.channelId))
    .innerJoin(outbox, sql`${outbox.dedupeKey} = 'chan:post:' || ${channelPosts.id}`)
    .where(and(eq(channelPosts.status, "queued"), eq(outbox.status, "dead"), isNull(shopChannels.removedAt))))
    await queuePost(db, p.chatId, p.id);
  const ids = await db
    .select({ id: shopChannels.id })
    .from(shopChannels)
    .where(
      and(
        isNull(shopChannels.removedAt),
        or(eq(shopChannels.newItems, true), eq(shopChannels.discounts, true), eq(shopChannels.reopen, true)),
      ),
    )
    .orderBy(shopChannels.id);
  let made = 0;
  for (const { id } of ids) {
    if (stop()) break;
    try {
      if (await channelTurn(id, now)) made++;
    } catch (err) {
      log.warn("channel turn failed", { err, channelId: id });
    }
    await renewTurn();
  }
  const changed = stop() ? 0 : await soldOutTurn();
  if (api && !stop()) await refreshMembers(api, stop);
  return { made, changed };
}
