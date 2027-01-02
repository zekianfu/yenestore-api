/**
 * Bans and anti-cheat (owner's rule, 1 January 2027): who can't take part in auctions, buying
 * together, sharing and selling, and until when.
 *
 * - "Won and didn't buy" is a fact the system sees: after the admin's number of times a ban starts
 *   by itself. A mark that rests on the shop's word waits for the team first.
 * - Cheating is only pointed out (a flag). A person from the team decides and picks the time.
 * - A ban follows the account and the phone number, so a new account with that number is banned too.
 *   It can't see that two different numbers belong to one person.
 *
 * A ban never stops normal orders: that is the older block list (buyer_blocks), which stays as it is.
 */
import { and, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  BAN_AREAS,
  bans,
  cheatFlags,
  platformSettings,
  platformStaff,
  shopMembers,
  shops,
  strikes,
  users,
  type BanArea,
  type BanReason,
} from "../db/schema";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { both, dayBoth, type Both } from "../lib/say";
import { maskPhone } from "../lib/text";
import { decideDeposit } from "./deposit-wallet";
import { refuseOwnShop } from "./own-shop";
import { queueMessage } from "./queue";
import type { User } from "./users";

type Ban = typeof bans.$inferSelect;
export type Flag = typeof cheatFlags.$inferSelect;

// ── The admin's numbers ──────────────────────────────────────

export interface BanRules {
  /** Won and didn't buy: this many times, then banned for this many days (0 = for good). */
  noBuyTimes: number;
  noBuyDays: number;
  /** What the team's "cheating" ban starts at; they can change it each time. */
  cheatDays: number;
}
export const BAN_DEFAULTS: BanRules = { noBuyTimes: 2, noBuyDays: 30, cheatDays: 90 };
const LIMITS: Record<keyof BanRules, [number, number]> = {
  noBuyTimes: [1, 20],
  noBuyDays: [0, 3650],
  cheatDays: [0, 3650],
};
const KEY = "bans";
/** A mark older than this no longer counts. */
const STRIKE_DAYS = 180;

export async function getBanRules(conn: Conn = db): Promise<BanRules> {
  const [row] = await conn.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  const saved = (row?.value ?? {}) as Partial<Record<keyof BanRules, unknown>>;
  const out = { ...BAN_DEFAULTS };
  for (const k of Object.keys(LIMITS) as (keyof BanRules)[]) {
    const v = saved[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= LIMITS[k][0] && v <= LIMITS[k][1]) out[k] = v;
  }
  return out;
}

/** Super admin only (checked by the route). Bans already running keep their end. */
export async function setBanRules(actorId: number, patch: Partial<BanRules>): Promise<BanRules> {
  return db.transaction(async (tx) => {
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: {}, updatedBy: actorId })
      .onConflictDoNothing({ target: platformSettings.key });
    await tx.execute(sql`select 1 from platform_settings where key = ${KEY} for update`);
    const next = await getBanRules(tx);
    for (const k of Object.keys(LIMITS) as (keyof BanRules)[]) {
      const v = patch[k];
      if (v === undefined) continue;
      const [lo, hi] = LIMITS[k];
      if (!Number.isInteger(v) || v < lo || v > hi)
        throw new ApiError(422, "validation_failed", `Use a number from ${lo} to ${hi}.`, {
          [k]: "Out of range",
        });
      next[k] = v;
    }
    await tx
      .update(platformSettings)
      .set({ value: next, updatedBy: actorId, updatedAt: sql`now()` })
      .where(eq(platformSettings.key, KEY));
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.ban_rules",
      target: "setting:bans",
      data: { ...next },
    });
    return next;
  });
}

// ── Is someone banned? ───────────────────────────────────────

const running = sql`${bans.liftedAt} is null and (${bans.until} is null or ${bans.until} > clock_timestamp())`;
const covers = (area: BanArea) => sql`${area} = any(${bans.areas})`;

/** Rows about a person: their account, their number, or an account that has their number now. */
function about(person: Pick<User, "id" | "phone">): SQL {
  if (!person.phone) return eq(bans.userId, person.id);
  return or(
    eq(bans.userId, person.id),
    eq(bans.phone, person.phone),
    sql`${bans.userId} in (select id from users where phone = ${person.phone})`,
  )!;
}

/** The ban that stops this person here, the longest first, or null. */
export async function banOf(person: Pick<User, "id" | "phone">, area: BanArea, conn: Conn = db) {
  const [row] = await conn
    .select()
    .from(bans)
    .where(and(about(person), running, covers(area)))
    .orderBy(sql`${bans.until} desc nulls first`)
    .limit(1);
  return row ?? null;
}

export async function shopBanOf(shopId: number, area: BanArea, conn: Conn = db) {
  const [row] = await conn
    .select()
    .from(bans)
    .where(and(eq(bans.shopId, shopId), running, covers(area)))
    .orderBy(sql`${bans.until} desc nulls first`)
    .limit(1);
  return row ?? null;
}

/** Ask inside the transaction, after the person's row is locked, so a ban can't slip in between. */
export async function requireNotBanned(person: Pick<User, "id" | "phone">, area: BanArea, conn: Conn = db) {
  const ban = await banOf(person, area, conn);
  if (ban)
    throw new ApiError(
      403,
      "banned",
      "You can't take part in this for now. See Settings for why and until when.",
      {
        until: ban.until?.toISOString() ?? null,
        reason: ban.reason,
      },
    );
}
export async function requireShopNotBanned(shopId: number, area: BanArea, conn: Conn = db) {
  const ban = await shopBanOf(shopId, area, conn);
  if (ban)
    throw new ApiError(403, "banned", "Your shop can't use this for now.", {
      until: ban.until?.toISOString() ?? null,
      reason: ban.reason,
    });
}

/** What the person sees about their own bans. */
export async function myBans(person: Pick<User, "id" | "phone">) {
  const rows = await db
    .select()
    .from(bans)
    .where(and(about(person), running))
    .orderBy(desc(bans.id));
  return rows.map((b) => ({
    id: b.id,
    areas: b.areas,
    reason: b.reason,
    note: b.note,
    until: b.until?.toISOString() ?? null,
  }));
}

// ── Starting, changing and lifting a ban ─────────────────────

const AREA_WORDS: Record<BanArea, [string, string]> = {
  auction: ["auctions", "ጨረታዎች"],
  group: ["buying together", "አብሮ መግዛት"],
  earn: ["share and earn", "አጋርቶ ማግኘት"],
  sell: ["selling one thing", "አንድ ዕቃ መሸጥ"],
};
const areaWords = (areas: BanArea[]): Both =>
  both(areas.map((a) => AREA_WORDS[a][0]).join(", "), areas.map((a) => AREA_WORDS[a][1]).join("፣ "));
const whyWords: Record<BanReason, Both> = {
  no_buy: both("You won and didn't buy.", "አሸንፈው አልገዙም።"),
  cheating: both("Our team saw something that breaks the rules.", "ቡድናችን ደንብ የሚጥስ ነገር አይቷል።"),
  other: both("Our team decided this.", "ቡድናችን ይህን ወስኗል።"),
};
const untilWords = (until: Date | null): Both => {
  if (!until) return both("This has no end date.", "ይህ የማብቂያ ቀን የለውም።");
  const d = dayBoth(until);
  return both(`It ends on ${d.en}.`, `በ${d.am} ያበቃል።`);
};
const say = (...parts: Both[]): Both =>
  both(parts.map((p) => p.en).join("\n"), parts.map((p) => p.am).join("\n"));
const words = (s: string): Both => both(s, s);

async function tellBan(tx: Tx, ban: Ban, step: string, head: Both) {
  const to = ban.shopId
    ? (
        await tx
          .select({ id: shopMembers.userId })
          .from(shopMembers)
          .where(and(eq(shopMembers.shopId, ban.shopId), eq(shopMembers.role, "owner")))
      ).map((m) => m.id)
    : ban.userId
      ? [ban.userId]
      : [];
  for (const chatId of to)
    await queueMessage(tx, {
      chatId,
      dedupeKey: `ban${ban.id}:${step}:${chatId}`,
      text:
        step === "lifted"
          ? head
          : say(head, ...(ban.note ? [words(ban.note)] : []), untilWords(ban.until), HELP),
    });
}
const HELP = both("Questions? Open ☰ → Help in the app.", "ጥያቄ ካለዎት በመተግበሪያው ውስጥ ☰ → እገዛ ይክፈቱ።");

type Target = { userId: number; phone: string | null } | { shopId: number };

async function startBan(
  tx: Tx,
  target: Target,
  ban: { areas: BanArea[]; reason: BanReason; note: string | null; days: number; actorId: number | null },
): Promise<Ban> {
  const [row] = await tx
    .insert(bans)
    .values({
      ...("shopId" in target ? { shopId: target.shopId } : { userId: target.userId, phone: target.phone }),
      areas: BAN_AREAS.filter((a) => ban.areas.includes(a)),
      reason: ban.reason,
      note: ban.note,
      createdBy: ban.actorId,
      until: ban.days > 0 ? sql`now() + make_interval(days => ${ban.days})` : null,
    })
    .returning();
  await tx.insert(auditLog).values({
    actorUserId: ban.actorId,
    action: "platform.ban",
    target: "shopId" in target ? `shop:${target.shopId}` : `user:${target.userId}`,
    shopId: "shopId" in target ? target.shopId : null,
    data: { ban: row!.id, areas: row!.areas, reason: ban.reason, days: ban.days, note: ban.note },
  });
  const a = areaWords(row!.areas);
  await tellBan(
    tx,
    row!,
    "start",
    say(
      "shopId" in target
        ? both(`Your shop can't use these for now: ${a.en}.`, `ሱቅዎ ለጊዜው እነዚህን መጠቀም አይችልም፦ ${a.am}።`)
        : both(`You can't take part in these for now: ${a.en}.`, `ለጊዜው በእነዚህ መሳተፍ አይችሉም፦ ${a.am}።`),
      ...("shopId" in target && ban.reason === "no_buy" ? [] : [whyWords[ban.reason]]),
    ),
  );
  return row!;
}

/** Bans and phone changes wait for each other, as with blocks. */
const lockBans = (tx: Conn) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:platform-block'))`);

const cleanNote = (raw: string | null | undefined, needed: boolean) => {
  const note = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (needed && note.length < 5)
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { note: "Needed" });
  return note || null;
};

export interface BanInput {
  userId?: number;
  shopId?: number;
  areas: BanArea[];
  reason: BanReason;
  note: string;
  /** 0 = for good. */
  days: number;
}

/** By hand, by the super admin. */
export async function addBan(actorId: number, input: BanInput) {
  await db.transaction((tx) => addBanIn(tx, actorId, input));
  await applyBans();
}

async function addBanIn(tx: Tx, actorId: number, input: BanInput) {
  const note = cleanNote(input.note, true);
  if (!input.areas.length)
    throw new ApiError(422, "validation_failed", "Choose what it covers.", { areas: "Needed" });
  if (!Number.isInteger(input.days) || input.days < 0 || input.days > 3650)
    throw new ApiError(422, "validation_failed", "Use a number from 0 to 3650.", { days: "Out of range" });
  await lockBans(tx);
  const rest = { areas: input.areas, reason: input.reason, note, days: input.days, actorId };
  if (input.shopId) {
    const [shop] = await tx.select({ id: shops.id }).from(shops).where(eq(shops.id, input.shopId));
    if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
    await refuseOwnShop(tx, shop.id, actorId, "You work or worked at this shop. Another person must decide.");
    return startBan(tx, { shopId: shop.id }, rest);
  }
  if (input.userId === actorId) throw new ApiError(409, "conflict", "You can't ban yourself.");
  const [user] = await tx
    .select({ id: users.id, phone: users.phone })
    .from(users)
    .where(eq(users.id, input.userId ?? 0));
  if (!user) throw new ApiError(404, "not_found", "Person not found.");
  const [staff] = await tx
    .select({ id: platformStaff.userId })
    .from(platformStaff)
    .where(eq(platformStaff.userId, user.id));
  if (staff)
    throw new ApiError(409, "conflict", "This person works for Yene Store. Take them off the team first.");
  return startBan(tx, { userId: user.id, phone: user.phone }, rest);
}

async function lockBan(tx: Tx, id: number, actorId: number) {
  await lockBans(tx);
  const [ban] = await tx.select().from(bans).where(eq(bans.id, id)).for("update");
  if (!ban) throw new ApiError(404, "not_found", "This ban wasn't found.");
  if (ban.userId === actorId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
  if (ban.shopId)
    await refuseOwnShop(
      tx,
      ban.shopId,
      actorId,
      "You work or worked at this shop. Another person must decide.",
    );
  if (ban.liftedAt || (ban.until && ban.until.getTime() <= Date.now()))
    throw new ApiError(409, "conflict", "This ban is already over.");
  return ban;
}

/** A new length, counted from today. 0 = for good. */
export async function changeBan(actorId: number, id: number, days: number, rawNote: string) {
  const note = cleanNote(rawNote, true);
  if (!Number.isInteger(days) || days < 0 || days > 3650)
    throw new ApiError(422, "validation_failed", "Use a number from 0 to 3650.", { days: "Out of range" });
  return db.transaction(async (tx) => {
    const ban = await lockBan(tx, id, actorId);
    const [next] = await tx
      .update(bans)
      .set({ until: days > 0 ? sql`now() + make_interval(days => ${days})` : null })
      .where(eq(bans.id, id))
      .returning();
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.ban_change",
      target: ban.shopId ? `shop:${ban.shopId}` : `user:${ban.userId}`,
      shopId: ban.shopId,
      data: { ban: id, days, note },
    });
    await tellBan(
      tx,
      { ...next!, note: null },
      `change${Date.now()}`,
      both("How long you can't take part was changed.", "መሳተፍ የማይችሉበት ጊዜ ተቀይሯል።"),
    );
    return next!;
  });
}

export async function liftBan(actorId: number, id: number, rawNote: string) {
  const note = cleanNote(rawNote, true);
  return db.transaction(async (tx) => {
    const ban = await lockBan(tx, id, actorId);
    const [next] = await tx
      .update(bans)
      .set({ liftedAt: sql`now()`, liftedBy: actorId, liftNote: note })
      .where(eq(bans.id, id))
      .returning();
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.ban_lift",
      target: ban.shopId ? `shop:${ban.shopId}` : `user:${ban.userId}`,
      shopId: ban.shopId,
      data: { ban: id, note },
    });
    const a = areaWords(ban.areas);
    await tellBan(
      tx,
      ban,
      "lifted",
      ban.shopId
        ? both(`Your shop can use these again: ${a.en}.`, `ሱቅዎ እነዚህን እንደገና መጠቀም ይችላል፦ ${a.am}።`)
        : both(`You can take part again: ${a.en}.`, `እንደገና መሳተፍ ይችላሉ፦ ${a.am}።`),
    );
    return next!;
  });
}

// ── What a ban stops ─────────────────────────────────────────

/**
 * Each part says what a new ban means for what is already running: bids taken out, places in open
 * groups given back, things hidden. Run one by one after the ban is saved, each in its own
 * transactions, and again by the timed round if a server stopped half way.
 */
const EFFECTS: Array<(ban: Ban) => Promise<void>> = [];
export function onBan(effect: (ban: Ban) => Promise<void>) {
  EFFECTS.push(effect);
}

export async function applyBans(): Promise<number> {
  const todo = await db.select().from(bans).where(isNull(bans.appliedAt)).orderBy(bans.id).limit(50);
  let done = 0;
  for (const ban of todo) {
    try {
      // A bid or a place that passed the check just before this ban holds the person's row: wait for
      // it, so it is taken out below like the others.
      for (const id of await bannedAccounts(ban))
        await db.transaction((tx) => tx.execute(sql`select 1 from users where id = ${id} for no key update`));
      for (const effect of EFFECTS) await effect(ban);
      await db
        .update(bans)
        .set({ appliedAt: sql`now()` })
        .where(eq(bans.id, ban.id));
      done++;
    } catch (err) {
      log.warn("a ban's effects failed, trying again later", { ban: ban.id, err });
    }
  }
  return done;
}

/** Everyone a person's ban is about: the account, and other accounts with the same number. */
export async function bannedAccounts(ban: Ban, conn: Conn = db): Promise<number[]> {
  if (ban.shopId) return [];
  const rows = await conn.execute<{ id: number }>(sql`
    select id from users where id = ${ban.userId} or (phone is not null and phone = ${ban.phone})`);
  return rows.map((r) => Number(r.id));
}

// ── Won and didn't buy ───────────────────────────────────────

export type StrikeWhy = "no_order" | "cancelled" | "refused" | "no_answer";

/**
 * Notes that someone won and didn't buy. `counts` is for what the system saw itself; what rests on
 * the shop's word waits for the team. One mark for each win.
 */
export async function addStrike(
  tx: Tx,
  s: {
    userId: number;
    shopId: number;
    about: string;
    why: StrikeWhy;
    counts: boolean;
    /** What they had put down for it: the team decides about it even when the mark itself counts. */
    depositSantim?: number;
  },
) {
  // First, as a phone change does: in the other order the two could wait for each other.
  if (s.counts) await lockBans(tx);
  const [user] = await tx.select({ phone: users.phone }).from(users).where(eq(users.id, s.userId));
  const [row] = await tx
    .insert(strikes)
    .values({
      userId: s.userId,
      phone: user?.phone ?? null,
      shopId: s.shopId,
      about: s.about,
      why: s.why,
      status: s.counts ? "counts" : "waiting",
      ...(s.depositSantim ? { depositSantim: s.depositSantim, depositState: "held" as const } : {}),
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return null;
  return s.counts ? banAfterStrikes(tx, row) : null;
}

/** Starts the ban when this mark makes the admin's number. Marks used for one ban don't count again. */
async function banAfterStrikes(tx: Tx, mark: typeof strikes.$inferSelect) {
  await lockBans(tx);
  const rules = await getBanRules(tx);
  const mine = mark.phone
    ? or(eq(strikes.userId, mark.userId), eq(strikes.phone, mark.phone))
    : eq(strikes.userId, mark.userId);
  const open = await tx
    .select({ id: strikes.id })
    .from(strikes)
    .where(
      and(
        mine,
        eq(strikes.status, "counts"),
        isNull(strikes.banId),
        gt(strikes.createdAt, sql`now() - make_interval(days => ${STRIKE_DAYS})`),
      ),
    );
  if (open.length < rules.noBuyTimes) {
    const left = rules.noBuyTimes - open.length;
    await queueMessage(tx, {
      chatId: mark.userId,
      dedupeKey: `strike${mark.id}`,
      text: both(
        `You won and didn't buy. If this happens ${left} more ${left === 1 ? "time" : "times"}, you can't take part for a while.`,
        `አሸንፈው አልገዙም። ይህ ${left} ጊዜ ተጨማሪ ከሆነ ለተወሰነ ጊዜ መሳተፍ አይችሉም።`,
      ),
    });
    return null;
  }
  const ban = await startBan(
    tx,
    { userId: mark.userId, phone: mark.phone },
    { areas: ["auction", "group"], reason: "no_buy", note: null, days: rules.noBuyDays, actorId: null },
  );
  await tx
    .update(strikes)
    .set({ banId: ban.id })
    .where(
      inArray(
        strikes.id,
        open.map((o) => o.id),
      ),
    );
  return ban;
}

/**
 * The team's answer about a mark that rests on the shop's word, and about the deposit behind it. A
 * mark that counts already only has its deposit to decide; giving that back takes the mark away too,
 * unless a ban started with it (lifting a ban is its own decision).
 */
export async function decideStrike(actorId: number, id: number, counts: boolean) {
  await db.transaction(async (tx) => {
    const [s] = await tx.select().from(strikes).where(eq(strikes.id, id)).for("update");
    if (!s) throw new ApiError(404, "not_found", "This mark wasn't found.");
    if (s.status !== "waiting" && s.depositState !== "held")
      throw new ApiError(409, "conflict", "Someone already decided this.");
    if (s.userId === actorId) throw new ApiError(403, "forbidden", "Another person must decide about you.");
    await refuseOwnShop(
      tx,
      s.shopId,
      actorId,
      "You work or worked at this shop. Another person must decide.",
    );
    const stays = s.status === "counts" && s.banId !== null;
    await tx
      .update(strikes)
      .set({ status: counts || stays ? "counts" : "dismissed", decidedBy: actorId, decidedAt: sql`now()` })
      .where(eq(strikes.id, id));
    const lost = await decideDeposit(tx, s, counts);
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: counts ? "platform.strike_counts" : "platform.strike_dismiss",
      target: `user:${s.userId}`,
      data: { strike: id, about: s.about, ...(lost === null ? {} : { depositLost: lost }) },
    });
    if (counts && s.status === "waiting") await banAfterStrikes(tx, { ...s, status: "counts" });
  });
  await applyBans();
}

// ── What looks wrong ─────────────────────────────────────────

/** Every kind of warning, so the app has words for each (i18n-bans.ts). */
export const FLAGS = [
  "team_phone", // The person's number is the shop's or someone's from its team.
  "only_this_shop", // Bids again and again at one shop and never wins or buys there.
  "new_account", // A days-old account that bids high.
  "jump", // One bid far above the one before.
  "same_pair", // The same two people bid each other up in several auctions.
  "late_cancel", // The shop stopped an auction shortly before its end.
  "sale_cancelled", // The shop cancelled the winner's order, or never confirmed it.
  "own_link", // Bought through a link of someone who shares the buyer's number or address.
  "link_ring", // Most of what a sharer earned comes from very few buyers.
  "low_price", // Far below what the same kind of thing costs.
  "used_photo", // The photo was used before by someone else.
] as const;
export type FlagKind = (typeof FLAGS)[number];

/** Points something out. The same warning about the same thing and person is kept once. */
export async function addFlag(
  tx: Tx | typeof db,
  f: {
    area: BanArea;
    kind: FlagKind;
    about: string;
    userId?: number | null;
    shopId?: number | null;
    data?: Record<string, unknown>;
  },
) {
  await tx
    .insert(cheatFlags)
    .values({ ...f, userId: f.userId ?? null, shopId: f.shopId ?? null, data: f.data ?? {} })
    .onConflictDoNothing();
}

/** Warnings about one auction, group or sale that nobody has looked at. */
export async function openFlags(about: string, conn: Conn = db): Promise<number> {
  const [r] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(cheatFlags)
    .where(and(eq(cheatFlags.about, about), eq(cheatFlags.status, "open")));
  return r?.n ?? 0;
}

/** "It's fine", or a ban that closes every warning about the same thing and person. */
export async function decideFlag(
  actor: { id: number; canBan: boolean },
  id: number,
  decision:
    { fine: true } | { fine: false; who: "person" | "shop"; days: number; areas: BanArea[]; note: string },
) {
  const [flag] = await db.select().from(cheatFlags).where(eq(cheatFlags.id, id));
  if (!flag) throw new ApiError(404, "not_found", "This warning wasn't found.");
  if (!decision.fine && !actor.canBan) throw new ApiError(403, "forbidden", "Only a super admin can ban.");
  await db.transaction(async (tx) => {
    const [f] = await tx.select().from(cheatFlags).where(eq(cheatFlags.id, id)).for("update");
    if (f!.status !== "open") throw new ApiError(409, "conflict", "Someone already decided this.");
    if (f!.userId === actor.id) throw new ApiError(403, "forbidden", "Another person must decide about you.");
    if (f!.shopId)
      await refuseOwnShop(
        tx,
        f!.shopId,
        actor.id,
        "You work or worked at this shop. Another person must decide.",
      );
    const same = decision.fine
      ? eq(cheatFlags.id, id)
      : and(
          eq(cheatFlags.about, f!.about),
          eq(cheatFlags.status, "open"),
          decision.who === "person" ? eq(cheatFlags.userId, f!.userId ?? 0) : undefined,
        );
    await tx
      .update(cheatFlags)
      .set({ status: decision.fine ? "fine" : "acted", decidedBy: actor.id, decidedAt: sql`now()` })
      .where(or(eq(cheatFlags.id, id), same));
    await tx.insert(auditLog).values({
      actorUserId: actor.id,
      action: decision.fine ? "platform.flag_fine" : "platform.flag_act",
      target: f!.userId ? `user:${f!.userId}` : `shop:${f!.shopId}`,
      data: { flag: id, kind: f!.kind, about: f!.about },
    });
    if (decision.fine) return;
    const target =
      decision.who === "shop" ? { shopId: flag.shopId ?? undefined } : { userId: flag.userId ?? undefined };
    await addBanIn(tx, actor.id, {
      ...target,
      areas: decision.areas,
      reason: "cheating",
      note: decision.note,
      days: decision.days,
    });
  });
  if (!decision.fine) await applyBans();
}

// ── Lists for the team ───────────────────────────────────────

const fullName = (first: string | null, last: string | null) =>
  [first, last].filter(Boolean).join(" ") || null;
const PAGE = 30;

export async function banList(opts: {
  over: boolean;
  before?: number;
  full: boolean;
  userId?: number;
  shopId?: number;
}) {
  const rows = await db
    .select({ ban: bans, first: users.firstName, last: users.lastName, shop: shops.name })
    .from(bans)
    .leftJoin(users, eq(users.id, bans.userId))
    .leftJoin(shops, eq(shops.id, bans.shopId))
    .where(
      and(
        opts.userId ? eq(bans.userId, opts.userId) : undefined,
        opts.shopId ? eq(bans.shopId, opts.shopId) : undefined,
        opts.userId || opts.shopId ? undefined : opts.over ? sql`not (${running})` : running,
        opts.before ? lt(bans.id, opts.before) : undefined,
      ),
    )
    .orderBy(desc(bans.id))
    .limit(PAGE + 1);
  const by = await namesOf(rows.flatMap((r) => [r.ban.createdBy, r.ban.liftedBy]));
  return {
    bans: rows.slice(0, PAGE).map(({ ban: b, first, last, shop }) => ({
      id: b.id,
      userId: b.userId,
      shopId: b.shopId,
      name: b.shopId ? shop : fullName(first, last),
      phone: b.phone ? (opts.full ? b.phone : maskPhone(b.phone)) : null,
      areas: b.areas,
      reason: b.reason,
      note: b.note,
      at: b.createdAt.toISOString(),
      by: b.createdBy ? (by.get(b.createdBy) ?? null) : null,
      until: b.until?.toISOString() ?? null,
      over: b.liftedAt !== null || (b.until !== null && b.until.getTime() <= Date.now()),
      liftedAt: b.liftedAt?.toISOString() ?? null,
      liftedBy: b.liftedBy ? (by.get(b.liftedBy) ?? null) : null,
      liftNote: b.liftNote,
    })),
    more: rows.length > PAGE,
  };
}

async function namesOf(ids: Array<number | null>): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((i): i is number => i !== null))];
  if (!want.length) return new Map();
  const rows = await db
    .select({ id: users.id, first: users.firstName, last: users.lastName })
    .from(users)
    .where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, fullName(r.first, r.last) ?? ""]));
}

/** What waits for a person: warnings, and marks that rest on a shop's word. */
export async function toDecide() {
  const [flags, marks] = await Promise.all([
    db
      .select({
        f: cheatFlags,
        first: users.firstName,
        last: users.lastName,
        shop: shops.name,
        code: shops.code,
      })
      .from(cheatFlags)
      .leftJoin(users, eq(users.id, cheatFlags.userId))
      .leftJoin(shops, eq(shops.id, cheatFlags.shopId))
      .where(eq(cheatFlags.status, "open"))
      .orderBy(cheatFlags.id)
      .limit(200),
    db
      .select({ s: strikes, first: users.firstName, last: users.lastName, shop: shops.name })
      .from(strikes)
      .innerJoin(users, eq(users.id, strikes.userId))
      .innerJoin(shops, eq(shops.id, strikes.shopId))
      .where(or(eq(strikes.status, "waiting"), eq(strikes.depositState, "held")))
      .orderBy(strikes.id)
      .limit(200),
  ]);
  return {
    flags: flags.map(({ f, first, last, shop, code }) => ({
      id: f.id,
      area: f.area,
      kind: f.kind,
      about: f.about,
      userId: f.userId,
      name: fullName(first, last),
      shopId: f.shopId,
      shop,
      shopCode: code,
      data: f.data,
      at: f.createdAt.toISOString(),
    })),
    marks: marks.map(({ s, first, last, shop }) => ({
      id: s.id,
      userId: s.userId,
      name: fullName(first, last),
      shopId: s.shopId,
      shop,
      about: s.about,
      why: s.why,
      /** The mark counts already; only the deposit waits. */
      counted: s.status === "counts",
      depositSantim: s.depositState === "held" ? s.depositSantim : 0,
      at: s.createdAt.toISOString(),
    })),
  };
}

/** For the number on the team's dashboard. */
export async function decideCount(): Promise<number> {
  const [r] = await db.execute<{ n: number }>(sql`
    select ((select count(*) from cheat_flags where status = 'open')
          + (select count(*) from strikes where status = 'waiting' or deposit_state = 'held'))::int as n`);
  return Number(r?.n ?? 0);
}

// ── Deleting and cleaning ────────────────────────────────────

/** An account is being deleted: a ban and its number stay until 30 days after it ends. */
export async function forgetInBans(tx: Tx, userId: number) {
  await tx
    .update(bans)
    .set({ forgottenAt: sql`now()` })
    .where(and(eq(bans.userId, userId), isNull(bans.forgottenAt)));
  await tx.update(cheatFlags).set({ data: {} }).where(eq(cheatFlags.userId, userId));
}

/** Hourly: numbers nobody needs any more. */
export async function cleanBans() {
  await db.execute(sql`
    update bans set phone = null
    where phone is not null and user_id is not null and forgotten_at is not null
      and least(lifted_at, until) < now() - interval '30 days'`);
  await db.execute(sql`
    update strikes set phone = null
    where phone is not null and created_at < now() - make_interval(days => ${STRIKE_DAYS})`);
}
