import { createHash } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { db, type Conn } from "../db";
import { auditLog, deliveryZones, shops } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";

/**
 * Delivery and pickup (plan step 2c, section 5): delivery areas with a fee each, free delivery
 * above an amount, a delivery-time note, and pickup with an address and hours. The page sends
 * everything at once; a shop can never end up with no way for buyers to get their order.
 */

/** Addis Ababa's 11 sub-cities, offered ready to switch on (plan section 5). */
export const ADDIS_AREAS = [
  "Addis Ketema",
  "Akaky Kaliti",
  "Arada",
  "Bole",
  "Gulele",
  "Kirkos",
  "Kolfe Keranio",
  "Lemi Kura",
  "Lideta",
  "Nifas Silk-Lafto",
  "Yeka",
] as const;

export const MAX_ZONES = 40;
/** Up to 1 million ETB for one delivery: far above any real fee, and exact in JS numbers. */
const MAX_FEE_SANTIM = 100_000_000;
/** The same cap as product prices. */
const MAX_FREE_ABOVE_SANTIM = 100_000_000_000;

export interface DeliveryInput {
  version: string;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  pickupAddress: string | null;
  pickupHours: string | null;
  freeDeliveryAboveSantim: number | null;
  deliveryTimeText: string | null;
  zones: Array<{ id?: number; name: string; feeSantim: number; active: boolean }>;
}

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

const oneLine = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ");

/** The delivery settings as stored, with a fingerprint of exactly these fields as the version. */
async function readState(shopId: ShopId, conn: Conn, lock: boolean) {
  const q = conn
    .select({
      deliveryEnabled: shops.deliveryEnabled,
      pickupEnabled: shops.pickupEnabled,
      pickupAddress: shops.pickupAddress,
      pickupHours: shops.pickupHours,
      freeDeliveryAboveSantim: shops.freeDeliveryAboveSantim,
      deliveryTimeText: shops.deliveryTimeText,
    })
    .from(shops)
    .where(eq(shops.id, shopId));
  const [shop] = lock ? await q.for("update") : await q;
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  const zones = await conn
    .select({
      id: deliveryZones.id,
      name: deliveryZones.name,
      feeSantim: deliveryZones.feeSantim,
      active: deliveryZones.active,
    })
    .from(deliveryZones)
    .where(inShop(deliveryZones.shopId, shopId))
    .orderBy(asc(deliveryZones.sort), asc(deliveryZones.id));
  const version = createHash("sha1")
    .update(JSON.stringify([shop, zones]))
    .digest("hex");
  return { ...shop, zones, version };
}

export async function getDelivery(shopId: ShopId) {
  return { ...(await readState(shopId, db, false)), addisAreas: ADDIS_AREAS, maxZones: MAX_ZONES };
}

/** Checks the form and tidies the text; everything that doesn't need the database. */
function clean(raw: DeliveryInput) {
  const pickupAddress = oneLine(raw.pickupAddress) || null;
  const pickupHours = oneLine(raw.pickupHours) || null;
  const deliveryTimeText = oneLine(raw.deliveryTimeText) || null;
  if (!raw.deliveryEnabled && !raw.pickupEnabled)
    throw invalid("deliveryEnabled", "Keep delivery or pickup on, so buyers can get their order.");
  if (raw.pickupEnabled && (!pickupAddress || pickupAddress.length < 3))
    throw invalid("pickupAddress", "Type where buyers pick up their order.");
  if (pickupAddress && pickupAddress.length > 200) throw invalid("pickupAddress", "The address is too long.");
  if (pickupHours && pickupHours.length > 120) throw invalid("pickupHours", "The hours text is too long.");
  if (deliveryTimeText && deliveryTimeText.length > 120)
    throw invalid("deliveryTimeText", "The delivery time text is too long.");
  const free = raw.freeDeliveryAboveSantim;
  if (free !== null && (!Number.isInteger(free) || free < 1 || free > MAX_FREE_ABOVE_SANTIM))
    throw invalid("freeDeliveryAboveSantim", "Type the amount for free delivery, or leave it empty.");

  if (raw.zones.length > MAX_ZONES) throw invalid("zones", `At most ${MAX_ZONES} delivery areas.`);
  const seenNames = new Set<string>();
  const seenIds = new Set<number>();
  const zones = raw.zones.map((z) => {
    const name = oneLine(z.name);
    if (name.length < 2 || name.length > 60)
      throw invalid("zones", "Each area needs a name (2 to 60 letters).");
    const key = name.toLowerCase();
    if (seenNames.has(key)) throw invalid("zones", `"${name}" is listed twice.`);
    seenNames.add(key);
    if (z.id !== undefined) {
      if (seenIds.has(z.id)) throw invalid("zones", "This page changed. Reload it and try again.");
      seenIds.add(z.id);
    }
    if (!Number.isInteger(z.feeSantim) || z.feeSantim < 0 || z.feeSantim > MAX_FEE_SANTIM)
      throw invalid("zones", `Check the fee for ${name}.`);
    return { id: z.id, name, feeSantim: z.feeSantim, active: z.active };
  });
  if (raw.deliveryEnabled && !zones.some((z) => z.active))
    throw invalid("zones", "Switch on at least one area, or turn delivery off.");
  return {
    deliveryEnabled: raw.deliveryEnabled,
    pickupEnabled: raw.pickupEnabled,
    pickupAddress,
    pickupHours,
    freeDeliveryAboveSantim: free,
    deliveryTimeText,
    zones,
  };
}

export async function updateDelivery(shopId: ShopId, actorId: number, raw: DeliveryInput) {
  const input = clean(raw);
  await db.transaction(async (tx) => {
    // One save at a time per shop, and only on top of what the page loaded.
    const cur = await readState(shopId, tx, true);
    if (cur.version !== raw.version)
      throw new ApiError(
        409,
        "conflict",
        "Someone else saved these settings while you were editing. Reload to see them.",
      );
    // Orders keep pointing at their area, so areas are switched off, never removed.
    const existing = new Set(cur.zones.map((z) => z.id));
    const sent = new Set(input.zones.flatMap((z) => (z.id === undefined ? [] : [z.id])));
    if ([...sent].some((id) => !existing.has(id)) || [...existing].some((id) => !sent.has(id)))
      throw invalid("zones", "This page changed. Reload it and try again.");

    await tx
      .update(shops)
      .set({
        deliveryEnabled: input.deliveryEnabled,
        pickupEnabled: input.pickupEnabled,
        pickupAddress: input.pickupAddress,
        pickupHours: input.pickupHours,
        freeDeliveryAboveSantim: input.freeDeliveryAboveSantim,
        deliveryTimeText: input.deliveryTimeText,
        updatedAt: sql`now()`,
      })
      .where(eq(shops.id, shopId));
    for (const [sort, z] of input.zones.entries()) {
      if (z.id === undefined) {
        await tx
          .insert(deliveryZones)
          .values({ shopId, name: z.name, feeSantim: z.feeSantim, active: z.active, sort });
      } else {
        await tx
          .update(deliveryZones)
          .set({ name: z.name, feeSantim: z.feeSantim, active: z.active, sort })
          .where(inShop(deliveryZones.shopId, shopId, eq(deliveryZones.id, z.id)));
      }
    }
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "shop.delivery",
      data: {
        delivery: input.deliveryEnabled,
        pickup: input.pickupEnabled,
        areasOn: input.zones.filter((z) => z.active).length,
        freeAbove: input.freeDeliveryAboveSantim,
      },
    });
  });
  return getDelivery(shopId);
}

/** The delivery fee an order pays: the area's fee, or nothing above the free-delivery amount. */
export function deliveryFee(
  zoneFeeSantim: number,
  itemsSantim: number,
  freeDeliveryAboveSantim: number | null,
): number {
  return freeDeliveryAboveSantim !== null && itemsSantim >= freeDeliveryAboveSantim ? 0 : zoneFeeSantim;
}
