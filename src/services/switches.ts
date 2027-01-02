/**
 * Feature switches (step 3d-4b): whole features a super admin can turn off for everyone.
 *
 * No row means the feature is ON, so a fresh database runs with everything on. Each server copy
 * keeps the answer for 10 seconds, so a switch takes up to 10 seconds to reach every copy.
 * Things already done are never undone by a switch: orders placed carry on, requests already
 * sent can still be reviewed, open shops stay open, people already on a team stay.
 */
import { desc, eq, inArray, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { ads, auditLog, featureSwitches, payments, platformSettings, users } from "../db/schema";
import { ApiError } from "../lib/errors";

export const SWITCHES = [
  "signups",
  "no_licence",
  "signup_proof",
  "signup_tin",
  "signup_pin",
  "signup_shop_photo",
  "signup_review",
  "signup_terms",
  "signup_approval",
  "signup_reapply_wait",
  "ordering",
  "opening",
  "team_invites",
  "uploads",
  "share_kit",
  "new_buyers",
  "delivery",
  "products",
  "excel",
  "order_alerts",
  "marketplace",
  "reviews",
  "item_alerts",
  "follows",
  "verified",
  "ads",
  "foryou",
  "channels",
  "questions",
  "saved",
  "posts_to_items",
  "group_buy",
  "deals",
  "share_earn",
  "wholesale",
  "sell_one",
  "auctions",
  "photo_search",
] as const;
export type SwitchKey = (typeof SWITCHES)[number];

/** Switches that start OFF: optional sign-up checks, and what needs more memory from the server. */
export const DEFAULT_OFF: ReadonlySet<SwitchKey> = new Set([
  "signup_proof",
  "signup_tin",
  "signup_pin",
  "signup_shop_photo",
  "signup_review",
  "signup_terms",
  "signup_approval",
  "signup_reapply_wait",
  // The owner opens auctions when everything around them is ready (2 January 2027).
  "auctions",
  "photo_search",
]);

/** What a person sees when they run into a switched-off feature. */
const OFF_MESSAGE: Record<SwitchKey, string> = {
  signups: "New shop sign-ups are closed for now. Please try again later.",
  no_licence: "Right now only businesses with a trade licence can apply.",
  signup_proof: "Trade licence and ID uploads are off during sign-up.",
  signup_tin: "TIN is off during sign-up.",
  signup_pin: "Shop location pin is off during sign-up.",
  signup_shop_photo: "Shop photo is off during sign-up.",
  signup_review: "The review step before creating a shop is off.",
  signup_terms: "The terms checkbox is off during sign-up.",
  signup_approval: "Manual staff approval is off: shops are created immediately.",
  signup_reapply_wait: "The 30-day reapply wait is off.",
  ordering: "Ordering is paused for a short while. Please try again soon.",
  opening: "New shops can't open just now. Your setup is saved; try again later.",
  team_invites: "Team invites are paused for now. Please try again later.",
  uploads: "Photo uploads are paused for a short while. Please try again soon.",
  share_kit: "Sending the share kit is paused for now. The link and QR code are still on this page.",
  new_buyers: "First orders from new buyers are paused for a short while. Please try again soon.",
  delivery: "Delivery is paused for now. Please choose pickup at the shop.",
  products: "Adding new products is paused for now. You can still change the ones you have.",
  excel: "Excel files are paused for now. The report on this page still works.",
  order_alerts: "Bot order alerts are paused.",
  marketplace: "The Yene Store marketplace is closed for now. Each shop's own link still works.",
  reviews: "Reviews are paused for now. Please try again later.",
  item_alerts: "Item alerts are paused for now. Your saved alerts are kept.",
  follows: "Following shops is paused for now. The shops you follow are kept.",
  verified: "The verified badge is paused for now.",
  ads: "Ads are paused for now. Ads already running get back the days they miss.",
  channels: "Posting in channels and groups is paused for now. They stay connected.",
  questions: "Questions to shops are paused for now. Please try again later.",
  saved: "Saving items is paused for now. The ones you saved are kept.",
  posts_to_items: "Turning posts into items is paused for now. Please try again later.",
  group_buy: "Buying together is paused for now. Groups already open get back the time they miss.",
  deals: "Deals day is paused for now. Items are at their normal price.",
  share_earn: "Share and earn is paused for now. What you earned stays yours.",
  wholesale: "Wholesale prices are paused for now.",
  sell_one: "Selling one thing is paused for now. Please try again later.",
  auctions: "Auctions are paused for now. Running auctions get back the time they miss.",
  photo_search: "Searching with a photo is off for now. Please search with words.",
  foryou: "For you is paused for now. Popular items are shown instead.",
};

const CACHE_MS = 10_000;
let cache: { at: number; off: Set<SwitchKey> } | null = null;
// Bumped on every change here, so a read that started before a change never stores its old answer.
let generation = 0;

/**
 * The features that are off right now (from a 10-second cache). Inside a transaction, pass it as
 * `conn`: reading through the shared pool there would need a second connection while the
 * transaction holds one, and enough of those at once would lock up every request.
 */
export async function offSwitches(conn: Conn = db): Promise<Set<SwitchKey>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.off;
  const started = generation;
  const rows = await conn
    .select({ key: featureSwitches.key, enabled: featureSwitches.enabled })
    .from(featureSwitches);
  const byKey = new Map(rows.map((r) => [r.key, r.enabled]));
  const off = new Set<SwitchKey>();
  for (const key of SWITCHES) {
    const on = byKey.has(key) ? byKey.get(key)! : !DEFAULT_OFF.has(key);
    if (!on) off.add(key);
  }
  if (started === generation) cache = { at: Date.now(), off };
  return off;
}

export async function isOn(key: SwitchKey, conn: Conn = db): Promise<boolean> {
  return !(await offSwitches(conn)).has(key);
}

/** Refuses with a plain message when the feature is off. */
export async function requireOn(key: SwitchKey, conn: Conn = db): Promise<void> {
  if (!(await isOn(key, conn))) throw new ApiError(503, "feature_off", OFF_MESSAGE[key], { feature: key });
}

/** For tests and for this copy right after a change. */
export function clearSwitchCache() {
  generation += 1;
  cache = null;
}

export async function listSwitches() {
  const rows = await db
    .select({
      key: featureSwitches.key,
      enabled: featureSwitches.enabled,
      note: featureSwitches.note,
      updatedAt: featureSwitches.updatedAt,
      byFirst: users.firstName,
      byLast: users.lastName,
    })
    .from(featureSwitches)
    .leftJoin(users, eq(users.id, featureSwitches.updatedBy))
    .where(inArray(featureSwitches.key, [...SWITCHES]))
    .orderBy(desc(featureSwitches.updatedAt));
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return {
    switches: SWITCHES.map((key) => {
      const r = byKey.get(key);
      return {
        key,
        on: r ? r.enabled : !DEFAULT_OFF.has(key),
        note: r?.note ?? null,
        changedAt: r ? r.updatedAt.toISOString() : null,
        changedBy: r?.byFirst ? [r.byFirst, r.byLast].filter(Boolean).join(" ") : null,
      };
    }),
  };
}

async function adsVisible(conn: Conn): Promise<boolean> {
  const rows = await conn
    .select({ enabled: featureSwitches.enabled })
    .from(featureSwitches)
    .where(inArray(featureSwitches.key, ["ads", "marketplace"]));
  return rows.every((r) => r.enabled);
}

/** Set while ads are hidden (either switch off): when they stopped showing, by the database clock. */
export const ADS_HIDDEN_KEY = "ads_hidden_since";

/**
 * Paid ads don't lose days while switched off: when ads stop showing the time is noted, and when
 * they show again every approved ad that hadn't ended by then moves on by the time they were hidden.
 */
async function adsVisibilityChanged(tx: Conn, wasShowing: boolean, showing: boolean) {
  if (wasShowing && !showing) {
    // The database clock (not this server's), the same clock the days are given back by.
    await tx
      .insert(platformSettings)
      .values({ key: ADS_HIDDEN_KEY, value: sql`to_jsonb(clock_timestamp())` })
      .onConflictDoNothing({ target: platformSettings.key });
  } else if (!wasShowing && showing) {
    const [row] = await tx
      .delete(platformSettings)
      .where(eq(platformSettings.key, ADS_HIDDEN_KEY))
      .returning({ value: platformSettings.value });
    if (typeof row?.value !== "string") return;
    const since = sql`${row.value}::timestamptz`;
    // Nothing can be approved, have its time changed or be made while ads are hidden (ads.ts).
    // The hidden stretch is cut out of the timeline: every approved ad that hadn't ended when ads
    // went off runs on for as long as they were off, and one booked to start after that starts
    // that much later. Every ad moves by the same amount, so no place holds more ads afterwards
    // than before (a running banner that gets time back can't run into a booked one), and no one
    // loses paid time. Its payment shows the new end.
    await tx.execute(sql`
      with moved as (
        update ${ads}
        set starts_at = case when starts_at > ${since}
                             then starts_at + (clock_timestamp() - ${since})
                             else starts_at end,
            ends_at = ends_at + (clock_timestamp() - ${since}),
            updated_at = now()
        where status = 'approved' and ends_at > ${since} and end_told_at is null
        returning id, starts_at, ends_at)
      update ${payments} p
      set covered_from = case when p.covered_from is null then null
                              else greatest(p.covered_from, moved.starts_at) end,
          covered_until = moved.ends_at, updated_at = now()
      from moved where p.ad_id = moved.id and p.status = 'confirmed'`);
  }
}

/** Turns a feature on or off, with an optional note, and records who did it. */
/** Work with a clock (auctions, groups) gets back the time its switch was off. Called inside the change. */
type Back = (tx: Tx, secondsOff: number) => Promise<void>;
const backHooks: Array<{ key: SwitchKey; run: Back }> = [];
export const onSwitchedBack = (key: SwitchKey, run: Back) => backHooks.push({ key, run });

async function clockChanged(tx: Tx, key: SwitchKey, wasOn: boolean, on: boolean) {
  const hooks = backHooks.filter((h) => h.key === key);
  if (!hooks.length || wasOn === on) return;
  const setting = `off_since:${key}`;
  if (!on) {
    await tx
      .insert(platformSettings)
      .values({ key: setting, value: sql`to_jsonb(clock_timestamp())` })
      .onConflictDoNothing({ target: platformSettings.key });
    return;
  }
  const [row] = await tx
    .delete(platformSettings)
    .where(eq(platformSettings.key, setting))
    .returning({
      seconds:
        sql<number>`extract(epoch from clock_timestamp() - (${platformSettings.value} #>> '{}')::timestamptz)`.mapWith(
          Number,
        ),
    });
  if (row && row.seconds > 0) for (const h of hooks) await h.run(tx, Math.ceil(row.seconds));
}

export async function setSwitch(actorId: number, key: SwitchKey, on: boolean, note: string | null) {
  const clean = (note ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || null;
  await db.transaction(async (tx) => {
    // One change per switch at a time, even before its row exists, so the record matches.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:switch:" + key}))`);
    // Ads show only while both "ads" and "marketplace" are on: one lock for the pair, so the
    // time they were hidden is worked out once.
    const adsView = key === "ads" || key === "marketplace";
    if (adsView) await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:switch:ads-view'))`);
    const showingBefore = adsView ? await adsVisible(tx) : true;
    const [before] = await tx
      .select()
      .from(featureSwitches)
      .where(eq(featureSwitches.key, key))
      .for("update");
    const wasOn = before ? before.enabled : !DEFAULT_OFF.has(key);
    await tx
      .insert(featureSwitches)
      .values({ key, enabled: on, note: clean, updatedBy: actorId })
      .onConflictDoUpdate({
        target: featureSwitches.key,
        set: { enabled: on, note: clean, updatedBy: actorId, updatedAt: new Date() },
      });
    if (adsView) await adsVisibilityChanged(tx, showingBefore, await adsVisible(tx));
    await clockChanged(tx, key, wasOn, on);
    // Pressing the same position twice changes nothing worth recording.
    if (wasOn !== on || (before?.note ?? null) !== clean) {
      await tx.insert(auditLog).values({
        actorUserId: actorId,
        action: "platform.switch",
        target: `switch:${key}`,
        data: { key, on, note: clean },
      });
    }
  });
  clearSwitchCache();
  return listSwitches();
}
