import { and, eq, or, sql } from "drizzle-orm";
import type { Tx } from "../db";
import { auditLog, shopMembers } from "../db/schema";
import { ApiError } from "../lib/errors";

/** On the shop's team now, or ever before (joined or was removed): staff decisions about it go to someone else. */
export async function onOrWasOnTeam(tx: Tx, shopId: number, staffId: number): Promise<boolean> {
  const [now] = await tx
    .select({ u: shopMembers.userId })
    .from(shopMembers)
    .where(and(eq(shopMembers.shopId, shopId), eq(shopMembers.userId, staffId)))
    .limit(1);
  if (now) return true;
  const [before] = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.shopId, shopId),
        or(
          and(eq(auditLog.action, "team.join"), eq(auditLog.actorUserId, staffId)),
          and(eq(auditLog.action, "team.remove"), eq(auditLog.target, `user:${staffId}`)),
          // A deleted shop's team is kept in the record of the delete.
          and(
            eq(auditLog.action, "platform.shop_delete"),
            sql`${auditLog.data} @> ${JSON.stringify({ team: [{ userId: staffId }] })}::jsonb`,
          ),
        ),
      ),
    )
    .limit(1);
  return !!before;
}

/**
 * Yene Store staff never decide about a shop they work or worked for: its payments, badge,
 * reviews and reported items go to another staff member.
 */
export async function refuseOwnShop(tx: Tx, shopId: number, staffId: number, message: string) {
  if (await onOrWasOnTeam(tx, shopId, staffId)) throw new ApiError(403, "forbidden", message);
}
