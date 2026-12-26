import { eq, like } from "drizzle-orm";
import { db } from "../db";
import { auditLog, platformStaff, users } from "../db/schema";
import { lockStaff } from "./admin-staff";

export type FirstAdminResult = "granted" | "already_staffed" | "no_account";

/**
 * FIRST_SUPER_ADMIN: makes the very first super admin on a fresh database, where nobody can sign
 * in to the Staff page yet and the host offers no way to run scripts/platform-staff.ts. It acts
 * only on a database where staff were never set at all (no super admin, and no staff change ever
 * recorded), so a leftover setting can never add a second super admin or bring a removed one
 * back. The person must have opened the Mini App once (their account exists).
 */
export async function grantFirstSuperAdmin(userId: number): Promise<FirstAdminResult> {
  return db.transaction(async (tx) => {
    await lockStaff(tx);
    const [admin] = await tx
      .select({ id: platformStaff.userId })
      .from(platformStaff)
      .where(eq(platformStaff.role, "super_admin"))
      .limit(1);
    if (admin) return "already_staffed";
    const [history] = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(like(auditLog.action, "platform.staff%"))
      .limit(1);
    if (history) return "already_staffed";
    const [u] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!u) return "no_account";
    const [before] = await tx
      .select({ role: platformStaff.role })
      .from(platformStaff)
      .where(eq(platformStaff.userId, userId));
    await tx
      .insert(platformStaff)
      .values({ userId, role: "super_admin" })
      .onConflictDoUpdate({ target: platformStaff.userId, set: { role: "super_admin" } });
    await tx.insert(auditLog).values({
      action: "platform.staff_set",
      target: `user:${userId}`,
      data: { role: "super_admin", before: before?.role ?? null, via: "FIRST_SUPER_ADMIN" },
    });
    return "granted";
  });
}
