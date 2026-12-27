import { adminShopBilling } from "./billing";
import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
  applications,
  auditLog,
  orders,
  platformStaff,
  products,
  shopCodes,
  shopMembers,
  shops,
  users,
  type PlatformRole,
} from "../db/schema";
import { inShop, trustedShopId } from "../db/scope";
import { env, shortLinkBase } from "../env";
import { ApiError } from "../lib/errors";
import { manageLink, shortShopLink } from "../lib/start-param";
import { both, type Both } from "../lib/say";
import { maskPhone } from "../lib/text";
import { queueMessage } from "./queue";
import { closePendingVerify, dropBadge } from "./verify";
import { mediaUrl } from "./storage";

/**
 * Your super admin (plan section 4.3, step 3d): the dashboard, every shop, and pausing,
 * closing or reopening a shop. Support staff look only, and see phone numbers in part.
 */

export const ALL_STAFF: PlatformRole[] = ["super_admin", "reviewer", "support"];

/** Start of today and of this month in Addis Ababa, where every count is made. */
const TODAY = sql`(date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;
const MONTH = sql`(date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;

const num = (s: ReturnType<typeof sql>) => sql<number>`${s}`.mapWith(Number);

export async function dashboard() {
  const [o] = await db
    .select({
      ordersToday: num(sql`count(*) filter (where ${orders.createdAt} >= ${TODAY})`),
      ordersMonth: num(sql`count(*) filter (where ${orders.createdAt} >= ${MONTH})`),
      // Sales = cash for delivered orders, counted on the day they were delivered.
      salesToday: num(
        sql`coalesce(sum(${orders.totalSantim}) filter (where ${orders.deliveredAt} >= ${TODAY}), 0)`,
      ),
      salesMonth: num(
        sql`coalesce(sum(${orders.totalSantim}) filter (where ${orders.deliveredAt} >= ${MONTH}), 0)`,
      ),
      waiting: num(sql`count(*) filter (where ${orders.status} = 'new')`),
    })
    .from(orders)
    // Only this month's orders and the ones still waiting are read, not every order ever made.
    .where(
      sql`${orders.createdAt} >= ${MONTH} or (${orders.status} = 'delivered' and ${orders.deliveredAt} >= ${MONTH}) or ${orders.status} = 'new'`,
    );
  const [u] = await db
    .select({
      today: num(sql`count(*) filter (where ${users.createdAt} >= ${TODAY})`),
      month: num(sql`count(*) filter (where ${users.createdAt} >= ${MONTH})`),
    })
    .from(users)
    .where(sql`${users.createdAt} >= ${MONTH}`);
  const [s] = await db
    .select({
      setup: num(sql`count(*) filter (where ${shops.status} = 'setup')`),
      open: num(sql`count(*) filter (where ${shops.status} = 'open')`),
      paused: num(sql`count(*) filter (where ${shops.status} = 'paused')`),
      closed: num(sql`count(*) filter (where ${shops.status} = 'closed')`),
    })
    .from(shops)
    // Deleted shops (records only) aren't counted or listed.
    .where(isNull(shops.deletedAt));
  const [r] = await db
    .select({
      new: num(sql`count(*) filter (where ${applications.status} = 'submitted')`),
      asked: num(sql`count(*) filter (where ${applications.status} = 'needs_info')`),
    })
    .from(applications);
  return {
    today: { orders: o!.ordersToday, salesSantim: o!.salesToday, newPeople: u!.today },
    month: { orders: o!.ordersMonth, salesSantim: o!.salesMonth, newPeople: u!.month },
    ordersWaiting: o!.waiting,
    shops: s!,
    requests: r!,
  };
}

export type ShopFilter = "all" | "setup" | "open" | "paused" | "closed";

export async function listShops(filter: ShopFilter, q: string) {
  const words = q
    .trim()
    .slice(0, 60)
    .replace(/[\\%_]/g, (c) => `\\${c}`);
  const rows = await db
    .select({
      id: shops.id,
      code: shops.code,
      name: shops.name,
      type: shops.type,
      city: shops.city,
      area: shops.area,
      status: shops.status,
      statusBy: shops.statusBy,
      accentColor: shops.accentColor,
      logo: shops.logoUrl,
      createdAt: shops.createdAt,
      ordersMonth: num(
        sql`(select count(*) from ${orders} where ${orders.shopId} = ${shops.id} and ${orders.createdAt} >= ${MONTH})`,
      ),
    })
    .from(shops)
    .where(
      and(
        isNull(shops.deletedAt),
        filter === "all" ? undefined : eq(shops.status, filter),
        words
          ? or(
              ilike(shops.name, `%${words}%`),
              // Old links too: a buyer may quote the link the shop had before.
              sql`exists (select 1 from ${shopCodes} where ${shopCodes.shopId} = ${shops.id} and ${shopCodes.code} ilike ${`%${words}%`})`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(shops.createdAt), desc(shops.id))
    .limit(100);
  return { shops: rows.map(({ logo, ...r }) => ({ ...r, logoUrl: mediaUrl(logo) })) };
}

async function shopRow(id: number) {
  const [shop] = await db.select().from(shops).where(eq(shops.id, id));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  return shop;
}

export async function shopDetail(id: number, role: PlatformRole) {
  const shop = await shopRow(id);
  const shopId = trustedShopId(shop.id);
  const showPhone = (p: string | null) => (p ? (role === "support" ? maskPhone(p) : p) : null);

  const team = await db
    .select({
      userId: shopMembers.userId,
      role: shopMembers.role,
      firstName: users.firstName,
      lastName: users.lastName,
      username: users.username,
      phone: users.phone,
    })
    .from(shopMembers)
    .innerJoin(users, eq(users.id, shopMembers.userId))
    .where(inShop(shopMembers.shopId, shopId))
    .orderBy(shopMembers.createdAt);
  const owner = team.find((m) => m.role === "owner") ?? null;

  const [p] = await db
    .select({
      total: num(sql`count(*)`),
      active: num(sql`count(*) filter (where ${products.status} = 'active')`),
    })
    .from(products)
    // Products the shop deleted are kept only for past orders: not counted here.
    .where(inShop(products.shopId, shopId, isNull(products.deletedAt)));
  const [o] = await db
    .select({
      all: num(sql`count(*)`),
      waiting: num(sql`count(*) filter (where ${orders.status} = 'new')`),
      inProgress: num(
        sql`count(*) filter (where ${orders.status} in ('confirmed', 'out_for_delivery', 'ready_for_pickup'))`,
      ),
      deliveredMonth: num(sql`count(*) filter (where ${orders.deliveredAt} >= ${MONTH})`),
      salesMonth: num(
        sql`coalesce(sum(${orders.totalSantim}) filter (where ${orders.deliveredAt} >= ${MONTH}), 0)`,
      ),
      cancelledMonth: num(sql`count(*) filter (where ${orders.cancelledAt} >= ${MONTH})`),
    })
    .from(orders)
    .where(inShop(orders.shopId, shopId));
  const recent = await db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      totalSantim: orders.totalSantim,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(inShop(orders.shopId, shopId))
    .orderBy(desc(orders.createdAt))
    .limit(5);
  const history = await db
    .select({ action: auditLog.action, createdAt: auditLog.createdAt, actor: users.firstName })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorUserId))
    .where(eq(auditLog.shopId, shop.id))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(10);
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(eq(applications.shopId, shop.id))
    .limit(1);

  return {
    id: shop.id,
    code: shop.code,
    name: shop.name,
    type: shop.type,
    status: shop.status,
    statusBy: shop.statusBy,
    statusNote: shop.statusNote,
    pausedUntil: shop.pausedUntil,
    accentColor: shop.accentColor,
    logoUrl: mediaUrl(shop.logoUrl),
    city: shop.city,
    area: shop.area,
    phone: showPhone(shop.phone),
    link: shop.deletedAt ? null : shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code),
    // Deleted (27 Dec): kept for its orders and payments; nothing can be changed.
    deletedAt: shop.deletedAt,
    createdAt: shop.createdAt,
    openedAt: shop.openedAt,
    // Support can't open requests, so it isn't offered the link.
    requestId: role === "support" ? null : (app?.id ?? null),
    owner: owner && {
      name: [owner.firstName, owner.lastName].filter(Boolean).join(" "),
      username: owner.username,
      phone: showPhone(owner.phone),
    },
    teamSize: team.length,
    products: p!,
    orders: o!,
    recentOrders: recent,
    history,
    canChange: role === "super_admin" && !shop.deletedAt,
    canDelete: role === "super_admin" && !shop.deletedAt,
    billing: await adminShopBilling(shop),
    verifiedAt: shop.verifiedAt,
    verifyWarnedAt: shop.verifyWarnedAt,
    canRemoveBadge: (role === "super_admin" || role === "reviewer") && !shop.deletedAt,
  };
}

export type StatusAction = "pause" | "close" | "reopen";

const NEXT: Record<
  StatusAction,
  (s: typeof shops.$inferSelect) => "paused" | "closed" | "open" | "setup" | null
> = {
  pause: (s) => (s.status === "open" ? "paused" : null),
  close: (s) => (s.status === "closed" ? null : "closed"),
  // Yene Store reopens only what it paused or closed itself; a shop never opened goes back to setup.
  reopen: (s) =>
    (s.status === "paused" || s.status === "closed") && s.statusBy === "platform"
      ? s.openedAt
        ? "open"
        : "setup"
      : null,
};

const OWNER_TEXT: Record<StatusAction, (name: string, note: string | null) => Both> = {
  pause: (n, note) =>
    both(
      `Yene Store has paused ${n} for now. Buyers see it as closed and can't order.` +
        (note ? `\n\nReason: ${note}` : "") +
        `\n\nYou can still see and finish your open orders. For questions, open ☰ → Help in the app.`,
      `የኔ ስቶር ሱቅዎን ${n} ለጊዜው አቁሞታል። ገዢዎች እንደተዘጋ ያዩታል፤ ማዘዝም አይችሉም።` +
        (note ? `\n\nምክንያት፦ ${note}` : "") +
        `\n\nክፍት ትዕዛዞችዎን አሁንም ማየትና መጨረስ ይችላሉ። ጥያቄ ካለዎት በመተግበሪያው ውስጥ ☰ → እገዛ ይክፈቱ።`,
    ),
  close: (n, note) =>
    both(
      `Yene Store has closed ${n}. Buyers can no longer find it.` +
        (note ? `\n\nReason: ${note}` : "") +
        `\n\nYou can still see and finish your open orders. For questions, open ☰ → Help in the app.`,
      `የኔ ስቶር ሱቅዎን ${n} ዘግቶታል። ገዢዎች ከእንግዲህ ሊያገኙት አይችሉም።` +
        (note ? `\n\nምክንያት፦ ${note}` : "") +
        `\n\nክፍት ትዕዛዞችዎን አሁንም ማየትና መጨረስ ይችላሉ። ጥያቄ ካለዎት በመተግበሪያው ውስጥ ☰ → እገዛ ይክፈቱ።`,
    ),
  reopen: (n) => both(`Good news: ${n} is back on Yene Store.`, `መልካም ዜና፦ ${n} በየኔ ስቶር ላይ ተመልሷል።`),
};
const OWNER_PAUSE_KEPT = (n: string) =>
  both(
    `Yene Store has lifted its closure of ${n}. The shop stays paused, as you set it, until you open it again.`,
    `የኔ ስቶር በ${n} ላይ ያደረገውን መዘጋት አንስቷል። እርስዎ እንዳስቀመጡት፣ እንደገና እስኪከፍቱት ድረስ ሱቁ ለጊዜው ዝግ ሆኖ ይቆያል።`,
  );

/** What the owner had set before Yene Store closed the shop, kept in the close record. */
type OwnerPause = { note: string | null; until: string | null };

export async function setShopStatus(id: number, actorId: number, action: StatusAction, note: string | null) {
  const clean = note?.trim().replace(/\s+/g, " ").slice(0, 300) || null;
  if ((action === "pause" || action === "close") && (!clean || clean.length < 5))
    throw new ApiError(422, "validation_failed", "Write a short reason for the owner.", { note: "Needed" });
  await db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, id)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    if (shop.deletedAt) throw new ApiError(409, "conflict", "This shop was deleted.");
    let next = NEXT[action](shop);
    if (!next) throw new ApiError(409, "conflict", "The shop changed. Open it again.");
    if (action === "reopen") {
      const [owner] = await tx
        .select({ id: shopMembers.userId })
        .from(shopMembers)
        .where(and(eq(shopMembers.shopId, shop.id), eq(shopMembers.role, "owner")))
        .limit(1);
      if (!owner)
        throw new ApiError(409, "conflict", "This shop has no owner any more (they deleted their account).");
    }

    // Closing a shop its owner had paused remembers that pause, and reopening gives it back:
    // Yene Store never undoes an owner's own pause (plan section 4.3).
    const ownerPause: OwnerPause | null =
      action === "close" && shop.status === "paused" && shop.statusBy === "owner"
        ? { note: shop.statusNote, until: shop.pausedUntil?.toISOString() ?? null }
        : null;
    let restore: OwnerPause | null = null;
    if (action === "reopen" && shop.status === "closed") {
      const [last] = await tx
        .select({ data: auditLog.data })
        .from(auditLog)
        .where(and(eq(auditLog.shopId, shop.id), eq(auditLog.action, "platform.shop_close")))
        .orderBy(desc(auditLog.id))
        .limit(1);
      restore = (last?.data?.ownerPause as OwnerPause | undefined) ?? null;
      // An owner's pause whose end date has passed is over: the shop simply reopens.
      if (restore?.until && new Date(restore.until).getTime() <= Date.now()) restore = null;
      if (restore) next = "paused";
    }

    await tx
      .update(shops)
      .set(
        restore
          ? {
              status: "paused",
              statusBy: "owner",
              statusNote: restore.note,
              pausedUntil: restore.until ? new Date(restore.until) : null,
              updatedAt: sql`now()`,
            }
          : {
              status: next,
              statusBy: action === "reopen" ? null : "platform",
              statusNote: action === "reopen" ? null : clean,
              pausedUntil: null,
              updatedAt: sql`now()`,
            },
      )
      .where(eq(shops.id, id));
    // A Yene Store pause or close takes the verified badge away at once (decided 26 Dec).
    if (action === "pause" || action === "close") {
      await dropBadge(tx, shop, { by: "pause", actorId, closed: action === "close" });
      await closePendingVerify(tx, shop, action === "close");
    }
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: actorId,
      action: `platform.shop_${action}`,
      data: {
        from: shop.status,
        to: next,
        note: clean,
        ...(ownerPause ? { ownerPause } : {}),
        ...(restore ? { ownerPauseKept: true } : {}),
      },
    });
    const owners = await tx
      .select({ userId: shopMembers.userId })
      .from(shopMembers)
      .where(inShop(shopMembers.shopId, trustedShopId(shop.id), eq(shopMembers.role, "owner")));
    const stamp = Date.now();
    for (const o of owners)
      await queueMessage(tx, {
        chatId: o.userId,
        dedupeKey: `shop${shop.id}:${action}:${stamp}:${o.userId}`,
        text: restore ? OWNER_PAUSE_KEPT(shop.name) : OWNER_TEXT[action](shop.name, clean),
        buttons: [
          [{ text: both("Open my shop", "ሱቄን ክፈት"), url: manageLink(env.TELEGRAM_BOT_USERNAME, shop.code) }],
        ],
      });
  });
  return id;
}

/** The person's platform role, or null. Looked up on every request. */
export async function platformRoleOf(userId: number): Promise<PlatformRole | null> {
  const [row] = await db
    .select({ role: platformStaff.role })
    .from(platformStaff)
    .where(eq(platformStaff.userId, userId));
  return row?.role ?? null;
}
