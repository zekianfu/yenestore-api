/**
 * Selling in the shop itself: takes the items out of the same stock buyers order from, so nothing
 * is sold twice. And closing the day: the cash counted against what should be in the drawer.
 */
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { db, type Tx } from "../db";
import {
  auditLog,
  creditMoves,
  creditPeople,
  dayClosings,
  moneyEntries,
  orders,
  products,
  shopSaleItems,
  shopSales,
  users,
  variants,
  variantStock,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { normalizeEtPhone } from "../lib/text";
import { env } from "../env";
import { manageLink } from "../lib/start-param";
import { addisToday } from "./admin-reports";
import { cleanName, personFor, voidGiven, type PersonRef } from "./credit";
import { kindOf } from "./kinds";
import { moneySettings } from "./money";
import { lowItems, type LowLine } from "./orders";
import { queueMessage } from "./queue";
import { defaultBranchId, stockRecipients, type Role, type Shop } from "./shops";
import { isOn } from "./switches";

const bad = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

export interface SaleInput {
  clientKey: string;
  items: Array<{ variantId: number; qty: number }>;
  discountSantim: number;
  /** The total the seller saw; a price changed meanwhile is refused, not charged silently. */
  totalSantim: number;
  cashSantim: number;
  telebirrSantim: number;
  creditSantim: number;
  person?: PersonRef | null;
  dueDay?: string | null;
}

/** Whether the saved sale's credit stands on the person named now. */
async function samePerson(conn: Tx | typeof db, shopId: ShopId, saleId: number, ref?: PersonRef | null) {
  const [p] = await conn
    .select({ id: creditPeople.id, name: creditPeople.name, phone: creditPeople.phone })
    .from(creditMoves)
    .innerJoin(
      creditPeople,
      and(eq(creditPeople.shopId, creditMoves.shopId), eq(creditPeople.id, creditMoves.personId)),
    )
    .where(inShop(creditMoves.shopId, shopId, eq(creditMoves.saleId, saleId)))
    .limit(1);
  if (!p || !ref) return !p;
  if ("id" in ref) return p.id === ref.id;
  const phone = ref.phone?.trim();
  return phone ? p.phone === normalizeEtPhone(phone) : p.name === cleanName(ref.name);
}

export async function sell(shop: Shop, shopId: ShopId, actorId: number, input: SaleInput) {
  // The same item tapped twice is one line.
  const wanted = new Map<number, number>();
  for (const i of input.items) wanted.set(i.variantId, (wanted.get(i.variantId) ?? 0) + i.qty);
  const counted = (await kindOf(shop.type)).mode !== "ask";
  /** This sale, when it was saved before. Changed since then, it is not the same sale any more. */
  const already = async (conn: Tx | typeof db) => {
    const [s] = await conn
      .select()
      .from(shopSales)
      .where(inShop(shopSales.shopId, shopId, eq(shopSales.clientKey, input.clientKey)));
    if (!s) return null;
    if (
      s.totalSantim !== input.totalSantim ||
      s.cashSantim !== input.cashSantim ||
      s.telebirrSantim !== input.telebirrSantim ||
      s.creditSantim !== input.creditSantim ||
      (s.creditSantim > 0 && !(await samePerson(conn, shopId, s.id, input.person)))
    )
      throw new ApiError(
        409,
        "conflict",
        "This sale was already saved as it was before. To change it, take it back in Money and sell again.",
      );
    return { id: s.id };
  };
  const done = await already(db);
  if (done) return done;

  return db.transaction(async (tx) => {
    // Pressing Save twice: the second waits here, then finds the first.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`yenestore:sale:${shopId}:${input.clientKey}`}))`,
    );
    const again = await already(tx);
    if (again) return again;

    const branchId = await defaultBranchId(shopId, tx);
    const lines: Array<Omit<typeof shopSaleItems.$inferInsert, "saleId">> = [];
    const low: LowLine[] = [];
    // Stock rows in variant-id order, the same order orders lock them in, so they can't deadlock.
    for (const [variantId, qty] of [...wanted].sort((a, b) => a[0] - b[0])) {
      if (qty > 1000) throw bad("items", "At most 1,000 of one item in a sale.");
      const [v] = await tx
        .select({
          price: variants.priceSantim,
          cost: variants.costSantim,
          options: variants.options,
          name: products.name,
        })
        .from(variants)
        .innerJoin(products, and(eq(products.shopId, variants.shopId), eq(products.id, variants.productId)))
        .where(
          inShop(
            variants.shopId,
            shopId,
            eq(variants.id, variantId),
            eq(variants.active, true),
            isNull(products.deletedAt),
          ),
        );
      if (!v) throw new ApiError(409, "conflict", "One of these items is no longer in your shop.");
      if (counted) {
        const [left] = await tx
          .update(variantStock)
          .set({ onHand: sql`${variantStock.onHand} - ${qty}`, updatedAt: sql`now()` })
          .where(
            inShop(
              variantStock.shopId,
              shopId,
              eq(variantStock.variantId, variantId),
              eq(variantStock.branchId, branchId),
              sql`${variantStock.onHand} - ${variantStock.held} >= ${qty}`,
            ),
          )
          .returning({ onHand: variantStock.onHand, held: variantStock.held });
        if (!left)
          throw new ApiError(
            409,
            "out_of_stock",
            "Not that many left. Some may be held for a new order. Check the stock.",
            { variantId },
          );
        if (left.onHand === 0 || (left.onHand <= shop.lowStockAt && left.onHand + qty > shop.lowStockAt))
          low.push({ variantId, left: left.onHand, held: left.held });
      }
      lines.push({
        shopId,
        variantId,
        productName: v.name,
        options: v.options,
        unitPriceSantim: v.price,
        unitCostSantim: v.cost,
        qty,
        lineTotalSantim: v.price * qty,
      });
    }
    const subtotal = lines.reduce((a, l) => a + l.lineTotalSantim, 0);
    const total = subtotal - input.discountSantim;
    if (total <= 0) throw bad("discountSantim", "The discount is more than the sale.");
    if (total !== input.totalSantim)
      throw new ApiError(409, "price_changed", "A price changed just now. Check the total and save again.");
    if (input.cashSantim + input.telebirrSantim + input.creditSantim !== total)
      throw bad("totalSantim", "What was paid doesn't add up to the total.");
    const onCredit = input.creditSantim > 0;
    if (onCredit && !input.person) throw bad("person", "Choose who is buying on credit.");
    const personId = onCredit ? await personFor(tx, shopId, actorId, input.person!) : null;
    const today = addisToday();
    const [sale] = await tx
      .insert(shopSales)
      .values({
        shopId,
        branchId,
        day: today,
        subtotalSantim: subtotal,
        discountSantim: input.discountSantim,
        totalSantim: total,
        cashSantim: input.cashSantim,
        telebirrSantim: input.telebirrSantim,
        creditSantim: input.creditSantim,
        personId,
        clientKey: input.clientKey,
        soldBy: actorId,
      })
      .returning({ id: shopSales.id });
    await tx.insert(shopSaleItems).values(lines.map((l) => ({ ...l, saleId: sale!.id })));
    if (personId !== null)
      await tx.insert(creditMoves).values({
        shopId,
        personId,
        kind: "given",
        amountSantim: input.creditSantim,
        day: today,
        dueDay: input.dueDay ?? null,
        saleId: sale!.id,
        createdBy: actorId,
      });
    if (low.length && (await isOn("order_alerts", tx)) && (await moneySettings(shopId, tx)).lowStockAlerts)
      await tellLow(tx, shop, shopId, sale!.id, low);
    return sale!;
  });
}

async function tellLow(tx: Tx, shop: Shop, shopId: ShopId, saleId: number, low: LowLine[]) {
  const items = (await lowItems(tx, shopId, low)).slice(0, 15);
  if (!items.length) return;
  const line = (i: (typeof items)[number], left: string) => `${[i.name, ...i.options].join(" · ")}: ${left}`;
  const out = items.every((i) => i.left <= 0);
  for (const chatId of await stockRecipients(shopId, tx))
    await queueMessage(tx, {
      chatId,
      dedupeKey: `sale${saleId}:staff:${chatId}:low`,
      text: both(
        `${out ? "Sold out" : "Running low"} at ${shop.name}\n\n` +
          items.map((i) => line(i, i.left <= 0 ? "sold out" : `${i.left} in stock`)).join("\n") +
          `\n\nCounted after a sale in the shop.`,
        `${out ? "አልቋል" : "እያለቀ ነው"}፦ ${shop.name}\n\n` +
          items.map((i) => line(i, i.left <= 0 ? "አልቋል" : `${i.left} ቀርቷል`)).join("\n") +
          `\n\nበሱቅ ውስጥ ከተደረገ ሽያጭ በኋላ የተቆጠረ።`,
      ),
      buttons: [
        [{ text: both("Open shop", "ሱቁን ክፈት"), url: manageLink(env.TELEGRAM_BOT_USERNAME, shop.code) }],
      ],
    });
}

export async function saleDetail(shopId: ShopId, id: number) {
  const [s] = await db
    .select({ sale: shopSales, first: users.firstName, last: users.lastName })
    .from(shopSales)
    .leftJoin(users, eq(users.id, shopSales.soldBy))
    .where(inShop(shopSales.shopId, shopId, eq(shopSales.id, id)));
  if (!s) throw new ApiError(404, "not_found", "Sale not found.");
  const items = await db
    .select({
      name: shopSaleItems.productName,
      options: shopSaleItems.options,
      qty: shopSaleItems.qty,
      lineTotalSantim: shopSaleItems.lineTotalSantim,
    })
    .from(shopSaleItems)
    .where(inShop(shopSaleItems.shopId, shopId, eq(shopSaleItems.saleId, id)))
    .orderBy(shopSaleItems.id);
  const { clientKey: _k, shopId: _s, branchId: _b, ...sale } = s.sale;
  return { ...sale, soldByName: [s.first, s.last].filter(Boolean).join(" ") || null, items };
}

/** Takes a sale back: the items return to stock and credit given with it is removed. */
export async function voidSale(shop: Shop, shopId: ShopId, actorId: number, role: Role, id: number) {
  const counted = (await kindOf(shop.type)).mode !== "ask";
  await db.transaction(async (tx) => {
    const [s] = await tx
      .select()
      .from(shopSales)
      .where(inShop(shopSales.shopId, shopId, eq(shopSales.id, id)))
      .for("update");
    if (!s) throw new ApiError(404, "not_found", "Sale not found.");
    if (s.voidedAt) throw new ApiError(409, "conflict", "This sale was already taken back.");
    if (role === "staff" && (s.soldBy !== actorId || s.day !== addisToday()))
      throw new ApiError(403, "forbidden", "Only the owner or a manager can take this sale back.");
    const [m] = await tx
      .select()
      .from(creditMoves)
      .where(inShop(creditMoves.shopId, shopId, eq(creditMoves.saleId, id), isNull(creditMoves.voidedAt)));
    // Stock first, then the person: the same order a sale takes them in.
    if (counted) {
      const lines = await tx
        .select({ variantId: shopSaleItems.variantId, qty: shopSaleItems.qty })
        .from(shopSaleItems)
        .where(inShop(shopSaleItems.shopId, shopId, eq(shopSaleItems.saleId, id)))
        .orderBy(shopSaleItems.variantId);
      for (const l of lines)
        await tx
          .update(variantStock)
          .set({ onHand: sql`${variantStock.onHand} + ${l.qty}`, updatedAt: sql`now()` })
          .where(
            inShop(
              variantStock.shopId,
              shopId,
              eq(variantStock.variantId, l.variantId),
              eq(variantStock.branchId, s.branchId),
            ),
          );
    }
    if (m) {
      await personFor(tx, shopId, actorId, { id: m.personId });
      await voidGiven(tx, shopId, actorId, m);
    }
    await tx
      .update(shopSales)
      .set({ voidedAt: sql`now()`, voidedBy: actorId })
      .where(eq(shopSales.id, id));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.sale_void",
      target: `sale:${id}`,
      data: { totalSantim: s.totalSantim },
    });
  });
}

// ── Close the day ────────────────────────────────────────────

/**
 * Cash that went in and out of the drawer since the last closing (or since this morning, the first
 * time), so a day nobody closed is counted with the next one. Something taken back after it was
 * counted comes off again.
 */
async function drawer(tx: Tx | typeof db, shopId: ShopId, today: string) {
  const [last] = await tx
    .select({ day: dayClosings.day, at: dayClosings.closedAt, counted: dayClosings.countedSantim })
    .from(dayClosings)
    .where(inShop(dayClosings.shopId, shopId, lt(dayClosings.day, today)))
    .orderBy(desc(dayClosings.day))
    .limit(1);
  const since = last?.at ?? new Date(`${today}T00:00:00+03:00`);
  const from = sql`${since.toISOString()}::timestamptz`;
  /** +amount when made since then, −amount when made before but taken back since. */
  const moved = (amount: ReturnType<typeof sql>) => sql`coalesce(sum(case
      when created_at >= ${from} and voided_at is null then ${amount}
      when created_at < ${from} and voided_at >= ${from} then -(${amount}) else 0 end), 0)`;
  const touched = sql`(created_at >= ${from} or voided_at >= ${from})`;
  const [[o], [s], [c], [e]] = await Promise.all([
    tx.execute<{ v: string }>(sql`
      select coalesce(sum(total_santim), 0) as v from ${orders}
      where shop_id = ${shopId} and status = 'delivered' and delivered_at >= ${from}`),
    tx.execute<{ v: string }>(sql`
      select ${moved(sql`cash_santim`)} as v from ${shopSales} where shop_id = ${shopId} and ${touched}`),
    tx.execute<{ v: string }>(sql`
      select ${moved(sql`amount_santim`)} as v from ${creditMoves}
      where shop_id = ${shopId} and kind = 'paid' and paid_with = 'cash' and ${touched}`),
    tx.execute<{ plain: string; paid: string }>(sql`
      select ${moved(sql`case when kind = 'sale' then amount_santim else 0 end`)} as plain,
             ${moved(sql`case when kind <> 'sale' then amount_santim else 0 end`)} as paid
      from ${moneyEntries} e where shop_id = ${shopId} and paid_with = 'cash' and ${touched}
        -- Written in late, for a day that was already counted: that cash was gone at that count.
        and day >= ${last ? sql`'-infinity'::date` : sql`${today}::date`}
        and not exists (select 1 from ${dayClosings} c
          where c.shop_id = e.shop_id and c.closed_at <= e.created_at and (c.day > e.day
            or (c.day = e.day and (e.created_at at time zone 'Africa/Addis_Ababa')::date > e.day)))`),
  ]);
  return {
    since,
    lastDay: last?.day ?? null,
    openingSantim: last?.counted ?? 0,
    cashOrdersSantim: Number(o!.v),
    cashSalesSantim: Number(s!.v) + Number(e!.plain),
    cashCreditSantim: Number(c!.v),
    paidOutSantim: Number(e!.paid),
  };
}

const LIST = 30;
export async function dayPage(shopId: ShopId) {
  const today = addisToday();
  const [now, earlier] = await Promise.all([
    drawer(db, shopId, today),
    db
      .select({ c: dayClosings, first: users.firstName })
      .from(dayClosings)
      .leftJoin(users, eq(users.id, dayClosings.closedBy))
      .where(inShop(dayClosings.shopId, shopId))
      .orderBy(desc(dayClosings.day))
      .limit(LIST),
  ]);
  const closings = earlier.map(({ c, first }) => ({
    day: c.day,
    openingSantim: c.openingSantim,
    expectedSantim: c.expectedSantim,
    countedSantim: c.countedSantim,
    diffSantim: c.countedSantim - c.expectedSantim,
    note: c.note,
    closedByName: first,
    closedAt: c.closedAt,
  }));
  return {
    today,
    now,
    closed: closings.find((c) => c.day === today) ?? null,
    earlier: closings.filter((c) => c.day !== today),
  };
}

/** Closes today. Closing it again the same day replaces the first count. */
export async function closeDay(
  shopId: ShopId,
  actorId: number,
  input: { openingSantim: number; countedSantim: number; expectedSantim: number; note?: string | null },
) {
  const today = addisToday();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yenestore:day:${shopId}`}))`);
    const d = await drawer(tx, shopId, today);
    const expected =
      input.openingSantim + d.cashOrdersSantim + d.cashSalesSantim + d.cashCreditSantim - d.paidOutSantim;
    // A sale or an order came in after the page was opened: show the new number before saving.
    if (expected !== input.expectedSantim)
      throw new ApiError(409, "conflict", "Something was sold or paid just now. Check the new amount.");
    const values = {
      since: d.since,
      openingSantim: input.openingSantim,
      cashOrdersSantim: d.cashOrdersSantim,
      cashSalesSantim: d.cashSalesSantim,
      cashCreditSantim: d.cashCreditSantim,
      paidOutSantim: d.paidOutSantim,
      expectedSantim: expected,
      countedSantim: input.countedSantim,
      note: input.note?.trim().slice(0, 200) || null,
      closedBy: actorId,
      closedAt: new Date(),
    };
    await tx
      .insert(dayClosings)
      .values({ shopId, day: today, ...values })
      .onConflictDoUpdate({ target: [dayClosings.shopId, dayClosings.day], set: values });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.day_close",
      target: today,
      data: { expectedSantim: expected, countedSantim: input.countedSantim },
    });
  });
  return dayPage(shopId);
}
