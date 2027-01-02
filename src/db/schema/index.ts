import type { PageDoc } from "../../services/shop-page";
import { dealItems } from "./market";
import { sql } from "drizzle-orm";
import { auctions, questionThreads, things } from "./market";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Yene Store data (plan section 11). Money is whole santim (1 ETB = 100).
 *
 * Money columns are bigint: a car price or a large order passes 2^31 santim (21.4M ETB).
 *
 * Shop separation is enforced twice:
 *  1. In code: every shop query goes through `src/db/scope.ts`, which always filters by shop.
 *  2. In the database: every shop-owned row carries `shop_id`, and rows that point at each
 *     other do so with (shop_id, id) foreign keys, so an order item can never point at another
 *     shop's variant even if the code had a bug.
 */

const ts = (name?: string) =>
  name ? timestamp(name, { withTimezone: true }) : timestamp({ withTimezone: true });
const createdAt = () => ts().notNull().defaultNow();
/** Postgres' own search type. The server writes its text itself (services/find-index.ts). */
const searchDoc = customType<{ data: string }>({ dataType: () => "tsvector" });

// ── Enums ────────────────────────────────────────────────────

export const language = pgEnum("language", ["am", "en", "om"]);
export const shopStatus = pgEnum("shop_status", ["setup", "open", "paused", "closed"]);
export const memberRole = pgEnum("member_role", ["owner", "manager", "staff"]);
export const productStatus = pgEnum("product_status", ["draft", "active", "hidden"]);
export const fulfilment = pgEnum("fulfilment", ["delivery", "pickup"]);
export const orderStatus = pgEnum("order_status", [
  "new",
  "confirmed",
  "out_for_delivery",
  "ready_for_pickup",
  "delivered",
  "cancelled",
]);
/** held: stock reserved while unconfirmed (max 2 h) · released: hold ran out · taken · returned. */
export const stockState = pgEnum("stock_state", ["held", "released", "taken", "returned"]);
export const actorKind = pgEnum("actor_kind", ["buyer", "staff", "system", "platform"]);
export const outboxStatus = pgEnum("outbox_status", ["pending", "sent", "dead"]);
export const jobStatus = pgEnum("job_status", ["pending", "running", "done", "failed"]);
/** Paywall: the opening fee (with the application) or a plan's months (from the shop). */
export const paymentKind = pgEnum("payment_kind", [
  "opening",
  "plan",
  "ad",
  "deal",
  "thing",
  "deposit",
  "hosting",
]);
export const paymentMethod = pgEnum("payment_method", ["telebirr", "bank"]);
export const paymentStatus = pgEnum("payment_status", [
  "waiting",
  "confirmed",
  "rejected",
  "to_refund",
  "refunded",
]);

// ── People ───────────────────────────────────────────────────

/** A Telegram account. The id is Telegram's own user id. */
export const users = pgTable(
  "users",
  {
    id: bigint({ mode: "number" }).primaryKey(),
    firstName: varchar({ length: 128 }).notNull(),
    lastName: varchar({ length: 128 }),
    username: varchar({ length: 64 }),
    language: language(),
    /** Set only from a contact the bot received from this same account (plan section 2). */
    phone: varchar({ length: 16 }),
    phoneVerifiedAt: ts(),
    /** The person allowed bot messages (requestWriteAccess or pressed Start). */
    canMessage: boolean().notNull().default(false),
    /** Telegram answered 403: the person blocked the bot. Cleared when they write to it again. */
    unreachableAt: ts(),
    /** When the person last placed an order anywhere (the admin's buyers list, newest first). */
    lastOrderAt: ts(),
    /** The delivery address the buyer chose to remember at checkout; they can remove it in Settings. */
    savedAddress: varchar({ length: 300 }),
    /** "Personalised for me" in Settings (For you): off = nothing is learned, popular items shown. */
    personalised: boolean().notNull().default(true),
    /** "Clear my history": follows and orders before this no longer shape For you. */
    interestClearedAt: ts(),
    /**
     * When the person deleted their account. Their row stays (orders and reviews point at it) but
     * everything personal was wiped; orders and reviews from before this show "Deleted user", and
     * if they open Yene Store again they start with an empty history.
     */
    forgottenAt: ts(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    index("users_created_idx").on(t.createdAt),
    index("users_last_order_idx")
      .on(t.lastOrderAt)
      .where(sql`${t.lastOrderAt} is not null`),
  ],
);

/**
 * Yene Store's own team (plan section 4.3): super_admin = everything; reviewer = approve, ask for
 * more, decline; support = look only (step 3d).
 */
export const PLATFORM_ROLES = ["super_admin", "reviewer", "support"] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];
export const platformStaff = pgTable(
  "platform_staff",
  {
    userId: bigint({ mode: "number" })
      .primaryKey()
      .references(() => users.id),
    role: varchar({ length: 16 }).$type<PlatformRole>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [check("platform_staff_role", sql`${t.role} in ('super_admin', 'reviewer', 'support')`)],
);

// ── Applying (plan section 4) ────────────────────────────────

export const applicationStatus = pgEnum("application_status", [
  "draft",
  "submitted",
  "needs_info",
  "approved",
  "declined",
]);
/** What shows the business is real: a trade licence, or (home sellers, decision 5) an ID. */
export const applicationProof = pgEnum("application_proof", ["licence", "id"]);

/**
 * A business asking to open a shop. Saved after every step, so the applicant can stop and come
 * back. Photo keys point into the PRIVATE bucket (a/<application id>/<kind>/<uuid>.<ext>), which
 * only platform staff can read through the server. One open application per person.
 */
// ── Shop kinds ───────────────────────────────────────────────

/** One product field a shop kind asks for. A field the super admin removes is only hidden:
 * what shops typed stays in products.facts and shows again if the field comes back. */
export interface KindField {
  key: string;
  label: string;
  labelAm: string;
  /** A list to pick from; without it the field is free text. */
  choices?: string[];
  hidden?: boolean;
}

/**
 * What a shop sells (shop kinds, kinds.png): its names, the product fields it asks for, and how
 * buyers act: "order" (cart, cash on delivery) or "ask" (call the seller or send a request). The
 * built-in kinds are seeded by the migration; the super admin adds and edits kinds. A kind a
 * shop uses is never deleted (shops.type points at it), only hidden from new sign-ups.
 */
export const shopKinds = pgTable(
  "shop_kinds",
  {
    key: varchar({ length: 24 }).primaryKey(),
    nameEn: varchar({ length: 40 }).notNull(),
    nameAm: varchar({ length: 40 }).notNull(),
    noteEn: varchar({ length: 80 }).notNull().default(""),
    noteAm: varchar({ length: 80 }).notNull().default(""),
    /** An app icon name (device, shirt, box, car, key, home…). */
    icon: varchar({ length: 16 }).notNull().default("box"),
    colour: varchar({ length: 7 }).notNull().default("#8E8E93"),
    mode: varchar({ length: 8 }).$type<"order" | "ask">().notNull().default("order"),
    /** What a price is for, first is the default: item, day, month. */
    units: jsonb().$type<Array<"item" | "day" | "month">>().notNull().default(["item"]),
    /** What an "ask" request asks for: nothing, a from–to range (rentals), or a day (visits). */
    dates: varchar({ length: 8 }).$type<"none" | "range" | "day">().notNull().default("none"),
    fields: jsonb().$type<KindField[]>().notNull().default([]),
    /** Option names products of this kind use for versions; empty: the shop names its own. */
    options: jsonb().$type<string[]>().notNull().default([]),
    suggestions: jsonb().$type<Record<string, string[]>>().notNull().default({}),
    builtIn: boolean().notNull().default(false),
    /** Offered on the sign-up page. */
    signup: boolean().notNull().default(true),
    sort: smallint().notNull().default(100),
    createdAt: createdAt(),
    updatedAt: createdAt(),
    updatedBy: bigint({ mode: "number" }),
  },
  () => [
    check("shop_kinds_mode", sql`mode in ('order', 'ask')`),
    check("shop_kinds_dates", sql`dates in ('none', 'range', 'day')`),
    check("shop_kinds_ask_only_dates", sql`mode = 'ask' or dates = 'none'`),
  ],
);

export const applications = pgTable(
  "applications",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    status: applicationStatus().notNull().default("draft"),
    shopName: varchar({ length: 40 }),
    shopType: varchar({ length: 24 }).references(() => shopKinds.key, { onUpdate: "cascade" }),
    city: varchar({ length: 40 }),
    area: varchar({ length: 80 }),
    proof: applicationProof(),
    proofKey: varchar({ length: 120 }),
    tin: varchar({ length: 10 }),
    lat: doublePrecision(),
    lng: doublePrecision(),
    shopPhotoKey: varchar({ length: 120 }),
    /** Paywall: how the opening fee was paid, its transaction number and the receipt photo. */
    feeMethod: paymentMethod(),
    feeReference: varchar({ length: 40 }),
    feeReceiptKey: varchar({ length: 120 }),
    /** The fee asked for when the application was first sent (0 = none). Kept for resends. */
    feeSantim: bigint({ mode: "number" }),
    /** The applicant's checked phone, copied when they send it. */
    phone: varchar({ length: 16 }),
    agreedAt: ts(),
    submittedAt: ts(),
    decidedAt: ts(),
    decidedBy: bigint({ mode: "number" }).references(() => users.id),
    /** "Ask for more" text or the decline reason; the applicant sees it. */
    decisionNote: varchar({ length: 500 }),
    /** The shop made when it was approved (step 3b). */
    shopId: integer().references((): AnyPgColumn => shops.id),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("applications_one_open")
      .on(t.userId)
      .where(sql`${t.status} in ('draft', 'submitted', 'needs_info')`),
    index("applications_status_idx").on(t.status, t.submittedAt),
    check("applications_tin", sql`${t.tin} is null or ${t.tin} ~ '^[0-9]{10}$'`),
  ],
);

// ── Shops ────────────────────────────────────────────────────

export const shops = pgTable(
  "shops",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** Current code (plan section 3.1). Every code ever used is also in shop_codes. */
    code: varchar({ length: 30 }).notNull().unique(),
    name: varchar({ length: 80 }).notNull(),
    type: varchar({ length: 24 })
      .notNull()
      .references(() => shopKinds.key, { onUpdate: "cascade" }),
    status: shopStatus().notNull().default("setup"),
    accentColor: varchar({ length: 7 }).notNull().default("#2A78C0"),
    logoUrl: text(),
    welcomeText: varchar({ length: 280 }),
    languages: language()
      .array()
      .notNull()
      .default(sql`'{am,en}'::language[]`),
    phone: varchar({ length: 16 }),
    city: varchar({ length: 64 }),
    area: varchar({ length: 64 }),
    deliveryEnabled: boolean().notNull().default(true),
    pickupEnabled: boolean().notNull().default(false),
    pickupAddress: varchar({ length: 200 }),
    pickupHours: varchar({ length: 120 }),
    /** Delivery is free when the items cost at least this much (plan section 5). Null = never free. */
    freeDeliveryAboveSantim: bigint({ mode: "number" }),
    /** "Same day if ordered before 16:00", shown to buyers. */
    deliveryTimeText: varchar({ length: 120 }),
    /** "Closed until …" text while paused. */
    pausedUntil: ts(),
    /** Opening days and hours shown to buyers ("Mon–Sat 9:00–19:00"), step 3c. */
    hoursText: varchar({ length: 120 }),
    /** Returns and warranty, shown to buyers. A template is offered (plan section 5). */
    policyText: varchar({ length: 1500 }),
    /** When the owner first opened the shop to buyers. */
    openedAt: ts(),
    /** Who paused or closed the shop: the owner, or Yene Store (only Yene Store can undo its own). */
    statusBy: varchar({ length: 16 }).$type<"owner" | "platform" | "billing">(),
    /** Why Yene Store paused or closed it; shown to the shop's owner, never to buyers. */
    statusNote: varchar({ length: 300 }),
    maxQtyPerItem: smallint().notNull().default(10),
    /** Most of one variant that unconfirmed orders may hold together (plan section 7). */
    maxHeldPerVariant: smallint().notNull().default(3),
    lowStockAt: smallint().notNull().default(1),
    /** Paywall: the shop's plan (null = none chosen yet; no limits apply). */
    planId: integer().references((): AnyPgColumn => plans.id),
    /** Paid time from confirmed plan payments. */
    paidUntil: ts(),
    /** Free time given by Yene Store staff. */
    freeUntil: ts(),
    freeForever: boolean().notNull().default(false),
    // Marketplace: shown reviews only, kept in step with the reviews table in the same transaction.
    /** Search engines may list the shop and its items (owner's choice; on unless turned off, 27 Dec). */
    searchListed: boolean().notNull().default(true),
    ratingCount: integer().notNull().default(0),
    ratingTotal: integer().notNull().default(0),
    /** Verified badge: when Yene Store approved it (null = not verified). */
    verifiedAt: ts(),
    /** When the monthly check last found it below the rules; cleared when it's back above. */
    verifyWarnedAt: ts(),
    /** When the monthly check last looked at this verified shop. */
    verifyCheckedAt: ts(),
    // Deleted by Yene Store (27 Dec): wiped, renamed, its code freed. Orders and payments stay.
    deletedAt: ts(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    check("shops_code_format", sql`${t.code} ~ '^[a-z][a-z0-9-]{2,29}$' and ${t.code} !~ '--'`),
    check("shops_accent_format", sql`${t.accentColor} ~ '^#[0-9A-Fa-f]{6}$'`),
    check("shops_status_by", sql`${t.statusBy} is null or ${t.statusBy} in ('owner', 'platform', 'billing')`),
    check("shops_limits", sql`${t.maxQtyPerItem} between 1 and 100 and ${t.maxHeldPerVariant} >= 1`),
    check(
      "shops_free_delivery",
      sql`${t.freeDeliveryAboveSantim} is null or ${t.freeDeliveryAboveSantim} > 0`,
    ),
  ],
);

/** Every code a shop has had. Old codes keep pointing at the shop, so old links never break. */
export const shopCodes = pgTable(
  "shop_codes",
  {
    code: varchar({ length: 30 }).primaryKey(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    createdAt: createdAt(),
  },
  (t) => [index("shop_codes_shop_idx").on(t.shopId)],
);

export const shopMembers = pgTable(
  "shop_members",
  {
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    role: memberRole().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.userId] }), index("shop_members_user_idx").on(t.userId)],
);

/**
 * Join links for a shop's team (plan step 2d): t.me/<bot>?startapp=join_<16 characters>.
 * Only a SHA-256 of the token is kept, so the database alone can't be used to join. Single use,
 * 48 hours, and the owner can cancel one before it is used.
 */
export const shopInvites = pgTable(
  "shop_invites",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    tokenHash: varchar({ length: 64 }).notNull(),
    role: memberRole().notNull(),
    createdBy: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    expiresAt: ts().notNull(),
    usedAt: ts(),
    usedBy: bigint({ mode: "number" }).references(() => users.id),
    revokedAt: ts(),
  },
  (t) => [
    uniqueIndex("shop_invites_token_key").on(t.tokenHash),
    index("shop_invites_shop_idx").on(t.shopId),
    check("shop_invites_role", sql`${t.role} <> 'owner'`),
  ],
);

/** Every shop has at least one branch; stock is kept per branch (plan section 11). */
export const branches = pgTable(
  "branches",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    name: varchar({ length: 80 }).notNull(),
    address: varchar({ length: 200 }),
    isDefault: boolean().notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("branches_shop_id_key").on(t.shopId, t.id),
    uniqueIndex("branches_one_default")
      .on(t.shopId)
      .where(sql`${t.isDefault}`),
  ],
);

export const deliveryZones = pgTable(
  "delivery_zones",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    name: varchar({ length: 80 }).notNull(),
    feeSantim: bigint({ mode: "number" }).notNull(),
    active: boolean().notNull().default(true),
    sort: smallint().notNull().default(0),
  },
  (t) => [
    unique("delivery_zones_shop_id_key").on(t.shopId, t.id),
    check("delivery_zones_fee", sql`${t.feeSantim} >= 0`),
  ],
);

// ── Catalogue ────────────────────────────────────────────────

export const categories = pgTable(
  "categories",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    name: varchar({ length: 60 }).notNull(),
    icon: varchar({ length: 32 }),
    sort: smallint().notNull().default(0),
  },
  (t) => [unique("categories_shop_id_key").on(t.shopId, t.id)],
);

export const products = pgTable(
  "products",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    /** Short random id used in links: `<shop code>_p<publicId>`. */
    publicId: varchar({ length: 12 }).notNull().unique(),
    categoryId: integer(),
    name: varchar({ length: 120 }).notNull(),
    /** normalizeSearch(name + brand): kept by the code that writes products. */
    searchText: text().notNull(),
    description: varchar({ length: 4000 }),
    /** Facts from the shop type (brand, condition, warranty …), shown as a plain list. */
    facts: jsonb().$type<Record<string, string>>().notNull().default({}),
    /** What the price is for: item, day (rentals) or month (houses for rent); from its kind's units. */
    priceUnit: varchar({ length: 8 }).$type<"item" | "day" | "month">().notNull().default("item"),
    /** Option names in display order, e.g. ["Storage", "Colour"]. */
    optionNames: jsonb().$type<string[]>().notNull().default([]),
    // "Easy to find" (search round): what the owner adds so buyers find it. All optional.
    /** Yene Store's own category (lib/find-words.ts). Null = guessed from the name and the shop's kind. */
    findCategory: varchar({ length: 24 }),
    /** The name in Amharic, for the search only. */
    nameAm: varchar({ length: 120 }),
    /** Other words people use for it. */
    findWords: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: productStatus().notNull().default("draft"),
    /** Set when Yene Store staff hid it after a report: the shop can't show it again by itself. */
    platformHiddenAt: ts(),
    platformHiddenReason: varchar({ length: 300 }),
    /** When it was first shown to buyers: "new items" for followers. */
    publishedAt: ts(),
    /**
     * Deleted by the shop (owner, 27 Dec): gone for buyers and the shop, kept only so past orders,
     * receipts and reviews still show it. Status is hidden too, so every buyer query skips it.
     */
    deletedAt: ts(),
    /**
     * A product deleted while shown keeps its place in the plan's limit until this moment (the
     * 1st of the next month, Addis Ababa time). Hiding first still frees the place at once, as
     * hiding always does (owner's choice, 27 Dec).
     */
    limitHeldUntil: ts(),
    sort: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    unique("products_shop_id_key").on(t.shopId, t.id),
    foreignKey({
      name: "products_category_fk",
      columns: [t.shopId, t.categoryId],
      foreignColumns: [categories.shopId, categories.id],
    }),
    index("products_shop_list_idx").on(t.shopId, t.status, t.sort),
    index("products_search_trgm_idx").using("gin", sql`${t.searchText} gin_trgm_ops`),
    // Closest names first, straight from the index (similar items, search): R5 load test.
    index("products_search_trgm_gist").using("gist", sql`${t.searchText} gist_trgm_ops`),
    // The item alerts sweep reads what changed since its last round.
    index("products_updated_idx").on(t.updatedAt),
  ],
);

export const productPhotos = pgTable(
  "product_photos",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    productId: integer().notNull(),
    url: text().notNull(),
    sort: smallint().notNull().default(0),
  },
  (t) => [
    foreignKey({
      name: "product_photos_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }).onDelete("cascade"),
    index("product_photos_product_idx").on(t.productId, t.sort),
    // One photo file belongs to one product: removing it from a product deletes the file.
    uniqueIndex("product_photos_shop_url_key").on(t.shopId, t.url),
  ],
);

/** One per option combination, e.g. 256 GB · Blue. A product without options has one. */
export const variants = pgTable(
  "variants",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    productId: integer().notNull(),
    /** Values in the order of products.option_names, e.g. ["256 GB", "Blue"]. */
    options: jsonb().$type<string[]>().notNull().default([]),
    priceSantim: bigint({ mode: "number" }).notNull(),
    /**
     * The price before a discount, when the shop wants one shown: buyers see it crossed out
     * beside the price, with the percent off. Null = no discount. Buyers always pay priceSantim.
     */
    wasPriceSantim: bigint({ mode: "number" }),
    /** What one of these costs the shop. Never sent to buyers. Null = the owner hasn't said. */
    costSantim: bigint({ mode: "number" }),
    /** When the current discount started (or its price last dropped): "discounts" for followers. */
    discountSince: ts(),
    active: boolean().notNull().default(true),
    sort: smallint().notNull().default(0),
  },
  (t) => [
    unique("variants_shop_id_key").on(t.shopId, t.id),
    foreignKey({
      name: "variants_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    index("variants_product_idx").on(t.productId),
    check("variants_price", sql`${t.priceSantim} > 0`),
    check("variants_cost", sql`${t.costSantim} is null or ${t.costSantim} >= 0`),
    check("variants_was_price", sql`${t.wasPriceSantim} is null or ${t.wasPriceSantim} > ${t.priceSantim}`),
  ],
);

/**
 * Stock of a variant in a branch. `held` is stock reserved by unconfirmed orders.
 * The checks make overselling impossible in the database itself.
 */
export const variantStock = pgTable(
  "variant_stock",
  {
    shopId: integer().notNull(),
    variantId: integer().notNull(),
    branchId: integer().notNull(),
    onHand: integer().notNull().default(0),
    held: integer().notNull().default(0),
    /**
     * The part of `held` that is put aside for an auction or a group (services/set-aside.ts).
     * Only the "many people are ordering this" rule leaves it out.
     */
    setAside: integer().notNull().default(0),
    updatedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.variantId, t.branchId] }),
    foreignKey({
      name: "variant_stock_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    foreignKey({
      name: "variant_stock_branch_fk",
      columns: [t.shopId, t.branchId],
      foreignColumns: [branches.shopId, branches.id],
    }),
    check("variant_stock_set_aside", sql`${t.setAside} >= 0`),
    check("variant_stock_amounts", sql`${t.onHand} >= 0 and ${t.held} >= 0 and ${t.held} <= ${t.onHand}`),
    index("variant_stock_updated_idx").on(t.updatedAt),
  ],
);

// ── Orders ───────────────────────────────────────────────────

/** Next order number per shop (#1, #2, …), taken in the same transaction as the order. */
export const orderCounters = pgTable("order_counters", {
  shopId: integer()
    .primaryKey()
    .references(() => shops.id),
  next: integer().notNull().default(1),
});

export const orders = pgTable(
  "orders",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    number: integer().notNull(),
    /** Random id for the buyer's order link; never guessable from the number. */
    publicId: varchar({ length: 16 }).notNull().unique(),
    buyerId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    branchId: integer().notNull(),
    status: orderStatus().notNull().default("new"),
    fulfilment: fulfilment().notNull(),
    zoneId: integer(),
    zoneName: varchar({ length: 80 }),
    address: varchar({ length: 300 }),
    lat: doublePrecision(),
    lng: doublePrecision(),
    phone: varchar({ length: 16 }).notNull(),
    buyerName: varchar({ length: 200 }).notNull(),
    note: varchar({ length: 500 }),
    language: language().notNull(),
    subtotalSantim: bigint({ mode: "number" }).notNull(),
    /** Money off the items from a discount code (services/discounts.ts). */
    discountSantim: bigint({ mode: "number" }).notNull().default(0),
    discountId: integer(),
    discountCode: varchar({ length: 16 }),
    /** The channel or group post the buyer came from, if any (services/channels.ts). */
    channelPostId: integer(),
    deliveryFeeSantim: bigint({ mode: "number" }).notNull().default(0),
    totalSantim: bigint({ mode: "number" }).notNull(),
    stockState: stockState().notNull().default("held"),
    holdExpiresAt: ts(),
    cancelReason: varchar({ length: 32 }),
    cancelNote: varchar({ length: 300 }),
    createdAt: createdAt(),
    updatedAt: createdAt(),
    confirmedAt: ts(),
    deliveredAt: ts(),
    cancelledAt: ts(),
    /** The buyer tapped "I got my order" (R8): opens the review even if the shop never marks it delivered. */
    buyerReceivedAt: ts(),
    /** A key the app makes once per checkout, so sending the same order twice makes it once. */
    clientKey: varchar({ length: 40 }),
    /** cart, or an order the server made from a full group or an auction that was won. */
    source: varchar({ length: 8 }).$type<"cart" | "group" | "auction">().notNull().default("cart"),
  },
  (t) => [
    index("orders_channel_post_idx")
      .on(t.channelPostId)
      .where(sql`${t.channelPostId} is not null`),
    unique("orders_shop_number_key").on(t.shopId, t.number),
    unique("orders_shop_id_key").on(t.shopId, t.id),
    foreignKey({
      name: "orders_branch_fk",
      columns: [t.shopId, t.branchId],
      foreignColumns: [branches.shopId, branches.id],
    }),
    foreignKey({
      name: "orders_zone_fk",
      columns: [t.shopId, t.zoneId],
      foreignColumns: [deliveryZones.shopId, deliveryZones.id],
    }),
    foreignKey({
      name: "orders_discount_fk",
      columns: [t.shopId, t.discountId],
      foreignColumns: [discountCodes.shopId, discountCodes.id],
    }),
    index("orders_discount_idx")
      .on(t.shopId, t.discountId)
      .where(sql`${t.discountId} is not null`),
    index("orders_shop_status_idx").on(t.shopId, t.status, t.createdAt),
    index("orders_buyer_idx").on(t.buyerId, t.createdAt),
    // Dashboard, reports and today's numbers look up orders by when they happened.
    index("orders_created_idx").on(t.createdAt),
    index("orders_shop_created_idx").on(t.shopId, t.createdAt),
    index("orders_delivered_idx")
      .on(t.deliveredAt)
      .where(sql`${t.status} = 'delivered'`),
    index("orders_shop_delivered_idx")
      .on(t.shopId, t.deliveredAt)
      .where(sql`${t.status} = 'delivered'`),
    index("orders_cancelled_idx")
      .on(t.cancelledAt)
      .where(sql`${t.status} = 'cancelled'`),
    // The admin's all-orders tabs and phone search.
    index("orders_status_id_idx").on(t.status, t.id),
    index("orders_phone_idx").on(t.phone),
    // A repeated "Place order" (lost answer, double tap) gives back the same order.
    uniqueIndex("orders_client_key_idx")
      .on(t.buyerId, t.clientKey)
      .where(sql`${t.clientKey} is not null`),
    index("orders_hold_idx")
      .on(t.holdExpiresAt)
      .where(sql`${t.stockState} = 'held'`),
    check(
      "orders_totals",
      sql`${t.subtotalSantim} > 0 and ${t.deliveryFeeSantim} >= 0 and ${t.discountSantim} >= 0 and ${t.discountSantim} < ${t.subtotalSantim} and ${t.totalSantim} = ${t.subtotalSantim} - ${t.discountSantim} + ${t.deliveryFeeSantim}`,
    ),
  ],
);

/** Codes a shop gives out for money off the items. Removed ones stay for the orders that used them. */
export const discountCodes = pgTable(
  "discount_codes",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    code: varchar({ length: 16 }).notNull(),
    /** One of the two: a percent off, or an amount off. */
    percent: smallint(),
    amountSantim: bigint({ mode: "number" }),
    minSantim: bigint({ mode: "number" }).notNull().default(0),
    endsAt: ts(),
    maxUses: integer(),
    oncePerBuyer: boolean().notNull().default(true),
    /** Works only for people who follow the shop (the gift in a "Follow us" post). */
    followersOnly: boolean().notNull().default(false),
    active: boolean().notNull().default(true),
    removedAt: ts(),
    createdBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("discount_codes_shop_id_key").on(t.shopId, t.id),
    uniqueIndex("discount_codes_code_key")
      .on(t.shopId, t.code)
      .where(sql`${t.removedAt} is null`),
    check(
      "discount_codes_what",
      sql`(${t.percent} between 1 and 90 and ${t.amountSantim} is null) or (${t.percent} is null and ${t.amountSantim} > 0)`,
    ),
    check("discount_codes_limits", sql`${t.minSantim} >= 0 and (${t.maxUses} is null or ${t.maxUses} > 0)`),
  ],
);

/** A copy of name, options and price at order time, so later price changes never alter old orders. */
export const orderItems = pgTable(
  "order_items",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    orderId: integer().notNull(),
    variantId: integer().notNull(),
    productName: varchar({ length: 120 }).notNull(),
    options: jsonb().$type<string[]>().notNull().default([]),
    unitPriceSantim: bigint({ mode: "number" }).notNull(),
    qty: smallint().notNull(),
    lineTotalSantim: bigint({ mode: "number" }).notNull(),
    /** What one cost the shop when the order was delivered (the sale). Null = not known then. */
    unitCostSantim: bigint({ mode: "number" }),
    /** The normal price then, when the buyer paid a special one. */
    normalPriceSantim: bigint({ mode: "number" }),
    /** Why the price was special: deal, wholesale, group or auction. Null = the normal price. */
    priceKind: varchar({ length: 10 }).$type<"deal" | "wholesale" | "group" | "auction">(),
    /** The Deals day item it was bought from: "42 of 60 sold". No foreign key: only counted. */
    dealItemId: integer(),
  },
  (t) => [
    foreignKey({
      name: "order_items_order_fk",
      columns: [t.shopId, t.orderId],
      foreignColumns: [orders.shopId, orders.id],
    }),
    foreignKey({
      name: "order_items_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("order_items_order_idx").on(t.orderId),
    index("order_items_deal_idx")
      .on(t.dealItemId)
      .where(sql`${t.dealItemId} is not null`),
    check(
      "order_items_amounts",
      sql`${t.qty} > 0 and ${t.unitPriceSantim} > 0 and ${t.lineTotalSantim} = ${t.unitPriceSantim} * ${t.qty}`,
    ),
  ],
);

/** Every status change: who and when (plan section 8). */
export const orderEvents = pgTable(
  "order_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    orderId: integer().notNull(),
    fromStatus: orderStatus(),
    toStatus: orderStatus().notNull(),
    actorKind: actorKind().notNull(),
    actorUserId: bigint({ mode: "number" }),
    note: varchar({ length: 300 }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "order_events_order_fk",
      columns: [t.shopId, t.orderId],
      foreignColumns: [orders.shopId, orders.id],
    }),
    index("order_events_order_idx").on(t.orderId, t.createdAt),
  ],
);

/**
 * Blocked buyers. Blocks follow the phone number, not only the Telegram account (plan section 7).
 * shop_id null = blocked in every shop (set by the platform).
 */
export const buyerBlocks = pgTable(
  "buyer_blocks",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().references(() => shops.id),
    phone: varchar({ length: 16 }),
    userId: bigint({ mode: "number" }).references(() => users.id),
    reason: varchar({ length: 32 }).notNull(),
    createdBy: bigint({ mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("buyer_blocks_phone_idx").on(t.phone),
    index("buyer_blocks_user_idx").on(t.userId),
    check("buyer_blocks_target", sql`${t.phone} is not null or ${t.userId} is not null`),
  ],
);

// ── Messages and timed work ──────────────────────────────────

/** Limits counted the same on every server copy (src/lib/rate-limit.ts sharedRateLimit), R6. */
export const rateLimits = pgTable(
  "rate_limits",
  {
    key: varchar({ length: 120 }).primaryKey(),
    hits: integer().notNull(),
    resetAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [index("rate_limits_reset_idx").on(t.resetAt)],
);

/** Bot messages are saved first, then sent and retried (plan section 8). */
export const outbox = pgTable(
  "outbox",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    chatId: bigint({ mode: "number" }).notNull(),
    /** Bot API method and its parameters, e.g. sendMessage {text, reply_markup}. */
    method: varchar({ length: 32 }).notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    /** Prevents the same message being queued twice (e.g. "order 12 confirmed → buyer"). */
    dedupeKey: varchar({ length: 120 }).unique(),
    status: outboxStatus().notNull().default("pending"),
    attempts: smallint().notNull().default(0),
    nextAttemptAt: ts().notNull().defaultNow(),
    lockedUntil: ts(),
    lastError: varchar({ length: 300 }),
    createdAt: createdAt(),
    sentAt: ts(),
  },
  (t) => [
    index("outbox_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/** Timed work for the job runner: reminders, automatic cancel, releasing stock holds. */
export const jobs = pgTable(
  "jobs",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    kind: varchar({ length: 40 }).notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    runAt: ts().notNull(),
    dedupeKey: varchar({ length: 120 }).unique(),
    status: jobStatus().notNull().default("pending"),
    attempts: smallint().notNull().default(0),
    lockedUntil: ts(),
    lastError: varchar({ length: 300 }),
    createdAt: createdAt(),
    doneAt: ts(),
  },
  (t) => [
    index("jobs_due_idx")
      .on(t.runAt)
      .where(sql`${t.status} = 'pending'`),
    // Jobs whose copy stopped mid-way are found without reading the whole table.
    index("jobs_running_idx")
      .on(t.lockedUntil)
      .where(sql`${t.status} = 'running'`),
  ],
);

/** Staff and platform actions: who changed what, and when (plan section 9). */
/**
 * Join links for Yene Store's own staff (step 3d-4): t.me/<bot>?startapp=admin_s<16 characters>.
 * Same rules as a shop's team links: only a SHA-256 of the token is kept, single use, and a
 * super admin can cancel one before it is used. They last 24 hours.
 */
export const platformInvites = pgTable(
  "platform_invites",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    tokenHash: varchar({ length: 64 }).notNull(),
    role: varchar({ length: 16 }).$type<PlatformRole>().notNull(),
    createdBy: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    expiresAt: ts().notNull(),
    usedAt: ts(),
    usedBy: bigint({ mode: "number" }).references(() => users.id),
    revokedAt: ts(),
  },
  (t) => [
    uniqueIndex("platform_invites_token_key").on(t.tokenHash),
    check("platform_invites_role", sql`${t.role} in ('super_admin', 'reviewer', 'support')`),
  ],
);

/** Whole features a super admin can switch off (step 3d-4). No row means the feature is on. */
export const featureSwitches = pgTable("feature_switches", {
  key: varchar({ length: 32 }).primaryKey(),
  enabled: boolean().notNull(),
  note: varchar({ length: 300 }),
  updatedBy: bigint({ mode: "number" }).references(() => users.id),
  updatedAt: createdAt(),
});

/** Platform settings a super admin can change (step 3d-4c). No row means the built-in default. */
export const platformSettings = pgTable("platform_settings", {
  key: varchar({ length: 32 }).primaryKey(),
  value: jsonb().$type<unknown>().notNull(),
  updatedBy: bigint({ mode: "number" }).references(() => users.id),
  updatedAt: createdAt(),
});

/** Messages from Yene Store to shop owners (step 3d-4c): one row per message, sent to many. */
export const broadcasts = pgTable(
  "broadcasts",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    text: varchar({ length: 1000 }).notNull(),
    audience: varchar({ length: 16 }).notNull(),
    recipients: integer().notNull(),
    sentBy: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [check("broadcasts_audience", sql`${t.audience} in ('open', 'owners', 'teams')`)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer(),
    actorUserId: bigint({ mode: "number" }),
    action: varchar({ length: 48 }).notNull(),
    target: varchar({ length: 64 }),
    data: jsonb().$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_shop_idx").on(t.shopId, t.createdAt)],
);

// ── Paywall ──────────────────────────────────────────────────

/** Plans shops pay for (prices set by the super admin). Hidden plans stay on shops already on them. */
/** Tools a plan can include; the team can also make each one free for every shop. */
export const PAID_TOOLS = ["group", "deals", "earn", "wholesale"] as const;
export type PaidTool = (typeof PAID_TOOLS)[number];
export const plans = pgTable("plans", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 40 }).notNull(),
  monthlySantim: bigint({ mode: "number" }).notNull().default(0),
  /** 12 months at once. 0 = twelve times the monthly price. */
  yearlySantim: bigint({ mode: "number" }).notNull().default(0),
  /** Null = no limit. */
  maxProducts: integer(),
  /** People on the team, owner included. Null = no limit. */
  maxTeam: smallint(),
  /** How many followers the shop's messages reach (the earliest followers); null = no limit. */
  followerReach: integer(),
  /** Similar items from other shops are left off this shop's own pages (marketplace). */
  hideOtherShops: boolean().notNull().default(false),
  /** Discount codes, holiday looks and the computer version (owner-cms). */
  ownerTools: boolean().notNull().default(true),
  /** Posting in the shop's own Telegram channels and groups (services/channels.ts). */
  channelPosts: boolean().notNull().default(false),
  /** "What people search for" (services/find-stats.ts). */
  searchWords: boolean().notNull().default(false),
  /** Paid tools of the marketplace round in this plan (services/tools.ts). */
  tools: text().array().$type<PaidTool[]>().notNull().default([]),
  /** Offered to owners choosing a plan. */
  active: boolean().notNull().default(true),
  sort: smallint().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: createdAt(),
});

/**
 * What an owner or applicant says they paid, and what staff decided. No money passes through
 * Yene Store's servers: the owner pays by Telebirr or bank and sends the transaction number.
 */
export const payments = pgTable(
  "payments",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    kind: paymentKind().notNull(),
    shopId: integer().references(() => shops.id),
    applicationId: integer().references(() => applications.id),
    planId: integer().references(() => plans.id),
    /** For an ad payment: the ad it pays for. */
    adId: integer().references((): AnyPgColumn => ads.id),
    /** For a top place on Deals day: the item it is for (services/deals.ts). */
    dealItemId: integer().references((): AnyPgColumn => dealItems.id),
    /** For a paid place in "Sell one thing": the thing. There is no shop. */
    thingId: integer().references((): AnyPgColumn => things.id),
    /** For a hosting fee: the auction. For a bidding deposit: where the person came from, if anywhere. */
    auctionId: integer().references((): AnyPgColumn => auctions.id),
    months: smallint(),
    amountSantim: bigint({ mode: "number" }).notNull(),
    method: paymentMethod().notNull(),
    /** The transaction number, in capitals without spaces. */
    reference: varchar({ length: 40 }).notNull(),
    /** Private bucket: a/<application>/receipt/… or b/<shop>/…. */
    receiptKey: varchar({ length: 120 }),
    status: paymentStatus().notNull().default("waiting"),
    submittedBy: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    decidedBy: bigint({ mode: "number" }).references(() => users.id),
    decidedAt: ts(),
    /** The reason when rejected, or a staff note. */
    note: varchar({ length: 300 }),
    /** For a plan payment: the shop's paid time before and after it was confirmed. */
    coveredFrom: ts(),
    coveredUntil: ts(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    // A transaction number counts once, across all shops (a rejected one may be sent again).
    // Telebirr and bank together: the same number can't be sent once as each.
    uniqueIndex("payments_reference_key")
      .on(t.reference)
      .where(sql`${t.status} <> 'rejected'`),
    index("payments_status_idx").on(t.status, t.id),
    index("payments_shop_idx").on(t.shopId, t.id),
    index("payments_application_idx").on(t.applicationId),
    index("payments_ad_idx").on(t.adId),
    index("payments_deal_item_idx").on(t.dealItemId),
    index("payments_thing_idx").on(t.thingId),
    index("payments_auction_idx").on(t.auctionId),
    index("payments_sender_idx").on(t.submittedBy),
    check(
      "payments_kind_target",
      // kind::text: the 'ad' value is added in the same migration, so it can't be used as the type yet.
      sql`(${t.kind} = 'opening' and ${t.applicationId} is not null) or (${t.kind} = 'plan' and ${t.shopId} is not null and ${t.planId} is not null and ${t.months} > 0) or (${t.kind}::text = 'ad' and ${t.shopId} is not null and ${t.adId} is not null) or (${t.kind}::text = 'deal' and ${t.shopId} is not null and ${t.dealItemId} is not null) or (${t.kind}::text = 'thing' and ${t.thingId} is not null) or (${t.kind}::text = 'deposit' and ${t.shopId} is null) or (${t.kind}::text = 'hosting' and ${t.shopId} is not null and ${t.auctionId} is not null)`,
    ),
  ],
);

// ── Reviews (marketplace) ───────────────────────────────────
// One per delivered order, by its buyer. The shop may reply once; platform staff may hide one.
export const reviews = pgTable(
  "reviews",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    orderId: integer()
      .notNull()
      .unique()
      .references(() => orders.id),
    buyerId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    rating: smallint().notNull(),
    body: varchar({ length: 1000 }),
    /** Up to 3 photos by the buyer, r/…. */
    photos: text().array().notNull().default([]),
    reply: varchar({ length: 500 }),
    repliedBy: bigint({ mode: "number" }).references(() => users.id),
    repliedAt: ts(),
    hiddenAt: ts(),
    hiddenBy: bigint({ mode: "number" }).references(() => users.id),
    hiddenReason: varchar({ length: 300 }),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    check("reviews_rating", sql`${t.rating} between 1 and 5`),
    index("reviews_shop_idx").on(t.shopId, t.id),
    index("reviews_photos_idx").using("gin", t.photos),
    // A review's shop is always its order's shop: the database itself now holds this.
    foreignKey({
      name: "reviews_order_shop_fk",
      columns: [t.shopId, t.orderId],
      foreignColumns: [orders.shopId, orders.id],
    }),
  ],
);

// ── Item alerts (design-renders-2026-12-25/alerts.png) ──────
// A buyer saves what they're looking for; the bot tells them when a matching item is listed,
// comes back in stock, or drops below their top price. Up to 10 per buyer, 60 days each.
export const itemAlerts = pgTable(
  "item_alerts",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    /** As the buyer typed it, for showing. */
    label: varchar({ length: 60 }).notNull(),
    /** normalizeSearch(label): matched against products.search_text like the marketplace search. */
    words: varchar({ length: 60 }).notNull(),
    maxPriceSantim: bigint({ mode: "number" }),
    shopType: varchar({ length: 24 }),
    area: varchar({ length: 80 }),
    /**
     * Saved from the new search: matched the way it searches (services/find.ts), not as one phrase.
     * `q` and `f` are what was searched (words, and filters as in its address); `query` is that for
     * the database, made with version `v` of the search's rules.
     */
    find: jsonb().$type<{
      v: number;
      q: string;
      f: string;
      query: string;
      minSantim: number | null;
      sale: boolean;
      /** More items matched when it was saved than were written down: only newly listed ones are told. */
      many?: boolean;
    }>(),
    expiresAt: ts().notNull(),
    /** When the bot asked "Keep this alert?" (once per period; cleared on renew). */
    expiryAskedAt: ts(),
    /** The last bot message for this alert: at most one per Addis Ababa day. */
    lastMessageAt: ts(),
    /** When the buyer last opened it: matches after this are "new". */
    seenAt: ts(),
    /** Products listed after this are "new" for the alert. Reset when it is edited or started again. */
    watchFrom: createdAt(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [index("item_alerts_user_idx").on(t.userId), index("item_alerts_expires_idx").on(t.expiresAt)],
);

// What each alert last saw of each matching product, so only a change is ever told.
export const alertItems = pgTable(
  "alert_items",
  {
    alertId: integer()
      .notNull()
      .references(() => itemAlerts.id, { onDelete: "cascade" }),
    productId: integer()
      .notNull()
      .references(() => products.id),
    /** Open shop, active product, in stock, and at or under the top price. */
    qualifies: boolean().notNull(),
    inStock: boolean().notNull(),
    priceSantim: bigint({ mode: "number" }),
    /** Why it last started to qualify: new | restock | cheaper | existing (there when saved). */
    reason: varchar({ length: 12 }).notNull(),
    wasPriceSantim: bigint({ mode: "number" }),
    matchedAt: ts(),
    /** Null while a message about it is still owed. */
    notifiedAt: ts(),
    /** False while buyers could never see the item since the alert began (shop not yet open). */
    everListed: boolean().notNull().default(true),
    updatedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.alertId, t.productId] }),
    index("alert_items_product_idx").on(t.productId),
    // The messages still owed, read every two minutes by the sweep.
    index("alert_items_owed_idx")
      .on(t.alertId, t.matchedAt)
      .where(sql`${t.notifiedAt} is null`),
  ],
);

// ── Reports (26 December) ───────────────────────────────────

export const REPORT_REASONS = ["fake", "misleading", "scam", "offensive", "other"] as const;
export const reportReason = pgEnum("report_reason", REPORT_REASONS);
export const reportStatus = pgEnum("report_status", ["open", "closed"]);

/**
 * A buyer telling Yene Store that a shop or one of its items looks wrong. Staff read them on the
 * admin Reports page and close them, hiding the item or pausing the shop when needed. One open
 * report per person per shop or item.
 */
export const reports = pgTable(
  "reports",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    reporterId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    /** Null for a thing a person sells, or a conversation. */
    shopId: integer().references(() => shops.id),
    /** Null when the whole shop is reported. */
    productId: integer(),
    thingId: integer().references((): AnyPgColumn => things.id),
    threadId: integer().references((): AnyPgColumn => questionThreads.id, { onDelete: "set null" }),
    reason: reportReason().notNull(),
    note: varchar({ length: 500 }),
    status: reportStatus().notNull().default("open"),
    outcome: varchar({ length: 300 }),
    closedBy: bigint({ mode: "number" }).references(() => users.id),
    closedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "reports_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    uniqueIndex("reports_open_product")
      .on(t.reporterId, t.productId)
      .where(sql`${t.status} = 'open' and ${t.productId} is not null`),
    uniqueIndex("reports_open_shop")
      .on(t.reporterId, t.shopId)
      .where(sql`${t.status} = 'open' and ${t.productId} is null`),
    uniqueIndex("reports_open_thing")
      .on(t.reporterId, t.thingId)
      .where(sql`${t.status} = 'open' and ${t.thingId} is not null`),
    uniqueIndex("reports_open_thread")
      .on(t.reporterId, t.threadId)
      .where(sql`${t.status} = 'open' and ${t.threadId} is not null`),
    index("reports_list_idx").on(t.status, t.id),
  ],
);

// ── Following shops ─────────────────────────────────────────
// A buyer follows a shop; the bot sends at most one message a day per shop (dedupe key
// f<shop>:<user>:<Addis day>). The owner sees only the count.
export const shopFollows = pgTable(
  "shop_follows",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    newItems: boolean().notNull().default(true),
    discounts: boolean().notNull().default(true),
    reopen: boolean().notNull().default(true),
    posts: boolean().notNull().default(true),
    mutedUntil: ts(),
    /** News up to here was already sent to them. */
    newsSentAt: ts(),
    /** When they last opened the shop: the count on their Following list starts here. */
    seenAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("shop_follows_one").on(t.shopId, t.userId), index("shop_follows_user").on(t.userId)],
);

/** The owner's posts to followers: one a day. */
export const shopPosts = pgTable(
  "shop_posts",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    authorId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    /** The Addis Ababa day it was posted on. */
    day: varchar({ length: 10 }).notNull(),
    text: varchar({ length: 500 }).notNull(),
    photoKey: varchar({ length: 120 }),
    reached: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("shop_posts_one_a_day").on(t.shopId, t.day)],
);

/** Whether each followed shop was open when last looked at, to tell followers it opened again. */
export const shopFollowState = pgTable("shop_follow_state", {
  shopId: integer()
    .primaryKey()
    .references(() => shops.id),
  open: boolean().notNull(),
});

/**
 * Verified badge requests. A shop applies once every rule is met; staff approve or decline.
 * `numbers` keeps the shop's figures at the moment it applied.
 */
export const verifyRequests = pgTable(
  "verify_requests",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    requestedBy: bigint({ mode: "number" }).references(() => users.id),
    status: varchar({ length: 12 }).$type<"pending" | "approved" | "declined">().notNull().default("pending"),
    numbers: jsonb().$type<Record<string, unknown>>().notNull(),
    decidedAt: ts(),
    decidedBy: bigint({ mode: "number" }).references(() => users.id),
    decisionNote: varchar({ length: 500 }),
    createdAt: createdAt(),
  },
  (t) => [
    check("verify_requests_status", sql`${t.status} in ('pending', 'approved', 'declined')`),
    uniqueIndex("verify_requests_one_pending")
      .on(t.shopId)
      .where(sql`${t.status} = 'pending'`),
    index("verify_requests_status_id").on(t.status, t.id),
  ],
);

// ── The shop's own Telegram channels and groups (approved design 1 Jan 2027) ──

/**
 * A Telegram channel or group the bot may post in for a shop. One chat belongs to one shop at a
 * time. Nothing is posted by itself until the owner turns a kind on. Removed rows stay, because
 * posts point at them. No member is ever stored: Telegram gives only their number.
 */
export const shopChannels = pgTable(
  "shop_channels",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    chatId: bigint({ mode: "number" }).notNull(),
    kind: varchar({ length: 8 }).$type<"channel" | "group">().notNull(),
    title: varchar({ length: 255 }).notNull(),
    members: integer(),
    membersAt: ts(),
    /** The language of the fixed words in its posts ("Open the item", "Sold out"). */
    language: varchar({ length: 2 }).$type<"en" | "am">().notNull().default("en"),
    newItems: boolean().notNull().default(false),
    discounts: boolean().notNull().default(false),
    reopen: boolean().notNull().default(false),
    soldOut: boolean().notNull().default(false),
    askFirst: boolean().notNull().default(false),
    /** A hello from the bot to people who ask to join. */
    welcome: boolean().notNull().default(false),
    maxPerDay: smallint().notNull().default(2),
    fromHour: smallint().notNull().default(8),
    toHour: smallint().notNull().default(20),
    /** News up to here was posted, or is from before the kind was turned on. */
    itemsSince: ts().notNull().defaultNow(),
    discountsSince: ts().notNull().defaultNow(),
    /** Whether the shop was open when last looked at, to tell when it opens again. */
    shopOpen: boolean().notNull().default(true),
    /** What the bot may do there, as Telegram last said. */
    canPost: boolean().notNull().default(true),
    canPin: boolean().notNull().default(false),
    canInvite: boolean().notNull().default(false),
    lostAt: ts(),
    /** New posts in the channel become items of the shop (services/posts.ts). */
    readPosts: boolean().notNull().default(false),
    /** The shop checks each one before it is on sale. */
    readAskFirst: boolean().notNull().default(true),
    /** How many there are of each, when nobody is asked first. */
    readPieces: integer().notNull().default(1),
    connectedBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
    removedAt: ts(),
  },
  (t) => [
    unique("shop_channels_shop_id_key").on(t.shopId, t.id),
    uniqueIndex("shop_channels_chat_key")
      .on(t.chatId)
      .where(sql`${t.removedAt} is null`),
    check("shop_channels_kind", sql`${t.kind} in ('channel', 'group')`),
    check("shop_channels_language", sql`${t.language} in ('en', 'am')`),
    check(
      "shop_channels_limits",
      sql`${t.maxPerDay} between 1 and 10 and ${t.fromHour} between 0 and 23 and ${t.toHour} between 1 and 24 and ${t.fromHour} < ${t.toHour}`,
    ),
  ],
);

/** "Connect" was tapped: the next channel or group this person adds the bot to is this shop's. */
export const channelConnects = pgTable(
  "channel_connects",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    userId: bigint({ mode: "number" }).notNull(),
    kind: varchar({ length: 8 }).$type<"channel" | "group">().notNull(),
    token: varchar({ length: 24 }).notNull().unique(),
    expiresAt: ts().notNull(),
    /** connected, taken (another shop has that chat), rights (the bot may not post there), limit, plan */
    result: varchar({ length: 12 }),
    channelId: integer(),
    createdAt: createdAt(),
  },
  (t) => [index("channel_connects_user_idx").on(t.userId, t.id)],
);

export interface ChannelPostItem {
  productId: number;
  publicId: string;
  name: string;
  /** As it was when posted: "1,200 ETB" is made from these at sending. */
  low: number;
  high: number;
  was: number | null;
  unit: string | null;
}

/** One post in one channel or group. */
export const channelPosts = pgTable(
  "channel_posts",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    channelId: integer().notNull(),
    kind: varchar({ length: 10 })
      .$type<"items" | "discounts" | "reopen" | "follow" | "own" | "auction">()
      .notNull(),
    /** waiting: the owner is asked first · queued: being sent · held: the bot may not post now */
    status: varchar({ length: 8 })
      .$type<"waiting" | "queued" | "held" | "sent" | "skipped" | "failed">()
      .notNull()
      .default("queued"),
    /** Made by the system (counts for the daily limit). */
    auto: boolean().notNull().default(false),
    items: jsonb().$type<ChannelPostItem[]>().notNull().default([]),
    text: varchar({ length: 500 }),
    photoKey: varchar({ length: 120 }),
    /** The discount code named in a "Follow us" post. */
    discountId: integer(),
    messageId: bigint({ mode: "number" }),
    hasPhoto: boolean().notNull().default(false),
    pinned: boolean().notNull().default(false),
    /** Items the post now says are sold out (product ids), and how often it was changed. */
    soldOut: jsonb().$type<number[]>().notNull().default([]),
    edits: smallint().notNull().default(0),
    /** An auction's post: which one, what it says now, and when it was last changed. */
    auctionId: integer(),
    shown: varchar({ length: 60 }),
    shownAt: ts(),
    createdBy: bigint({ mode: "number" }),
    createdAt: createdAt(),
    sentAt: ts(),
  },
  (t) => [
    unique("channel_posts_shop_id_key").on(t.shopId, t.id),
    foreignKey({
      name: "channel_posts_channel_fk",
      columns: [t.shopId, t.channelId],
      foreignColumns: [shopChannels.shopId, shopChannels.id],
    }),
    index("channel_posts_channel_idx").on(t.channelId, t.id),
    check(
      "channel_posts_kind",
      sql`${t.kind} in ('items', 'discounts', 'reopen', 'follow', 'own', 'auction')`,
    ),
    check(
      "channel_posts_status",
      sql`${t.status} in ('waiting', 'queued', 'held', 'sent', 'skipped', 'failed')`,
    ),
  ],
);

/**
 * Someone who opened the shop from a post's button, once per post. What they did after is counted
 * for the last post they came from within a week: a follow, and orders (orders.channel_post_id).
 */
export const channelVisits = pgTable(
  "channel_visits",
  {
    postId: integer()
      .notNull()
      .references(() => channelPosts.id),
    userId: bigint({ mode: "number" }).notNull(),
    shopId: integer().notNull(),
    lastAt: ts().notNull().defaultNow(),
    followedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.userId] }),
    index("channel_visits_user_idx").on(t.userId, t.shopId, t.lastAt),
  ],
);

// ── Ads (approved design 25 Dec, ads.png) ────────────────────

/**
 * Paid places on the Yene Store pages only (never inside a shop): a home banner, the top search
 * result for words the shop chose, and one card among the new listings. A shop's ad is paid like
 * the plan (a payments row of kind 'ad') and runs only after staff approve it. Yene Store's own
 * banners and another company's (agreed with Yene Store) have no shop and no payment row.
 */
export const ads = pgTable(
  "ads",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    place: varchar({ length: 10 }).$type<"banner" | "search" | "listing">().notNull(),
    /** Null for Yene Store's own banner or another company's. */
    shopId: integer().references(() => shops.id),
    /** One product, or null for the whole shop. */
    productId: integer(),
    /** Another company's name (a banner from Yene Store staff); null for Yene Store or a shop. */
    sponsor: varchar({ length: 60 }),
    /** A company banner: where a tap goes, a t.me link (checked). */
    linkUrl: varchar({ length: 200 }),
    /** Top of search: the words, lower case. */
    words: text().array(),
    /** Banner picture, in the public bucket (s/<shop>/ad/… or s/0/ad/… for staff banners). */
    pictureKey: varchar({ length: 120 }),
    /** Whole days, kept for ads bought by the day (null for a length that isn't whole days). */
    days: smallint(),
    /** How long it runs, in minutes (15 minutes to 90 days). */
    minutes: integer().notNull(),
    /** The start the owner chose; null = as soon as approved. A later approval starts it then. */
    wantStartAt: ts(),
    /** What the ad costs (0 for Yene Store's own or a free company banner). */
    priceSantim: bigint({ mode: "number" }).notNull().default(0),
    status: varchar({ length: 10 })
      .$type<"waiting" | "approved" | "rejected" | "stopped">()
      .notNull()
      .default("waiting"),
    startsAt: ts(),
    endsAt: ts(),
    decidedBy: bigint({ mode: "number" }).references(() => users.id),
    decidedAt: ts(),
    /** Rejection or stop reason, shown to the owner. */
    note: varchar({ length: 300 }),
    seen: integer().notNull().default(0),
    tapped: integer().notNull().default(0),
    ordered: integer().notNull().default(0),
    /** When the owner was told the ad ended (with its numbers); null until then. */
    endToldAt: ts(),
    /** When the owner was told a scheduled ad started; set at approval when it starts at once. */
    startToldAt: ts(),
    createdBy: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [
    check("ads_place", sql`${t.place} in ('banner', 'search', 'listing')`),
    check("ads_status", sql`${t.status} in ('waiting', 'approved', 'rejected', 'stopped')`),
    check("ads_days", sql`${t.days} between 1 and 90`),
    check("ads_minutes", sql`${t.minutes} between 15 and 129600`),
    check("ads_price", sql`${t.priceSantim} >= 0`),
    check("ads_banner_picture", sql`${t.place} <> 'banner' or ${t.pictureKey} is not null`),
    check("ads_search_words", sql`${t.place} <> 'search' or cardinality(${t.words}) between 1 and 5`),
    check("ads_no_shop_banner", sql`${t.shopId} is not null or ${t.place} = 'banner'`),
    check("ads_product_shop", sql`${t.productId} is null or ${t.shopId} is not null`),
    check(
      "ads_running_dates",
      sql`${t.status} <> 'approved' or (${t.startsAt} is not null and ${t.endsAt} > ${t.startsAt})`,
    ),
    foreignKey({
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
      name: "ads_product_fk",
    }),
    index("ads_shop_idx").on(t.shopId, t.id),
    index("ads_status_idx").on(t.status, t.id),
    index("ads_live_idx")
      .on(t.place, t.endsAt)
      .where(sql`${t.status} = 'approved'`),
    index("ads_picture_idx").on(t.pictureKey),
  ],
);

/** Who saw an ad, once per person per Addis day (for "Saw it"). */
export const adSeen = pgTable(
  "ad_seen",
  {
    adId: integer()
      .notNull()
      .references(() => ads.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "number" }).notNull(),
    day: varchar({ length: 10 }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.adId, t.userId, t.day] })],
);

/** Who tapped an ad, and when last (for "Tapped" and "Ordered after tapping", 7 days). */
export const adTaps = pgTable(
  "ad_taps",
  {
    adId: integer()
      .notNull()
      .references(() => ads.id, { onDelete: "cascade" }),
    userId: bigint({ mode: "number" }).notNull(),
    shopId: integer(),
    tappedAt: createdAt(),
    /** This person ordered from the shop after tapping, while the ad ran (counted once). */
    ordered: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.adId, t.userId] }),
    index("ad_taps_user_idx").on(t.userId, t.shopId, t.tappedAt),
  ],
);

/**
 * A buyer's request about an item from an "ask" shop (cars, rentals, houses: kinds.png K3–K5):
 * the shop calls them back. The item's name and price are copied, so the request still reads
 * right if the item changes. The buyer's name and phone are read from users when shown.
 */
export const requests = pgTable(
  "requests",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    productId: integer().notNull(),
    buyerUserId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    /** The buyer's short name and phone as they were when asking (a later change isn't shown). */
    buyerName: varchar({ length: 200 }),
    phone: varchar({ length: 16 }),
    productName: varchar({ length: 120 }).notNull(),
    priceSantim: bigint({ mode: "number" }).notNull(),
    priceUnit: varchar({ length: 8 }).$type<"item" | "day" | "month">().notNull(),
    message: varchar({ length: 500 }),
    fromDate: date({ mode: "string" }),
    toDate: date({ mode: "string" }),
    visitDate: date({ mode: "string" }),
    days: smallint(),
    totalSantim: bigint({ mode: "number" }),
    status: varchar({ length: 8 }).$type<"new" | "handled">().notNull().default("new"),
    createdAt: createdAt(),
    handledAt: ts(),
    handledBy: bigint({ mode: "number" }),
  },
  (t) => [
    foreignKey({
      name: "requests_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    check("requests_status", sql`status in ('new', 'handled')`),
    check("requests_range", sql`to_date is null or (from_date is not null and to_date >= from_date)`),
    index("requests_shop_idx").on(t.shopId, t.status, t.createdAt),
    index("requests_buyer_idx").on(t.buyerUserId, t.createdAt),
  ],
);

// ── For you (foryou.png) ─────────────────────────────────────
// What a buyer opened and searched for at Yene Store, kept 90 days, only while "Personalised for
// me" is on. Follows and orders are read from their own tables. Never shown to shops.
export const interestEvents = pgTable(
  "interest_events",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    kind: varchar({ length: 8 }).$type<"view" | "search">().notNull(),
    shopId: integer().references(() => shops.id),
    productId: integer(),
    /** The search words, already normalised. */
    words: varchar({ length: 60 }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "interest_events_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    check("interest_events_kind", sql`kind in ('view', 'search')`),
    index("interest_events_user_idx").on(t.userId, t.createdAt),
    index("interest_events_time_idx").on(t.createdAt),
  ],
);

/** "Not interested" (an item) and "Show fewer from this shop": kept 90 days, like the history. */
export const interestHides = pgTable(
  "interest_hides",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: bigint({ mode: "number" })
      .notNull()
      .references(() => users.id),
    kind: varchar({ length: 8 }).$type<"item" | "shop">().notNull(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    productId: integer(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "interest_hides_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }),
    check(
      "interest_hides_kind",
      sql`(kind = 'item' and product_id is not null) or (kind = 'shop' and product_id is null)`,
    ),
    index("interest_hides_user_idx").on(t.userId, t.createdAt),
    index("interest_hides_time_idx").on(t.createdAt),
  ],
);

// ── The shop's own money (owner CMS, 1 Jan 2027) ─────────────
//
// What the owner writes down about their own business. Yene Store never holds or moves this money.
// Every row belongs to one shop. Nothing is deleted: a mistake is taken back (voided_at), so a day
// that was counted can always be explained. Days are Addis Ababa days.

export const entryKind = pgEnum("entry_kind", ["expense", "sale", "stock"]);
export const paidWith = pgEnum("paid_with", ["cash", "telebirr", "bank"]);
export const ENTRY_CATEGORIES = [
  "rent",
  "salaries",
  "riders",
  "packaging",
  "ads",
  "phone",
  "tax",
  "other",
] as const;
export const entryCategory = pgEnum("entry_category", ENTRY_CATEGORIES);

/** One shop's choices for its money pages. No row = the defaults below. */
export const shopMoneySettings = pgTable("shop_money_settings", {
  shopId: integer()
    .primaryKey()
    .references(() => shops.id),
  /** Managers see item costs and profit too. The owner always does; staff never do. */
  managersSeeProfit: boolean().notNull().default(false),
  eveningSummary: boolean().notNull().default(true),
  weeklySummary: boolean().notNull().default(true),
  lowStockAlerts: boolean().notNull().default(true),
  updatedAt: createdAt(),
});

/**
 * The shop's own front page (owner-cms): what the owner is working on, and what buyers see. The
 * shape is services/shop-page.ts; photos in it are kept by jobs/cleanup.ts.
 */
export const shopPages = pgTable("shop_pages", {
  shopId: integer()
    .primaryKey()
    .references(() => shops.id),
  draft: jsonb().$type<PageDoc>().notNull(),
  /** Null until the first Publish. */
  live: jsonb().$type<PageDoc>(),
  /** Goes up with every save, so a second editor can't undo the first. */
  version: integer().notNull().default(1),
  updatedBy: bigint({ mode: "number" }).notNull(),
  updatedAt: createdAt(),
  publishedAt: ts(),
});

/** An expense that comes back every month (rent, salaries). Each month's entry is made from it. */
export const entryRepeats = pgTable(
  "entry_repeats",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    category: entryCategory().notNull(),
    amountSantim: bigint({ mode: "number" }).notNull(),
    paidWith: paidWith().notNull(),
    note: varchar({ length: 200 }),
    /** The day it was first paid on; a 31st falls on the last day of shorter months. */
    dayOfMonth: smallint().notNull(),
    nextDay: date({ mode: "string" }).notNull(),
    stoppedAt: ts(),
    createdBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("entry_repeats_shop_id_key").on(t.shopId, t.id),
    index("entry_repeats_due_idx")
      .on(t.nextDay)
      .where(sql`${t.stoppedAt} is null`),
    check("entry_repeats_values", sql`${t.amountSantim} > 0 and ${t.dayOfMonth} between 1 and 31`),
  ],
);

/** Money out (expense), a sale with no items listed (sale), or goods bought to sell (stock). */
export const moneyEntries = pgTable(
  "money_entries",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    kind: entryKind().notNull(),
    /** Only expenses have one. */
    category: entryCategory(),
    amountSantim: bigint({ mode: "number" }).notNull(),
    day: date({ mode: "string" }).notNull(),
    paidWith: paidWith().notNull(),
    note: varchar({ length: 200 }),
    /** A photo of the paper receipt, in the private bucket (b/<shop>/…). */
    receiptKey: varchar({ length: 120 }),
    repeatId: integer(),
    /** For goods bought: what arrived, and the item's cost before and after it was counted in. */
    variantId: integer(),
    qty: integer(),
    costBefore: bigint({ mode: "number" }),
    costAfter: bigint({ mode: "number" }),
    createdBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
    voidedAt: ts(),
    voidedBy: bigint({ mode: "number" }),
  },
  (t) => [
    unique("money_entries_shop_id_key").on(t.shopId, t.id),
    // A month's rent is made once, whatever happens.
    uniqueIndex("money_entries_repeat_key").on(t.repeatId, t.day),
    foreignKey({
      name: "money_entries_repeat_fk",
      columns: [t.shopId, t.repeatId],
      foreignColumns: [entryRepeats.shopId, entryRepeats.id],
    }),
    foreignKey({
      name: "money_entries_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("money_entries_shop_day_idx").on(t.shopId, t.day),
    check("money_entries_amount", sql`${t.amountSantim} > 0`),
    check("money_entries_category", sql`(${t.kind} = 'expense') = (${t.category} is not null)`),
    check(
      "money_entries_stock",
      sql`(${t.variantId} is null) = (${t.qty} is null) and (${t.qty} is null or ${t.qty} > 0)`,
    ),
  ],
);

/** People who buy on credit (ዱቤ), as the shop knows them. */
export const creditPeople = pgTable(
  "credit_people",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    name: varchar({ length: 80 }).notNull(),
    phone: varchar({ length: 20 }),
    remindedAt: ts(),
    createdBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("credit_people_shop_id_key").on(t.shopId, t.id),
    uniqueIndex("credit_people_phone_key").on(t.shopId, t.phone),
  ],
);

/** A form that was saved, by the phone's own key, so saving it again writes nothing. */
export const savedKeys = pgTable(
  "saved_keys",
  {
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    key: varchar({ length: 40 }).notNull(),
    madeId: integer(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.key] }), index("saved_keys_created_idx").on(t.createdAt)],
);

/** A sale in the shop itself, not through Yene Store. */
export const shopSales = pgTable(
  "shop_sales",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    branchId: integer().notNull(),
    day: date({ mode: "string" }).notNull(),
    subtotalSantim: bigint({ mode: "number" }).notNull(),
    discountSantim: bigint({ mode: "number" }).notNull().default(0),
    totalSantim: bigint({ mode: "number" }).notNull(),
    cashSantim: bigint({ mode: "number" }).notNull().default(0),
    telebirrSantim: bigint({ mode: "number" }).notNull().default(0),
    creditSantim: bigint({ mode: "number" }).notNull().default(0),
    personId: integer(),
    /** The phone's own id for this sale, so pressing Save twice records it once. */
    clientKey: varchar({ length: 40 }).notNull(),
    soldBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
    voidedAt: ts(),
    voidedBy: bigint({ mode: "number" }),
  },
  (t) => [
    unique("shop_sales_shop_id_key").on(t.shopId, t.id),
    unique("shop_sales_client_key").on(t.shopId, t.clientKey),
    foreignKey({
      name: "shop_sales_branch_fk",
      columns: [t.shopId, t.branchId],
      foreignColumns: [branches.shopId, branches.id],
    }),
    foreignKey({
      name: "shop_sales_person_fk",
      columns: [t.shopId, t.personId],
      foreignColumns: [creditPeople.shopId, creditPeople.id],
    }),
    index("shop_sales_shop_day_idx").on(t.shopId, t.day),
    check(
      "shop_sales_amounts",
      sql`${t.discountSantim} >= 0 and ${t.cashSantim} >= 0 and ${t.telebirrSantim} >= 0 and ${t.creditSantim} >= 0
        and ${t.totalSantim} > 0 and ${t.totalSantim} = ${t.subtotalSantim} - ${t.discountSantim}
        and ${t.totalSantim} = ${t.cashSantim} + ${t.telebirrSantim} + ${t.creditSantim}`,
    ),
    check("shop_sales_credit", sql`(${t.creditSantim} > 0) = (${t.personId} is not null)`),
  ],
);

export const shopSaleItems = pgTable(
  "shop_sale_items",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    saleId: integer().notNull(),
    variantId: integer().notNull(),
    productName: varchar({ length: 120 }).notNull(),
    options: jsonb().$type<string[]>().notNull().default([]),
    unitPriceSantim: bigint({ mode: "number" }).notNull(),
    /** What one cost the shop on the day it was sold. Null = not known then. */
    unitCostSantim: bigint({ mode: "number" }),
    qty: smallint().notNull(),
    lineTotalSantim: bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "shop_sale_items_sale_fk",
      columns: [t.shopId, t.saleId],
      foreignColumns: [shopSales.shopId, shopSales.id],
    }),
    foreignKey({
      name: "shop_sale_items_variant_fk",
      columns: [t.shopId, t.variantId],
      foreignColumns: [variants.shopId, variants.id],
    }),
    index("shop_sale_items_sale_idx").on(t.saleId),
    index("shop_sale_items_variant_idx").on(t.variantId),
    check(
      "shop_sale_items_amounts",
      sql`${t.qty} > 0 and ${t.unitPriceSantim} > 0 and ${t.lineTotalSantim} = ${t.unitPriceSantim} * ${t.qty}`,
    ),
  ],
);

export const creditKind = pgEnum("credit_kind", ["given", "paid"]);

/** The credit book: goods given on credit, and money paid back. What is owed is given − paid. */
export const creditMoves = pgTable(
  "credit_moves",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    shopId: integer().notNull(),
    personId: integer().notNull(),
    kind: creditKind().notNull(),
    amountSantim: bigint({ mode: "number" }).notNull(),
    day: date({ mode: "string" }).notNull(),
    /** For credit given: when it should be paid back. */
    dueDay: date({ mode: "string" }),
    /** For money paid back. */
    paidWith: paidWith(),
    /** Given in a shop sale: taking the sale back takes this back. Null = an older debt written in. */
    saleId: integer(),
    note: varchar({ length: 200 }),
    createdBy: bigint({ mode: "number" }).notNull(),
    createdAt: createdAt(),
    voidedAt: ts(),
    voidedBy: bigint({ mode: "number" }),
  },
  (t) => [
    foreignKey({
      name: "credit_moves_person_fk",
      columns: [t.shopId, t.personId],
      foreignColumns: [creditPeople.shopId, creditPeople.id],
    }),
    foreignKey({
      name: "credit_moves_sale_fk",
      columns: [t.shopId, t.saleId],
      foreignColumns: [shopSales.shopId, shopSales.id],
    }),
    index("credit_moves_person_idx").on(t.personId),
    index("credit_moves_shop_day_idx").on(t.shopId, t.day),
    check("credit_moves_amount", sql`${t.amountSantim} > 0`),
    check("credit_moves_paid", sql`(${t.kind} = 'paid') = (${t.paidWith} is not null)`),
  ],
);

/** The cash counted at the end of a day, against what should be in the drawer. */
export const dayClosings = pgTable(
  "day_closings",
  {
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    day: date({ mode: "string" }).notNull(),
    /** Everything from this moment to closedAt was counted: the last closing, or the day's start. */
    since: ts().notNull(),
    openingSantim: bigint({ mode: "number" }).notNull(),
    cashOrdersSantim: bigint({ mode: "number" }).notNull(),
    cashSalesSantim: bigint({ mode: "number" }).notNull(),
    /** Credit paid back in cash. */
    cashCreditSantim: bigint({ mode: "number" }).notNull(),
    paidOutSantim: bigint({ mode: "number" }).notNull(),
    expectedSantim: bigint({ mode: "number" }).notNull(),
    countedSantim: bigint({ mode: "number" }).notNull(),
    note: varchar({ length: 200 }),
    closedBy: bigint({ mode: "number" }).notNull(),
    closedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.day] }),
    check("day_closings_amounts", sql`${t.openingSantim} >= 0 and ${t.countedSantim} >= 0`),
    check(
      "day_closings_expected",
      sql`${t.expectedSantim} = ${t.openingSantim} + ${t.cashOrdersSantim} + ${t.cashSalesSantim} + ${t.cashCreditSantim} - ${t.paidOutSantim}`,
    ),
  ],
);

/**
 * Signing in on a computer by scanning a code (services/computer.ts). Only hashes are kept: the
 * code in the picture, and the browser's own secret that fetches the session once it is approved.
 */
export const computerLogins = pgTable(
  "computer_logins",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    codeHash: varchar({ length: 64 }).notNull().unique(),
    secretHash: varchar({ length: 64 }).notNull().unique(),
    /** Shown on the computer; the person picks it on the phone among two others. */
    number: smallint().notNull(),
    /** "Chrome on Windows" */
    device: varchar({ length: 60 }).notNull(),
    userId: bigint({ mode: "number" }).references(() => users.id),
    approvedAt: ts(),
    endedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [index("computer_logins_user_idx").on(t.userId, t.approvedAt)],
);

// ── Search (1 Jan 2027) ──────────────────────────────────────

/**
 * One row per product that is shown and has a version for sale, holding what the search needs: its
 * words, filters and lowest price. Written from the product, its versions, stock and shop
 * (services/find-index.ts), and can be rebuilt from them at any time. What buyers see is always
 * read live: the product's own state, its price, and whether its shop is open.
 */
export const productSearch = pgTable(
  "product_search",
  {
    productId: integer().primaryKey(),
    shopId: integer().notNull(),
    doc: searchDoc().notNull(),
    /** Its words as written, and how its name begins: for suggestions and fixing typing mistakes. */
    words: text().array().notNull(),
    /** The name in search letters. */
    name: varchar({ length: 160 }).notNull(),
    category: varchar({ length: 24 }).notNull(),
    brand: varchar({ length: 40 }),
    /** Its filters: "colour:white", "size:42", "beds:2" … */
    tags: text().array().notNull(),
    priceMin: bigint({ mode: "number" }),
    priceMax: bigint({ mode: "number" }),
    /** The percent off buyers see on its card; 0 = none. */
    salePct: smallint().notNull().default(0),
    discountSince: ts(),
    inStock: boolean().notNull(),
    hasPhoto: boolean().notNull(),
    publishedAt: ts(),
    /** Sold in the last 30 days, and opened by buyers: 0 to 1, for the order of results. */
    popular: real().notNull().default(0),
    /** Of the shop's name, kind and address, which are among its words: a change means write again. */
    shopHash: varchar({ length: 32 }).notNull(),
    /** The version of the search's words and rules it was written with. */
    version: integer().notNull(),
    indexedAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "product_search_product_fk",
      columns: [t.shopId, t.productId],
      foreignColumns: [products.shopId, products.id],
    }).onDelete("cascade"),
    index("product_search_doc_idx").using("gin", t.doc),
    index("product_search_shop_idx").on(t.shopId),
    index("product_search_version_idx").on(t.version),
    index("product_search_sale_idx")
      .on(t.discountSince)
      .where(sql`${t.salePct} > 0`),
  ],
);

/** Words and short phrases that mean the same, in any language. Yene Store staff edit them. */
export const searchSame = pgTable("search_same", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  words: text().array().notNull(),
  createdAt: createdAt(),
  updatedAt: createdAt(),
  updatedBy: bigint({ mode: "number" }),
});

/**
 * How often each search was made, by day (Addis Ababa). Counts only: who searched is never kept.
 * Words that look like a phone number, an email or a link are not counted at all.
 */
export const searchDays = pgTable(
  "search_days",
  {
    day: date({ mode: "string" }).notNull(),
    words: varchar({ length: 60 }).notNull(),
    searches: integer().notNull().default(0),
    /** Of those, how many found nothing. */
    nothing: integer().notNull().default(0),
    /** Items the last of these searches found. */
    items: integer().notNull().default(0),
    /** The category the words are about, when they say one. */
    category: varchar({ length: 24 }),
  },
  (t) => [primaryKey({ columns: [t.day, t.words] }), index("search_days_words_idx").on(t.words)],
);

/** Every search of a day together, and how long answers took (counted in steps). */
export const searchTotals = pgTable("search_totals", {
  day: date({ mode: "string" }).primaryKey(),
  searches: integer().notNull().default(0),
  found: integer().notNull().default(0),
  /** Answers within 50, 100, 200, 400, 800, 1600 ms, and slower. */
  waits: integer()
    .array()
    .notNull()
    .default(sql`'{0,0,0,0,0,0,0}'::integer[]`),
});

/** How often a shop's items came up in a search, and were opened from one. */
export const shopSearchDays = pgTable(
  "shop_search_days",
  {
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    day: date({ mode: "string" }).notNull(),
    shown: integer().notNull().default(0),
    opened: integer().notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.day] }), index("shop_search_days_day_idx").on(t.day)],
);

/** The words people used before they opened one of the shop's items. */
export const shopSearchWords = pgTable(
  "shop_search_words",
  {
    shopId: integer()
      .notNull()
      .references(() => shops.id),
    day: date({ mode: "string" }).notNull(),
    words: varchar({ length: 60 }).notNull(),
    opened: integer().notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.day, t.words] }), index("shop_search_words_day_idx").on(t.day)],
);

// The marketplace round: special prices, bans, and what is built on them.
export * from "./market";
