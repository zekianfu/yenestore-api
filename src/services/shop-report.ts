/**
 * The owner's summaries by the bot (each evening, and Monday morning), and the Excel file of their
 * money. Both are made from the same totals as the Money page, so the numbers always agree.
 */
import { desc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { moneyEntries, orders, outbox, shopMembers, shops, shopSaleItems, shopSales } from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both, dayBoth, etbBoth, type Both } from "../lib/say";
import { manageLink } from "../lib/start-param";
import { buildXlsx, excelDay, type Sheet } from "../lib/xlsx";
import { addisToday, parseRange, type ReportRange } from "./admin-reports";
import { creditBook, creditTotals } from "./credit";
import { runningLow } from "./manage-catalogue";
import { moneySettings, salesByDay, seesProfit, totals, type Category } from "./money";
import { queueMessage } from "./queue";
import { roleIn, shopById, type Shop } from "./shops";
import { isOn } from "./switches";

const ADDIS = 3 * 3600_000;
const EVENING_HOUR = 20;
const MORNING_HOUR = 8;
const back = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

const noon = (day: string) => new Date(`${day}T12:00:00+03:00`);

/** Shops where something was sold or spent in the range, still open for business. */
async function activeShops(r: ReportRange, key: SQL) {
  const start = sql`((${r.from}::date)::timestamp at time zone 'Africa/Addis_Ababa')`;
  const end = sql`((${r.to}::date + 1)::timestamp at time zone 'Africa/Addis_Ababa')`;
  const rows = await db.execute<{ id: number }>(sql`
    select s.id from ${shops} s
    where s.deleted_at is null and s.status <> 'closed'
      and (exists (select 1 from ${orders} o where o.shop_id = s.id and o.status = 'delivered'
                     and o.delivered_at >= ${start} and o.delivered_at < ${end})
        or exists (select 1 from ${shopSales} x where x.shop_id = s.id and x.day between ${r.from} and ${r.to} and x.voided_at is null)
        or exists (select 1 from ${moneyEntries} e where e.shop_id = s.id and e.day between ${r.from} and ${r.to} and e.voided_at is null))
      -- Not one already told (the same key the message is queued with).
      and exists (select 1 from ${shopMembers} m where m.shop_id = s.id and m.role = 'owner'
                    and not exists (select 1 from ${outbox} q where q.dedupe_key = ${key} || m.user_id))
    order by s.id limit 2000`);
  return rows.map((x) => trustedShopId(Number(x.id)));
}

const ownersOf = (shopId: ShopId) =>
  db
    .select({ userId: shopMembers.userId })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.role, "owner")));

type Buttons = NonNullable<Parameters<typeof queueMessage>[1]["buttons"]>;
const page = (shop: Shop, name: string) => `${manageLink(env.TELEGRAM_BOT_USERNAME, shop.code)}_${name}`;

const join = (lines: Array<Both | null>) => {
  const kept = lines.filter((l): l is Both => l !== null);
  return both(kept.map((l) => l.en).join("\n"), kept.map((l) => l.am).join("\n"));
};
const money = (en: string, am: string, santim: number) => {
  const m = etbBoth(santim);
  return both(`${en}: ${m.en}`, `${am}፦ ${m.am}`);
};
const noCost = (items: number) =>
  items > 0
    ? both(
        `(${items} sold without a cost filled in, so the real profit is lower)`,
        `(${items} ዕቃ ዋጋው ሳይገባ ተሽጧል፤ ትክክለኛው ትርፍ ከዚህ ያነሰ ነው)`,
      )
    : null;
const gap = both("", "");

async function evening(shopId: ShopId, day: string) {
  const shop = await shopById(shopId);
  if (!(await moneySettings(shopId)).eveningSummary) return 0;
  const [t, month, [riding], credit, low] = await Promise.all([
    totals(shopId, { from: day, to: day }),
    totals(shopId, { from: `${day.slice(0, 8)}01`, to: day }),
    db.execute<{ n: number; santim: string }>(sql`
      select count(*)::int as n, coalesce(sum(o.total_santim), 0) as santim from ${orders} o
      where o.shop_id = ${shopId} and o.status = 'out_for_delivery'`),
    creditTotals(shopId),
    runningLow(shop, shopId),
  ]);
  const d = dayBoth(noon(day));
  const text = join([
    both(`${shop.name}, ${d.en}`, `${shop.name}፣ ${d.am}`),
    gap,
    money("Sales", "ሽያጭ", t.salesSantim),
    both(
      `${t.orders} from Yene Store, ${t.shopSales} in the shop`,
      `${t.orders} ከየኔ ስቶር፣ ${t.shopSales} በሱቅ ውስጥ`,
    ),
    t.expensesSantim ? money("Expenses", "ወጪ", t.expensesSantim) : null,
    money("Profit today", "የዛሬ ትርፍ", t.profitSantim),
    noCost(t.itemsNoCost),
    riding!.n || credit.latePeople || low.length ? gap : null,
    riding!.n
      ? (() => {
          const m = etbBoth(Number(riding!.santim));
          return both(
            `On the way: ${riding!.n}, ${m.en} to collect`,
            `በመንገድ ላይ፦ ${riding!.n}፣ የሚሰበሰብ ${m.am}`,
          );
        })()
      : null,
    credit.latePeople
      ? (() => {
          const m = etbBoth(credit.lateSantim);
          return both(
            `Late to pay you back: ${credit.latePeople} (${m.en})`,
            `ሳይከፍሉ የዘገዩ፦ ${credit.latePeople} (${m.am})`,
          );
        })()
      : null,
    low.length ? both(`Running out: ${low.length}`, `እያለቁ ያሉ፦ ${low.length}`) : null,
    gap,
    money("Profit this month so far", "የዚህ ወር ትርፍ እስካሁን", month.profitSantim),
  ]);
  return tell(shop, shopId, `shop${shopId}:evening:${day}:`, text, [
    [{ text: both("Close the day", "ቀኑን ዝጋ"), url: page(shop, "day") }],
    [{ text: both("Message settings", "የመልእክት ቅንብር"), url: page(shop, "messages") }],
  ]);
}

async function weekly(shopId: ShopId, r: ReportRange) {
  const shop = await shopById(shopId);
  if (!(await moneySettings(shopId)).weeklySummary) return 0;
  const [t, before, [best]] = await Promise.all([
    totals(shopId, r),
    totals(shopId, { from: back(r.from, 7), to: back(r.to, 7) }),
    bestItem(shopId, r),
  ]);
  const from = dayBoth(noon(r.from));
  const to = dayBoth(noon(r.to));
  const change = before.salesSantim
    ? Math.round(((t.salesSantim - before.salesSantim) / before.salesSantim) * 100)
    : null;
  const text = join([
    both(`Last week at ${shop.name}`, `ያለፈው ሳምንት በ${shop.name}`),
    both(`${from.en} to ${to.en}`, `ከ${from.am} እስከ ${to.am}`),
    gap,
    money("Sales", "ሽያጭ", t.salesSantim),
    change === null || change === 0
      ? null
      : change > 0
        ? both(`${change}% more than the week before`, `ከቀደመው ሳምንት በ${change}% ይበልጣል`)
        : both(`${-change}% less than the week before`, `ከቀደመው ሳምንት በ${-change}% ያንሳል`),
    money("Expenses", "ወጪ", t.expensesSantim),
    money("Profit", "ትርፍ", t.profitSantim),
    noCost(t.itemsNoCost),
    best ? gap : null,
    best
      ? both(`Best seller: ${best.name} (${best.qty} sold)`, `በብዛት የተሸጠ፦ ${best.name} (${best.qty})`)
      : null,
  ]);
  return tell(shop, shopId, `shop${shopId}:week:${r.from}:`, text, [
    [{ text: both("Open the money page", "የገንዘብ ገጹን ክፈት"), url: page(shop, "money") }],
  ]);
}

async function tell(shop: Shop, shopId: ShopId, key: string, text: Both, buttons: Buttons) {
  const owners = await ownersOf(shopId);
  for (const o of owners)
    await queueMessage(db, {
      chatId: o.userId,
      text,
      dedupeKey: `${key}${o.userId}`,
      buttons,
    });
  return owners.length;
}

/** What sold most, from both orders and shop sales. */
export function bestItem(shopId: ShopId, r: ReportRange, limit = 1) {
  return db.execute<{ name: string; qty: number; santim: string }>(sql`
    select name, sum(qty)::int as qty, sum(santim) as santim from (
      select i.product_name as name, i.qty, i.line_total_santim as santim
        from ${orders} o join order_items i on i.shop_id = o.shop_id and i.order_id = o.id
        where o.shop_id = ${shopId} and o.status = 'delivered'
          and (o.delivered_at at time zone 'Africa/Addis_Ababa')::date between ${r.from} and ${r.to}
      union all
      select i.product_name, i.qty, i.line_total_santim
        from ${shopSales} s join ${shopSaleItems} i on i.shop_id = s.shop_id and i.sale_id = s.id
        where s.shop_id = ${shopId} and s.day between ${r.from} and ${r.to} and s.voided_at is null
    ) x group by name order by qty desc, name limit ${limit}`);
}

/**
 * Called every few minutes. From 20:00 (to midnight) each shop with something to tell gets its day;
 * on Monday from 08:00 (to noon) its week. The keys make each message go once, on any number of
 * server copies, and a server that was down at 20:00 still sends it a little later.
 */
export async function summarySweep(now = new Date(), stop: () => boolean = () => false) {
  const local = new Date(now.getTime() + ADDIS);
  const hour = local.getUTCHours();
  const today = addisToday(now);
  let sent = 0;
  if (hour >= EVENING_HOUR) {
    const r = { from: today, to: today };
    for (const id of await activeShops(r, sql`'shop' || s.id || ${`:evening:${today}:`}`)) {
      if (stop()) break;
      sent += await evening(id, today);
    }
  }
  if (local.getUTCDay() === 1 && hour >= MORNING_HOUR && hour < 12) {
    const r = { from: back(today, 7), to: back(today, 1) };
    for (const id of await activeShops(r, sql`'shop' || s.id || ${`:week:${r.from}:`}`)) {
      if (stop()) break;
      sent += await weekly(id, r);
    }
  }
  return sent;
}

// ── Excel ────────────────────────────────────────────────────

/** Puts the file in the bot's queue for this person's own chat. */
export async function queueShopReport(shopId: ShopId, userId: number, r: ReportRange) {
  if (!(await isOn("excel")))
    throw new ApiError(
      503,
      "feature_off",
      "Excel files are paused for now. The report on this page still works.",
    );
  const minute = Math.floor(Date.now() / 60_000);
  await db
    .insert(outbox)
    .values({
      chatId: userId,
      method: "sendReport",
      payload: { shopId, from: r.from, to: r.to, caption: `Money ${r.from} to ${r.to}` },
      dedupeKey: `shopreport:${shopId}:${userId}:${r.from}:${r.to}:${minute}`,
    })
    .onConflictDoNothing({ target: outbox.dedupeKey });
  return { queued: true };
}

const CATEGORY: Record<Category, string> = {
  rent: "Rent",
  salaries: "Salaries",
  riders: "Delivery riders",
  packaging: "Packaging",
  ads: "Ads",
  phone: "Phone and internet",
  tax: "Tax",
  other: "Other",
};
const PAID = { cash: "Cash", telebirr: "Telebirr", bank: "Bank" } as const;
const etb = (santim: number) => ({ v: santim / 100, k: "money" as const });
const FILE_ROWS = 20_000;

/**
 * Made when it is sent, for the person's role at that moment: someone taken off the team since
 * gets nothing (null), and so does a manager who may no longer see the profit.
 */
export async function shopReportFile(shopIdRaw: number, userId: number, from: string, to: string) {
  const shopId = trustedShopId(shopIdRaw);
  const role = await roleIn(userId, shopId);
  if (!role || !(await seesProfit(shopId, role))) return null;
  const r = parseRange(from, to);
  const shop = await shopById(shopId);
  const [t, days, best, sales, entries, credit] = await Promise.all([
    totals(shopId, r),
    salesByDay(shopId, r),
    bestItem(shopId, r, 500),
    db
      .select()
      .from(shopSales)
      .where(
        inShop(
          shopSales.shopId,
          shopId,
          sql`${shopSales.day} between ${r.from} and ${r.to}`,
          sql`${shopSales.voidedAt} is null`,
        ),
      )
      .orderBy(desc(shopSales.id))
      .limit(FILE_ROWS),
    db
      .select()
      .from(moneyEntries)
      .where(
        inShop(
          moneyEntries.shopId,
          shopId,
          sql`${moneyEntries.day} between ${r.from} and ${r.to}`,
          sql`${moneyEntries.voidedAt} is null`,
        ),
      )
      .orderBy(desc(moneyEntries.day), desc(moneyEntries.id))
      .limit(FILE_ROWS),
    creditBook(shopId),
  ]);
  const sheets: Sheet[] = [
    {
      name: "Summary",
      noHeader: true,
      columns: [
        { title: "", width: 42 },
        { title: "", width: 20 },
      ],
      rows: [
        [{ v: shop.name, k: "title" }],
        ["From", { v: excelDay(r.from), k: "date" }],
        ["To", { v: excelDay(r.to), k: "date" }],
        [],
        [{ v: "Money in (ETB)", k: "bold" }],
        ["Yene Store orders delivered", etb(t.ordersSantim)],
        ["Sold in the shop", etb(t.shopSalesSantim)],
        ["Sales", etb(t.salesSantim)],
        [],
        [{ v: "Money out (ETB)", k: "bold" }],
        ["What the sold items cost", etb(t.costSantim)],
        ...t.byCategory.map((c) => [CATEGORY[c.category], etb(c.santim)]),
        ["All expenses", etb(t.expensesSantim)],
        [],
        ["Profit", etb(t.profitSantim)],
        ...(t.itemsNoCost
          ? [[`${t.itemsNoCost} items were sold without a cost filled in, so the real profit is lower.`]]
          : []),
        [],
        ["Goods bought to sell (counted as cost when sold)", etb(t.stockBoughtSantim)],
        ["Owed to the shop today", etb(credit.owedSantim)],
        [],
        ["Delivered orders count on the day they were delivered. Days are Addis Ababa days."],
      ],
    },
    {
      name: "By day",
      columns: [
        { title: "Day", width: 14, kind: "date" },
        { title: "Sales (ETB)", width: 16, kind: "money" },
      ],
      rows: days.map((d) => [excelDay(d.day), d.santim / 100]),
    },
    {
      name: "Items sold",
      columns: [
        { title: "Item", width: 40 },
        { title: "Sold", width: 10, kind: "int" },
        { title: "Sales (ETB)", width: 16, kind: "money" },
      ],
      rows: best.map((b) => [b.name, Number(b.qty), Number(b.santim) / 100]),
    },
    {
      name: "Shop sales",
      columns: [
        { title: "Day", width: 14, kind: "date" },
        { title: "Total (ETB)", width: 14, kind: "money" },
        { title: "Discount", width: 12, kind: "money" },
        { title: "Cash", width: 12, kind: "money" },
        { title: "Telebirr", width: 12, kind: "money" },
        { title: "On credit", width: 12, kind: "money" },
      ],
      rows: sales.map((s) => [
        excelDay(s.day),
        s.totalSantim / 100,
        s.discountSantim / 100,
        s.cashSantim / 100,
        s.telebirrSantim / 100,
        s.creditSantim / 100,
      ]),
    },
    {
      name: "Expenses and stock",
      columns: [
        { title: "Day", width: 14, kind: "date" },
        { title: "What", width: 22 },
        { title: "Amount (ETB)", width: 16, kind: "money" },
        { title: "Paid with", width: 12 },
        { title: "Note", width: 40 },
      ],
      rows: entries.map((e) => [
        excelDay(e.day),
        e.kind === "expense" ? CATEGORY[e.category!] : e.kind === "stock" ? "Bought stock" : "Sale",
        e.amountSantim / 100,
        PAID[e.paidWith],
        e.note ?? "",
      ]),
    },
    {
      name: "Credit book",
      columns: [
        { title: "Name", width: 28 },
        { title: "Phone", width: 18 },
        { title: "Owes (ETB)", width: 14, kind: "money" },
        { title: "Late (ETB)", width: 14, kind: "money" },
      ],
      rows: credit.people
        .filter((p) => p.owesSantim > 0)
        .map((p) => [p.name, p.phone ?? "", p.owesSantim / 100, p.lateSantim / 100]),
    },
  ];
  const a = dayBoth(noon(r.from));
  const b = dayBoth(noon(r.to));
  return {
    data: await buildXlsx(sheets),
    fileName: `${shop.code}-${r.from}-${r.to}.xlsx`,
    caption: both(`${shop.name}: ${a.en} to ${b.en}`, `${shop.name}፦ ከ${a.am} እስከ ${b.am}`),
  };
}
