import { eq, sql } from "drizzle-orm";
import { db, type Conn } from "../db";
import { buyerBlocks, users } from "../db/schema";
import type { TelegramUser } from "../lib/telegram/init-data";

export type User = typeof users.$inferSelect;
export type Language = "am" | "en" | "om";

/** Creates or refreshes the user from Telegram's verified data. Never touches language or phone. */
export async function upsertTelegramUser(tg: TelegramUser, conn: Conn = db): Promise<User> {
  const values = {
    id: tg.id,
    firstName: tg.first_name.slice(0, 128),
    lastName: tg.last_name?.slice(0, 128) ?? null,
    username: tg.username?.slice(0, 64) ?? null,
  };
  const [row] = await conn
    .insert(users)
    .values({ ...values, canMessage: tg.allows_write_to_pm === true })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        ...values,
        // Telegram reports this only when it is true; never turn it off from here.
        canMessage: tg.allows_write_to_pm === true ? true : sql`${users.canMessage}`,
        // Allowed again (for example after unblocking the bot): reachable again, as setCanMessage(true).
        unreachableAt: tg.allows_write_to_pm === true ? null : sql`${users.unreachableAt}`,
        updatedAt: sql`now()`,
      },
    })
    .returning();
  return row!;
}

export async function getUser(id: number, conn: Conn = db): Promise<User | undefined> {
  const [row] = await conn.select().from(users).where(eq(users.id, id));
  return row;
}

/** Forgets the delivery address remembered at checkout (Settings → Saved address → Remove). */
export async function clearSavedAddress(id: number): Promise<void> {
  await db
    .update(users)
    .set({ savedAddress: null, updatedAt: sql`now()` })
    .where(eq(users.id, id));
}

export async function setLanguage(id: number, language: Language): Promise<void> {
  await db
    .update(users)
    .set({ language, updatedAt: sql`now()` })
    .where(eq(users.id, id));
}

/** Only call with a phone proven to belong to this account (bot contact or signed response). */
export async function setVerifiedPhone(id: number, phone: string, conn: Conn = db): Promise<void> {
  const run = async (tx: Conn) => {
    // The same lock as blocking and unblocking on all shops, so a number checked at that
    // moment can't slip past either of them.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:platform-block'))`);
    const [before] = await tx
      .select({ phone: users.phone })
      .from(users)
      .where(eq(users.id, id))
      .for("update");
    await tx
      .update(users)
      .set({ phone, phoneVerifiedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(users.id, id));
    // Someone blocked on all shops who checks a NEW number: that number is blocked too, so it
    // can't be moved to a fresh Telegram account to order again (plan section 7). Sharing the
    // same number again changes nothing, so a number the super admin freed stays free.
    if (!before || before.phone === phone) return;
    await tx.execute(sql`
      insert into ${buyerBlocks} (shop_id, user_id, phone, reason, created_by)
      select null, ${id}, ${phone}, 'platform', null
      where exists (select 1 from ${buyerBlocks} where shop_id is null and user_id = ${id})
        and not exists (select 1 from ${buyerBlocks} where shop_id is null and user_id = ${id} and phone = ${phone})`);
  };
  if (conn === db) await db.transaction(run);
  else await run(conn);
}

export async function setCanMessage(id: number, canMessage: boolean, conn: Conn = db): Promise<void> {
  await conn
    .update(users)
    .set(canMessage ? { canMessage, unreachableAt: null } : { canMessage, unreachableAt: sql`now()` })
    .where(eq(users.id, id));
}
