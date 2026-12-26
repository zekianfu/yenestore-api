import { crc32, inflateRawSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { orders, outbox, platformStaff, shops } from "../db/schema";
import { sendOutbox, sendReport } from "../jobs/runner";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { parseRange } from "./admin-reports";
import { changeStatus, placeOrder } from "./orders";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const post = (path: string, user: User, data: unknown = {}) =>
  call(path, user, { method: "POST", body: JSON.stringify(data) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

let admin: User, reviewer: User, support: User, owner: User, x: User, y: User;
let A: TestShop, B: TestShop;

/** An order, with its times set by hand (UTC; Addis Ababa is 3 hours ahead). */
async function order(
  shop: TestShop,
  who: User,
  opts: { qty?: number; placed: string; delivered?: string; cancelled?: string; reason?: string },
) {
  const o = await placeOrder(shop.shop, shop.shopId, who, {
    items: [{ variantId: shop.variants[0]!, qty: opts.qty ?? 1, priceSantim: 100_000 }],
    fulfilment: "pickup",
  });
  // Confirmed takes the stock, so the hold limits never get in the way of these tests.
  await changeStatus(shop.shop, shop.shopId, o.id, "confirmed", { kind: "staff", userId: owner.id });
  await db
    .update(orders)
    .set({
      createdAt: new Date(opts.placed),
      ...(opts.delivered ? { status: "delivered", deliveredAt: new Date(opts.delivered) } : {}),
      ...(opts.cancelled
        ? { status: "cancelled", cancelledAt: new Date(opts.cancelled), cancelReason: opts.reason ?? "other" }
        : {}),
      ...(!opts.delivered && !opts.cancelled ? { status: "new" } : {}),
    })
    .where(eq(orders.id, o.id));
  return o;
}

/** Reads the files out of a zip, checking each one's checksum. */
function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const crc = buf.readUInt32LE(i + 14);
    const size = buf.readUInt32LE(i + 18);
    const nameLength = buf.readUInt16LE(i + 26);
    const extra = buf.readUInt16LE(i + 28);
    const name = buf.subarray(i + 30, i + 30 + nameLength).toString("utf8");
    const start = i + 30 + nameLength + extra;
    const raw = buf.subarray(start, start + size);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    expect(crc32(data), name).toBe(crc);
    out[name] = data.toString("utf8");
    i = start + size;
  }
  return out;
}

beforeEach(async () => {
  await resetDb();
  [admin, reviewer, support, owner, x, y] = await Promise.all([
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser(),
    makeUser({ name: "Abebe" }),
    makeUser({ name: "Sara" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
  A = await makeShop("bole-mobile", owner!, [{ name: "Phone case", priceSantim: 100_000, stock: 500 }], {
    name: "Bole Mobile",
    city: "Addis Ababa",
  });
  B = await makeShop("adama-style", owner!, [{ name: "Scarf", priceSantim: 100_000, stock: 500 }], {
    name: "Adama Style",
    city: "Adama",
  });
});

describe("who can see", () => {
  it("lets every staff role see reports and ask for the file, and nobody else", async () => {
    for (const u of [owner, x]) {
      expect((await call("/v1/admin/reports", u)).status).toBe(403);
      expect(
        (await post("/v1/admin/reports/excel", u, { from: "2026-12-01", to: "2026-12-31" })).status,
      ).toBe(403);
    }
    for (const u of [admin, reviewer, support]) expect((await call("/v1/admin/reports", u)).status).toBe(200);
    expect(await db.select().from(outbox)).toHaveLength(0);
  });
});

describe("dates", () => {
  it("refuses dates that aren't real, the wrong way round or too long", async () => {
    for (const q of [
      "from=2026-12-10&to=2026-12-01",
      "from=2026-02-30&to=2026-03-01",
      "from=abc&to=2026-03-01",
      "from=2025-01-01&to=2026-01-02", // 367 days
      "from=2023-12-31&to=2024-01-05",
    ])
      expect((await call(`/v1/admin/reports?${q}`, admin)).status, q).toBe(422);
    const year = await json(call("/v1/admin/reports?from=2025-01-01&to=2026-01-01", admin)); // 366 days
    expect(year.range.days).toBe(366);
  });

  it("starts at the first of this month in Addis Ababa when no dates are given", () => {
    // 21:30 UTC on 24 Dec is already 00:30 on 25 Dec in Addis Ababa.
    expect(parseRange(undefined, undefined, new Date("2026-12-24T21:30:00Z"))).toEqual({
      from: "2026-12-01",
      to: "2026-12-25",
      days: 25,
    });
    expect(parseRange("", "", new Date("2026-11-30T21:00:00Z"))).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-01",
    });
  });
});

describe("the numbers", () => {
  beforeEach(async () => {
    // x first ordered in November, so x isn't a first-time buyer in December.
    await order(B, x, { qty: 2, placed: "2026-11-20T08:00:00Z", delivered: "2026-12-01T10:00:00Z" });
    // 23:59 on 24 Dec in Addis; delivered 00:30 on 25 Dec in Addis.
    await order(A, x, { placed: "2026-12-24T20:59:00Z", delivered: "2026-12-24T21:30:00Z" });
    // 00:00 on 25 Dec in Addis; cancelled the same day.
    await order(A, y, {
      placed: "2026-12-24T21:00:00Z",
      cancelled: "2026-12-25T06:00:00Z",
      reason: "no_answer",
    });
    await order(B, y, { placed: "2026-12-25T09:00:00Z" });
  });

  it("counts each order on the right Addis Ababa day", async () => {
    const day24 = await json(call("/v1/admin/reports?from=2026-12-24&to=2026-12-24", admin));
    expect(day24.summary).toMatchObject({ placed: 1, delivered: 0, cancelled: 0, salesSantim: 0 });
    const day25 = await json(call("/v1/admin/reports?from=2026-12-25&to=2026-12-25", reviewer));
    expect(day25.summary).toMatchObject({ placed: 2, delivered: 1, cancelled: 1, salesSantim: 100_000 });
  });

  it("adds up a month: sales on delivery day, buyers, shops, cities, best sellers and cancellations", async () => {
    const r = await json(call("/v1/admin/reports?from=2026-12-01&to=2026-12-31", support));
    expect(r.unit).toBe("day");
    expect(r.summary).toMatchObject({
      placed: 3,
      delivered: 2,
      cancelled: 1,
      salesSantim: 300_000,
      averageSantim: 150_000,
      itemsSold: 3,
      buyers: 2,
      newBuyers: 1,
      shopsWithOrders: 2,
    });
    expect(r.periods).toHaveLength(31);
    const day = (d: string) => r.periods.find((p: { day: string }) => p.day === d);
    expect(day("2026-12-01")).toMatchObject({ placed: 0, delivered: 1, salesSantim: 200_000 });
    expect(day("2026-12-24")).toMatchObject({ placed: 1, delivered: 0 });
    expect(day("2026-12-25")).toMatchObject({ placed: 2, delivered: 1, cancelled: 1, salesSantim: 100_000 });
    expect(r.shops.count).toBe(2);
    expect(r.shops.rows.map((s: { name: string }) => s.name)).toEqual(["Adama Style", "Bole Mobile"]);
    expect(r.shops.rows[1]).toMatchObject({ placed: 2, delivered: 1, cancelled: 1, salesSantim: 100_000 });
    expect(r.cities.map((c: { city: string }) => c.city)).toEqual(["Adama", "Addis Ababa"]);
    // On 1 Dec Adama's only number is a delivery of a November order: the shop still counts.
    const first = await json(call("/v1/admin/reports?from=2026-12-01&to=2026-12-01", admin));
    expect(first.cities).toEqual([
      expect.objectContaining({ city: "Adama", shops: 1, placed: 0, delivered: 1 }),
    ]);
    expect(r.bestSellers[0]).toMatchObject({
      product: "Scarf",
      shopName: "Adama Style",
      qty: 2,
      salesSantim: 200_000,
    });
    expect(r.cancellations).toEqual([{ reason: "no_answer", orders: 1, valueSantim: 100_000 }]);
  });

  it("shows a long range by month", async () => {
    const r = await json(call("/v1/admin/reports?from=2026-01-01&to=2026-12-31", admin));
    expect(r.unit).toBe("month");
    expect(r.periods).toHaveLength(12);
    expect(r.periods[10]).toMatchObject({ day: "2026-11-01", placed: 1, delivered: 0 });
    expect(r.periods[11]).toMatchObject({ day: "2026-12-01", placed: 3, delivered: 2, salesSantim: 300_000 });
  });
});

describe("the Excel file", () => {
  it("queues one file for the person's own chat, once per minute, and refuses bad dates", async () => {
    const range = { from: "2026-12-01", to: "2026-12-31" };
    expect(await json(post("/v1/admin/reports/excel", reviewer, range))).toEqual({ queued: true });
    expect((await post("/v1/admin/reports/excel", reviewer, range)).status).toBe(200);
    expect(
      (await post("/v1/admin/reports/excel", reviewer, { from: "2026-12-31", to: "2026-12-01" })).status,
    ).toBe(422);
    const rows = await db.select().from(outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chatId: reviewer.id,
      method: "sendReport",
      payload: { from: "2026-12-01", to: "2026-12-31" },
    });
  });

  it("stops someone who asks too often", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++)
      codes.push(
        (await post("/v1/admin/reports/excel", support, { from: "2026-12-01", to: `2026-12-${10 + i}` }))
          .status,
      );
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 429]);
  });

  it("makes a real .xlsx with every sheet, full numbers for a super admin only, and text never run as a formula", async () => {
    await order(A, x, { placed: "2026-12-10T08:00:00Z", delivered: "2026-12-10T12:00:00Z" });
    await db
      .update(orders)
      .set({ buyerName: '=HYPERLINK("http://bad","x") & <Sara>' })
      .where(eq(orders.buyerId, x.id));
    const sent: { chatId: number; name: string; data: Buffer; caption?: string }[] = [];
    const api = {
      sendDocument: async (chatId: number | string, file: unknown, other?: { caption?: string }) => {
        const f = file as { filename?: string; fileData: Buffer };
        sent.push({
          chatId: Number(chatId),
          name: f.filename ?? "",
          data: f.fileData,
          caption: other?.caption,
        });
        return {} as never;
      },
    };
    const payload = { from: "2026-12-01", to: "2026-12-31" };
    expect(await sendReport(api as never, admin.id, payload)).toBe(true);
    expect(await sendReport(api as never, reviewer.id, payload)).toBe(true);

    const [full, part] = sent;
    expect(full!.name).toBe("yenestore-report-2026-12-01-to-2026-12-31.xlsx");
    expect(full!.caption).toContain("1 Dec 2026 to 31 Dec 2026");
    const files = unzip(full!.data);
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining([
        "[Content_Types].xml",
        "xl/workbook.xml",
        "xl/styles.xml",
        "xl/worksheets/sheet7.xml",
      ]),
    );
    expect(files["xl/workbook.xml"]).toContain('name="Orders"');
    const ordersSheet = files["xl/worksheets/sheet7.xml"]!;
    expect(ordersSheet).toContain(x.phone!);
    expect(ordersSheet).not.toContain("<f>");
    expect(ordersSheet).toContain("=HYPERLINK(&quot;http://bad&quot;,&quot;x&quot;) &amp; &lt;Sara&gt;");
    expect(ordersSheet).toContain("Bole Mobile");

    const masked = unzip(part!.data)["xl/worksheets/sheet7.xml"]!;
    expect(masked).not.toContain(x.phone!);
    expect(masked).toContain("••");
    // Other staff never get the buyer's full name, only the first word and one letter.
    expect(masked).not.toContain("&lt;Sara&gt;");
    // First word cut to 20 letters, then the second word's first letter.
    expect(masked).toContain("=HYPERLINK(&quot;http://b &amp;.");
    expect(masked).not.toContain("<f>");
  });

  it("names months the dates only partly cover", async () => {
    const sent: Buffer[] = [];
    const api = {
      sendDocument: async (_c: unknown, f: unknown) => (
        sent.push((f as { fileData: Buffer }).fileData),
        {} as never
      ),
    };
    expect(await sendReport(api as never, admin.id, { from: "2026-01-15", to: "2026-04-10" })).toBe(true);
    const sheet = unzip(sent[0]!)["xl/worksheets/sheet2.xml"]!;
    expect(sheet).toContain("Jan 2026 (from 15 Jan)");
    expect(sheet).toContain(">Feb 2026<");
    expect(sheet).toContain(">Mar 2026<");
    expect(sheet).toContain("Apr 2026 (to 10 Apr)");
  });

  it("sends messages first and at most one report per batch, giving the rest back", async () => {
    await db.insert(outbox).values([
      {
        chatId: admin.id,
        method: "sendReport",
        payload: { from: "2026-12-01", to: "2026-12-31" },
        dedupeKey: "r1",
      },
      {
        chatId: reviewer.id,
        method: "sendReport",
        payload: { from: "2026-12-01", to: "2026-12-31" },
        dedupeKey: "r2",
      },
      { chatId: owner.id, method: "sendMessage", payload: { text: "New order" }, dedupeKey: "m1" },
    ]);
    await sendOutbox(null); // offline in tests: rows are logged instead of sent
    const rows = await db.select().from(outbox);
    const by = (k: string) => rows.find((r) => r.dedupeKey === k)!;
    expect(by("m1").status).toBe("sent");
    expect(by("r1").status).toBe("sent");
    expect(by("r2")).toMatchObject({ status: "pending", lockedUntil: null, attempts: 0 });
  });

  it("sends nothing to someone who is no longer staff", async () => {
    let calls = 0;
    const api = { sendDocument: async () => (calls++, {} as never) };
    await db.delete(platformStaff).where(eq(platformStaff.userId, reviewer.id));
    expect(await sendReport(api as never, reviewer.id, { from: "2026-12-01", to: "2026-12-31" })).toBe(false);
    expect(calls).toBe(0);
  });
});

it("keeps shop cities apart from shops with no city", async () => {
  await db.update(shops).set({ city: null }).where(eq(shops.id, A.shopId));
  await order(A, x, { placed: "2026-12-10T08:00:00Z" });
  const r = await json(call("/v1/admin/reports?from=2026-12-01&to=2026-12-31", admin));
  expect(r.cities).toEqual([expect.objectContaining({ city: null, placed: 1 })]);
});
