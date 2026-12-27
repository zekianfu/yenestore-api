import { count, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, products, shops } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { HEX_RE, MIN_CONTRAST, READY_COLOURS, readableWithWhite } from "../lib/colour";
import { ApiError } from "../lib/errors";
import { findKind } from "./kinds";
import { deleteObjects, keyBelongsTo, mediaUrl, objectExists } from "./storage";

/**
 * The Look page (plan step 2, picture 2 C): the shop's name, logo, colour, type and welcome
 * words. The app keeps the changes as a draft with a live preview; nothing reaches buyers
 * until Publish sends them here.
 */
export interface LookInput {
  /** The look's version when the page loaded (from getLook): a second editor can't undo the first. */
  version: string;
  name: string;
  type: string;
  accentColor: string;
  /** Storage key of the logo (from an upload of kind "logo"), or null for none. */
  logo: string | null;
  welcomeText: string | null;
}

const NAME_MIN = 2;
const NAME_MAX = 80;
const WELCOME_MAX = 280;

/**
 * The look's version: a fingerprint of the look fields only, so saving another page of the shop
 * (delivery, staff) never makes an open Look page look out of date.
 */
const versionOf = sql<string>`md5(concat_ws(chr(1), ${shops.name}, ${shops.type}::text, ${shops.accentColor},
  coalesce(${shops.logoUrl}, chr(2)), coalesce(${shops.welcomeText}, chr(2))))`;

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

const oneLine = (s: string) => s.trim().replace(/\s+/g, " ");

async function productCount(shopId: ShopId, conn: Pick<typeof db, "select"> = db): Promise<number> {
  // Deleted products don't count: they can never be shown or edited again.
  const [row] = await conn
    .select({ n: count() })
    .from(products)
    .where(inShop(products.shopId, shopId, isNull(products.deletedAt)));
  return row?.n ?? 0;
}

export async function getLook(shopId: ShopId) {
  const [row] = await db
    .select({
      name: shops.name,
      type: shops.type,
      accentColor: shops.accentColor,
      logo: shops.logoUrl,
      welcomeText: shops.welcomeText,
      version: versionOf,
    })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (!row) throw new ApiError(404, "not_found", "Shop not found.");
  return {
    ...row,
    accentColor: row.accentColor.toUpperCase(),
    logo: row.logo ? { key: row.logo, url: mediaUrl(row.logo) } : null,
    // The type decides product fields, so it is fixed once the shop has any product.
    typeLocked: (await productCount(shopId)) > 0,
    readyColours: READY_COLOURS,
    minContrast: MIN_CONTRAST,
  };
}

export async function updateLook(shopId: ShopId, actorId: number, raw: LookInput) {
  const name = oneLine(raw.name);
  if (name.length < NAME_MIN || name.length > NAME_MAX)
    throw invalid("name", `The shop name needs ${NAME_MIN} to ${NAME_MAX} letters.`);
  const welcomeText = raw.welcomeText ? oneLine(raw.welcomeText) || null : null;
  if (welcomeText && welcomeText.length > WELCOME_MAX)
    throw invalid("welcomeText", `Welcome words can be up to ${WELCOME_MAX} letters.`);
  const accentColor = raw.accentColor.toUpperCase();
  if (!HEX_RE.test(accentColor)) throw invalid("accentColor", "Pick a colour.");
  if (!readableWithWhite(accentColor))
    throw invalid("accentColor", "This colour is too light for white button text. Pick a darker one.");
  if (raw.logo !== null && !keyBelongsTo(raw.logo, shopId, "logo"))
    throw invalid("logo", "This logo can't be used. Upload it again.");

  const [before] = await db
    .select({ logo: shops.logoUrl, type: shops.type })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (!before) throw new ApiError(404, "not_found", "Shop not found.");
  // A new kind must exist and be open to new shops; the shop's own kind stays even if it was closed.
  if (raw.type !== before.type) {
    const kind = await findKind(raw.type);
    if (!kind || !kind.signup) throw invalid("type", "Pick what you sell from the list.");
  }
  // A new logo must really have been uploaded (checked outside the transaction: it's a network call).
  if (raw.logo !== null && raw.logo !== before.logo && !(await objectExists(raw.logo)))
    throw invalid("logo", "The logo didn't finish uploading. Try again.");

  const oldLogo = await db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ type: shops.type, logo: shops.logoUrl, version: versionOf })
      .from(shops)
      .where(eq(shops.id, shopId))
      .for("update");
    if (!cur) throw new ApiError(404, "not_found", "Shop not found.");
    // Same version → nothing changed since the page loaded, so cur.logo is the logo read above
    // and the upload check above covered any new one.
    if (cur.version !== raw.version)
      throw new ApiError(
        409,
        "conflict",
        "Someone else published a change while you were editing. Reload to see it.",
      );
    // The row lock above also stops a first product being saved meanwhile (it re-reads the type).
    if (raw.type !== cur.type && (await productCount(shopId, tx)) > 0)
      throw invalid("type", "The shop type can't change once the shop has products.");

    await tx
      .update(shops)
      .set({ name, type: raw.type, accentColor, logoUrl: raw.logo, welcomeText, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "shop.look",
      data: {
        name,
        type: raw.type,
        accentColor,
        logo: raw.logo !== cur.logo ? (raw.logo ? "changed" : "removed") : "same",
      },
    });
    return cur.logo;
  });

  // After the change is safe: remove the old logo file (only our own uploads, never a full address),
  // unless a publish since then put it back. That leaves only a split-second window, and only a
  // hand-made request by this shop's own editors could use it: the app never sends an old key.
  if (oldLogo && oldLogo !== raw.logo && keyBelongsTo(oldLogo, shopId, "logo")) {
    const [now] = await db.select({ logo: shops.logoUrl }).from(shops).where(eq(shops.id, shopId));
    if (now?.logo !== oldLogo) await deleteObjects([oldLogo]);
  }
  return getLook(shopId);
}
