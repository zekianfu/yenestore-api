/**
 * Discount codes a shop gives out ("GENNA10"). The code takes money off the items, never off the
 * delivery fee. How often a code was used is counted from the orders themselves (cancelled ones
 * don't count), so it can't drift.
 */
import { and, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { auditLog, discountCodes, orders, shopFollows } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { isUniqueViolation } from "../lib/db-errors";
import { ApiError } from "../lib/errors";
import { planAllowsTools } from "./billing";

const MAX_CODES = 100;
const CODE_RE = /^[A-Z0-9]{3,16}$/;
const cleanCode = (raw: string) => raw.toUpperCase().replace(/\s+/g, "");

type Code = typeof discountCodes.$inferSelect;
const wrong = (message: string) => new ApiError(422, "validation_failed", message, { discountCode: message });

/** What the code takes off these items: whole birr, and always leaving something to pay. */
export function discountOf(c: Pick<Code, "percent" | "amountSantim">, subtotalSantim: number): number {
  const off = c.percent ? Math.floor((subtotalSantim * c.percent) / 100 / 100) * 100 : (c.amountSantim ?? 0);
  return Math.max(0, Math.min(off, subtotalSantim - 100));
}

const usedBy = (
  shopId: ShopId,
  codeId: number | ReturnType<typeof sql>,
  buyerId?: number,
) => sql<number>`(select count(*)::int from ${orders} o
  where o.shop_id = ${shopId} and o.discount_id = ${codeId} and o.status <> 'cancelled'
  ${buyerId === undefined ? sql`` : sql`and o.buyer_id = ${buyerId}`})`;

/**
 * The code, if this buyer can use it on these items now. Inside an order (`lock`), the code's row
 * is held until the order is saved, so the last use can't be taken twice.
 */
export async function useDiscount(
  conn: Conn | Tx,
  shopId: ShopId,
  buyerId: number,
  raw: string,
  subtotalSantim: number,
  lock = false,
) {
  const code = cleanCode(raw);
  const gone = () =>
    new ApiError(422, "validation_failed", "This discount code doesn't work here.", {
      discountCode: "Unknown",
    });
  if (!CODE_RE.test(code)) throw gone();
  const query = conn
    .select()
    .from(discountCodes)
    .where(
      inShop(
        discountCodes.shopId,
        shopId,
        eq(discountCodes.code, code),
        eq(discountCodes.active, true),
        isNull(discountCodes.removedAt),
      ),
    );
  const [c] = await (lock ? query.for("update") : query);
  // On the order's own connection: asking for a second one while holding this could use up the pool.
  if (!c || !(await planAllowsTools(shopId, conn))) throw gone();
  if (c.followersOnly && !(await follows(conn, shopId, buyerId)))
    throw new ApiError(422, "validation_failed", "This discount code is for people who follow the shop.", {
      discountCode: "Follow",
    });
  if (c.endsAt && c.endsAt.getTime() <= Date.now())
    throw new ApiError(422, "validation_failed", "This discount code has ended.", { discountCode: "Ended" });
  if (subtotalSantim < c.minSantim)
    throw wrong(
      `This discount code is for orders of ${(c.minSantim / 100).toLocaleString("en-US")} ETB or more.`,
    );
  const [n] = await conn
    .select({ all: usedBy(shopId, c.id), mine: usedBy(shopId, c.id, buyerId) })
    .from(discountCodes)
    .where(eq(discountCodes.id, c.id));
  if (c.maxUses !== null && n!.all >= c.maxUses)
    throw new ApiError(422, "validation_failed", "This discount code was used up.", { discountCode: "Used" });
  if (c.oncePerBuyer && n!.mine > 0)
    throw new ApiError(422, "validation_failed", "You already used this discount code.", {
      discountCode: "Used",
    });
  return {
    id: c.id,
    code: c.code,
    percent: c.percent,
    amountSantim: c.amountSantim,
    minSantim: c.minSantim,
    discountSantim: discountOf(c, subtotalSantim),
  };
}

const follows = async (conn: Conn, shopId: ShopId, userId: number) => {
  const [f] = await conn
    .select({ id: shopFollows.id })
    .from(shopFollows)
    .where(inShop(shopFollows.shopId, shopId, eq(shopFollows.userId, userId)));
  return f !== undefined;
};

/** The gift a follower can still use: the newest working code for followers, or none. */
export async function followerGift(shopId: ShopId, userId: number) {
  const rows = await db
    .select()
    .from(discountCodes)
    .where(
      inShop(
        discountCodes.shopId,
        shopId,
        eq(discountCodes.followersOnly, true),
        eq(discountCodes.active, true),
        isNull(discountCodes.removedAt),
        or(isNull(discountCodes.endsAt), gt(discountCodes.endsAt, sql`now()`)),
        sql`(${discountCodes.maxUses} is null or ${usedBy(shopId, sql`"discount_codes"."id"`)} < ${discountCodes.maxUses})`,
        sql`(not ${discountCodes.oncePerBuyer} or ${usedBy(shopId, sql`"discount_codes"."id"`, userId)} = 0)`,
      ),
    )
    .orderBy(desc(discountCodes.id))
    .limit(1);
  const c = rows[0];
  if (!c || !(await planAllowsTools(shopId))) return null;
  return { code: c.code, percent: c.percent, amountSantim: c.amountSantim, minSantim: c.minSantim };
}

const GIFT_CODE = "^FOLLOW[0-9]{1,2}(X[0-9]+)?$";

/** The gift a "Follow us" post gives now, if any. */
export async function followGift(shopId: ShopId): Promise<{ code: string; percent: number } | null> {
  const [c] = await db
    .select({ code: discountCodes.code, percent: discountCodes.percent })
    .from(discountCodes)
    .where(
      inShop(
        discountCodes.shopId,
        shopId,
        eq(discountCodes.followersOnly, true),
        eq(discountCodes.active, true),
        isNull(discountCodes.removedAt),
        sql`${discountCodes.code} ~ ${GIFT_CODE}`,
      ),
    )
    .orderBy(desc(discountCodes.id))
    .limit(1);
  return c?.percent ? { code: c.code, percent: c.percent } : null;
}

/** The code behind "Follow us and get 10% off": made once, used again by the next post. */
export async function ensureFollowerCode(
  tx: Tx,
  shopId: ShopId,
  actorId: number,
  percent: number,
): Promise<number> {
  await needTools(shopId, tx);
  if (!Number.isInteger(percent) || percent < 1 || percent > 90)
    throw new ApiError(422, "validation_failed", "Choose 1 to 90 percent.", { giftPercent: "Invalid" });
  // One at a time per shop, so two posts at once don't both make it.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"yenestore:gift:" + shopId}))`);
  const mine = await tx
    .select()
    .from(discountCodes)
    .where(inShop(discountCodes.shopId, shopId, isNull(discountCodes.removedAt)));
  const same = mine.find(
    (c) =>
      c.followersOnly &&
      c.percent === percent &&
      c.minSantim === 0 &&
      c.maxUses === null &&
      c.endsAt === null &&
      c.oncePerBuyer,
  );
  // One gift at a time: an older one with another percent stops (the app says so first). Codes the
  // owner made for followers themselves are left alone.
  const stopped = await tx
    .update(discountCodes)
    .set({ active: false })
    .where(
      inShop(
        discountCodes.shopId,
        shopId,
        eq(discountCodes.followersOnly, true),
        eq(discountCodes.active, true),
        sql`${discountCodes.code} ~ ${GIFT_CODE}`,
        same ? ne(discountCodes.id, same.id) : undefined,
      ),
    )
    .returning({ id: discountCodes.id, code: discountCodes.code });
  for (const c of stopped)
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "discount.switch",
      target: `discount:${c.id}`,
      data: { code: c.code, active: false },
    });
  if (same) {
    await tx.update(discountCodes).set({ active: true }).where(eq(discountCodes.id, same.id));
    return same.id;
  }
  if (mine.length >= MAX_CODES)
    throw new ApiError(409, "conflict", "That's the most codes a shop can have. Remove an old one first.");
  const taken = new Set(mine.map((c) => c.code));
  let code = `FOLLOW${percent}`;
  for (let n = 2; taken.has(code); n++) code = `FOLLOW${percent}X${n}`;
  const [made] = await tx
    .insert(discountCodes)
    .values({ shopId, code, percent, followersOnly: true, oncePerBuyer: true, createdBy: actorId })
    .returning({ id: discountCodes.id });
  await tx.insert(auditLog).values({
    shopId,
    actorUserId: actorId,
    action: "discount.add",
    target: `discount:${made!.id}`,
    data: { code, percent, followersOnly: true },
  });
  return made!.id;
}

/** Whether a buyer could use any code here now, so checkout only then shows a place to type one. */
export async function hasDiscounts(shopId: ShopId): Promise<boolean> {
  const [any] = await db
    .select({ id: discountCodes.id })
    .from(discountCodes)
    .where(
      inShop(
        discountCodes.shopId,
        shopId,
        eq(discountCodes.active, true),
        isNull(discountCodes.removedAt),
        or(isNull(discountCodes.endsAt), gt(discountCodes.endsAt, sql`now()`)),
      ),
    )
    .limit(1);
  return any !== undefined && (await planAllowsTools(shopId));
}

// ── The owner's codes ───────────────────────────────────────

export async function listDiscounts(shopId: ShopId) {
  const rows = await db
    .select({
      id: discountCodes.id,
      code: discountCodes.code,
      percent: discountCodes.percent,
      amountSantim: discountCodes.amountSantim,
      minSantim: discountCodes.minSantim,
      endsAt: discountCodes.endsAt,
      maxUses: discountCodes.maxUses,
      oncePerBuyer: discountCodes.oncePerBuyer,
      followersOnly: discountCodes.followersOnly,
      active: discountCodes.active,
      uses: sql<number>`(select count(*)::int from ${orders} o
        where o.shop_id = "discount_codes"."shop_id" and o.discount_id = "discount_codes"."id"
          and o.status <> 'cancelled')`,
      givenSantim: sql<number>`(select coalesce(sum(o.discount_santim), 0) from ${orders} o
        where o.shop_id = "discount_codes"."shop_id" and o.discount_id = "discount_codes"."id"
          and o.status = 'delivered')`.mapWith(Number),
    })
    .from(discountCodes)
    .where(inShop(discountCodes.shopId, shopId, isNull(discountCodes.removedAt)))
    .orderBy(desc(discountCodes.id));
  const now = Date.now();
  return {
    tools: await planAllowsTools(shopId),
    codes: rows.map((c) => ({
      ...c,
      /** Working for buyers right now. */
      on: c.active && (!c.endsAt || c.endsAt.getTime() > now) && (c.maxUses === null || c.uses < c.maxUses),
    })),
  };
}

export interface CodeInput {
  code: string;
  percent: number | null;
  amountSantim: number | null;
  minSantim: number;
  endsAt: Date | null;
  maxUses: number | null;
  oncePerBuyer: boolean;
  followersOnly?: boolean;
}

async function needTools(shopId: ShopId, conn: Conn = db) {
  if (!(await planAllowsTools(shopId, conn)))
    throw new ApiError(409, "plan_limit", "Discount codes come with a bigger plan.");
}

export async function addDiscount(shopId: ShopId, actorId: number, raw: CodeInput) {
  await needTools(shopId);
  const code = cleanCode(raw.code);
  const bad = (field: string, message: string) =>
    new ApiError(422, "validation_failed", message, { [field]: message });
  if (!CODE_RE.test(code))
    throw new ApiError(422, "validation_failed", "A code is 3 to 16 English letters and numbers.", {
      code: "Invalid",
    });
  if ((raw.percent === null) === (raw.amountSantim === null))
    throw bad("percent", "Choose a percent or an amount.");
  if (raw.percent !== null && (raw.percent < 1 || raw.percent > 90))
    throw bad("percent", "Choose 1 to 90 percent.");
  if (raw.amountSantim !== null && raw.amountSantim % 100 !== 0)
    throw bad("amountSantim", "Type the amount in whole birr.");
  // A fixed amount off needs an order clearly bigger than it, or items would go for nothing.
  if (raw.amountSantim !== null && raw.minSantim < raw.amountSantim * 2)
    throw bad("minSantim", "The smallest order must be at least twice the discount.");
  if (raw.endsAt && raw.endsAt.getTime() <= Date.now()) throw bad("endsAt", "Choose a later day.");
  const [n] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(discountCodes)
    .where(inShop(discountCodes.shopId, shopId, isNull(discountCodes.removedAt)));
  if (n!.n >= MAX_CODES)
    throw new ApiError(409, "conflict", "That's the most codes a shop can have. Remove an old one first.");
  try {
    await db.transaction(async (tx) => {
      const [made] = await tx
        .insert(discountCodes)
        .values({ ...raw, code, shopId, createdBy: actorId })
        .returning({ id: discountCodes.id });
      await tx.insert(auditLog).values({
        shopId,
        actorUserId: actorId,
        action: "discount.add",
        target: `discount:${made!.id}`,
        data: { code, percent: raw.percent, amountSantim: raw.amountSantim },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err, "discount_codes_code_key"))
      throw new ApiError(409, "conflict", "You already have this code.", { code: "Used" });
    throw err;
  }
  return listDiscounts(shopId);
}

/** Switches a code on or off, or removes it. Orders keep what they were given. */
export async function changeDiscount(
  shopId: ShopId,
  actorId: number,
  id: number,
  change: { active: boolean } | "remove",
) {
  if (change !== "remove" && change.active) await needTools(shopId);
  await db.transaction(async (tx) => {
    const done = await tx
      .update(discountCodes)
      .set(change === "remove" ? { removedAt: sql`now()`, active: false } : { active: change.active })
      .where(
        and(
          inShop(discountCodes.shopId, shopId, eq(discountCodes.id, id)),
          isNull(discountCodes.removedAt),
          change === "remove" ? undefined : ne(discountCodes.active, change.active),
        ),
      )
      .returning({ id: discountCodes.id });
    if (!done.length) return;
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: change === "remove" ? "discount.remove" : "discount.switch",
      target: `discount:${id}`,
      data: change === "remove" ? {} : change,
    });
  });
  return listDiscounts(shopId);
}
