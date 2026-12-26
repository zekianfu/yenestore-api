import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, broadcasts, outbox, platformStaff, shopMembers, shops, users } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb } from "../test/fixtures";
import { sendOutbox } from "../jobs/runner";
import type { User } from "./users";

const app = createApp();
const call = (path: string, u: User, method = "GET", data?: unknown) =>
  app.request(path, {
    method,
    headers: bearer(u),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });

let boss: User, reviewer: User, ownerA: User, ownerB: User, managerA: User, ownerClosed: User, buyer: User;

beforeEach(async () => {
  await resetDb();
  [boss, reviewer, ownerA, ownerB, managerA, ownerClosed, buyer] = await Promise.all(
    Array.from({ length: 7 }, () => makeUser()),
  );
  await db.insert(platformStaff).values([
    { userId: boss.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  const a = await makeShop("bole", ownerA, []);
  await db.insert(shopMembers).values({ shopId: a.shopId, userId: managerA.id, role: "manager" });
  // ownerA runs a second shop too: still one message.
  await makeShop("bole-two", ownerA, []);
  await makeShop("kidus", ownerB, [], { status: "setup" });
  await makeShop("gone", ownerClosed, [], { status: "closed" });
});

describe("messages to shop owners", () => {
  it("counts who each choice reaches, once each, never closed shops", async () => {
    const res = await call("/v1/admin/messages", boss);
    expect(((await res.json()) as { counts: unknown }).counts).toEqual({ open: 1, owners: 2, teams: 3 });
    for (const u of [reviewer, ownerA, buyer]) expect((await call("/v1/admin/messages", u)).status).toBe(403);
  });

  it("sends one spaced-out message per person, signed, recorded, at most one a minute", async () => {
    const res = await call("/v1/admin/messages", boss, "POST", {
      text: "  The app will be updated tonight at 22:00.\n\n\n\nOrders keep working.  ",
      audience: "teams",
    });
    expect(res.status).toBe(200);
    const sent = await db.select().from(outbox).orderBy(outbox.nextAttemptAt);
    expect(sent.map((r) => r.chatId).sort()).toEqual([ownerA.id, ownerB.id, managerA.id].sort());
    expect(sent[0]!.payload.text).toBe(
      "The app will be updated tonight at 22:00.\n\nOrders keep working.\n\n— Yene Store",
    );
    // Spaced out so order alerts are never stuck behind them.
    expect(sent[2]!.nextAttemptAt.getTime() - sent[0]!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(500);
    const [b] = await db.select().from(broadcasts);
    expect(b).toMatchObject({ audience: "teams", recipients: 3, sentBy: boss.id });
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "platform.broadcast"))).length).toBe(
      1,
    );

    const again = await call("/v1/admin/messages", boss, "POST", {
      text: "Second message",
      audience: "open",
    });
    expect(again.status).toBe(429);
    expect(
      (await call("/v1/admin/messages", reviewer, "POST", { text: "Hello all", audience: "open" })).status,
    ).toBe(403);
  });

  it("skips people the bot can't reach, and refuses an empty message", async () => {
    await db.update(users).set({ unreachableAt: new Date() }).where(eq(users.id, ownerB.id));
    // managerA never allowed the bot to write: left out too.
    await db.update(users).set({ canMessage: false }).where(eq(users.id, managerA.id));
    expect(((await (await call("/v1/admin/messages", boss)).json()) as { counts: unknown }).counts).toEqual({
      open: 1,
      owners: 1,
      teams: 1,
    });
    expect((await call("/v1/admin/messages", boss, "POST", { text: "  ", audience: "owners" })).status).toBe(
      422,
    );
    await call("/v1/admin/messages", boss, "POST", { text: "Hello owners", audience: "owners" });
    expect((await db.select().from(outbox)).map((r) => r.chatId)).toEqual([ownerA.id]);
  });

  it("a second message starts after the first one's last send, never on top of it", async () => {
    await call("/v1/admin/messages", boss, "POST", { text: "First message", audience: "teams" });
    // A minute passes, so the gap check allows a second one while the first is still going out.
    await db.update(broadcasts).set({ createdAt: new Date(Date.now() - 120_000) });
    await db.update(outbox).set({ nextAttemptAt: new Date(Date.now() + 60_000) });
    expect(
      (await call("/v1/admin/messages", boss, "POST", { text: "Second message", audience: "teams" })).status,
    ).toBe(200);
    const rows = await db.select().from(outbox);
    const [b1, b2] = (await db.select().from(broadcasts).orderBy(broadcasts.id)).map((b) => `bc${b.id}:`);
    const firstLast = Math.max(
      ...rows.filter((r) => r.dedupeKey!.startsWith(b1!)).map((r) => +r.nextAttemptAt),
    );
    const secondFirst = Math.min(
      ...rows.filter((r) => r.dedupeKey!.startsWith(b2!)).map((r) => +r.nextAttemptAt),
    );
    expect(secondFirst).toBeGreaterThan(firstLast);
  });

  it("a retry pushed far out doesn't hold back the next message", async () => {
    await call("/v1/admin/messages", boss, "POST", { text: "First message", audience: "teams" });
    await db.update(broadcasts).set({ createdAt: new Date(Date.now() - 120_000) });
    // One person's copy failed and waits half an hour to try again.
    const [one] = await db.select().from(outbox).limit(1);
    await db
      .update(outbox)
      .set({ attempts: 2, nextAttemptAt: new Date(Date.now() + 30 * 60_000) })
      .where(eq(outbox.id, one!.id));
    const before = Date.now();
    await call("/v1/admin/messages", boss, "POST", { text: "Second message", audience: "teams" });
    const [b2] = (await db.select().from(broadcasts).orderBy(broadcasts.id)).slice(-1);
    const second = (await db.select().from(outbox)).filter((r) => r.dedupeKey!.startsWith(`bc${b2!.id}:`));
    expect(Math.min(...second.map((r) => +r.nextAttemptAt))).toBeLessThan(before + 60_000);
  });

  it("order alerts go before a big message to all shops, which fills at most 5 places a batch", async () => {
    const past = new Date(Date.now() - 60_000);
    await db.insert(outbox).values(
      Array.from({ length: 30 }, (_, i) => ({
        chatId: 1_000 + i,
        method: "sendMessage",
        payload: { text: "To all shops" },
        dedupeKey: `bc99:${1_000 + i}`,
        nextAttemptAt: past,
      })),
    );
    // Queued after the big message, so it has a higher id.
    await db.insert(outbox).values({
      chatId: ownerA.id,
      method: "sendMessage",
      payload: { text: "New order #7" },
      dedupeKey: "o7:new",
      nextAttemptAt: past,
    });
    await sendOutbox(null, 20); // offline in tests: rows are logged and marked sent
    const sent = (await db.select().from(outbox)).filter((r) => r.status === "sent");
    expect(sent.map((r) => r.dedupeKey)).toContain("o7:new");
    expect(sent.filter((r) => r.dedupeKey!.startsWith("bc")).length).toBe(5);
  });
});

describe("platform settings", () => {
  it("starts with the built-in lists; a super admin replaces one, cleaned, with Other kept last", async () => {
    const start = (await (await call("/v1/admin/settings", boss)).json()) as { cities: string[] };
    expect(start.cities[0]).toBe("Addis Ababa");
    expect(start.cities).not.toContain("Other");

    const res = await call("/v1/admin/settings/cities", boss, "PUT", {
      values: [" Addis  Ababa ", "Adama", "adama", "", "Other", "Wolaita Sodo"],
    });
    expect(((await res.json()) as { cities: string[] }).cities).toEqual([
      "Addis Ababa",
      "Adama",
      "Wolaita Sodo",
    ]);
    const seller = await makeUser();
    const form = (await (await call("/v1/apply", seller)).json()) as { cities: string[] };
    expect(form.cities).toEqual(["Addis Ababa", "Adama", "Wolaita Sodo", "Other"]);
    expect((await call("/v1/apply", seller, "PUT", { city: "Wolaita Sodo" })).status).toBe(200);
    expect((await call("/v1/apply", seller, "PUT", { city: "Hawassa" })).status).toBe(422);

    expect((await call("/v1/admin/settings/cities", boss, "PUT", { values: ["  "] })).status).toBe(422);
    expect((await call("/v1/admin/settings/cities", reviewer, "PUT", { values: ["Adama"] })).status).toBe(
      403,
    );
    expect((await call("/v1/admin/settings/colours", boss, "PUT", { values: ["Red"] })).status).toBe(404);
  });

  it("a city taken off the list stays on what was already saved", async () => {
    const seller = await makeUser();
    await call("/v1/apply", seller, "PUT", { shopName: "Selam", city: "Hawassa" });
    await call("/v1/admin/settings/cities", boss, "PUT", { values: ["Addis Ababa"] });
    // Saving the form again with the same city is fine; picking it new is not.
    expect((await call("/v1/apply", seller, "PUT", { city: "Hawassa" })).status).toBe(200);
    // The form still offers it, so the saved city shows instead of "Choose…", with Other last.
    const form = (await (await call("/v1/apply", seller)).json()) as { cities: string[] };
    expect(form.cities).toEqual(["Addis Ababa", "Hawassa", "Other"]);
  });

  it("reviewers can read the ready reasons; only a super admin changes them", async () => {
    const r = (await (await call("/v1/admin/reasons", reviewer)).json()) as {
      ask: string[];
      decline: string[];
    };
    expect(r.ask.length).toBe(3);
    expect(r.decline.length).toBe(4);
    await call("/v1/admin/settings/decline_reasons", boss, "PUT", { values: ["Not a real business."] });
    expect(
      ((await (await call("/v1/admin/reasons", reviewer)).json()) as { decline: string[] }).decline,
    ).toEqual(["Not a real business."]);
    expect((await call("/v1/admin/reasons", buyer)).status).toBe(403);
    expect((await db.select().from(shops)).length).toBe(4);
  });
});
