import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, orders, outbox, shopInvites, shopMembers } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { MAX_MEMBERS, MAX_OPEN_INVITES } from "./manage-team";
import type { User } from "./users";

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});

let owner: User, newcomer: User, other: User, otherOwner: User;
let A: TestShop, B: TestShop;

/** Owner creates an invite through the API; returns the link's token. */
async function invite(role: "manager" | "staff", shop = "bole-mobile", by = owner!) {
  const res = await call(`/v1/manage/${shop}/team/invites`, as(by, "POST", { role }));
  expect(res.status).toBe(201);
  const out = (await res.json()) as { id: number; link: string };
  const token = /startapp=join_([A-Za-z0-9-]{16})$/.exec(out.link)![1]!;
  return { id: out.id, token };
}
const join = (u: User, token: string) => call(`/v1/join/${token}`, as(u, "POST"));
const roleOf = async (shopId: TestShop["shopId"], u: User) =>
  (await db.select().from(shopMembers).where(eq(shopMembers.userId, u.id))).find((m) => m.shopId === shopId)
    ?.role ?? null;

beforeEach(async () => {
  await resetDb();
  [owner, newcomer, other, otherOwner] = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
  A = await makeShop("bole-mobile", owner!, []);
  B = await makeShop("merkato-style", otherOwner!, []);
});

describe("join links", () => {
  it("an invited person joins with the chosen role, once; the owner is told", async () => {
    const { token } = await invite("staff");
    // Only a hash is stored: the token itself can't be read from the database.
    const [row] = await db.select().from(shopInvites);
    expect(row!.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(row!.expiresAt.getTime() - Date.now()).toBeGreaterThan(47.9 * 3600_000);

    const preview = await call(`/v1/join/${token}`, as(newcomer!));
    expect(await preview.json()).toMatchObject({ state: "ok", role: "staff", shop: { name: "bole-mobile" } });

    const res = await join(newcomer!, token);
    expect(res.status).toBe(200);
    const out = (await res.json()) as { code: string; me: { shops: Array<{ code: string; role: string }> } };
    expect(out.code).toBe("bole-mobile");
    expect(out.me.shops).toEqual([expect.objectContaining({ code: "bole-mobile", role: "staff" })]);
    expect(await roleOf(A.shopId, newcomer!)).toBe("staff");

    const alerts = await db.select().from(outbox).where(eq(outbox.chatId, owner!.id));
    expect(alerts.map((a) => (a.payload as { text: string }).text)).toEqual([
      `${newcomer!.firstName} joined bole-mobile as Staff.`,
    ]);

    // Single use: the next person gets nothing, and the link now reads as used.
    const again = await join(other!, token);
    expect(again.status).toBe(409);
    expect(await roleOf(A.shopId, other!)).toBeNull();
    expect(await (await call(`/v1/join/${token}`, as(other!))).json()).toMatchObject({ state: "used" });
  });

  it("two people using the same link at the same moment: exactly one joins", async () => {
    const { token } = await invite("manager");
    const people = await Promise.all([1, 2, 3, 4].map(() => makeUser()));
    const results = await Promise.all(people.map((p) => join(p, token)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(await db.select().from(shopMembers).where(eq(shopMembers.shopId, A.shopId))).toHaveLength(2);
  });

  it("expired and cancelled links don't work; a team member can't use one up", async () => {
    const expired = await invite("staff");
    await db
      .update(shopInvites)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(shopInvites.id, expired.id));
    expect(await (await call(`/v1/join/${expired.token}`, as(newcomer!))).json()).toMatchObject({
      state: "expired",
    });
    expect((await join(newcomer!, expired.token)).status).toBe(409);

    const cancelled = await invite("staff");
    expect(
      (await call(`/v1/manage/bole-mobile/team/invites/${cancelled.id}`, as(owner!, "DELETE"))).status,
    ).toBe(200);
    expect((await join(newcomer!, cancelled.token)).status).toBe(409);
    expect(await roleOf(A.shopId, newcomer!)).toBeNull();

    // The owner opening their own link: refused, and the link is still there for the right person.
    const fresh = await invite("staff");
    expect(await (await call(`/v1/join/${fresh.token}`, as(owner!))).json()).toMatchObject({
      state: "member",
    });
    expect((await join(owner!, fresh.token)).status).toBe(409);
    expect(await roleOf(A.shopId, owner!)).toBe("owner");
    expect((await join(newcomer!, fresh.token)).status).toBe(200);
  });

  it("unknown or malformed links say nothing about any shop", async () => {
    for (const t of ["AAAAAAAAAAAAAAAA", "short", "has_underscore__"]) {
      const res = await call(`/v1/join/${t}`, as(newcomer!));
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain("bole");
      expect((await join(newcomer!, t)).status).toBe(404);
    }
  });
});

describe("the owner runs the team", () => {
  it("changes a role, and the new role counts at once", async () => {
    const { token } = await invite("staff");
    await join(newcomer!, token);
    // The page as it loaded (staff may look), sent back unchanged.
    const loaded = (await (await call("/v1/manage/bole-mobile/delivery", as(newcomer!))).json()) as Record<
      string,
      unknown
    > & { zones: Array<Record<string, unknown>> };
    const draft = {
      version: loaded.version,
      deliveryEnabled: loaded.deliveryEnabled,
      pickupEnabled: loaded.pickupEnabled,
      pickupAddress: loaded.pickupAddress,
      pickupHours: loaded.pickupHours,
      freeDeliveryAboveSantim: loaded.freeDeliveryAboveSantim,
      deliveryTimeText: loaded.deliveryTimeText,
      zones: loaded.zones.map(({ id, name, feeSantim, active }) => ({ id, name, feeSantim, active })),
    };
    const save = () => call("/v1/manage/bole-mobile/delivery", as(newcomer!, "PUT", draft));
    expect((await save()).status).toBe(403);
    const res = await call(
      `/v1/manage/bole-mobile/team/members/${newcomer!.id}`,
      as(owner!, "PUT", { role: "manager" }),
    );
    expect(res.status).toBe(200);
    expect(await roleOf(A.shopId, newcomer!)).toBe("manager");
    expect((await save()).status).toBe(200);
  });

  it("removes someone: access ends at once and they are told", async () => {
    const { token } = await invite("staff");
    await join(newcomer!, token);
    expect((await call("/v1/manage/bole-mobile/orders", as(newcomer!))).status).toBe(200);
    const res = await call(`/v1/manage/bole-mobile/team/members/${newcomer!.id}`, as(owner!, "DELETE"));
    expect(res.status).toBe(200);
    expect((await call("/v1/manage/bole-mobile/orders", as(newcomer!))).status).toBe(403);
    const told = await db.select().from(outbox).where(eq(outbox.chatId, newcomer!.id));
    expect(told.map((m) => (m.payload as { text: string }).text)).toEqual([
      "You are no longer on the team of bole-mobile.",
    ]);
    // An order alert still waiting to go out to a removed person is not sent any more.
    const [order] = await db
      .insert(orders)
      .values({
        shopId: A.shopId,
        number: 99,
        publicId: "AAAAAAAAAA",
        buyerId: newcomer!.id,
        branchId: A.branchId,
        fulfilment: "pickup",
        phone: "+251900000000",
        buyerName: "X",
        language: "en",
        subtotalSantim: 100,
        totalSantim: 100,
      })
      .returning({ id: orders.id });
    const { token: t2 } = await invite("staff");
    await join(other!, t2);
    await db.insert(outbox).values({
      chatId: other!.id,
      method: "sendMessage",
      payload: { text: "Alert" },
      dedupeKey: `o${order!.id}:staff:${other!.id}:new`,
    });
    await call(`/v1/manage/bole-mobile/team/members/${other!.id}`, as(owner!, "DELETE"));
    const left = await db.select().from(outbox).where(eq(outbox.chatId, other!.id));
    expect(left.find((m) => m.dedupeKey === `o${order!.id}:staff:${other!.id}:new`)?.status).toBe("dead");
    const actions = (await db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["team.invite", "team.join", "team.remove"]));
  });

  it("the owner can't be removed or demoted", async () => {
    expect(
      (await call(`/v1/manage/bole-mobile/team/members/${owner!.id}`, as(owner!, "DELETE"))).status,
    ).toBe(422);
    expect(
      (await call(`/v1/manage/bole-mobile/team/members/${owner!.id}`, as(owner!, "PUT", { role: "staff" })))
        .status,
    ).toBe(404);
    expect(
      (await call("/v1/manage/bole-mobile/team/invites", as(owner!, "POST", { role: "owner" }))).status,
    ).toBe(422);
    expect(await roleOf(A.shopId, owner!)).toBe("owner");
  });

  it("only the owner sees or changes the team; other shops get nothing", async () => {
    const { token } = await invite("manager");
    await join(newcomer!, token);
    for (const u of [newcomer!, otherOwner!, other!]) {
      expect((await call("/v1/manage/bole-mobile/team", as(u))).status).toBe(403);
      expect(
        (await call("/v1/manage/bole-mobile/team/invites", as(u, "POST", { role: "staff" }))).status,
      ).toBe(403);
      expect(
        (await call(`/v1/manage/bole-mobile/team/members/${newcomer!.id}`, as(u, "DELETE"))).status,
      ).toBe(403);
    }
    // B's owner can't reach A's people or invites through their own shop either.
    const waiting = await invite("staff");
    expect(
      (await call(`/v1/manage/merkato-style/team/invites/${waiting.id}`, as(otherOwner!, "DELETE"))).status,
    ).toBe(404);
    expect(
      (await call(`/v1/manage/merkato-style/team/members/${newcomer!.id}`, as(otherOwner!, "DELETE"))).status,
    ).toBe(404);
    expect(await roleOf(A.shopId, newcomer!)).toBe("manager");
    const team = (await (await call("/v1/manage/bole-mobile/team", as(owner!))).json()) as {
      members: Array<{ role: string }>;
      invites: unknown[];
    };
    expect(team.members.map((m) => m.role)).toEqual(["owner", "manager"]);
    expect(team.invites).toHaveLength(1);
    expect(B.shopId).not.toBe(A.shopId);
  });

  it("limits: open invites, and the size of the team", async () => {
    for (let i = 0; i < MAX_OPEN_INVITES; i++) await invite("staff");
    expect(
      (await call("/v1/manage/bole-mobile/team/invites", as(owner!, "POST", { role: "staff" }))).status,
    ).toBe(422);
    await db.delete(shopInvites);
    const people = await Promise.all(Array.from({ length: MAX_MEMBERS - 1 }, () => makeUser()));
    await db
      .insert(shopMembers)
      .values(people.map((p) => ({ shopId: A.shopId, userId: p.id, role: "staff" as const })));
    expect(
      (await call("/v1/manage/bole-mobile/team/invites", as(owner!, "POST", { role: "staff" }))).status,
    ).toBe(422);
  });
});
