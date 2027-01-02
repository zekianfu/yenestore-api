/**
 * Buy together (approved 1 January 2027, render 2). A shop sets a lower price for an item when
 * enough people take it together. Everyone joins with a place and an address; a piece is put aside
 * for each; the orders are made only when the group is full.
 *
 * Locks are always taken in this order: the person, the shop (for share), the group, stock.
 */
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import {
  auditLog,
  deliveryZones,
  groupMembers,
  groupOffers,
  groups,
  orders,
  productPhotos,
  products,
  shops,
  users,
  variants,
} from "../db/schema";
import { inShop, trustedShopId, type ShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { randomId } from "../lib/ids";
import { log } from "../lib/logger";
import { both, etbBoth, type Both } from "../lib/say";
import { groupLink, orderLink } from "../lib/start-param";
import { isShopsOwn } from "./auctions";
import { bannedAccounts, onBan, requireNotBanned, requireShopNotBanned } from "./bans";
import { planAllows } from "./billing";
import { kindOf } from "./kinds";
import { shopCard, shopCols } from "./marketplace";
import { assertNotBlocked, placeOrder } from "./orders";
import { priceLines } from "./prices";
import { queueMessage } from "./queue";
import { reviewerName } from "./reviews";
import { giveBack, putAside } from "./set-aside";
import { type Shop } from "./shops";
import { mediaUrl } from "./storage";
import { isOn, onSwitchedBack, requireOn } from "./switches";
import type { User } from "./users";

type Group = typeof groups.$inferSelect;
/** A person can wait in this many groups at once, so nobody can tie up a shop's stock. */
const MAX_WAITING = 5;
const ID_RE = /^[A-Za-z0-9]{10}$/;
const gone = () => new ApiError(404, "not_found", "This group wasn't found.");
const tooLate = () => new ApiError(409, "conflict", "This group is over. You can start a new one.");

// ── The shop's offer ─────────────────────────────────────────

export interface OfferInput {
  offSantim: number;
  people: number;
  hours: number;
  near: boolean;
  active: boolean;
}

export async function saveOffer(shopId: ShopId, actorId: number, productPublicId: string, input: OfferInput) {
  await db.transaction(async (tx) => {
    const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("share");
    if ((await kindOf(shop!.type)).mode === "ask")
      throw new ApiError(409, "conflict", "This shop takes requests, not orders.");
    const [p] = await tx
      .select({ id: products.id })
      .from(products)
      .where(
        inShop(
          products.shopId,
          shopId,
          eq(products.publicId, productPublicId),
          sql`${products.deletedAt} is null`,
        ),
      );
    if (!p) throw new ApiError(404, "not_found", "Product not found.");
    if (input.active) {
      await requireOn("group_buy");
      if (!(await planAllows(shopId, "group", tx)))
        throw new ApiError(403, "plan_limit", "Buy together comes with a bigger plan.");
      await requireShopNotBanned(shopId, "group", tx);
      const [low] = await tx
        .select({ n: sql<number | null>`min(${variants.priceSantim})`.mapWith(Number) })
        .from(variants)
        .where(inShop(variants.shopId, shopId, eq(variants.productId, p.id), eq(variants.active, true)));
      if (!low?.n || input.offSantim > low.n * 0.9 || input.offSantim % 100 !== 0)
        throw new ApiError(
          422,
          "validation_failed",
          "The price together must be at least a tenth of the usual price.",
          {
            offSantim: "Check",
          },
        );
    }
    await tx
      .insert(groupOffers)
      .values({ productId: p.id, shopId, ...input })
      .onConflictDoUpdate({ target: groupOffers.productId, set: { ...input, updatedAt: sql`now()` } });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "group.offer",
      target: `product:${p.id}`,
      data: { ...input },
    });
  });
  return shopGroups(shopId);
}

/** The offer on an item and the groups people can join now, for its page. Null when there is none. */
export async function togetherOn(shopId: ShopId, productPublicId: string, viewer: User) {
  if (!(await isOn("group_buy")) || !(await isOn("ordering"))) return null;
  const [row] = await db
    .select({ o: groupOffers, productId: products.id })
    .from(products)
    .innerJoin(groupOffers, eq(groupOffers.productId, products.id))
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(
      inShop(
        products.shopId,
        shopId,
        eq(products.publicId, productPublicId),
        eq(products.status, "active"),
        eq(shops.status, "open"),
      ),
    );
  if (!row) return null;
  const offered = row.o.active && (await planAllows(shopId, "group"));
  const open = await openGroups(eqProduct(row.productId), viewer.id, 20);
  if (!offered && !open.length) return null;
  return {
    offer: offered ? { offSantim: row.o.offSantim, people: row.o.people, hours: row.o.hours } : null,
    groups: open,
    now: new Date().toISOString(),
  };
}
const eqProduct = (id: number) => eq(groups.productId, id);

const inGroup = sql<number>`(select count(*)::int from ${groupMembers} where ${groupMembers.groupId} = ${groups.id} and ${groupMembers.status} <> 'out')`;

async function openGroups(where: ReturnType<typeof eqProduct>, viewerId: number, limit: number) {
  const rows = await db
    .select({
      g: groups,
      n: inGroup,
      first: users.firstName,
      last: users.lastName,
      mine: sql<boolean>`exists (select 1 from ${groupMembers} where ${groupMembers.groupId} = ${groups.id} and ${groupMembers.userId} = ${viewerId} and ${groupMembers.status} <> 'out')`,
    })
    .from(groups)
    .innerJoin(users, eq(users.id, groups.starterId))
    .where(and(where, eq(groups.status, "open"), sql`${groups.endsAt} > now()`))
    .orderBy(sql`${groups.people} - ${inGroup}`, asc(groups.endsAt))
    .limit(limit);
  return rows
    .filter((r) => r.n > 0)
    .map((r) => ({
      id: r.g.publicId,
      name: reviewerName(r.first, r.last),
      left: Math.max(0, r.g.people - r.n),
      offSantim: r.g.offSantim,
      endsAt: r.g.endsAt.toISOString(),
      mine: r.mine,
    }));
}

// ── Starting and joining ─────────────────────────────────────

export interface PlaceInput {
  variantId: number;
  fulfilment: "delivery" | "pickup";
  zoneId?: number | null;
  address?: string | null;
  note?: string | null;
  /** The price the person saw. */
  unitSantim: number;
}

async function lockGroup(tx: Tx, id: number): Promise<Group & { over: boolean }> {
  const [g] = await tx.select().from(groups).where(eq(groups.id, id)).for("update");
  if (!g) throw gone();
  const [t] = await tx.execute<{ over: boolean }>(
    sql`select clock_timestamp() >= ${g.endsAt.toISOString()}::timestamptz as over`,
  );
  return { ...g, over: t!.over };
}

async function takePlace(tx: Tx, g: Group, shop: Shop, user: User, input: PlaceInput) {
  const shopId = trustedShopId(shop.id);
  if (input.fulfilment === "delivery") {
    await requireOn("delivery", tx);
    if (!shop.deliveryEnabled) throw new ApiError(422, "validation_failed", "This shop doesn't deliver.");
    if (!input.zoneId || !input.address?.trim())
      throw new ApiError(422, "validation_failed", "Choose your area and type the address.");
    const [z] = await tx
      .select({ id: deliveryZones.id })
      .from(deliveryZones)
      .where(
        inShop(
          deliveryZones.shopId,
          shopId,
          eq(deliveryZones.id, input.zoneId),
          eq(deliveryZones.active, true),
        ),
      );
    if (!z) throw new ApiError(422, "validation_failed", "The shop doesn't deliver to that area.");
  } else if (!shop.pickupEnabled)
    throw new ApiError(422, "validation_failed", "This shop doesn't offer pickup.");
  const [v] = await tx
    .select({ id: variants.id, price: variants.priceSantim })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(
      inShop(
        variants.shopId,
        shopId,
        eq(variants.id, input.variantId),
        eq(variants.productId, g.productId),
        eq(variants.active, true),
        eq(products.status, "active"),
        sql`${products.deletedAt} is null and ${products.platformHiddenAt} is null`,
      ),
    );
  if (!v)
    throw new ApiError(409, "out_of_stock", "Some items are no longer available.", {
      variantIds: [input.variantId],
    });
  const unit = v.price - g.offSantim;
  if (unit < 100) throw new ApiError(409, "conflict", "This version can't be bought together.");
  const alone = (await priceLines(shopId, [{ variantId: v.id, qty: 1 }], tx)).get(v.id);
  if (alone && alone.unitSantim <= unit)
    throw new ApiError(409, "conflict", "This costs less on its own right now. Buy it alone.");
  if (input.unitSantim !== unit)
    throw new ApiError(409, "price_changed", "Some prices changed. Please look again.", { unitSantim: unit });
  const people = await tx
    .select({ userId: groupMembers.userId, phone: groupMembers.phone })
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, g.id), ne(groupMembers.status, "out")));
  if (people.some((p) => p.userId === user.id))
    throw new ApiError(409, "conflict", "You've already joined this group.");
  if (people.some((p) => p.phone === user.phone))
    throw new ApiError(409, "conflict", "Someone with your phone number is in this group already.");
  if (people.length >= g.people) throw tooLate();
  if (!(await putAside(tx, shopId, v.id, 1)))
    throw new ApiError(409, "out_of_stock", "None of this item is free right now.", { variantIds: [v.id] });
  await tx.insert(groupMembers).values({
    groupId: g.id,
    shopId,
    userId: user.id,
    phone: user.phone,
    variantId: v.id,
    unitSantim: unit,
    normalSantim: v.price,
    fulfilment: input.fulfilment,
    zoneId: input.fulfilment === "delivery" ? input.zoneId! : null,
    address: input.fulfilment === "delivery" ? input.address!.trim().slice(0, 300) : null,
    note: input.note?.trim().slice(0, 500) || null,
  });
  if (people.length + 1 >= g.people) await fill(tx, g);
}

/** The group is full (or close enough): from here each place becomes an order. */
async function fill(tx: Tx, g: Group) {
  await tx
    .update(groups)
    .set({ status: "full", closedAt: sql`now()` })
    .where(eq(groups.id, g.id));
  await tx
    .update(groupMembers)
    .set({ status: "ordering" })
    .where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.status, "in")));
}

/** The checks for starting and joining, with the person and the shop locked. */
async function enter(tx: Tx, user: User, shopId: number): Promise<Shop> {
  if (!user.phone || !user.phoneVerifiedAt)
    throw new ApiError(422, "phone_required", "Share your phone number so the shop can reach you.");
  const [now] = await tx.execute<{ phone: string | null }>(
    sql`select phone from users where id = ${user.id} for no key update`,
  );
  if (!now || now.phone !== user.phone)
    throw new ApiError(409, "conflict", "Your account changed. Please open Yene Store again.");
  const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("share");
  if (!shop) throw gone();
  if (shop.status !== "open")
    throw new ApiError(409, "shop_closed", "This shop isn't taking orders right now.");
  await requireNotBanned(user, "group", tx);
  await assertNotBlocked(tx, trustedShopId(shopId), user);
  if (await isShopsOwn(shop, user, tx))
    throw new ApiError(403, "forbidden", "People who work at the shop can't join its groups.");
  const [waiting] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(groupMembers)
    .where(and(eq(groupMembers.userId, user.id), eq(groupMembers.status, "in")));
  if ((waiting?.n ?? 0) >= MAX_WAITING)
    throw new ApiError(409, "conflict", `You can wait in ${MAX_WAITING} groups at a time. Leave one first.`);
  return shop;
}
const allOn = async () => {
  await requireOn("group_buy");
  await requireOn("ordering");
};

export async function startGroup(user: User, shopId: ShopId, productPublicId: string, input: PlaceInput) {
  await allOn();
  const made = await db.transaction(async (tx) => {
    const shop = await enter(tx, user, shopId);
    await requireShopNotBanned(shopId, "group", tx);
    const [o] = await tx
      .select({ o: groupOffers })
      .from(groupOffers)
      .innerJoin(products, eq(products.id, groupOffers.productId))
      .where(
        inShop(
          groupOffers.shopId,
          shopId,
          eq(products.publicId, productPublicId),
          eq(groupOffers.active, true),
        ),
      )
      .for("share", { of: groupOffers });
    if (!o || !(await planAllows(shopId, "group", tx)))
      throw new ApiError(409, "conflict", "The shop has stopped this price.");
    const [already] = await tx
      .select({ id: groups.publicId })
      .from(groupMembers)
      .innerJoin(groups, eq(groups.id, groupMembers.groupId))
      .where(
        and(
          eq(groupMembers.userId, user.id),
          eq(groupMembers.status, "in"),
          eq(groups.productId, o.o.productId),
        ),
      )
      .limit(1);
    if (already)
      throw new ApiError(409, "conflict", "You're already in a group for this item.", {
        groupId: already.id,
      });
    const [g] = await tx
      .insert(groups)
      .values({
        publicId: randomId(10),
        shopId,
        productId: o.o.productId,
        offSantim: o.o.offSantim,
        people: o.o.people,
        near: o.o.near,
        starterId: user.id,
        endsAt: sql`now() + make_interval(hours => ${o.o.hours})`,
      })
      .returning();
    await takePlace(tx, g!, shop, user, input);
    return g!;
  });
  return groupView(made.publicId, user);
}

export async function joinGroup(user: User, publicId: string, input: PlaceInput) {
  if (!ID_RE.test(publicId)) throw gone();
  await allOn();
  const [found] = await db
    .select({ id: groups.id, shopId: groups.shopId })
    .from(groups)
    .where(eq(groups.publicId, publicId));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    const shop = await enter(tx, user, found.shopId);
    const g = await lockGroup(tx, found.id);
    if (g.status !== "open" || g.over) throw tooLate();
    await takePlace(tx, g, shop, user, input);
  });
  // The last person doesn't wait for the timed round to see their order.
  await orderPlaces(found.id).catch((err: unknown) =>
    log.warn("ordering a full group failed", { group: found.id, err }),
  );
  return groupView(publicId, user);
}

/** Leaving is free while the group isn't full. An empty group is over. */
export async function leaveGroup(user: User, publicId: string) {
  if (!ID_RE.test(publicId)) throw gone();
  const [found] = await db.select({ id: groups.id }).from(groups).where(eq(groups.publicId, publicId));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    const g = await lockGroup(tx, found.id);
    if (g.status === "full")
      throw new ApiError(409, "conflict", "The group is full, so your order is on its way.");
    await dropPlace(tx, g, user.id);
  });
  return { ok: true };
}

const settled = { address: null, note: null, phone: null } as const;

async function dropPlace(tx: Tx, g: Group, userId: number) {
  const [m] = await tx
    .update(groupMembers)
    .set({ status: "out", ...settled })
    .where(
      and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, userId), eq(groupMembers.status, "in")),
    )
    .returning();
  if (!m) return;
  await giveBack(tx, trustedShopId(g.shopId), m.variantId, 1);
  const [left] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.status, "in")));
  if (!left?.n && g.status === "open")
    await tx
      .update(groups)
      .set({ status: "failed", closedAt: sql`now()` })
      .where(eq(groups.id, g.id));
}

// ── Full, over, or stopped ───────────────────────────────────

async function nameOf(productId: number, conn: Conn = db) {
  const [p] = await conn.select({ name: products.name }).from(products).where(eq(products.id, productId));
  return p!.name;
}

/** Makes the orders of a full group, one person at a time, so one that fails holds up nobody. */
export async function orderPlaces(groupId?: number): Promise<void> {
  const rows = await db
    .select({ id: groupMembers.id })
    .from(groupMembers)
    .where(and(eq(groupMembers.status, "ordering"), groupId ? eq(groupMembers.groupId, groupId) : undefined))
    .orderBy(asc(groupMembers.id))
    .limit(200);
  for (const r of rows)
    try {
      await orderPlace(r.id);
    } catch (err) {
      if (!(err instanceof ApiError)) {
        log.warn("ordering a place failed", { member: r.id, err });
        continue; // Tried again in the next round.
      }
      // Ordering or delivery is switched off for a while: the place is kept until it is back.
      if (err.code === "feature_off") continue;
      await placeFailed(r.id, err);
    }
}

async function orderPlace(memberId: number) {
  const [found] = await db.select().from(groupMembers).where(eq(groupMembers.id, memberId));
  if (!found || found.status !== "ordering") return;
  const [buyer] = await db.select().from(users).where(eq(users.id, found.userId));
  const [shop] = await db.select().from(shops).where(eq(shops.id, found.shopId));
  await db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from users where id = ${found.userId} for no key update`);
    await tx.select({ id: shops.id }).from(shops).where(eq(shops.id, found.shopId)).for("share");
    const [m] = await tx.select().from(groupMembers).where(eq(groupMembers.id, memberId)).for("update");
    if (m?.status !== "ordering") return;
    const order = await placeOrder(
      shop!,
      trustedShopId(m.shopId),
      buyer as User,
      {
        items: [{ variantId: m.variantId, qty: 1, priceSantim: m.unitSantim }],
        fulfilment: m.fulfilment,
        zoneId: m.zoneId ?? undefined,
        address: m.address ?? undefined,
        note: m.note ?? undefined,
        clientKey: `group${m.groupId}-${m.id}`,
      },
      {
        source: "group",
        variantId: m.variantId,
        qty: 1,
        unitPriceSantim: m.unitSantim,
        normalPriceSantim: m.normalSantim,
        tx,
      },
    );
    await tx
      .update(groupMembers)
      .set({ status: "ordered", orderId: order.id, ...settled })
      .where(eq(groupMembers.id, m.id));
    const name = await nameOf(
      (await tx.select({ p: groups.productId }).from(groups).where(eq(groups.id, m.groupId)))[0]!.p,
      tx,
    );
    const price = etbBoth(m.unitSantim);
    await queueMessage(tx, {
      chatId: m.userId,
      dedupeKey: `grp${m.groupId}:full:${m.id}`,
      text: both(
        `The group is full! 🎉\n${name} for ${price.en}.\nYour order went to the shop.`,
        `ቡድኑ ሞልቷል! 🎉\n${name} በ${price.am}።\nትዕዛዝዎ ወደ ሱቁ ደርሷል።`,
      ),
      buttons: [
        [
          {
            text: both("See my order", "ትዕዛዜን ይመልከቱ"),
            url: orderLink(env.TELEGRAM_BOT_USERNAME, shop!.code, order.publicId),
          },
        ],
      ],
    });
  });
}

/** An order that can't be made (the shop closed, the area was taken away): the person is told why. */
async function placeFailed(memberId: number, why: ApiError) {
  await db.transaction(async (tx) => {
    const [m] = await tx.select().from(groupMembers).where(eq(groupMembers.id, memberId)).for("update");
    if (m?.status !== "ordering") return;
    await tx
      .update(groupMembers)
      .set({ status: "failed", ...settled })
      .where(eq(groupMembers.id, m.id));
    await giveBack(tx, trustedShopId(m.shopId), m.variantId, 1);
    const [g] = await tx.select().from(groups).where(eq(groups.id, m.groupId));
    const name = await nameOf(g!.productId, tx);
    await queueMessage(tx, {
      chatId: m.userId,
      dedupeKey: `grp${m.groupId}:failed:${m.id}`,
      text: both(
        `The group is full, but your order couldn't be made: ${name}\nYou don't pay anything.`,
        `ቡድኑ ሞልቷል፣ ግን ትዕዛዝዎ ሊፈጸም አልቻለም፦ ${name}\nምንም አይከፍሉም።`,
      ),
      buttons: [
        [
          {
            text: both("See the group", "ቡድኑን ይመልከቱ"),
            url: groupLink(env.TELEGRAM_BOT_USERNAME, g!.publicId),
          },
        ],
      ],
    });
    log.info("a group place became no order", { member: m.id, code: why.code });
  });
}

/** Ends an open group without orders. Everyone gets their word, and the pieces go back. */
async function endGroup(tx: Tx, g: Group, status: "failed" | "stopped", text: (name: string) => Both) {
  await tx
    .update(groups)
    .set({ status, closedAt: sql`now()` })
    .where(eq(groups.id, g.id));
  const people = await tx
    .update(groupMembers)
    .set({ status: "out", ...settled })
    .where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.status, "in")))
    .returning();
  const name = await nameOf(g.productId, tx);
  for (const m of people.sort((a, b) => a.variantId - b.variantId)) {
    await giveBack(tx, trustedShopId(g.shopId), m.variantId, 1);
    await queueMessage(tx, {
      chatId: m.userId,
      dedupeKey: `grp${g.id}:${status}:${m.id}`,
      text: text(name),
      buttons: [[{ text: both("See it", "ይመልከቱ"), url: groupLink(env.TELEGRAM_BOT_USERNAME, g.publicId) }]],
    });
  }
}

const stoppedText = (reason: Both) => (name: string) =>
  both(
    `The group was stopped: ${name}\n${reason.en}\nYou don't pay anything.`,
    `ቡድኑ ቆሟል፦ ${name}\n${reason.am}\nምንም አይከፍሉም።`,
  );

async function overIfDue(id: number) {
  await db.transaction(async (tx) => {
    const g = await lockGroup(tx, id);
    if (g.status !== "open" || !g.over) return;
    const [n] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, id), eq(groupMembers.status, "in")));
    // One person short, and the shop said they give the price then.
    if (g.near && n!.n >= 2 && n!.n === g.people - 1) return fill(tx, g);
    await endGroup(tx, g, "failed", (name) =>
      both(
        `Not enough people joined: ${name}\nNo order was made, and you don't pay anything.`,
        `በቂ ሰው አልተገኘም፦ ${name}\nምንም ትዕዛዝ አልተፈጸመም፣ ምንም አይከፍሉም።`,
      ),
    );
  });
}

export async function groupSweep() {
  await orderPlaces();
  const stop = await db.execute<{ id: number }>(sql`
    select g.id from groups g join shops s on s.id = g.shop_id join products p on p.id = g.product_id
    where g.status = 'open' and (s.status <> 'open' or p.deleted_at is not null or p.platform_hidden_at is not null) limit 100`);
  for (const r of stop)
    await safely(Number(r.id), () =>
      db.transaction(async (tx) => {
        const g = await lockGroup(tx, Number(r.id));
        if (g.status === "open")
          await endGroup(
            tx,
            g,
            "stopped",
            stoppedText(both("The shop can't sell it now.", "ሱቁ አሁን መሸጥ አይችልም።")),
          );
      }),
    );
  if (!(await isOn("group_buy")) || !(await isOn("ordering"))) return;
  const due = await db.execute<{ id: number }>(
    sql`select id from groups where status = 'open' and ends_at <= now() order by ends_at limit 200`,
  );
  for (const r of due) await safely(Number(r.id), () => overIfDue(Number(r.id)));
  if (due.length) await orderPlaces();
}
const safely = async (group: number, run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (err) {
    log.warn("ending a group failed", { group, err });
  }
};

/** Groups don't lose time while the switch is off. */
export async function groupsSwitched(tx: Tx, hiddenSeconds: number) {
  const gap = sql`make_interval(secs => ${hiddenSeconds})`;
  await tx.execute(
    sql`update groups set ends_at = ends_at + ${gap} where status = 'open' and ends_at > now() - ${gap}`,
  );
}

onSwitchedBack("group_buy", groupsSwitched);
onSwitchedBack("ordering", groupsSwitched);

export async function stopGroup(shopId: ShopId, actorId: number, publicId: string, rawReason: string) {
  const reason = rawReason.replace(/\s+/g, " ").trim().slice(0, 200);
  if (reason.length < 5)
    throw new ApiError(422, "validation_failed", "Write the reason in a few words.", { reason: "Needed" });
  const [found] = await db
    .select({ id: groups.id })
    .from(groups)
    .where(inShop(groups.shopId, shopId, eq(groups.publicId, publicId)));
  if (!found) throw gone();
  await db.transaction(async (tx) => {
    const g = await lockGroup(tx, found.id);
    if (g.status !== "open") throw new ApiError(409, "conflict", "This group is over.");
    await endGroup(tx, g, "stopped", stoppedText(both(reason, reason)));
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "group.stop",
      target: `group:${g.id}`,
      data: { reason },
    });
  });
  return shopGroups(shopId);
}

/** An owner can't take a break while people wait in a group (manage-pause.ts). */
export async function hasLiveGroup(shopId: ShopId, conn: Conn = db): Promise<boolean> {
  const [g] = await conn
    .select({ id: groups.id })
    .from(groups)
    .where(inShop(groups.shopId, shopId, eq(groups.status, "open")))
    .limit(1);
  if (g) return true;
  const [m] = await conn
    .select({ id: groupMembers.id })
    .from(groupMembers)
    .where(inShop(groupMembers.shopId, shopId, eq(groupMembers.status, "ordering")))
    .limit(1);
  return !!m;
}

// ── Bans and deleted accounts ────────────────────────────────

async function leaveAll(userId: number) {
  const rows = await db
    .select({ id: groupMembers.groupId })
    .from(groupMembers)
    .where(and(eq(groupMembers.userId, userId), eq(groupMembers.status, "in")))
    .orderBy(asc(groupMembers.groupId));
  for (const r of rows)
    await db.transaction(async (tx) => {
      const g = await lockGroup(tx, r.id);
      if (g.status === "open") await dropPlace(tx, g, userId);
    });
}
onBan(async (ban) => {
  if (!ban.areas.includes("group")) return;
  for (const id of await bannedAccounts(ban)) await leaveAll(id);
  if (!ban.shopId) return;
  await db.update(groupOffers).set({ active: false }).where(eq(groupOffers.shopId, ban.shopId));
  const open = await db
    .select({ id: groups.id })
    .from(groups)
    .where(and(eq(groups.shopId, ban.shopId), eq(groups.status, "open")));
  for (const o of open)
    await db.transaction(async (tx) => {
      const g = await lockGroup(tx, o.id);
      if (g.status === "open")
        await endGroup(tx, g, "stopped", stoppedText(both("Yene Store stopped it.", "የኔ ስቶር አቁሞታል።")));
    });
});

/** True while a full group is turning into orders: an account can't be deleted in between. */
export async function owesGroup(userId: number, conn: Conn = db): Promise<boolean> {
  const [m] = await conn
    .select({ id: groupMembers.id })
    .from(groupMembers)
    .where(and(eq(groupMembers.userId, userId), eq(groupMembers.status, "ordering")))
    .limit(1);
  return !!m;
}
/** Inside the deletion: their places go to someone else. */
export async function forgetMember(tx: Tx, userId: number) {
  const rows = await tx
    .select({ id: groupMembers.groupId })
    .from(groupMembers)
    .where(and(eq(groupMembers.userId, userId), eq(groupMembers.status, "in")))
    .orderBy(asc(groupMembers.groupId));
  for (const r of rows) {
    const g = await lockGroup(tx, r.id);
    if (g.status === "open") await dropPlace(tx, g, userId);
  }
}

// ── What people see ──────────────────────────────────────────

const photo = sql<string | null>`(select ${productPhotos.url} from ${productPhotos}
  where ${productPhotos.productId} = ${products.id} order by ${productPhotos.sort} limit 1)`;

export async function groupView(publicId: string, viewer: User) {
  if (!ID_RE.test(publicId)) throw gone();
  const [row] = await db
    .select({
      g: groups,
      name: products.name,
      productPublicId: products.publicId,
      active: products.status,
      photo,
      shop: shopCols,
      shopStatus: shops.status,
    })
    .from(groups)
    .innerJoin(products, eq(products.id, groups.productId))
    .innerJoin(shops, eq(shops.id, groups.shopId))
    .where(eq(groups.publicId, publicId));
  if (!row) throw gone();
  const g = row.g;
  const people = await db
    .select({ m: groupMembers, first: users.firstName, last: users.lastName })
    .from(groupMembers)
    .innerJoin(users, eq(users.id, groupMembers.userId))
    .where(and(eq(groupMembers.groupId, g.id), ne(groupMembers.status, "out")))
    .orderBy(asc(groupMembers.id));
  const mine = people.find((p) => p.m.userId === viewer.id)?.m;
  const versions = await db
    .select({ id: variants.id, options: variants.options, price: variants.priceSantim })
    .from(variants)
    .where(and(eq(variants.productId, g.productId), eq(variants.active, true)))
    .orderBy(asc(variants.id));
  const [zone] = mine?.zoneId
    ? await db
        .select({ name: deliveryZones.name })
        .from(deliveryZones)
        .where(eq(deliveryZones.id, mine.zoneId))
    : [];
  const [order] = mine?.orderId
    ? await db.select({ publicId: orders.publicId }).from(orders).where(eq(orders.id, mine.orderId))
    : [];
  const open = g.status === "open" && g.endsAt.getTime() > Date.now() && row.shopStatus === "open";
  return {
    id: g.publicId,
    /** For "Invite friends". */
    link: groupLink(env.TELEGRAM_BOT_USERNAME, g.publicId),
    status: g.status,
    canJoin: open && !mine && people.length < g.people,
    people: g.people,
    names: people.map((p) => (p.m.userId === viewer.id ? null : reviewerName(p.first, p.last))),
    endsAt: g.endsAt.toISOString(),
    offSantim: g.offSantim,
    item: { publicId: row.productPublicId, name: row.name, photoUrl: mediaUrl(row.photo) },
    versions: versions
      .filter((v) => v.price - g.offSantim >= 100)
      .map((v) => ({
        id: v.id,
        options: v.options,
        normalSantim: v.price,
        unitSantim: v.price - g.offSantim,
      })),
    shop: shopCard(row.shop, await isOn("verified")),
    mine: mine
      ? {
          status: mine.status,
          variantId: mine.variantId,
          unitSantim: mine.unitSantim,
          normalSantim: mine.normalSantim,
          fulfilment: mine.fulfilment,
          zoneName: zone?.name ?? null,
          orderId: order?.publicId ?? null,
        }
      : null,
    now: new Date().toISOString(),
  };
}

export async function myGroups(userId: number) {
  const rows = await db
    .select({
      g: groups,
      name: products.name,
      photo,
      status: groupMembers.status,
      unit: groupMembers.unitSantim,
      n: inGroup,
    })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .innerJoin(products, eq(products.id, groups.productId))
    .where(and(eq(groupMembers.userId, userId), inArray(groupMembers.status, ["in", "ordering"])))
    .orderBy(asc(groups.endsAt))
    .limit(50);
  return {
    groups: rows.map((r) => ({
      id: r.g.publicId,
      name: r.name,
      photoUrl: mediaUrl(r.photo),
      status: r.status,
      unitSantim: r.unit,
      left: Math.max(0, r.g.people - r.n),
      endsAt: r.g.endsAt.toISOString(),
    })),
    now: new Date().toISOString(),
  };
}

export async function shopGroups(shopId: ShopId) {
  const offers = await db
    .select({
      o: groupOffers,
      publicId: products.publicId,
      name: products.name,
      photo,
      low: sql<number>`(select min(${variants.priceSantim}) from ${variants} where ${variants.productId} = ${products.id} and ${variants.active})`.mapWith(
        Number,
      ),
    })
    .from(groupOffers)
    .innerJoin(products, eq(products.id, groupOffers.productId))
    .where(inShop(groupOffers.shopId, shopId, sql`${products.deletedAt} is null`))
    .orderBy(desc(groupOffers.updatedAt))
    .limit(200);
  const open = await db
    .select({ g: groups, name: products.name, n: inGroup })
    .from(groups)
    .innerJoin(products, eq(products.id, groups.productId))
    .where(inShop(groups.shopId, shopId, eq(groups.status, "open")))
    .orderBy(asc(groups.endsAt))
    .limit(100);
  const month = sql`(date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa')`;
  const [m] = await db.execute<{ full: number; sold: number; fresh: number }>(sql`
    select
      (select count(*) from groups where shop_id = ${shopId} and status = 'full' and closed_at >= ${month})::int as full,
      (select count(*) from orders where shop_id = ${shopId} and source = 'group' and status <> 'cancelled' and created_at >= ${month})::int as sold,
      (select count(distinct o.buyer_id) from orders o where o.shop_id = ${shopId} and o.source = 'group' and o.status <> 'cancelled' and o.created_at >= ${month}
        and not exists (select 1 from orders e where e.shop_id = o.shop_id and e.buyer_id = o.buyer_id and e.id < o.id))::int as fresh`);
  return {
    allowed: await planAllows(shopId, "group"),
    on: await isOn("group_buy"),
    offers: offers.map((r) => ({
      productId: r.publicId,
      name: r.name,
      photoUrl: mediaUrl(r.photo),
      lowestSantim: r.low,
      offSantim: r.o.offSantim,
      people: r.o.people,
      hours: r.o.hours,
      near: r.o.near,
      active: r.o.active,
    })),
    groups: open.map((r) => ({
      id: r.g.publicId,
      name: r.name,
      joined: r.n,
      people: r.g.people,
      endsAt: r.g.endsAt.toISOString(),
    })),
    month: { full: Number(m!.full), sold: Number(m!.sold), newBuyers: Number(m!.fresh) },
    now: new Date().toISOString(),
  };
}
