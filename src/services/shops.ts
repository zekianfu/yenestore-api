import { and, asc, eq, inArray } from "drizzle-orm";
import { db, type Conn } from "../db";
import { branches, deliveryZones, platformStaff, shopCodes, shopMembers, shops } from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { SHOP_CODE_RE } from "../lib/start-param";
import { mediaUrl } from "./storage";

export type Shop = typeof shops.$inferSelect;
export type Role = "owner" | "manager" | "staff";
export interface ResolvedShop {
  shop: Shop;
  shopId: ShopId;
}

/** Finds a shop by any code it has had (old links keep working). Unknown → 404. */
export async function resolveShop(code: string, conn: Conn = db): Promise<ResolvedShop> {
  if (!SHOP_CODE_RE.test(code)) throw new ApiError(404, "not_found", "Shop not found.");
  const [row] = await conn
    .select({ shop: shops })
    .from(shopCodes)
    .innerJoin(shops, eq(shops.id, shopCodes.shopId))
    .where(eq(shopCodes.code, code));
  if (!row) throw new ApiError(404, "not_found", "Shop not found.");
  return { shop: row.shop, shopId: trustedShopId(row.shop.id) };
}

/** A shop buyers may see: open or paused ("Closed until …"). Setup and closed shops are hidden. */
export async function resolveVisibleShop(code: string): Promise<ResolvedShop> {
  const resolved = await resolveShop(code);
  if (resolved.shop.status === "setup" || resolved.shop.status === "closed") {
    throw new ApiError(404, "not_found", "Shop not found.");
  }
  return resolved;
}

/**
 * The caller's role in a shop, looked up now (never from the session), so removal takes effect
 * at once. Not a member → 403 with the same message whether the shop exists or not.
 */
export async function requireMember(
  userId: number,
  code: string,
  allowed: readonly Role[] = ["owner", "manager", "staff"],
): Promise<ResolvedShop & { role: Role }> {
  const denied = new ApiError(403, "forbidden", "Not available.");
  if (!SHOP_CODE_RE.test(code)) throw denied;
  const [row] = await db
    .select({ shop: shops, role: shopMembers.role })
    .from(shopCodes)
    .innerJoin(shops, eq(shops.id, shopCodes.shopId))
    .innerJoin(shopMembers, and(eq(shopMembers.shopId, shops.id), eq(shopMembers.userId, userId)))
    .where(eq(shopCodes.code, code));
  if (!row || !allowed.includes(row.role)) throw denied;
  return { shop: row.shop, shopId: trustedShopId(row.shop.id), role: row.role };
}

/** Same check as requireMember, for a shop already known by id (bot buttons). */
export async function roleIn(userId: number, shopId: ShopId, conn: Conn = db): Promise<Role | null> {
  const [row] = await conn
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.userId, userId)));
  return row?.role ?? null;
}

export async function shopById(shopId: ShopId): Promise<Shop> {
  const [row] = await db.select().from(shops).where(eq(shops.id, shopId));
  if (!row) throw new ApiError(404, "not_found", "Shop not found.");
  return row;
}

/** The shops a user works in, with each shop's colour and logo for the owner screens. */
export async function membershipsOf(userId: number) {
  const rows = await db
    .select({
      code: shops.code,
      name: shops.name,
      type: shops.type,
      status: shops.status,
      role: shopMembers.role,
      accentColor: shops.accentColor,
      logo: shops.logoUrl,
    })
    .from(shopMembers)
    .innerJoin(shops, eq(shops.id, shopMembers.shopId))
    .where(eq(shopMembers.userId, userId))
    .orderBy(asc(shops.name));
  return rows.map(({ logo, ...r }) => ({ ...r, logoUrl: mediaUrl(logo) }));
}

/** Staff of a shop who get order alerts. */
export async function alertRecipients(shopId: ShopId, conn: Conn = db): Promise<number[]> {
  const rows = await conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, inArray(shopMembers.role, ["owner", "manager", "staff"])));
  return rows.map((r) => r.userId);
}

/** Those who can change products and stock: the ones to tell when an item runs low. */
export async function stockRecipients(shopId: ShopId, conn: Conn = db): Promise<number[]> {
  const rows = await conn
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, inArray(shopMembers.role, ["owner", "manager"])));
  return rows.map((r) => r.userId);
}

/** True for those who decide on shop requests. Support staff only look (plan section 4.3). */
export async function isPlatformStaff(userId: number): Promise<boolean> {
  const [row] = await db.select().from(platformStaff).where(eq(platformStaff.userId, userId));
  return row?.role === "super_admin" || row?.role === "reviewer";
}

export async function defaultBranchId(shopId: ShopId, conn: Conn = db): Promise<number> {
  const [row] = await conn
    .select({ id: branches.id })
    .from(branches)
    .where(inShop(branches.shopId, shopId, eq(branches.isDefault, true)));
  if (!row) throw new ApiError(503, "shop_closed", "This shop is not ready yet.");
  return row.id;
}

export async function activeZones(shopId: ShopId) {
  return db
    .select({ id: deliveryZones.id, name: deliveryZones.name, feeSantim: deliveryZones.feeSantim })
    .from(deliveryZones)
    .where(inShop(deliveryZones.shopId, shopId, eq(deliveryZones.active, true)))
    .orderBy(asc(deliveryZones.sort), asc(deliveryZones.id));
}

/** What buyers see about a shop. Nothing internal (limits, member ids) leaves here. */
export function publicShop(shop: Shop, seals = false) {
  return {
    code: shop.code,
    name: shop.name,
    type: shop.type,
    status: shop.status,
    pausedUntil: shop.pausedUntil,
    accentColor: shop.accentColor,
    logoUrl: mediaUrl(shop.logoUrl),
    welcomeText: shop.welcomeText,
    languages: shop.languages,
    city: shop.city,
    area: shop.area,
    deliveryEnabled: shop.deliveryEnabled,
    pickupEnabled: shop.pickupEnabled,
    pickupAddress: shop.pickupEnabled ? shop.pickupAddress : null,
    pickupHours: shop.pickupEnabled ? shop.pickupHours : null,
    freeDeliveryAboveSantim: shop.deliveryEnabled ? shop.freeDeliveryAboveSantim : null,
    deliveryTimeText: shop.deliveryEnabled ? shop.deliveryTimeText : null,
    maxQtyPerItem: shop.maxQtyPerItem,
    phone: shop.phone,
    hoursText: shop.hoursText,
    policyText: shop.policyText,
    // Only while the "verified" switch is on (the caller says), so the seal never leaks when off.
    verified: seals && shop.verifiedAt !== null,
  };
}
