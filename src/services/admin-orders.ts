import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { auditLog, buyerBlocks, orders, shopCodes, shops, users, type PlatformRole } from "../db/schema";
import { trustedShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { maskPhone, normalizeEtPhone } from "../lib/text";
import { REFUSALS, rowItemsOf, staffOrder } from "./orders";
import { shortName } from "./reviews";

/**
 * Your super admin, step 3d-2 (plan section 4.3): every order on every shop, every buyer, and
 * blocking a phone number on all shops at once (plan section 7: "blocks follow the phone number").
 * All staff can look; support sees phone numbers in part; only a super admin blocks or unblocks.
 * Buyers' full names and usernames are for the super admin; other staff see "Hana T." (as in Excel).
 * A block made here has no shop (shop_id is null) — placeOrder already refuses those everywhere.
 */

export type OrderFilter = "all" | "new" | "active" | "delivered" | "cancelled";
const ACTIVE = ["confirmed", "out_for_delivery", "ready_for_pickup"] as const;
const PAGE = 50;

const num = (s: SQL) => sql<number>`${s}`.mapWith(Number);
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/** A buyer's name for this staff role: full for the super admin, "Hana T." for everyone else. */
const nameFor = (role: PlatformRole) => (full: string) =>
  role === "super_admin" ? full : shortName(full, null);
/** The same for a person's name fields (the username goes too: it names them as well). */
const personFor =
  (role: PlatformRole) =>
  <T extends { firstName: string | null; lastName: string | null; username: string | null }>(p: T): T =>
    role === "super_admin"
      ? p
      : {
          ...p,
          firstName: p.firstName === null ? null : shortName(p.firstName, p.lastName),
          lastName: null,
          username: null,
        };
/**
 * The first word of a name column, splitting on every kind of space reviewerName splits on
 * (JavaScript's \s: tabs, no-break and wide spaces too), so a search by staff who see "Hana T."
 * can never match a hidden word of the name.
 */
const SPACE = "[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const firstWord = (col: SQL | typeof orders.buyerName | typeof users.firstName) =>
  sql`coalesce(substring(${col} from ${`^[${SPACE}]*([^${SPACE}]+)`}), '')`;
const shown = (role: PlatformRole) => (p: string | null) =>
  p ? (role === "support" ? maskPhone(p) : p) : null;

/** One search box: "#12" or a short number = order number, a phone number, or words. */
function orderSearch(raw: string, role: PlatformRole): SQL | undefined {
  const q = raw.trim().slice(0, 60);
  if (!q) return undefined;
  const n = /^#?(\d{1,7})$/.exec(q);
  if (n && q.length <= 8 && !normalizeEtPhone(q)) return eq(orders.number, Number(n[1]));
  const phone = normalizeEtPhone(q);
  // Support sees numbers in part, so it can't find a person by typing a full number either.
  if (phone) return role === "support" ? sql`false` : eq(orders.phone, phone);
  return or(
    // Staff who see "Hana T." can only find a buyer by the first word: matching the whole name
    // would tell them the surname they're not shown.
    role === "super_admin" ? ilike(orders.buyerName, like(q)) : ilike(firstWord(orders.buyerName), like(q)),
    ilike(shops.name, like(q)),
    sql`exists (select 1 from ${shopCodes} where ${shopCodes.shopId} = ${orders.shopId} and ${shopCodes.code} ilike ${like(q)})`,
  );
}

export async function listAllOrders(
  opts: { filter: OrderFilter; q: string; before?: number },
  role: PlatformRole,
) {
  const status =
    opts.filter === "all"
      ? undefined
      : opts.filter === "active"
        ? inArray(orders.status, [...ACTIVE])
        : eq(orders.status, opts.filter);
  const rows = await db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      fulfilment: orders.fulfilment,
      buyerId: orders.buyerId,
      buyerName: orders.buyerName,
      phone: orders.phone,
      totalSantim: orders.totalSantim,
      createdAt: orders.createdAt,
      shopId: shops.id,
      shopName: shops.name,
      shopType: shops.type,
    })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .where(and(status, orderSearch(opts.q, role), opts.before ? lt(orders.id, opts.before) : undefined))
    .orderBy(desc(orders.id))
    .limit(PAGE + 1);
  const more = rows.length > PAGE;
  const page = rows.slice(0, PAGE);
  // Each row shows what was ordered: the first item with its photo.
  const items = await rowItemsOf(page.map((o) => o.id));
  return {
    // Lists always show the number in part (plan section 9); the full number is on the order page.
    orders: page.map((o) => ({
      ...o,
      ...items(o.id),
      buyerName: nameFor(role)(o.buyerName),
      phone: o.phone ? maskPhone(o.phone) : "",
    })),
    nextBefore: more ? page[page.length - 1]!.id : null,
  };
}

/** One order, read-only: what the shop sees, plus which shop and which buyer. */
export async function adminOrder(orderId: number, role: PlatformRole) {
  const [row] = await db
    .select({
      shopId: orders.shopId,
      number: orders.number,
      buyerId: orders.buyerId,
      buyerPhone: users.phone,
      shopName: shops.name,
      shopCode: shops.code,
      shopStatus: shops.status,
      shopType: shops.type,
    })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .innerJoin(users, eq(users.id, orders.buyerId))
    .where(eq(orders.id, orderId));
  if (!row) throw new ApiError(404, "not_found", "Order not found.");
  const order = await staffOrder(trustedShopId(row.shopId), row.number);
  const { next, canCancel, ...rest } = order;
  void next;
  void canCancel;
  return {
    ...rest,
    buyerName: nameFor(role)(order.buyerName),
    phone: shown(role)(order.phone),
    // Support only looks: the area, not the exact address or map point.
    ...(role === "support" ? { address: null, lat: null, lng: null } : {}),
    shop: {
      id: row.shopId,
      name: row.shopName,
      code: row.shopCode,
      status: row.shopStatus,
      type: row.shopType,
    },
    buyerId: row.buyerId,
    blockedEverywhere: await blockedNow(row.buyerId, row.buyerPhone),
  };
}

/**
 * Whether this person can't order anywhere right now: exactly the rule placeOrder uses
 * (assertNotBlocked in orders.ts) — a platform row for the account or for its current phone.
 */
async function blockedNow(userId: number, phone: string | null, conn: Conn = db) {
  const [hit] = await conn
    .select({ id: buyerBlocks.id })
    .from(buyerBlocks)
    .where(
      and(
        isNull(buyerBlocks.shopId),
        or(eq(buyerBlocks.userId, userId), phone ? eq(buyerBlocks.phone, phone) : undefined),
      ),
    )
    .limit(1);
  return Boolean(hit);
}

// ── Buyers ───────────────────────────────────────────────────

/** The start of today and of this month in Addis Ababa, as the dashboard counts them (admin-shops.ts). */
const JOINED_SINCE = {
  today: sql`(date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`,
  month: sql`(date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`,
} as const;
export type Joined = keyof typeof JOINED_SINCE;
export const isJoined = (v: unknown): v is Joined => v === "today" || v === "month";

/**
 * People who ordered at least once, last order first. With `joined`, everyone who joined today or
 * this month instead (the dashboard's "New people"), newest first, ordered or not.
 * Lists always show numbers in part; the full number is on the buyer page (not for support).
 */
export async function listBuyers(q: string, role: PlatformRole, joined?: Joined) {
  const words = q.trim().slice(0, 60);
  const phone = normalizeEtPhone(words);
  const search = !words
    ? undefined
    : phone && role === "support"
      ? sql`false`
      : phone
        ? or(
            eq(users.phone, phone),
            sql`exists (select 1 from ${orders} where ${orders.buyerId} = ${users.id} and ${orders.phone} = ${phone})`,
          )
        : role === "super_admin"
          ? or(
              ilike(users.firstName, like(words)),
              ilike(users.lastName, like(words)),
              ilike(users.username, like(words.replace(/^@/, ""))),
            )
          : // Other staff see "Hana T." only, so they search by the first word of the name alone.
            ilike(firstWord(users.firstName), like(words));
  // Newest buyers first by the saved last-order time, so only one page of people is counted.
  const rows = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      username: users.username,
      phone: users.phone,
      orders: num(sql`(select count(*) from ${orders} where ${orders.buyerId} = ${users.id})`),
      shops: num(
        sql`(select count(distinct ${orders.shopId}) from ${orders} where ${orders.buyerId} = ${users.id})`,
      ),
      lastOrderAt: sql<Date | null>`${users.lastOrderAt}`.mapWith((v) => (v === null ? null : new Date(v))),
      joinedAt: users.createdAt,
      // Table names written out: a bare select-list sql`` leaves columns unqualified when the query
      // has no join, and "phone = phone" then matched every buyer once any phone was blocked.
      blocked: sql<boolean>`exists (select 1 from "buyer_blocks" b where b.shop_id is null and (b.user_id = "users"."id" or ("users"."phone" is not null and b.phone = "users"."phone")))`,
    })
    .from(users)
    .where(
      and(joined ? sql`${users.createdAt} >= ${JOINED_SINCE[joined]}` : isNotNull(users.lastOrderAt), search),
    )
    .orderBy(
      ...(joined ? [desc(users.createdAt), desc(users.id)] : [desc(users.lastOrderAt), desc(users.id)]),
    )
    .limit(PAGE);
  return { buyers: rows.map((b) => personFor(role)({ ...b, phone: b.phone ? maskPhone(b.phone) : null })) };
}

type Conn = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function phonesOf(userId: number, conn: Conn = db) {
  const [u] = await conn.select().from(users).where(eq(users.id, userId));
  if (!u) throw new ApiError(404, "not_found", "Buyer not found.");
  const used = await conn
    .selectDistinct({ phone: orders.phone })
    .from(orders)
    .where(eq(orders.buyerId, userId));
  const phones = [...new Set([u.phone, ...used.map((r) => r.phone)].filter((p): p is string => Boolean(p)))];
  return { user: u, phones };
}

export async function buyerDetail(userId: number, role: PlatformRole) {
  const { user, phones } = await phonesOf(userId);
  const show = shown(role);
  const [n] = await db
    .select({
      all: num(sql`count(*)`),
      delivered: num(sql`count(*) filter (where ${orders.status} = 'delivered')`),
      cancelled: num(sql`count(*) filter (where ${orders.status} = 'cancelled')`),
      refused: num(
        sql`count(*) filter (where ${orders.status} = 'cancelled' and ${inArray(orders.cancelReason, [...REFUSALS])})`,
      ),
      // Refusals where the buyer had said they got the order: the two sides disagree.
      disputed: num(
        sql`count(*) filter (where ${orders.status} = 'cancelled' and ${inArray(orders.cancelReason, [...REFUSALS])} and ${orders.buyerReceivedAt} is not null)`,
      ),
      spentSantim: num(
        sql`coalesce(sum(${orders.totalSantim}) filter (where ${orders.status} = 'delivered'), 0)`,
      ),
      shops: num(sql`count(distinct ${orders.shopId})`),
    })
    .from(orders)
    .where(eq(orders.buyerId, userId));
  const recent = await db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      totalSantim: orders.totalSantim,
      createdAt: orders.createdAt,
      shopName: shops.name,
    })
    .from(orders)
    .innerJoin(shops, eq(shops.id, orders.shopId))
    .where(eq(orders.buyerId, userId))
    .orderBy(desc(orders.id))
    .limit(20);
  const blocks = await db
    .select({
      id: buyerBlocks.id,
      shopId: buyerBlocks.shopId,
      shopName: shops.name,
      phone: buyerBlocks.phone,
      userId: buyerBlocks.userId,
      reason: buyerBlocks.reason,
      createdAt: buyerBlocks.createdAt,
    })
    .from(buyerBlocks)
    .leftJoin(shops, eq(shops.id, buyerBlocks.shopId))
    .where(or(eq(buyerBlocks.userId, userId), phones.length ? inArray(buyerBlocks.phone, phones) : undefined))
    .orderBy(asc(buyerBlocks.id));
  const person = personFor(role)({
    firstName: user.firstName,
    lastName: user.lastName,
    username: user.username,
  });
  return {
    id: user.id,
    ...person,
    phone: show(user.phone),
    phoneVerified: Boolean(user.phoneVerifiedAt),
    otherPhones: phones.filter((p) => p !== user.phone).map((p) => show(p)!),
    joinedAt: user.createdAt,
    numbers: n!,
    recentOrders: recent,
    blocks: blocks.map((b) => ({
      id: b.id,
      everywhere: b.shopId === null,
      shopName: b.shopName,
      phone: show(b.phone),
      account: b.userId === userId && b.phone === user.phone,
      reason: b.reason,
      createdAt: b.createdAt,
    })),
    // Can't order anywhere now (the same rule as placeOrder).
    blockedEverywhere: await blockedNow(user.id, user.phone),
    // Blocked by "Block on all shops" for this person, so "Remove the block" applies.
    blockedByUs: blocks.some((b) => b.shopId === null && b.userId === userId),
    // A number from an older order is on the blocked list (a warning only).
    oldNumberBlocked: blocks.some((b) => b.shopId === null && b.userId !== userId && b.phone !== user.phone),
    canChange: role === "super_admin",
  };
}

// ── Blocking on all shops (super admin only) ─────────────────

/** Every change to platform blocks takes this lock, so two staff can't make doubles. */
const lockBlocks = (tx: Conn) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:platform-block'))`);

function cleanNote(note: string) {
  const clean = note.replace(/\s+/g, " ").trim();
  if (clean.length < 5) throw new ApiError(422, "validation_failed", "Write the reason in a few words.");
  return clean.slice(0, 300);
}

/** Blocks the account and every phone number it has used, on every shop. */
export async function blockBuyer(userId: number, actorId: number, note: string) {
  const clean = cleanNote(note);
  if (userId === actorId) throw new ApiError(409, "conflict", "You can't block yourself.");
  await db.transaction(async (tx) => {
    await lockBlocks(tx);
    const { user, phones } = await phonesOf(userId, tx);
    // Every row made here carries this person's id (plus one number each), so "Remove the
    // block" takes back exactly these rows and never another person's or a number blocked on
    // its own on the Blocked numbers page.
    const mine = await tx
      .select({ phone: buyerBlocks.phone })
      .from(buyerBlocks)
      .where(and(isNull(buyerBlocks.shopId), eq(buyerBlocks.userId, userId)));
    if (mine.length > 0) throw new ApiError(409, "conflict", "This buyer is already blocked on all shops.");
    const rows: (typeof buyerBlocks.$inferInsert)[] = [
      { shopId: null, userId, phone: user.phone, reason: "platform", createdBy: actorId },
      ...phones
        .filter((p) => p !== user.phone)
        .map((p) => ({ shopId: null, userId, phone: p, reason: "platform", createdBy: actorId })),
    ];
    await tx.insert(buyerBlocks).values(rows);
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.block",
      target: `user:${userId}`,
      data: { note: clean, phones: phones.length },
    });
  });
}

/**
 * Removes the blocks "Block on all shops" made for this person. A shop's own blocks stay, and so
 * does a number blocked on its own on the Blocked numbers page.
 */
export async function unblockBuyer(userId: number, actorId: number) {
  await db.transaction(async (tx) => {
    await lockBlocks(tx);
    await phonesOf(userId, tx); // 404 for an unknown person
    const gone = await tx
      .delete(buyerBlocks)
      .where(and(isNull(buyerBlocks.shopId), eq(buyerBlocks.userId, userId)))
      .returning({ id: buyerBlocks.id });
    if (gone.length === 0) throw new ApiError(409, "conflict", "This buyer isn't blocked on all shops.");
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.unblock",
      target: `user:${userId}`,
      data: { removed: gone.length },
    });
  });
}

/** Blocks one phone number on every shop, even if nobody has ordered with it yet. */
export async function blockPhone(raw: string, actorId: number, note: string) {
  const phone = normalizeEtPhone(raw);
  if (!phone)
    throw new ApiError(422, "validation_failed", "Enter an Ethiopian mobile number, like 0911 234 567.");
  const clean = cleanNote(note);
  await db.transaction(async (tx) => {
    await lockBlocks(tx);
    // Only a number blocked on its own counts here: a number that is blocked because its
    // person is blocked gets its own row too, so it stays blocked if that person is unblocked.
    const [hit] = await tx
      .select({ id: buyerBlocks.id })
      .from(buyerBlocks)
      .where(and(isNull(buyerBlocks.shopId), isNull(buyerBlocks.userId), eq(buyerBlocks.phone, phone)))
      .limit(1);
    if (hit) throw new ApiError(409, "conflict", "This number is already on the list.");
    await tx.insert(buyerBlocks).values({ shopId: null, phone, reason: "platform", createdBy: actorId });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.block",
      target: `phone:${phone}`,
      data: { note: clean },
    });
  });
}

export async function listBlocks(role: PlatformRole) {
  const rows = await db
    .select({
      id: buyerBlocks.id,
      phone: buyerBlocks.phone,
      userId: buyerBlocks.userId,
      firstName: users.firstName,
      lastName: users.lastName,
      createdAt: buyerBlocks.createdAt,
    })
    .from(buyerBlocks)
    .leftJoin(users, eq(users.id, buyerBlocks.userId))
    .where(isNull(buyerBlocks.shopId))
    .orderBy(desc(buyerBlocks.id))
    .limit(200);
  // The super admin manages this list and needs the numbers; everyone else sees them in part.
  const show = (p: string | null) => (p ? (role === "super_admin" ? p : maskPhone(p)) : null);
  return {
    blocks: rows.map((b) =>
      role === "super_admin"
        ? { ...b, phone: show(b.phone) }
        : {
            ...b,
            firstName: b.firstName === null ? null : shortName(b.firstName, b.lastName),
            lastName: null,
            phone: show(b.phone),
          },
    ),
    canChange: role === "super_admin",
  };
}

/** Removes one block row: a platform block, or a shop's own block (made after refused orders). */
export async function removeBlock(id: number, actorId: number) {
  await db.transaction(async (tx) => {
    await lockBlocks(tx);
    const gone = await tx
      .delete(buyerBlocks)
      .where(eq(buyerBlocks.id, id))
      .returning({ userId: buyerBlocks.userId, shopId: buyerBlocks.shopId });
    if (gone.length === 0) throw new ApiError(404, "not_found", "Block not found.");
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.unblock",
      target: `block:${id}`,
      data: { userId: gone[0]!.userId, shopId: gone[0]!.shopId },
    });
  });
}
