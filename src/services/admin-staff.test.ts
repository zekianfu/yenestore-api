import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, logPath } from "../app";
import { db } from "../db";
import { auditLog, outbox, platformInvites, platformStaff } from "../db/schema";
import { bearer, makeUser, resetDb } from "../test/fixtures";
import type { User } from "./users";

const app = createApp();
const call = (path: string, user: User, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...bearer(user), ...(init.headers ?? {}) } });
const post = (path: string, user: User, data: unknown = {}) =>
  call(path, user, { method: "POST", body: JSON.stringify(data) });
const del = (path: string, user: User) => call(path, user, { method: "DELETE" });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();
const tokenOf = (link: string) => /admin_s([A-Za-z0-9-]{16})$/.exec(link)![1]!;

let admin: User, admin2: User, reviewer: User, support: User, newcomer: User, stranger: User;

beforeEach(async () => {
  await resetDb();
  [admin, admin2, reviewer, support, newcomer, stranger] = await Promise.all([
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Hana" }),
    makeUser(),
    makeUser(),
    makeUser({ name: "Liya" }),
    makeUser(),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: admin2!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
});

describe("who can manage staff", () => {
  it("lets only a super admin see and change the staff and the record", async () => {
    for (const u of [reviewer, support, stranger]) {
      expect((await call("/v1/admin/staff", u)).status).toBe(403);
      expect((await post("/v1/admin/staff/invites", u, { role: "support" })).status).toBe(403);
      expect((await post(`/v1/admin/staff/${support.id}/role`, u, { role: "reviewer" })).status).toBe(403);
      expect((await del(`/v1/admin/staff/${support.id}`, u)).status).toBe(403);
      expect((await call("/v1/admin/record", u)).status).toBe(403);
    }
    const list = await json(call("/v1/admin/staff", admin));
    expect(list.people).toHaveLength(4);
    expect(list.people.find((p: { userId: number }) => p.userId === admin.id)).toMatchObject({
      isYou: true,
      role: "super_admin",
    });
  });
});

describe("joining with a link", () => {
  it("adds the person with the link's role, once, and tells the other super admins", async () => {
    const inv = await json(post("/v1/admin/staff/invites", admin, { role: "reviewer" }));
    expect(inv.link).toMatch(/^https:\/\/t\.me\/yenestorebot\?startapp=admin_s[A-Za-z0-9-]{16}$/);
    const token = tokenOf(inv.link);
    // Only a hash is stored.
    const [row] = await db.select().from(platformInvites);
    expect(row!.tokenHash).not.toContain(token);

    expect(await json(call(`/v1/staff-join/${token}`, newcomer))).toMatchObject({
      state: "ok",
      role: "reviewer",
    });
    const joined = await json(post(`/v1/staff-join/${token}`, newcomer));
    expect(joined.me).toMatchObject({ isAdmin: true, platformRole: "reviewer" });
    expect((await call("/v1/admin/dashboard", newcomer)).status).toBe(200);

    // Single use.
    expect((await post(`/v1/staff-join/${token}`, stranger)).status).toBe(409);
    expect(await json(call(`/v1/staff-join/${token}`, stranger))).toMatchObject({ state: "used" });
    expect((await call("/v1/admin/dashboard", stranger)).status).toBe(403);

    const told = await db.select().from(outbox);
    expect(told.map((m) => m.chatId).sort()).toEqual([admin.id, admin2.id].sort());
    expect(String(told[0]!.payload.text)).toContain("Liya joined Yene Store staff as Reviewer");
  });

  it("refuses links that were cancelled, ran out, or are unknown, and people already on the staff", async () => {
    const a = await json(post("/v1/admin/staff/invites", admin, { role: "support" }));
    await del(`/v1/admin/staff/invites/${a.id}`, admin);
    expect((await post(`/v1/staff-join/${tokenOf(a.link)}`, newcomer)).status).toBe(409);

    const b = await json(post("/v1/admin/staff/invites", admin, { role: "support" }));
    await db
      .update(platformInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(platformInvites.id, b.id));
    expect(await json(call(`/v1/staff-join/${tokenOf(b.link)}`, newcomer))).toMatchObject({
      state: "expired",
    });
    expect((await post(`/v1/staff-join/${tokenOf(b.link)}`, newcomer)).status).toBe(409);

    expect((await call("/v1/staff-join/AAAAAAAAAAAAAAAA", newcomer)).status).toBe(404);
    expect((await call("/v1/staff-join/short", newcomer)).status).toBe(404);

    const c = await json(post("/v1/admin/staff/invites", admin, { role: "super_admin" }));
    expect(await json(call(`/v1/staff-join/${tokenOf(c.link)}`, reviewer))).toMatchObject({
      state: "member",
      currentRole: "reviewer",
    });
    expect((await post(`/v1/staff-join/${tokenOf(c.link)}`, reviewer)).status).toBe(409);
    // Still reviewer: an invite never changes the role of someone already on the staff.
    const [r] = await db.select().from(platformStaff).where(eq(platformStaff.userId, reviewer.id));
    expect(r!.role).toBe("reviewer");
  });

  it("lets only one of two people use the same link at the same moment", async () => {
    const inv = await json(post("/v1/admin/staff/invites", admin, { role: "support" }));
    const token = tokenOf(inv.link);
    const codes = await Promise.all([
      post(`/v1/staff-join/${token}`, newcomer),
      post(`/v1/staff-join/${token}`, stranger),
    ]);
    expect(codes.map((c) => c.status).sort()).toEqual([200, 409]);
    expect(await db.select().from(platformStaff)).toHaveLength(5);
  });

  it("limits waiting invites", async () => {
    for (let i = 0; i < 10; i++)
      expect((await post("/v1/admin/staff/invites", admin, { role: "support" })).status).toBe(200);
    expect((await post("/v1/admin/staff/invites", admin, { role: "support" })).status).toBe(422);
    expect((await post("/v1/admin/staff/invites", admin, { role: "owner" })).status).toBe(422);
  });
});

describe("changing and removing", () => {
  it("changes a role and removes someone, who loses access at once and is told", async () => {
    expect((await post(`/v1/admin/staff/${support.id}/role`, admin, { role: "reviewer" })).status).toBe(200);
    expect((await call(`/v1/admin/requests`, support)).status).toBe(200);
    expect((await del(`/v1/admin/staff/${support.id}`, admin)).status).toBe(200);
    expect((await call("/v1/admin/dashboard", support)).status).toBe(403);
    const texts = (await db.select().from(outbox))
      .filter((m) => m.chatId === support.id)
      .map((m) => String(m.payload.text));
    expect(texts).toEqual([
      "Your Yene Store staff role is now Reviewer.",
      "You are no longer Yene Store staff.",
    ]);
    const actions = (await db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["platform.staff_set", "platform.staff_remove"]));
  });

  it("never lets anyone change or remove themselves, so a super admin always remains", async () => {
    expect((await post(`/v1/admin/staff/${admin.id}/role`, admin, { role: "support" })).status).toBe(409);
    expect((await del(`/v1/admin/staff/${admin.id}`, admin)).status).toBe(409);
    expect((await del(`/v1/admin/staff/${stranger.id}`, admin)).status).toBe(404);
  });

  it("lets only one of two super admins removing each other win", async () => {
    const codes = await Promise.all([
      del(`/v1/admin/staff/${admin2.id}`, admin),
      del(`/v1/admin/staff/${admin.id}`, admin2),
    ]);
    expect(codes.map((c) => c.status).sort()).toEqual([200, 403]);
    const left = await db.select().from(platformStaff).where(eq(platformStaff.role, "super_admin"));
    expect(left).toHaveLength(1);
  });

  it("cancels waiting staff alerts and files for someone removed", async () => {
    await db.insert(outbox).values([
      {
        chatId: reviewer.id,
        method: "sendMessage",
        payload: { text: "New shop request" },
        dedupeKey: "app5:staff:1:1",
      },
      {
        chatId: reviewer.id,
        method: "sendReport",
        payload: { from: "2026-12-01", to: "2026-12-31" },
        dedupeKey: "report:x",
      },
      {
        chatId: reviewer.id,
        method: "sendMessage",
        payload: { text: "Your order" },
        dedupeKey: "o9:buyer:1",
      },
    ]);
    await del(`/v1/admin/staff/${reviewer.id}`, admin);
    const rows = await db.select().from(outbox).where(eq(outbox.chatId, reviewer.id));
    const by = (k: string) => rows.find((r) => r.dedupeKey === k)!;
    expect(by("app5:staff:1:1").status).toBe("dead");
    expect(by("report:x").status).toBe("dead");
    // Their messages as a buyer still go.
    expect(by("o9:buyer:1").status).toBe("pending");
  });
});

describe("after a super admin leaves", () => {
  it("their waiting invite links stop working, even for themselves", async () => {
    const own = await json(post("/v1/admin/staff/invites", admin2, { role: "super_admin" }));
    const given = await json(post("/v1/admin/staff/invites", admin2, { role: "reviewer" }));
    expect((await del(`/v1/admin/staff/${admin2.id}`, admin)).status).toBe(200);
    // The removed super admin can't rejoin with a link they made before.
    expect((await json(call(`/v1/staff-join/${tokenOf(own.link)}`, admin2))).state).toBe("used");
    expect((await post(`/v1/staff-join/${tokenOf(own.link)}`, admin2)).status).toBe(409);
    // Nor can anyone they gave a link to.
    expect((await post(`/v1/staff-join/${tokenOf(given.link)}`, newcomer)).status).toBe(409);
    const staff = await db.select().from(platformStaff);
    expect(staff.map((s) => s.userId)).not.toContain(admin2.id);
    expect(staff.map((s) => s.userId)).not.toContain(newcomer.id);
  });

  it("a super admin moved to another role can't hand out their old links", async () => {
    const given = await json(post("/v1/admin/staff/invites", admin2, { role: "super_admin" }));
    expect((await post(`/v1/admin/staff/${admin2.id}/role`, admin, { role: "reviewer" })).status).toBe(200);
    expect((await post(`/v1/staff-join/${tokenOf(given.link)}`, newcomer)).status).toBe(409);
  });

  it("a link stops working if its maker lost the role some other way", async () => {
    const given = await json(post("/v1/admin/staff/invites", admin2, { role: "super_admin" }));
    // e.g. changed straight in the database, not through the Staff page
    await db.update(platformStaff).set({ role: "support" }).where(eq(platformStaff.userId, admin2.id));
    expect((await json(call(`/v1/staff-join/${tokenOf(given.link)}`, newcomer))).state).toBe("used");
    expect((await post(`/v1/staff-join/${tokenOf(given.link)}`, newcomer)).status).toBe(409);
  });

  it("drops only the waiting messages the new role no longer gets", async () => {
    const msgs = (to: number) => [
      {
        chatId: to,
        method: "sendMessage",
        payload: { text: "New shop request" },
        dedupeKey: `app5:staff:1:${to}`,
      },
      {
        chatId: to,
        method: "sendMessage",
        payload: { text: "Liya joined" },
        dedupeKey: `staff-join:9:${to}`,
      },
      {
        chatId: to,
        method: "sendReport",
        payload: { from: "2026-12-01", to: "2026-12-31" },
        dedupeKey: `report:${to}`,
      },
    ];
    await db.insert(outbox).values([...msgs(admin2.id), ...msgs(reviewer.id)]);
    await post(`/v1/admin/staff/${admin2.id}/role`, admin, { role: "reviewer" });
    await post(`/v1/admin/staff/${reviewer.id}/role`, admin, { role: "support" });
    const status = async (k: string) =>
      (await db.select().from(outbox).where(eq(outbox.dedupeKey, k)))[0]!.status;
    // Super admin → reviewer: still gets shop requests and files, not "joined the staff" notes.
    expect(await status(`app5:staff:1:${admin2.id}`)).toBe("pending");
    expect(await status(`staff-join:9:${admin2.id}`)).toBe("dead");
    expect(await status(`report:${admin2.id}`)).toBe("pending");
    // Reviewer → support: no shop requests, but their own Excel file still comes.
    expect(await status(`app5:staff:1:${reviewer.id}`)).toBe("dead");
    expect(await status(`report:${reviewer.id}`)).toBe("pending");
  });
});

describe("the logs", () => {
  it("never show a join token, for a shop team or for Yene Store staff", () => {
    expect(logPath("/v1/staff-join/AbCdEfGh12345678")).toBe("/v1/staff-join/…");
    expect(logPath("/v1/join/AbCdEfGh12345678")).toBe("/v1/join/…");
    expect(logPath("/v1/admin/staff")).toBe("/v1/admin/staff");
  });
});

describe("the record", () => {
  it("shows who did what, newest first, filtered and paged", async () => {
    await post(`/v1/admin/staff/${support.id}/role`, admin, { role: "reviewer" });
    await db
      .insert(auditLog)
      .values([
        {
          shopId: null,
          actorUserId: admin2.id,
          action: "platform.block",
          target: `user:${stranger.id}`,
          data: { note: "Fake orders" },
        },
        ...Array.from({ length: 55 }, () => ({ actorUserId: reviewer.id, action: "shop.look" })),
      ]);
    const all = await json(call("/v1/admin/record", admin));
    expect(all.rows).toHaveLength(50);
    expect(all.nextBefore).toBe(all.rows[49].id);
    const more = await json(call(`/v1/admin/record?before=${all.nextBefore}`, admin));
    expect(more.rows).toHaveLength(7);
    expect(more.nextBefore).toBeNull();

    const staff = await json(call("/v1/admin/record?filter=staff", admin));
    expect(staff.rows.map((r: { action: string }) => r.action)).toEqual([
      "platform.block",
      "platform.staff_set",
    ]);
    expect(staff.rows[0]).toMatchObject({ actor: { id: admin2.id, name: "Hana" }, note: "Fake orders" });
    expect(staff.rows[1]).toMatchObject({ actor: { name: "Zeki" }, role: "reviewer" });
    expect(staff.rows[1].targetName).toBeTruthy();
    expect(
      (await json(call("/v1/admin/record?filter=shops", admin))).rows.every(
        (r: { action: string }) => r.action === "shop.look",
      ),
    ).toBe(true);
  });
});
