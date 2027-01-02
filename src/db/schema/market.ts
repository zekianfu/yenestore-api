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
} from "drizzle-orm/pg-core";
import type { Mark } from "../../lib/post-parse";
import { products, shops, users, variants } from "./index";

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

// ── Auctions ─────────────────────────────────────────────────

/**
 * One piece of one version, put aside while the auction runs (services/auctions.ts).
 *
 * open → (checking) → won → sold, or lapsed when the winner didn't buy, then won again by the next
 * person or unsold. stopped: by the shop or Yene Store.
 */
export const AUCTION_STATUS = ["open", "checking", "won", "sold", "lapsed", "unsold", "stopped"] as const;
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
    index("auctions_product_idx").on(t.productId),
    // One auction at a time for a version: two would share its pieces and confuse buyers.
    uniqueIndex("auctions_one_open")
      .on(t.variantId)
      .where(sql`${t.status} in ('open', 'checking', 'won', 'lapsed')`),
    check(
      "auctions_status",
      sql`${t.status} in ('open', 'checking', 'won', 'sold', 'lapsed', 'unsold', 'stopped')`,
    ),
    check(
      "auctions_prices",
      sql`${t.firstSantim} > 0 and ${t.stepSantim} > 0 and (${t.reserveSantim} is null or ${t.reserveSantim} >= ${t.firstSantim}) and (${t.buyNowSantim} is null or ${t.buyNowSantim} > ${t.firstSantim})`,
    ),
    check("auctions_time", sql`${t.endsAt} > ${t.startsAt}`),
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
