/**
 * The marketplace round (2 January 2027): special prices, bans, and the features built on them.
 * The rules are in MARKETPLACE_PLAN.md. Exported through ./index like every other table.
 *
 * New status fields are varchar with a check, not Postgres enums: the version before this one
 * keeps working on these tables, and every waiting migration runs in one transaction.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { Mark } from "../../lib/post-parse";
import { orders, payments, products, shops, users, variants } from "./index";

const ts = () => timestamp({ withTimezone: true });
const createdAt = () => ts().notNull().defaultNow();
const santim = () => bigint({ mode: "number" });
const person = () => bigint({ mode: "number" });

// ── Prices ───────────────────────────────────────────────────

/**
 * Every price a variant has had. Written by the database itself (the trigger variants_price_kept in
 * migration 0043), so no way of changing a price can forget it. "The lowest price of the last 30
 * days" on Deals day is read from here.
 */
export const priceHistory = pgTable(
  "price_history",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    variantId: integer().notNull(),
    priceSantim: santim().notNull(),
    at: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "price_history_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("price_history_variant_idx").on(t.variantId, t.at),
  ],
);

/** One wholesale step: from this many pieces, this much off each. */
export type Step = { qty: number; offSantim: number };

/** Wholesale prices of one item (services/wholesale.ts). Steps go up in pieces and in money off. */
export const wholesale = pgTable(
  "wholesale",
  {
    productId: integer().primaryKey(),
    shopId: integer().notNull(),
    steps: jsonb().$type<Step[]>().notNull(),
    /** Colours and sizes of the item count together. */
    together: boolean().notNull().default(true),
    /** "Wholesale only": nobody can buy fewer than the first step. */
    only: boolean().notNull().default(false),
    updatedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "wholesale_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("wholesale_shop_idx").on(t.shopId),
  ],
);

/** A Deals day, made by Yene Store's team. */
export const dealDays = pgTable(
  "deal_days",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    nameEn: varchar({ length: 40 }).notNull(),
    nameAm: varchar({ length: 40 }).notNull(),
    startsAt: ts().notNull(),
    endsAt: ts().notNull(),
    /** The smallest discount, in percent, from the lowest price of the last 30 days. */
    minPercent: smallint().notNull(),
    maxItems: smallint().notNull(),
    /** What a top place costs. 0 = top places aren't sold. */
    topSantim: santim().notNull().default(0),
    topPlaces: smallint().notNull().default(4),
    /** One message when it starts, to people who asked and followers of the shops in it. */
    tell: boolean().notNull().default(false),
    toldAt: ts(),
    cancelledAt: ts(),
    /** Why the team called it off, as the shops were told. */
    cancelNote: varchar({ length: 300 }),
    createdBy: person()
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    index("deal_days_ends_idx").on(t.endsAt),
    check("deal_days_time", sql`${t.endsAt} > ${t.startsAt}`),
    check(
      "deal_days_rules",
      sql`${t.minPercent} between 5 and 90 and ${t.maxItems} between 1 and 100 and ${t.topSantim} >= 0 and ${t.topPlaces} between 0 and 20`,
    ),
  ],
);

/** An item a shop offers for a Deals day. */
export const dealItems = pgTable(
  "deal_items",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    dealId: integer()
      .notNull()
      .references(() => dealDays.id),
    shopId: integer().notNull(),
    productId: integer().notNull(),
    /** waiting → approved or declined; withdrawn by the shop, or because the shop stopped. */
    status: varchar({ length: 10 }).notNull().default("waiting"),
    /** The team's reason for a no. */
    note: varchar({ length: 300 }),
    sentBy: person()
      .notNull()
      .references(() => users.id),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
    /** A top place, paid and confirmed. One still being checked is a payment that waits. */
    top: boolean().notNull().default(false),
    /** Prices of the item are known only since then, when that is less than 30 days. */
    knownSince: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("deal_items_once").on(t.dealId, t.productId),
    foreignKey({
      name: "deal_items_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("deal_items_shop_idx").on(t.shopId, t.dealId),
    index("deal_items_status_idx").on(t.dealId, t.status),
    check("deal_items_status", sql`${t.status} in ('waiting', 'approved', 'declined', 'withdrawn')`),
  ],
);

/** The deal price of each version of an item, fixed when it was offered. */
export const dealPrices = pgTable(
  "deal_prices",
  {
    dealItemId: integer()
      .notNull()
      .references(() => dealItems.id, { onDelete: "cascade" }),
    shopId: integer().notNull(),
    variantId: integer().notNull(),
    priceSantim: santim().notNull(),
    /** The lowest price of the 30 days before: what the discount is counted from. */
    fromSantim: santim().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.dealItemId, t.variantId] }),
    foreignKey({
      name: "deal_prices_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("deal_prices_variant_idx").on(t.variantId),
    check("deal_prices_lower", sql`${t.priceSantim} > 0 and ${t.priceSantim} < ${t.fromSantim}`),
  ],
);

/** "Remind me": people who asked to hear when a Deals day starts. */
export const dealReminders = pgTable(
  "deal_reminders",
  {
    dealId: integer()
      .notNull()
      .references(() => dealDays.id, { onDelete: "cascade" }),
    userId: person()
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.dealId, t.userId] }), index("deal_reminders_user_idx").on(t.userId)],
);

// ── Saved items ──────────────────────────────────────────────

/** The heart on an item (services/saved.ts), with what it cost then. Deleted with the account. */
export const savedItems = pgTable(
  "saved_items",
  {
    userId: person()
      .notNull()
      .references(() => users.id),
    shopId: integer().notNull(),
    productId: integer().notNull(),
    priceSantim: santim().notNull(),
    /** "Tell me when it's back": one message, then off. */
    wantBack: boolean().notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.productId] }),
    foreignKey({
      name: "saved_items_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("saved_items_product_idx").on(t.shopId, t.productId),
    index("saved_items_back_idx")
      .on(t.productId)
      .where(sql`${t.wantBack}`),
  ],
);

// ── Share and earn ───────────────────────────────────────────

/** What a shop gives people who share its items (services/earn.ts). No row: off. */
export const earnSettings = pgTable(
  "earn_settings",
  {
    shopId: integer()
      .primaryKey()
      .references(() => shops.id),
    active: boolean().notNull().default(false),
    percent: smallint().notNull().default(5),
    /** All items, or only those in earn_items. */
    everything: boolean().notNull().default(true),
    /** Sharing stopped because someone wasn't paid in time; empty again once they are. */
    stoppedAt: ts(),
    updatedAt: createdAt(),
  },
  (t) => [check("earn_settings_percent", sql`${t.percent} between 1 and 50`)],
);

export const earnItems = pgTable(
  "earn_items",
  { shopId: integer().notNull(), productId: integer().notNull() },
  (t) => [
    primaryKey({ columns: [t.shopId, t.productId] }),
    foreignKey({
      name: "earn_items_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
  ],
);

/** Where a person who shares is paid: their own Telebirr number, typed by them. */
export const earnPeople = pgTable("earn_people", {
  userId: person()
    .primaryKey()
    .references(() => users.id),
  telebirr: varchar({ length: 16 }).notNull(),
  updatedAt: createdAt(),
});

/** A person's own link to an item: the code says who shared it, without saying their name. */
export const earnLinks = pgTable(
  "earn_links",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    code: varchar({ length: 12 }).notNull(),
    userId: person()
      .notNull()
      .references(() => users.id),
    shopId: integer().notNull(),
    productId: integer().notNull(),
    /** People who opened it (each counted once in a while, not every tap). */
    opened: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("earn_links_code_key").on(t.code),
    uniqueIndex("earn_links_person_item").on(t.userId, t.productId),
    foreignKey({
      name: "earn_links_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("earn_links_shop_idx").on(t.shopId),
  ],
);

/** The last shared link a buyer tapped for an item. It counts for 7 days. */
export const earnVisits = pgTable(
  "earn_visits",
  {
    userId: person()
      .notNull()
      .references(() => users.id),
    productId: integer()
      .notNull()
      .references(() => products.id),
    linkId: integer()
      .notNull()
      .references(() => earnLinks.id, { onDelete: "cascade" }),
    at: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.productId] }),
    index("earn_visits_link_idx").on(t.linkId),
    index("earn_visits_at_idx").on(t.at),
  ],
);

/** A shop saying it paid a person, for everything it owed them then. */
export const earnPayouts = pgTable(
  "earn_payouts",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    userId: person()
      .notNull()
      .references(() => users.id),
    amountSantim: santim().notNull(),
    /** Private bucket, b/<shop>/…. Optional. */
    receiptKey: varchar({ length: 120 }),
    saidBy: person()
      .notNull()
      .references(() => users.id),
    saidAt: createdAt(),
    /** "I got it", or "I didn't get it": then it is owed again. */
    gotAt: ts(),
    deniedAt: ts(),
  },
  (t) => [
    index("earn_payouts_user_idx").on(t.userId, t.id),
    index("earn_payouts_shop_idx").on(t.shopId, t.id),
    check("earn_payouts_amount", sql`${t.amountSantim} > 0`),
    check("earn_payouts_answer", sql`${t.gotAt} is null or ${t.deniedAt} is null`),
  ],
);

/**
 * What a person earned from one item of one order, fixed when the order was placed. Whether it is
 * owed follows from the order itself: delivered 7 days ago or more, and not cancelled.
 */
export const earnings = pgTable(
  "earnings",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: person()
      .notNull()
      .references(() => users.id),
    shopId: integer().notNull(),
    orderId: integer().notNull(),
    productId: integer().notNull(),
    percent: smallint().notNull(),
    /** What the buyer pays for this item, after discounts. */
    paidSantim: santim().notNull(),
    amountSantim: santim().notNull(),
    payoutId: integer().references(() => earnPayouts.id),
    /** Nothing is owed for it: the team said so (cheat), or the person deleted their account (left). */
    voidedAt: ts(),
    voidWhy: varchar({ length: 8 }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("earnings_once").on(t.orderId, t.productId),
    foreignKey({
      name: "earnings_order_fk",
      columns: [t.shopId, t.orderId],
      foreignColumns: [orders.shopId, orders.id],
    }),
    foreignKey({
      name: "earnings_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("earnings_user_idx").on(t.userId, t.shopId),
    index("earnings_shop_idx").on(t.shopId, t.userId),
    index("earnings_payout_idx").on(t.payoutId),
    check("earnings_amount", sql`${t.amountSantim} > 0 and ${t.amountSantim} <= ${t.paidSantim}`),
  ],
);

// ── Bans and anti-cheat ──────────────────────────────────────

/** The parts of Yene Store a ban can close to someone. */
export const BAN_AREAS = ["auction", "group", "earn", "sell"] as const;
export type BanArea = (typeof BAN_AREAS)[number];
export const BAN_REASONS = ["no_buy", "cheating", "other"] as const;
export type BanReason = (typeof BAN_REASONS)[number];

/**
 * A person (by account and phone number, so a new account with the same number is banned too) or a
 * shop. Running while it isn't lifted and `until` is ahead, or null for good.
 */
export const bans = pgTable(
  "bans",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: person().references(() => users.id),
    phone: varchar({ length: 16 }),
    shopId: integer().references(() => shops.id),
    areas: text().array().$type<BanArea[]>().notNull(),
    reason: varchar({ length: 12 }).$type<BanReason>().notNull(),
    /** What the person is told besides the reason. */
    note: varchar({ length: 300 }),
    /** Null: the system, from the admin's own rule. */
    createdBy: person().references(() => users.id),
    createdAt: createdAt(),
    until: ts(),
    liftedAt: ts(),
    liftedBy: person().references(() => users.id),
    liftNote: varchar({ length: 300 }),
    /** When bids, groups, things and earnings of the banned were dealt with (services/bans.ts). */
    appliedAt: ts(),
    /** The account behind it was deleted: the number goes 30 days after the ban ends. */
    forgottenAt: ts(),
  },
  (t) => [
    index("bans_user_idx").on(t.userId),
    index("bans_phone_idx").on(t.phone),
    index("bans_shop_idx").on(t.shopId),
    index("bans_to_apply_idx")
      .on(t.id)
      .where(sql`${t.appliedAt} is null`),
    check("bans_target", sql`(${t.shopId} is null) <> (${t.userId} is null and ${t.phone} is null)`),
    check("bans_areas", sql`cardinality(${t.areas}) > 0`),
    check("bans_reason", sql`${t.reason} in ('no_buy', 'cheating', 'other')`),
  ],
);

/**
 * "Won and didn't buy", one per win. `counts` marks lead to a ban by the admin's rule; `waiting`
 * ones rest on the shop's word, so a person decides; `dismissed` ones don't count.
 */
export const strikes = pgTable(
  "strikes",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: person()
      .notNull()
      .references(() => users.id),
    phone: varchar({ length: 16 }),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    /** What was won: "auction:12" or "order:345". One mark for each. */
    about: varchar({ length: 32 }).notNull(),
    status: varchar({ length: 10 }).notNull(),
    /** Why, for the team: no_order, cancelled, refused, no_answer. */
    why: varchar({ length: 16 }).notNull(),
    /** What they had put down for it. held: a person decides. lost: Yene Store keeps it. back: theirs again. */
    depositSantim: santim().notNull().default(0),
    depositState: varchar({ length: 4 }).$type<"held" | "lost" | "back">(),
    banId: integer().references(() => bans.id),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("strikes_once").on(t.userId, t.about),
    index("strikes_phone_idx").on(t.phone),
    index("strikes_status_idx").on(t.status, t.id),
    index("strikes_shop_idx").on(t.shopId),
    check("strikes_status", sql`${t.status} in ('counts', 'waiting', 'dismissed')`),
    check(
      "strikes_deposit",
      sql`${t.depositState} is null or (${t.depositState} in ('held', 'lost', 'back') and ${t.depositSantim} > 0)`,
    ),
  ],
);

/** Something that looks wrong. It accuses nobody: a person from the team decides. */
export const cheatFlags = pgTable(
  "cheat_flags",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    area: varchar({ length: 8 }).$type<BanArea>().notNull(),
    /** What was seen, e.g. "team_phone", "only_this_shop" (services/bans.ts FLAGS). */
    kind: varchar({ length: 24 }).notNull(),
    /** Where: "auction:12", "group:4", "earning:9", "thing:31". */
    about: varchar({ length: 32 }).notNull(),
    userId: person().references(() => users.id),
    shopId: integer().references(() => shops.id),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    status: varchar({ length: 8 }).notNull().default("open"),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("cheat_flags_once").on(t.kind, t.about, sql`coalesce(${t.userId}, 0)`),
    index("cheat_flags_open_idx").on(t.status, t.id),
    index("cheat_flags_about_idx").on(t.about),
    index("cheat_flags_user_idx").on(t.userId),
    index("cheat_flags_shop_idx").on(t.shopId),
    check("cheat_flags_status", sql`${t.status} in ('open', 'fine', 'acted')`),
  ],
);

// ── Auctions ─────────────────────────────────────────────────

/**
 * One piece of one version, put aside while the auction runs (services/auctions.ts).
 *
 * open → (checking) → won → sold, or lapsed when the winner didn't buy, then won again by the next
 * person or unsold. stopped: by the shop or Yene Store. paying: waits until the team has seen the
 * hosting fee (services/deposits.ts), and nobody but the shop sees it until then.
 */
export const AUCTION_STATUS = [
  "paying",
  "open",
  "checking",
  "won",
  "sold",
  "lapsed",
  "unsold",
  "stopped",
] as const;
export type AuctionStatus = (typeof AUCTION_STATUS)[number];
export const auctions = pgTable(
  "auctions",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    publicId: varchar({ length: 10 }).notNull().unique(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    productId: integer().notNull(),
    variantId: integer().notNull(),
    firstSantim: santim().notNull(),
    stepSantim: santim().notNull(),
    /** The lowest price the shop sells for. Never sent to buyers. */
    reserveSantim: santim(),
    buyNowSantim: santim(),
    startsAt: ts().notNull(),
    /** Moves when someone bids in the last minutes. */
    endsAt: ts().notNull(),
    status: varchar({ length: 8 }).$type<AuctionStatus>().notNull().default("open"),
    /** The highest bid now. Null while nobody has bid. */
    priceSantim: santim(),
    leaderId: person().references(() => users.id),
    bids: integer().notNull().default(0),
    opened: integer().notNull().default(0),
    winnerId: person().references(() => users.id),
    winSantim: santim(),
    /** When the winner must have ordered, or (lapsed) the shop must have decided. */
    winUntil: ts(),
    /** How many people it was offered to. Only the first one promised to buy. */
    offers: smallint().notNull().default(0),
    /** Something of the shop's or ours stood in the winner's way: then it isn't their fault. */
    winBlockedAt: ts(),
    /** Warned the winner that time is running out. */
    remindedAt: ts(),
    orderId: integer(),
    requestId: integer(),
    stopReason: varchar({ length: 200 }),
    stoppedBy: varchar({ length: 8 }).$type<"shop" | "platform" | "system">(),
    /** The team wants to look first: the result waits for them, at most a day. */
    checkUntil: ts(),
    /** The deposit each bid needs, in percent, as it was when the auction was made. 0 = none. */
    depositPct: smallint().notNull().default(0),
    /** Where to post it once the hosting fee is seen: channel ids. */
    postTo: integer().array().notNull().default([]),
    /** A shop that takes no orders (cars) has until then to say the winner didn't buy. */
    heldUntil: ts(),
    createdBy: person()
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "auctions_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("auctions_shop_idx").on(t.shopId, t.id),
    index("auctions_due_idx").on(t.status, t.endsAt),
    index("auctions_winner_idx").on(t.winnerId),
    index("auctions_leader_idx").on(t.leaderId),
    index("auctions_product_idx").on(t.productId),
    // One auction at a time for a version: two would share its pieces and confuse buyers.
    uniqueIndex("auctions_one_open")
      .on(t.variantId)
      .where(sql`${t.status} in ('paying', 'open', 'checking', 'won', 'lapsed')`),
    check(
      "auctions_status",
      sql`${t.status} in ('paying', 'open', 'checking', 'won', 'sold', 'lapsed', 'unsold', 'stopped')`,
    ),
    check(
      "auctions_prices",
      sql`${t.firstSantim} > 0 and ${t.stepSantim} > 0 and (${t.reserveSantim} is null or ${t.reserveSantim} >= ${t.firstSantim}) and (${t.buyNowSantim} is null or ${t.buyNowSantim} > ${t.firstSantim})`,
    ),
    check("auctions_time", sql`${t.endsAt} > ${t.startsAt}`),
    check("auctions_deposit", sql`${t.depositPct} between 0 and 50`),
  ],
);

/** Every bid anyone made, and the ones the app made for them. */
export const bids = pgTable(
  "bids",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    auctionId: integer()
      .notNull()
      .references(() => auctions.id),
    userId: person()
      .notNull()
      .references(() => users.id),
    amountSantim: santim().notNull(),
    /** Made by "Bid for me". */
    auto: boolean().notNull().default(false),
    /** Taken out because the person was banned or deleted their account. */
    removedAt: ts(),
    /** It was offered to this person and they didn't take it: never offered to them again. */
    passedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    index("bids_auction_idx").on(t.auctionId, t.id),
    index("bids_user_idx").on(t.userId, t.auctionId),
    check("bids_amount", sql`${t.amountSantim} > 0`),
  ],
);

/** "Bid for me": the most a person would pay. Nobody else ever sees it. */
export const bidLimits = pgTable(
  "bid_limits",
  {
    auctionId: integer()
      .notNull()
      .references(() => auctions.id),
    userId: person()
      .notNull()
      .references(() => users.id),
    maxSantim: santim().notNull(),
    /** Of two equal limits the earlier one wins. */
    setAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.auctionId, t.userId] }), index("bid_limits_user_idx").on(t.userId)],
);

// ── The deposit to bid ───────────────────────────────────────

/**
 * Every change of a person's deposit (services/deposits.ts). What they have is the sum; what of it is
 * in use follows from their bids and wins, so the two can't drift apart. Nothing here is ever changed.
 */
export const depositMoves = pgTable(
  "deposit_moves",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: person()
      .notNull()
      .references(() => users.id),
    /** paid: the team saw the money. back: asked for it. kept: it couldn't be sent, so it is here again. lost: won and didn't buy. */
    kind: varchar({ length: 4 }).$type<"paid" | "back" | "kept" | "lost">().notNull(),
    /** More is above zero, less is below. */
    santim: santim().notNull(),
    paymentId: integer()
      .unique()
      .references((): AnyPgColumn => payments.id),
    returnId: integer().references((): AnyPgColumn => depositReturns.id),
    strikeId: integer()
      .unique()
      .references((): AnyPgColumn => strikes.id),
    createdAt: createdAt(),
  },
  (t) => [
    index("deposit_moves_user_idx").on(t.userId, t.id),
    uniqueIndex("deposit_moves_return_once").on(t.returnId, t.kind),
    check(
      "deposit_moves_kind",
      sql`(${t.kind} = 'paid' and ${t.santim} > 0 and ${t.paymentId} is not null) or (${t.kind} = 'back' and ${t.santim} < 0 and ${t.returnId} is not null) or (${t.kind} = 'kept' and ${t.santim} > 0 and ${t.returnId} is not null) or (${t.kind} = 'lost' and ${t.santim} < 0 and ${t.strikeId} is not null)`,
    ),
  ],
);

/** "Send my money back": it leaves the deposit at once, and a person from the team sends it. */
export const depositReturns = pgTable(
  "deposit_returns",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: person()
      .notNull()
      .references(() => users.id),
    /** Their checked number when they asked: where the money goes. */
    phone: varchar({ length: 16 }),
    santim: santim().notNull(),
    status: varchar({ length: 7 }).$type<"waiting" | "sent" | "failed">().notNull().default("waiting"),
    /** The transaction number of the money sent. */
    reference: varchar({ length: 40 }),
    note: varchar({ length: 300 }),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("deposit_returns_one")
      .on(t.userId)
      .where(sql`${t.status} = 'waiting'`),
    index("deposit_returns_status_idx").on(t.status, t.id),
    check("deposit_returns_status", sql`${t.status} in ('waiting', 'sent', 'failed') and ${t.santim} > 0`),
  ],
);

// ── Buy together ─────────────────────────────────────────────

/** What a shop offers to people who buy an item together. */
export const groupOffers = pgTable(
  "group_offers",
  {
    productId: integer().primaryKey(),
    shopId: integer().notNull(),
    offSantim: santim().notNull(),
    people: smallint().notNull(),
    hours: smallint().notNull(),
    /** Give the price when only one person is missing. */
    near: boolean().notNull().default(false),
    active: boolean().notNull().default(true),
    updatedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "group_offers_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("group_offers_shop_idx").on(t.shopId),
    check(
      "group_offers_rules",
      sql`${t.offSantim} > 0 and ${t.people} between 2 and 20 and ${t.hours} between 6 and 72`,
    ),
  ],
);

/** A group someone started. Its rules are fixed when it starts. */
export const groups = pgTable(
  "groups",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    publicId: varchar({ length: 10 }).notNull().unique(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    productId: integer().notNull(),
    offSantim: santim().notNull(),
    people: smallint().notNull(),
    near: boolean().notNull(),
    starterId: person()
      .notNull()
      .references(() => users.id),
    status: varchar({ length: 8 }).$type<"open" | "full" | "failed" | "stopped">().notNull().default("open"),
    endsAt: ts().notNull(),
    createdAt: createdAt(),
    closedAt: ts(),
  },
  (t) => [
    foreignKey({
      name: "groups_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("groups_due_idx").on(t.status, t.endsAt),
    index("groups_product_idx").on(t.productId, t.status),
    index("groups_shop_idx").on(t.shopId, t.id),
    index("groups_starter_idx").on(t.starterId),
    check("groups_status", sql`${t.status} in ('open', 'full', 'failed', 'stopped')`),
  ],
);

/**
 * A person's place. in → (group full) ordering → ordered, or failed when the order couldn't be made;
 * out: they left, or the group didn't fill. The address is kept only until the place is settled.
 */
export const groupMembers = pgTable(
  "group_members",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    groupId: integer()
      .notNull()
      .references(() => groups.id),
    shopId: integer().notNull(),
    userId: person()
      .notNull()
      .references(() => users.id),
    phone: varchar({ length: 16 }),
    variantId: integer().notNull(),
    unitSantim: santim().notNull(),
    normalSantim: santim().notNull(),
    fulfilment: varchar({ length: 8 }).$type<"delivery" | "pickup">().notNull(),
    zoneId: integer(),
    address: varchar({ length: 300 }),
    note: varchar({ length: 500 }),
    status: varchar({ length: 8 })
      .$type<"in" | "ordering" | "ordered" | "failed" | "out">()
      .notNull()
      .default("in"),
    orderId: integer(),
    joinedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "group_members_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    uniqueIndex("group_members_once")
      .on(t.groupId, t.userId)
      .where(sql`${t.status} <> 'out'`),
    uniqueIndex("group_members_phone_once")
      .on(t.groupId, t.phone)
      .where(sql`${t.status} <> 'out'`),
    index("group_members_user_idx").on(t.userId, t.id),
    index("group_members_ordering_idx")
      .on(t.id)
      .where(sql`${t.status} = 'ordering'`),
    check("group_members_status", sql`${t.status} in ('in', 'ordering', 'ordered', 'failed', 'out')`),
  ],
);

// ── Sell one thing (services/things.ts, services/id-check.ts) ─

/** unpaid: waits for its fee. declined: the team said no, or took it down; it can be changed and sent again. */
export const THING_STATUSES = ["unpaid", "waiting", "live", "declined", "ended", "sold", "removed"] as const;
export type ThingStatus = (typeof THING_STATUSES)[number];
export const CONDITIONS = ["new", "like_new", "good", "used", "parts"] as const;
export type Condition = (typeof CONDITIONS)[number];

/** Something a person sells themselves, without a shop. */
export const things = pgTable(
  "things",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** In links: thing_Ab3dE9. */
    publicId: varchar({ length: 6 }).notNull().unique(),
    sellerId: person()
      .notNull()
      .references(() => users.id),
    /** The checked number when it was sent: three free things are counted by it too. */
    phone: varchar({ length: 16 }),
    name: varchar({ length: 80 }).notNull(),
    description: varchar({ length: 1000 }),
    priceSantim: santim().notNull(),
    /** The price can be discussed. */
    talks: boolean().notNull().default(false),
    /** A search category (lib/find-words.ts CATEGORIES). */
    category: varchar({ length: 24 }).notNull(),
    condition: varchar({ length: 8 }).$type<Condition>().notNull(),
    /** A known area's key (AREAS), or as typed. */
    area: varchar({ length: 40 }).notNull(),
    showPhone: boolean().notNull().default(false),
    searchText: text().notNull().default(""),
    status: varchar({ length: 8 }).$type<ThingStatus>().notNull(),
    /** Why the team said no. */
    note: varchar({ length: 300 }),
    /** In a paid place, so it isn't one of the free ones. */
    extra: boolean().notNull().default(false),
    /** The team approved what it says now, and at which price. */
    ok: boolean().notNull().default(false),
    okPriceSantim: santim(),
    /** People who opened it. */
    opened: integer().notNull().default(0),
    /** When its photos were compared with other people's. */
    comparedAt: ts(),
    sentAt: createdAt(),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
    endsAt: ts(),
    /** "Is it still for sale?" was sent for this end. */
    askedAt: ts(),
    /** Made by the app once per form: sent twice, saved once. */
    clientKey: varchar({ length: 40 }),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("things_client_key").on(t.sellerId, t.clientKey),
    index("things_seller_idx").on(t.sellerId, t.id),
    index("things_phone_idx").on(t.phone),
    index("things_status_idx").on(t.status, t.id),
    index("things_live_idx")
      .on(t.endsAt)
      .where(sql`${t.status} = 'live'`),
    check("things_price", sql`${t.priceSantim} > 0`),
    check(
      "things_status",
      sql`${t.status} in ('unpaid', 'waiting', 'live', 'declined', 'ended', 'sold', 'removed')`,
    ),
    check("things_condition", sql`${t.condition} in ('new', 'like_new', 'good', 'used', 'parts')`),
    check("things_live_end", sql`${t.status} <> 'live' or ${t.endsAt} is not null`),
  ],
);

/** A thing's photos, and what each looks like in 128 bits, to find one used before by someone else. */
export const thingPhotos = pgTable(
  "thing_photos",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    thingId: integer()
      .notNull()
      .references(() => things.id, { onDelete: "cascade" }),
    /** Null once the photo is gone; what it looked like stays. */
    key: varchar({ length: 120 }).unique(),
    sort: smallint().notNull().default(0),
    across: bigint({ mode: "bigint" }),
    down: bigint({ mode: "bigint" }),
  },
  (t) => [index("thing_photos_thing_idx").on(t.thingId, t.sort)],
);

export const ID_KINDS = ["kebele", "fayda", "passport"] as const;
export type IdKind = (typeof ID_KINDS)[number];
/** ask: the team needs another photo. */
export type IdStatus = "waiting" | "approved" | "ask" | "declined";

/** Who a person selling without a shop is: one row per person, seen only by those who check it. */
export const idChecks = pgTable(
  "id_checks",
  {
    userId: person()
      .primaryKey()
      .references(() => users.id),
    /** The number it was checked with: another number is asked again. */
    phone: varchar({ length: 16 }),
    kind: varchar({ length: 8 }).$type<IdKind>().notNull(),
    /** Private bucket, i/…. Null once it was removed: "checked on <date>" stays. */
    photoKey: varchar({ length: 120 }).unique(),
    status: varchar({ length: 8 }).$type<IdStatus>().notNull().default("waiting"),
    note: varchar({ length: 300 }),
    sentAt: createdAt(),
    decidedBy: person().references(() => users.id),
    decidedAt: ts(),
  },
  (t) => [
    index("id_checks_status_idx").on(t.status, t.sentAt),
    index("id_checks_phone_idx").on(t.phone),
    check("id_checks_kind", sql`${t.kind} in ('kebele', 'fayda', 'passport')`),
    check("id_checks_status", sql`${t.status} in ('waiting', 'approved', 'ask', 'declined')`),
  ],
);

// ── Questions (services/questions.ts) ────────────────────────

export const QUESTION_KINDS = ["item", "thing", "auction"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/** One buyer writing to a shop or a person about one item, thing or auction. */
export const questionThreads = pgTable(
  "question_threads",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    kind: varchar({ length: 8 }).$type<QuestionKind>().notNull(),
    /** products.id, things.id or auctions.id. */
    targetId: integer().notNull(),
    buyerId: person()
      .notNull()
      .references(() => users.id),
    /** The other side: a shop, or a person. */
    shopId: integer().references(() => shops.id),
    sellerId: person().references(() => users.id),
    /** The buyer wrote last: an answer is waited for. */
    waiting: boolean().notNull().default(true),
    /** Since when one side has something new to read; null when it has read everything. */
    newForBuyer: ts(),
    newForSeller: ts(),
    lastAt: createdAt(),
    /** One side ended it: nobody can write any more. */
    stoppedAt: ts(),
    stoppedBy: varchar({ length: 6 }).$type<"buyer" | "seller">(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("question_threads_once").on(t.kind, t.targetId, t.buyerId),
    index("question_threads_shop_idx").on(t.shopId, t.lastAt),
    index("question_threads_seller_idx").on(t.sellerId, t.lastAt),
    index("question_threads_buyer_idx").on(t.buyerId, t.lastAt),
    check("question_threads_kind", sql`${t.kind} in ('item', 'thing', 'auction')`),
    check("question_threads_side", sql`num_nonnulls(${t.shopId}, ${t.sellerId}) = 1`),
  ],
);

export const questionMessages = pgTable(
  "question_messages",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    threadId: integer()
      .notNull()
      .references(() => questionThreads.id, { onDelete: "cascade" }),
    /** Which side wrote it. */
    side: varchar({ length: 6 }).$type<"buyer" | "seller">().notNull(),
    authorId: person()
      .notNull()
      .references(() => users.id),
    body: varchar({ length: 500 }).notNull(),
    /** On an answer the shop shows on the item's page: the question it answers. */
    publicFor: integer(),
    createdAt: createdAt(),
  },
  (t) => [
    index("question_messages_thread_idx").on(t.threadId, t.id),
    index("question_messages_author_idx").on(t.authorId),
    index("question_messages_public_idx")
      .on(t.threadId)
      .where(sql`${t.publicFor} is not null`),
    check("question_messages_side", sql`${t.side} in ('buyer', 'seller')`),
  ],
);

// ── "Problem with my order" (services/order-problems.ts) ─────

export const PROBLEM_REASONS = ["wrong", "broken", "missing", "other"] as const;
export type ProblemReason = (typeof PROBLEM_REASONS)[number];
/** What the shop will do. Yene Store moves no money. */
export const PROBLEM_ANSWERS = ["replace", "refund", "explain"] as const;
export type ProblemAnswer = (typeof PROBLEM_ANSWERS)[number];
export type ProblemStatus = "open" | "answered" | "team" | "solved" | "closed";

/** One per order. open → answered → solved by the buyer, or the team looks (team) and closes it. */
export const orderProblems = pgTable(
  "order_problems",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    orderId: integer().notNull().unique(),
    buyerId: person()
      .notNull()
      .references(() => users.id),
    reason: varchar({ length: 8 }).$type<ProblemReason>().notNull(),
    body: varchar({ length: 1000 }),
    /** Private bucket, q/…: seen by the buyer, the shop and the team. */
    photos: text().array().notNull().default([]),
    status: varchar({ length: 8 }).$type<ProblemStatus>().notNull().default("open"),
    answer: varchar({ length: 8 }).$type<ProblemAnswer>(),
    answerNote: varchar({ length: 500 }),
    answeredBy: person().references(() => users.id),
    answeredAt: ts(),
    /** The buyer asked Yene Store to look. */
    teamAt: ts(),
    outcome: varchar({ length: 500 }),
    /** The team says the buyer got the money back, or didn't. Null: what the shop answered counts. */
    moneyBack: boolean(),
    closedBy: person().references(() => users.id),
    closedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "order_problems_order_fk",
      columns: [t.shopId, t.orderId],
      foreignColumns: [orders.shopId, orders.id],
    }),
    index("order_problems_shop_idx").on(t.shopId, t.status, t.id),
    index("order_problems_status_idx").on(t.status, t.id),
    index("order_problems_buyer_idx").on(t.buyerId),
    index("order_problems_photos_idx").using("gin", t.photos),
    check("order_problems_reason", sql`${t.reason} in ('wrong', 'broken', 'missing', 'other')`),
    check("order_problems_answer", sql`${t.answer} in ('replace', 'refund', 'explain')`),
    check("order_problems_status", sql`${t.status} in ('open', 'answered', 'team', 'solved', 'closed')`),
  ],
);

// ── Posts become items (services/posts.ts) ───────────────────

/**
 * Posts that arrived together, from one person's chat with the bot or from one connected channel.
 * open → (asking which shop) → reading → done. The bot answers once for each.
 */
export const postBatches = pgTable(
  "post_batches",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** Where they arrived: the person's own chat, or the channel. */
    chatId: bigint({ mode: "number" }).notNull(),
    /** Who sent them; null for a channel's own new posts. */
    userId: person().references(() => users.id),
    channelId: integer(),
    /** The shop they are for, once known. */
    shopId: integer().references(() => shops.id),
    status: varchar({ length: 8 }).$type<"open" | "asking" | "reading" | "done">().notNull().default("open"),
    /** Posts that gave no item: sent before, made by Yene Store, nothing for sale, over the limit. */
    known: integer().notNull().default(0),
    ours: integer().notNull().default(0),
    nothing: integer().notNull().default(0),
    over: integer().notNull().default(0),
    /** Posts that couldn't be read, however often it was tried. */
    failed: integer().notNull().default(0),
    tries: smallint().notNull().default(0),
    lastAt: createdAt(),
    lockedUntil: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("post_batches_open_key")
      .on(t.chatId)
      .where(sql`${t.status} = 'open'`),
    index("post_batches_due_idx")
      .on(t.status, t.lastAt)
      .where(sql`${t.status} <> 'done'`),
    index("post_batches_user_idx").on(t.userId),
    index("post_batches_shop_idx").on(t.shopId),
    check("post_batches_status", sql`${t.status} in ('open', 'asking', 'reading', 'done')`),
  ],
);

/** An item read from a post. Only the shop sees it until it is put on sale, which makes a product. */
export const postItems = pgTable(
  "post_items",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    batchId: integer(),
    userId: person().references(() => users.id),
    /** The channel the post stands in, so it is not posted there again as a new item. */
    originChat: bigint({ mode: "number" }),
    postedAt: ts(),
    /** The post as written; emptied a month after the item is done with. */
    words: varchar({ length: 4096 }).notNull().default(""),
    marks: jsonb().$type<Mark[]>().notNull().default([]),
    name: varchar({ length: 120 }).notNull().default(""),
    priceSantim: santim(),
    /** The post has several prices, or "from 500". */
    unsure: boolean().notNull().default(false),
    sizes: jsonb().$type<string[]>().notNull().default([]),
    categoryId: integer(),
    /** Keys of photos in storage, the first is the main one. */
    photos: jsonb().$type<string[]>().notNull().default([]),
    /** How many there are of each; null: asked when it is put on sale. */
    pieces: integer(),
    /** The name of an item that looks like the same one. */
    sameAs: varchar({ length: 120 }),
    /** Someone from the shop looked at it and saved it. */
    checked: boolean().notNull().default(false),
    status: varchar({ length: 8 }).$type<"waiting" | "done" | "skipped">().notNull().default("waiting"),
    productId: integer(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "post_items_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("post_items_shop_idx").on(t.shopId, t.status, t.id),
    index("post_items_batch_idx").on(t.batchId),
    index("post_items_product_idx").on(t.productId),
    index("post_items_user_idx").on(t.userId),
    check("post_items_status", sql`${t.status} in ('waiting', 'done', 'skipped')`),
    check("post_items_price", sql`${t.priceSantim} is null or ${t.priceSantim} > 0`),
    check("post_items_pieces", sql`${t.pieces} is null or ${t.pieces} >= 0`),
  ],
);

/**
 * One Telegram message of a batch. Kept for half a year (without its words), so a post sent twice,
 * or an update Telegram sends again, never makes a second item.
 */
export const postMessages = pgTable(
  "post_messages",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    batchId: integer()
      .notNull()
      .references(() => postBatches.id, { onDelete: "cascade" }),
    chatId: bigint({ mode: "number" }).notNull(),
    messageId: integer().notNull(),
    /** The photos of one post have the same one. */
    albumId: varchar({ length: 40 }),
    /** The channel post this is, or is a copy of. */
    originChat: bigint({ mode: "number" }),
    originMessage: integer(),
    postedAt: ts().notNull(),
    words: varchar({ length: 4096 }),
    /** Places Telegram shows crossed out. */
    struck: jsonb().$type<[number, number][]>(),
    /** Telegram's name for the photo. Its download address has the bot's key in it: never kept. */
    fileId: varchar({ length: 255 }),
    fileUid: varchar({ length: 64 }),
    /** Made by Yene Store: never read again. */
    ours: boolean().notNull().default(false),
    read: boolean().notNull().default(false),
    /** Its words went into the item: an edit of this one is read, one of its album's others isn't. */
    said: boolean().notNull().default(false),
    itemId: integer().references(() => postItems.id, { onDelete: "cascade" }),
  },
  (t) => [
    uniqueIndex("post_messages_once").on(t.chatId, t.messageId),
    index("post_messages_batch_idx").on(t.batchId),
    index("post_messages_origin_idx").on(t.originChat, t.originMessage),
    index("post_messages_album_idx").on(t.chatId, t.albumId),
    index("post_messages_file_idx").on(t.fileUid),
    index("post_messages_item_idx").on(t.itemId),
  ],
);

// ── Search with a photo ──────────────────────────────────────

const bytes = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/** What an item's first photo looks like, as numbers (src/photo/child.ts), to find others like it. */
export const productLooks = pgTable(
  "product_looks",
  {
    productId: integer().primaryKey(),
    shopId: integer().notNull(),
    /** The photo they are of: another first photo is read again. */
    photo: text().notNull(),
    /** Null when the photo couldn't be read; it is tried again a day later. */
    numbers: bytes(),
    updatedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "product_looks_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }).onDelete("cascade"),
    index("product_looks_shop_idx").on(t.shopId),
    index("product_looks_updated_idx").on(t.updatedAt, t.productId),
  ],
);
