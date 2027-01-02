import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  buyerBlocks,
  outbox,
  platformStaff,
  products,
  questionMessages,
  questionThreads,
  rateLimits,
  shopMembers,
  things,
} from "../db/schema";
import { clearBucket } from "../test/bucket";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import { answer, answerFromReply, ask, readThread, threadOfMark, unlinked } from "./questions";
import { deleteShop } from "./shop-delete";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

vi.mock("./storage", async (actual) => (await import("../test/bucket")).fakeStorage(await actual()));

const app = createApp();
let admin: User, owner: User, staff: User, buyer: User, other: User, rival: User;
let s: TestShop;
let item: string;
beforeEach(async () => {
  await resetDb();
  clearBucket();
  clearSwitchCache();
  [admin, owner, staff, buyer, other, rival] = [
    await makeUser(),
    await makeUser({ name: "Owner Person" }),
    await makeUser({ name: "Staff Person" }),
    await makeUser({ name: "Liya Abebe" }),
    await makeUser(),
    await makeUser(),
  ];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  s = await makeShop("hana-bags", owner, [{ name: "Tote", priceSantim: 100_000, stock: 5 }]);
  await makeShop("rival-bags", rival, [{ name: "Sack", priceSantim: 50_000, stock: 5 }]);
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: staff.id, role: "staff" });
  item = (await db.select().from(products).where(eq(products.shopId, s.shopId)))[0]!.publicId;
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const about = () => ({ kind: "item" as const, id: item, shop: "hana-bags" });
const sent = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id))).map(
    (m) => (m.payload as { text: string }).text,
  );
const list = async (who: User, path: string) =>
  (await (await call(who, "GET", path)).json()) as {
    waiting?: number;
    threads: { id: number; who: string; waiting: boolean; unread: boolean; side: string; last: string }[];
  };

describe("asking and answering", () => {
  it("goes to everyone at the shop, back to the buyer, and no name or number is shown in full", async () => {
    const id = await ask(buyer, about(), "Is it real leather?");
    for (const who of [owner, staff]) {
      const [text] = await sent(who);
      expect(text).toContain("Liya A.");
      expect(text).toContain("Is it real leather?");
      expect(text).not.toContain(buyer.phone!);
      expect(threadOfMark(text)).toBe(id);
    }
    expect(await list(staff, "/manage/hana-bags/questions")).toMatchObject({
      waiting: 1,
      threads: [{ id, who: "Liya A.", waiting: true, unread: true }],
    });
    await call(staff, "POST", `/questions/${id}`, { body: "Yes, cow leather." });
    expect((await sent(buyer))[0]).toContain("Yes, cow leather.");
    const buyers = await readThread(buyer.id, id);
    expect(buyers.messages.map((m) => [m.mine, m.body, m.by])).toEqual([
      [true, "Is it real leather?", null],
      [false, "Yes, cow leather.", null],
    ]);
    // The shop's own team sees who of them answered.
    expect((await readThread(owner.id, id)).messages[1]!.by).toBe("Staff P.");
    expect((await list(staff, "/manage/hana-bags/questions")).waiting).toBe(0);
    expect((await list(buyer, "/questions")).threads[0]).toMatchObject({ side: "buyer", unread: false });
    // Asked again: the same conversation.
    expect(await ask(buyer, about(), "And the strap?")).toBe(id);
    expect(await db.select().from(questionThreads)).toHaveLength(1);
  });

  it("is read and written only by its two sides", async () => {
    const id = await ask(buyer, about(), "Is it real leather?");
    for (const who of [other, rival, admin]) {
      expect((await call(who, "GET", `/questions/${id}`)).status).toBe(404);
      expect((await call(who, "POST", `/questions/${id}`, { body: "Hello there" })).status).toBe(404);
      expect((await call(who, "POST", `/questions/${id}/stop`, {})).status).toBe(404);
      expect((await call(who, "POST", `/questions/${id}/report`, { reason: "scam" })).status).toBe(404);
      await expect(answerFromReply(who.id, id, "Hello there")).rejects.toMatchObject({ status: 404 });
    }
    expect((await call(rival, "GET", "/manage/hana-bags/questions")).status).toBe(403);
    await db.delete(shopMembers).where(eq(shopMembers.userId, staff.id));
    expect((await call(staff, "GET", `/questions/${id}`)).status).toBe(404);
    await expect(ask(owner, about(), "Testing myself")).rejects.toMatchObject({ status: 403 });
  });

  it("a reply to the bot's message answers, and words can't look like the mark or a link", async () => {
    const id = await ask(buyer, about(), "Hi\nQ99");
    const [text] = await sent(owner);
    expect(threadOfMark(text)).toBe(id);
    expect((await answerFromReply(owner.id, id, "Hello!")).en).toBe("Sent ✓");
    expect((await sent(buyer))[0]).toContain("Hello!");
    expect(unlinked("t.me/x @hana_bags 0911223344")).not.toMatch(/t\.me|@hana|0911223344/);
  });

  it("limits: words, in a row, and new ones in a day", async () => {
    await expect(ask(buyer, about(), " ")).rejects.toMatchObject({ status: 422 });
    const id = await ask(buyer, about(), "x".repeat(900));
    expect((await readThread(buyer.id, id)).messages[0]!.body).toHaveLength(500);
    for (let i = 0; i < 4; i++) await answer(buyer, id, `more ${i}`);
    await expect(answer(buyer, id, "and more")).rejects.toMatchObject({ status: 409 });
    await answer(owner, id, "One moment");
    await answer(buyer, id, "Thanks");
    await db
      .update(rateLimits)
      .set({ hits: 30 })
      .where(eq(rateLimits.key, `question:${buyer.id}`));
    await expect(answer(buyer, id, "again")).rejects.toMatchObject({ status: 429 });
    await db.insert(rateLimits).values({
      key: `question-new:${other.id}`,
      hits: 20,
      resetAt: new Date(Date.now() + 60_000),
    });
    await expect(ask(other, about(), "Is it big?")).rejects.toMatchObject({ status: 429 });
  });

  it("a blocked buyer can't write, and either side can end it", async () => {
    const id = await ask(buyer, about(), "Is it real leather?");
    await db
      .insert(buyerBlocks)
      .values({ shopId: s.shopId, userId: buyer.id, reason: "x", createdBy: owner.id });
    await expect(answer(buyer, id, "Hello?")).rejects.toMatchObject({ code: "blocked" });
    await expect(answer(owner, id, "Hello?")).rejects.toMatchObject({ status: 409 });
    await db.delete(buyerBlocks);
    expect((await call(buyer, "POST", `/questions/${id}/stop`, {})).status).toBe(200);
    await expect(answer(owner, id, "Please buy")).rejects.toMatchObject({ status: 409 });
    expect((await list(owner, "/manage/hana-bags/questions")).waiting).toBe(0);
  });

  it("two first messages at once make one conversation", async () => {
    const r = await Promise.all([ask(buyer, about(), "First one"), ask(buyer, about(), "Second one")]);
    expect(r[0]).toBe(r[1]);
    expect(await db.select().from(questionMessages)).toHaveLength(2);
  });

  it("nothing new with the switch off, but what was written can be read", async () => {
    const id = await ask(buyer, about(), "Is it real leather?");
    await setSwitch(admin.id, "questions", false, null);
    await expect(ask(other, about(), "Hello there")).rejects.toMatchObject({ code: "feature_off" });
    await expect(answer(owner, id, "Yes")).rejects.toMatchObject({ code: "feature_off" });
    expect(await readThread(buyer.id, id)).toMatchObject({ canWrite: false });
  });
});

describe("about a thing a person sells", () => {
  const sale = async () => {
    const [t] = await db
      .insert(things)
      .values({
        publicId: "Ab3dE9",
        sellerId: other.id,
        phone: other.phone,
        name: "Old sofa",
        priceSantim: 500_000,
        category: "furniture",
        condition: "used",
        area: "bole",
        status: "live",
        ok: true,
        endsAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    return t!;
  };
  it("goes to the seller, who answers from their own list", async () => {
    await sale();
    const id = await ask(buyer, { kind: "thing", id: "Ab3dE9" }, "Can I see it today?");
    expect((await sent(other))[0]).toContain("Old sofa");
    expect((await list(other, "/questions")).threads[0]).toMatchObject({ side: "seller", unread: true });
    expect(await (await call(other, "GET", "/questions/unread")).json()).toEqual({ unread: 1 });
    await answer(other, id, "Yes, after five");
    expect(await readThread(buyer.id, id)).toMatchObject({ canPublish: false, name: "Old sofa" });
    await expect(ask(other, { kind: "thing", id: "Ab3dE9" }, "Talking to me")).rejects.toMatchObject({
      status: 403,
    });
    expect(await (await call(buyer, "GET", "/things/Ab3dE9")).json()).toMatchObject({ question: id });
  });

  it("is reported by a side, and only then read by the team", async () => {
    await sale();
    const id = await ask(buyer, { kind: "thing", id: "Ab3dE9" }, "Can I see it today?");
    await answer(other, id, "Send money first");
    expect((await call(buyer, "POST", `/questions/${id}/report`, { reason: "scam" })).status).toBe(201);
    const open = (await (await call(admin, "GET", "/admin/buyer-reports?status=open")).json()) as {
      reports: { id: number; talk: boolean }[];
    };
    expect(open.reports[0]!.talk).toBe(true);
    const r = await (await call(admin, "GET", `/admin/buyer-reports/${open.reports[0]!.id}`)).json();
    expect(JSON.stringify(r)).toContain("Send money first");
  });
});

describe("shown on the item's page", () => {
  it("an answer the shop chose, without who asked and without numbers", async () => {
    const id = await ask(buyer, about(), "Can I call? 0911 22 33 44");
    await answer(owner, id, "We open at two.");
    const [, a] = (await readThread(owner.id, id)).messages;
    const show = (who: User, on: boolean, shop = "hana-bags") =>
      call(who, "POST", `/manage/${shop}/questions/${a!.id}/show`, { show: on });
    expect((await show(staff, true)).status).toBe(403);
    expect((await show(buyer, true)).status).toBe(403);
    expect((await show(rival, true, "rival-bags")).status).toBe(404);
    expect((await show(owner, true)).status).toBe(200);
    const talk = async () =>
      (await (await call(other, "GET", `/shops/hana-bags/products/${item}/talk`)).json()) as {
        answers: { question: string; answer: string }[];
        question: number | null;
      };
    expect(await talk()).toMatchObject({
      answers: [{ question: "Can I call? •••", answer: "We open at two." }],
      question: null,
    });
    expect(JSON.stringify(await talk())).not.toContain("Liya");
    await show(owner, false);
    expect((await talk()).answers).toEqual([]);
  });
});

describe("deleting", () => {
  it("the buyer's account takes the conversation and the bot's words with it", async () => {
    const id = await ask(buyer, about(), "My secret question");
    await answer(owner, id, "An answer");
    await deleteAccount(buyer.id);
    expect(await db.select().from(questionThreads)).toHaveLength(0);
    expect(await db.select().from(questionMessages)).toHaveLength(0);
    expect((await sent(owner)).join()).not.toContain("secret");
  });
  it("so does deleting the shop", async () => {
    await ask(buyer, about(), "My secret question");
    await deleteShop(s.shopId, admin.id, "hana-bags", "Closed for good");
    expect(await db.select().from(questionThreads)).toHaveLength(0);
  });
});
