/**
 * Reports (26 December): a buyer tells Yene Store that a shop or one of its items looks wrong.
 *
 * - Anyone signed in may report a shop that buyers can see, or one of its shown items, except the
 *   shop's own team. One open report per person per shop or item: a second tap says "already sent".
 * - Platform staff read them on the admin Reports page. Any staff member may close a report with a
 *   short outcome. Moderators (super admin, support) may also hide a reported item: the shop can't
 *   show it again until staff allow it. Pausing a shop stays on the shop page (super admin only).
 * - Every staff action is recorded in the audit log.
 */
import { and, count, desc, eq, lt, sql } from "drizzle-orm";
import { db, type Tx } from "../db";
import { refuseOwnShop } from "./own-shop";
import { REPORT_REASONS, auditLog, products, reports, shopMembers, shops, users } from "../db/schema";
import { inShop } from "../db/scope";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { cutText } from "../lib/text";
import { DELETED_NAME } from "./account";
import { queueMessage } from "./queue";
import { shortName } from "./reviews";
import { resolveVisibleShop } from "./shops";

export type ReportReason = (typeof REPORT_REASONS)[number];
const PAGE = 30;

const clean = (v: string | null | undefined, max: number) => {
  const s = cutText((v ?? "").replace(/\s+/g, " ").trim(), max).trim();
  return s || null;
};

export async function createReport(
  userId: number,
  code: string,
  productPublicId: string | null,
  reason: ReportReason,
  note: string | null | undefined,
): Promise<{ already: boolean }> {
  const { shopId } = await resolveVisibleShop(code);
  let productId: number | null = null;
  if (productPublicId) {
    const [p] = await db
      .select({ id: products.id })
      .from(products)
      .where(
        inShop(
          products.shopId,
          shopId,
          eq(products.publicId, productPublicId),
          eq(products.status, "active"),
        ),
      );
    if (!p) throw new ApiError(404, "not_found", "Item not found.");
    productId = p.id;
  }
  const [member] = await db
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(inShop(shopMembers.shopId, shopId, eq(shopMembers.userId, userId)));
  if (member) throw new ApiError(403, "forbidden", "You can't report your own shop.");

  const inserted = await db
    .insert(reports)
    .values({ reporterId: userId, shopId, productId, reason, note: clean(note, 500) })
    .onConflictDoNothing()
    .returning({ id: reports.id });
  return { already: inserted.length === 0 };
}

const same = sql<number>`(
  select count(*)::int from ${reports} r2
  where r2.status = 'open' and r2.shop_id = ${reports.shopId}
    and r2.product_id is not distinct from ${reports.productId}
)`;

function rowsQuery() {
  return db
    .select({
      r: reports,
      shopName: shops.name,
      shopCode: shops.code,
      shopStatus: shops.status,
      productName: products.name,
      productPublicId: products.publicId,
      productStatus: products.status,
      productHiddenAt: products.platformHiddenAt,
      productHiddenReason: products.platformHiddenReason,
      productDeletedAt: products.deletedAt,
      reporterFirst: users.firstName,
      reporterLast: users.lastName,
      reporterForgotten: users.forgottenAt,
      openOnSame: same,
    })
    .from(reports)
    .innerJoin(shops, eq(shops.id, reports.shopId))
    .innerJoin(users, eq(users.id, reports.reporterId))
    .leftJoin(products, and(eq(products.shopId, reports.shopId), eq(products.id, reports.productId)));
}

type Row = Awaited<ReturnType<ReturnType<typeof rowsQuery>["where"]>>[number];

function view(x: Row) {
  return {
    id: x.r.id,
    status: x.r.status,
    reason: x.r.reason,
    note: x.r.note,
    outcome: x.r.outcome,
    createdAt: x.r.createdAt,
    closedAt: x.r.closedAt,
    // Every staff role sees "Hana T.": the first-name field often holds the whole name.
    reporter:
      x.reporterForgotten && x.r.createdAt <= x.reporterForgotten
        ? DELETED_NAME
        : shortName(x.reporterFirst, x.reporterLast),
    openOnSame: x.openOnSame,
    shop: { id: x.r.shopId, name: x.shopName, code: x.shopCode, status: x.shopStatus },
    product:
      x.r.productId === null
        ? null
        : {
            id: x.r.productId,
            name: x.productName ?? "",
            publicId: x.productPublicId ?? "",
            status: x.productStatus,
            hiddenByStaff: x.productHiddenAt !== null,
            hiddenReason: x.productHiddenReason,
            deletedByShop: x.productDeletedAt !== null,
          },
  };
}

export async function listReports(status: "open" | "closed", after?: number) {
  const page = await rowsQuery()
    .where(and(eq(reports.status, status), after ? lt(reports.id, after) : undefined))
    .orderBy(desc(reports.id))
    .limit(PAGE + 1);
  const more = page.length > PAGE;
  const list = page.slice(0, PAGE).map(view);
  return { reports: list, next: more ? list[list.length - 1]!.id : null };
}

export async function openReportCount(): Promise<number> {
  const [row] = await db.select({ n: count() }).from(reports).where(eq(reports.status, "open"));
  return row?.n ?? 0;
}

export async function getReport(id: number) {
  const [row] = await rowsQuery().where(eq(reports.id, id));
  if (!row) throw new ApiError(404, "not_found", "Report not found.");
  return view(row);
}

/** Closes one report with what was done (or "nothing wrong"). */
/** Not about a shop the staff member works or worked for, and not a report they sent themselves. */
async function refuseOwnReport(tx: Tx, r: { shopId: number; reporterId: number | null }, staffId: number) {
  if (r.reporterId === staffId)
    throw new ApiError(
      403,
      "forbidden",
      "Another staff member must handle reports about a shop you work or worked for, or that you sent.",
    );
  await refuseOwnShop(
    tx,
    r.shopId,
    staffId,
    "Another staff member must handle reports about a shop you work or worked for, or that you sent.",
  );
}

export async function closeReport(id: number, staffId: number, outcome: string | undefined) {
  const why = clean(outcome, 300);
  if (!why || why.length < 3)
    throw new ApiError(422, "validation_failed", "Write what was done.", { outcome: "Needed" });
  await db.transaction(async (tx) => {
    const [r] = await tx.select().from(reports).where(eq(reports.id, id)).for("update");
    if (!r) throw new ApiError(404, "not_found", "Report not found.");
    await refuseOwnReport(tx, r, staffId);
    if (r.status !== "open") throw new ApiError(409, "conflict", "This report is already closed.");
    await tx
      .update(reports)
      .set({ status: "closed", outcome: why, closedBy: staffId, closedAt: sql`now()` })
      .where(eq(reports.id, id));
    await tx.insert(auditLog).values({
      shopId: r.shopId,
      actorUserId: staffId,
      action: "report.close",
      target: `report:${id}`,
      data: { outcome: why },
    });
  });
}

/**
 * Hides the reported item from buyers, closes every open report about it, and tells the owner why.
 * The shop can't show it again until staff allow it (allowProduct).
 */
export async function hideReportedProduct(id: number, staffId: number, reason: string | undefined) {
  const why = clean(reason, 300);
  if (!why || why.length < 5)
    throw new ApiError(422, "validation_failed", "Write a short reason for the shop.", { reason: "Needed" });
  await db.transaction(async (tx) => {
    // The item first, then its open reports in id order: two staff hiding the same item from
    // different reports then queue up instead of deadlocking.
    const [r] = await tx.select().from(reports).where(eq(reports.id, id));
    if (!r) throw new ApiError(404, "not_found", "Report not found.");
    await refuseOwnReport(tx, r, staffId);
    if (r.productId === null) throw new ApiError(409, "conflict", "This report is about the whole shop.");
    const [p] = await tx
      .select()
      .from(products)
      .where(and(eq(products.shopId, r.shopId), eq(products.id, r.productId)))
      .for("update");
    if (!p) throw new ApiError(404, "not_found", "Item not found.");
    if (p.deletedAt) throw new ApiError(409, "conflict", "The shop already deleted this item.");
    if (p.platformHiddenAt) throw new ApiError(409, "conflict", "Yene Store already hid this item.");
    await tx
      .select({ id: reports.id })
      .from(reports)
      .where(and(eq(reports.status, "open"), eq(reports.shopId, r.shopId), eq(reports.productId, p.id)))
      .orderBy(reports.id)
      .for("update");
    await tx
      .update(products)
      .set({
        status: "hidden",
        platformHiddenAt: sql`now()`,
        platformHiddenReason: why,
        updatedAt: sql`now()`,
      })
      .where(eq(products.id, p.id));
    await tx
      .update(reports)
      .set({
        status: "closed",
        outcome: cutText(`Item hidden: ${why}`, 300),
        closedBy: staffId,
        closedAt: sql`now()`,
      })
      .where(and(eq(reports.status, "open"), eq(reports.shopId, r.shopId), eq(reports.productId, p.id)));
    await tx.insert(auditLog).values({
      shopId: r.shopId,
      actorUserId: staffId,
      action: "product.platform_hide",
      target: `product:${p.id}`,
      data: { reason: why, report: id },
    });
    const [shop] = await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, r.shopId));
    const owners = await tx
      .select({ userId: shopMembers.userId })
      .from(shopMembers)
      .where(and(eq(shopMembers.shopId, r.shopId), eq(shopMembers.role, "owner")));
    for (const o of owners)
      await queueMessage(tx, {
        chatId: o.userId,
        text: both(
          cutText(
            `Yene Store hid "${p.name}" in ${shop!.name} after a buyer's report.\n\nWhy: ${why}\n\n` +
              "Buyers can't see it now. To ask about it, write to Yene Store.",
            3500,
          ),
          cutText(
            `የኔ ስቶር ከአንድ ገዢ ሪፖርት በኋላ በ${shop!.name} ያለውን «${p.name}» ደብቆታል።\n\nምክንያት፦ ${why}\n\n` +
              "አሁን ገዢዎች አያዩትም። ስለዚህ ለመጠየቅ ለየኔ ስቶር ይጻፉ።",
            3500,
          ),
        ),
      });
  });
}

/** Lets the shop show an item staff hid. It stays hidden until the shop shows it again. */
export async function allowProduct(productId: number, staffId: number) {
  await db.transaction(async (tx) => {
    const [p] = await tx.select().from(products).where(eq(products.id, productId)).for("update");
    if (!p) throw new ApiError(404, "not_found", "Item not found.");
    await refuseOwnShop(
      tx,
      p.shopId,
      staffId,
      "Another staff member must allow an item from a shop you work or worked for.",
    );
    if (p.deletedAt) throw new ApiError(409, "conflict", "The shop already deleted this item.");
    if (!p.platformHiddenAt) throw new ApiError(409, "conflict", "Yene Store didn't hide this item.");
    await tx
      .update(products)
      .set({ platformHiddenAt: null, platformHiddenReason: null, updatedAt: sql`now()` })
      .where(eq(products.id, p.id));
    await tx.insert(auditLog).values({
      shopId: p.shopId,
      actorUserId: staffId,
      action: "product.platform_allow",
      target: `product:${p.id}`,
    });
    const [shop] = await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, p.shopId));
    const owners = await tx
      .select({ userId: shopMembers.userId })
      .from(shopMembers)
      .where(and(eq(shopMembers.shopId, p.shopId), eq(shopMembers.role, "owner")));
    for (const o of owners)
      await queueMessage(tx, {
        chatId: o.userId,
        text: both(
          cutText(
            `Yene Store checked "${p.name}" in ${shop!.name} again. You can show it to buyers again from Products.`,
            3500,
          ),
          cutText(
            `የኔ ስቶር በ${shop!.name} ያለውን «${p.name}» እንደገና አይቶታል። ከ«ምርቶች» ገጽ ለገዢዎች እንደገና ማሳየት ይችላሉ።`,
            3500,
          ),
        ),
      });
  });
}
