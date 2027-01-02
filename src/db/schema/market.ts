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
