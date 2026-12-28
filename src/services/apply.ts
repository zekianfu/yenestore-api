import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { applications, auditLog, payments, platformStaff, users } from "../db/schema";
import type { Conn } from "../db";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { adminRequestLink } from "../lib/start-param";
import { queueMessage } from "./queue";
import {
  createPaperUpload,
  deletePapers,
  paperBelongsTo,
  prunePapers,
  paperExists,
  type ImageType,
  type PaperKind,
} from "./storage";
import { requireKind } from "./kinds";
import { offSwitches, requireOn } from "./switches";
import { cityList } from "./settings";
import { cleanReference, DUPLICATE, getBilling, payMethods, type PayMethod } from "./billing";
import { createShopFromApplicationTx } from "./admin-applications";

export interface SignupRules {
  proof: boolean;
  tin: boolean;
  pin: boolean;
  shopPhoto: boolean;
  review: boolean;
  terms: boolean;
  approval: boolean;
  reapplyWait: boolean;
}

/** Which optional sign-up steps/checks are currently switched on (all start off). */
export async function signupRules(conn: Conn = db): Promise<SignupRules> {
  const off = await offSwitches(conn);
  return {
    proof: !off.has("signup_proof"),
    tin: !off.has("signup_tin"),
    pin: !off.has("signup_pin"),
    shopPhoto: !off.has("signup_shop_photo"),
    review: !off.has("signup_review"),
    terms: !off.has("signup_terms"),
    approval: !off.has("signup_approval"),
    reapplyWait: !off.has("signup_reapply_wait"),
  };
}

/**
 * Applying to open a shop (plan section 4.1, picture 4). The application is saved after every
 * step, so the applicant can close Telegram and carry on later. Papers (licence or ID, and an
 * optional shop photo) go to the private bucket; only platform staff see them, through the
 * server (step 3b).
 *
 * Decisions (25 Dec): a home seller without a trade licence may send an ID photo instead, and a
 * declined business can apply again after 30 days.
 */
export const REAPPLY_DAYS = 30;

const OPEN = ["draft", "submitted", "needs_info"] as const;
const EDITABLE = ["draft", "needs_info"] as const;

type Application = typeof applications.$inferSelect;

export interface ApplicationPatch {
  shopName?: string | null;
  shopType?: string | null;
  city?: string | null;
  area?: string | null;
  proof?: "licence" | "id" | null;
  proofKey?: string | null;
  tin?: string | null;
  lat?: number | null;
  lng?: number | null;
  shopPhotoKey?: string | null;
  feeMethod?: PayMethod | null;
  feeReference?: string | null;
  feeReceiptKey?: string | null;
}

/**
 * The opening fee (paywall, PAYWALL_PLAN.md): while paying is on, a new application pays the fee
 * set at the time it is first sent. Once sent, the amount is fixed on the application, so a fee
 * changed or switched off later never changes what an application already sent owes.
 */
async function feeFor(a: Application, conn: Conn = db) {
  const s = await getBilling(conn);
  const dueSantim = a.submittedAt ? (a.feeSantim ?? 0) : s.enabled ? s.openingFeeSantim : 0;
  return { dueSantim, methods: payMethods(s), payTo: s.payTo };
}
type Fee = Awaited<ReturnType<typeof feeFor>>;

/** What the applicant sees: their answers, what is still missing, and where it stands. */
function view(
  a: Application | null,
  user: { phone: string | null; phoneVerifiedAt: Date | null },
  fee: Fee | null,
  rules: SignupRules,
  approvedCode: string | null = null,
) {
  const phoneOk = Boolean(user.phone && user.phoneVerifiedAt && !user.phone.startsWith("+888"));
  if (!a) {
    // Not started yet: what a new application would pay, so the steps can be counted.
    const due = fee && fee.dueSantim > 0 ? fee : null;
    return {
      application: null,
      missing: [] as string[],
      phoneOk,
      rules,
      approvedCode: null as string | null,
      fee: due && {
        dueSantim: due.dueSantim,
        methods: due.methods,
        payTo: due.payTo,
        method: null,
        reference: null,
        hasReceipt: false,
      },
    };
  }
  return {
    application: {
      id: a.id,
      status: a.status,
      shopName: a.shopName,
      shopType: a.shopType,
      city: a.city,
      area: a.area,
      proof: a.proof,
      hasProof: Boolean(a.proofKey),
      tin: a.tin,
      lat: a.lat,
      lng: a.lng,
      hasShopPhoto: Boolean(a.shopPhotoKey),
      submittedAt: a.submittedAt,
      decidedAt: a.decidedAt,
      decisionNote: a.status === "needs_info" || a.status === "declined" ? a.decisionNote : null,
      reapplyAfter:
        rules.reapplyWait && a.status === "declined" && a.decidedAt
          ? new Date(a.decidedAt.getTime() + REAPPLY_DAYS * 86_400_000)
          : null,
    },
    missing: missing(a, phoneOk, fee?.dueSantim ?? 0, rules),
    phoneOk,
    rules,
    approvedCode,
    // Only shown while there is something to pay. The accounts are where the applicant pays.
    fee:
      fee && fee.dueSantim > 0
        ? {
            dueSantim: fee.dueSantim,
            methods: fee.methods,
            payTo: fee.payTo,
            method: a.feeMethod,
            reference: a.feeReference,
            hasReceipt: Boolean(a.feeReceiptKey),
          }
        : null,
  };
}

/** Everything that must be there before sending. The app shows these; the server enforces them. */
export function missing(
  a: Application,
  phoneOk: boolean,
  feeSantim = 0,
  rules: Pick<SignupRules, "proof" | "tin"> = { proof: true, tin: true },
): string[] {
  const out: string[] = [];
  if (!a.shopName || a.shopName.length < 2) out.push("shopName");
  if (!a.shopType) out.push("shopType");
  if (!a.city) out.push("city");
  if (!phoneOk) out.push("phone");
  if (rules.proof && (!a.proof || !a.proofKey)) out.push("proof");
  if (rules.proof && rules.tin && a.proof === "licence" && !a.tin) out.push("tin");
  // The shop's pin is optional (owner, 27 Dec): the phone's location is only right when the
  // applicant stands in the shop, so staff check the area and papers instead when there is none.
  if (feeSantim > 0 && (!a.feeMethod || !a.feeReference || !a.feeReceiptKey)) out.push("fee");
  return out;
}

async function latest(userId: number) {
  const [row] = await db
    .select()
    .from(applications)
    .where(
      and(
        eq(applications.userId, userId),
        // After deleting their account, deleting/closing the shop, or leaving it, an old approved
        // request is history, not theirs. A declined one still counts when the 30-day wait is on.
        sql`(
          ${applications.status} <> 'approved'
          or (
            ${applications.createdAt} > coalesce((select forgotten_at from ${users} where id = ${userId}), '-infinity'::timestamptz)
            and exists (
              select 1 from shops s
              inner join shop_members sm on sm.shop_id = s.id and sm.user_id = ${userId}
              where s.id = ${applications.shopId} and s.status <> 'closed'
            )
          )
        )`,
      ),
    )
    .orderBy(desc(applications.id))
    .limit(1);
  return row ?? null;
}

async function userRow(userId: number) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw new ApiError(401, "unauthorized", "Please open this from Telegram.");
  return u;
}

export async function getApplication(userId: number) {
  const [a, u, rules] = await Promise.all([latest(userId), userRow(userId), signupRules()]);
  // A city taken off the list later stays choosable for an application that already has it.
  const cities = await cityList();
  if (a?.city && !cities.includes(a.city)) cities.splice(cities.length - 1, 0, a.city);
  // A declined or old approved application is in the past: the fee shown is for a new shop.
  const fresh = !a || a.status === "declined" || a.status === "approved";
  const fee = await feeFor(fresh ? ({ submittedAt: null, feeSantim: null } as Application) : a);
  return { ...view(a, u, fee, rules), cities, reapplyDays: REAPPLY_DAYS };
}

/** A declined business waits REAPPLY_DAYS before a new application can start (when switched on). */
function refuseIfWaiting(last: Application | null, waitOn: boolean) {
  if (!waitOn || last?.status !== "declined" || !last.decidedAt) return;
  const after = new Date(last.decidedAt.getTime() + REAPPLY_DAYS * 86_400_000);
  if (after > new Date())
    throw new ApiError(409, "conflict", `You can apply again from ${after.toDateString()}.`, {
      reapplyAfter: after.toISOString(),
    });
}

/** The open application, made now if there is none. Only draft and "ask for more" can change. */
async function editable(userId: number): Promise<Application> {
  const last = await latest(userId);
  if (last && (OPEN as readonly string[]).includes(last.status)) {
    if (!(EDITABLE as readonly string[]).includes(last.status))
      throw new ApiError(409, "conflict", "Your application was sent. We'll message you when it's checked.");
    return last;
  }
  const rules = await signupRules();
  refuseIfWaiting(last, rules.reapplyWait);
  await requireOn("signups"); // A new application; ones already started or sent carry on.
  // The partial unique index makes a second open application impossible, even at the same moment.
  const [made] = await db.insert(applications).values({ userId }).onConflictDoNothing().returning();
  if (made) return made;
  return (await latest(userId))!;
}

function clean(patch: ApplicationPatch, current: Application, cities: string[]) {
  const out: Partial<typeof applications.$inferInsert> = {};
  const text = (v: string | null | undefined, max: number) => {
    const s = (v ?? "").replace(/\s+/g, " ").trim();
    if (s.length > max) throw new ApiError(422, "validation_failed", `Keep it under ${max} characters.`);
    return s || null;
  };
  if ("shopName" in patch) {
    const name = text(patch.shopName, 40);
    if (name && name.length < 2)
      throw new ApiError(422, "validation_failed", "The shop name needs at least 2 characters.");
    out.shopName = name;
  }
  if ("shopType" in patch) out.shopType = patch.shopType ?? null;
  if ("city" in patch) {
    const city = patch.city ?? null;
    // A city later taken off the list can be kept, but not newly picked.
    if (city !== null && city !== current.city && !cities.includes(city))
      throw new ApiError(422, "validation_failed", "Pick the city from the list.");
    out.city = city;
  }
  if ("area" in patch) out.area = text(patch.area, 80);
  if ("proof" in patch) {
    out.proof = patch.proof ?? null;
    // A licence photo isn't an ID photo: switching what they show starts that photo again.
    if (out.proof !== current.proof) out.proofKey = null;
  }
  if ("tin" in patch) {
    const tin = (patch.tin ?? "").replace(/\s/g, "");
    if (tin && !/^\d{10}$/.test(tin)) throw new ApiError(422, "validation_failed", "The TIN has 10 digits.");
    out.tin = tin || null;
  }
  if ("feeReference" in patch)
    out.feeReference = patch.feeReference ? cleanReference(patch.feeReference) : null;
  if ("lat" in patch || "lng" in patch) {
    const lat = patch.lat ?? null;
    const lng = patch.lng ?? null;
    if ((lat === null) !== (lng === null))
      throw new ApiError(422, "validation_failed", "Pin the shop on the map again.");
    // A rough box around Ethiopia (it also takes in parts of its neighbours): the phone's
    // location can be faked anyway, so staff check the pin on the map before approving.
    if (lat !== null && (lat < 3 || lat > 15 || lng! < 32 || lng! > 48))
      throw new ApiError(422, "validation_failed", "That place is outside Ethiopia. Pin the shop again.");
    out.lat = lat;
    out.lng = lng;
  }
  return out;
}

const NOT_ARRIVED = "That photo didn't arrive. Please add it again.";

/** The file really arrived. Asked before the save's lock, so a slow storage holds no row. */
async function checkArrived(key: string | null | undefined) {
  if (key && !(await paperExists(key))) throw new ApiError(422, "validation_failed", NOT_ARRIVED);
}

/** The key is this application's, of the right kind (no storage call: used inside the lock). */
function checkPaper(applicationId: number, key: string, kind: PaperKind) {
  if (!paperBelongsTo(key, applicationId, kind)) throw new ApiError(422, "validation_failed", NOT_ARRIVED);
}

export async function saveApplication(userId: number, patch: ApplicationPatch) {
  const cities = "city" in patch ? await cityList() : [];
  const { id } = await editable(userId);
  await checkArrived(patch.proofKey);
  await checkArrived(patch.shopPhotoKey);
  await checkArrived(patch.feeReceiptKey);
  // One save at a time per application: every rule below is judged against the row as it is
  // now, so two saves sent together can't attach, say, an ID photo to a licence application.
  const { saved, before } = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(applications)
      .where(and(eq(applications.id, id), inArray(applications.status, [...EDITABLE])))
      .for("update");
    if (!current)
      throw new ApiError(409, "conflict", "Your application was sent. We'll message you when it's checked.");
    const out = clean(patch, current, cities);
    // A newly picked kind must be on the sign-up list; one picked earlier and since closed stays.
    if (out.shopType && out.shopType !== current.shopType)
      await requireKind(out.shopType, "shopType", { signup: true });
    // Newly choosing the ID path needs the switch; one already on it keeps it (and can resend).
    if (out.proof === "id" && current.proof !== "id") await requireOn("no_licence", tx);
    const proof = out.proof !== undefined ? out.proof : current.proof;
    if (patch.proofKey) {
      if (!proof) throw new ApiError(422, "validation_failed", "Choose licence or ID first.");
      checkPaper(current.id, patch.proofKey, proof);
      out.proofKey = patch.proofKey;
    } else if (patch.proofKey === null) out.proofKey = null;
    if (patch.shopPhotoKey) {
      checkPaper(current.id, patch.shopPhotoKey, "shop");
      out.shopPhotoKey = patch.shopPhotoKey;
    } else if (patch.shopPhotoKey === null) out.shopPhotoKey = null;
    if ("feeMethod" in patch || patch.feeReceiptKey) {
      const fee = await feeFor(current, tx);
      if (fee.dueSantim <= 0) throw new ApiError(422, "validation_failed", "There is no fee to pay.");
      if ("feeMethod" in patch) {
        if (patch.feeMethod && !fee.methods.includes(patch.feeMethod))
          throw new ApiError(422, "validation_failed", "Choose one of the ways to pay shown.");
        out.feeMethod = patch.feeMethod ?? null;
      }
    }
    if (patch.feeReceiptKey) {
      checkPaper(current.id, patch.feeReceiptKey, "receipt");
      out.feeReceiptKey = patch.feeReceiptKey;
    } else if (patch.feeReceiptKey === null) out.feeReceiptKey = null;
    const [row] = await tx
      .update(applications)
      .set({ ...out, updatedAt: sql`now()` })
      .where(eq(applications.id, current.id))
      .returning();
    return { saved: row!, before: current };
  });
  // Photos replaced or removed are deleted (after the save, so a failed save loses nothing),
  // and so is anything uploaded for this application but never kept.
  const kept = [saved.proofKey, saved.shopPhotoKey, saved.feeReceiptKey];
  // A receipt that a payment row already points at stays: it is that payment's record.
  const recorded = await paymentReceipts(saved.id);
  const gone = [before.proofKey, before.shopPhotoKey, before.feeReceiptKey].filter(
    (k): k is string => Boolean(k) && !kept.includes(k) && !recorded.includes(k!),
  );
  await deletePapers(gone);
  await prunePapers(saved.id, [...kept, ...recorded]);
  const [u, fee, rules] = await Promise.all([userRow(userId), feeFor(saved), signupRules()]);
  return view(saved, u, fee, rules);
}

/** Receipts the application's opening payments point at (kept even after a new one is sent). */
async function paymentReceipts(applicationId: number): Promise<string[]> {
  const rows = await db
    .select({ k: payments.receiptKey })
    .from(payments)
    .where(eq(payments.applicationId, applicationId));
  return rows.map((r) => r.k).filter((k): k is string => Boolean(k));
}

export async function createApplicationUpload(userId: number, kind: PaperKind, contentType: ImageType) {
  const current = await editable(userId);
  if (kind === "receipt") {
    if ((await feeFor(current)).dueSantim <= 0)
      throw new ApiError(422, "validation_failed", "There is no fee to pay.");
  } else if (kind !== "shop" && current.proof !== kind)
    throw new ApiError(422, "validation_failed", "Choose licence or ID first.");
  // A request already sent and asked for more can always send the photo it was asked for.
  if (current.status !== "needs_info") await requireOn("uploads");
  return createPaperUpload(current.id, kind, contentType);
}

/** Check and send: everything there, terms agreed. The applicant and platform staff are told. */
/**
 * Sends the application. When an opening fee is due the first time, `seenFeeSantim` is the fee the
 * applicant saw and paid: a fee changed meanwhile is refused, never recorded as paid.
 */
export async function submitApplication(userId: number, seenFeeSantim?: number, agree?: boolean) {
  const u = await userRow(userId);
  const { sent, rules, approvedCode } = await db
    .transaction(async (tx) => {
      const [a] = await tx
        .select()
        .from(applications)
        .where(and(eq(applications.userId, userId), inArray(applications.status, [...EDITABLE])))
        .for("update");
      if (!a) throw new ApiError(409, "conflict", "There is nothing to send.");
      const rules = await signupRules(tx);
      if (rules.terms && agree !== true)
        throw new ApiError(422, "validation_failed", "Please agree to the terms to continue.", {
          agree: "Required",
        });
      const fee = await feeFor(a, tx);
      const v = view(a, u, fee, rules);
      if (v.missing.length)
        throw new ApiError(422, "validation_failed", "Some answers are still missing.", {
          missing: v.missing,
        });
      if (!a.submittedAt && fee.dueSantim > 0 && seenFeeSantim !== fee.dueSantim)
        throw new ApiError(
          409,
          "conflict",
          `The opening fee is now ETB ${(fee.dueSantim / 100).toLocaleString("en-US")}. Check it and send again.`,
          { fee: "Changed" },
        );
      const resent = a.status === "needs_info";
      // An application already sent and asked for more can always come back.
      if (!resent) {
        await requireOn("signups", tx);
        if (rules.proof && a.proof === "id") await requireOn("no_licence", tx);
      }
      const [sent] = await tx
        .update(applications)
        .set({
          status: "submitted",
          phone: u.phone,
          agreedAt: agree ? sql`now()` : a.agreedAt,
          submittedAt: sql`now()`,
          updatedAt: sql`now()`,
          // Fixed the first time it is sent; a resend keeps the amount it was sent with.
          feeSantim: a.submittedAt ? a.feeSantim : fee.dueSantim,
        })
        .where(eq(applications.id, a.id))
        .returning();
      if (fee.dueSantim > 0) await recordOpeningFee(tx, sent!, userId, fee.dueSantim);
      // Paid while a fee was asked, but Yene Store removed the fee before this was sent: the money
      // is recorded for sending back, so it is never lost. (The amount is the one shown when paid,
      // when the app sent it; staff check it against the receipt.)
      else if (!a.submittedAt && a.feeMethod && a.feeReference && a.feeReceiptKey)
        await tx.insert(payments).values({
          kind: "opening",
          applicationId: a.id,
          submittedBy: userId,
          method: a.feeMethod,
          reference: a.feeReference,
          receiptKey: a.feeReceiptKey,
          amountSantim: seenFeeSantim ?? 0,
          status: "to_refund",
          note: "Paid before the opening fee was removed: send it back (check the amount on the receipt).",
          decidedAt: sql`now()`,
        });

      // When manual staff approval is off (and no opening fee receipt needs checking), create the
      // shop right away so the seller can add products and sell immediately.
      if (!rules.approval && fee.dueSantim === 0) {
        const created = await createShopFromApplicationTx(tx, sent!, u, null, {
          action: "application.auto_approve",
          auto: true,
        });
        return { sent: created.application, rules, approvedCode: created.code };
      }

      await tx.insert(auditLog).values({
        actorUserId: userId,
        action: resent ? "application.resend" : "application.submit",
        target: `application:${a.id}`,
      });
      await queueMessage(tx, {
        chatId: userId,
        dedupeKey: `app${a.id}:sent:${Date.now()}`,
        text: both(
          `We got your application for ${a.shopName}. ` +
            `We check every business by hand and will message you here, usually within one working day.`,
          `ለ${a.shopName} ያቀረቡትን ማመልከቻ ተቀብለናል። ` +
            `እያንዳንዱን ንግድ በእጅ እናጣራለን፤ ብዙውን ጊዜ በአንድ የሥራ ቀን ውስጥ እዚህ መልእክት እንልክልዎታለን።`,
        ),
      });
      // Those who decide on requests; support staff only look (plan section 4.3).
      const staff = await tx
        .select({ userId: platformStaff.userId })
        .from(platformStaff)
        .where(inArray(platformStaff.role, ["super_admin", "reviewer"]));
      for (const s of staff) {
        await queueMessage(tx, {
          chatId: s.userId,
          dedupeKey: `app${a.id}:staff:${s.userId}:${Date.now()}`,
          text: both(
            `${resent ? "Updated" : "New"} shop request: ${a.shopName} (${a.city}).` +
              (a.proof === "id" ? " No licence, ID photo instead." : ""),
            `${resent ? "የተስተካከለ" : "አዲስ"} የሱቅ ጥያቄ፦ ${a.shopName} (${a.city})።` +
              (a.proof === "id" ? " የንግድ ፈቃድ የለም፤ በምትኩ የመታወቂያ ፎቶ።" : ""),
          ),
          buttons: [[{ text: both("Open", "ክፈት"), url: adminRequestLink(env.TELEGRAM_BOT_USERNAME, a.id) }]],
        });
      }
      return { sent: sent!, rules, approvedCode: null as string | null };
    })
    .catch((err: unknown) => {
      if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
      throw err;
    });
  await prunePapers(sent.id, [
    sent.proofKey,
    sent.shopPhotoKey,
    sent.feeReceiptKey,
    ...(await paymentReceipts(sent.id)),
  ]);
  return view(sent, u, await feeFor(sent), rules, approvedCode);
}

/**
 * The opening fee as a payment staff check with the request. One waiting payment per
 * application: a resend after "ask for more" updates it (say, with a corrected number).
 */
async function recordOpeningFee(tx: Conn, a: Application, userId: number, amountSantim: number) {
  const [waiting] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(eq(payments.applicationId, a.id), eq(payments.kind, "opening"), eq(payments.status, "waiting")),
    )
    .for("update");
  const fields = {
    method: a.feeMethod!,
    reference: a.feeReference!,
    receiptKey: a.feeReceiptKey!,
    amountSantim,
  };
  if (waiting) {
    await tx
      .update(payments)
      .set({ ...fields, updatedAt: sql`now()` })
      .where(eq(payments.id, waiting.id));
  } else {
    await tx
      .insert(payments)
      .values({ kind: "opening", applicationId: a.id, submittedBy: userId, ...fields });
  }
}
