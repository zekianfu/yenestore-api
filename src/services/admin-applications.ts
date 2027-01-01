import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, type Conn } from "../db";
import {
  applications,
  auditLog,
  branches,
  payments,
  platformStaff,
  shopCodes,
  shopMembers,
  shops,
  users,
  type PlatformRole,
} from "../db/schema";
import { env, shortLinkBase } from "../env";
import { ApiError } from "../lib/errors";
import { isUniqueViolation } from "../lib/db-errors";
import { randomId } from "../lib/ids";
import { both, dayBoth } from "../lib/say";
import { latinFromAmharic } from "../lib/latin";
import { isValidShopCode, shortShopLink } from "../lib/start-param";
import { missing, REAPPLY_DAYS, signupRules } from "./apply";
import { queueMessage } from "./queue";
import { readPaper, type PaperKind } from "./storage";

/**
 * You review (plan section 4.2, picture 5): the list of shop requests, one request with simple
 * checks, and Approve / Ask for more / Decline. Approving makes the shop (in "setup", hidden from
 * buyers) with a suggested code and makes the applicant its owner. Every decision is recorded
 * with who made it and when, and the applicant is told in the bot either way.
 */

/** Who may decide on requests. Support looks only (step 3d). */
const REVIEWERS: PlatformRole[] = ["super_admin", "reviewer"];

/** The caller's platform role, looked up now (never from the session), like shop roles. */
export async function requirePlatform(userId: number, allowed: PlatformRole[] = REVIEWERS) {
  const [row] = await db.select().from(platformStaff).where(eq(platformStaff.userId, userId));
  if (!row || !allowed.includes(row.role))
    throw new ApiError(403, "forbidden", "Only Yene Store staff can open this.");
  return row.role;
}

export type RequestTab = "new" | "asked" | "approved" | "declined";
const TAB_STATUS = {
  new: "submitted",
  asked: "needs_info",
  approved: "approved",
  declined: "declined",
} as const;

/** Start of this month in Addis Ababa, where every count is made. */
const MONTH_START = sql`(date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;

export async function listRequests(tab: RequestTab) {
  const status = TAB_STATUS[tab];
  const decided = tab === "approved" || tab === "declined";
  const rows = await db
    .select({
      id: applications.id,
      shopName: applications.shopName,
      shopType: applications.shopType,
      city: applications.city,
      area: applications.area,
      proof: applications.proof,
      submittedAt: applications.submittedAt,
      decidedAt: applications.decidedAt,
    })
    .from(applications)
    .where(eq(applications.status, status))
    .orderBy(desc(decided ? applications.decidedAt : applications.submittedAt), desc(applications.id))
    .limit(100);

  const [counts] = await db
    .select({
      new: sql<number>`count(*) filter (where ${applications.status} = 'submitted')`.mapWith(Number),
      asked: sql<number>`count(*) filter (where ${applications.status} = 'needs_info')`.mapWith(Number),
      approvedMonth:
        sql<number>`count(*) filter (where ${applications.status} = 'approved' and ${applications.decidedAt} >= ${MONTH_START})`.mapWith(
          Number,
        ),
      declinedMonth:
        sql<number>`count(*) filter (where ${applications.status} = 'declined' and ${applications.decidedAt} >= ${MONTH_START})`.mapWith(
          Number,
        ),
    })
    .from(applications);
  const [open] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(shops)
    .where(eq(shops.status, "open"));

  return {
    requests: rows.map((r) => ({
      id: r.id,
      shopName: r.shopName ?? "",
      shopType: r.shopType,
      city: r.city,
      area: r.area,
      noLicence: r.proof === "id",
      at: decided ? r.decidedAt : r.submittedAt,
    })),
    counts: { ...counts!, shopsOpen: open!.n },
  };
}

type Application = typeof applications.$inferSelect;

async function loadRequest(id: number, conn: Conn = db, lock = false) {
  const q = conn.select().from(applications).where(eq(applications.id, id));
  const [a] = lock ? await q.for("update") : await q;
  // Drafts are the applicant's own business until they send them.
  if (!a || a.status === "draft") throw new ApiError(404, "not_found", "Request not found.");
  const [u] = await conn.select().from(users).where(eq(users.id, a.userId));
  return { a, u: u! };
}

const phoneOkOf = (u: typeof users.$inferSelect) =>
  Boolean(u.phone && u.phoneVerifiedAt && !u.phone.startsWith("+888"));

/**
 * The simple checks on the request page (plan section 4.2): the phone came from Telegram, the
 * phone and the TIN aren't used by another shop or another open request, nothing is missing.
 */
async function checksFor(a: Application, u: typeof users.$inferSelect) {
  const phoneShared = Boolean(a.phone && phoneOkOf(u) && u.phone === a.phone);
  const phoneUsedBy: string[] = [];
  const tinUsedBy: string[] = [];
  if (a.phone) {
    const own = await db
      .selectDistinct({ name: shops.name, ownerId: shopMembers.userId })
      .from(shops)
      .leftJoin(shopMembers, and(eq(shopMembers.shopId, shops.id), eq(shopMembers.role, "owner")))
      .leftJoin(users, eq(users.id, shopMembers.userId))
      .where(
        and(
          sql`(${shops.phone} = ${a.phone} or ${users.phone} = ${a.phone})`,
          a.shopId ? ne(shops.id, a.shopId) : undefined,
        ),
      )
      .limit(5);
    phoneUsedBy.push(...own.map((s) => (s.ownerId === a.userId ? `${s.name} (their own shop)` : s.name)));
    const others = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.phone, a.phone),
          ne(applications.id, a.id),
          inArray(applications.status, ["submitted", "needs_info"]),
        ),
      )
      .limit(5);
    phoneUsedBy.push(...others.map((o) => `request #${o.id}`));
  }
  if (a.tin) {
    const same = await db
      .select({ id: applications.id, status: applications.status, shopName: shops.name })
      .from(applications)
      .leftJoin(shops, eq(shops.id, applications.shopId))
      .where(
        and(
          eq(applications.tin, a.tin),
          ne(applications.id, a.id),
          inArray(applications.status, ["submitted", "needs_info", "approved"]),
        ),
      )
      .limit(5);
    tinUsedBy.push(
      ...same.map((s) => (s.status === "approved" && s.shopName ? s.shopName : `request #${s.id}`)),
    );
  }
  const rules = await signupRules();
  const left = missing(a, phoneOkOf(u), a.feeSantim ?? 0, rules);
  return { phoneShared, phoneUsedBy, tinUsedBy, missing: left };
}

export async function getRequest(id: number) {
  const { a, u } = await loadRequest(id);
  const [checks, decider, shop, paid] = await Promise.all([
    checksFor(a, u),
    a.decidedBy
      ? db.select({ firstName: users.firstName }).from(users).where(eq(users.id, a.decidedBy))
      : Promise.resolve([]),
    a.shopId
      ? db.select({ code: shops.code, status: shops.status }).from(shops).where(eq(shops.id, a.shopId))
      : Promise.resolve([]),
    openingPayments(a.id),
  ]);
  return {
    id: a.id,
    status: a.status,
    shopName: a.shopName ?? "",
    shopType: a.shopType,
    city: a.city,
    area: a.area,
    proof: a.proof,
    hasProof: Boolean(a.proofKey),
    hasShopPhoto: Boolean(a.shopPhotoKey),
    tin: a.tin,
    lat: a.lat,
    lng: a.lng,
    submittedAt: a.submittedAt,
    decidedAt: a.decidedAt,
    decidedBy: decider[0]?.firstName ?? null,
    decisionNote: a.decisionNote,
    applicant: {
      firstName: u.firstName,
      lastName: u.lastName,
      username: u.username,
      phone: a.phone,
    },
    checks,
    suggestedCode:
      a.status === "submitted" ? await suggestCode(a.shopName ?? "", a.id).catch(() => null) : null,
    shop: shop[0] ?? null,
    // The opening fee (paywall): what was sent with the request, checked against the receipt.
    fee:
      (a.feeSantim ?? 0) > 0
        ? {
            amountSantim: a.feeSantim!,
            method: a.feeMethod,
            reference: a.feeReference,
            hasReceipt: Boolean(a.feeReceiptKey),
            payment: paid[0] ?? null,
          }
        : null,
  };
}

/** The request's opening payment, newest first (one waiting at most; older ones are history). */
function openingPayments(applicationId: number) {
  return db
    .select({ id: payments.id, status: payments.status, reference: payments.reference })
    .from(payments)
    .where(and(eq(payments.applicationId, applicationId), eq(payments.kind, "opening")))
    .orderBy(desc(payments.id))
    .limit(1);
}

/** A paper of a request, for the photo viewer. Drafts and unknown kinds are not found. */
export async function requestPaper(id: number, kind: PaperKind) {
  const { a } = await loadRequest(id);
  const key =
    kind === "shop"
      ? a.shopPhotoKey
      : kind === "receipt"
        ? a.feeReceiptKey
        : a.proof === kind
          ? a.proofKey
          : null;
  if (!key) throw new ApiError(404, "not_found", "Photo not found.");
  return readPaper(key);
}

// ── The shop code (plan section 3.1) ─────────────────────────

/**
 * Ways to write the name as a code, best first: "Zeki Car" → zeki-car, zeki-car-2, zeki-car-3…
 * The whole name, so buyers recognise the shop in its link. Words are joined with "-": "_" splits
 * the parts of a Telegram link, and search engines read "-" as a space.
 */
export function codeCandidates(name: string, applicationId?: number): string[] {
  const words = latinFromAmharic(name)
    .toLowerCase()
    .normalize("NFKD")
    // Kidus' → kidus, Kidus's → kiduss: an apostrophe doesn't split a word.
    .replace(/[\u0300-\u036f'’`]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const fit = (s: string, max = 30) => {
    const c = /^[a-z]/.test(s) ? s : `shop-${s}`;
    if (c.length <= max) return c.replace(/-+$/, "");
    // Too long: whole words only, unless the first word alone is too long.
    const cut = c.slice(0, max + 1);
    const at = cut.lastIndexOf("-");
    return (at >= 3 ? cut.slice(0, at) : c.slice(0, max)).replace(/-+$/, "");
  };
  const out: string[] = [];
  if (words.length) {
    const whole = words.join("-");
    out.push(fit(whole));
    // A name Yene Store keeps for itself ("Help", "Orders") still gets a readable link.
    if (words.at(-1) !== "shop") out.push(fit(`${whole}-shop`));
    for (let n = 2; n <= 30; n++) out.push(`${fit(whole, 27)}-${n}`);
  }
  if (applicationId !== undefined) out.push(`shop-${applicationId}`);
  return [...new Set(out)].filter(isValidShopCode);
}

/** The link a name would get now, shown while typing it at sign-up. Null: nothing to make one from. */
export async function previewLink(name: string): Promise<{ code: string | null; link: string | null }> {
  const candidates = codeCandidates(name.slice(0, 40));
  if (candidates.length === 0) return { code: null, link: null };
  const taken = await db
    .select({ code: shopCodes.code })
    .from(shopCodes)
    .where(inArray(shopCodes.code, candidates));
  const used = new Set(taken.map((t) => t.code));
  const code = candidates.find((c) => !used.has(c)) ?? null;
  return { code, link: code && shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, code) };
}

/** The best free code. Every code ever used stays taken, also ones changed during setup. */
async function suggestCode(name: string, applicationId: number, conn: Conn = db): Promise<string> {
  const candidates = codeCandidates(name, applicationId);
  const taken = await conn
    .select({ code: shopCodes.code })
    .from(shopCodes)
    .where(inArray(shopCodes.code, candidates));
  const used = new Set(taken.map((t) => t.code));
  const free = candidates.find((c) => !used.has(c));
  if (free) return free;
  // Every name-based code is taken (a name with no Latin letters has just one): add a random
  // part, which nobody can take ahead of time.
  for (let n = 0; n < 5; n++) {
    const c = `shop-${applicationId}-${randomId(4).toLowerCase()}`;
    if (!isValidShopCode(c)) continue;
    const [hit] = await conn.select({ code: shopCodes.code }).from(shopCodes).where(eq(shopCodes.code, c));
    if (!hit) return c;
  }
  throw new ApiError(409, "conflict", "Couldn't find a free shop link. Try again.");
}

// ── Decisions ────────────────────────────────────────────────

const link = (startapp: string) => `https://t.me/${env.TELEGRAM_BOT_USERNAME}?startapp=${startapp}`;

/** Only a sent request can be decided; anything else was decided already (or is being fixed). */
function mustBeSent(a: Application, reviewerId: number) {
  if (a.userId === reviewerId)
    throw new ApiError(403, "forbidden", "Another reviewer must decide on your own request.");
  if (a.status === "submitted") return;
  if (a.status === "needs_info")
    throw new ApiError(409, "conflict", "We asked this business for more. Wait until they send it again.");
  throw new ApiError(409, "conflict", "This request was already decided.");
}

export async function approveRequest(id: number, reviewerId: number) {
  const result = await approveTx(id, reviewerId).catch((err: unknown) => {
    // A code taken by another route at the same moment (e.g. a shop changing its own code).
    if (isUniqueViolation(err))
      throw new ApiError(409, "conflict", "That shop link was just taken. Try again.");
    throw err;
  });
  return { ...(await getRequest(id)), approvedCode: result.code };
}

/**
 * Creates the shop from an application (shared by manual approval and instant auto-approval when
 * `signup_approval` is off). Runs inside the caller's transaction with the application row locked.
 */
export async function createShopFromApplicationTx(
  tx: Conn,
  a: Application,
  u: typeof users.$inferSelect,
  reviewerId: number | null,
  opts: { action?: string; auto?: boolean } = {},
) {
  // One approval picks a code at a time, so two "Bole Mobile" requests can't both take "bole".
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:shop-code'))`);
  const code = await suggestCode(a.shopName!, a.id, tx);
  const [shop] = await tx
    .insert(shops)
    .values({
      code,
      name: a.shopName!,
      type: a.shopType!,
      status: "setup",
      // The phone buyers see is left empty: the owner picks it on the setup checklist (the
      // number they applied with is offered there), so a personal number is never shown by itself.
      city: a.city,
      area: a.area?.slice(0, 64) ?? null,
    })
    .returning({ id: shops.id });
  await tx.insert(shopCodes).values({ code, shopId: shop!.id });
  await tx.insert(branches).values({
    shopId: shop!.id,
    name: (a.area || a.city || a.shopName!).slice(0, 80),
    address: [a.area, a.city].filter(Boolean).join(", ").slice(0, 200) || null,
    isDefault: true,
  });
  await tx.insert(shopMembers).values({ shopId: shop!.id, userId: a.userId, role: "owner" });
  const [updated] = await tx
    .update(applications)
    .set({
      status: "approved",
      decidedAt: sql`now()`,
      decidedBy: reviewerId,
      decisionNote: null,
      shopId: shop!.id,
      updatedAt: sql`now()`,
    })
    .where(eq(applications.id, a.id))
    .returning();
  // The opening fee is confirmed with the approval: the reviewer checked the receipt with it.
  if ((a.feeSantim ?? 0) > 0) {
    const fee = await tx
      .update(payments)
      .set({
        status: "confirmed",
        shopId: shop!.id,
        decidedBy: reviewerId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(payments.applicationId, a.id), eq(payments.kind, "opening"), eq(payments.status, "waiting")),
      )
      .returning({ id: payments.id });
    if (fee.length === 0)
      throw new ApiError(422, "validation_failed", "The opening fee wasn't sent. Ask for more instead.", {
        missing: ["fee"],
      });
  }
  await tx.insert(auditLog).values({
    shopId: shop!.id,
    actorUserId: reviewerId ?? a.userId,
    action: opts.action ?? "application.approve",
    target: `application:${a.id}`,
    data: { code },
  });
  const shortUrl = shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, code);
  await queueMessage(tx, {
    chatId: a.userId,
    dedupeKey: `app${a.id}:approved`,
    text: opts.auto
      ? both(
          `Welcome, ${u.firstName}! Your shop ${a.shopName} is created.\n` +
            `Your shop link is ready: ${shortUrl}\n` +
            `Add your logo and first products. Buyers will not see the shop until you open it.`,
          `እንኳን ደህና መጡ፣ ${u.firstName}! ሱቅዎ ${a.shopName} ተፈጥሯል።\n` +
            `የሱቅዎ ሊንክ ዝግጁ ነው፦ ${shortUrl}\n` +
            `አርማዎንና የመጀመሪያ ምርቶችዎን ያስገቡ። ሱቁን እስኪከፍቱት ድረስ ገዢዎች አያዩትም።`,
        )
      : both(
          `Good news, ${u.firstName}! ${a.shopName} is approved.\n` +
            `Your shop link is ready: ${shortUrl}\n` +
            `Add your logo and first products. Buyers will not see the shop until you open it.`,
          `መልካም ዜና፣ ${u.firstName}! ${a.shopName} ጸድቋል።\n` +
            `የሱቅዎ ሊንክ ዝግጁ ነው፦ ${shortUrl}\n` +
            `አርማዎንና የመጀመሪያ ምርቶችዎን ያስገቡ። ሱቁን እስኪከፍቱት ድረስ ገዢዎች አያዩትም።`,
        ),
    buttons: [[{ text: both("Set up my shop", "ሱቄን አዘጋጅ"), url: link(`manage_${code}`) }]],
  });
  return { code, application: updated! };
}

function approveTx(id: number, reviewerId: number) {
  return db.transaction(async (tx) => {
    const { a, u } = await loadRequest(id, tx, true);
    mustBeSent(a, reviewerId);
    const rules = await signupRules(tx);
    const left = missing(a, phoneOkOf(u), a.feeSantim ?? 0, rules);
    if (u.phone !== a.phone) left.push("phone");
    if (left.length)
      throw new ApiError(422, "validation_failed", "This request is missing answers. Ask for more instead.", {
        missing: left,
      });
    return { code: (await createShopFromApplicationTx(tx, a, u, reviewerId)).code };
  });
}

export async function askForMore(id: number, reviewerId: number, note: string) {
  await db.transaction(async (tx) => {
    const { a } = await loadRequest(id, tx, true);
    mustBeSent(a, reviewerId);
    await tx
      .update(applications)
      .set({
        status: "needs_info",
        decidedAt: sql`now()`,
        decidedBy: reviewerId,
        decisionNote: note,
        updatedAt: sql`now()`,
      })
      .where(eq(applications.id, a.id));
    await tx.insert(auditLog).values({
      actorUserId: reviewerId,
      action: "application.ask",
      target: `application:${a.id}`,
      data: { note },
    });
    await queueMessage(tx, {
      chatId: a.userId,
      dedupeKey: `app${a.id}:ask:${Date.now()}`,
      text: both(
        `About your application for ${a.shopName}: we need a little more.\n\n${note}\n\n` +
          `Open your application, fix it and send it again.`,
        `ለ${a.shopName} ያቀረቡትን ማመልከቻ በተመለከተ፦ ትንሽ ተጨማሪ መረጃ እንፈልጋለን።\n\n${note}\n\n` +
          `ማመልከቻዎን ከፍተው ያስተካክሉትና እንደገና ይላኩት።`,
      ),
      buttons: [[{ text: both("Open my application", "ማመልከቻዬን ክፈት"), url: link("apply") }]],
    });
  });
  return getRequest(id);
}

const dateInAddis = (d: Date) =>
  d.toLocaleDateString("en-GB", {
    timeZone: "Africa/Addis_Ababa",
    day: "numeric",
    month: "long",
    year: "numeric",
  });

/**
 * Declines a request. A waiting opening fee is marked to be sent back only when the staff member
 * says the money arrived (refund); otherwise it is rejected, as with a plan payment.
 */
export async function declineRequest(id: number, reviewerId: number, reason: string, refund = false) {
  await db.transaction(async (tx) => {
    const { a } = await loadRequest(id, tx, true);
    mustBeSent(a, reviewerId);
    const [done] = await tx
      .update(applications)
      .set({
        status: "declined",
        decidedAt: sql`now()`,
        decidedBy: reviewerId,
        decisionNote: reason,
        updatedAt: sql`now()`,
      })
      .where(eq(applications.id, a.id))
      .returning({ decidedAt: applications.decidedAt });
    // A waiting opening fee: sent back if the money arrived (the super admin marks it once it is
    // sent), otherwise rejected.
    const fee = await tx
      .update(payments)
      .set({
        status: refund ? "to_refund" : "rejected",
        decidedBy: reviewerId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(payments.applicationId, a.id), eq(payments.kind, "opening"), eq(payments.status, "waiting")),
      )
      .returning({ id: payments.id });
    const sentBack = refund && fee.length > 0;
    await tx.insert(auditLog).values({
      actorUserId: reviewerId,
      action: "application.decline",
      target: `application:${a.id}`,
      data: { reason, refund: sentBack, feeRejected: !refund && fee.length > 0 },
    });
    const again = new Date(done!.decidedAt!.getTime() + REAPPLY_DAYS * 86_400_000);
    await queueMessage(tx, {
      chatId: a.userId,
      dedupeKey: `app${a.id}:declined`,
      text: both(
        `We're sorry: ${a.shopName} was not approved.\n\n${reason}\n\n` +
          (sentBack ? `Your opening fee will be sent back to you.\n\n` : "") +
          `You can apply again from ${dateInAddis(again)}.`,
        `ይቅርታ፦ ${a.shopName} አልጸደቀም።\n\n${reason}\n\n` +
          (sentBack ? `የከፈሉት የመክፈቻ ክፍያ ይመለስልዎታል።\n\n` : "") +
          `ከ${dayBoth(again).am} ጀምሮ እንደገና ማመልከት ይችላሉ።`,
      ),
    });
  });
  return getRequest(id);
}
