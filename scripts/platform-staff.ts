/**
 * Adds, changes or removes a Yene Store staff member from the server (plan section 4.3).
 * Day to day this is done on the super admin's Staff page (step 3d-4); this command is for the
 * very first super admin, or to recover if no super admin can sign in. Run with the person's
 * Telegram id:
 *   npx tsx scripts/platform-staff.ts <telegram id> super_admin|reviewer|support
 *   npx tsx scripts/platform-staff.ts <telegram id> remove
 * The person must have opened the Mini App once, so their account exists.
 */
import "../src/config/load-dotenv";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db";
import { auditLog, PLATFORM_ROLES, platformStaff, users, type PlatformRole } from "../src/db/schema";
import { dropStaffMessages, lockStaff, revokeInvitesBy } from "../src/services/admin-staff";

async function main() {
  const [idArg, roleArg] = process.argv.slice(2);
  const id = Number(idArg);
  if (!Number.isSafeInteger(id) || id <= 0 || !roleArg) throw new Error("usage: <telegram id> <role>|remove");
  const [u] = await db
    .select({ id: users.id, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, id));
  if (!u) throw new Error("No account with that Telegram id yet. They must open the Mini App once first.");
  // Same rules as the Staff page: under the staff lock, waiting staff messages the person no
  // longer gets are dropped, and a former super admin's invite links stop working.
  if (roleArg === "remove") {
    const gone = await db.transaction(async (tx) => {
      await lockStaff(tx);
      const rows = await tx.delete(platformStaff).where(eq(platformStaff.userId, id)).returning();
      await dropStaffMessages(tx, id, null);
      await revokeInvitesBy(tx, id);
      await tx.insert(auditLog).values({ action: "platform.staff_remove", target: `user:${id}` });
      return rows;
    });
    console.log(gone.length ? `✓ ${u.firstName} is no longer Yene Store staff` : "· they were not staff");
    return;
  }
  if (!(PLATFORM_ROLES as readonly string[]).includes(roleArg))
    throw new Error(`role must be one of ${PLATFORM_ROLES.join(", ")}`);
  const role = roleArg as PlatformRole;
  await db.transaction(async (tx) => {
    await lockStaff(tx);
    const [before] = await tx
      .select({ role: platformStaff.role })
      .from(platformStaff)
      .where(eq(platformStaff.userId, id));
    await tx
      .insert(platformStaff)
      .values({ userId: id, role })
      .onConflictDoUpdate({ target: platformStaff.userId, set: { role } });
    await dropStaffMessages(tx, id, role);
    if (before?.role === "super_admin" && role !== "super_admin") await revokeInvitesBy(tx, id);
    await tx.insert(auditLog).values({ action: "platform.staff_set", target: `user:${id}`, data: { role } });
  });
  console.log(`✓ ${u.firstName} is now ${role}`);
}

main()
  .then(() => sql.end())
  .catch(async (err) => {
    console.error("✗", err instanceof Error ? err.message : err);
    await sql.end();
    process.exit(1);
  });
