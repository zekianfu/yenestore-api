/**
 * Verified badge (decided 26 Dec): free and earned only. A shop applies once every rule is met,
 * Yene Store staff approve or decline, and a monthly check warns a shop that slips below the
 * rating or reliability rules and removes the badge if it is still below a month later. A
 * Yene Store pause or close, or a staff removal, takes it away at once.
 */
import { and, asc, count, desc, eq, notInArray, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { refuseOwnShop } from "./own-shop";
import { trustedShopId, type ShopId } from "../db/scope";
import { auditLog, platformSettings, reports, shopMembers, shops, users, verifyRequests } from "../db/schema";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { both, dayBoth, type Say } from "../lib/say";
import { manageVerifyLink, shopLink } from "../lib/start-param";
import { queueMessage } from "./queue";
import { requireMember, type Shop } from "./shops";
import { mediaUrl } from "./storage";
import { isOn, requireOn } from "./switches";

// ── Rules ─────────────────────────────────────────────────────

export interface VerifyRules {
  days: number;
  delivered: number;
  buyers: number;
  /** Lowest average rating, in tenths of a star (43 = 4.3 ★). */
  ratingTenths: number;
  reviews: number;
  /** Shop cancels must stay under this percent of orders (last 90 days). */
  cancelPct: number;
  /** At most this many disputes about refused orders (last 90 days). */
  disputes: number;
}

export const VERIFY_DEFAULTS: VerifyRules = {
  days: 60,
  delivered: 50,
  buyers: 30,
  ratingTenths: 43,
  reviews: 20,
  cancelPct: 10,
  disputes: 2,
};

const LIMITS: Record<keyof VerifyRules, [number, number]> = {
  days: [1, 365],
  delivered: [1, 100_000],
  buyers: [1, 100_000],
  ratingTenths: [10, 50],
  reviews: [1, 100_000],
  cancelPct: [1, 100],
  disputes: [0, 1000],
};

const KEY = "verify";
/** After a decline, a shop can apply again this many days later. */
export const REAPPLY_DAYS = 30;
/** Reasons a shop cancels that count against it: out of stock, "other", and never confirming. */
const SHOP_CANCELS = ["out_of_stock", "other", "not_confirmed"];

export async function getVerifyRules(conn: Conn = db): Promise<VerifyRules> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  const saved = (row?.value ?? {}) as Partial<Record<keyof VerifyRules, unknown>>;
  const out = { ...VERIFY_DEFAULTS };
  for (const k of Object.keys(LIMITS) as (keyof VerifyRules)[]) {
    const v = saved[k];
    const [lo, hi] = LIMITS[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi) out[k] = v;
  }
  return out;
}

export async function setVerifyRules(actorId: number, patch: Partial<VerifyRules>) {
  for (const [k, v] of Object.entries(patch) as [keyof VerifyRules, number | undefined][]) {
    if (v === undefined) continue;
    const [lo, hi] = LIMITS[k];
    if (!Number.isInteger(v) || v < lo || v > hi)
      throw new ApiError(422, "validation_failed", `Use a number from ${lo} to ${hi}.`, {
        [k]: "Out of range",
      });
  }
  return db.transaction(async (tx) => {
    // The saved row is locked while it is read and changed, so two super admins saving different
    // numbers at once each keep their change.
    // The row is made first if it doesn't exist yet, so even the very first save has a row to lock.
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: {}, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    await tx.execute(
      sql`select 1 from ${platformSettings} where ${platformSettings.key} = ${KEY} for update`,
    );
    const next = { ...(await getVerifyRules(tx)) };
    for (const [k, v] of Object.entries(patch) as [keyof VerifyRules, number | undefined][]) {
      if (v !== undefined) next[k] = v;
    }
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: next, updatedBy: actorId })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: next, updatedBy: actorId, updatedAt: new Date() },
      });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.verify_rules",
      target: "setting:verify",
      data: { ...next },
    });
    return next;
  });
}

// ── A shop's numbers ──────────────────────────────────────────

export type RuleKey =
  "days" | "delivered" | "buyers" | "rating" | "cancels" | "disputes" | "pause" | "licence";

export interface RuleResult {
  key: RuleKey;
  met: boolean;
  /** The shop's number (days, orders, buyers, average rating, percent, disputes). */
  value: number | null;
  /** What it needs (for rating: the lowest average). */
  target: number | null;
  /** Rating: how many reviews it has, and needs. */
  count?: number;
  needCount?: number;
  /** Licence: what the shop signed up with. */
  proof?: "licence" | "id" | null;
}

export interface Progress {
  rules: RuleResult[];
  done: number;
  allMet: boolean;
}

/** The rules a verified shop must keep each month (decided 26 Dec: rating and reliability). */
const KEPT: RuleKey[] = ["rating", "cancels", "disputes"];

export async function progressOf(
  shop: Shop,
  rules: VerifyRules,
  conn: Conn = db,
  now = new Date(),
): Promise<Progress> {
  const id = shop.id;
  const since = sql`${now.toISOString()}::timestamptz - interval '90 days'`;
  // Orders the shop's own team placed (people on it now, or ever: the record keeps who joined and
  // who was removed) don't count, so an owner and staff can't pad sales, buyers or the cancel share.
  // The team is listed once (one small set per shop) and each order checked against it.
  const [f] = await conn.execute<{
    delivered: number;
    buyers: number;
    recent: number;
    shop_cancels: number;
    disputes: number;
    paused: boolean;
    proof: "licence" | "id" | null;
  }>(sql`
    with team as (
      select user_id as id from shop_members where shop_id = ${id}
      union
      select actor_user_id from audit_log
        where shop_id = ${id} and action = 'team.join' and actor_user_id is not null
      union
      select substring(target from 6)::bigint from audit_log
        where shop_id = ${id} and action = 'team.remove' and target ~ '^user:[0-9]{1,18}$'
    ),
    own as (
      select o.status, o.created_at, o.cancel_reason, o.buyer_id from orders o
      where o.shop_id = ${id} and o.buyer_id not in (select id from team)
    )
    select
      (select count(*)::int from own where status = 'delivered') as delivered,
      (select count(distinct buyer_id)::int from own where status = 'delivered') as buyers,
      (select count(*)::int from own where created_at > ${since}) as recent,
      (select count(*)::int from own where created_at > ${since}
         and status = 'cancelled' and cancel_reason in (${sql.join(
           SHOP_CANCELS.map((r) => sql`${r}`),
           sql`, `,
         )})) as shop_cancels,
      (select count(*)::int from orders where shop_id = ${id} and status = 'cancelled'
         and cancelled_at > ${since} and cancel_reason in ('buyer_refused', 'no_answer')
         and buyer_received_at is not null) as disputes,
      exists (select 1 from audit_log where shop_id = ${id} and created_at > ${since}
         and action in ('platform.shop_pause', 'platform.shop_close')) as paused,
      (select proof from applications where shop_id = ${id} and status = 'approved'
         order by id desc limit 1) as proof`);
  const r = f!;
  const days = shop.openedAt ? Math.floor((now.getTime() - shop.openedAt.getTime()) / 86_400_000) : 0;
  // Shown rounded down to one decimal, so 4.25 shows 4.2 (and fails 4.3) and 9.6% shows 9.6%.
  const avg = shop.ratingCount ? Math.floor((shop.ratingTotal * 10) / shop.ratingCount) / 10 : null;
  const pct = r.recent ? Math.floor((r.shop_cancels * 1000) / r.recent) / 10 : 0;
  const pausedNow = shop.status === "paused" && shop.statusBy === "platform";
  const list: RuleResult[] = [
    { key: "days", met: days >= rules.days, value: days, target: rules.days },
    { key: "delivered", met: r.delivered >= rules.delivered, value: r.delivered, target: rules.delivered },
    { key: "buyers", met: r.buyers >= rules.buyers, value: r.buyers, target: rules.buyers },
    {
      key: "rating",
      // Exact: total stars × 10 against the line × reviews, never the rounded average.
      met:
        shop.ratingCount >= rules.reviews &&
        shop.ratingCount > 0 &&
        shop.ratingTotal * 10 >= rules.ratingTenths * shop.ratingCount,
      value: avg,
      target: rules.ratingTenths / 10,
      count: shop.ratingCount,
      needCount: rules.reviews,
    },
    // Exact share, not the rounded one shown, so 9.6% doesn't pass as "10%" nor fail as it.
    {
      key: "cancels",
      met: r.shop_cancels * 100 < rules.cancelPct * r.recent || r.recent === 0,
      value: pct,
      target: rules.cancelPct,
    },
    { key: "disputes", met: r.disputes <= rules.disputes, value: r.disputes, target: rules.disputes },
    { key: "pause", met: !r.paused && !pausedNow, value: null, target: null },
    { key: "licence", met: r.proof === "licence", value: null, target: null, proof: r.proof },
  ];
  const done = list.filter((x) => x.met).length;
  return { rules: list, done, allMet: done === list.length };
}

// ── Words for the bot ─────────────────────────────────────────

const dateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  // With the year: a date a month or more away can be in the next year, and the Amharic error
  // messages can only write a date that has one.
  year: "numeric",
  timeZone: "Africa/Addis_Ababa",
});
const dayText = (d: Date) => dateFmt.format(d);

/** The first day of the next Addis Ababa month, 09:00 Addis time: when the next monthly check runs. */
export function nextCheck(after: Date): Date {
  const addis = new Date(after.getTime() + 3 * 3_600_000);
  return new Date(Date.UTC(addis.getUTCFullYear(), addis.getUTCMonth() + 1, 1, 6, 0, 0));
}

function slipText(r: RuleResult): string {
  if (r.key === "rating")
    return r.value === null || (r.count ?? 0) < (r.needCount ?? 0)
      ? `only ${r.count ?? 0} reviews, ${r.needCount} needed`
      : `your rating is ${r.value.toFixed(1)} ★, under ${r.target!.toFixed(1)}`;
  if (r.key === "cancels") return `${r.value}% of orders were cancelled by the shop, ${r.target}% or more`;
  if (r.key === "disputes") return `${r.value} disputes about refused orders, more than ${r.target}`;
  return "a rule is no longer met";
}

function slipTextAm(r: RuleResult): string {
  if (r.key === "rating")
    return r.value === null || (r.count ?? 0) < (r.needCount ?? 0)
      ? `${r.count ?? 0} ግምገማዎች ብቻ፣ ${r.needCount} ያስፈልጋሉ`
      : `ደረጃዎ ${r.value.toFixed(1)} ★ ነው፣ ከ${r.target!.toFixed(1)} በታች`;
  if (r.key === "cancels") return `${r.value}% ትዕዛዞች በሱቁ ተሰርዘዋል፣ ${r.target}% ወይም ከዚያ በላይ`;
  if (r.key === "disputes") return `ውድቅ በተደረጉ ትዕዛዞች ላይ ${r.value} ቅሬታዎች፣ ከ${r.target} በላይ`;
  return "አንድ መስፈርት ከእንግዲህ አልተሟላም";
}

async function owners(conn: Conn, shopId: ShopId) {
  return conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(and(eq(shopMembers.shopId, shopId), eq(shopMembers.role, "owner")));
}

async function tellOwners(conn: Conn, shop: Shop, tag: string, text: Say, button: "shop" | "numbers") {
  const stamp = Date.now();
  const url =
    button === "shop"
      ? shopLink(env.TELEGRAM_BOT_USERNAME, shop.code)
      : manageVerifyLink(env.TELEGRAM_BOT_USERNAME, shop.code);
  for (const o of await owners(conn, trustedShopId(shop.id)))
    await queueMessage(conn, {
      chatId: o.userId,
      dedupeKey: `verify${shop.id}:${tag}:${stamp}:${o.userId}`,
      text,
      buttons: [
        [
          {
            text: button === "shop" ? both("Open my shop", "ሱቄን ክፈት") : both("See my numbers", "ቁጥሮቼን እይ"),
            url,
          },
        ],
      ],
    });
}

/**
 * Takes the badge away inside the caller's transaction (staff removal, a Yene Store pause or
 * close, or the monthly check). Does nothing if the shop isn't verified.
 */
export async function dropBadge(
  tx: Tx,
  shop: Shop,
  how:
    | { by: "staff"; actorId: number; note: string }
    | { by: "pause"; actorId: number; closed?: boolean }
    | { by: "monthly"; why: string; whyAm?: string },
) {
  const [row] = await tx
    .update(shops)
    .set({ verifiedAt: null, verifyWarnedAt: null, updatedAt: sql`now()` })
    .where(and(eq(shops.id, shop.id), sql`${shops.verifiedAt} is not null`))
    .returning({ id: shops.id });
  if (!row) return false;
  await tx.insert(auditLog).values({
    shopId: shop.id,
    actorUserId: how.by === "monthly" ? null : how.actorId,
    action: how.by === "monthly" ? "system.verify_remove" : "platform.verify_remove",
    data: {
      by: how.by,
      note:
        how.by === "staff"
          ? how.note
          : how.by === "monthly"
            ? how.why
            : how.closed
              ? "shop closed"
              : "shop paused",
    },
  });
  const again = "You can apply again once every rule is met.";
  const againAm = "ሁሉም መስፈርቶች ሲሟሉ እንደገና ማመልከት ይችላሉ።";
  const text =
    how.by === "staff"
      ? both(
          `Yene Store removed the verified badge from ${shop.name}: ${how.note}\n${again}`,
          `የኔ ስቶር ከ${shop.name} የተረጋገጠ ምልክቱን አንስቷል፦ ${how.note}\n${againAm}`,
        )
      : how.by === "pause"
        ? both(
            `The verified badge was removed from ${shop.name} because Yene Store ${how.closed ? "closed" : "paused"} the shop. ${again}`,
            `የኔ ስቶር ሱቁን ${how.closed ? "ስለዘጋው" : "ለጊዜው ስላቆመው"} የ${shop.name} የተረጋገጠ ምልክት ተነስቷል። ${againAm}`,
          )
        : both(
            `The verified badge was removed from ${shop.name}: ${how.why}. ${again}`,
            `የ${shop.name} የተረጋገጠ ምልክት ተነስቷል፦ ${how.whyAm ?? how.why}። ${againAm}`,
          );
  await tellOwners(tx, shop, "removed", text, "numbers");
  return true;
}

/**
 * A Yene Store pause or close also closes a waiting badge request: it couldn't be approved for
 * 90 days anyway. Closed by the system (no person), so there is no 30-day wait afterwards.
 */
export async function closePendingVerify(tx: Tx, shop: Shop, closed: boolean) {
  const note = closed ? "Yene Store closed the shop." : "Yene Store paused the shop.";
  const [req] = await tx
    .update(verifyRequests)
    .set({ status: "declined", decidedAt: sql`now()`, decidedBy: null, decisionNote: note })
    .where(and(eq(verifyRequests.shopId, shop.id), eq(verifyRequests.status, "pending")))
    .returning({ id: verifyRequests.id });
  if (!req) return false;
  await tx.insert(auditLog).values({
    shopId: shop.id,
    action: "system.verify_decline",
    target: `verify:${req.id}`,
    data: { note },
  });
  await tellOwners(
    tx,
    shop,
    "closed",
    both(
      `Your request for the verified badge for ${shop.name} was closed because Yene Store ${closed ? "closed" : "paused"} the shop. You can apply again once the shop is open and every rule is met.`,
      `የኔ ስቶር ሱቁን ${closed ? "ስለዘጋው" : "ለጊዜው ስላቆመው"} ለ${shop.name} የተረጋገጠ ምልክት ያቀረቡት ጥያቄ ተዘግቷል። ሱቁ ሲከፈትና ሁሉም መስፈርቶች ሲሟሉ እንደገና ማመልከት ይችላሉ።`,
    ),
    "numbers",
  );
  return true;
}

// ── Owner ─────────────────────────────────────────────────────

async function latestRequest(conn: Conn, shopId: number) {
  const [r] = await conn
    .select()
    .from(verifyRequests)
    .where(eq(verifyRequests.shopId, shopId))
    .orderBy(desc(verifyRequests.id))
    .limit(1);
  return r ?? null;
}

const againAt = (decidedAt: Date) => new Date(decidedAt.getTime() + REAPPLY_DAYS * 86_400_000);

export async function ownerVerify(userId: number, code: string) {
  const { shop, role } = await requireMember(userId, code, ["owner", "manager"]);
  const [on, rules, last] = await Promise.all([
    isOn("verified"),
    getVerifyRules(),
    latestRequest(db, shop.id),
  ]);
  const progress = await progressOf(shop, rules);
  const now = Date.now();
  const declined =
    last?.status === "declined" && last.decidedAt
      ? {
          note: last.decisionNote,
          at: last.decidedAt,
          // Closed by the system (shop paused or closed): no 30-day wait.
          againAt: last.decidedBy === null ? last.decidedAt : againAt(last.decidedAt),
        }
      : null;
  const waiting = declined !== null && declined.againAt.getTime() > now;
  const pending = last?.status === "pending" ? { at: last.createdAt } : null;
  const verified = shop.verifiedAt !== null;
  return {
    on,
    isOwner: role === "owner",
    shopStatus: shop.status,
    verifiedAt: shop.verifiedAt,
    warnedAt: shop.verifyWarnedAt,
    keepBy: shop.verifyWarnedAt ? nextCheck(shop.verifyWarnedAt) : null,
    pending,
    declined: verified || pending ? null : declined,
    progress,
    canApply:
      on &&
      role === "owner" &&
      shop.status === "open" &&
      !verified &&
      !pending &&
      !waiting &&
      progress.allMet,
  };
}

export async function applyVerify(userId: number, code: string) {
  await requireOn("verified");
  const { shop } = await requireMember(userId, code, ["owner"]);
  try {
    await db.transaction(async (tx) => {
      const [fresh] = await tx.select().from(shops).where(eq(shops.id, shop.id)).for("update");
      if (!fresh) throw new ApiError(404, "not_found", "Shop not found.");
      if (fresh.verifiedAt) throw new ApiError(409, "conflict", "This shop is already verified.");
      if (fresh.status !== "open")
        throw new ApiError(409, "conflict", "Open the shop before applying for the badge.");
      const last = await latestRequest(tx, fresh.id);
      if (last?.status === "pending")
        throw new ApiError(409, "conflict", "You already applied. We'll message you.");
      if (
        last?.status === "declined" &&
        last.decidedAt &&
        last.decidedBy !== null &&
        againAt(last.decidedAt).getTime() > Date.now()
      )
        throw new ApiError(409, "conflict", `You can apply again from ${dayText(againAt(last.decidedAt))}.`);
      const progress = await progressOf(fresh, await getVerifyRules(tx), tx);
      if (!progress.allMet) throw new ApiError(409, "conflict", "Every rule must be met before you apply.");
      await tx.insert(verifyRequests).values({
        shopId: fresh.id,
        requestedBy: userId,
        numbers: { rules: progress.rules } as Record<string, unknown>,
      });
      await tx
        .insert(auditLog)
        .values({ shopId: fresh.id, actorUserId: userId, action: "shop.verify_apply" });
    });
  } catch (err) {
    if (isUniqueViolation(err, "verify_requests_one_pending"))
      throw new ApiError(409, "conflict", "You already applied. We'll message you.");
    throw err;
  }
  return ownerVerify(userId, code);
}

// ── Staff ─────────────────────────────────────────────────────

export type RequestTab = "pending" | "approved" | "declined";

export async function listVerifyRequests(tab: RequestTab) {
  const rows = await db
    .select({
      id: verifyRequests.id,
      status: verifyRequests.status,
      createdAt: verifyRequests.createdAt,
      decidedAt: verifyRequests.decidedAt,
      shopId: shops.id,
      code: shops.code,
      name: shops.name,
      accentColor: shops.accentColor,
      logoUrl: shops.logoUrl,
    })
    .from(verifyRequests)
    .innerJoin(shops, eq(shops.id, verifyRequests.shopId))
    .where(eq(verifyRequests.status, tab))
    .orderBy(tab === "pending" ? asc(verifyRequests.id) : desc(verifyRequests.id))
    .limit(100);
  return { requests: rows.map((r) => ({ ...r, logoUrl: mediaUrl(r.logoUrl) })) };
}

export async function pendingVerifyCount(): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(verifyRequests)
    .where(eq(verifyRequests.status, "pending"));
  return r?.n ?? 0;
}

const shortName = (u: { firstName: string; lastName: string | null } | undefined) =>
  u ? `${u.firstName}${u.lastName ? ` ${u.lastName.slice(0, 1)}.` : ""}` : null;

export async function getVerifyRequest(id: number) {
  const [row] = await db
    .select({ req: verifyRequests, shop: shops })
    .from(verifyRequests)
    .innerJoin(shops, eq(shops.id, verifyRequests.shopId))
    .where(eq(verifyRequests.id, id));
  if (!row) throw new ApiError(404, "not_found", "Request not found.");
  const { req, shop } = row;
  const [owner] = req.requestedBy
    ? await db
        .select({ firstName: users.firstName, lastName: users.lastName })
        .from(users)
        .where(eq(users.id, req.requestedBy))
    : [];
  const [app] = await db.execute<{ id: number }>(sql`
    select id from applications where shop_id = ${shop.id} and status = 'approved' and proof = 'licence'
      and proof_key is not null order by id desc limit 1`);
  const [rep] = await db
    .select({ n: count() })
    .from(reports)
    .where(and(eq(reports.shopId, shop.id), sql`${reports.createdAt} > now() - interval '90 days'`));
  return {
    id: req.id,
    status: req.status,
    createdAt: req.createdAt,
    decidedAt: req.decidedAt,
    decisionNote: req.decisionNote,
    owner: shortName(owner),
    shop: {
      id: shop.id,
      code: shop.code,
      name: shop.name,
      accentColor: shop.accentColor,
      logoUrl: mediaUrl(shop.logoUrl),
      status: shop.status,
      verifiedAt: shop.verifiedAt,
    },
    now: await progressOf(shop, await getVerifyRules()),
    reports90: rep?.n ?? 0,
    /** The shop request whose licence photo staff can open (/admin/requests/:id/papers/licence). */
    licenceRequestId: app?.id ?? null,
  };
}

async function lockPending(tx: Tx, id: number) {
  // Shop first, then the request: the same order as a staff pause or close (which closes the
  // pending request), so the two never wait on each other.
  const [found] = await tx
    .select({ shopId: verifyRequests.shopId })
    .from(verifyRequests)
    .where(eq(verifyRequests.id, id));
  if (!found) throw new ApiError(404, "not_found", "Request not found.");
  const [shop] = await tx.select().from(shops).where(eq(shops.id, found.shopId)).for("update");
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  const [req] = await tx.select().from(verifyRequests).where(eq(verifyRequests.id, id)).for("update");
  if (!req) throw new ApiError(404, "not_found", "Request not found.");
  if (req.status !== "pending") throw new ApiError(409, "conflict", "This request was already decided.");
  return { req, shop };
}

export async function approveVerify(id: number, actorId: number) {
  // Switched off: nothing new is verified (declining and removing stay possible).
  await requireOn("verified");
  await db.transaction(async (tx) => {
    const { req, shop } = await lockPending(tx, id);
    await refuseOwnShop(
      tx,
      shop.id,
      actorId,
      "Another staff member must decide about the badge for a shop you work or worked for.",
    );
    if (shop.status !== "open") throw new ApiError(409, "conflict", "The shop isn't open now.");
    const progress = await progressOf(shop, await getVerifyRules(tx), tx);
    if (!progress.allMet)
      throw new ApiError(
        409,
        "conflict",
        "This shop no longer meets every rule. Decline it with the reason.",
      );
    await tx
      .update(shops)
      .set({
        verifiedAt: sql`now()`,
        verifyWarnedAt: null,
        verifyCheckedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(shops.id, shop.id));
    await tx
      .update(verifyRequests)
      .set({ status: "approved", decidedAt: sql`now()`, decidedBy: actorId })
      .where(eq(verifyRequests.id, req.id));
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: actorId,
      action: "platform.verify_approve",
      target: `verify:${req.id}`,
    });
    await tellOwners(
      tx,
      shop,
      "approved",
      both(
        `✅ ${shop.name} is now verified. Buyers see the blue seal beside your name.`,
        `✅ ${shop.name} አሁን የተረጋገጠ ነው። ገዢዎች ከስምዎ አጠገብ ሰማያዊውን ማኅተም ያያሉ።`,
      ),
      "shop",
    );
  });
  return getVerifyRequest(id);
}

export async function declineVerify(id: number, actorId: number, note: string) {
  const clean = note.replace(/\s+/g, " ").trim();
  await db.transaction(async (tx) => {
    const { req, shop } = await lockPending(tx, id);
    await refuseOwnShop(
      tx,
      shop.id,
      actorId,
      "Another staff member must decide about the badge for a shop you work or worked for.",
    );
    await tx
      .update(verifyRequests)
      .set({ status: "declined", decidedAt: sql`now()`, decidedBy: actorId, decisionNote: clean })
      .where(eq(verifyRequests.id, req.id));
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: actorId,
      action: "platform.verify_decline",
      target: `verify:${req.id}`,
      data: { note: clean },
    });
    await tellOwners(
      tx,
      shop,
      "declined",
      both(
        `The verified badge for ${shop.name} wasn't approved: ${clean}\nYou can apply again from ${dayText(againAt(new Date()))}.`,
        `ለ${shop.name} የተጠየቀው የተረጋገጠ ምልክት አልጸደቀም፦ ${clean}\nከ${dayBoth(againAt(new Date())).am} ጀምሮ እንደገና ማመልከት ይችላሉ።`,
      ),
      "numbers",
    );
  });
  return getVerifyRequest(id);
}

export async function removeVerify(shopId: number, actorId: number, note: string) {
  const clean = note.replace(/\s+/g, " ").trim();
  await db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    await refuseOwnShop(
      tx,
      shop.id,
      actorId,
      "Another staff member must decide about the badge for a shop you work or worked for.",
    );
    if (!(await dropBadge(tx, shop, { by: "staff", actorId, note: clean })))
      throw new ApiError(409, "conflict", "This shop isn't verified.");
  });
}

// ── Monthly check ─────────────────────────────────────────────

/** Start of the Addis Ababa month that `now` is in. */
const monthStart = (now: Date) =>
  sql`(date_trunc('month', ${now.toISOString()}::timestamptz at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;

/**
 * From 09:00 Addis time on the 1st, each verified shop is checked once that month: below a kept
 * rule for the first time → a warning; still below at the next month's check → the badge goes;
 * back above → the warning is cleared. Shops are locked one at a time (skip locked), so several
 * server copies share the work and a stop part-way leaves the rest for the next run.
 */
export async function verifySweep(stop: () => boolean = () => false, now: Date = new Date()) {
  if (!(await isOn("verified"))) return null;
  const start = monthStart(now);
  const [ready] = await db.execute<{ ok: boolean }>(
    sql`select ${now.toISOString()}::timestamptz >= ${start} + interval '9 hours' as ok`,
  );
  if (!ready?.ok) return null;
  const rules = await getVerifyRules();
  let checked = 0;
  let warned = 0;
  let removed = 0;
  // A shop whose check fails is skipped for this run, so it can't hold up every shop after it.
  const failed: number[] = [];
  for (let i = 0; i < 500 && !stop() && failed.length < 5; i++) {
    let current: number | null = null;
    try {
      const outcome = await db.transaction(async (tx) => {
        const [shop] = await tx
          .select()
          .from(shops)
          .where(
            and(
              sql`${shops.verifiedAt} is not null`,
              sql`(${shops.verifyCheckedAt} is null or ${shops.verifyCheckedAt} < ${start})`,
              failed.length ? notInArray(shops.id, failed) : undefined,
            ),
          )
          .orderBy(asc(shops.id))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!shop) return null;
        current = shop.id;
        const progress = await progressOf(shop, rules, tx, now);
        const slipped = progress.rules.filter((r) => KEPT.includes(r.key) && !r.met);
        let result: "ok" | "warned" | "removed" = "ok";
        if (slipped.length === 0) {
          await tx
            .update(shops)
            .set({ verifyWarnedAt: null, verifyCheckedAt: now })
            .where(eq(shops.id, shop.id));
        } else if (!shop.verifyWarnedAt) {
          await tx
            .update(shops)
            .set({ verifyWarnedAt: now, verifyCheckedAt: now })
            .where(eq(shops.id, shop.id));
          await tx.insert(auditLog).values({
            shopId: shop.id,
            action: "system.verify_warn",
            data: { slipped: slipped.map((r) => r.key) },
          });
          await tellOwners(
            tx,
            shop,
            "warned",
            both(
              `⚠️ Monthly check for ${shop.name}: ${slipped.map(slipText).join("; ")}. Bring it back up by ${dayText(nextCheck(now))} to keep the badge.`,
              `⚠️ የ${shop.name} ወርሃዊ ፍተሻ፦ ${slipped.map(slipTextAm).join("፤ ")}። ምልክቱን ለማቆየት እስከ ${dayBoth(nextCheck(now)).am} ድረስ ያሻሽሉት።`,
            ),
            "numbers",
          );
          result = "warned";
        } else {
          await tx.update(shops).set({ verifyCheckedAt: now }).where(eq(shops.id, shop.id));
          await dropBadge(tx, shop, {
            by: "monthly",
            why: slipped.map(slipText).join("; "),
            whyAm: slipped.map(slipTextAm).join("፤ "),
          });
          result = "removed";
        }
        return result;
      });
      if (outcome === null) break;
      checked++;
      if (outcome === "warned") warned++;
      if (outcome === "removed") removed++;
    } catch (err) {
      log.warn("verify check failed for a shop", { err, shopId: current });
      if (current === null) break;
      failed.push(current);
    }
  }
  return { checked, warned, removed };
}

export type { Shop };
