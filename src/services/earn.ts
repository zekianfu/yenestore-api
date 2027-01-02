/**
 * Share and earn (pictures: 4-earn.png). A shop gives a part of the price to whoever shared the item
 * that was bought. The person gets their own link; an order within 7 days of the last tap on such a
 * link keeps who shared it and how much they earn, fixed when the order is placed.
 *
 * It is owed 7 days after delivery. The shop pays the person itself by Telebirr and says so here;
 * the person answers "I got it". Yene Store never holds this money. What an earning is worth now
 * (on the way, owed, paid) is always read from the order and the answers, never stored twice.
 */
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  earnItems,
  earnings,
  earnLinks,
  earnPayouts,
  earnPeople,
  earnSettings,
  earnVisits,
  productPhotos,
  products,
  shopMembers,
  shops,
  users,
  variants,
} from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { env, shortLinkBase } from "../env";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/ids";
import { log } from "../lib/logger";
import { formatEtb } from "../lib/money";
import { both, dayBoth, etbAm } from "../lib/say";
import { earningsLink, manageEarnLink, productLink, sharedLink, shortProductLink } from "../lib/start-param";
import { normalizeEtPhone } from "../lib/text";
import {
  bannedAccounts,
  banOf,
  onBan,
  requireNotBanned,
  requireShopNotBanned,
  shopBanOf,
  addFlag,
} from "./bans";
import { checkers, ownersOf, planAllows } from "./billing";
import { kindOf } from "./kinds";
import { queueMessage } from "./queue";
import { shortName, worksAt } from "./reviews";
import { prepareShare } from "./share";
import type { Shop } from "./shops";
import { mediaUrl, paperExists, receiptBelongsTo } from "./storage";
import { isOn, requireOn } from "./switches";
import type { User } from "./users";

/** An earning is owed this many days after delivery; the shop then has this many to pay. */
export const OWED_AFTER_DAYS = 7;
export const PAY_WITHIN_DAYS = 14;
/** A tap on a shared link counts for an order this many days. */
const VISIT_DAYS = 7;
/** An answered problem holds the money this long; then it counts as settled. */
const QUIET_DAYS = 7;

const later = (at: Date, days: number) => new Date(at.getTime() + days * 86_400_000);
const invalid = (message: string, field: string) =>
  new ApiError(422, "validation_failed", message, { [field]: "Invalid" });
// "products.id" in words: in a select from one table Drizzle writes only "id", which would be the
// photo's own.
const photoOf = sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
  where ${productPhotos.productId} = products.id order by ${productPhotos.sort} limit 1)`;

// ── What an earning is worth now ─────────────────────────────

type State = "gone" | "paid" | "said" | "on_way" | "check" | "wait" | "due";

/**
 * gone: cancelled, or nothing is owed any more. paid: the person has it. said: the shop says it paid.
 * on_way: not delivered yet. check: the team is looking at something that seems wrong. wait: the 7
 * days after delivery aren't over. due: the shop owes it. Nothing is owed on an order the shop gave
 * the money back for, and nothing is due while the buyer's problem with it is open. A buyer who says
 * nothing for `QUIET_DAYS` after the shop's answer is taken to agree with it.
 */
const states = (where: SQL) => sql`
  select x.*, case
    when x.voided_at is not null or x.status = 'cancelled' then 'gone'
    when x.got_at is not null then 'paid'
    when x.payout_id is not null then 'said'
    when x.done_at is null then 'on_way'
    when x.refunded then 'gone'
    when x.flagged then 'check'
    when x.ready_at > now() then 'wait'
    else 'due' end as state
  from (
    select e.id, e.user_id, e.shop_id, e.product_id, e.order_id, e.amount_santim, e.payout_id, e.voided_at,
      e.created_at, o.status, p.got_at, coalesce(o.delivered_at, o.buyer_received_at) as done_at,
      greatest(coalesce(o.delivered_at, o.buyer_received_at) + make_interval(days => ${OWED_AFTER_DAYS}),
        f.decided, op.closed_at,
        case when op.status = 'answered' then op.answered_at + make_interval(days => ${QUIET_DAYS}) end) as ready_at,
      coalesce(f.open, false) or coalesce(op.status in ('open', 'team'), false)
        or coalesce(op.status = 'answered' and op.answered_at > now() - make_interval(days => ${QUIET_DAYS}), false)
        as flagged,
      coalesce(op.status in ('solved', 'closed', 'answered') and coalesce(op.money_back, op.answer = 'refund')
        and (op.status <> 'answered' or op.answered_at <= now() - make_interval(days => ${QUIET_DAYS})), false)
        as refunded
    from earnings e
    join orders o on o.id = e.order_id
    left join earn_payouts p on p.id = e.payout_id
    left join order_problems op on op.order_id = e.order_id
    left join lateral (
      select bool_or(c.status = 'open') as open, max(c.decided_at) as decided from cheat_flags c
      where c.area = 'earn' and (c.about = 'earning:' || e.id or (c.kind = 'link_ring' and c.user_id = e.user_id))
    ) f on true
    where ${where}
  ) x`;

// ── The shop's page ──────────────────────────────────────────

/** Nothing is owed here for longer than the shop has to pay. */
const overdueShops = sql`select distinct s.shop_id from (${states(
  sql`e.payout_id is null and e.voided_at is null`,
)}) s where s.state = 'due' and s.ready_at < now() - make_interval(days => ${PAY_WITHIN_DAYS})`;

export async function manageEarn(shop: Shop, shopId: ShopId, profit: boolean) {
  const [[set], chosen, owed, said, [month], [example]] = await Promise.all([
    db.select().from(earnSettings).where(eq(earnSettings.shopId, shopId)),
    db
      .select({ publicId: products.publicId, name: products.name, photo: photoOf })
      .from(earnItems)
      .innerJoin(products, and(eq(products.shopId, earnItems.shopId), eq(products.id, earnItems.productId)))
      .where(inShop(earnItems.shopId, shopId, isNull(products.deletedAt)))
      .orderBy(asc(products.name)),
    db.execute<{
      ref: number;
      user_id: string;
      first_name: string;
      last_name: string | null;
      n: number;
      amount: string;
      since: Date | string;
    }>(sql`
      select min(s.id) as ref, s.user_id, u.first_name, u.last_name, count(distinct s.order_id)::int as n,
        sum(s.amount_santim) as amount, min(s.ready_at) as since
      from (${states(sql`e.shop_id = ${shopId}`)}) s join users u on u.id = s.user_id
      where s.state = 'due' group by s.user_id, u.first_name, u.last_name order by min(s.ready_at)`),
    db
      .select({
        id: earnPayouts.id,
        amountSantim: earnPayouts.amountSantim,
        saidAt: earnPayouts.saidAt,
        gotAt: earnPayouts.gotAt,
        deniedAt: earnPayouts.deniedAt,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(earnPayouts)
      .innerJoin(users, eq(users.id, earnPayouts.userId))
      .where(inShop(earnPayouts.shopId, shopId))
      .orderBy(desc(earnPayouts.id))
      .limit(20),
    db.execute<{ orders: number; people: number }>(sql`
      select (select count(distinct s.order_id) from (${states(sql`e.shop_id = ${shopId} and e.created_at >=
          date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'`)}) s
          where s.state <> 'gone')::int as orders,
        (select count(distinct l.user_id) from earn_links l where l.shop_id = ${shopId})::int as people`),
    // The newest item it covers, to show what the percent means.
    db
      .select({
        id: products.id,
        name: products.name,
        priceFrom: sql<number>`min(${variants.priceSantim})`.mapWith(Number),
        cost: sql<
          number | null
        >`(array_agg(${variants.costSantim} order by ${variants.priceSantim}, ${variants.id}))[1]`.mapWith(
          (v) => (v === null ? null : Number(v)),
        ),
      })
      .from(products)
      .innerJoin(
        variants,
        and(
          eq(variants.shopId, products.shopId),
          eq(variants.productId, products.id),
          eq(variants.active, true),
        ),
      )
      .where(inShop(products.shopId, shopId, eq(products.status, "active")))
      .groupBy(products.id)
      .orderBy(desc(products.id))
      .limit(1),
  ]);
  const toPay = owed.map((r) => ({
    ref: Number(r.ref),
    name: shortName(r.first_name, r.last_name),
    orders: r.n,
    amountSantim: Number(r.amount),
    payBy: later(new Date(r.since), PAY_WITHIN_DAYS).toISOString(),
  }));
  return {
    now: new Date().toISOString(),
    on: await isOn("share_earn"),
    allowed: await planAllows(shopId, "earn"),
    takesOrders: (await kindOf(shop.type)).mode !== "ask",
    active: set?.active ?? false,
    percent: set?.percent ?? 5,
    everything: set?.everything ?? true,
    items: chosen.map((c) => ({ ...c, photo: mediaUrl(c.photo) })),
    stoppedAt: set?.stoppedAt?.toISOString() ?? null,
    payWithinDays: PAY_WITHIN_DAYS,
    example: example
      ? { name: example.name, priceSantim: example.priceFrom, costSantim: profit ? example.cost : null }
      : null,
    toPay,
    payouts: said.map(({ firstName, lastName, saidAt, gotAt, deniedAt, ...p }) => ({
      ...p,
      name: shortName(firstName, lastName),
      saidAt: saidAt.toISOString(),
      answer: gotAt ? ("got" as const) : deniedAt ? ("no" as const) : null,
    })),
    month: {
      orders: month!.orders,
      people: month!.people,
      toPaySantim: toPay.reduce((n, p) => n + p.amountSantim, 0),
    },
  };
}

export interface EarnInput {
  active: boolean;
  percent: number;
  everything: boolean;
  /** Product codes, when not everything. */
  items: string[];
}

export async function saveEarn(shop: Shop, shopId: ShopId, actorId: number, input: EarnInput) {
  if (input.percent < 1 || input.percent > 50) throw invalid("Use a number from 1 to 50.", "percent");
  await db.transaction(async (tx) => {
    const [old] = await tx.select().from(earnSettings).where(eq(earnSettings.shopId, shopId)).for("update");
    // Turning it on needs the switch and the plan; changing it while it is on, or turning it off, never does.
    if (input.active && !old?.active) {
      await requireOn("share_earn", tx);
      if (!(await planAllows(shopId, "earn", tx)))
        throw new ApiError(409, "plan_limit", "Share and earn comes with a bigger plan.");
      if ((await kindOf(shop.type, tx)).mode === "ask")
        throw new ApiError(409, "conflict", "This shop takes requests, not orders.");
      await requireShopNotBanned(shopId, "earn", tx);
    }
    const codes = [...new Set(input.items)];
    const rows = codes.length
      ? await tx
          .select({ id: products.id })
          .from(products)
          .where(
            inShop(products.shopId, shopId, inArray(products.publicId, codes), isNull(products.deletedAt)),
          )
      : [];
    if (input.active && !input.everything && rows.length === 0)
      throw invalid("Choose at least one item.", "items");
    const values = { active: input.active, percent: input.percent, everything: input.everything };
    await tx
      .insert(earnSettings)
      .values({ shopId, ...values })
      .onConflictDoUpdate({ target: earnSettings.shopId, set: { ...values, updatedAt: sql`now()` } });
    await tx.delete(earnItems).where(inShop(earnItems.shopId, shopId));
    if (rows.length) await tx.insert(earnItems).values(rows.map((r) => ({ shopId, productId: r.id })));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "earn.settings",
      data: { ...values, items: rows.length },
    });
  });
}

/** One person to pay. `ref` is one of their earnings here, so no account number is shown. */
async function payee(conn: Conn, shopId: ShopId, ref: number) {
  const [who] = await conn
    .select({ userId: earnings.userId, firstName: users.firstName, lastName: users.lastName })
    .from(earnings)
    .innerJoin(users, eq(users.id, earnings.userId))
    .where(inShop(earnings.shopId, shopId, eq(earnings.id, ref)));
  if (!who) throw new ApiError(404, "not_found", "This person wasn't found.");
  return who;
}
const dueFor = (shopId: ShopId, userId: number) =>
  sql`${states(sql`e.shop_id = ${shopId} and e.user_id = ${userId} and e.payout_id is null and e.voided_at is null`)}`;

export async function payPage(shopId: ShopId, ref: number) {
  const who = await payee(db, shopId, ref);
  const rows = await db.execute<{ name: string; orders: number; amount: string; since: Date | string }>(sql`
    select p.name, count(distinct s.order_id)::int as orders, sum(s.amount_santim) as amount,
      min(s.ready_at) as since
    from (${dueFor(shopId, who.userId)}) s join products p on p.id = s.product_id
    where s.state = 'due' group by p.id, p.name order by min(s.ready_at)`);
  const [person] = await db.select().from(earnPeople).where(eq(earnPeople.userId, who.userId));
  const since = rows.map((r) => new Date(r.since).getTime());
  return {
    ref,
    name: shortName(who.firstName, who.lastName),
    amountSantim: rows.reduce((n, r) => n + Number(r.amount), 0),
    lines: rows.map((r) => ({ name: r.name, orders: r.orders, amountSantim: Number(r.amount) })),
    telebirr: person?.telebirr ?? null,
    payBy: since.length ? later(new Date(Math.min(...since)), PAY_WITHIN_DAYS).toISOString() : null,
    payWithinDays: PAY_WITHIN_DAYS,
  };
}

/** "I have paid": everything owed to this person now is marked, for exactly the amount that was shown. */
export async function sayPaid(
  shop: Shop,
  shopId: ShopId,
  actorId: number,
  ref: number,
  input: { amountSantim: number; receiptKey?: string | null },
) {
  const key = input.receiptKey ?? null;
  if (key !== null && (!receiptBelongsTo(key, shopId) || !(await paperExists(key, true))))
    throw new ApiError(422, "validation_failed", "The receipt photo didn't arrive. Add it again.", {
      receipt: "Missing",
    });
  await db.transaction(async (tx) => {
    // One at a time per shop: two managers can't both say they paid the same money.
    const [set] = await tx.select().from(earnSettings).where(eq(earnSettings.shopId, shopId)).for("update");
    const who = await payee(tx, shopId, ref);
    const due = (
      await tx.execute<{ id: number; amount_santim: string; state: State }>(dueFor(shopId, who.userId))
    ).filter((r) => r.state === "due");
    const amount = due.reduce((n, r) => n + Number(r.amount_santim), 0);
    if (!set || amount === 0) throw new ApiError(409, "conflict", "Nothing is owed to this person now.");
    if (amount !== input.amountSantim)
      throw new ApiError(409, "conflict", "The amount changed since you opened this page. Check it again.", {
        amountSantim: amount,
      });
    const [p] = await tx
      .insert(earnPayouts)
      .values({ shopId, userId: who.userId, amountSantim: amount, receiptKey: key, saidBy: actorId })
      .returning({ id: earnPayouts.id });
    const marked = await tx
      .update(earnings)
      .set({ payoutId: p!.id })
      .where(
        and(
          inArray(
            earnings.id,
            due.map((d) => Number(d.id)),
          ),
          isNull(earnings.payoutId),
          isNull(earnings.voidedAt),
        ),
      )
      .returning({ id: earnings.id });
    if (marked.length !== due.length)
      throw new ApiError(409, "conflict", "The amount changed since you opened this page. Check it again.");
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "earn.paid",
      target: `payout:${p!.id}`,
      data: { amountSantim: amount },
    });
    await startAgain(tx, shopId);
    await queueMessage(tx, {
      chatId: who.userId,
      dedupeKey: `earn_payout${p!.id}:said`,
      text: both(
        `${shop.name} says it paid you ${formatEtb(amount)} by Telebirr. Did it arrive?`,
        `${shop.name} ${etbAm(amount)} በTelebirr እንደከፈለዎት ይናገራል። ደርሶዎታል?`,
      ),
      buttons: [[{ text: both("My earnings", "ገቢዬ"), url: earningsLink(env.TELEGRAM_BOT_USERNAME) }]],
    });
  });
}

/** Sharing starts again once nobody waits longer than the days allowed. */
async function startAgain(tx: Conn, shopId: number) {
  await tx.execute(sql`update earn_settings set stopped_at = null
    where shop_id = ${shopId} and stopped_at is not null and shop_id not in (${overdueShops})`);
}

// ── Sharing ──────────────────────────────────────────────────

/** Whether this item earns something now, and how much of its price. Null when it doesn't. */
async function percentFor(shopId: ShopId, productId: number, conn: Conn = db): Promise<number | null> {
  const [set] = await conn
    .select({ percent: earnSettings.percent })
    .from(earnSettings)
    .where(
      inShop(
        earnSettings.shopId,
        shopId,
        eq(earnSettings.active, true),
        isNull(earnSettings.stoppedAt),
        sql`(${earnSettings.everything} or exists (select 1 from ${earnItems}
          where ${earnItems.shopId} = ${shopId} and ${earnItems.productId} = ${productId}))`,
      ),
    );
  if (!set || !(await isOn("share_earn", conn)) || !(await planAllows(shopId, "earn", conn))) return null;
  return (await shopBanOf(shopId, "earn", conn)) ? null : set.percent;
}

/**
 * Someone of the shop, now or before, or with the number of the shop or its team: what they share
 * of this shop earns nothing.
 */
async function ofShop(shopId: number, person: Pick<User, "id" | "phone">, conn: Conn = db): Promise<boolean> {
  if (await worksAt(shopId, person.id, conn)) return true;
  if (!person.phone) return false;
  const [row] = await conn.execute<{ yes: boolean }>(sql`select (
    exists (select 1 from ${shops} where ${shops.id} = ${shopId} and ${shops.phone} = ${person.phone})
    or exists (select 1 from ${shopMembers} join ${users} on ${users.id} = ${shopMembers.userId}
      where ${shopMembers.shopId} = ${shopId} and ${users.phone} = ${person.phone})) as yes`);
  return row!.yes;
}

async function saleItem(shopId: ShopId, publicId: string) {
  const [p] = await db
    .select({
      id: products.id,
      publicId: products.publicId,
      name: products.name,
      priceUnit: products.priceUnit,
    })
    .from(products)
    .where(inShop(products.shopId, shopId, eq(products.publicId, publicId), eq(products.status, "active")));
  return p ?? null;
}

/** The percent shown on the item page's "Share and earn", or null (services/catalogue.ts answers the rest). */
export async function earnPercent(
  shopId: ShopId,
  publicId: string,
  person: Pick<User, "id" | "phone">,
): Promise<number | null> {
  try {
    const p = await saleItem(shopId, publicId);
    if (!p || p.priceUnit !== "item") return null;
    const percent = await percentFor(shopId, p.id);
    return percent !== null && !(await ofShop(shopId, person)) ? percent : null;
  } catch (err) {
    // An extra on the page: the item itself must still open.
    log.warn("share and earn left out", { err });
    return null;
  }
}

/** What the sheet needs besides the percent: where the person is paid, or what is missing. */
export async function myPayout(person: Pick<User, "id" | "phone" | "phoneVerifiedAt">) {
  const [row] = await db.select().from(earnPeople).where(eq(earnPeople.userId, person.id));
  return {
    phone: person.phoneVerifiedAt ? person.phone : null,
    telebirr: row?.telebirr ?? null,
    banned: (await banOf(person, "earn")) !== null,
  };
}

export async function setTelebirr(userId: number, raw: string) {
  const telebirr = normalizeEtPhone(raw);
  if (!telebirr) throw invalid("Write a phone number like 0911 234 567.", "telebirr");
  await db
    .insert(earnPeople)
    .values({ userId, telebirr })
    .onConflictDoUpdate({ target: earnPeople.userId, set: { telebirr, updatedAt: sql`now()` } });
}

/** The person's own link to an item: the same one every time. */
export async function myLink(shop: Shop, shopId: ShopId, person: User, publicId: string) {
  await requireOn("share_earn");
  const p = await saleItem(shopId, publicId);
  if (!p) throw new ApiError(404, "not_found", "This item is no longer available.");
  const percent = p.priceUnit === "item" ? await percentFor(shopId, p.id) : null;
  if (percent === null) throw new ApiError(409, "conflict", "Sharing this item doesn't earn anything now.");
  if (!person.phone || !person.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number first.");
  await requireNotBanned(person, "earn");
  if (await ofShop(shopId, person))
    throw new ApiError(403, "forbidden", "People of a shop don't earn from sharing its items.");
  const [to] = await db.select().from(earnPeople).where(eq(earnPeople.userId, person.id));
  if (!to) throw invalid("Write the Telebirr number the shop pays to.", "telebirr");
  await db
    .insert(earnLinks)
    .values({ code: randomId(8), userId: person.id, shopId, productId: p.id })
    .onConflictDoNothing({ target: [earnLinks.userId, earnLinks.productId] });
  const [link] = await db
    .select({ code: earnLinks.code })
    .from(earnLinks)
    .where(and(eq(earnLinks.userId, person.id), eq(earnLinks.productId, p.id)));
  const bot = env.TELEGRAM_BOT_USERNAME;
  const web = shortProductLink(shortLinkBase, bot, shop.code, p.publicId);
  return {
    code: link!.code,
    percent,
    link: !web.startsWith("https://t.me/")
      ? `${web}?e=${link!.code}`
      : sharedLink(productLink(bot, shop.code, p.publicId), link!.code),
  };
}

/** The same as a card with the item's picture, for Telegram's share box. */
export async function myCard(shop: Shop, shopId: ShopId, person: User, publicId: string) {
  const { code } = await myLink(shop, shopId, person, publicId);
  return prepareShare(
    person.id,
    { kind: "product", code: shop.code, productId: publicId, sharer: code },
    person.language === "am" ? "am" : "en",
  );
}

/** Someone opened the app from a shared link. Never stops them coming in. */
export async function noteShared(userId: number, shopCode: string, publicId: string, code: string) {
  try {
    await db.execute(sql`
      with l as (
        select l.id, l.product_id from earn_links l
        join products p on p.id = l.product_id and p.public_id = ${publicId}
        join shop_codes sc on sc.shop_id = l.shop_id and sc.code = ${shopCode}
        where l.code = ${code} and l.user_id <> ${userId}
      ), before as (
        select v.link_id, v.at from earn_visits v join l on l.product_id = v.product_id where v.user_id = ${userId}
      ), kept as (
        insert into earn_visits (user_id, product_id, link_id) select ${userId}, l.product_id, l.id from l
        on conflict (user_id, product_id) do update set link_id = excluded.link_id, at = now()
      )
      update earn_links set opened = opened + 1 from l
      where earn_links.id = l.id
        and not exists (select 1 from before b where b.link_id = l.id and b.at > now() - interval '1 day')`);
  } catch (err) {
    log.warn("shared link not counted", { err });
  }
}

// ── An order from a shared link ──────────────────────────────

/** What one line costs the buyer, and whether the order's discount code touched it. */
export interface SoldLine {
  productId: number;
  paidSantim: number;
  withCode: boolean;
}

/**
 * Called inside the order's transaction: keeps who shared each item bought and what they earn. Only
 * lines of that item count, for what the buyer really pays after the discount code.
 */
export async function noteEarnings(
  tx: Tx,
  o: {
    shopId: ShopId;
    orderId: number;
    buyer: Pick<User, "id" | "phone">;
    address: string | null;
    lines: SoldLine[];
    discountSantim: number;
  },
) {
  const ids = [...new Set(o.lines.map((l) => l.productId))];
  const visits = await tx
    .select({
      productId: earnVisits.productId,
      sharer: {
        id: users.id,
        phone: users.phone,
        verified: users.phoneVerifiedAt,
        address: users.savedAddress,
      },
    })
    .from(earnVisits)
    .innerJoin(earnLinks, eq(earnLinks.id, earnVisits.linkId))
    .innerJoin(users, eq(users.id, earnLinks.userId))
    // Without a number to be paid on nothing can be owed.
    .innerJoin(earnPeople, eq(earnPeople.userId, users.id))
    .where(
      and(
        eq(earnVisits.userId, o.buyer.id),
        inArray(earnVisits.productId, ids),
        sql`${earnVisits.at} > now() - make_interval(days => ${VISIT_DAYS})`,
      ),
    );
  if (!visits.length) return;
  const codeLines = o.lines.reduce((n, l) => (l.withCode ? n + l.paidSantim : n), 0);
  for (const v of visits) {
    const s = v.sharer;
    if (s.id === o.buyer.id || !s.phone || !s.verified) continue;
    const percent = await percentFor(o.shopId, v.productId, tx);
    if (percent === null || (await ofShop(o.shopId, s, tx)) || (await banOf(s, "earn", tx))) continue;
    if (s.phone === o.buyer.phone) {
      // A second account with the same number: nothing is earned, and the team sees it.
      await addFlag(tx, {
        area: "earn",
        kind: "own_link",
        about: `order:${o.orderId}`,
        userId: s.id,
        shopId: o.shopId,
        data: { same: "phone" },
      });
      continue;
    }
    const mine = o.lines.filter((l) => l.productId === v.productId);
    const full = mine.reduce((n, l) => n + l.paidSantim, 0);
    const coded = mine.reduce((n, l) => (l.withCode ? n + l.paidSantim : n), 0);
    const paid = full - (codeLines ? Math.ceil((o.discountSantim * coded) / codeLines) : 0);
    const amount = Math.floor((paid * percent) / 100);
    if (amount <= 0) continue;
    const [e] = await tx
      .insert(earnings)
      .values({
        userId: s.id,
        shopId: o.shopId,
        orderId: o.orderId,
        productId: v.productId,
        percent,
        paidSantim: paid,
        amountSantim: amount,
      })
      .returning({ id: earnings.id });
    const same = (a: string | null) =>
      (a ?? "")
        .toLowerCase()
        .replace(/[\s,.]+/g, " ")
        .trim();
    if (same(s.address).length >= 8 && same(s.address) === same(o.address))
      await addFlag(tx, {
        area: "earn",
        kind: "own_link",
        about: `earning:${e!.id}`,
        userId: s.id,
        shopId: o.shopId,
        data: { same: "address" },
      });
    await watchRing(tx, s.id, o.shopId, e!.id);
  }
}

/** Five sales or more in 30 days from only one or two buyers: the team looks before it is paid. */
async function watchRing(tx: Tx, userId: number, shopId: number, earningId: number) {
  const [r] = await tx.execute<{ n: number; buyers: number; seen: boolean }>(sql`
    select count(*)::int as n, count(distinct o.buyer_id)::int as buyers,
      exists (select 1 from cheat_flags c where c.kind = 'link_ring' and c.user_id = ${userId}
        and (c.status = 'open' or c.decided_at > now() - interval '90 days')) as seen
    from earnings e join orders o on o.id = e.order_id
    where e.user_id = ${userId} and e.created_at > now() - interval '30 days' and o.status <> 'cancelled'`);
  if (r!.n >= 5 && r!.buyers <= 2 && !r!.seen)
    await addFlag(tx, {
      area: "earn",
      kind: "link_ring",
      about: `earning:${earningId}`,
      userId,
      shopId,
      data: { sales: r!.n, buyers: r!.buyers },
    });
}

/** A ban for cheating also takes what was flagged; what was earned honestly stays owed. */
onBan(async (ban) => {
  if (!ban.areas.includes("earn")) return;
  const people = await bannedAccounts(ban);
  if (!people.length) return;
  await db.execute(sql`
    update earnings e set voided_at = now(), void_why = 'cheat'
    where e.user_id in (${sql.join(
      people.map((id) => sql`${id}`),
      sql`, `,
    )}) and e.payout_id is null and e.voided_at is null
      and exists (select 1 from cheat_flags c where c.status = 'acted' and c.area = 'earn'
        and (c.about = 'earning:' || e.id or (c.kind = 'link_ring' and c.user_id = e.user_id
          and e.created_at <= c.decided_at)))`);
});

// ── My earnings ──────────────────────────────────────────────

export async function myEarnings(person: User) {
  const mine = states(sql`e.user_id = ${person.id}`);
  const [payout, byShop, waiting, shared] = [
    await myPayout(person),
    await db.execute<{
      code: string;
      name: string;
      logo: string | null;
      accent: string;
      gone: boolean;
      n: number;
      amount: string;
      since: Date | string;
    }>(sql`
      select sh.code, sh.name, sh.logo_url as logo, sh.accent_color as accent, sh.deleted_at is not null as gone,
        count(distinct s.order_id)::int as n, sum(s.amount_santim) as amount, min(s.ready_at) as since
      from (${mine}) s join shops sh on sh.id = s.shop_id
      where s.state = 'due' group by sh.id order by min(s.ready_at)`),
    await db
      .select({
        id: earnPayouts.id,
        amountSantim: earnPayouts.amountSantim,
        saidAt: earnPayouts.saidAt,
        receiptKey: earnPayouts.receiptKey,
        shop: { code: shops.code, name: shops.name, logoUrl: shops.logoUrl, accentColor: shops.accentColor },
      })
      .from(earnPayouts)
      .innerJoin(shops, eq(shops.id, earnPayouts.shopId))
      .where(and(eq(earnPayouts.userId, person.id), isNull(earnPayouts.gotAt), isNull(earnPayouts.deniedAt)))
      .orderBy(desc(earnPayouts.id)),
    await db.execute<{
      public_id: string;
      code: string;
      name: string;
      photo: string | null;
      type: string;
      opened: number;
      delivered: number;
      on_way: number;
      amount: string;
    }>(sql`
      select p.public_id, sh.code, p.name, sh.type, coalesce(l.opened, 0) as opened,
        (select pp.url from product_photos pp where pp.product_id = p.id order by pp.sort limit 1) as photo,
        coalesce(e.delivered, 0) as delivered, coalesce(e.on_way, 0) as on_way, coalesce(e.amount, 0) as amount
      from (select product_id, opened from earn_links where user_id = ${person.id}) l
      full join (
        select s.product_id, count(distinct s.order_id) filter (where s.state <> 'on_way')::int as delivered,
          count(distinct s.order_id) filter (where s.state = 'on_way')::int as on_way,
          sum(s.amount_santim) as amount
        from (${mine}) s where s.state <> 'gone' group by s.product_id
      ) e on e.product_id = l.product_id
      join products p on p.id = coalesce(l.product_id, e.product_id)
      join shops sh on sh.id = p.shop_id
      order by coalesce(e.amount, 0) desc, coalesce(l.opened, 0) desc, p.id desc limit 100`),
  ];
  const [sums] = await db.execute<{ due: string; later: string; paid: string }>(sql`
    select coalesce(sum(s.amount_santim) filter (where s.state in ('due', 'said')), 0) as due,
      coalesce(sum(s.amount_santim) filter (where s.state in ('on_way', 'wait', 'check')), 0) as later,
      coalesce(sum(s.amount_santim) filter (where s.state = 'paid'), 0) as paid
    from (${mine}) s`);
  return {
    now: new Date().toISOString(),
    on: await isOn("share_earn"),
    payout,
    toBePaidSantim: Number(sums!.due),
    notReadySantim: Number(sums!.later),
    paidSantim: Number(sums!.paid),
    shops: byShop.map((r) => ({
      code: r.code,
      name: r.name,
      logoUrl: mediaUrl(r.logo),
      accentColor: r.accent,
      closed: r.gone,
      orders: r.n,
      amountSantim: Number(r.amount),
      payBy: later(new Date(r.since), PAY_WITHIN_DAYS).toISOString(),
    })),
    saidPaid: waiting.map(({ receiptKey, saidAt, shop, ...p }) => ({
      ...p,
      saidAt: saidAt.toISOString(),
      hasReceipt: receiptKey !== null,
      shop: { ...shop, logoUrl: mediaUrl(shop.logoUrl) },
    })),
    items: shared.map((r) => ({
      publicId: r.public_id,
      code: r.code,
      name: r.name,
      photo: mediaUrl(r.photo),
      shopType: r.type,
      opened: r.opened,
      delivered: r.delivered,
      onWay: r.on_way,
      amountSantim: Number(r.amount),
    })),
  };
}

/** "I got it", or "I didn't get it": then the shop owes it again, and the team is told. */
export async function answerPayout(userId: number, payoutId: number, got: boolean) {
  await db.transaction(async (tx) => {
    const [p] = await tx
      .update(earnPayouts)
      .set(got ? { gotAt: sql`now()` } : { deniedAt: sql`now()` })
      .where(
        and(
          eq(earnPayouts.id, payoutId),
          eq(earnPayouts.userId, userId),
          isNull(earnPayouts.gotAt),
          isNull(earnPayouts.deniedAt),
        ),
      )
      .returning();
    if (!p) throw new ApiError(409, "conflict", "You already answered this.");
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: userId,
      action: got ? "earn.got" : "earn.not_got",
      target: `payout:${payoutId}`,
      data: { amountSantim: p.amountSantim },
    });
    if (got) return;
    await tx.update(earnings).set({ payoutId: null }).where(eq(earnings.payoutId, payoutId));
    const [shop] = await tx
      .select({ code: shops.code, name: shops.name })
      .from(shops)
      .where(eq(shops.id, p.shopId));
    const bot = env.TELEGRAM_BOT_USERNAME;
    for (const o of await ownersOf(p.shopId, tx))
      await queueMessage(tx, {
        chatId: o,
        dedupeKey: `earn_payout${payoutId}:no:${o}`,
        text: both(
          `The person you paid ${formatEtb(p.amountSantim)} says it didn't arrive. Check the number and the transaction in Telebirr.`,
          `${etbAm(p.amountSantim)} የከፈሉት ሰው እንዳልደረሰው ይናገራል። ቁጥሩንና ግብይቱን በTelebirr ያረጋግጡ።`,
        ),
        buttons: [[{ text: EARN, url: manageEarnLink(bot, shop!.code) }]],
      });
    for (const id of await checkers(tx))
      await queueMessage(tx, {
        chatId: id,
        dedupeKey: `earn_payout${payoutId}:staff:${id}`,
        text: both(
          `Share and earn: ${shop!.name} says it paid ${formatEtb(p.amountSantim)}, and the person says it didn't arrive.`,
          `አጋርተው ያግኙ፦ ${shop!.name} ${etbAm(p.amountSantim)} እንደከፈለ ይናገራል፤ ሰውየው ግን እንዳልደረሰው ይናገራል።`,
        ),
      });
  });
}
const EARN = both("Share and earn", "አጋርተው ያግኙ");

/** The receipt a shop added, for the person it paid. */
export async function payoutReceiptKey(userId: number, payoutId: number): Promise<string> {
  const [p] = await db
    .select({ key: earnPayouts.receiptKey })
    .from(earnPayouts)
    .where(and(eq(earnPayouts.id, payoutId), eq(earnPayouts.userId, userId)));
  if (!p?.key) throw new ApiError(404, "not_found", "Photo not found.");
  return p.key;
}

// ── The team ─────────────────────────────────────────────────

/** Shops that haven't paid in time, and answers of "I didn't get it" in the last 30 days. */
export async function adminEarn() {
  const [late, denied] = [
    await db.execute<{
      id: number;
      code: string;
      name: string;
      since: Date | string;
      people: number;
      amount: string;
    }>(sql`
      select sh.id, sh.code, sh.name, min(s.ready_at) as since, count(distinct s.user_id)::int as people,
        sum(s.amount_santim) as amount
      from (${states(sql`e.payout_id is null and e.voided_at is null`)}) s join shops sh on sh.id = s.shop_id
      where s.state = 'due' and s.ready_at < now() - make_interval(days => ${PAY_WITHIN_DAYS})
      group by sh.id order by min(s.ready_at) limit 100`),
    await db
      .select({
        id: earnPayouts.id,
        amountSantim: earnPayouts.amountSantim,
        deniedAt: earnPayouts.deniedAt,
        shop: { id: shops.id, code: shops.code, name: shops.name },
      })
      .from(earnPayouts)
      .innerJoin(shops, eq(shops.id, earnPayouts.shopId))
      .where(sql`${earnPayouts.deniedAt} > now() - interval '30 days'`)
      .orderBy(desc(earnPayouts.deniedAt))
      .limit(100),
  ];
  return {
    late: late.map((r) => ({
      shop: { id: r.id, code: r.code, name: r.name },
      people: r.people,
      amountSantim: Number(r.amount),
      payBy: later(new Date(r.since), PAY_WITHIN_DAYS).toISOString(),
    })),
    denied: denied.map((d) => ({ ...d, deniedAt: d.deniedAt!.toISOString() })),
  };
}

// ── Timed work ───────────────────────────────────────────────

const SWEEP_MS = 5 * 60_000;
let lastSweep = 0;

/** Stops sharing for shops that didn't pay in time, and reminds owners once a day what is new to pay. */
export async function earnSweep(now = Date.now()): Promise<number> {
  if (now - lastSweep < SWEEP_MS) return 0;
  lastSweep = now;
  const bot = env.TELEGRAM_BOT_USERNAME;
  const stopped = await db.transaction(async (tx) => {
    // Each shop is stopped by one server copy only, and told in the same step.
    const rows = await tx.execute<{ shop_id: number }>(sql`
      update earn_settings set stopped_at = now()
      where stopped_at is null and shop_id in (${overdueShops}) returning shop_id`);
    for (const { shop_id } of rows) {
      const [shop] = await tx
        .select({ code: shops.code, name: shops.name, deletedAt: shops.deletedAt })
        .from(shops)
        .where(eq(shops.id, shop_id));
      await tx.insert(auditLog).values({ shopId: shop_id, action: "earn.stopped" });
      const when = Date.now();
      for (const o of await ownersOf(shop_id, tx))
        await queueMessage(tx, {
          chatId: o,
          dedupeKey: `earn${shop_id}:stopped:${when}:${o}`,
          text: both(
            `Share and earn has stopped for ${shop!.name}: someone wasn't paid within ${PAY_WITHIN_DAYS} days. It starts again when you have paid.`,
            `ለ${shop!.name} አጋርተው ያግኙ ቆሟል፦ አንድ ሰው በ${PAY_WITHIN_DAYS} ቀናት ውስጥ አልተከፈለም። ሲከፍሉ እንደገና ይጀምራል።`,
          ),
          buttons: [[{ text: EARN, url: manageEarnLink(bot, shop!.code) }]],
        });
      for (const id of await checkers(tx))
        await queueMessage(tx, {
          chatId: id,
          dedupeKey: `earn${shop_id}:late:${when}:staff:${id}`,
          text: both(
            `Share and earn stopped for ${shop!.name}: people who shared its items weren't paid within ${PAY_WITHIN_DAYS} days.`,
            `ለ${shop!.name} አጋርተው ያግኙ ቆሟል፦ ዕቃዎቹን ያጋሩ ሰዎች በ${PAY_WITHIN_DAYS} ቀናት ውስጥ አልተከፈሉም።`,
          ),
        });
    }
    // Something decided meanwhile (an order cancelled, a warning) can also clear a shop.
    await tx.execute(sql`update earn_settings set stopped_at = null
      where stopped_at is not null and shop_id not in (${overdueShops})`);
    return rows.length;
  });
  const addis = new Date(now + 3 * 3_600_000);
  const hour = addis.getUTCHours();
  if (hour >= 9 && hour < 20) {
    const fresh = await db.execute<{
      shop_id: number;
      code: string;
      name: string;
      amount: string;
      since: Date | string;
    }>(sql`
      select s.shop_id, sh.code, sh.name, sum(s.amount_santim) as amount, min(s.ready_at) as since
      from (${states(sql`e.payout_id is null and e.voided_at is null`)}) s join shops sh on sh.id = s.shop_id
      where s.state = 'due' group by s.shop_id, sh.code, sh.name
      having max(s.ready_at) > now() - interval '1 day'`);
    for (const f of fresh)
      for (const o of await ownersOf(f.shop_id, db))
        await queueMessage(db, {
          chatId: o,
          dedupeKey: `earn${f.shop_id}:due:${addis.toISOString().slice(0, 10)}:${o}`,
          text: both(
            `${f.name}: ${formatEtb(Number(f.amount))} to pay to people who shared your items, by ${dayBoth(later(new Date(f.since), PAY_WITHIN_DAYS)).en}.`,
            `${f.name}፦ ዕቃዎችዎን ላጋሩ ሰዎች የሚከፈል ${etbAm(Number(f.amount))}፣ እስከ ${dayBoth(later(new Date(f.since), PAY_WITHIN_DAYS)).am}።`,
          ),
          buttons: [[{ text: EARN, url: manageEarnLink(bot, f.code) }]],
        });
  }
  return stopped;
}
/** For tests. */
export const resetEarnSweep = () => void (lastSweep = 0);

/** A tap on a link counts for 7 days; it isn't kept much longer. */
export async function cleanEarn() {
  await db.execute(sql`delete from earn_visits where at < now() - interval '30 days'`);
}

// ── Leaving ──────────────────────────────────────────────────

/**
 * Someone deletes their account: their payout number, links and taps go. What shops still owed them
 * is given up (the app says so before), because nobody could be paid any more.
 */
export async function forgetInEarn(tx: Tx, userId: number) {
  await tx.delete(earnPeople).where(eq(earnPeople.userId, userId));
  await tx.delete(earnVisits).where(eq(earnVisits.userId, userId));
  await tx.delete(earnLinks).where(eq(earnLinks.userId, userId));
  await tx
    .update(earnings)
    .set({ voidedAt: sql`now()`, voidWhy: "left" })
    .where(and(eq(earnings.userId, userId), isNull(earnings.voidedAt), isNull(earnings.payoutId)));
}

/** A deleted shop: sharing ends. What it owes stays listed for the people it owes. */
export async function shopLeavesEarn(tx: Tx, shopId: number) {
  await tx.update(earnSettings).set({ active: false }).where(eq(earnSettings.shopId, shopId));
}
