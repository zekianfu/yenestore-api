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
} from "drizzle-orm/pg-core";
import { orders, products, shops, users, variants } from "./index";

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
    /** A top place: asked for, then paid and confirmed. */
    top: boolean().notNull().default(false),
    topUntil: ts(),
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
