import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { db } from "../db";
import {
  branches,
  categories,
  deliveryZones,
  products,
  shopCodes,
  shopMembers,
  shops,
  users,
  variantStock,
  variants,
} from "../db/schema";
import { trustedShopId, type ShopId } from "../db/scope";
import { newProductPublicId } from "../lib/ids";
import { issueSession } from "../lib/session";
import { productSearchText } from "../services/catalogue";
import { clearFoundShops } from "../services/find";
import { clearLexicon } from "../services/find-lexicon";
import { clearSearchCounts } from "../services/find-stats";
import { clearSuggestions } from "../services/find-suggest";
import { clearForYouCache } from "../services/foryou";
import type { Shop } from "../services/shops";
import type { User } from "../services/users";
import { clearKindsCache } from "../services/kinds";
import { clearSwitchCache } from "../services/switches";

/** Test helpers. Only ever run against yenestore_test (see vitest.config.mts). */

export async function resetDb() {
  const url = process.env.DATABASE_URL ?? "";
  // Only the local test database: right name AND this machine, so a same-named remote one is safe.
  if (!/^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\/yenestore_test$/.test(url))
    throw new Error("refusing to reset a non-test database");
  // And ask the server which database this really is. (Its own address can't tell local from
  // remote: behind Docker's port forward it reports the container's address.)
  const [where] = await db.execute<{ name: string }>(sql`select current_database() as name`);
  if (where?.name !== "yenestore_test") throw new Error("refusing to reset a non-test database");
  clearForYouCache();
  clearLexicon();
  clearFoundShops();
  clearSuggestions();
  clearSearchCounts();
  await db.execute(sql`truncate table
    audit_log, jobs, outbox, buyer_blocks, order_events, order_items, orders, order_counters,
    variant_stock, variants, product_photos, products, categories, delivery_zones, branches,
    applications, shop_invites, shop_members, shop_codes, platform_staff, platform_invites, feature_switches,
    platform_settings, broadcasts, payments, plans, reviews, rate_limits, alert_items, item_alerts, reports,
    channel_visits, channel_posts, channel_connects, shop_channels, shop_pages, discount_codes, day_closings, credit_moves, shop_sale_items, shop_sales, credit_people, money_entries, entry_repeats,
    shop_money_settings, shop_follows, shop_posts, shop_follow_state, verify_requests, requests,
    product_search, search_same, search_days, search_totals, shop_search_days, shop_search_words,
    price_history, wholesale, deal_days, deal_items, deal_prices, deal_reminders, bids, bid_limits, auctions,
    group_members, groups, group_offers, earn_settings, earn_items, earn_people, earn_links, earn_visits, earnings,
    earn_payouts, saved_items, deposit_moves, deposit_returns, bans, strikes, cheat_flags,
    things, thing_photos, id_checks, question_threads, question_messages, order_problems,
    post_messages, post_items, post_batches, product_looks,
    shops, users restart identity cascade`);
  // Auctions start switched off; the tests are about what they do when they are on.
  await db.execute(sql`insert into feature_switches (key, enabled) values ('auctions', true)`);
  // The words that mean the same, as the migration made them.
  await db.execute(sql.raw(seedOf("0042_search.sql", "search_same")));
  // Shop kinds: exactly the built-in ones the migration made (its own INSERT, run again), so a
  // test that edits or adds a kind can't change the next test, or the next file.
  await db.execute(sql`delete from shop_kinds`);
  await db.execute(sql.raw(seedOf("0031_shop_kinds.sql", "shop_kinds")));
  clearKindsCache();
  clearSwitchCache();
}
const seeds = new Map<string, string>();
/** A migration's own INSERT for a table, to run again. */
function seedOf(migration: string, table: string): string {
  const old = seeds.get(table);
  if (old) return old;
  const file = readFileSync(new URL(`../db/migrations/${migration}`, import.meta.url), "utf8");
  const insert = file.split("--> statement-breakpoint").find((s) => s.includes(`INSERT INTO "${table}"`));
  if (!insert) throw new Error(`the ${table} seed is missing from migration ${migration}`);
  const made = insert.replace(/^\s*--.*$/gm, "").trim();
  seeds.set(table, made);
  return made;
}

let nextUserId = 1000;
export async function makeUser(opts: { phone?: string | null; name?: string } = {}): Promise<User> {
  const id = nextUserId++;
  const phone = opts.phone === undefined ? `+2519${String(id).padStart(8, "0")}` : opts.phone;
  const [row] = await db
    .insert(users)
    .values({
      id,
      firstName: opts.name ?? `User${id}`,
      phone,
      phoneVerifiedAt: phone ? new Date() : null,
      canMessage: true,
      language: "en",
    })
    .returning();
  return row!;
}

export interface TestShop {
  shop: Shop;
  shopId: ShopId;
  branchId: number;
  zoneId: number;
  /** variant ids, in the order given */
  variants: number[];
  productPublicIds: string[];
}

/** A shop with one branch, one delivery zone, and one product per given variant (stock + price). */
export async function makeShop(
  code: string,
  owner: User,
  items: Array<{ name: string; priceSantim: number; stock: number }>,
  opts: Partial<typeof shops.$inferInsert> = {},
): Promise<TestShop> {
  const [shop] = await db
    .insert(shops)
    .values({
      code,
      name: code,
      type: "phones",
      status: "open",
      pickupEnabled: true,
      pickupAddress: "Bole Road",
      ...opts,
    })
    .returning();
  const shopId = trustedShopId(shop!.id);
  await db.insert(shopCodes).values({ code, shopId });
  await db.insert(shopMembers).values({ shopId, userId: owner.id, role: "owner" });
  const [branch] = await db.insert(branches).values({ shopId, name: "Main", isDefault: true }).returning();
  const [zone] = await db
    .insert(deliveryZones)
    .values({ shopId, name: "Bole", feeSantim: 10000 })
    .returning();
  const [cat] = await db.insert(categories).values({ shopId, name: "Phones" }).returning();

  const variantIds: number[] = [];
  const publicIds: string[] = [];
  for (const item of items) {
    const publicId = newProductPublicId();
    const [p] = await db
      .insert(products)
      .values({
        shopId,
        publicId,
        categoryId: cat!.id,
        name: item.name,
        searchText: productSearchText(item.name),
        status: "active",
      })
      .returning();
    const [v] = await db
      .insert(variants)
      .values({ shopId, productId: p!.id, priceSantim: item.priceSantim })
      .returning();
    await db
      .insert(variantStock)
      .values({ shopId, variantId: v!.id, branchId: branch!.id, onHand: item.stock });
    variantIds.push(v!.id);
    publicIds.push(publicId);
  }
  return {
    shop: shop!,
    shopId,
    branchId: branch!.id,
    zoneId: zone!.id,
    variants: variantIds,
    productPublicIds: publicIds,
  };
}

export function bearer(user: { id: number }, secret = process.env.SESSION_SECRET!) {
  const { token } = issueSession({ uid: user.id, auth: Math.floor(Date.now() / 1000) }, secret);
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

export async function stockOf(variantId: number) {
  const rows = await db.execute<{ on_hand: number; held: number }>(
    sql`select on_hand, held from variant_stock where variant_id = ${variantId}`,
  );
  return { onHand: Number(rows[0]!.on_hand), held: Number(rows[0]!.held) };
}
