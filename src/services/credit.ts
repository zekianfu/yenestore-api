/**
 * The credit book (ዱቤ): who took goods without paying yet, and who is late. What a person owes is
 * everything given minus everything paid back; money paid back settles the oldest debt first.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, type Conn, type Tx } from "../db";
import { auditLog, creditMoves, creditPeople, orders, users } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { both, dayBoth, etbBoth } from "../lib/say";
import { normalizeEtPhone } from "../lib/text";
import { addisToday } from "./admin-reports";
import { queueMessage } from "./queue";
import { keepSaved, savedBefore } from "./saved-once";
import type { Shop } from "./shops";

const MAX_PEOPLE = 2000;
/** At most one reminder per person in this many days, so a shop can't pester anyone. */
export const REMIND_EVERY_DAYS = 3;

const bad = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

interface Given {
  santim: number;
  due: string | null;
}

/** How much of the debt is past its day, and the next day something should be paid. Oldest first. */
export function lateness(given: Given[], paid: number, today: string) {
  let left = paid;
  let late = 0;
  let lateSince: string | null = null;
  let nextDue: string | null = null;
  for (const g of given) {
    const covered = Math.min(left, g.santim);
    left -= covered;
    const open = g.santim - covered;
    if (open <= 0 || g.due === null) continue;
    if (g.due < today) {
      late += open;
      if (!lateSince || g.due < lateSince) lateSince = g.due;
    } else if (!nextDue || g.due < nextDue) nextDue = g.due;
  }
  return { lateSantim: late, lateSince, nextDue };
}

async function book(shopId: ShopId, conn: Conn = db) {
  const today = addisToday();
  const sums = await conn.execute<Record<string, unknown>>(sql`
    select p.id, p.name, p.phone, p.reminded_at,
           coalesce(sum(m.amount_santim) filter (where m.kind = 'given'), 0) as given,
           coalesce(sum(m.amount_santim) filter (where m.kind = 'paid'), 0) as paid,
           max(m.created_at) as last_at
    from ${creditPeople} p
    left join ${creditMoves} m on m.person_id = p.id and m.shop_id = p.shop_id and m.voided_at is null
    where p.shop_id = ${shopId} group by p.id`);
  const owing = sums.filter((s) => Number(s.given) > Number(s.paid)).map((s) => Number(s.id));
  const rows = owing.length
    ? await conn
        .select({ personId: creditMoves.personId, santim: creditMoves.amountSantim, due: creditMoves.dueDay })
        .from(creditMoves)
        .where(
          inShop(
            creditMoves.shopId,
            shopId,
            inArray(creditMoves.personId, owing),
            eq(creditMoves.kind, "given"),
            isNull(creditMoves.voidedAt),
          ),
        )
        .orderBy(asc(creditMoves.day), asc(creditMoves.id))
    : [];
  const byPerson = new Map<number, Given[]>();
  for (const r of rows) byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r]);
  return sums.map((s) => ({
    id: Number(s.id),
    name: String(s.name),
    phone: (s.phone as string | null) ?? null,
    remindedAt: s.reminded_at ? new Date(s.reminded_at as string) : null,
    lastAt: s.last_at ? new Date(s.last_at as string) : null,
    owesSantim: Number(s.given) - Number(s.paid),
    ...lateness(byPerson.get(Number(s.id)) ?? [], Number(s.paid), today),
  }));
}

export async function creditTotals(shopId: ShopId, conn: Conn = db) {
  const people = (await book(shopId, conn)).filter((p) => p.owesSantim > 0);
  const late = people.filter((p) => p.lateSantim > 0);
  return {
    people: people.length,
    owedSantim: people.reduce((a, p) => a + p.owesSantim, 0),
    latePeople: late.length,
    lateSantim: late.reduce((a, p) => a + p.lateSantim, 0),
    lateNames: late.sort((a, b) => b.lateSantim - a.lateSantim).map((p) => p.name),
  };
}

/**
 * Who can be reminded by the bot: only someone who bought from this very shop with that (confirmed)
 * phone. Otherwise a shop could make the bot write to any number it types in.
 */
async function reachable(shopId: ShopId, phones: string[], conn: Conn = db): Promise<Map<string, number>> {
  if (phones.length === 0) return new Map();
  const rows = await conn
    .select({ id: users.id, phone: users.phone })
    .from(users)
    .where(
      and(
        inArray(users.phone, phones),
        eq(users.canMessage, true),
        isNull(users.unreachableAt),
        sql`exists (select 1 from ${orders} where ${orders.shopId} = ${shopId} and ${orders.buyerId} = ${users.id})`,
      ),
    );
  return new Map(rows.map((r) => [r.phone!, r.id]));
}

const remindable = (at: Date | null) => !at || Date.now() - at.getTime() > REMIND_EVERY_DAYS * 86_400_000;

export async function creditBook(shopId: ShopId) {
  const people = await book(shopId);
  const owing = people.filter((p) => p.owesSantim > 0);
  const byBot = await reachable(
    shopId,
    owing.flatMap((p) => (p.phone ? [p.phone] : [])),
  );
  const latest = await db
    .select({
      id: creditMoves.id,
      personId: creditMoves.personId,
      name: creditPeople.name,
      kind: creditMoves.kind,
      amountSantim: creditMoves.amountSantim,
      day: creditMoves.day,
    })
    .from(creditMoves)
    .innerJoin(creditPeople, eq(creditPeople.id, creditMoves.personId))
    .where(inShop(creditMoves.shopId, shopId, isNull(creditMoves.voidedAt)))
    .orderBy(desc(creditMoves.id))
    .limit(5);
  const [back] = await db.execute<{ santim: string }>(sql`
    select coalesce(sum(amount_santim), 0) as santim from ${creditMoves}
    where shop_id = ${shopId} and kind = 'paid' and voided_at is null and day >= ${`${addisToday().slice(0, 8)}01`}`);
  return {
    paidBackSantim: Number(back!.santim),
    latest,
    owedSantim: owing.reduce((a, p) => a + p.owesSantim, 0),
    lateSantim: owing.reduce((a, p) => a + p.lateSantim, 0),
    people: people
      .map((p) => ({
        id: p.id,
        name: p.name,
        phone: p.phone,
        owesSantim: p.owesSantim,
        lateSantim: p.lateSantim,
        lateSince: p.lateSince,
        nextDue: p.nextDue,
        canRemind: p.owesSantim > 0 && p.phone !== null && byBot.has(p.phone) && remindable(p.remindedAt),
        remindedAt: p.remindedAt,
        lastAt: p.lastAt,
      }))
      .sort(
        (a, b) =>
          b.lateSantim - a.lateSantim ||
          Number(b.owesSantim > 0) - Number(a.owesSantim > 0) ||
          (a.nextDue ?? "9").localeCompare(b.nextDue ?? "9") ||
          b.owesSantim - a.owesSantim,
      ),
  };
}

export async function creditPerson(shopId: ShopId, id: number) {
  const person = (await creditBook(shopId)).people.find((p) => p.id === id);
  if (!person) throw new ApiError(404, "not_found", "This person isn't in your credit book.");
  const moves = await db
    .select({
      id: creditMoves.id,
      kind: creditMoves.kind,
      amountSantim: creditMoves.amountSantim,
      day: creditMoves.day,
      dueDay: creditMoves.dueDay,
      paidWith: creditMoves.paidWith,
      saleId: creditMoves.saleId,
      note: creditMoves.note,
    })
    .from(creditMoves)
    .where(inShop(creditMoves.shopId, shopId, eq(creditMoves.personId, id), isNull(creditMoves.voidedAt)))
    .orderBy(desc(creditMoves.day), desc(creditMoves.id))
    .limit(200);
  return { ...person, moves };
}

// ── Writing ──────────────────────────────────────────────────

export type PersonRef = { id: number } | { name: string; phone?: string | null };

export const cleanName = (name: string) => name.trim().replace(/\s+/g, " ").slice(0, 80);

/** The person, found by phone if they are in the book already, or added. Locked for the caller. */
export async function personFor(tx: Tx, shopId: ShopId, actorId: number, ref: PersonRef): Promise<number> {
  if ("id" in ref) {
    const [p] = await tx
      .select({ id: creditPeople.id })
      .from(creditPeople)
      .where(inShop(creditPeople.shopId, shopId, eq(creditPeople.id, ref.id)))
      .for("update");
    if (!p) throw new ApiError(404, "not_found", "This person isn't in your credit book.");
    return p.id;
  }
  const name = cleanName(ref.name);
  if (name.length < 2) throw bad("name", "Write the person's name.");
  const typed = ref.phone?.trim();
  const phone = typed ? normalizeEtPhone(typed) : null;
  if (typed && !phone) throw bad("phone", "Type an Ethiopian mobile number, like 0911 23 45 67.");
  // One at a time per shop, so two sales can't add the same person twice.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yenestore:credit:${shopId}`}))`);
  if (phone) {
    const [known] = await tx
      .select({ id: creditPeople.id })
      .from(creditPeople)
      .where(inShop(creditPeople.shopId, shopId, eq(creditPeople.phone, phone)))
      .for("update");
    if (known) return known.id;
  }
  const [all] = await tx.execute<{ n: number }>(
    sql`select count(*)::int as n from ${creditPeople} where shop_id = ${shopId}`,
  );
  if ((all?.n ?? 0) >= MAX_PEOPLE) throw new ApiError(409, "conflict", "The credit book is full.");
  const [p] = await tx
    .insert(creditPeople)
    .values({ shopId, name, phone, createdBy: actorId })
    .returning({ id: creditPeople.id });
  return p!.id;
}

async function owed(tx: Tx, shopId: ShopId, personId: number): Promise<number> {
  const [r] = await tx.execute<{ santim: string }>(sql`
    select coalesce(sum(case when kind = 'given' then amount_santim else -amount_santim end), 0) as santim
    from ${creditMoves} where shop_id = ${shopId} and person_id = ${personId} and voided_at is null`);
  return Number(r?.santim ?? 0);
}

/** Writes in a debt from before (not a sale today: nothing is added to sales). */
export async function giveCredit(
  shopId: ShopId,
  actorId: number,
  input: {
    person: PersonRef;
    amountSantim: number;
    dueDay?: string | null;
    note?: string | null;
    clientKey?: string;
  },
) {
  return db.transaction(async (tx) => {
    const before = await savedBefore(tx, shopId, input.clientKey);
    if (before) return { id: before.id! };
    const personId = await personFor(tx, shopId, actorId, input.person);
    await tx.insert(creditMoves).values({
      shopId,
      personId,
      kind: "given",
      amountSantim: input.amountSantim,
      day: addisToday(),
      dueDay: input.dueDay ?? null,
      note: input.note?.trim().slice(0, 200) || null,
      createdBy: actorId,
    });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.credit",
      target: `person:${personId}`,
      data: { amountSantim: input.amountSantim },
    });
    await keepSaved(tx, shopId, input.clientKey, personId);
    return { id: personId };
  });
}

export async function receivePayment(
  shopId: ShopId,
  actorId: number,
  personId: number,
  input: { amountSantim: number; paidWith: "cash" | "telebirr" | "bank"; clientKey?: string },
) {
  await db.transaction(async (tx) => {
    if (await savedBefore(tx, shopId, input.clientKey)) return;
    await personFor(tx, shopId, actorId, { id: personId });
    if (input.amountSantim > (await owed(tx, shopId, personId)))
      throw bad("amountSantim", "This is more than they owe.");
    await tx.insert(creditMoves).values({
      shopId,
      personId,
      kind: "paid",
      amountSantim: input.amountSantim,
      paidWith: input.paidWith,
      day: addisToday(),
      createdBy: actorId,
    });
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.credit_paid",
      target: `person:${personId}`,
      data: { amountSantim: input.amountSantim },
    });
  });
}

/** Takes back a line written by mistake. One that came from a sale goes with that sale. */
export async function voidMove(shopId: ShopId, actorId: number, personId: number, moveId: number) {
  await db.transaction(async (tx) => {
    await personFor(tx, shopId, actorId, { id: personId });
    const [m] = await tx
      .select()
      .from(creditMoves)
      .where(
        inShop(
          creditMoves.shopId,
          shopId,
          eq(creditMoves.id, moveId),
          eq(creditMoves.personId, personId),
          isNull(creditMoves.voidedAt),
        ),
      );
    if (!m) throw new ApiError(404, "not_found", "This line was already taken back.");
    if (m.saleId !== null)
      throw new ApiError(409, "conflict", "This came from a sale. Take the sale back instead.");
    await voidGiven(tx, shopId, actorId, m);
    await tx.insert(auditLog).values({
      shopId,
      actorUserId: actorId,
      action: "money.credit_void",
      target: `person:${personId}`,
      data: { amountSantim: m.amountSantim, kind: m.kind },
    });
  });
}

/** Takes back one line, unless the person already paid it. The person row is locked by the caller. */
export async function voidGiven(
  tx: Tx,
  shopId: ShopId,
  actorId: number,
  m: Pick<typeof creditMoves.$inferSelect, "id" | "kind" | "amountSantim" | "personId">,
) {
  if (m.kind === "given" && (await owed(tx, shopId, m.personId)) < m.amountSantim)
    throw new ApiError(409, "conflict", "They already paid some of this back. Take that payment back first.");
  await tx
    .update(creditMoves)
    .set({ voidedAt: sql`now()`, voidedBy: actorId })
    .where(inShop(creditMoves.shopId, shopId, eq(creditMoves.id, m.id)));
}

/** A polite message from the bot, in the person's own language. */
export async function remind(shop: Shop, shopId: ShopId, actorId: number, personId: number) {
  await db.transaction(async (tx) => {
    await personFor(tx, shopId, actorId, { id: personId });
    const p = (await book(shopId, tx)).find((x) => x.id === personId)!;
    if (p.owesSantim <= 0) throw new ApiError(409, "conflict", "They owe nothing now.");
    if (!remindable(p.remindedAt))
      throw new ApiError(
        409,
        "conflict",
        "They were reminded in the last 3 days. Wait a little, or call them.",
      );
    const userId = p.phone ? (await reachable(shopId, [p.phone], tx)).get(p.phone) : undefined;
    if (userId === undefined)
      throw new ApiError(409, "conflict", "The bot can't write to this person. Please call them.");
    const amount = etbBoth(p.owesSantim);
    const due = p.lateSince ?? p.nextDue;
    const day = due ? dayBoth(new Date(`${due}T12:00:00+03:00`)) : null;
    await queueMessage(tx, {
      chatId: userId,
      dedupeKey: `credit${personId}:remind:${addisToday()}`,
      text: both(
        `A reminder from ${shop.name}: you have ${amount.en} left to pay${day ? `, due ${day.en}` : ""}.` +
          `\n\nIf you already paid, please tell the shop${shop.phone ? ` (${shop.phone})` : ""}.`,
        `ከ${shop.name} የተላከ ማስታወሻ፦ ያልተከፈለ ${amount.am} አለዎት${day ? `፤ የመክፈያ ቀን ${day.am}` : ""}።` +
          `\n\nአስቀድመው ከከፈሉ እባክዎ ሱቁን ያሳውቁ${shop.phone ? ` (${shop.phone})` : ""}።`,
      ),
    });
    await tx
      .update(creditPeople)
      .set({ remindedAt: sql`now()` })
      .where(inShop(creditPeople.shopId, shopId, eq(creditPeople.id, personId)));
  });
}
