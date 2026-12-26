import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { auditLog, platformStaff } from "../db/schema";
import { makeUser, resetDb } from "../test/fixtures";
import { grantFirstSuperAdmin } from "./first-admin";

beforeEach(resetDb);

const roleOf = async (userId: number) =>
  (await db.select().from(platformStaff).where(eq(platformStaff.userId, userId)))[0]?.role ?? null;

describe("FIRST_SUPER_ADMIN", () => {
  it("makes the person super admin on a database with no super admin, and records it", async () => {
    const owner = await makeUser();
    expect(await grantFirstSuperAdmin(owner.id)).toBe("granted");
    expect(await roleOf(owner.id)).toBe("super_admin");
    const [row] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.target, `user:${owner.id}`));
    expect(row?.action).toBe("platform.staff_set");
    expect(row?.data).toMatchObject({ role: "super_admin", via: "FIRST_SUPER_ADMIN" });
  });

  it("waits while the person has never opened the Mini App", async () => {
    expect(await grantFirstSuperAdmin(123_456_789)).toBe("no_account");
    expect(await db.select().from(platformStaff)).toHaveLength(0);
  });

  it("does nothing once any super admin exists, so a leftover setting can't add a second one", async () => {
    const [owner, other] = await Promise.all([makeUser(), makeUser()]);
    await db.insert(platformStaff).values({ userId: owner.id, role: "super_admin" });
    expect(await grantFirstSuperAdmin(other.id)).toBe("already_staffed");
    expect(await roleOf(other.id)).toBeNull();
  });

  it("can't bring back a super admin who was turned into a reviewer while another super admin runs things", async () => {
    const [owner, former] = await Promise.all([makeUser(), makeUser()]);
    await db.insert(platformStaff).values([
      { userId: owner.id, role: "super_admin" },
      { userId: former.id, role: "reviewer" },
    ]);
    expect(await grantFirstSuperAdmin(former.id)).toBe("already_staffed");
    expect(await roleOf(former.id)).toBe("reviewer");
  });

  it("never acts again once staff were ever set, even if the last super admin is removed by hand", async () => {
    const owner = await makeUser();
    expect(await grantFirstSuperAdmin(owner.id)).toBe("granted");
    await db.delete(platformStaff).where(eq(platformStaff.userId, owner.id));
    expect(await grantFirstSuperAdmin(owner.id)).toBe("already_staffed");
    expect(await roleOf(owner.id)).toBeNull();
  });

  it("two copies starting at once grant only once", async () => {
    const owner = await makeUser();
    const results = await Promise.all([grantFirstSuperAdmin(owner.id), grantFirstSuperAdmin(owner.id)]);
    expect(results.sort()).toEqual(["already_staffed", "granted"]);
    const audits = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.target, `user:${owner.id}`));
    expect(audits).toHaveLength(1);
  });
});
