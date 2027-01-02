import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { bans, outbox, platformStaff, strikes } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import {
  addBan,
  addFlag,
  addStrike,
  banOf,
  cleanBans,
  onBan,
  requireNotBanned,
  requireShopNotBanned,
  setBanRules,
} from "./bans";
import { setVerifiedPhone, type User } from "./users";

const app = createApp();
let admin: User, reviewer: User, support: User, person: User, owner: User, s: TestShop;
beforeEach(async () => {
  await resetDb();
  [admin, reviewer, support, person, owner] = [
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser({ name: "Liya" }),
    await makeUser(),
  ];
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
    { userId: support.id, role: "support" },
  ]);
  s = await makeShop("hana-bags", owner, [{ name: "Tote", priceSantim: 100_000, stock: 5 }]);
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const strike = (about: string, counts = true, userId = person.id) =>
  db.transaction((tx) =>
    addStrike(tx, { userId, shopId: s.shopId, about, why: counts ? "no_order" : "refused", counts }),
  );
const hand = {
  areas: ["auction" as const],
  reason: "other" as const,
  note: "Asked many shops to bid",
  days: 10,
};

describe("won and didn't buy", () => {
  it("bans by itself at the admin's number, tells the person, and starts counting again", async () => {
    await strike("auction:1");
    expect(await banOf(person, "auction")).toBeNull();
    await strike("auction:1"); // The same win counts once.
    expect(await banOf(person, "auction")).toBeNull();
    await strike("auction:2");
    const ban = (await banOf(person, "auction"))!;
    expect(ban).toMatchObject({ reason: "no_buy", createdBy: null, areas: ["auction", "group"] });
    expect(Math.round((ban.until!.getTime() - Date.now()) / 86_400_000)).toBe(30);
    const told = await db.select().from(outbox).where(eq(outbox.chatId, person.id));
    expect(told.map((t) => (t.payload as { text: string }).text).join("\n")).toContain("didn't buy");
    await expect(requireNotBanned(person, "group")).rejects.toMatchObject({ status: 403, code: "banned" });
    await expect(requireNotBanned(person, "sell")).resolves.toBeUndefined();
    await strike("auction:3");
    expect(await db.select().from(bans)).toHaveLength(1);
  });

  it("follows the admin's own numbers, and marks older than 180 days don't count", async () => {
    await setBanRules(admin.id, { noBuyTimes: 3, noBuyDays: 0 });
    await strike("auction:1");
    await db.update(strikes).set({ createdAt: sql`now() - interval '181 days'` });
    await strike("auction:2");
    await strike("auction:3");
    expect(await banOf(person, "auction")).toBeNull();
    await strike("auction:4");
    expect((await banOf(person, "auction"))!.until).toBeNull();
  });

  it("waits for the team when it rests on the shop's word", async () => {
    await strike("auction:1");
    await strike("order:9", false);
    expect(await banOf(person, "auction")).toBeNull();
    const [w] = await db.select().from(strikes).where(eq(strikes.status, "waiting"));
    expect((await call(support, "POST", `/admin/strikes/${w!.id}`, { counts: true })).status).toBe(403);
    expect((await call(reviewer, "POST", `/admin/strikes/${w!.id}`, { counts: true })).status).toBe(200);
    expect(await banOf(person, "auction")).not.toBeNull();
    expect((await call(reviewer, "POST", `/admin/strikes/${w!.id}`, { counts: false })).status).toBe(409);
  });

  it("counts two accounts with one number together", async () => {
    const other = await makeUser({ phone: person.phone });
    await strike("auction:1");
    await strike("auction:2", true, other.id);
    expect(await banOf(person, "auction")).not.toBeNull();
    expect(await banOf(other, "auction")).not.toBeNull();
  });
});

describe("a ban", () => {
  it("follows the number to a new account, and the account to a new number", async () => {
    await addBan(admin.id, { ...hand, userId: person.id });
    const second = await makeUser({ phone: person.phone });
    expect(await banOf(second, "auction")).not.toBeNull();
    await setVerifiedPhone(person.id, "+251911777777");
    expect(await banOf({ id: person.id, phone: "+251911777777" }, "auction")).not.toBeNull();
    const third = await makeUser({ phone: "+251911777777" });
    expect(await banOf(third, "auction")).not.toBeNull();
    expect(await banOf(await makeUser(), "auction")).toBeNull();
  });

  it("stays after the account is deleted, and the number goes 30 days after the end", async () => {
    const phone = person.phone;
    await addBan(admin.id, { ...hand, userId: person.id });
    await deleteAccount(person.id);
    const again = await makeUser({ phone });
    expect(await banOf(again, "auction")).not.toBeNull();
    await cleanBans();
    expect((await db.select().from(bans))[0]!.phone).toBe(phone);
    await db.update(bans).set({ until: sql`now() - interval '31 days'` });
    await cleanBans();
    expect((await db.select().from(bans))[0]!.phone).toBeNull();
  });

  it("can cover a shop, and tells its owner", async () => {
    await addBan(admin.id, { ...hand, shopId: s.shopId });
    await expect(requireShopNotBanned(s.shopId, "auction")).rejects.toMatchObject({ code: "banned" });
    await expect(requireNotBanned(owner, "auction")).resolves.toBeUndefined();
    expect(await db.select().from(outbox).where(eq(outbox.chatId, owner.id))).toHaveLength(1);
  });

  it("runs its effects after it is saved, and tries again when one fails", async () => {
    let n = 0;
    onBan(async () => {
      if (++n === 1) throw new Error("once");
    });
    await addBan(admin.id, { ...hand, userId: person.id });
    expect((await db.select().from(bans))[0]!.appliedAt).toBeNull();
    const { applyBans } = await import("./bans");
    expect(await applyBans()).toBe(1);
  });

  it("only the super admin makes, changes and lifts one, never about themselves or staff", async () => {
    const body = { ...hand, userId: person.id };
    for (const who of [reviewer, support, person])
      expect((await call(who, "POST", "/admin/bans", body)).status).toBe(403);
    expect((await call(admin, "POST", "/admin/bans", { ...body, userId: admin.id })).status).toBe(409);
    expect((await call(admin, "POST", "/admin/bans", { ...body, userId: reviewer.id })).status).toBe(409);
    expect((await call(admin, "POST", "/admin/bans", { ...body, note: "x" })).status).toBe(422);
    expect((await call(admin, "POST", "/admin/bans", body)).status).toBe(201);
    const list = (await (await call(support, "GET", "/admin/bans")).json()) as {
      bans: Array<{ id: number; phone: string }>;
      canChange: boolean;
    };
    expect(list.canChange).toBe(false);
    expect(list.bans[0]!.phone).toContain("•");
    const id = list.bans[0]!.id;
    expect((await call(admin, "PUT", `/admin/bans/${id}`, { days: 0, note: "Did it again" })).status).toBe(
      200,
    );
    expect((await banOf(person, "auction"))!.until).toBeNull();
    const mine = (await (await call(person, "GET", "/me/bans")).json()) as { bans: unknown[] };
    expect(mine.bans).toHaveLength(1);
    expect((await call(admin, "POST", `/admin/bans/${id}/lift`, { note: "It was a mistake" })).status).toBe(
      200,
    );
    expect(await banOf(person, "auction")).toBeNull();
    expect((await call(admin, "POST", `/admin/bans/${id}/lift`, { note: "It was a mistake" })).status).toBe(
      409,
    );
  });
});

describe("warnings", () => {
  it("are kept once, and a person decides", async () => {
    const f = {
      area: "auction" as const,
      kind: "jump" as const,
      about: "auction:7",
      userId: person.id,
      shopId: s.shopId,
    };
    await addFlag(db, f);
    await addFlag(db, f);
    const list = (await (await call(support, "GET", "/admin/bans/decide")).json()) as {
      flags: Array<{ id: number }>;
    };
    expect(list.flags).toHaveLength(1);
    const dash = (await (await call(support, "GET", "/admin/dashboard")).json()) as { toDecide: number };
    expect(dash.toDecide).toBe(1);
    const act = { fine: false, who: "person", days: 90, areas: ["auction"], note: "Bid against themselves" };
    expect((await call(reviewer, "POST", `/admin/flags/${list.flags[0]!.id}`, act)).status).toBe(403);
    expect((await call(admin, "POST", `/admin/flags/${list.flags[0]!.id}`, act)).status).toBe(200);
    expect(await banOf(person, "auction")).toMatchObject({ reason: "cheating" });
    expect((await call(reviewer, "POST", `/admin/flags/${list.flags[0]!.id}`, { fine: true })).status).toBe(
      409,
    );
  });

  it("a ban that can't be made leaves the warning open", async () => {
    await addFlag(db, {
      area: "auction",
      kind: "jump",
      about: "auction:7",
      userId: reviewer.id,
      shopId: s.shopId,
    });
    const r = await call(admin, "POST", "/admin/flags/1", {
      fine: false,
      who: "person",
      days: 1,
      areas: ["auction"],
      note: "Checking staff",
    });
    expect(r.status).toBe(409);
    expect(await db.execute(sql`select status from cheat_flags`)).toMatchObject([{ status: "open" }]);
  });
});
