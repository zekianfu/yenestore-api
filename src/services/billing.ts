/**
 * The paywall (PAYWALL_PLAN.md): an opening fee with the application, then a monthly or yearly
 * plan. Owners pay by Telebirr or bank and send the transaction number and a receipt photo; staff
 * check it and confirm. No money passes through Yene Store's servers.
 *
 * Everything here is off until a super admin switches the paywall on. While it is off no fee or
 * plan is asked for, no shop is paused for billing, and no plan limit applies.
 */
import { and, asc, count, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { confirmTopPlace } from "./deals";
import { onOrWasOnTeam } from "./own-shop";
import {
  auditLog,
  PAID_TOOLS,
  payments,
  platformSettings,
  platformStaff,
  plans,
  shopMembers,
  shops,
  things,
  type PaidTool,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { formatEtb } from "../lib/money";
import { both, dayBoth, etbAm, type Both, type Say } from "../lib/say";
import { adminPaymentLink, manageBillingLink, manageDealsLink, manageLink } from "../lib/start-param";
import { queueMessage } from "./queue";
import { paperExists, receiptBelongsTo } from "./storage";
import { confirmHosting, hostFeeNow, rejectHosting } from "./auctions";
import { depositConfirmed, depositRejected, waitingReturnCount, waitingReturns } from "./deposits";
import { feeConfirmed, feeRejected } from "./things";

// ── Settings ─────────────────────────────────────────────────

export interface PayTo {
  telebirrNumber: string | null;
  telebirrName: string | null;
  bankName: string | null;
  bankAccount: string | null;
  bankAccountName: string | null;
}

export interface BillingSettings {
  enabled: boolean;
  /**
   * When it was FIRST switched on: shops already open then start their free months from here.
   * Kept when it is switched off and on again, so that doesn't hand out a new free trial.
   */
  enabledAt: string | null;
  /** When it was last switched on: every shop gets at least its days of grace from here. */
  resumedAt: string | null;
  openingFeeSantim: number;
  freeMonths: number;
  graceDays: number;
  /** How many followers a shop's messages reach while it has no plan (free months); null = all. */
  freeFollowerReach: number | null;
  /** Posting in the shop's own channels and groups is free for every shop, whatever its plan. */
  channelsFree: boolean;
  /** Tools of the marketplace round that are free for every shop, whatever its plan. */
  freeTools: PaidTool[];
  /** "What people search for" free for every shop, whatever its plan says. */
  searchWordsFree: boolean;
  payTo: PayTo;
}

const KEY = "billing";
const NO_PAY_TO: PayTo = {
  telebirrNumber: null,
  telebirrName: null,
  bankName: null,
  bankAccount: null,
  bankAccountName: null,
};
export const BILLING_DEFAULTS: BillingSettings = {
  enabled: false,
  enabledAt: null,
  resumedAt: null,
  openingFeeSantim: 0,
  freeMonths: 1,
  graceDays: 3,
  freeFollowerReach: null,
  channelsFree: false,
  freeTools: [],
  searchWordsFree: false,
  payTo: NO_PAY_TO,
};
/** The most a follower limit can be: far above any real shop. */
export const MAX_FOLLOWER_REACH = 10_000_000;
const MAX_SANTIM = 100_000_000_00; // 100 million birr: far above any real fee.

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const int = (v: unknown, min: number, max: number, fallback: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : fallback;

function parse(raw: unknown): BillingSettings {
  const v = (raw ?? {}) as Record<string, unknown>;
  const p = (v.payTo ?? {}) as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    enabledAt: typeof v.enabledAt === "string" ? v.enabledAt : null,
    resumedAt: typeof v.resumedAt === "string" ? v.resumedAt : null,
    openingFeeSantim: int(v.openingFeeSantim, 0, MAX_SANTIM, 0),
    freeMonths: int(v.freeMonths, 0, 24, 1),
    graceDays: int(v.graceDays, 0, 30, 3),
    freeFollowerReach:
      Number.isInteger(v.freeFollowerReach) &&
      (v.freeFollowerReach as number) >= 1 &&
      (v.freeFollowerReach as number) <= MAX_FOLLOWER_REACH
        ? (v.freeFollowerReach as number)
        : null,
    channelsFree: v.channelsFree === true,
    freeTools: PAID_TOOLS.filter((t) => Array.isArray(v.freeTools) && v.freeTools.includes(t)),
    searchWordsFree: v.searchWordsFree === true,
    payTo: {
      telebirrNumber: str(p.telebirrNumber, 20),
      telebirrName: str(p.telebirrName, 60),
      bankName: str(p.bankName, 60),
      bankAccount: str(p.bankAccount, 30),
      bankAccountName: str(p.bankAccountName, 60),
    },
  };
}

export async function getBilling(conn: Conn = db): Promise<BillingSettings> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  return parse(row?.value);
}

/** The ways an owner can pay right now (an account counts only when it's complete). */
export function payMethods(s: BillingSettings): Array<"telebirr" | "bank"> {
  const out: Array<"telebirr" | "bank"> = [];
  if (s.payTo.telebirrNumber && s.payTo.telebirrName) out.push("telebirr");
  if (s.payTo.bankName && s.payTo.bankAccount && s.payTo.bankAccountName) out.push("bank");
  return out;
}

export interface BillingPatch {
  enabled?: boolean;
  openingFeeSantim?: number;
  freeMonths?: number;
  graceDays?: number;
  freeFollowerReach?: number | null;
  channelsFree?: boolean;
  freeTools?: PaidTool[];
  searchWordsFree?: boolean;
  payTo?: Partial<Record<keyof PayTo, string | null>>;
}

/** Super admin only (checked by the route). */
export async function setBilling(actorId: number, patch: BillingPatch) {
  return db.transaction(async (tx) => {
    // One change at a time: the row is made if missing, then locked.
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: BILLING_DEFAULTS, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    const [row] = await tx.select().from(platformSettings).where(eq(platformSettings.key, KEY)).for("update");
    const before = parse(row?.value);
    const next: BillingSettings = { ...before, payTo: { ...before.payTo } };
    if (patch.openingFeeSantim !== undefined) {
      if (
        !Number.isInteger(patch.openingFeeSantim) ||
        patch.openingFeeSantim < 0 ||
        patch.openingFeeSantim > MAX_SANTIM
      )
        throw new ApiError(422, "validation_failed", "Check the opening fee.", {
          openingFeeSantim: "Invalid",
        });
      next.openingFeeSantim = patch.openingFeeSantim;
    }
    if (patch.freeMonths !== undefined) {
      if (!Number.isInteger(patch.freeMonths) || patch.freeMonths < 0 || patch.freeMonths > 24)
        throw new ApiError(422, "validation_failed", "Free months: 0 to 24.", { freeMonths: "Invalid" });
      next.freeMonths = patch.freeMonths;
    }
    if (patch.graceDays !== undefined) {
      if (!Number.isInteger(patch.graceDays) || patch.graceDays < 0 || patch.graceDays > 30)
        throw new ApiError(422, "validation_failed", "Days of grace: 0 to 30.", { graceDays: "Invalid" });
      next.graceDays = patch.graceDays;
    }
    if (patch.freeFollowerReach !== undefined) {
      const r = patch.freeFollowerReach;
      if (r !== null && (!Number.isInteger(r) || r < 1 || r > MAX_FOLLOWER_REACH))
        throw new ApiError(422, "validation_failed", "Followers reached: a number, or no limit.", {
          freeFollowerReach: "Invalid",
        });
      next.freeFollowerReach = r;
    }
    if (patch.channelsFree !== undefined) next.channelsFree = patch.channelsFree;
    if (patch.freeTools !== undefined)
      next.freeTools = PAID_TOOLS.filter((t) => patch.freeTools!.includes(t));
    if (patch.searchWordsFree !== undefined) next.searchWordsFree = patch.searchWordsFree;
    if (patch.payTo) {
      const limits: Record<keyof PayTo, number> = {
        telebirrNumber: 20,
        telebirrName: 60,
        bankName: 60,
        bankAccount: 30,
        bankAccountName: 60,
      };
      for (const k of Object.keys(limits) as Array<keyof PayTo>) {
        if (!(k in patch.payTo)) continue;
        const v = patch.payTo[k];
        next.payTo[k] =
          typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, limits[k]) : null;
      }
    }
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (next.enabled) {
      if (payMethods(next).length === 0)
        throw new ApiError(
          422,
          "validation_failed",
          "Add a complete Telebirr or bank account before switching the paywall on.",
          {
            payTo: "Needed",
          },
        );
      const [priced] = await tx
        .select({ n: count() })
        .from(plans)
        .where(and(eq(plans.active, true), sql`${plans.monthlySantim} > 0`));
      if ((priced?.n ?? 0) === 0)
        throw new ApiError(
          422,
          "validation_failed",
          "Give at least one plan a monthly price before switching the paywall on.",
          {
            plans: "Needed",
          },
        );
    }
    // A grace start already pushed into the future (below) is never pulled earlier by a change.
    const priorResume = next.resumedAt ? new Date(next.resumedAt).getTime() : 0;
    if (next.enabled && !before.enabled) {
      const now = new Date().toISOString();
      next.enabledAt ??= now;
      if (Date.now() > priorResume) next.resumedAt = now;
    }
    // Fewer free months or days of grace while it is on: no shop is paused by the change itself
    // before it has had the days of grace it had before, counted from now or from a grace start
    // already promised, whichever is later (with the reminders).
    if (
      before.enabled &&
      next.enabled &&
      (next.freeMonths < before.freeMonths || next.graceDays < before.graceDays)
    ) {
      const keep = Math.max(before.graceDays, next.graceDays) - next.graceDays;
      const from = Math.max(Date.now(), priorResume) + keep * 86_400_000;
      if (from > priorResume) next.resumedAt = new Date(from).toISOString();
    }
    // Off means every shop gets everything: a shop paused for paying opens again at once.
    const reopened =
      before.enabled && !next.enabled
        ? await tx
            .update(shops)
            .set({
              status: "open",
              statusBy: null,
              statusNote: null,
              pausedUntil: null,
              updatedAt: sql`now()`,
            })
            .where(and(eq(shops.status, "paused"), eq(shops.statusBy, "billing")))
            .returning({ id: shops.id, name: shops.name, code: shops.code })
        : [];
    for (const shop of reopened) {
      await tx.insert(auditLog).values({
        shopId: shop.id,
        actorUserId: actorId,
        action: "billing.reopen",
        data: { why: "paywall_off" },
      });
      for (const o of await ownersOf(shop.id, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `shop${shop.id}:billoff:${next.enabledAt}:${Date.now()}:${o}`,
          text: both(
            `${shop.name} is open to buyers again. There is nothing to pay on Yene Store for now.`,
            `${shop.name} ለገዢዎች እንደገና ክፍት ነው። ለአሁን በየኔ ስቶር ላይ የሚከፍሉት ነገር የለም።`,
          ),
          buttons: [[{ text: OPEN_MY_SHOP, url: manageLink(env.TELEGRAM_BOT_USERNAME, shop.code) }]],
        });
    }
    await tx
      .update(platformSettings)
      .set({ value: next, updatedBy: actorId, updatedAt: sql`now()` })
      .where(eq(platformSettings.key, KEY));
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action:
        before.enabled !== next.enabled ? (next.enabled ? "billing.on" : "billing.off") : "billing.settings",
      data: {
        openingFeeSantim: next.openingFeeSantim,
        freeMonths: next.freeMonths,
        graceDays: next.graceDays,
        freeFollowerReach: next.freeFollowerReach,
        channelsFree: next.channelsFree,
        freeTools: next.freeTools,
        searchWordsFree: next.searchWordsFree,
        methods: payMethods(next),
        ...(reopened.length ? { reopenedShops: reopened.length } : {}),
      },
    });
    return next;
  });
}

// ── Plans ────────────────────────────────────────────────────

export type Plan = typeof plans.$inferSelect;

export async function listPlans(onlyActive = false, conn: Conn = db): Promise<Plan[]> {
  return conn
    .select()
    .from(plans)
    .where(onlyActive ? eq(plans.active, true) : undefined)
    .orderBy(asc(plans.sort), asc(plans.id));
}

export interface PlanInput {
  name: string;
  monthlySantim: number;
  yearlySantim: number;
  maxProducts: number | null;
  maxTeam: number | null;
  /** Left out by an older app: the plan keeps what it had. */
  followerReach?: number | null;
  hideOtherShops: boolean;
  /** Left out by an older app: the plan keeps what it had. */
  ownerTools?: boolean;
  /** Left out by an older app: the plan keeps what it had. */
  channelPosts?: boolean;
  /** Left out by an older app: the plan keeps what it had. */
  tools?: PaidTool[];
  searchWords?: boolean;
  active: boolean;
  sort: number;
}

function cleanPlan(p: PlanInput): PlanInput {
  const name = p.name.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 40)
    throw new ApiError(422, "validation_failed", "A plan name is 2 to 40 letters.", { name: "Invalid" });
  for (const k of ["monthlySantim", "yearlySantim"] as const)
    if (!Number.isInteger(p[k]) || p[k] < 0 || p[k] > MAX_SANTIM)
      throw new ApiError(422, "validation_failed", "Check the prices.", { [k]: "Invalid" });
  if (
    p.maxProducts !== null &&
    (!Number.isInteger(p.maxProducts) || p.maxProducts < 1 || p.maxProducts > 100_000)
  )
    throw new ApiError(422, "validation_failed", "Products: 1 to 100,000, or no limit.", {
      maxProducts: "Invalid",
    });
  if (p.maxTeam !== null && (!Number.isInteger(p.maxTeam) || p.maxTeam < 1 || p.maxTeam > 20))
    throw new ApiError(422, "validation_failed", "Team: 1 to 20 people, or no limit.", {
      maxTeam: "Invalid",
    });
  if (
    p.followerReach != null &&
    (!Number.isInteger(p.followerReach) || p.followerReach < 1 || p.followerReach > MAX_FOLLOWER_REACH)
  )
    throw new ApiError(422, "validation_failed", "Followers reached: a number, or no limit.", {
      followerReach: "Invalid",
    });
  return { ...p, name, sort: int(p.sort, 0, 100, 0) };
}

/** Super admin only. Makes a plan (id null) or changes one. */
export async function savePlan(actorId: number, id: number | null, raw: PlanInput) {
  const p = cleanPlan(raw);
  return db.transaction(async (tx) => {
    // Same lock as setBilling: "switched on" and "a priced plan exists" are judged together.
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: BILLING_DEFAULTS, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    const [row] = await tx.select().from(platformSettings).where(eq(platformSettings.key, KEY)).for("update");
    const s = parse(row?.value);
    let saved: Plan;
    if (id === null) {
      [saved] = (await tx
        .insert(plans)
        .values({ ...p, followerReach: p.followerReach ?? null })
        .returning()) as [Plan];
    } else {
      const [cur] = await tx.select().from(plans).where(eq(plans.id, id)).for("update");
      if (!cur) throw new ApiError(404, "not_found", "Plan not found.");
      [saved] = (await tx
        .update(plans)
        .set({
          ...p,
          followerReach: p.followerReach === undefined ? cur.followerReach : p.followerReach,
          ownerTools: p.ownerTools ?? cur.ownerTools,
          channelPosts: p.channelPosts ?? cur.channelPosts,
          tools: p.tools ?? cur.tools,
          searchWords: p.searchWords ?? cur.searchWords,
          updatedAt: sql`now()`,
        })
        .where(eq(plans.id, id))
        .returning()) as [Plan];
    }
    if (s.enabled) {
      const [priced] = await tx
        .select({ n: count() })
        .from(plans)
        .where(and(eq(plans.active, true), sql`${plans.monthlySantim} > 0`));
      if ((priced?.n ?? 0) === 0)
        throw new ApiError(
          422,
          "validation_failed",
          "While the paywall is on, at least one plan must be offered with a price.",
        );
    }
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: id === null ? "billing.plan_add" : "billing.plan_change",
      target: `plan:${saved.id}`,
      data: { ...p },
    });
    return saved;
  });
}

/** The price of a plan for this many months: 12 uses the yearly price when there is one. */
export function priceFor(plan: Pick<Plan, "monthlySantim" | "yearlySantim">, months: number): number {
  if (months === 12 && plan.yearlySantim > 0) return plan.yearlySantim;
  return plan.monthlySantim * months;
}
export const MONTH_CHOICES = [1, 3, 6, 12] as const;

// ── A shop's paid time ───────────────────────────────────────

/** Calendar months later, in UTC (31 Jan + 1 month = 28 or 29 Feb). */
export function addMonths(d: Date, n: number): Date {
  const out = new Date(d.getTime());
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + n);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

type BillingShop = Pick<
  typeof shops.$inferSelect,
  "status" | "openedAt" | "paidUntil" | "freeUntil" | "freeForever"
>;

export type Coverage =
  | { state: "off" }
  | { state: "free_forever" }
  | { state: "not_open" }
  | { state: "active" | "grace" | "ended"; endsAt: Date; graceEndsAt: Date; by: "trial" | "paid" | "free" };

const latest = (...ds: Array<Date | null | undefined>) =>
  ds.reduce<Date | null>((a, d) => (d && (!a || d > a) ? d : a), null);

/** Where a shop stands. Its free months count from opening, or from the day the paywall came on. */
export function coverage(shop: BillingShop, s: BillingSettings, now = new Date()): Coverage {
  if (!s.enabled) return { state: "off" };
  if (shop.freeForever) return { state: "free_forever" };
  if (!shop.openedAt) return { state: "not_open" };
  const start = latest(shop.openedAt, s.enabledAt ? new Date(s.enabledAt) : null)!;
  const trialEnd = addMonths(start, s.freeMonths);
  const endsAt = latest(trialEnd, shop.paidUntil, shop.freeUntil)!;
  const by =
    shop.paidUntil && endsAt.getTime() === shop.paidUntil.getTime()
      ? "paid"
      : shop.freeUntil && endsAt.getTime() === shop.freeUntil.getTime()
        ? "free"
        : "trial";
  const grace = s.graceDays * 86_400_000;
  // Switched off and on again: nobody is paused before having had their days of grace since.
  const resumed = s.resumedAt ? new Date(s.resumedAt).getTime() : 0;
  const graceEndsAt = new Date(Math.max(endsAt.getTime() + grace, resumed + grace));
  const state = now < endsAt ? "active" : now < graceEndsAt ? "grace" : "ended";
  return { state, endsAt, graceEndsAt, by };
}

/** The plan's limits, or null when none apply (paywall off, or no plan chosen yet). */
export async function planLimits(shopId: ShopId, conn: Conn = db) {
  const s = await getBilling(conn);
  if (!s.enabled) return null;
  const [row] = await conn
    .select({
      maxProducts: plans.maxProducts,
      maxTeam: plans.maxTeam,
      hideOtherShops: plans.hideOtherShops,
      ownerTools: plans.ownerTools,
      channelPosts: plans.channelPosts,
      tools: plans.tools,
      searchWords: plans.searchWords,
      name: plans.name,
    })
    .from(shops)
    .innerJoin(plans, eq(plans.id, shops.planId))
    .where(eq(shops.id, shopId));
  return row ?? null;
}

/** Discount codes, holiday looks and the computer version: for everyone while no plan limits apply. */
export async function planAllowsTools(shopId: ShopId, conn: Conn = db) {
  return (await planLimits(shopId, conn))?.ownerTools ?? true;
}

/** Posting in the shop's own channels and groups: a paid plan that includes it, or free for everyone. */
export async function planAllowsChannels(shopId: ShopId, conn: Conn = db) {
  if ((await getBilling(conn)).channelsFree) return true;
  return (await planLimits(shopId, conn))?.channelPosts ?? true;
}

/** A paid tool of the marketplace round: in the shop's plan, or made free for everyone. */
export async function planAllows(shopId: ShopId, tool: PaidTool, conn: Conn = db) {
  if ((await getBilling(conn)).freeTools.includes(tool)) return true;
  return (await planLimits(shopId, conn))?.tools.includes(tool) ?? true;
}

/** "What people search for": a paid plan that includes it, or free for everyone. */
export async function planAllowsSearchWords(shopId: ShopId, conn: Conn = db) {
  if ((await getBilling(conn)).searchWordsFree) return true;
  return (await planLimits(shopId, conn))?.searchWords ?? true;
}

// ── Payments ─────────────────────────────────────────────────

export type Payment = typeof payments.$inferSelect;
export type PayMethod = "telebirr" | "bank";

/** Capitals, no spaces: "cal 1abc-2de" → "CAL1ABC-2DE". */
export function cleanReference(raw: string): string {
  const r = raw.toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z0-9][A-Z0-9\-/]{3,39}$/.test(r))
    throw new ApiError(422, "validation_failed", "Type the transaction number exactly as on the receipt.", {
      reference: "Invalid",
    });
  return r;
}

export const DUPLICATE = () =>
  new ApiError(
    409,
    "conflict",
    "This transaction number was already sent. Check the number on your receipt.",
    {
      reference: "Used",
    },
  );

/** People who check payments: super admins and reviewers. */
export async function checkers(conn: Conn) {
  const rows = await conn
    .select({ userId: platformStaff.userId })
    .from(platformStaff)
    .where(inArray(platformStaff.role, ["super_admin", "reviewer"]));
  return rows.map((r) => r.userId);
}

export async function ownersOf(shopId: number, conn: Conn) {
  const rows = await conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, trustedShopId(shopId), eq(shopMembers.role, "owner")));
  return rows.map((r) => r.userId);
}

export interface PlanPaymentInput {
  planId: number;
  months: number;
  method: PayMethod;
  reference: string;
  receiptKey: string;
  /** The amount the owner saw and paid; refused if the price changed meanwhile. */
  amountSantim: number;
}

const MAX_WAITING = 2;

/** The owner sends a plan payment to be checked. */
export async function submitPlanPayment(shopId: ShopId, userId: number, raw: PlanPaymentInput) {
  const s = await getBilling();
  if (!s.enabled) throw new ApiError(409, "conflict", "Yene Store isn't taking plan payments right now.");
  if (!(MONTH_CHOICES as readonly number[]).includes(raw.months))
    throw new ApiError(422, "validation_failed", "Choose 1, 3, 6 or 12 months.", { months: "Invalid" });
  if (!payMethods(s).includes(raw.method))
    throw new ApiError(422, "validation_failed", "Choose how you paid.", { method: "Invalid" });
  const reference = cleanReference(raw.reference);
  // Fresh only: an old upload may be removed by the cleaner at the same moment.
  if (!receiptBelongsTo(raw.receiptKey, shopId) || !(await paperExists(raw.receiptKey, true)))
    throw new ApiError(422, "validation_failed", "The receipt photo didn't arrive. Add it again.", {
      receipt: "Missing",
    });

  try {
    return await db.transaction(async (tx) => {
      // One payment at a time per shop, so the waiting limit can't be passed by sending many.
      const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
      if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
      if (shop.freeForever)
        throw new ApiError(409, "conflict", "Your shop is free on Yene Store. There is nothing to pay.");
      // Paid months would run while the shop is still being set up: its free months start at opening.
      if (!shop.openedAt)
        throw new ApiError(
          409,
          "conflict",
          "Open your shop first. Your free time starts when it opens, and you pay after that.",
        );
      const [plan] = await tx.select().from(plans).where(eq(plans.id, raw.planId));
      // A hidden plan can still be renewed by a shop already on it.
      if (!plan || (!plan.active && shop.planId !== plan.id))
        throw new ApiError(422, "validation_failed", "Choose a plan.", { planId: "Invalid" });
      // Paying one month of a bigger plan must not turn the months already paid into that plan.
      if (shop.planId && shop.planId !== plan.id && shop.paidUntil && shop.paidUntil.getTime() > Date.now())
        throw new ApiError(
          409,
          "conflict",
          "You've already paid for your current plan. To change plans before it ends, ask Yene Store.",
        );
      const amount = priceFor(plan, raw.months);
      if (amount <= 0)
        throw new ApiError(422, "validation_failed", "This plan has no price yet.", { planId: "Invalid" });
      // The amount is what the owner saw and paid: a price changed meanwhile is never recorded as paid.
      if (raw.amountSantim !== amount)
        throw new ApiError(
          409,
          "conflict",
          `The price is now ETB ${(amount / 100).toLocaleString("en-US")}. Check it and send again.`,
          { amount: "Changed" },
        );
      const [waiting] = await tx
        .select({ n: count() })
        .from(payments)
        .where(
          and(
            eq(payments.shopId, shopId),
            eq(payments.status, "waiting"),
            // Ads and top places have their own limits: they never stop a shop paying its plan.
            eq(payments.kind, "plan"),
          ),
        );
      if ((waiting?.n ?? 0) >= MAX_WAITING)
        throw new ApiError(
          409,
          "conflict",
          "Two payments are already waiting to be checked. Please wait for them.",
        );
      const [row] = await tx
        .insert(payments)
        .values({
          kind: "plan",
          shopId,
          planId: plan.id,
          months: raw.months,
          amountSantim: amount,
          method: raw.method,
          reference,
          receiptKey: raw.receiptKey,
          submittedBy: userId,
        })
        .returning();
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: userId,
        action: "billing.pay",
        target: `payment:${row!.id}`,
        data: { planId: plan.id, months: raw.months, amountSantim: amount, method: raw.method },
      });
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `pay${row!.id}:staff:${id}`,
          text: both(
            `New payment to check: ${shop.name}, ${plan.name} for ${raw.months} month${raw.months === 1 ? "" : "s"}, ${formatEtb(amount)} by ${raw.method === "telebirr" ? "Telebirr" : "bank"}.`,
            `የሚረጋገጥ አዲስ ክፍያ፦ ${shop.name}፣ ${plan.name} ለ${raw.months} ወር፣ ${etbAm(amount)} በ${raw.method === "telebirr" ? "Telebirr" : "ባንክ"}።`,
          ),
          buttons: [
            [{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(env.TELEGRAM_BOT_USERNAME, row!.id) }],
          ],
        });
      return row!;
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    throw err;
  }
}

/**
 * Staff never decide on a payment for a shop of their own, one they sent, or one whose team they
 * were on before (the record keeps who joined and who was removed, so leaving first doesn't help).
 */
export async function refuseOwnPayment(tx: Tx, p: typeof payments.$inferSelect, staffId: number) {
  const mine =
    p.submittedBy === staffId || (p.shopId !== null && (await onOrWasOnTeam(tx, p.shopId, staffId)));
  if (mine)
    throw new ApiError(403, "forbidden", "Another staff member must check a payment for your own shop.");
}

/** Staff confirm a plan payment: the shop's paid time grows, and a billing pause is lifted. */
export async function confirmPayment(id: number, staffId: number) {
  const [k] = await db.select({ kind: payments.kind }).from(payments).where(eq(payments.id, id));
  if (k?.kind === "deal") return confirmTopPlace(id, staffId);
  if (k?.kind === "hosting") return confirmHosting(id, staffId);
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.id, id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "Payment not found.");
    if (p.kind !== "plan" && p.kind !== "thing" && p.kind !== "deposit")
      throw new ApiError(
        409,
        "conflict",
        p.kind === "ad"
          ? "An ad payment is confirmed by approving the ad (Ads page)."
          : "An opening fee is confirmed by approving the shop request.",
      );
    if (p.status !== "waiting") throw new ApiError(409, "conflict", "This payment was already checked.");
    await refuseOwnPayment(tx, p, staffId);
    // A fee to sell one thing without a shop (services/things.ts).
    if (p.kind === "thing") {
      const until = await feeConfirmed(tx, p);
      await tx
        .update(payments)
        .set({
          status: "confirmed",
          decidedBy: staffId,
          decidedAt: sql`now()`,
          coveredUntil: until,
          updatedAt: sql`now()`,
        })
        .where(eq(payments.id, id));
      await tx
        .insert(auditLog)
        .values({ actorUserId: staffId, action: "billing.confirm", target: `payment:${id}` });
      return id;
    }
    if (p.kind === "deposit") {
      await depositConfirmed(tx, p);
      await tx
        .update(payments)
        .set({ status: "confirmed", decidedBy: staffId, decidedAt: sql`now()`, updatedAt: sql`now()` })
        .where(eq(payments.id, id));
      await tx
        .insert(auditLog)
        .values({ actorUserId: staffId, action: "billing.confirm", target: `payment:${id}` });
      return id;
    }
    const [shop] = await tx.select().from(shops).where(eq(shops.id, p.shopId!)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    // A shop that is free for life owes nothing: the money goes back instead.
    if (shop.freeForever)
      throw new ApiError(
        409,
        "conflict",
        'This shop is free for life and owes nothing. Reject this payment with "Money received, send it back" on.',
      );
    const s = await getBilling(tx);
    const now = new Date();
    // Two payments for different plans can both be waiting. Once one is confirmed, confirming
    // the other would turn the months just paid into its plan: it is rejected (and refunded) instead.
    if (shop.planId && shop.planId !== p.planId && shop.paidUntil && shop.paidUntil.getTime() > now.getTime())
      throw new ApiError(
        409,
        "conflict",
        'This shop has paid time on another plan. Reject this payment with "Money received, send it back" on, or confirm it after that time ends.',
      );
    // Months count on from the end of the time already covered, or from today if that has passed.
    const cov = coverage(shop, { ...s, enabled: true }, now);
    const currentEnd = "endsAt" in cov ? cov.endsAt : latest(shop.paidUntil, shop.freeUntil);
    const from = latest(now, currentEnd)!;
    const until = addMonths(from, p.months!);
    const reopen = shop.status === "paused" && shop.statusBy === "billing";
    await tx
      .update(shops)
      .set({
        paidUntil: until,
        planId: p.planId,
        ...(reopen ? { status: "open" as const, statusBy: null, statusNote: null, pausedUntil: null } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(shops.id, shop.id));
    await tx
      .update(payments)
      .set({
        status: "confirmed",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        coveredFrom: from,
        coveredUntil: until,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, id));
    await tx.insert(auditLog).values({
      shopId: shop.id,
      actorUserId: staffId,
      action: "billing.confirm",
      target: `payment:${id}`,
      data: { until: until.toISOString(), reopened: reopen },
    });
    for (const o of await ownersOf(shop.id, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `pay${id}:confirmed:${o}`,
        text: both(
          `Payment received, thank you. ${shop.name} is paid until ${dayText(until)}.` +
            (reopen ? " Your shop is open to buyers again." : ""),
          `ክፍያው ደርሷል፣ እናመሰግናለን። ${shop.name} እስከ ${dayBoth(until).am} ድረስ ተከፍሏል።` +
            (reopen ? ` ${OPEN_AGAIN.am}` : ""),
        ),
        buttons: [[{ text: OPEN_MY_SHOP, url: manageLink(env.TELEGRAM_BOT_USERNAME, shop.code) }]],
      });
    return id;
  });
}

/**
 * Staff reject a plan payment. `refund` says the money did reach Yene Store (it was a real payment
 * that can't be used, for example for a second plan): it then waits in "To refund" until a super
 * admin has sent it back, and the owner is told so instead of being asked to send it again.
 */
export async function rejectPayment(id: number, staffId: number, note: string, refund = false) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason for the owner.", { note: "Needed" });
  const [k] = await db.select({ kind: payments.kind }).from(payments).where(eq(payments.id, id));
  if (k?.kind === "hosting") return rejectHosting(id, staffId, reason, refund);
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.id, id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "Payment not found.");
    if (p.kind !== "plan" && p.kind !== "deal" && p.kind !== "thing" && p.kind !== "deposit")
      throw new ApiError(
        409,
        "conflict",
        p.kind === "ad"
          ? "An ad payment is handled on the ad (Ads page)."
          : "An opening fee is handled on the shop request (ask for more or decline).",
      );
    if (p.status !== "waiting") throw new ApiError(409, "conflict", "This payment was already checked.");
    await refuseOwnPayment(tx, p, staffId);
    await tx
      .update(payments)
      .set({
        status: refund ? "to_refund" : "rejected",
        decidedBy: staffId,
        decidedAt: sql`now()`,
        note: reason,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, id));
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: staffId,
      action: "billing.reject",
      target: `payment:${id}`,
      data: { note: reason, refund },
    });
    if (p.kind === "thing") {
      await feeRejected(tx, p, reason, refund);
      return id;
    }
    if (p.kind === "deposit") {
      await depositRejected(tx, p, reason, refund);
      return id;
    }
    const [shop] = await tx
      .select({ id: shops.id, name: shops.name, code: shops.code })
      .from(shops)
      .where(eq(shops.id, p.shopId!));
    for (const o of await ownersOf(p.shopId!, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `pay${id}:rejected:${o}`,
        text: refund
          ? both(
              `We received your payment for ${shop!.name} but can't use it.\n\nReason: ${reason}\n\nWe will send the money back to you.`,
              `ለ${shop!.name} የላኩትን ክፍያ ተቀብለናል፣ ግን ልንጠቀምበት አንችልም።\n\nምክንያት፦ ${reason}\n\nገንዘቡን መልሰን እንልክልዎታለን።`,
            )
          : both(
              `We couldn't confirm your payment for ${shop!.name}.\n\nReason: ${reason}\n\nYou can send it again with the right details.`,
              `ለ${shop!.name} የላኩትን ክፍያ ማረጋገጥ አልቻልንም።\n\nምክንያት፦ ${reason}\n\nትክክለኛውን መረጃ አስገብተው እንደገና መላክ ይችላሉ።`,
            ),
        buttons: [
          [
            p.kind === "deal"
              ? { text: DEALS_DAY, url: manageDealsLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }
              : { text: PLAN_AND_PAYMENTS, url: manageBillingLink(env.TELEGRAM_BOT_USERNAME, shop!.code) },
          ],
        ],
      });
    return id;
  });
}

/** Super admin: the money was sent back (a declined application's opening fee, or a plan payment that couldn't be used). */
export async function markRefunded(id: number, staffId: number) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.id, id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "Payment not found.");
    if (p.status !== "to_refund")
      throw new ApiError(409, "conflict", "This payment isn't waiting for a refund.");
    await tx
      .update(payments)
      .set({ status: "refunded", decidedBy: staffId, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(payments.id, id));
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: staffId,
      action: "billing.refunded",
      target: `payment:${id}`,
    });
    // A plan payment belongs to a shop: its owner is told the money is on its way back.
    if (p.shopId !== null || p.kind === "thing" || p.kind === "deposit") {
      const [shop] = p.shopId
        ? await tx
            .select({ name: shops.name, code: shops.code, deletedAt: shops.deletedAt })
            .from(shops)
            .where(eq(shops.id, p.shopId))
        : [];
      if (!shop || shop.deletedAt) {
        // A deleted shop has no team or page left, and a thing has no shop: tell the person who
        // sent the receipt, no button.
        await queueMessage(tx, {
          chatId: p.submittedBy,
          dedupeKey: `pay${id}:refunded:${p.submittedBy}`,
          text: both(
            `We sent back your payment (transaction ${p.reference}).`,
            `የላኩትን ክፍያ መልሰን ልከናል (የግብይት ቁጥር ${p.reference})።`,
          ),
        });
      } else
        for (const o of await ownersOf(p.shopId!, tx))
          await queueMessage(tx, {
            chatId: o,
            dedupeKey: `pay${id}:refunded:${o}`,
            text: both(
              `We sent back your payment for ${shop!.name} (transaction ${p.reference}).`,
              `ለ${shop!.name} የላኩትን ክፍያ መልሰን ልከናል (የግብይት ቁጥር ${p.reference})።`,
            ),
            buttons: [
              [{ text: PLAN_AND_PAYMENTS, url: manageBillingLink(env.TELEGRAM_BOT_USERNAME, shop!.code) }],
            ],
          });
    }
    return id;
  });
}

/**
 * Staff checked their Telebirr or bank account and this money never arrived, so there is nothing to
 * send back: the receipt is closed as rejected, with the reason. Used for receipts a shop delete moved
 * to Refunds before anyone checked them.
 */
export async function markNotReceived(id: number, staffId: number, note: string) {
  const reason = note.trim().replace(/\s+/g, " ").slice(0, 300);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason for the owner.", { note: "Needed" });
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.id, id)).for("update");
    if (!p) throw new ApiError(404, "not_found", "Payment not found.");
    if (p.status !== "to_refund")
      throw new ApiError(409, "conflict", "This payment isn't waiting for a refund.");
    // Only receipts a shop delete moved here unchecked; elsewhere staff already saw the money arrive.
    const [gone] = await tx.execute<{ deleted: boolean }>(sql`
      select exists (
        select 1 from shops s
        where s.deleted_at is not null
          and (s.id = ${p.shopId} or s.id = (select a.shop_id from applications a where a.id = ${p.applicationId}))
      ) or exists (
        select 1 from ads ad join products pr on pr.shop_id = ad.shop_id and pr.id = ad.product_id
        where ad.id = ${p.adId} and pr.deleted_at is not null
      ) or exists (
        select 1 from deal_items di join deal_days dd on dd.id = di.deal_id
        where di.id = ${p.dealItemId} and (dd.cancelled_at is not null or di.status in ('declined', 'withdrawn'))
      ) as deleted`);
    // A fee that goes back before anyone looked at the money has no decider yet: an auction or a used
    // thing that couldn't start.
    const unseen = (p.kind === "hosting" || p.kind === "thing") && p.decidedBy === null;
    if (!gone?.deleted && !unseen)
      throw new ApiError(
        409,
        "conflict",
        "Only receipts of a deleted shop or product can be closed as not received.",
      );
    await tx
      .update(payments)
      .set({
        status: "rejected",
        note: reason,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, id));
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: staffId,
      action: "billing.not_received",
      target: `payment:${id}`,
      data: { note: reason },
    });
    // The shop is deleted, so its team is gone: the person who sent the receipt is told.
    for (const o of [p.submittedBy])
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `pay${id}:not_received:${o}`,
        text: both(
          `We checked your payment (transaction ${p.reference}) and the money didn't reach Yene Store, so there is nothing to send back.\n\nReason: ${reason}`,
          `ክፍያዎን (የግብይት ቁጥር ${p.reference}) አረጋግጠናል፤ ገንዘቡ የኔ ስቶር ጋር ስላልደረሰ የሚመለስ ነገር የለም።\n\nምክንያት፦ ${reason}`,
        ),
      });
    return id;
  });
}

/** For a top place on Deals day: the item it is for. */
const dealItemName = sql<string | null>`(select pr.name from deal_items di
  join products pr on pr.shop_id = di.shop_id and pr.id = di.product_id where di.id = ${payments.dealItemId})`;

/** For a hosting fee: the item in the auction. */
const auctionItemName = sql<string | null>`(select pr.name from auctions au
  join products pr on pr.id = au.product_id where au.id = ${payments.auctionId})`;
/** A deposit has no shop: who sent it. */
const senderName = sql<string | null>`(select trim(concat(u.first_name, ' ', u.last_name)) from users u
  where u.id = ${payments.submittedBy} and ${payments.kind}::text = 'deposit')`;

export type PaymentTab = "waiting" | "refund" | "done";
const TAB_STATUSES: Record<PaymentTab, Array<Payment["status"]>> = {
  waiting: ["waiting"],
  refund: ["to_refund"],
  done: ["confirmed", "rejected", "refunded"],
};

export async function listPayments(tab: PaymentTab) {
  const rows = await db
    .select({
      id: payments.id,
      kind: payments.kind,
      status: payments.status,
      amountSantim: payments.amountSantim,
      method: payments.method,
      months: payments.months,
      planName: plans.name,
      shopId: payments.shopId,
      shopName: shops.name,
      applicationId: payments.applicationId,
      adId: payments.adId,
      dealItemId: payments.dealItemId,
      itemName: sql<string | null>`coalesce(${dealItemName}, ${auctionItemName})`,
      thingName: things.name,
      personName: senderName,
      createdAt: payments.createdAt,
    })
    .from(payments)
    .leftJoin(plans, eq(plans.id, payments.planId))
    .leftJoin(shops, eq(shops.id, payments.shopId))
    .leftJoin(things, eq(things.id, payments.thingId))
    .where(inArray(payments.status, TAB_STATUSES[tab]))
    .orderBy(tab === "done" ? desc(payments.id) : asc(payments.id))
    .limit(100);
  const [counts] = await db
    .select({
      waiting: sql<number>`count(*) filter (where ${payments.status} = 'waiting')::int`,
      refund: sql<number>`count(*) filter (where ${payments.status} = 'to_refund')::int`,
    })
    .from(payments)
    .where(inArray(payments.status, ["waiting", "to_refund"]));
  const back = await waitingReturnCount();
  return {
    payments: rows,
    /** Deposits people asked back: sent from here too. */
    returns: tab === "refund" ? await waitingReturns() : [],
    counts: { ...counts!, refund: counts!.refund + back },
  };
}

/** For the team's first page: payments to check, and deposits to send back. */
export async function paymentsToCheck(): Promise<number> {
  const [r] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from payments where status = 'waiting'`,
  );
  return r!.n + (await waitingReturnCount());
}

export async function paymentDetail(id: number) {
  const [p] = await db
    .select({
      payment: payments,
      planName: plans.name,
      shopName: shops.name,
      shopCode: shops.code,
      itemName: sql<string | null>`coalesce(${dealItemName}, ${auctionItemName})`,
      thingName: things.name,
      personName: senderName,
    })
    .from(payments)
    .leftJoin(plans, eq(plans.id, payments.planId))
    .leftJoin(shops, eq(shops.id, payments.shopId))
    .leftJoin(things, eq(things.id, payments.thingId))
    .where(eq(payments.id, id));
  if (!p) throw new ApiError(404, "not_found", "Payment not found.");
  const { receiptKey, ...rest } = p.payment;
  return {
    ...rest,
    hasReceipt: Boolean(receiptKey),
    planName: p.planName,
    shopName: p.shopName,
    shopCode: p.shopCode,
    itemName: p.itemName,
    thingName: p.thingName,
    personName: p.personName,
    /** A hosting fee that waits: what it costs now, when that isn't what the shop sent. */
    feeNowSantim:
      p.payment.kind === "hosting" && p.payment.status === "waiting"
        ? await hostFeeNow(p.payment.shopId!)
        : null,
  };
}

export async function paymentReceiptKey(id: number): Promise<string> {
  const [p] = await db.select({ key: payments.receiptKey }).from(payments).where(eq(payments.id, id));
  if (!p?.key) throw new ApiError(404, "not_found", "Photo not found.");
  return p.key;
}

// ── The owner's page, and staff settings for one shop ─────────

const MANAGE_PAYMENTS = 20;

export async function shopBilling(shopId: ShopId, role: "owner" | "manager" | "staff") {
  const s = await getBilling();
  const [shop] = await db.select().from(shops).where(eq(shops.id, shopId));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  const cov = coverage(shop, s);
  const plan = shop.planId
    ? ((await db.select().from(plans).where(eq(plans.id, shop.planId)))[0] ?? null)
    : null;
  const base = { enabled: s.enabled, coverage: cov, plan, freeForever: shop.freeForever };
  if (role !== "owner") return { ...base, canPay: false as const };
  const offered = (await listPlans(true)).filter((p) => p.monthlySantim > 0);
  if (plan && !offered.some((p) => p.id === plan.id) && plan.monthlySantim > 0) offered.push(plan);
  const history = await db
    .select({
      id: payments.id,
      status: payments.status,
      amountSantim: payments.amountSantim,
      months: payments.months,
      method: payments.method,
      reference: payments.reference,
      note: payments.note,
      planName: plans.name,
      coveredUntil: payments.coveredUntil,
      createdAt: payments.createdAt,
    })
    .from(payments)
    .leftJoin(plans, eq(plans.id, payments.planId))
    .where(and(eq(payments.shopId, shopId), eq(payments.kind, "plan")))
    .orderBy(desc(payments.id))
    .limit(MANAGE_PAYMENTS);
  return {
    ...base,
    canPay: s.enabled && !shop.freeForever && shop.openedAt !== null && payMethods(s).length > 0,
    plans: offered.map((p) => ({
      ...p,
      prices: MONTH_CHOICES.map((m) => ({ months: m, amountSantim: priceFor(p, m) })),
    })),
    methods: payMethods(s),
    payTo: s.payTo,
    payments: history,
  };
}

export interface ShopBillingPatch {
  freeForever?: boolean;
  /** ISO date-time, or null to remove. */
  freeUntil?: string | null;
  planId?: number | null;
}

/** Super admin: free for life, free until a date, or the shop's plan. Lifts a billing pause if now covered. */
export async function setShopBilling(shopId: number, actorId: number, patch: ShopBillingPatch) {
  return db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    if (shop.deletedAt) throw new ApiError(409, "conflict", "This shop was deleted.");
    const set: Partial<typeof shops.$inferInsert> = {};
    if (patch.freeForever !== undefined) set.freeForever = patch.freeForever;
    if (patch.freeUntil !== undefined) {
      // A free-until date already past only marks where days of grace started (a take-away below):
      // clearing it again must not end those days early.
      if (patch.freeUntil === null) {
        if (!(shop.freeUntil && shop.freeUntil.getTime() <= Date.now())) set.freeUntil = null;
      } else {
        const d = new Date(patch.freeUntil);
        if (
          Number.isNaN(d.getTime()) ||
          d.getTime() < Date.now() ||
          d.getTime() > Date.now() + 10 * 366 * 86_400_000
        )
          throw new ApiError(422, "validation_failed", "Choose a date in the next 10 years.", {
            freeUntil: "Invalid",
          });
        set.freeUntil = d;
      }
    }
    if (patch.planId !== undefined) {
      if (patch.planId !== null) {
        const [p] = await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, patch.planId));
        if (!p) throw new ApiError(422, "validation_failed", "Choose a plan.", { planId: "Invalid" });
      }
      set.planId = patch.planId;
    }
    const s = await getBilling(tx);
    // Taking free time away never pauses a shop at once: its days of grace start now, with a notice.
    const wasCovered = ["active", "free_forever"].includes(coverage(shop, s).state);
    const takenAway =
      s.enabled &&
      wasCovered &&
      ((patch.freeForever === false && shop.freeForever) || (patch.freeUntil === null && shop.freeUntil)) &&
      !["active", "free_forever"].includes(coverage({ ...shop, ...set }, s).state);
    if (takenAway) set.freeUntil = new Date();
    const after = { ...shop, ...set };
    const cov = coverage(after, s);
    const reopen =
      shop.status === "paused" &&
      shop.statusBy === "billing" &&
      cov.state !== "ended" &&
      cov.state !== "grace";
    await tx
      .update(shops)
      .set({
        ...set,
        ...(reopen ? { status: "open" as const, statusBy: null, statusNote: null, pausedUntil: null } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "billing.shop",
      data: {
        ...(patch.freeForever !== undefined ? { freeForever: patch.freeForever } : {}),
        ...(patch.freeUntil !== undefined ? { freeUntil: patch.freeUntil } : {}),
        ...(takenAway ? { graceFrom: set.freeUntil!.toISOString() } : {}),
        ...(patch.planId !== undefined ? { planId: patch.planId } : {}),
        reopened: reopen,
      },
    });
    const gift: Both | null =
      patch.freeForever === true
        ? both(
            `Good news: ${shop.name} is now free on Yene Store, with no plan to pay.`,
            `መልካም ዜና፦ ${shop.name} አሁን በየኔ ስቶር ላይ ነፃ ነው፤ የሚከፈል ዕቅድ የለም።`,
          )
        : set.freeUntil && !takenAway
          ? both(
              `Good news: ${shop.name} is free on Yene Store until ${dayText(set.freeUntil)}.`,
              `መልካም ዜና፦ ${shop.name} እስከ ${dayBoth(set.freeUntil).am} ድረስ በየኔ ስቶር ላይ ነፃ ነው።`,
            )
          : null;
    if (takenAway && "graceEndsAt" in cov)
      for (const o of await ownersOf(shopId, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: endedKey(shopId, cov.endsAt, cov.graceEndsAt, o),
          text: both(
            `The free time of ${shop.name} on Yene Store has ended. Please choose a plan and pay by ${dayText(cov.graceEndsAt)}, or the shop will be paused.`,
            `የ${shop.name} ነፃ ጊዜ በየኔ ስቶር ላይ አብቅቷል። እባክዎ ዕቅድ መርጠው እስከ ${dayBoth(cov.graceEndsAt).am} ድረስ ይክፈሉ፤ አለበለዚያ ሱቁ ለጊዜው ይቆማል።`,
          ),
          buttons: [
            [{ text: PLAN_AND_PAYMENTS, url: manageBillingLink(env.TELEGRAM_BOT_USERNAME, shop.code) }],
          ],
        });
    if (gift)
      for (const o of await ownersOf(shopId, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `shop${shopId}:gift:${Date.now()}:${o}`,
          text: both(
            gift.en + (reopen ? ` ${OPEN_AGAIN.en}` : ""),
            gift.am + (reopen ? ` ${OPEN_AGAIN.am}` : ""),
          ),
        });
    return shopId;
  });
}

/** For the admin shop page. */
export async function adminShopBilling(shop: typeof shops.$inferSelect) {
  const s = await getBilling();
  const plan = shop.planId
    ? ((await db.select().from(plans).where(eq(plans.id, shop.planId)))[0] ?? null)
    : null;
  return {
    enabled: s.enabled,
    coverage: coverage(shop, s),
    plan: plan ? { id: plan.id, name: plan.name } : null,
    freeForever: shop.freeForever,
    // A past date only marks where days of grace began: the card shows no free time.
    freeUntil: shop.freeUntil && shop.freeUntil.getTime() > Date.now() ? shop.freeUntil : null,
    paidUntil: shop.paidUntil,
  };
}

// ── Reminders and the pause when time runs out (job runner, every few minutes) ──

const REMIND_DAYS = [7, 3, 1] as const;

const OPEN_MY_SHOP = both("Open my shop", "ሱቄን ክፈት");
const DEALS_DAY = both("Deals day", "የቅናሽ ቀን");
const PLAN_AND_PAYMENTS = both("Plan and payments", "ዕቅድና ክፍያዎች");
const OPEN_AGAIN = both("Your shop is open to buyers again.", "ሱቅዎ ለገዢዎች እንደገና ክፍት ነው።");

export function dayText(d: Date): string {
  return d.toLocaleDateString("en-GB", {
    timeZone: "Africa/Addis_Ababa",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export async function billingSweep(now = new Date()): Promise<{ reminded: number; paused: number }> {
  const s = await getBilling();
  if (!s.enabled) return { reminded: 0, paused: 0 };
  const open = await db
    .select()
    .from(shops)
    .where(and(eq(shops.status, "open"), eq(shops.freeForever, false)));
  let reminded = 0;
  let paused = 0;
  for (const shop of open) {
    const cov = coverage(shop, s, now);
    if (cov.state === "active") {
      const left = cov.endsAt.getTime() - now.getTime();
      // Only the nearest reminder: a shop seen first with 2 days left gets "3 days", not "7".
      const d = [...REMIND_DAYS].reverse().find((x) => left <= x * 86_400_000);
      if (d !== undefined) {
        reminded += await remind(
          shop,
          `${d}d`,
          cov.endsAt,
          both(
            `${shop.name} is ${cov.by === "paid" ? "paid" : "free"} until ${dayText(cov.endsAt)}. ${cov.by === "paid" ? "Pay for the next months" : "Choose a plan and pay"} so buyers can keep ordering.`,
            cov.by === "paid"
              ? `${shop.name} እስከ ${dayBoth(cov.endsAt).am} ድረስ ተከፍሏል። ገዢዎች ማዘዛቸውን እንዲቀጥሉ ለሚቀጥሉት ወራት ይክፈሉ።`
              : `${shop.name} እስከ ${dayBoth(cov.endsAt).am} ድረስ ነፃ ነው። ገዢዎች ማዘዛቸውን እንዲቀጥሉ ዕቅድ መርጠው ይክፈሉ።`,
          ),
        );
      }
    } else if (cov.state === "grace") {
      reminded += await remind(
        shop,
        `ended:${cov.graceEndsAt.toISOString()}`,
        cov.endsAt,
        both(
          `The ${cov.by === "paid" ? "paid" : "free"} time of ${shop.name} has ended. Please pay by ${dayText(cov.graceEndsAt)}, or the shop will be paused.`,
          `የ${shop.name} ${cov.by === "paid" ? "የተከፈለበት" : "ነፃ"} ጊዜ አብቅቷል። እባክዎ እስከ ${dayBoth(cov.graceEndsAt).am} ድረስ ይክፈሉ፤ አለበለዚያ ሱቁ ለጊዜው ይቆማል።`,
        ),
      );
    } else if (cov.state === "ended") {
      if (await pauseForBilling(shop.id, now)) paused++;
    }
  }
  return { reminded, paused };
}

/**
 * The "time has ended, pay by …" notice, once per grace end: a switch-off and on moves the grace
 * end, so owners are told the new date; a take-away and the sweep share it, so it comes once.
 */
function endedKey(shopId: number, endsAt: Date, graceEndsAt: Date, owner: number) {
  return `bill${shopId}:${endsAt.toISOString()}:ended:${graceEndsAt.toISOString()}:${owner}`;
}

async function remind(
  shop: typeof shops.$inferSelect,
  step: string,
  endsAt: Date,
  text: Say,
): Promise<number> {
  const owners = await ownersOf(shop.id, db);
  for (const o of owners)
    await queueMessage(db, {
      chatId: o,
      // Once per owner, per step, per end date: a payment moves the date and the reminders start again.
      dedupeKey: `bill${shop.id}:${endsAt.toISOString()}:${step}:${o}`,
      text,
      buttons: [[{ text: PLAN_AND_PAYMENTS, url: manageBillingLink(env.TELEGRAM_BOT_USERNAME, shop.code) }]],
    });
  return owners.length ? 1 : 0;
}

/** A plan payment sent before the days of grace ran out, that staff haven't checked yet. */
async function paymentWaiting(shopId: number, graceEndsAt: Date, conn: Conn): Promise<boolean> {
  const [waiting] = await conn
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.shopId, shopId),
        eq(payments.kind, "plan"),
        eq(payments.status, "waiting"),
        lte(payments.createdAt, graceEndsAt),
      ),
    )
    .limit(1);
  return !!waiting;
}

/** Would billing pause this shop now? For one on its owner's own break, which billing leaves alone. */
export async function planEnded(shop: BillingShop & { id: number }, conn: Conn = db): Promise<boolean> {
  const cov = coverage(shop, await getBilling(conn));
  return cov.state === "ended" && !(await paymentWaiting(shop.id, cov.graceEndsAt, conn));
}

/** Pauses an open shop whose paid time and grace have run out. Checked again under the lock. */
async function pauseForBilling(shopId: number, now: Date): Promise<boolean> {
  return db.transaction(async (tx: Tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!shop || shop.status !== "open") return false;
    // Shared lock: a switch-off running now (it holds this row for update) finishes first, and
    // then this sees the paywall off. Without it, a pause could land just after the switch-off.
    const [settings] = await tx
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.key, KEY))
      .for("share");
    const s = parse(settings?.value);
    const cov = coverage(shop, s, now);
    if (cov.state !== "ended") return false;
    // A payment sent in time but not checked yet: no pause; staff confirming it moves the date.
    if (await paymentWaiting(shopId, cov.graceEndsAt, tx)) return false;
    await tx
      .update(shops)
      .set({
        status: "paused",
        statusBy: "billing",
        statusNote: "Your plan has ended",
        pausedUntil: null,
        updatedAt: sql`now()`,
      })
      .where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({ shopId, action: "billing.pause", data: { at: now.toISOString() } });
    for (const o of await ownersOf(shopId, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `bill${shopId}:paused:${now.toISOString().slice(0, 10)}:${o}`,
        text: both(
          `${shop.name} is paused because its plan has ended. Buyers can't order until you pay. It opens again as soon as your payment is confirmed.`,
          `የዕቅዱ ጊዜ ስላለቀ ${shop.name} ለጊዜው ቆሟል። እስኪከፍሉ ድረስ ገዢዎች ማዘዝ አይችሉም። ክፍያዎ እንደተረጋገጠ ወዲያውኑ ይከፈታል።`,
        ),
        buttons: [
          [{ text: PLAN_AND_PAYMENTS, url: manageBillingLink(env.TELEGRAM_BOT_USERNAME, shop.code) }],
        ],
      });
    return true;
  });
}
