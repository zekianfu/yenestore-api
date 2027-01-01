/**
 * Following shops (approved design, 26 Dec). A buyer follows a shop; the bot tells them about new
 * items, discounts, the shop opening again after a break, and the owner's posts.
 *
 * - At most one message a day per shop per follower: every message carries the dedupe key
 *   f<shop>:<user>:<Addis day>, so a second one that day is never queued.
 * - New items and discounts are collected and sent together at 18:00 Addis time. A post goes at
 *   once and carries the news gathered so far; an "open again" notice goes at once.
 * - Each plan says how many followers the shop's messages reach: the earliest followers.
 * - The owner sees only how many follow, never who.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { trustedShopId, type ShopId } from "../db/scope";
import { auditLog, outbox, shopFollowState, shopFollows, shopMembers, shopPosts, shops } from "../db/schema";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { formatEtb } from "../lib/money";
import { both, etbAm, type Both, type Lang, type Say } from "../lib/say";
import { shopLink } from "../lib/start-param";
import { cutText } from "../lib/text";
import { getBilling } from "./billing";
import { needOpen, noteFollow, postOwn } from "./channels";
import { followerGift } from "./discounts";
import { inLanguage, languagesOf, type OutgoingMessage } from "./queue";
import { resolveShop, resolveVisibleShop, type Shop } from "./shops";
import { keyBelongsTo, mediaUrl, objectExists } from "./storage";
import { isOn, requireOn } from "./switches";

const ADDIS_OFFSET_MS = 3 * 3600_000; // Addis Ababa is UTC+3 all year.
export const DIGEST_HOUR = 18;
/** No evening message is started from 23:00, so none arrives after midnight on the next day. */
const DIGEST_LAST_HOUR = 23;
const LOOK_BACK_MS = 7 * 86_400_000; // News older than a week is never sent.
const MUTE_MS = 7 * 86_400_000;
const LEASE_KEY = "follow_sweep";
const DIGEST_KEY = "follow_digest";

/** "2026-12-26" in Addis Ababa. */
export function addisDay(now: Date = new Date()): string {
  return new Date(now.getTime() + ADDIS_OFFSET_MS).toISOString().slice(0, 10);
}
const addisHour = (now: Date) => new Date(now.getTime() + ADDIS_OFFSET_MS).getUTCHours();
const dailyKey = (shopId: number, userId: number, day: string) => `f${shopId}:${userId}:${day}`;

// ── Buyer side ───────────────────────────────────────────────

export interface FollowPrefs {
  newItems: boolean;
  discounts: boolean;
  reopen: boolean;
  posts: boolean;
}

async function followerCount(shopId: number, conn: Conn = db): Promise<number> {
  const [r] = await conn.select({ n: count() }).from(shopFollows).where(eq(shopFollows.shopId, shopId));
  return r?.n ?? 0;
}

async function onTeam(shopId: number, userId: number): Promise<boolean> {
  const [m] = await db
    .select({ id: shopMembers.userId })
    .from(shopMembers)
    .where(and(eq(shopMembers.shopId, shopId), eq(shopMembers.userId, userId)));
  return Boolean(m);
}

function stateView(row: typeof shopFollows.$inferSelect | undefined, followers: number, team: boolean) {
  const muted = row?.mutedUntil && row.mutedUntil > new Date() ? row.mutedUntil.toISOString() : null;
  return {
    followers,
    canFollow: !team,
    following: Boolean(row),
    prefs: row
      ? { newItems: row.newItems, discounts: row.discounts, reopen: row.reopen, posts: row.posts }
      : null,
    mutedUntil: muted,
  };
}

/** The shop page's Follow button. Opening the shop also counts as having seen its news. */
export async function followState(userId: number, code: string) {
  const { shopId } = await resolveVisibleShop(code);
  const [row] = await db
    .update(shopFollows)
    .set({ seenAt: sql`now()` })
    .where(and(eq(shopFollows.shopId, shopId), eq(shopFollows.userId, userId)))
    .returning();
  return {
    ...stateView(row, await followerCount(shopId), await onTeam(shopId, userId)),
    /** A discount code the shop gives its followers, while this one can still use it. */
    gift: row ? await followerGift(shopId, userId) : null,
  };
}

export async function follow(userId: number, code: string) {
  await requireOn("follows");
  const { shop, shopId } = await resolveVisibleShop(code);
  if (await onTeam(shopId, userId))
    throw new ApiError(403, "forbidden", "You can't follow a shop you work at.");
  await db.transaction(async (tx) => {
    const made = await tx
      .insert(shopFollows)
      .values({ shopId, userId, seenAt: sql`now()`, newsSentAt: sql`now()` })
      .onConflictDoNothing({ target: [shopFollows.shopId, shopFollows.userId] })
      .returning({ id: shopFollows.id });
    if (made.length) await noteFollow(tx, shopId, userId);
    // So the sweep can tell when this shop opens again after a break.
    await tx
      .insert(shopFollowState)
      .values({ shopId, open: shop.status === "open" })
      .onConflictDoNothing({ target: shopFollowState.shopId });
  });
  return followState(userId, code);
}

/**
 * A follower who unfollows or mutes gets nothing more from that shop that was still waiting (failed
 * ones too, so staff can't send one again from the failed messages page).
 */
export async function dropWaiting(shopId: number, userId: number, conn: Conn = db) {
  await conn.execute(sql`
    update outbox set status = 'dead', locked_until = null, last_error = 'stopped following or muted'
    where status in ('pending', 'dead') and dedupe_key like ${`f${shopId}:${userId}:%`}`);
}

/** Works for a closed shop too, so a buyer can always clear it from ☰ → Following. */
export async function unfollow(userId: number, code: string) {
  const { shop, shopId } = await resolveShop(code);
  await db.delete(shopFollows).where(and(eq(shopFollows.shopId, shopId), eq(shopFollows.userId, userId)));
  await dropWaiting(shopId, userId);
  if (shop.status !== "open" && shop.status !== "paused")
    return { followers: 0, canFollow: false, following: false, prefs: null, mutedUntil: null, gift: null };
  return followState(userId, code);
}

export async function setFollowPrefs(
  userId: number,
  code: string,
  patch: Partial<FollowPrefs> & { mute?: "week" | "off" },
) {
  const { shopId } = await resolveVisibleShop(code);
  const { mute, ...prefs } = patch;
  const [row] = await db
    .update(shopFollows)
    .set({
      ...prefs,
      ...(mute === "week" ? { mutedUntil: new Date(Date.now() + MUTE_MS) } : {}),
      ...(mute === "off" ? { mutedUntil: null } : {}),
    })
    .where(and(eq(shopFollows.shopId, shopId), eq(shopFollows.userId, userId)))
    .returning({ id: shopFollows.id });
  if (!row) throw new ApiError(404, "not_found", "You don't follow this shop.");
  if (mute === "week") await dropWaiting(shopId, userId);
  return followState(userId, code);
}

/** The "Mute" button under a bot message. Null when they don't follow that shop. */
export async function muteFromBot(userId: number, shopId: number): Promise<Both | null> {
  const [row] = await db
    .update(shopFollows)
    .set({ mutedUntil: new Date(Date.now() + MUTE_MS) })
    .where(and(eq(shopFollows.shopId, shopId), eq(shopFollows.userId, userId)))
    .returning({ id: shopFollows.id });
  if (!row) return null;
  await dropWaiting(shopId, userId);
  return both("Muted for a week. You still follow the shop.", "ለአንድ ሳምንት ድምጸ-ከል ተደርጓል። ሱቁን አሁንም ይከተላሉ።");
}

/** ☰ → Following: every followed shop, with what's new since they last opened it. */
export async function myFollowing(userId: number) {
  const rows = await db.execute<{
    shop_id: number;
    code: string;
    name: string;
    logo_url: string | null;
    status: string;
    paused_until: Date | null;
    muted_until: Date | null;
    new_items: number;
    discounts: number;
    post: string | null;
  }>(sql`
    select s.id as shop_id, s.code, s.name, s.logo_url, s.status, s.paused_until, f.muted_until,
      (select count(*)::int from products p
        where p.shop_id = s.id and p.status = 'active' and p.platform_hidden_at is null
          and p.published_at > greatest(coalesce(f.seen_at, f.created_at), now() - interval '7 days')) as new_items,
      (select count(distinct v.product_id)::int from variants v
        join products p on p.shop_id = v.shop_id and p.id = v.product_id
        where v.shop_id = s.id and v.active and p.status = 'active' and p.platform_hidden_at is null
          and v.was_price_santim > v.price_santim
          and v.discount_since > greatest(coalesce(f.seen_at, f.created_at), now() - interval '7 days')) as discounts,
      (select sp.text from shop_posts sp
        where sp.shop_id = s.id and sp.created_at > greatest(coalesce(f.seen_at, f.created_at), now() - interval '7 days')
        order by sp.id desc limit 1) as post
    from shop_follows f join shops s on s.id = f.shop_id
    where f.user_id = ${userId} and s.status in ('open', 'paused', 'closed') and s.deleted_at is null
    order by f.id desc
    limit 200`);
  const now = new Date();
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    logo: mediaUrl(r.logo_url),
    paused: r.status === "paused",
    closed: r.status === "closed",
    pausedUntil: r.paused_until ? new Date(r.paused_until).toISOString() : null,
    mutedUntil: r.muted_until && new Date(r.muted_until) > now ? new Date(r.muted_until).toISOString() : null,
    newItems: r.new_items,
    discounts: r.discounts,
    post: r.post,
  }));
}

// ── Owner side ───────────────────────────────────────────────

/** How many followers this shop's messages reach right now; null = all of them. */
export async function followerReach(
  shop: Pick<Shop, "planId" | "freeForever">,
  conn: Conn = db,
): Promise<number | null> {
  const s = await getBilling(conn);
  if (!s.enabled || shop.freeForever) return null;
  if (shop.planId === null) return s.freeFollowerReach;
  const [row] = await conn.execute<{ reach: number | null }>(
    sql`select follower_reach as reach from plans where id = ${shop.planId}`,
  );
  return row?.reach ?? null;
}

export async function ownerFollowers(shop: Shop, shopId: ShopId) {
  const [followers, reach] = await Promise.all([followerCount(shopId), followerReach(shop)]);
  const reaches = await postReachNow(shopId, reach, addisDay());
  const [today] = await db
    .select({ text: shopPosts.text, reached: shopPosts.reached, createdAt: shopPosts.createdAt })
    .from(shopPosts)
    .where(and(eq(shopPosts.shopId, shopId), eq(shopPosts.day, addisDay())));
  return {
    followers,
    reach,
    reaches,
    postedToday: today
      ? { text: today.text, reached: today.reached, at: today.createdAt.toISOString() }
      : null,
    on: await isOn("follows"),
  };
}

const POST_MAX = 500;

/**
 * The owner's post: once a day, to the followers the plan reaches, at once. It can go to the
 * shop's channels and groups too, or only there (`followers: false`), which isn't once a day.
 */
export async function postToFollowers(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  input: { text: string; photo?: string | null; followers?: boolean; channels?: number[] },
) {
  const toFollowers = input.followers !== false;
  const channels = input.channels ?? [];
  if (!toFollowers && channels.length === 0)
    throw new ApiError(422, "validation_failed", "Choose where to send it.");
  if (toFollowers) await requireOn("follows");
  if (shop.status !== "open" && shop.status !== "paused")
    throw new ApiError(409, "conflict", "Your shop isn't open, so it can't post.");
  if (channels.length) await needOpen(shop);
  const text = input.text
    .trim()
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  if (text.length < 2 || text.length > POST_MAX)
    throw new ApiError(422, "validation_failed", `Write 2 to ${POST_MAX} letters.`, { text: "Invalid" });
  const photo = input.photo ?? null;
  if (photo && (!keyBelongsTo(photo, shopId, "post") || !(await objectExists(photo))))
    throw new ApiError(422, "validation_failed", "Upload the photo again.", { photo: "Invalid" });
  const day = addisDay();
  return db.transaction(async (tx) => {
    const posted = await postOwn(tx, shopId, actorId, channels, text, photo);
    if (!toFollowers) return { reached: 0, channels: posted };
    const [post] = await tx
      .insert(shopPosts)
      .values({ shopId, authorId: actorId, day, text, photoKey: photo })
      .onConflictDoNothing({ target: [shopPosts.shopId, shopPosts.day] })
      .returning();
    if (!post) throw new ApiError(409, "conflict", "You already posted today. You can post again tomorrow.");
    const reach = await followerReach(shop, tx);
    const sent = await sendToFollowers(tx, shop, shopId, "posts", reach, day, (news) => ({
      text: `📣 ${shop.name}\n${text}` + (news ? `\n\n${news}` : ""),
      photo,
    }));
    if (sent === 0)
      throw new ApiError(
        409,
        "conflict",
        "None of your followers can get a post right now: they already had today's message from your shop, or turned posts off. Try again tomorrow.",
      );
    await tx.update(shopPosts).set({ reached: sent }).where(eq(shopPosts.id, post.id));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "follow.post",
      target: `post:${post.id}`,
      data: { reached: sent },
    });
    return { reached: sent, channels: posted };
  });
}

// ── Sending ──────────────────────────────────────────────────

export interface News {
  items: Array<{ productId: number; name: string; at: Date }>;
  discounts: Array<{ productId: number; name: string; price: number; was: number; at: Date }>;
}

async function shopNews(conn: Conn, shopId: number, since: Date): Promise<News> {
  const items = await conn.execute<{ id: number; name: string; at: Date }>(sql`
    select p.id, p.name, p.published_at as at from products p
    where p.shop_id = ${shopId} and p.status = 'active' and p.platform_hidden_at is null
      and p.published_at > ${since.toISOString()}::timestamptz
    order by p.published_at desc limit 200`);
  const discounts = await conn.execute<{
    id: number;
    name: string;
    price: string;
    was: string;
    at: Date;
  }>(sql`
    select p.id, p.name, min(v.price_santim) as price, max(v.was_price_santim) as was, max(v.discount_since) as at
    from variants v join products p on p.shop_id = v.shop_id and p.id = v.product_id
    where v.shop_id = ${shopId} and v.active and p.status = 'active' and p.platform_hidden_at is null
      and v.was_price_santim > v.price_santim and v.discount_since > ${since.toISOString()}::timestamptz
    group by p.id, p.name order by max(v.discount_since) desc limit 200`);
  return {
    items: items.map((i) => ({ productId: i.id, name: i.name, at: new Date(i.at) })),
    discounts: discounts.map((d) => ({
      productId: d.id,
      name: d.name,
      price: Number(d.price),
      was: Number(d.was),
      at: new Date(d.at),
    })),
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[], max = 3) =>
  names.slice(0, max).join(", ") + (names.length > max ? ` and ${names.length - max} more` : "");
const listAm = (names: string[], max = 3) =>
  names.slice(0, max).join("፣ ") + (names.length > max ? ` እና ሌሎች ${names.length - max}` : "");

/**
 * The news lines for one follower, in their bot language: only what's newer than what they were
 * last sent. Item names are as the shop typed them.
 */
export function newsFor(
  news: News,
  since: Date,
  prefs: { newItems: boolean; discounts: boolean },
  lang: Lang = "en",
): string | null {
  const items = prefs.newItems ? news.items.filter((i) => i.at > since) : [];
  // An item told as new isn't told again as a discount in the same message.
  const told = new Set(items.map((i) => i.productId));
  const discounts = prefs.discounts
    ? news.discounts.filter((d) => d.at > since && !told.has(d.productId))
    : [];
  const lines: string[] = [];
  if (lang === "am") {
    if (items.length) lines.push(`${items.length} አዲስ ዕቃ፦ ${listAm(items.map((i) => i.name))}`);
    if (discounts.length) {
      const d = discounts[0]!;
      lines.push(
        `${discounts.length} ቅናሽ፦ ${d.name} አሁን ${etbAm(d.price)} (ነበር ${etbAm(d.was)})` +
          (discounts.length > 1 ? ` እና ሌሎች ${discounts.length - 1}` : ""),
      );
    }
    return lines.length ? lines.join("\n") : null;
  }
  if (items.length)
    lines.push(`${plural(items.length, "new item", "new items")}: ${list(items.map((i) => i.name))}`);
  if (discounts.length) {
    const d = discounts[0]!;
    lines.push(
      `${plural(discounts.length, "discount", "discounts")}: ${d.name} now ${formatEtb(d.price)} (was ${formatEtb(d.was)})` +
        (discounts.length > 1 ? ` and ${discounts.length - 1} more` : ""),
    );
  }
  return lines.length ? lines.join("\n") : null;
}

type Toggle = "posts" | "reopen" | "news";

/**
 * The shop's followers the bot can message, numbered by when they followed. The plan's reach
 * counts these only: someone the bot can't reach, or who now works at the shop, takes no place.
 */
const reachable = (shopId: number) => sql`
  select f.*, row_number() over (order by f.id) as rn
  from shop_follows f join users u on u.id = f.user_id
  where f.shop_id = ${shopId} and u.can_message
    and not exists (select 1 from shop_members m where m.shop_id = f.shop_id and m.user_id = f.user_id)`;

/** How many followers a post would reach right now: in reach, not muted, posts on, no message today. */
async function postReachNow(shopId: number, reach: number | null, day: string): Promise<number> {
  const [row] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from (${reachable(shopId)}) f
    where (${reach}::int is null or f.rn <= ${reach}::int)
      and (f.muted_until is null or f.muted_until <= now()) and f.posts
      and not exists (select 1 from outbox o
        where o.dedupe_key = 'f' || ${shopId}::text || ':' || f.user_id::text || ':' || ${day}::text)`);
  return row?.n ?? 0;
}

/**
 * Queues one message to each follower the plan reaches who wants this kind and hasn't had a
 * message from this shop today. `build` gets that follower's news (null if none or not wanted)
 * and returns the message, or null to send nothing. Returns how many were queued.
 *
 * Each follower gets the words in their own bot language (lib/say.ts); a shop's or owner's own
 * words (its name, a post, item names) go out as typed.
 */
async function sendToFollowers(
  conn: Tx,
  shop: Pick<Shop, "name" | "code">,
  shopId: number,
  toggle: Toggle,
  reach: number | null,
  day: string,
  build: (news: string | null) => { text: Say; photo?: string | null } | null,
): Promise<number> {
  const want =
    toggle === "posts"
      ? sql`f.posts`
      : toggle === "reopen"
        ? sql`f.reopen`
        : sql`(f.new_items or f.discounts)`;
  const people = await conn.execute<{
    id: number;
    user_id: string;
    since: Date;
    new_items: boolean;
    discounts: boolean;
  }>(sql`
    select f.id, f.user_id, greatest(coalesce(f.news_sent_at, f.created_at), now() - interval '7 days') as since,
      f.new_items, f.discounts
    from (${reachable(shopId)}) f
    where (${reach}::int is null or f.rn <= ${reach}::int)
      and (f.muted_until is null or f.muted_until <= now())
      and ${want}
      and not exists (select 1 from outbox o
        where o.dedupe_key = 'f' || ${shopId}::text || ':' || f.user_id::text || ':' || ${day}::text)`);
  if (people.length === 0) return 0;
  const oldest = new Date(Math.min(...people.map((p) => new Date(p.since).getTime())));
  const news = await shopNews(conn, shopId, oldest);
  const link = shopLink(env.TELEGRAM_BOT_USERNAME, shop.code);
  const buttons: OutgoingMessage["buttons"] = [
    [
      { text: both("Open shop", "ሱቁን ክፈት"), url: link },
      ...(toggle === "reopen" ? [] : [{ text: both("Mute", "ድምጸ-ከል"), callback_data: `fm:${shopId}` }]),
    ],
  ];
  // Everyone's language at once, a few thousand at a time (the database takes only so many values).
  const ids = people.map((p) => Number(p.user_id));
  const langs = new Map<number, Lang>();
  for (let i = 0; i < ids.length; i += 5000)
    for (const [id, l] of await languagesOf(conn, ids.slice(i, i + 5000))) langs.set(id, l);
  const rows: Array<typeof outbox.$inferInsert> = [];
  /** Follow id by chat, for those whose message carries news. */
  const newsBy = new Map<number, number>();
  for (const p of people) {
    const chatId = Number(p.user_id);
    const lang = langs.get(chatId) ?? "en";
    const lines =
      toggle === "reopen"
        ? null
        : newsFor(news, new Date(p.since), { newItems: p.new_items, discounts: p.discounts }, lang);
    const msg = build(lines);
    if (!msg) continue;
    if (lines) newsBy.set(chatId, p.id);
    const photoUrl = msg.photo ? mediaUrl(msg.photo) : null;
    // The cut is made on the words this follower gets.
    const said = inLanguage({ chatId, text: msg.text, buttons }, lang);
    const keyboard = { inline_keyboard: said.buttons ?? [] };
    rows.push({
      chatId,
      method: photoUrl ? "sendPhoto" : "sendMessage",
      payload: photoUrl
        ? { photo: photoUrl, caption: cutText(said.text, 1000), reply_markup: keyboard }
        : {
            text: cutText(said.text, 3500),
            link_preview_options: { is_disabled: true },
            reply_markup: keyboard,
          },
      dedupeKey: dailyKey(shopId, chatId, day),
    });
  }
  let queued = 0;
  const newsSent: number[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const done = await conn
      .insert(outbox)
      .values(rows.slice(i, i + 500))
      .onConflictDoNothing({ target: outbox.dedupeKey })
      .returning({ chatId: outbox.chatId });
    queued += done.length;
    for (const d of done) {
      const id = newsBy.get(Number(d.chatId));
      if (id !== undefined) newsSent.push(id);
    }
  }
  for (let i = 0; i < newsSent.length; i += 1000)
    await conn.execute(
      sql`update shop_follows set news_sent_at = now() where id in (${sql.join(
        newsSent.slice(i, i + 1000).map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );
  return queued;
}

async function takeTurn(): Promise<{ at: string } | null> {
  const rows = await db.execute<{ value: { at: string } }>(sql`
    insert into platform_settings (key, value) values (${LEASE_KEY}, jsonb_build_object('at', now()))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('at', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'at')::timestamptz, 'epoch') < now() - interval '90 seconds'
    returning value`);
  return rows[0]?.value ?? null;
}
const renewTurn = () =>
  db.execute(sql`
    update platform_settings set value = value || jsonb_build_object('at', now()), updated_at = now()
    where key = ${LEASE_KEY}`);

/**
 * Every 2 minutes, one server copy at a time: tells followers a shop is open again, and once a
 * day after 18:00 Addis time sends the day's new items and discounts.
 */
export async function followSweep(stop: () => boolean = () => false, now: Date = new Date()) {
  if (!(await isOn("follows"))) return null;
  if (!(await takeTurn())) return null;
  const day = addisDay(now);
  let reopened = 0;
  let sent = 0;

  // Shops whose open-or-not changed since last time. Each is flipped together with its notices,
  // so a shutdown or a failure mid-way leaves the rest to the next run instead of losing them.
  const changed = await db.execute<{ shop_id: number }>(sql`
    select st.shop_id from shop_follow_state st join shops s on s.id = st.shop_id
    where st.open is distinct from (s.status = 'open') order by st.shop_id`);
  for (const c of changed) {
    if (stop()) break;
    const shopId = trustedShopId(c.shop_id);
    try {
      const n = await db.transaction(async (tx) => {
        const [flip] = await tx.execute<{ open: boolean }>(sql`
          update shop_follow_state st set open = (s.status = 'open')
          from shops s where s.id = st.shop_id and st.shop_id = ${shopId}
            and st.open is distinct from (s.status = 'open')
          returning st.open`);
        if (!flip?.open) return null;
        const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId));
        if (!shop) return null;
        return sendToFollowers(tx, shop, shopId, "reopen", await followerReach(shop, tx), day, () => ({
          text: both(
            `✅ ${shop.name} is open again. You can order now.`,
            `✅ ${shop.name} እንደገና ተከፍቷል። አሁን ማዘዝ ይችላሉ።`,
          ),
        }));
      });
      if (n !== null) {
        reopened++;
        sent += n;
      }
    } catch (err) {
      log.warn("follow open-again notice failed for a shop", { err, shopId });
    }
    await renewTurn();
  }

  // The day's news, once, after 18:00.
  let digested = 0;
  if (addisHour(now) >= DIGEST_HOUR && addisHour(now) < DIGEST_LAST_HOUR) {
    const [done] = await db.execute<{ day: string | null }>(
      sql`select value ->> 'day' as day from platform_settings where key = ${DIGEST_KEY}`,
    );
    if (done?.day !== day) {
      const since = new Date(now.getTime() - LOOK_BACK_MS).toISOString();
      const candidates = await db.execute<{ id: number }>(sql`
        select s.id from shops s
        where s.status = 'open'
          and exists (select 1 from shop_follows f where f.shop_id = s.id)
          and (exists (select 1 from products p where p.shop_id = s.id and p.published_at > ${since}::timestamptz)
            or exists (select 1 from variants v where v.shop_id = s.id and v.discount_since > ${since}::timestamptz))
        order by s.id`);
      let finished = true;
      for (const c of candidates) {
        if (stop()) {
          finished = false;
          break;
        }
        const shopId = trustedShopId(c.id);
        const [shop] = await db.select().from(shops).where(eq(shops.id, shopId));
        if (!shop) continue;
        try {
          const n = await db.transaction(async (tx) =>
            sendToFollowers(tx, shop, shopId, "news", await followerReach(shop, tx), day, (news) =>
              news ? { text: `🛍 ${shop.name}\n${news}` } : null,
            ),
          );
          sent += n;
          if (n) digested++;
        } catch (err) {
          log.warn("follow digest failed for a shop", { err, shopId });
        }
        await renewTurn();
      }
      // A run cut short by a shutdown is picked up by the next one (the daily keys stop repeats).
      if (finished)
        await db.execute(sql`
          insert into platform_settings (key, value) values (${DIGEST_KEY}, jsonb_build_object('day', ${day}::text))
          on conflict (key) do update set value = jsonb_build_object('day', ${day}::text), updated_at = now()`);
    }
  }
  return { reopened, digested, sent };
}
