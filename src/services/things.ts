/**
 * Sell one thing (owner, 1 January 2027): a person sells something used without opening a shop.
 *
 * - Their number is checked by Telegram, and the team checks their ID once (id-check.ts).
 * - Three things waiting or on sale are free, counted by person and by number. One more costs the
 *   team's fee, paid like a plan: a payments row of kind 'thing' that staff confirm on Payments.
 * - The team looks at each thing before buyers see it, and again when its words or photos change, or
 *   its price by a lot. It is on sale for 30 days; before the end the bot asks if it still is.
 * - A person banned from selling is never shown: the lists leave them out while the ban runs, and
 *   their things come back by themselves when it ends.
 */
import { and, asc, count, desc, eq, inArray, lt, ne, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  cheatFlags,
  CONDITIONS,
  idChecks,
  payments,
  platformSettings,
  platformStaff,
  questionThreads,
  reports,
  thingPhotos,
  things,
  users,
  type Condition,
  type ThingStatus,
} from "../db/schema";
import { env } from "../env";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { basesAmharic, cleanText, isAmharic, stemLatin, tokensOf } from "../lib/find-text";
import { AREAS, areasIn, CATEGORIES, categoryOf } from "../lib/find-words";
import { newProductPublicId } from "../lib/ids";
import { photoHash } from "../lib/photo-hash";
import { sharedRateLimit } from "../lib/rate-limit";
import { errorIn } from "../lib/i18n-errors";
import { both, dayBoth, etbBoth, type Both } from "../lib/say";
import { adminPaymentLink, adminThingLink, sellLink, thingLink } from "../lib/start-param";
import { cutText, withoutNumbers } from "../lib/text";
import { addFlag, banOf, requireNotBanned } from "./bans";
import { cleanReference, DUPLICATE, getBilling, payMethods, type Payment, type PayMethod } from "./billing";
import { watchFor } from "./find";
import { idOf, lockPerson } from "./id-check";
import { queueMessage } from "./queue";
import { reviewerName } from "./reviews";
import {
  createPersonUpload,
  deleteObjects,
  mediaUrl,
  objectExists,
  paperExists,
  personKeyOk,
  readPublicImage,
  type ImageType,
} from "./storage";
import { isOn, requireOn } from "./switches";
import type { User } from "./users";

/** On sale this long, each time. */
export const THING_DAYS = 30;
/** "Is it still for sale?" goes out this long before the end. */
export const ASK_DAYS = 3;
export const MAX_THING_PHOTOS = 6;
/** Sent or changed things that the team has to look at, per person in a day. */
const SENDS_A_DAY = 20;
/** A price this far from the approved one is looked at again. */
const PRICE_MOVE = 0.2;
const PAGE = 24;
const BOT = env.TELEGRAM_BOT_USERNAME;

type Thing = typeof things.$inferSelect;
/** Who can do what on the team's pages. */
export const THING_CHECKERS = ["super_admin", "reviewer"] as const;

/** Kinds a person can sell: everything the search knows, except renting a car out. */
export const THING_KINDS = CATEGORIES.filter((c) => c.key !== "car_rental").map((c) => ({
  key: c.key,
  label: c.label,
  icon: c.icon,
}));
export const thingAreas = () => [...AREAS].map(([key, label]) => ({ key, label }));
const areaLabel = (area: string): Both => AREAS.get(area) ?? both(area, area);
const kindLabel = (key: string): Both => categoryOf(key)?.label ?? both(key, key);

// ── The team's numbers ───────────────────────────────────────

export interface SellSettings {
  /** Things waiting or on sale without paying. */
  free: number;
  /** What one more costs; 0 = more isn't possible. */
  feeSantim: number;
}
const KEY = "sell_one";
export const SELL_DEFAULTS: SellSettings = { free: 3, feeSantim: 0 };

export async function getSellSettings(conn: Conn = db): Promise<SellSettings> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  return { ...SELL_DEFAULTS, ...((row?.value as Partial<SellSettings> | undefined) ?? {}) };
}

/** Super admin only (checked by the route). */
export async function setSellSettings(actorId: number, patch: Partial<SellSettings>) {
  return db.transaction(async (tx) => {
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: {}, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    await tx.execute(sql`select 1 from platform_settings where key = ${KEY} for update`);
    const next = { ...(await getSellSettings(tx)), ...patch };
    await tx
      .update(platformSettings)
      .set({ value: next, updatedBy: actorId, updatedAt: sql`now()` })
      .where(eq(platformSettings.key, KEY));
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.sell_settings",
      target: "setting:sell_one",
      data: { ...next },
    });
    return next;
  });
}

// ── What is typed ────────────────────────────────────────────

export interface ThingInput {
  name: string;
  priceSantim: number;
  talks: boolean;
  category: string;
  condition: Condition;
  area: string;
  description?: string | null;
  showPhone: boolean;
  photos: string[];
}
export interface FeeInput {
  method: PayMethod;
  reference: string;
  receiptKey: string;
  amountSantim: number;
}

/** The words a thing is found by: " iphone 12 ስልኮች bole …", each word also in its plain form. */
export function searchWords(t: { name: string; category: string; area: string }): string {
  const c = categoryOf(t.category);
  const area = areaLabel(t.area);
  const all = new Set<string>();
  for (const { text } of tokensOf(
    [t.name, c?.label.en, c?.label.am, c?.names.replace(/,/g, " "), area.en, area.am].join(" "),
  ))
    for (const w of isAmharic(text) ? basesAmharic(text) : [text, stemLatin(text)]) all.add(w);
  return ` ${[...all].join(" ")} `;
}

const invalid = (field: string, message = "Please check the form.", what = "Invalid") =>
  new ApiError(422, "validation_failed", message, { [field]: what });

/** `old`: photos already on the thing, which aren't new uploads. */
async function cleanThing(userId: number, raw: ThingInput, old: string[] = []) {
  const name = cutText(raw.name.replace(/\s+/g, " ").trim(), 80).trim();
  if (name.length < 3) throw invalid("name", "Write what it is.", "Needed");
  if (!Number.isInteger(raw.priceSantim) || raw.priceSantim < 100 || raw.priceSantim > 100_000_000_000)
    throw invalid("price", "Write the price in birr.", "Needed");
  if (!THING_KINDS.some((k) => k.key === raw.category)) throw invalid("category");
  if (!CONDITIONS.includes(raw.condition)) throw invalid("condition");
  const typed = cutText(raw.area.replace(/\s+/g, " ").trim(), 40).trim();
  // "Bole" and "ቦሌ" are kept as the same place; anything else stays as typed.
  const known = AREAS.has(typed) ? typed : areasIn(typed).length === 1 ? areasIn(typed)[0]! : null;
  const area =
    known &&
    (AREAS.has(typed) ||
      [AREAS.get(known)!.en, AREAS.get(known)!.am].some((w) => cleanText(w) === cleanText(typed)))
      ? known
      : typed;
  if (area.length < 2) throw invalid("area", "Write the area it is in.", "Needed");
  const photos = [...new Set(raw.photos)];
  if (photos.length < 1 || photos.length > MAX_THING_PHOTOS)
    throw invalid("photos", "Add 1 to 6 photos.", "Needed");
  for (const key of photos)
    if (!old.includes(key) && (!personKeyOk(key, "thing", userId) || !(await objectExists(key))))
      throw invalid("photos", "A photo didn't arrive. Add it again.");
  const description = cutText((raw.description ?? "").replace(/[ \t]+/g, " ").trim(), 1000).trim() || null;
  return {
    fields: {
      name,
      description,
      priceSantim: raw.priceSantim,
      talks: raw.talks,
      category: raw.category,
      condition: raw.condition,
      area,
      showPhone: raw.showPhone,
      searchText: searchWords({ name, category: raw.category, area }),
    },
    photos,
  };
}

function mustHavePhone(user: User) {
  if (!user.phone || !user.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number first. Telegram checks it.");
}

export async function createThingUpload(user: User, kind: "thing" | "fee", contentType: ImageType) {
  await requireOn("sell_one");
  mustHavePhone(user);
  await requireNotBanned(user, "sell");
  return createPersonUpload(user.id, kind, contentType);
}

// ── A place to sell ──────────────────────────────────────────

/** Things that take a free place: waiting or on sale, by this account or with this number. */
async function placesUsed(user: Pick<User, "id" | "phone">, conn: Conn, without = 0): Promise<number> {
  const [r] = await conn.execute<{ n: number }>(sql`
    select count(*)::int as n from things
    where not extra and id <> ${without}
      and (status = 'waiting' or (status = 'live' and ends_at > now()))
      and (seller_id = ${user.id} or phone = ${user.phone})`);
  return r?.n ?? 0;
}

/** Locks the person and their number, and says no to anyone who can't sell. */
async function lockSeller(tx: Tx, user: User) {
  await lockPerson(tx, user);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:thing:" + user.phone}))`);
  await requireNotBanned(user, "sell", tx);
}

/** The ID is sent or checked with the number they have now. Locked against the team's answer. */
async function needId(tx: Tx, user: User) {
  const [row] = await tx.select().from(idChecks).where(eq(idChecks.userId, user.id)).for("share");
  if (!row || row.phone !== user.phone || !["waiting", "approved"].includes(row.status))
    throw new ApiError(409, "conflict", "Send a photo of your ID first.", { id: "Needed" });
}

/** A free place, or a checked fee. Null: free. */
async function placeOrFee(tx: Tx, user: User, without: number, fee: FeeInput | undefined) {
  const s = await getSellSettings(tx);
  if ((await placesUsed(user, tx, without)) < s.free) return null;
  if (s.feeSantim <= 0)
    throw new ApiError(409, "conflict", "You have all your things on sale already. Mark one as sold first.", {
      place: "Full",
    });
  if (!fee)
    throw new ApiError(409, "conflict", "One more thing costs a fee.", {
      fee: "Due",
      amountSantim: s.feeSantim,
    });
  if (fee.amountSantim !== s.feeSantim)
    throw new ApiError(409, "conflict", "The fee changed. Check it and send again.", {
      amount: "Changed",
      amountSantim: s.feeSantim,
    });
  const billing = await getBilling(tx);
  if (!payMethods(billing).includes(fee.method)) throw invalid("method", "Choose how you paid.");
  return { ...fee, reference: cleanReference(fee.reference) };
}

async function checkReceipt(userId: number, fee: FeeInput | undefined) {
  if (fee && (!personKeyOk(fee.receiptKey, "fee", userId) || !(await paperExists(fee.receiptKey, true))))
    throw invalid("receiptKey", "The photo didn't arrive. Add it again.", "Missing");
}

async function savePayment(tx: Tx, user: User, thing: { id: number; name: string }, fee: FeeInput) {
  const [pay] = await tx
    .insert(payments)
    .values({
      kind: "thing",
      thingId: thing.id,
      amountSantim: fee.amountSantim,
      method: fee.method,
      reference: fee.reference,
      receiptKey: fee.receiptKey,
      submittedBy: user.id,
    })
    .returning({ id: payments.id });
  const amount = etbBoth(fee.amountSantim);
  for (const id of await checkers(tx))
    await queueMessage(tx, {
      chatId: id,
      dedupeKey: `pay${pay!.id}:staff:${id}`,
      text: both(
        `New payment to check: ${amount.en} to sell "${thing.name}" without a shop.`,
        `የሚረጋገጥ አዲስ ክፍያ፦ «${thing.name}»ን ያለ ሱቅ ለመሸጥ ${amount.am}።`,
      ),
      buttons: [[{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(BOT, pay!.id) }]],
    });
}

async function checkers(conn: Conn) {
  const rows = await conn
    .select({ id: platformStaff.userId })
    .from(platformStaff)
    .where(inArray(platformStaff.role, [...THING_CHECKERS]));
  return rows.map((r) => r.id);
}

/** What a seller can't put right: the money is sent by then, so it must go back. */
const LOST_FEE =
  "This can't go on sale now. We will send your fee back. The reason is in our message to you.";
const cantGoOn = (err: ApiError) =>
  [403, 409, 503].includes(err.status) &&
  err.fields?.amount !== "Changed" &&
  err.fields?.payment !== "Waiting" &&
  err.fields?.fee !== "Back";

/**
 * The fee was sent, and meanwhile the thing can't go on sale: the ID was refused, the person was
 * banned, selling was paused. The money goes on the list to send back, with the reason.
 */
async function keepFee(
  user: User,
  thing: (tx: Tx) => Promise<Thing | null>,
  fee: FeeInput,
  why: ApiError,
): Promise<never> {
  const reason = why.message.slice(0, 200);
  await db
    .transaction(async (tx) => {
      const t = await thing(tx);
      if (!t) throw why;
      await feeBack(
        tx,
        user,
        t,
        fee,
        reason,
        both(
          `"${t.name}" can't go on sale now.\n\n${reason}\n\nWe will send your fee back.`,
          `«${t.name}» አሁን ለሽያጭ ሊቀርብ አይችልም።\n\n${errorIn("am", reason)}\n\nክፍያዎን መልሰን እንልካለን።`,
        ),
      );
    })
    .catch((err) => {
      if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
      // Nothing is kept: with another photo they can send it again, and hear the reason then.
      if (isUniqueViolation(err, "thing_photos_key_unique"))
        throw invalid("photos", "A photo is already on another thing. Take a new one.");
      throw err;
    });
  throw new ApiError(409, "conflict", LOST_FEE, { fee: "Back" });
}

/** Writes down a fee that isn't needed, to check and send back, and tells both sides. */
async function feeBack(
  tx: Tx,
  user: User,
  t: { id: number; publicId: string; name: string },
  fee: FeeInput,
  note: string,
  say: Both,
) {
  const [pay] = await tx
    .insert(payments)
    .values({
      kind: "thing",
      thingId: t.id,
      amountSantim: fee.amountSantim,
      method: fee.method,
      reference: cleanReference(fee.reference),
      receiptKey: fee.receiptKey,
      submittedBy: user.id,
      status: "to_refund",
      note,
    })
    .returning({ id: payments.id });
  await queueMessage(tx, {
    chatId: user.id,
    dedupeKey: `pay${pay!.id}:back:${user.id}`,
    text: say,
    buttons: [[{ text: both("Open", "ክፈት"), url: sellLink(BOT) }]],
  });
  const sum = etbBoth(fee.amountSantim);
  for (const id of await checkers(tx))
    await queueMessage(tx, {
      chatId: id,
      dedupeKey: `pay${pay!.id}:staff:${id}`,
      text: both(
        `Fee to send back: ${sum.en} for "${t.name}", sold without a shop. Check that it arrived, then send it back. ${note}`,
        `የሚመለስ ክፍያ፦ ያለ ሱቅ ለሚሸጠው «${t.name}» ${sum.am}። መድረሱን ያረጋግጡና ይመልሱ። ${errorIn("am", note)}`,
      ),
      buttons: [[{ text: both("Check it", "ይመልከቱ"), url: adminPaymentLink(BOT, pay!.id) }]],
    });
}
const FREE_NOW = "One of your free places is open, so this costs nothing.";
const freeNow = (name: string) =>
  both(
    `You have a free place, so "${name}" costs nothing. We will send your fee back.`,
    `ነፃ ቦታ ስላለዎት «${name}» ምንም አያስከፍልም። ክፍያዎን መልሰን እንልካለን።`,
  );

/** At most one message an hour to each checker, however many things come in. */
async function tellCheckers(tx: Tx, thing: { id: number; name: string }) {
  const hour = Math.floor(Date.now() / 3_600_000);
  for (const id of await checkers(tx))
    await queueMessage(tx, {
      chatId: id,
      dedupeKey: `thing:staff:${hour}:${id}`,
      text: both(
        `Someone wants to sell "${thing.name}" without a shop. Please check it.`,
        `አንድ ሰው «${thing.name}»ን ያለ ሱቅ መሸጥ ይፈልጋል። እባክዎ ይመልከቱት።`,
      ),
      buttons: [[{ text: both("Check it", "ይመልከቱ"), url: adminThingLink(BOT, thing.id) }]],
    });
}

async function sendLimit(userId: number) {
  const r = await sharedRateLimit(`thing-send:${userId}`, { limit: SENDS_A_DAY, windowMs: 86_400_000 });
  if (!r.ok) throw new ApiError(429, "rate_limited", "That's a lot for one day. Please try again tomorrow.");
}

const putPhotos = async (tx: Tx, thingId: number, keys: string[]) => {
  await tx.insert(thingPhotos).values(keys.map((key, sort) => ({ thingId, key, sort })));
};

/** A new thing. Sent twice with the same form key, it is saved once. */
export async function createThing(user: User, raw: ThingInput & { clientKey: string; fee?: FeeInput }) {
  mustHavePhone(user);
  if (!raw.fee) await requireOn("sell_one");
  const sameForm = async (conn: Conn) => {
    const [had] = await conn
      .select({ publicId: things.publicId, status: things.status })
      .from(things)
      .where(and(eq(things.sellerId, user.id), eq(things.clientKey, raw.clientKey)));
    // Kept only for the fee that goes back (keepFee): sent again, it gets the same answer.
    if (raw.fee && had?.status === "declined") throw new ApiError(409, "conflict", LOST_FEE, { fee: "Back" });
    return had?.publicId;
  };
  const had = await sameForm(db);
  if (had) return had;
  if (!raw.fee) await requireNotBanned(user, "sell");
  const { fields, photos } = await cleanThing(user.id, raw);
  await checkReceipt(user.id, raw.fee);
  await sendLimit(user.id);
  const row = { sellerId: user.id, phone: user.phone, ...fields, clientKey: raw.clientKey };
  try {
    return await db.transaction(async (tx) => {
      if (raw.fee) await requireOn("sell_one", tx);
      await lockSeller(tx, user);
      const again = await sameForm(tx);
      if (again) return again;
      await needId(tx, user);
      const fee = await placeOrFee(tx, user, 0, raw.fee);
      const [t] = await tx
        .insert(things)
        .values({
          ...row,
          publicId: newProductPublicId(),
          status: fee ? "unpaid" : "waiting",
          extra: fee !== null,
        })
        .returning();
      await putPhotos(tx, t!.id, photos);
      if (fee) await savePayment(tx, user, t!, fee);
      else await tellCheckers(tx, t!);
      if (raw.fee && !fee) await feeBack(tx, user, t!, raw.fee, FREE_NOW, freeNow(t!.name));
      return t!.publicId;
    });
  } catch (err) {
    if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
    if (isUniqueViolation(err, "thing_photos_key_unique"))
      throw invalid("photos", "A photo is already on another thing. Take a new one.");
    if (raw.fee && err instanceof ApiError && cantGoOn(err))
      return keepFee(
        user,
        async (tx) => {
          const [t] = await tx
            .insert(things)
            .values({
              ...row,
              publicId: newProductPublicId(),
              status: "declined",
              note: err.message.slice(0, 300),
            })
            .onConflictDoNothing()
            .returning();
          if (t) await putPhotos(tx, t.id, photos);
          return t ?? null;
        },
        raw.fee,
        err,
      );
    throw err;
  }
}

async function mine(tx: Tx, user: User, publicId: string): Promise<Thing> {
  const [t] = await tx
    .select()
    .from(things)
    .where(and(eq(things.publicId, publicId), eq(things.sellerId, user.id)))
    .for("update");
  if (!t || t.status === "removed") throw new ApiError(404, "not_found", "This thing wasn't found.");
  return t;
}

/**
 * Changes a thing. New words or photos, or a price far from the approved one, send it back to the
 * team; the rest shows at once. Saving one the team said no to sends it again.
 */
export async function updateThing(user: User, publicId: string, raw: ThingInput) {
  await requireOn("sell_one");
  mustHavePhone(user);
  const [now] = await db
    .select({ id: things.id })
    .from(things)
    .where(and(eq(things.publicId, publicId), eq(things.sellerId, user.id)));
  if (!now) throw new ApiError(404, "not_found", "This thing wasn't found.");
  const have = await photosOf([now.id]);
  const old = (have.get(now.id) ?? []).map((p) => p.key);
  const { fields, photos } = await cleanThing(user.id, raw, old);
  const r = await db
    .transaction(async (tx) => {
      await lockSeller(tx, user);
      const t = await mine(tx, user, publicId);
      if (t.status === "sold") throw new ApiError(409, "conflict", "This is already sold.");
      const before = ((await photosOf([t.id], tx)).get(t.id) ?? []).map((p) => p.key);
      const newPhotos = photos.some((k) => !before.includes(k));
      const far =
        t.okPriceSantim !== null &&
        Math.abs(fields.priceSantim - t.okPriceSantim) > t.okPriceSantim * PRICE_MOVE;
      const look =
        newPhotos ||
        far ||
        fields.name !== t.name ||
        fields.description !== t.description ||
        // Both are shown to everyone, and the area is typed freely.
        fields.area !== t.area ||
        fields.condition !== t.condition ||
        fields.category !== t.category;
      const ok = t.ok && !look;
      let status: ThingStatus = t.status;
      const extra = t.extra;
      if (t.status === "declined") status = "waiting";
      else if (t.status === "live" && !ok) status = "waiting";
      const send = status === "waiting" && t.status !== "waiting";
      if (send) {
        await needId(tx, user);
        // A paid place is kept; a free one may have been given to another thing meanwhile.
        if (!extra && (await placesUsed(user, tx, t.id)) >= (await getSellSettings(tx)).free)
          throw new ApiError(
            409,
            "conflict",
            "You have all your things on sale already. Mark one as sold first.",
            { place: "Full" },
          );
      }
      const gone = before.filter((k) => !photos.includes(k));
      if (gone.length)
        await tx
          .delete(thingPhotos)
          .where(and(eq(thingPhotos.thingId, t.id), inArray(thingPhotos.key, gone)));
      for (const [sort, key] of photos.entries())
        if (before.includes(key)) await tx.update(thingPhotos).set({ sort }).where(eq(thingPhotos.key, key));
        else await tx.insert(thingPhotos).values({ thingId: t.id, key, sort });
      await tx
        .update(things)
        .set({
          ...fields,
          phone: user.phone,
          ok,
          status,
          extra,
          ...(send ? { sentAt: sql`now()`, note: null } : {}),
          ...(newPhotos ? { comparedAt: null } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(things.id, t.id));
      if (send) await tellCheckers(tx, { id: t.id, name: fields.name });
      return { gone, send, checking: status === "waiting" };
    })
    .catch((err) => {
      if (isUniqueViolation(err, "thing_photos_key_unique"))
        throw invalid("photos", "A photo is already on another thing. Take a new one.");
      throw err;
    });
  if (r.gone.length) await deleteObjects(r.gone);
  return { checking: r.checking };
}

const inDays = (days: number) => sql`now() + make_interval(days => ${days})`;

/** Another 30 days, for one that ended or is about to. In a paid place, only once it ended. */
export async function renewThing(user: User, publicId: string, fee?: FeeInput) {
  mustHavePhone(user);
  if (!fee) await requireOn("sell_one");
  await checkReceipt(user.id, fee);
  if (fee) await sendLimit(user.id);
  return db
    .transaction(async (tx) => {
      if (fee) await requireOn("sell_one", tx);
      await lockSeller(tx, user);
      const t = await mine(tx, user, publicId);
      const running = t.status === "live" && t.endsAt!.getTime() > Date.now();
      if (!running && !["live", "ended", "unpaid"].includes(t.status))
        throw new ApiError(409, "conflict", "Only something that ended can go on sale again.");
      if (running && t.extra)
        throw new ApiError(409, "conflict", "You paid for these days. You can renew it when they end.");
      if (t.status === "unpaid") {
        const [waits] = await tx
          .select({ id: payments.id })
          .from(payments)
          .where(and(eq(payments.thingId, t.id), eq(payments.status, "waiting")));
        if (waits)
          throw new ApiError(409, "conflict", "Your payment is already being checked.", {
            payment: "Waiting",
          });
      }
      await needId(tx, user);
      const paid = running ? null : await placeOrFee(tx, user, t.id, fee);
      const status: ThingStatus = paid ? "unpaid" : t.ok ? "live" : "waiting";
      await tx
        .update(things)
        .set({
          status,
          phone: user.phone,
          extra: paid !== null,
          askedAt: null,
          ...(status === "live" ? { endsAt: inDays(THING_DAYS) } : {}),
          ...(status === "waiting" ? { sentAt: sql`now()` } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(things.id, t.id));
      if (paid) await savePayment(tx, user, t, paid);
      else if (status === "waiting") await tellCheckers(tx, t);
      if (fee && !paid) await feeBack(tx, user, t, fee, FREE_NOW, freeNow(t.name));
      return { status };
    })
    .catch((err) => {
      if (isUniqueViolation(err, "payments_reference_key")) throw DUPLICATE();
      if (fee && err instanceof ApiError && cantGoOn(err))
        return keepFee(user, (tx) => mine(tx, user, publicId), fee, err);
      throw err;
    });
}

/** Sold, or taken off by its seller. Always possible, even with the feature off. */
export async function endThing(user: Pick<User, "id">, publicId: string, how: "sold" | "removed") {
  const rows = await db
    .update(things)
    .set({ status: how, updatedAt: sql`now()` })
    .where(
      and(
        eq(things.publicId, publicId),
        eq(things.sellerId, user.id),
        how === "sold"
          ? inArray(things.status, ["live", "ended", "waiting"])
          : sql`${things.status} <> 'removed'`,
      ),
    )
    .returning({ id: things.id });
  if (!rows.length) throw new ApiError(404, "not_found", "This thing wasn't found.");
}

/** "Still for sale" and "Sold" under the bot's message. Null: not theirs, or already over. */
export async function answerFromBot(userId: number, id: number, sold: boolean): Promise<Both | null> {
  const [t] = await db
    .select({ publicId: things.publicId, status: things.status })
    .from(things)
    .where(and(eq(things.id, id), eq(things.sellerId, userId)));
  if (!t || (t.status !== "live" && t.status !== "ended")) return null;
  if (sold) {
    await endThing({ id: userId }, t.publicId, "sold");
    return both("Marked as sold ✓", "እንደተሸጠ ተመዝግቧል ✓");
  }
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  const r = await renewThing(user!, t.publicId);
  return r.status === "live"
    ? both(`On sale for ${THING_DAYS} more days ✓`, `ለተጨማሪ ${THING_DAYS} ቀን ይሸጣል ✓`)
    : both("Our team looks at it first ✓", "በመጀመሪያ ቡድናችን ያየዋል ✓");
}

// ── The fee (Payments page) ──────────────────────────────────

/** Staff confirmed the money. The payment row is locked by billing.ts, which saves its state. */
export async function feeConfirmed(tx: Tx, p: Payment) {
  const [t] = await tx.select().from(things).where(eq(things.id, p.thingId!)).for("update");
  const [id] = t
    ? await tx.select({ status: idChecks.status }).from(idChecks).where(eq(idChecks.userId, t.sellerId))
    : [];
  // Without an accepted ID nothing of theirs can be sold: the fee goes back instead.
  if (!t || t.status !== "unpaid" || id?.status === "declined")
    throw new ApiError(
      409,
      "conflict",
      'This thing was taken off. Reject this payment with "Money received, send it back" on.',
    );
  const live = t.ok;
  const [next] = await tx
    .update(things)
    .set(
      live
        ? { status: "live", endsAt: inDays(THING_DAYS), askedAt: null, updatedAt: sql`now()` }
        : { status: "waiting", sentAt: sql`now()`, updatedAt: sql`now()` },
    )
    .where(eq(things.id, t.id))
    .returning();
  if (!live) await tellCheckers(tx, t);
  await queueMessage(tx, {
    chatId: p.submittedBy,
    dedupeKey: `pay${p.id}:confirmed:${p.submittedBy}`,
    text: live
      ? both(
          `Payment received, thank you. "${t.name}" is on sale until ${dayBoth(next!.endsAt!).en}.`,
          `ክፍያው ደርሷል፣ እናመሰግናለን። «${t.name}» እስከ ${dayBoth(next!.endsAt!).am} ይሸጣል።`,
        )
      : both(
          `Payment received, thank you. Our team looks at "${t.name}" next, and then buyers see it.`,
          `ክፍያው ደርሷል፣ እናመሰግናለን። ቀጥሎ ቡድናችን «${t.name}»ን ያየዋል፤ ከዚያ ገዢዎች ያዩታል።`,
        ),
    buttons: [[{ text: MY_THINGS, url: sellLink(BOT) }]],
  });
  return next!.endsAt;
}
const MY_THINGS = both("My things", "የምሸጣቸው");

/** Staff said no to the payment. The thing stays and can be paid for again. */
export async function feeRejected(tx: Tx, p: Payment, reason: string, refund: boolean) {
  await queueMessage(tx, {
    chatId: p.submittedBy,
    dedupeKey: `pay${p.id}:rejected:${p.submittedBy}`,
    text: refund
      ? both(
          `We received your payment to sell one more thing but can't use it.\n\nReason: ${reason}\n\nWe will send the money back to you.`,
          `አንድ ተጨማሪ ዕቃ ለመሸጥ የላኩትን ክፍያ ተቀብለናል፣ ግን ልንጠቀምበት አንችልም።\n\nምክንያት፦ ${reason}\n\nገንዘቡን መልሰን እንልክልዎታለን።`,
        )
      : both(
          `We couldn't confirm your payment to sell one more thing.\n\nReason: ${reason}\n\nYou can send it again with the right details.`,
          `አንድ ተጨማሪ ዕቃ ለመሸጥ የላኩትን ክፍያ ማረጋገጥ አልቻልንም።\n\nምክንያት፦ ${reason}\n\nትክክለኛውን መረጃ አስገብተው እንደገና መላክ ይችላሉ።`,
        ),
    buttons: [[{ text: MY_THINGS, url: sellLink(BOT) }]],
  });
}

// ── What buyers see ──────────────────────────────────────────

/** On sale now, by someone who isn't banned from selling. `t` is things, `u` its seller. */
export const ON_SALE = sql`t.status = 'live' and t.ends_at > now() and not exists (
  select 1 from bans b left join users bu on bu.id = b.user_id
  where b.lifted_at is null and (b.until is null or b.until > now()) and 'sell' = any(b.areas)
    and (b.user_id = t.seller_id or b.phone in (t.phone, u.phone) or bu.phone = u.phone))`;

type Photo = { thingId: number; key: string };
async function photosOf(ids: number[], conn: Conn = db): Promise<Map<number, Photo[]>> {
  const out = new Map<number, Photo[]>();
  if (!ids.length) return out;
  const rows = await conn
    .select({ thingId: thingPhotos.thingId, key: thingPhotos.key })
    .from(thingPhotos)
    .where(and(inArray(thingPhotos.thingId, ids), sql`${thingPhotos.key} is not null`))
    .orderBy(asc(thingPhotos.thingId), asc(thingPhotos.sort), asc(thingPhotos.id));
  for (const r of rows) out.set(r.thingId, [...(out.get(r.thingId) ?? []), r as Photo]);
  return out;
}
/** The first photo's key, for the share card and the web page's preview. */
export const coverOf = async (id: number) => (await photosOf([id])).get(id)?.[0]?.key ?? null;
const urlsOf = (photos: Photo[] | undefined) =>
  (photos ?? []).flatMap((p) => {
    const url = mediaUrl(p.key);
    return url ? [url] : [];
  });

const card = (t: Thing, photos: Photo[] | undefined) => ({
  id: t.publicId,
  name: t.name,
  priceSantim: t.priceSantim,
  talks: t.talks,
  category: t.category,
  condition: t.condition,
  area: areaLabel(t.area),
  photo: urlsOf(photos)[0] ?? null,
});

/** Every word typed has to be in the thing's words, each in any of its plain forms. */
function matching(q: string): SQL[] {
  return tokensOf(q)
    .slice(0, 8)
    .map(({ text }) => {
      const forms = isAmharic(text) ? basesAmharic(text) : [stemLatin(text)];
      return sql`(${sql.join(
        forms.map((f) => sql`t.search_text like ${`% ${f.replace(/[%_\\]/g, "\\$&")}%`}`),
        sql` or `,
      )})`;
    });
}

/** "From people": what is on sale, newest first, with how many there are of each kind. */
export async function listThings(opts: { q?: string; category?: string; after?: number; limit?: number }) {
  const limit = opts.limit ?? PAGE;
  if (!(await isOn("sell_one"))) return { things: [], next: null, kinds: [], total: 0 };
  const words = matching(opts.q ?? "");
  const base = sql`from things t join users u on u.id = t.seller_id where ${sql.join([ON_SALE, ...words], sql` and `)}`;
  const ids = await db.execute<{ id: number }>(sql`
    select t.id ${base}
      ${opts.category ? sql`and t.category = ${opts.category}` : sql``}
      ${opts.after ? sql`and t.id < ${opts.after}` : sql``}
    order by t.id desc limit ${limit + 1}`);
  const page = ids.slice(0, limit).map((r) => r.id);
  const counts = opts.after
    ? []
    : await db.execute<{ category: string; n: number }>(
        sql`select t.category, count(*)::int as n ${base} group by 1 order by 2 desc, 1`,
      );
  const rows = page.length ? await db.select().from(things).where(inArray(things.id, page)) : [];
  const photos = await photosOf(page);
  const byId = new Map(rows.map((t) => [t.id, t]));
  return {
    things: page.map((id) => card(byId.get(id)!, photos.get(id))),
    next: ids.length > limit ? page[page.length - 1]! : null,
    kinds: counts.map((c) => ({ key: c.category, label: kindLabel(c.category), count: c.n })),
    total: counts.reduce((n, c) => n + c.n, 0),
  };
}

/** One thing that buyers can see now, or null. */
export async function shownThing(publicId: string, conn: Conn = db): Promise<Thing | null> {
  if (!(await isOn("sell_one", conn))) return null;
  const [r] = await conn.execute<{ id: number }>(sql`
    select t.id from things t join users u on u.id = t.seller_id
    where t.public_id = ${publicId} and ${ON_SALE}`);
  if (!r) return null;
  const [t] = await conn.select().from(things).where(eq(things.id, r.id));
  return t ?? null;
}

/** Everything a buyer or the website may know about a thing. Never the phone number. */
export async function thingView(t: Thing) {
  const [seller] = await db.select().from(users).where(eq(users.id, t.sellerId));
  const [sold] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(things)
    .where(and(eq(things.sellerId, t.sellerId), eq(things.status, "sold")));
  return {
    ...card(t, undefined),
    kind: kindLabel(t.category),
    photos: urlsOf((await photosOf([t.id])).get(t.id)),
    description: t.description,
    hasPhone: t.showPhone && Boolean(seller!.phone),
    at: (t.decidedAt ?? t.createdAt).toISOString(),
    endsAt: t.endsAt?.toISOString() ?? null,
    seller: {
      name: reviewerName(seller!.firstName, seller!.lastName),
      since: seller!.createdAt.toISOString(),
      sold: sold?.n ?? 0,
    },
  };
}

export async function thingPage(viewer: Pick<User, "id">, publicId: string) {
  const t = await shownThing(publicId);
  if (!t) throw new ApiError(404, "not_found", "This isn't for sale any more.");
  const own = t.sellerId === viewer.id;
  // Each person once a day.
  if (
    !own &&
    (await sharedRateLimit(`thing-open:${t.id}:${viewer.id}`, { limit: 1, windowMs: 86_400_000 })).ok
  )
    await db
      .update(things)
      .set({ opened: sql`${things.opened} + 1` })
      .where(eq(things.id, t.id));
  return { ...(await thingView(t)), own };
}

const withoutNumbersIn = (x: Both): Both => both(withoutNumbers(x.en), withoutNumbers(x.am));

/** For the website: no name, and no phone number even if one was typed into the words. */
export async function webThing(publicId: string) {
  const t = await shownThing(publicId);
  if (!t) return null;
  const photos = (await photosOf([t.id])).get(t.id);
  return {
    id: t.publicId,
    name: withoutNumbers(t.name),
    description: t.description && withoutNumbers(t.description),
    priceSantim: t.priceSantim,
    talks: t.talks,
    condition: t.condition,
    kind: kindLabel(t.category),
    area: withoutNumbersIn(areaLabel(t.area)),
    photos: urlsOf(photos),
    photoKey: photos?.[0]?.key ?? null,
  };
}
export async function sitemapThings() {
  if (!(await isOn("sell_one")) || !(await isOn("marketplace"))) return [];
  const rows = await db.execute<{ id: string; at: string }>(sql`
    select t.public_id as id, t.updated_at as at from things t join users u on u.id = t.seller_id
    where ${ON_SALE} order by t.id desc limit 10000`);
  return rows.map((r) => ({ id: r.id, updatedAt: new Date(r.at) }));
}

/** The number, only when the seller shows it, and not to someone collecting numbers. */
export async function thingPhone(viewer: Pick<User, "id">, publicId: string) {
  const t = await shownThing(publicId);
  if (!t || !t.showPhone) throw new ApiError(404, "not_found", "This isn't for sale any more.");
  const r = await sharedRateLimit(`thing-phone:${viewer.id}`, { limit: 30, windowMs: 86_400_000 });
  if (!r.ok) throw new ApiError(429, "rate_limited", "That's a lot for one day. Please try again tomorrow.");
  const [seller] = await db.select({ phone: users.phone }).from(users).where(eq(users.id, t.sellerId));
  if (!seller?.phone) throw new ApiError(404, "not_found", "This isn't for sale any more.");
  return { phone: seller.phone };
}

// ── The seller's own list ────────────────────────────────────

const view = (t: Thing, photos: Photo[] | undefined) => ({
  ...card(t, photos),
  status: t.status === "live" && t.endsAt!.getTime() <= Date.now() ? ("ended" as const) : t.status,
  note: t.status === "declined" ? t.note : null,
  endsAt: t.endsAt?.toISOString() ?? null,
  opened: t.opened,
  extra: t.extra,
});

export async function sellPage(user: User) {
  const [settings, billing, id, used] = await Promise.all([
    getSellSettings(),
    getBilling(),
    idOf(user),
    placesUsed(user, db),
  ]);
  const rows = await db
    .select()
    .from(things)
    .where(and(eq(things.sellerId, user.id), ne(things.status, "removed")))
    .orderBy(desc(things.id))
    .limit(100);
  const photos = await photosOf(rows.map((t) => t.id));
  const pays = rows.length
    ? await db
        .select({ thingId: payments.thingId, status: payments.status, note: payments.note })
        .from(payments)
        .where(
          inArray(
            payments.thingId,
            rows.map((t) => t.id),
          ),
        )
        .orderBy(asc(payments.id))
    : [];
  const asked = rows.length
    ? await db
        .select({ id: questionThreads.targetId, n: count() })
        .from(questionThreads)
        .where(
          and(
            eq(questionThreads.kind, "thing"),
            inArray(
              questionThreads.targetId,
              rows.map((t) => t.id),
            ),
          ),
        )
        .groupBy(questionThreads.targetId)
    : [];
  return {
    phone: Boolean(user.phone && user.phoneVerifiedAt),
    id,
    free: settings.free,
    used,
    feeSantim: settings.feeSantim,
    pay: { methods: payMethods(billing), to: billing.payTo },
    days: THING_DAYS,
    things: rows.map((t) => {
      const pay = pays.filter((p) => p.thingId === t.id).pop();
      return {
        ...view(t, photos.get(t.id)),
        questions: asked.find((q) => q.id === t.id)?.n ?? 0,
        // Only while it matters: an older payment is history.
        payment: t.status === "unpaid" && pay ? { status: pay.status, note: pay.note } : null,
      };
    }),
  };
}

/** One of the seller's own, as the form needs it. */
export async function ownThing(user: User, publicId: string) {
  const [t] = await db
    .select()
    .from(things)
    .where(and(eq(things.publicId, publicId), eq(things.sellerId, user.id), ne(things.status, "removed")));
  if (!t) throw new ApiError(404, "not_found", "This thing wasn't found.");
  const photos = (await photosOf([t.id])).get(t.id) ?? [];
  return {
    ...view(t, photos),
    areaKey: t.area,
    description: t.description,
    showPhone: t.showPhone,
    photos: photos.map((p) => ({ key: p.key, url: mediaUrl(p.key) })),
  };
}

// ── What looks wrong ─────────────────────────────────────────

/** With fewer similar things than this there is nothing to compare a price with. */
const ENOUGH = 5;
/** Under this part of the middle price it is pointed out. */
const CHEAP = 0.4;
const NEW_DAYS = 7;
/** Of 128 bits, two saves of the same picture differ in a few; other pictures in about 64. */
const SAME_PHOTO = 10;

/** The middle price of items in shops and other people's things with the same words and kind. */
async function usualPrice(t: Thing): Promise<number | null> {
  const w = await watchFor(t.name, "");
  const words = matching(t.name);
  const prices = await db.execute<{ p: number }>(sql`
    (select ps.price_min as p from product_search ps
      where ${w ? sql`ps.doc @@ ${w.query}::tsquery` : sql`false`}
        and ps.category = ${t.category} and ps.price_min > 0 limit 300)
    union all
    (select t.price_santim as p from things t
      where t.id <> ${t.id} and t.seller_id <> ${t.sellerId} and t.ok and t.category = ${t.category}
        and ${words.length ? sql.join(words, sql` and `) : sql`false`} limit 300)`);
  if (prices.length < ENOUGH) return null;
  const sorted = prices.map((r) => Number(r.p)).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Things by other people with a photo that looks the same. */
async function samePhotos(t: Thing) {
  const rows = await db.execute<{ id: number; key: string | null }>(sql`
    select distinct on (o.thing_id) o.thing_id as id, o.key
    from thing_photos p
    join thing_photos o on o.thing_id <> p.thing_id and o.across is not null
      and bit_count((o.across # p.across)::bit(64)) + bit_count((o.down # p.down)::bit(64)) <= ${SAME_PHOTO}
    join things t on t.id = o.thing_id and t.seller_id <> ${t.sellerId}
      and t.phone is distinct from ${t.phone}
    where p.thing_id = ${t.id} and p.across is not null
    order by o.thing_id desc limit 5`);
  if (!rows.length) return [];
  const others = await db
    .select({ t: things, first: users.firstName, last: users.lastName })
    .from(things)
    .innerJoin(users, eq(users.id, things.sellerId))
    .where(
      inArray(
        things.id,
        rows.map((r) => r.id),
      ),
    );
  return others.map((o) => ({
    id: o.t.id,
    name: o.t.name,
    status: o.t.status,
    seller: reviewerName(o.first, o.last),
    photo: mediaUrl(rows.find((r) => r.id === o.t.id)?.key),
  }));
}

async function warningsOf(t: Thing) {
  const [usual, same, [u]] = await Promise.all([
    usualPrice(t),
    samePhotos(t),
    db
      .select({ at: users.createdAt, forgotten: users.forgottenAt })
      .from(users)
      .where(eq(users.id, t.sellerId)),
  ]);
  const since = Math.max(u!.at.getTime(), u!.forgotten?.getTime() ?? 0);
  return {
    lowPrice: usual !== null && t.priceSantim < usual * CHEAP ? { usualSantim: usual } : null,
    usedPhoto: same,
    newAccount: t.createdAt.getTime() - since < NEW_DAYS * 86_400_000,
  };
}

/** Works out what its photos look like, one after the other, and notes what looks wrong. */
export async function compareThing(id: number): Promise<void> {
  const [t] = await db.select().from(things).where(eq(things.id, id));
  if (!t || t.comparedAt) return;
  const todo = await db
    .select({ id: thingPhotos.id, key: thingPhotos.key })
    .from(thingPhotos)
    .where(
      and(eq(thingPhotos.thingId, id), sql`${thingPhotos.across} is null and ${thingPhotos.key} is not null`),
    );
  for (const p of todo) {
    const file = await readPublicImage(p.key!);
    const hash = file && (await photoHash(file));
    if (hash) await db.update(thingPhotos).set(hash).where(eq(thingPhotos.id, p.id));
  }
  const w = await warningsOf(t);
  const flag = { area: "sell" as const, about: `thing:${id}`, userId: t.sellerId };
  const data = { thing: t.publicId, name: t.name };
  if (w.lowPrice) await addFlag(db, { ...flag, kind: "low_price", data: { ...data, ...w.lowPrice } });
  if (w.usedPhoto.length)
    await addFlag(db, { ...flag, kind: "used_photo", data: { ...data, other: w.usedPhoto[0]!.id } });
  if (w.newAccount) await addFlag(db, { ...flag, kind: "new_account", data });
  // Not when its photos were changed meanwhile: then the next round looks again.
  await db
    .update(things)
    .set({ comparedAt: sql`now()` })
    .where(
      and(
        eq(things.id, id),
        sql`date_trunc('milliseconds', ${things.updatedAt}) = ${t.updatedAt.toISOString()}::timestamptz`,
      ),
    );
}

// ── The team ─────────────────────────────────────────────────

export type ThingTab = "waiting" | "live" | "declined";

export async function adminThings(tab: ThingTab, before?: number) {
  const rows = await db
    .select({ t: things, first: users.firstName, last: users.lastName, id: idChecks.status })
    .from(things)
    .innerJoin(users, eq(users.id, things.sellerId))
    .leftJoin(idChecks, eq(idChecks.userId, things.sellerId))
    .where(and(eq(things.status, tab), before ? lt(things.id, before) : undefined))
    // Waiting: who waited longest first. There, "before" is never sent: the list shows 50.
    .orderBy(tab === "waiting" ? asc(things.sentAt) : desc(things.id))
    .limit(50);
  const photos = await photosOf(rows.map((r) => r.t.id));
  const flags = rows.length
    ? await db
        .select({ about: cheatFlags.about, n: sql<number>`count(*)::int` })
        .from(cheatFlags)
        .where(
          and(
            eq(cheatFlags.status, "open"),
            inArray(
              cheatFlags.about,
              rows.map((r) => `thing:${r.t.id}`),
            ),
          ),
        )
        .groupBy(cheatFlags.about)
    : [];
  const [counts] = await db.execute<{ things: number; ids: number }>(sql`
    select (select count(*)::int from things where status = 'waiting') as things,
           (select count(*)::int from id_checks where status = 'waiting') as ids`);
  return {
    things: rows.map(({ t, first, last, id }) => ({
      ...card(t, photos.get(t.id)),
      thingId: t.id,
      seller: reviewerName(first, last),
      idStatus: id,
      sentAt: t.sentAt.toISOString(),
      warnings: flags.find((f) => f.about === `thing:${t.id}`)?.n ?? 0,
    })),
    counts: { waiting: counts!.things, ids: counts!.ids },
    next: rows.length === 50 && tab !== "waiting" ? rows[49]!.t.id : null,
  };
}

/** For the dashboard: things to look at, and IDs of people with nothing waiting. */
export async function thingsToCheck(): Promise<number> {
  const [r] = await db.execute<{ n: number }>(sql`
    select (select count(*) from things where status = 'waiting')::int
         + (select count(*) from id_checks i where i.status = 'waiting' and not exists
             (select 1 from things t where t.seller_id = i.user_id and t.status = 'waiting'))::int as n`);
  return r?.n ?? 0;
}

export async function adminThing(id: number) {
  await compareThing(id);
  const [t] = await db.select().from(things).where(eq(things.id, id));
  if (!t) throw new ApiError(404, "not_found", "This thing wasn't found.");
  const photos = (await photosOf([id])).get(id);
  const [idRow] = await db
    .select({ status: idChecks.status })
    .from(idChecks)
    .where(eq(idChecks.userId, t.sellerId));
  const [more] = await db.execute<{ live: number; declined: number; reports: number; paid: boolean }>(sql`
    select count(*) filter (where status = 'live')::int as live,
           count(*) filter (where status = 'declined')::int as declined,
           (select count(*)::int from reports where thing_id = ${id} and status = 'open') as reports,
           exists (select 1 from payments where thing_id = ${id} and status = 'confirmed') as paid
    from things where seller_id = ${t.sellerId} and id <> ${id}`);
  return {
    ...(await thingView(t)),
    photos: urlsOf(photos),
    thingId: t.id,
    sellerId: t.sellerId,
    status: t.status,
    note: t.note,
    extra: t.extra,
    paid: more!.paid,
    sentAt: t.sentAt.toISOString(),
    seen: t.updatedAt.toISOString(),
    before: t.okPriceSantim !== null,
    idStatus: idRow?.status ?? null,
    others: { live: more!.live, declined: more!.declined },
    reports: more!.reports,
    warnings: await warningsOf(t),
  };
}

const notOwn = (t: Thing, staffId: number) => {
  if (t.sellerId === staffId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
};
const flagsDone = (tx: Tx, id: number, staffId: number, status: "fine" | "acted") =>
  tx
    .update(cheatFlags)
    .set({ status, decidedBy: staffId, decidedAt: sql`now()` })
    .where(and(eq(cheatFlags.about, `thing:${id}`), eq(cheatFlags.status, "open")));

/** `seen`: when the version the staff member looked at was saved. Changed meanwhile, they look again. */
export async function approveThing(staffId: number, id: number, seen: string) {
  await db.transaction(async (tx) => {
    const [t] = await tx.select().from(things).where(eq(things.id, id)).for("update");
    if (!t) throw new ApiError(404, "not_found", "This thing wasn't found.");
    notOwn(t, staffId);
    if (t.status !== "waiting") throw new ApiError(409, "conflict", "Someone already decided this.");
    if (t.updatedAt.toISOString() !== seen)
      throw new ApiError(409, "conflict", "The seller changed it meanwhile. Look at it again.");
    const [seller] = await tx.select().from(users).where(eq(users.id, t.sellerId));
    const [idRow] = await tx.select().from(idChecks).where(eq(idChecks.userId, t.sellerId));
    if (idRow?.status !== "approved" || idRow.phone !== seller!.phone)
      throw new ApiError(409, "conflict", "Check this person's ID first.");
    if (await banOf(seller!, "sell", tx))
      throw new ApiError(409, "conflict", "This person is banned from selling.");
    const [next] = await tx
      .update(things)
      .set({
        status: "live",
        ok: true,
        okPriceSantim: t.priceSantim,
        note: null,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        // Looked at again in the middle of its 30 days: the end stays.
        endsAt: sql`case when ${things.endsAt} > now() then ${things.endsAt} else ${inDays(THING_DAYS)} end`,
        askedAt: sql`case when ${things.endsAt} > now() then ${things.askedAt} end`,
        updatedAt: sql`now()`,
      })
      .where(eq(things.id, id))
      .returning();
    await flagsDone(tx, id, staffId, "fine");
    await tx.insert(auditLog).values({
      actorUserId: staffId,
      action: "platform.thing_approve",
      target: `user:${t.sellerId}`,
      data: { thing: id, name: t.name },
    });
    const until = dayBoth(next!.endsAt!);
    await queueMessage(tx, {
      chatId: t.sellerId,
      dedupeKey: `thing${id}:approved:${next!.decidedAt!.getTime()}`,
      text: both(
        `"${t.name}" is on sale now, until ${until.en}. Share it with people you know.`,
        `«${t.name}» አሁን ለሽያጭ ቀርቧል፤ እስከ ${until.am} ይቆያል። ለሚያውቋቸው ሰዎች ያጋሩት።`,
      ),
      buttons: [[{ text: both("See it", "ይመልከቱት"), url: thingLink(BOT, t.publicId) }]],
    });
  });
}

/**
 * Says no to a waiting thing, or takes one off that buyers see now. The seller reads why, and can
 * change it and send it again. `refund`: a confirmed fee goes to "To refund".
 */
export async function declineThing(
  staff: { id: number; canDecide: boolean },
  id: number,
  rawReason: string,
  refund = false,
) {
  const reason = cutText(rawReason.replace(/\s+/g, " ").trim(), 300).trim();
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { note: "Needed" });
  await db.transaction(async (tx) => {
    const [t] = await tx.select().from(things).where(eq(things.id, id)).for("update");
    if (!t) throw new ApiError(404, "not_found", "This thing wasn't found.");
    notOwn(t, staff.id);
    if (t.status !== "waiting" && t.status !== "live")
      throw new ApiError(409, "conflict", "Someone already decided this.");
    if (t.status === "waiting" && !staff.canDecide)
      throw new ApiError(403, "forbidden", "Your role can't do this.");
    let back = false;
    if (refund && t.extra) {
      const rows = await tx
        .update(payments)
        .set({ status: "to_refund", note: reason, updatedAt: sql`now()` })
        .where(
          sql`${payments.id} = (select max(id) from payments where thing_id = ${id} and status = 'confirmed')`,
        )
        .returning({ id: payments.id });
      back = rows.length > 0;
    }
    const [next] = await tx
      .update(things)
      .set({
        status: "declined",
        ok: false,
        note: reason,
        decidedBy: staff.id,
        decidedAt: sql`now()`,
        ...(back ? { extra: false } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(things.id, id))
      .returning();
    await flagsDone(tx, id, staff.id, "acted");
    await tx
      .update(reports)
      .set({
        status: "closed",
        outcome: cutText(`Taken off: ${reason}`, 300),
        closedBy: staff.id,
        closedAt: sql`now()`,
      })
      .where(and(eq(reports.thingId, id), eq(reports.status, "open")));
    await tx.insert(auditLog).values({
      actorUserId: staff.id,
      action: t.status === "live" ? "platform.thing_take_off" : "platform.thing_decline",
      target: `user:${t.sellerId}`,
      data: { thing: id, name: t.name, note: reason, refund: back },
    });
    const money = back
      ? both("\n\nWe will send your fee back to you.", "\n\nየከፈሉትን ክፍያ መልሰን እንልክልዎታለን።")
      : both("", "");
    await queueMessage(tx, {
      chatId: t.sellerId,
      dedupeKey: `thing${id}:declined:${next!.decidedAt!.getTime()}`,
      text: both(
        `Buyers can't see "${t.name}".\n\nWhy: ${reason}${money.en}\n\nYou can change it and send it again.`,
        `ገዢዎች «${t.name}»ን ማየት አይችሉም።\n\nምክንያት፦ ${reason}${money.am}\n\nአስተካክለው እንደገና መላክ ይችላሉ።`,
      ),
      buttons: [[{ text: MY_THINGS, url: sellLink(BOT) }]],
    });
  });
}

/**
 * The team didn't accept the seller's ID: everything they have on sale or sent goes off with it, and
 * a fee they paid goes back (id-check.ts). Says whether there is money to send.
 */
export async function declineAllOf(tx: Tx, staffId: number, sellerId: number, note: string) {
  const on = await tx
    .select({ id: things.id, extra: things.extra, status: things.status })
    .from(things)
    .where(and(eq(things.sellerId, sellerId), inArray(things.status, ["waiting", "live", "unpaid", "ended"])))
    .orderBy(asc(things.id))
    .for("update");
  // What was over or not paid for stays so, but needs the team's yes before it is on sale again.
  const rest = on.filter((t) => t.status === "unpaid" || t.status === "ended").map((t) => t.id);
  if (rest.length)
    await tx
      .update(things)
      .set({ ok: false, updatedAt: sql`now()` })
      .where(inArray(things.id, rest));
  const off = on.filter((t) => t.status === "waiting" || t.status === "live");
  if (off.length)
    await tx
      .update(things)
      .set({
        status: "declined",
        ok: false,
        extra: false,
        note,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        inArray(
          things.id,
          off.map((t) => t.id),
        ),
      );
  let back = false;
  for (const { id, extra } of off) {
    // A thing that stood in one of the free places now has no fee to give back, whatever it paid once.
    const fee = extra
      ? await tx
          .update(payments)
          .set({ status: "to_refund", note, updatedAt: sql`now()` })
          .where(
            sql`${payments.id} = (select max(id) from payments where thing_id = ${id} and status = 'confirmed')`,
          )
          .returning({ id: payments.id })
      : [];
    back ||= fee.length > 0;
    await flagsDone(tx, id, staffId, "acted");
    await tx
      .update(reports)
      .set({
        status: "closed",
        outcome: "Taken off: ID not accepted.",
        closedBy: staffId,
        closedAt: sql`now()`,
      })
      .where(and(eq(reports.thingId, id), eq(reports.status, "open")));
  }
  return back;
}

// ── Timed work ───────────────────────────────────────────────

/** Compares new photos, asks "still for sale?" and ends what is over. Safe to repeat anywhere. */
export async function thingsSweep(stop: () => boolean = () => false) {
  const fresh = await db
    .select({ id: things.id })
    .from(things)
    .where(and(eq(things.status, "waiting"), sql`${things.comparedAt} is null`))
    .orderBy(asc(things.id))
    .limit(5);
  for (const t of fresh) {
    if (stop()) return;
    await compareThing(t.id);
  }
  if (!(await isOn("sell_one"))) return;
  // The mark and the message are saved together: another copy finds the mark and asks nobody twice.
  await db.transaction(async (tx) => {
    const asked = await tx
      .update(things)
      .set({ askedAt: sql`now()` })
      .where(
        sql`${things.id} in (select id from things where status = 'live' and asked_at is null
          and ends_at > now() and ends_at < ${inDays(ASK_DAYS)} order by id limit 100 for update skip locked)`,
      )
      .returning();
    for (const t of asked) {
      const end = dayBoth(t.endsAt!);
      await queueMessage(tx, {
        chatId: t.sellerId,
        dedupeKey: `thing${t.id}:ask:${t.endsAt!.getTime()}`,
        text: both(
          `"${t.name}" comes off on ${end.en}. Is it still for sale?`,
          `«${t.name}» በ${end.am} ይነሳል። አሁንም ይሸጣል?`,
        ),
        buttons: [
          [
            // A paid place ends with its days, so only "Sold" makes sense there.
            ...(t.extra ? [] : [{ text: both("Still for sale", "አሁንም ይሸጣል"), callback_data: `tk:${t.id}` }]),
            { text: both("Sold", "ተሽጧል"), callback_data: `ts:${t.id}` },
          ],
        ],
      });
    }
  });
  await db.transaction(async (tx) => {
    const ended = await tx
      .update(things)
      .set({ status: "ended", updatedAt: sql`now()` })
      .where(
        sql`${things.id} in (select id from things where status = 'live' and ends_at <= now()
          order by id limit 100 for update skip locked)`,
      )
      .returning();
    for (const t of ended)
      await queueMessage(tx, {
        chatId: t.sellerId,
        dedupeKey: `thing${t.id}:ended:${t.endsAt!.getTime()}`,
        text: both(
          `The ${THING_DAYS} days of "${t.name}" are over, so buyers don't see it now. You can put it on sale again.`,
          `የ«${t.name}» ${THING_DAYS} ቀን አልቋል፤ ስለዚህ ገዢዎች አሁን አያዩትም። እንደገና ለሽያጭ ማቅረብ ይችላሉ።`,
        ),
        buttons: [[{ text: MY_THINGS, url: sellLink(BOT) }]],
      });
  });
}

/** Hourly: photos of things that are long over. What they looked like stays, to find a copy. */
export async function cleanThings() {
  const rows = await db.execute<{ key: string }>(sql`
    with old as (
      select p.id, p.key from thing_photos p join things t on t.id = p.thing_id
      where p.key is not null
        and ((t.status in ('sold', 'removed') and t.updated_at < now() - interval '30 days')
          or (t.status in ('ended', 'declined', 'unpaid') and t.updated_at < now() - interval '90 days'
              and not exists (select 1 from payments y where y.thing_id = t.id and y.status = 'waiting')))
      order by p.id limit 500 for update of p skip locked)
    update thing_photos p set key = null from old where p.id = old.id returning old.key as key`);
  await deleteObjects(rows.map((r) => r.key));
  return rows.length;
}

/** The account is being deleted: nothing of it stays readable. Photo keys to remove after the commit. */
export async function forgetThings(tx: Tx, userId: number): Promise<string[]> {
  const own = await tx
    .select({ id: things.id })
    .from(things)
    .where(eq(things.sellerId, userId))
    .orderBy(asc(things.id))
    .for("update");
  if (!own.length) return [];
  const ids = own.map((t) => t.id);
  const photos = await tx
    .select({ key: thingPhotos.key })
    .from(thingPhotos)
    .where(and(inArray(thingPhotos.thingId, ids), sql`${thingPhotos.key} is not null`));
  await tx.update(thingPhotos).set({ key: null }).where(inArray(thingPhotos.thingId, ids));
  await tx
    .update(things)
    .set({
      status: "removed",
      name: "(removed)",
      phone: null,
      description: null,
      area: "",
      note: null,
      searchText: "",
      showPhone: false,
      clientKey: null,
      updatedAt: sql`now()`,
    })
    .where(inArray(things.id, ids));
  return photos.map((p) => p.key!);
}
