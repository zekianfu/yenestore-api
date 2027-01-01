import { count, eq, sql } from "drizzle-orm";
import QRCode from "qrcode";
import { db, type Conn } from "../db";
import {
  auditLog,
  deliveryZones,
  outbox,
  products,
  shopCodes,
  shopMembers,
  shops,
  variantStock,
  variants,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env, shortLinkBase } from "../env";
import { ApiError } from "../lib/errors";
import { isUniqueViolation } from "../lib/db-errors";
import { both, pick } from "../lib/say";
import { isValidShopCode, shopLink, shortShopLink } from "../lib/start-param";
import { cutText, normalizeEtPhone } from "../lib/text";
import { languagesOf, queueMessage } from "./queue";
import { isOn, requireOn } from "./switches";

/**
 * Setting up a new shop (plan section 5, picture 5 screen 4): the checklist, picking the shop
 * link, contact and hours, policies, and opening the shop to buyers with its share kit.
 */

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

/** At least one visible product that buyers can still order (stock minus holds). */
async function hasProductInStock(shopId: ShopId, conn: Conn): Promise<boolean> {
  const rows = await conn.execute<{ ok: boolean }>(sql`
    select exists (
      select 1 from ${products}
      join ${variants} on ${variants.productId} = ${products.id} and ${variants.shopId} = ${products.shopId}
      join ${variantStock} on ${variantStock.variantId} = ${variants.id} and ${variantStock.shopId} = ${variants.shopId}
      where ${products.shopId} = ${shopId} and ${products.status} = 'active' and ${variants.active}
        and ${variantStock.onHand} - ${variantStock.held} > 0
    ) as ok`);
  return Boolean(rows[0]?.ok);
}

/** Delivery with at least one area switched on, or pickup with an address. */
async function hasWayToGetItems(shop: typeof shops.$inferSelect, conn: Conn): Promise<boolean> {
  if (shop.pickupEnabled && shop.pickupAddress?.trim()) return true;
  if (!shop.deliveryEnabled) return false;
  const [row] = await conn
    .select({ n: count() })
    .from(deliveryZones)
    .where(inShop(deliveryZones.shopId, shop.id as ShopId, eq(deliveryZones.active, true)));
  return (row?.n ?? 0) > 0;
}

async function checklist(shopId: ShopId, conn: Conn = db) {
  const [shop] = await conn.select().from(shops).where(eq(shops.id, shopId));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  const [team] = await conn
    .select({ n: count() })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId));
  const required = {
    // Made at approval; the owner only checks it.
    link: true,
    // A starting colour is set at approval; the logo is optional.
    look: true,
    product: await hasProductInStock(shopId, conn),
    delivery: await hasWayToGetItems(shop, conn),
    contact: Boolean(shop.phone),
  };
  const done = Object.values(required).filter(Boolean).length;
  return {
    shop,
    view: {
      code: shop.code,
      status: shop.status,
      link: shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code),
      required,
      done,
      total: Object.keys(required).length,
      canOpen: done === Object.keys(required).length,
      optional: {
        logo: Boolean(shop.logoUrl),
        policies: Boolean(shop.policyText),
        team: (team?.n ?? 1) > 1,
      },
    },
  };
}

export async function getSetup(shopId: ShopId) {
  return (await checklist(shopId)).view;
}

// ── Shop link ────────────────────────────────────────────────

/** Why a code can't be used, or null when it's free. Reads only; the save checks again. */
async function codeProblem(code: string, shopId: ShopId, conn: Conn = db): Promise<string | null> {
  if (!isValidShopCode(code))
    return "Use 3–30 small letters, numbers or -, starting with a letter. Some words are kept for Yene Store.";
  const [row] = await conn
    .select({ shopId: shopCodes.shopId })
    .from(shopCodes)
    .where(eq(shopCodes.code, code));
  if (row && row.shopId !== shopId) return "That link is taken.";
  if (!row) {
    // A new name for this shop: the check says so before the save would refuse it.
    const [held] = await conn.select({ n: count() }).from(shopCodes).where(eq(shopCodes.shopId, shopId));
    if ((held?.n ?? 0) >= MAX_CODES)
      return "The link was changed too many times. Ask Yene Store if you need another.";
  }
  return null;
}

export async function checkCode(shopId: ShopId, code: string) {
  const problem = await codeProblem(code, shopId);
  return { code, available: problem === null, problem };
}

/** At most this many links per shop, so nobody can hold many names. */
export const MAX_CODES = 5;

/**
 * Changes the shop's code while it is being set up. The old code keeps pointing to this shop
 * (the approval message already gave it out), so a shared link can never open another shop.
 * This differs from plan section 3.1 ("leave nothing behind"), on purpose. After opening, a
 * code can't be changed here.
 */
export async function changeCode(shopId: ShopId, actorId: number, code: string) {
  try {
    await db.transaction(async (tx) => {
      // Same lock as approval, so two shops can't take one code at the same moment.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:shop-code'))`);
      const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
      if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
      if (shop.status !== "setup")
        throw new ApiError(409, "conflict", "The link can only be changed before the shop opens.");
      if (shop.code === code) return;
      const problem = await codeProblem(code, shopId, tx);
      if (problem) throw invalid("code", problem);
      const held = await tx
        .select({ code: shopCodes.code })
        .from(shopCodes)
        .where(eq(shopCodes.shopId, shopId));
      // Going back to a link this shop had before needs no new name.
      if (!held.some((h) => h.code === code)) {
        if (held.length >= MAX_CODES)
          throw invalid("code", "The link was changed too many times. Ask Yene Store if you need another.");
        await tx.insert(shopCodes).values({ code, shopId });
      }
      await tx
        .update(shops)
        .set({ code, updatedAt: sql`now()` })
        .where(eq(shops.id, shopId));
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: actorId,
        action: "shop.code",
        data: { from: shop.code, to: code },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw invalid("code", "That link is taken.");
    throw err;
  }
  return getSetup(shopId);
}

// ── Contact and hours ────────────────────────────────────────

const HOURS_MAX = 120;
const POLICY_MAX = 1500;

const cleanOptional = (s: string | null, max: number, field: string, label: string) => {
  const v = s?.trim() ?? "";
  if (v.length > max) throw invalid(field, `${label} can be up to ${max} characters.`);
  return v || null;
};

/**
 * The shop's phone and hours. `suggest` is offered while no shop phone is chosen: the route
 * passes the caller's own checked number, and only when the caller is the owner, so a manager
 * never sees the owner's personal number.
 */
export async function getContact(shopId: ShopId, suggest: string | null) {
  const [row] = await db
    .select({ phone: shops.phone, hoursText: shops.hoursText })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (!row) throw new ApiError(404, "not_found", "Shop not found.");
  return { ...row, suggestedPhone: row.phone ? null : suggest };
}

export async function updateContact(
  shopId: ShopId,
  actorId: number,
  input: { phone: string; hoursText: string | null },
) {
  const phone = normalizeEtPhone(input.phone);
  if (!phone) throw invalid("phone", "Enter an Ethiopian mobile number, like 0911 234 567.");
  // One line: the box is one line, and buyers see it in one row.
  const hoursText = cleanOptional(
    input.hoursText?.replace(/\s+/g, " ") ?? null,
    HOURS_MAX,
    "hoursText",
    "Opening hours",
  );
  await db.transaction(async (tx) => {
    await tx
      .update(shops)
      .set({ phone, hoursText, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({ shopId, actorUserId: actorId, action: "shop.contact" });
  });
  // A phone is saved now, so nothing is suggested any more.
  return getContact(shopId, null);
}

// ── Policies ─────────────────────────────────────────────────

export async function getPolicies(shopId: ShopId) {
  const [row] = await db.select({ policyText: shops.policyText }).from(shops).where(eq(shops.id, shopId));
  if (!row) throw new ApiError(404, "not_found", "Shop not found.");
  return row;
}

export async function updatePolicies(shopId: ShopId, actorId: number, policyText: string | null) {
  const text = cleanOptional(policyText, POLICY_MAX, "policyText", "Policies");
  await db.transaction(async (tx) => {
    await tx
      .update(shops)
      .set({ policyText: text, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId));
    await tx.insert(auditLog).values({ shopId, actorUserId: actorId, action: "shop.policies" });
  });
  return getPolicies(shopId);
}

// ── Opening the shop and the share kit ───────────────────────

/** The share kit's words. English is also what the app shows on the share kit page. */
function shareTexts(name: string, link: string) {
  return {
    /** A post the owner forwards to their channel or groups. Plain link button: Mini App
     * buttons only work in private chats (plan section 5). */
    post: `${name} is now on Telegram.\n\nSee what we have, order in a few taps and pay cash when it arrives.\n\n${link}`,
    qrCaption: `QR code for ${name}. Print it for your counter, door or bags: scanning it opens your shop.\n\n${link}`,
  };
}

/** The same share kit words in Amharic, for an owner whose bot language is Amharic. */
function shareTextsAm(name: string, link: string) {
  return {
    post: `${name} አሁን በቴሌግራም ላይ ነው።\n\nያለንን ይመልከቱ፣ በጥቂት ንክኪዎች ይዘዙ፣ ሲደርስዎም በጥሬ ገንዘብ ይክፈሉ።\n\n${link}`,
    qrCaption: `የ${name} QR ኮድ። ለሽያጭ ጠረጴዛዎ፣ ለበርዎ ወይም ለቦርሳዎች ያትሙት፦ ሲቃኝ ሱቅዎን ይከፍታል።\n\n${link}`,
  };
}

/** Queues the share kit in the owner's chat: the link, the QR picture and a post to forward. */
async function queueShareKit(
  conn: Conn,
  chatId: number,
  shop: { id: number; name: string; code: string },
  key: string,
) {
  // The short link is what people read, forward and print; the button opens the app directly.
  const link = shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code);
  const t = shareTexts(shop.name, link);
  const tAm = shareTextsAm(shop.name, link);
  await queueMessage(conn, {
    chatId,
    dedupeKey: `${key}:1`,
    text: both(
      `${shop.name} is open to buyers.\n\nYour shop link: ${link}\n\n` +
        `Below are your QR code to print and a post to forward to your Telegram channel or groups.`,
      `${shop.name} ለገዢዎች ተከፍቷል።\n\nየሱቅዎ ሊንክ፦ ${link}\n\n` +
        `ከታች የሚታተም QR ኮድዎና ወደ ቴሌግራም ቻናልዎ ወይም ግሩፖችዎ የሚያስተላልፉት ፖስት አለ።`,
    ),
  });
  // Put in the outbox directly (a picture, not a text), so the caption's language is picked here.
  const lang = (await languagesOf(conn, [chatId])).get(chatId) ?? "en";
  await conn
    .insert(outbox)
    .values({
      chatId,
      method: "sendQrPhoto",
      payload: {
        link,
        caption: pick(both(t.qrCaption, tAm.qrCaption), lang),
        fileName: `${shop.code}-qr.png`,
      },
      dedupeKey: `${key}:2`,
    })
    .onConflictDoNothing({ target: outbox.dedupeKey });
  await queueMessage(conn, {
    chatId,
    dedupeKey: `${key}:3`,
    text: both(t.post, tAm.post),
    buttons: [
      [
        {
          text: both(cutText(`Open ${shop.name}`, 60), cutText(`${shop.name}ን ክፈት`, 60)),
          url: shopLink(env.TELEGRAM_BOT_USERNAME, shop.code),
        },
      ],
    ],
  });
}

export async function openShop(shopId: ShopId, actorId: number) {
  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("update");
    if (!locked) throw new ApiError(404, "not_found", "Shop not found.");
    if (locked.status === "open") return; // Already open: pressing twice does nothing.
    await requireOn("opening", tx);
    if (locked.status !== "setup")
      throw new ApiError(409, "conflict", "This shop is paused or closed, so it can't be opened here.");
    const { view } = await checklist(shopId, tx);
    if (!view.canOpen)
      throw new ApiError(409, "conflict", "Finish the steps marked as needed before opening.", {
        required: view.required,
      });
    await tx
      .update(shops)
      .set({ status: "open", openedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(shops.id, shopId));
    await tx
      .insert(auditLog)
      .values({ shopId, actorUserId: actorId, action: "shop.open", data: { code: locked.code } });
    if (await isOn("share_kit", tx)) await queueShareKit(tx, actorId, locked, `shop${shopId}:opened`);
  });
  return getSetup(shopId);
}

export async function getShareKit(shopId: ShopId) {
  const [shop] = await db.select().from(shops).where(eq(shops.id, shopId));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  if (shop.status === "setup" || shop.status === "closed")
    throw new ApiError(409, "conflict", "The share kit is ready once the shop is open.");
  const link = shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code);
  return {
    link,
    post: shareTexts(shop.name, link).post,
    qr: await qrDataUrl(link),
  };
}

/** Sends the share kit to the person's chat again (for example on a new phone). */
export async function resendShareKit(shopId: ShopId, userId: number) {
  const [shop] = await db.select().from(shops).where(eq(shops.id, shopId));
  if (!shop) throw new ApiError(404, "not_found", "Shop not found.");
  if (shop.status === "setup" || shop.status === "closed")
    throw new ApiError(409, "conflict", "The share kit is ready once the shop is open.");
  await requireOn("share_kit");
  // One kit a minute at most per person, even if the button is pressed many times.
  const minute = Math.floor(Date.now() / 60_000);
  await db.transaction((tx) => queueShareKit(tx, userId, shop, `shop${shopId}:kit:${userId}:${minute}`));
  return { sent: true };
}

// ── QR code ──────────────────────────────────────────────────

const QR_OPTIONS = { errorCorrectionLevel: "M", margin: 2, width: 1024 } as const;

export function qrPng(link: string): Promise<Buffer> {
  return QRCode.toBuffer(link, { ...QR_OPTIONS, type: "png" });
}

export function qrDataUrl(link: string): Promise<string> {
  return QRCode.toDataURL(link, { ...QR_OPTIONS, width: 600 });
}
