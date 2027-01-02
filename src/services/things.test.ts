import { desc, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auditLog,
  cheatFlags,
  idChecks,
  outbox,
  payments,
  platformSettings,
  platformStaff,
  reports,
  thingPhotos,
  things,
  users,
} from "../db/schema";
import { removeUnusedFiles } from "../jobs/cleanup";
import { bucket, clearBucket, put, removed } from "../test/bucket";
import { bearer, makeShop, makeUser, resetDb } from "../test/fixtures";
import { deleteAccount } from "./account";
import { addBan, liftBan } from "./bans";
import { confirmPayment, markNotReceived, rejectPayment } from "./billing";
import { cleanIds, decideId, idOf, sendId } from "./id-check";
import { shareImage, shareResult } from "./share";
import { clearSwitchCache, setSwitch } from "./switches";
import {
  answerFromBot,
  approveThing,
  cleanThings,
  compareThing,
  createThing,
  declineThing,
  listThings,
  renewThing,
  setSellSettings,
  thingsSweep,
  updateThing,
  adminThing,
} from "./things";
import type { User } from "./users";

vi.mock("./storage", async (actual) => (await import("../test/bucket")).fakeStorage(await actual()));

const app = createApp();
let admin: User, reviewer: User, support: User, seller: User, buyer: User;
beforeEach(async () => {
  await resetDb();
  clearBucket();
  clearSwitchCache();
  [admin, reviewer, support, seller, buyer] = [
    await makeUser(),
    await makeUser(),
    await makeUser(),
    await makeUser({ name: "Hana" }),
    await makeUser({ name: "Liya" }),
  ];
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
    { userId: support.id, role: "support" },
  ]);
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });

let n = 0;
const phone = async (who: User, extra: object = {}) => ({
  name: "iPhone 12, 128 GB",
  priceSantim: 2_500_000,
  talks: true,
  category: "phones",
  condition: "good" as const,
  area: "bole",
  description: "Battery 86%.",
  showPhone: false,
  photos: [await put(who, "thing")],
  clientKey: `form-${++n}-abc`,
  ...extra,
});
const giveId = async (who: User, ok = true) => {
  await sendId(who, { kind: "fayda", key: await put(who, "id") });
  if (ok) await decideId(reviewer.id, who.id, "approve", await sentAt(who));
};
const sentAt = async (who: User) =>
  (await db.select().from(idChecks).where(eq(idChecks.userId, who.id)))[0]!.sentAt.toISOString();
const row = async (publicId: string) =>
  (await db.select().from(things).where(eq(things.publicId, publicId)))[0]!;
const approve = async (publicId: string, by = reviewer) => {
  const t = await row(publicId);
  await approveThing(by.id, t.id, t.updatedAt.toISOString());
};
const onSale = async (who: User, extra: object = {}) => {
  const id = await createThing(who, await phone(who, extra));
  await approve(id);
  return id;
};
const messages = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id)))
    .map((m) => (m.payload as { text: string }).text)
    .join("\n");
/** A photo with something on it, different for each seed. */
const picture = (seed: number, width = 400) => {
  const px = Buffer.alloc(40 * 40 * 3);
  let x = seed * 7919 + 1;
  for (let by = 0; by < 5; by++)
    for (let bx = 0; bx < 5; bx++) {
      x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
      for (let y = 0; y < 8; y++)
        for (let i = 0; i < 8; i++)
          px.fill(x % 256, ((by * 8 + y) * 40 + bx * 8 + i) * 3, ((by * 8 + y) * 40 + bx * 8 + i) * 3 + 3);
    }
  return sharp(px, { raw: { width: 40, height: 40, channels: 3 } })
    .resize(width)
    .jpeg({ quality: 70 })
    .toBuffer();
};

describe("the ID", () => {
  it("is asked once, before the first thing, and again for a new number", async () => {
    await expect(createThing(seller, await phone(seller))).rejects.toMatchObject({
      fields: { id: "Needed" },
    });
    await giveId(seller, false);
    const id = await createThing(seller, await phone(seller));
    await expect(approve(id)).rejects.toMatchObject({ message: "Check this person's ID first." });
    await decideId(reviewer.id, seller.id, "approve", await sentAt(seller));
    await approve(id);
    expect(await idOf(seller)).toMatchObject({ status: "approved" });
    await expect(giveId(seller, false)).rejects.toMatchObject({ message: "Your ID is already checked." });
    await db.update(users).set({ phone: "+251911000001" }).where(eq(users.id, seller.id));
    const [moved] = await db.select().from(users).where(eq(users.id, seller.id));
    expect(await idOf(moved!)).toEqual({ status: "none" });
    await expect(createThing(moved!, await phone(moved!))).rejects.toMatchObject({
      fields: { id: "Needed" },
    });
  });

  it("is opened only by those who check it, never cached, and each opening is written down", async () => {
    await giveId(seller, false);
    for (const who of [support, buyer, seller])
      expect((await call(who, "GET", `/admin/ids/${seller.id}/photo`)).status).toBe(403);
    const r = await call(reviewer, "GET", `/admin/ids/${seller.id}/photo`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    await call(admin, "GET", `/admin/ids/${seller.id}/photo`);
    const log = await db.select().from(auditLog).where(eq(auditLog.action, "platform.id_open"));
    expect(log.map((l) => [l.actorUserId, l.target])).toEqual([
      [reviewer.id, `user:${seller.id}`],
      [admin.id, `user:${seller.id}`],
    ]);
  });

  it("nobody checks their own", async () => {
    await sendId(reviewer, { kind: "kebele", key: await put(reviewer, "id") });
    const at = await sentAt(reviewer);
    await expect(decideId(reviewer.id, reviewer.id, "approve", at)).rejects.toMatchObject({ status: 403 });
    expect((await call(reviewer, "GET", `/admin/ids/${reviewer.id}/photo`)).status).toBe(403);
  });

  it("another photo, or a no: the photo goes at once, and a no lasts 30 days, for the number too", async () => {
    await giveId(seller, false);
    const id = await createThing(seller, await phone(seller));
    await expect(decideId(reviewer.id, seller.id, "ask", await sentAt(seller), "")).rejects.toMatchObject({
      status: 422,
    });
    await decideId(reviewer.id, seller.id, "ask", await sentAt(seller), "It's blurred");
    expect(removed).toHaveLength(1);
    expect((await row(id)).status).toBe("waiting");
    await giveId(seller, false);
    await expect(
      decideId(reviewer.id, seller.id, "decline", "2026-01-01T00:00:00.000Z", "Not real"),
    ).rejects.toMatchObject({
      message: "They sent another photo. Look at it first.",
    });
    await decideId(reviewer.id, seller.id, "decline", await sentAt(seller), "Not their own ID");
    expect(removed).toHaveLength(2);
    expect((await row(id)).status).toBe("declined");
    await expect(giveId(seller, false)).rejects.toMatchObject({ status: 409 });
    await db.update(users).set({ phone: null }).where(eq(users.id, seller.id));
    const other = await makeUser({ phone: seller.phone });
    await expect(giveId(other, false)).rejects.toMatchObject({ status: 409 });
    await db.update(idChecks).set({ decidedAt: sql`now() - interval '31 days'` });
    await giveId(other, false);
  });

  it("only takes a photo this person uploaded for it", async () => {
    const theirs = await put(buyer, "id");
    await expect(sendId(seller, { kind: "fayda", key: theirs })).rejects.toMatchObject({ status: 422 });
    const thing = await put(seller, "thing");
    await expect(sendId(seller, { kind: "fayda", key: thing })).rejects.toMatchObject({ status: 422 });
  });

  it("the photo of an approved one goes 90 days after the last thing for sale; the date stays", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    await db.update(idChecks).set({ decidedAt: sql`now() - interval '91 days'` });
    expect(await cleanIds()).toBe(0);
    await db
      .update(things)
      .set({ status: "sold", updatedAt: sql`now() - interval '91 days'` })
      .where(eq(things.publicId, id));
    expect(await cleanIds()).toBe(1);
    expect(removed.some((k) => k.startsWith("i/"))).toBe(true);
    expect(await idOf(seller)).toMatchObject({ status: "approved", checkedAt: expect.any(String) });
    await createThing(seller, await phone(seller));
  });
});

describe("selling", () => {
  it("is shown after the team's yes, without a phone number anywhere", async () => {
    await giveId(seller);
    const id = await createThing(seller, await phone(seller));
    expect((await call(buyer, "GET", `/things/${id}`)).status).toBe(404);
    expect((await listThings({})).things).toHaveLength(0);
    await approve(id);
    const page = await (await call(buyer, "GET", `/things/${id}`)).text();
    expect(page).toContain("iPhone 12");
    expect(page).not.toContain(seller.phone!);
    expect((await call(buyer, "POST", `/things/${id}/phone`)).status).toBe(404);
    expect(JSON.parse(page)).toMatchObject({ seller: { name: "Hana" }, own: false, hasPhone: false });
    await updateThing(seller, id, await phone(seller, { photos: [await key(id)], showPhone: true }));
    expect(await (await call(buyer, "POST", `/things/${id}/phone`)).json()).toEqual({ phone: seller.phone });
    // Opened by two people: counted once each.
    await call(buyer, "GET", `/things/${id}`);
    await call(admin, "GET", `/things/${id}`);
    await call(seller, "GET", `/things/${id}`);
    expect((await row(id)).opened).toBe(2);
    expect(await messages(seller)).toContain("is on sale now");
  });
  const key = async (id: string) =>
    (
      await db
        .select()
        .from(thingPhotos)
        .where(eq(thingPhotos.thingId, (await row(id)).id))
    )[0]!.key!;

  it("is found by its words in both languages, and by kind", async () => {
    await giveId(seller);
    await onSale(seller);
    await onSale(seller, { name: "ሶፋ ሁለት መቀመጫ", category: "furniture", area: "Megenagna corner" });
    const names = async (q: string) => (await listThings({ q })).things.map((t) => t.name);
    expect(await names("iphone")).toHaveLength(1);
    expect(await names("IPHONES 12")).toHaveLength(1);
    expect(await names("ስልክ")).toEqual(["iPhone 12, 128 GB"]);
    expect(await names("ቦሌ iphone")).toHaveLength(1);
    expect(await names("ሶፋ")).toHaveLength(1);
    expect(await names("fridge")).toHaveLength(0);
    expect(await names("100%_")).toHaveLength(0);
    const all = await listThings({});
    expect(all).toMatchObject({ total: 2, next: null });
    expect(all.kinds.map((k) => [k.key, k.count])).toEqual([
      ["furniture", 1],
      ["phones", 1],
    ]);
    expect((await listThings({ category: "phones" })).things).toHaveLength(1);
  });

  it("three at a time are free, by person and by number, also when two are sent at once", async () => {
    await giveId(seller);
    await onSale(seller);
    await createThing(seller, await phone(seller));
    const forms = [await phone(seller), await phone(seller)];
    const r = await Promise.allSettled(forms.map((f) => createThing(seller, f)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.find((x) => x.status === "rejected")).toMatchObject({ reason: { fields: { place: "Full" } } });
    // The same number on another account has no more places.
    await db.update(users).set({ phone: null }).where(eq(users.id, seller.id));
    const other = await makeUser({ phone: seller.phone });
    await giveId(other);
    await expect(createThing(other, await phone(other))).rejects.toMatchObject({ fields: { place: "Full" } });
    await db
      .update(things)
      .set({ endsAt: sql`now() - interval '1 minute'` })
      .where(eq(things.status, "live"));
    await createThing(other, await phone(other));
  });

  it("a form sent twice is saved once", async () => {
    await giveId(seller);
    const form = await phone(seller);
    const [a, b] = await Promise.all([createThing(seller, form), createThing(seller, form)]);
    expect(a).toBe(b);
    expect(await db.select().from(things)).toHaveLength(1);
  });

  it("refuses what isn't theirs, and what is missing", async () => {
    await giveId(seller);
    const theirs = await put(buyer, "thing");
    await expect(createThing(seller, await phone(seller, { photos: [theirs] }))).rejects.toMatchObject({
      fields: { photos: "Invalid" },
    });
    await expect(createThing(seller, await phone(seller, { photos: [] }))).rejects.toMatchObject({
      status: 422,
    });
    await expect(createThing(seller, await phone(seller, { category: "car_rental" }))).rejects.toMatchObject({
      status: 422,
    });
    const used = await phone(seller);
    await createThing(seller, used);
    await expect(createThing(seller, await phone(seller, { photos: used.photos }))).rejects.toMatchObject({
      fields: { photos: "Invalid" },
    });
    const id = await onSale(seller);
    for (const [method, path, data] of [
      ["GET", "", undefined],
      ["PUT", "", await phone(buyer)],
      ["POST", "/sold", {}],
      ["POST", "/renew", {}],
      ["DELETE", "", undefined],
    ] as const)
      expect([404, 409]).toContain((await call(buyer, method, `/sell/things/${id}${path}`, data)).status);
    expect((await row(id)).status).toBe("live");
    const noPhone = await makeUser({ phone: null });
    await expect(createThing(noPhone, await phone(noPhone))).rejects.toMatchObject({
      code: "phone_required",
    });
  });

  it("goes back to the team for new words, area, photos or a far price, and not for the rest", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    const same = await phone(seller, { photos: [await key(id)] });
    const end = (await row(id)).endsAt!;
    expect(await updateThing(seller, id, { ...same, priceSantim: 2_200_000 })).toEqual({ checking: false });
    // The area is words that buyers read too.
    expect(await updateThing(seller, id, { ...same, priceSantim: 2_200_000, area: "Piassa" })).toEqual({
      checking: true,
    });
    await approve(id);
    // Small steps add up against the approved price.
    expect(await updateThing(seller, id, { ...same, priceSantim: 1_900_000 })).toEqual({ checking: true });
    expect((await listThings({})).things).toHaveLength(0);
    await approve(id);
    expect((await row(id)).endsAt).toEqual(end);
    expect(await updateThing(seller, id, { ...same, priceSantim: 1_900_000, name: "iPhone 15" })).toEqual({
      checking: true,
    });
    await approve(id);
    const old = await key(id);
    expect(
      await updateThing(seller, id, {
        ...same,
        name: "iPhone 15",
        priceSantim: 1_900_000,
        photos: [await put(seller, "thing")],
      }),
    ).toEqual({ checking: true });
    expect(removed).toContain(old);
  });

  it("isn't approved unseen: a change meanwhile, one's own, or a second time", async () => {
    await giveId(seller);
    const id = await createThing(seller, await phone(seller));
    const t = await row(id);
    await updateThing(seller, id, await phone(seller, { photos: [await key(id)], name: "Something else" }));
    await expect(approveThing(reviewer.id, t.id, t.updatedAt.toISOString())).rejects.toMatchObject({
      message: "The seller changed it meanwhile. Look at it again.",
    });
    const now = (await row(id)).updatedAt.toISOString();
    const r = await Promise.allSettled([
      approveThing(reviewer.id, t.id, now),
      approveThing(admin.id, t.id, now),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    await giveId(seller).catch(() => {});
    await sendId(reviewer, { kind: "kebele", key: await put(reviewer, "id") });
    const own = await createThing(reviewer, await phone(reviewer));
    await expect(approve(own)).rejects.toMatchObject({ status: 403 });
  });

  it("who in the team may do what", async () => {
    await giveId(seller);
    const id = await createThing(seller, await phone(seller));
    const t = await row(id);
    const seen = { seen: t.updatedAt.toISOString() };
    expect((await call(buyer, "GET", "/admin/things")).status).toBe(403);
    expect((await call(support, "GET", `/admin/things/${t.id}`)).status).toBe(200);
    expect((await call(support, "GET", "/admin/ids")).status).toBe(403);
    expect((await call(support, "POST", `/admin/things/${t.id}/approve`, seen)).status).toBe(403);
    expect(
      (await call(support, "POST", `/admin/things/${t.id}/decline`, { reason: "Not allowed" })).status,
    ).toBe(403);
    expect((await call(reviewer, "PUT", "/admin/things/settings", { free: 9 })).status).toBe(403);
    expect((await call(reviewer, "POST", `/admin/things/${t.id}/approve`, seen)).status).toBe(200);
    // Support can take off what buyers see.
    expect(
      (await call(support, "POST", `/admin/things/${t.id}/decline`, { reason: "It is stolen" })).status,
    ).toBe(200);
    expect(await messages(seller)).toContain("It is stolen");
    const dash = (await (await call(admin, "GET", "/admin/dashboard")).json()) as { things: number };
    expect(dash.things).toBe(0);
  });
});

describe("one more, for a fee", () => {
  const fee = async (amountSantim = 5_000, reference = "TX12345") => ({
    method: "telebirr" as const,
    reference,
    receiptKey: await put(seller, "fee"),
    amountSantim,
  });
  beforeEach(async () => {
    await db.insert(platformSettings).values({
      key: "billing",
      value: { enabled: false, payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" } },
    });
    await setSellSettings(admin.id, { free: 1, feeSantim: 5_000 });
    await giveId(seller);
    await onSale(seller);
  });
  const waiting = async () => (await db.select().from(payments).where(eq(payments.status, "waiting")))[0]!;

  it("is asked for, checked on the Payments page, and then the team looks at the thing", async () => {
    await expect(createThing(seller, await phone(seller))).rejects.toMatchObject({
      fields: { fee: "Due", amountSantim: 5_000 },
    });
    await expect(createThing(seller, await phone(seller, { fee: await fee(1) }))).rejects.toMatchObject({
      fields: { amount: "Changed" },
    });
    const id = await createThing(seller, await phone(seller, { fee: await fee() }));
    expect(await row(id)).toMatchObject({ status: "unpaid", extra: true });
    const list = (await (await call(reviewer, "GET", "/admin/payments?tab=waiting")).json()) as {
      payments: { thingName: string; kind: string }[];
    };
    expect(list.payments[0]).toMatchObject({ kind: "thing", thingName: "iPhone 12, 128 GB" });
    const p = await waiting();
    await expect(confirmPayment(p.id, seller.id)).rejects.toMatchObject({ status: 403 });
    await confirmPayment(p.id, reviewer.id);
    expect((await row(id)).status).toBe("waiting");
    await approve(id);
    expect((await listThings({})).things).toHaveLength(2);
    // A receipt is used once.
    await expect(
      createThing(seller, await phone(seller, { fee: await fee(5_000, "tx 12345") })),
    ).rejects.toMatchObject({ fields: { reference: "Used" } });
  });

  it("a refused payment can be sent again; a taken-off thing's money goes back", async () => {
    const id = await createThing(seller, await phone(seller, { fee: await fee() }));
    await expect(renewThing(seller, id, await fee(5_000, "TX777"))).rejects.toMatchObject({
      message: "Your payment is already being checked.",
    });
    await rejectPayment((await waiting()).id, reviewer.id, "No such number");
    expect(await messages(seller)).toContain("No such number");
    await renewThing(seller, id, await fee(5_000, "TX777"));
    await call(seller, "DELETE", `/sell/things/${id}`);
    const p = await waiting();
    await expect(confirmPayment(p.id, reviewer.id)).rejects.toMatchObject({ status: 409 });
    await rejectPayment(p.id, reviewer.id, "The thing was taken off", true);
    await expect(deleteAccount(seller.id)).rejects.toMatchObject({ status: 409 });
    expect((await call(admin, "POST", `/admin/payments/${p.id}/refunded`)).status).toBe(200);
    expect(await messages(seller)).toContain("We sent back your payment");
  });

  it("never loses a fee that was sent: what can't go on sale is written down to send back", async () => {
    const lost = { message: expect.stringContaining("We will send your fee back") as string };
    const back = async (reason: string) => {
      const [p] = await db.select().from(payments).orderBy(desc(payments.id)).limit(1);
      expect(p).toMatchObject({ kind: "thing", status: "to_refund", note: reason, submittedBy: seller.id });
      expect(await messages(reviewer)).toContain("Check that it arrived, then send it back");
      expect(await messages(seller)).toContain(reason);
      return p!;
    };
    const id = await createThing(seller, await phone(seller, { fee: await fee() }));
    await rejectPayment((await waiting()).id, reviewer.id, "No such number");
    await setSwitch(admin.id, "sell_one", false, null);
    await expect(renewThing(seller, id, await fee(5_000, "TX1001"))).rejects.toMatchObject(lost);
    await back("Selling one thing is paused for now. Please try again later.");
    await setSwitch(admin.id, "sell_one", true, null);
    await db.update(idChecks).set({ status: "declined" });
    const form = await phone(seller, { fee: await fee(5_000, "TX1002") });
    await expect(createThing(seller, form)).rejects.toMatchObject(lost);
    const p = await back("Send a photo of your ID first.");
    const [kept] = await db.select().from(things).where(eq(things.id, p.thingId!));
    expect(kept).toMatchObject({ status: "declined", extra: false, ok: false });
    // The same form sent again changes nothing, and doesn't say it went well.
    await expect(createThing(seller, form)).rejects.toMatchObject(lost);
    // The money never came: closed without saying it was sent back.
    await markNotReceived(p.id, admin.id, "No such number");
    expect(await messages(seller)).toContain("the money didn't reach Yene Store");
    expect((await row(id)).status).toBe("unpaid");
    await db.update(idChecks).set({ status: "approved" });
    await setSellSettings(admin.id, { free: 9, feeSantim: 5_000 });
    expect(await renewThing(seller, id, await fee(5_000, "TX1003"))).toEqual({ status: "waiting" });
    expect(await messages(seller)).toContain("costs nothing. We will send your fee back.");
    expect(await db.select().from(payments).where(eq(payments.status, "to_refund"))).toHaveLength(2);
    // Not without end: as many a day as new things.
    for (let i = 0; i < 25; i++)
      await renewThing(seller, id, await fee(5_000, `TX2${String(i).padStart(3, "0")}`)).catch(() => {});
    expect((await db.select().from(payments)).length).toBeLessThan(25);
  });

  it("a no with the money back, and paying again after the 30 days", async () => {
    const id = await createThing(seller, await phone(seller, { fee: await fee() }));
    await confirmPayment((await waiting()).id, reviewer.id);
    await approve(id);
    await expect(renewThing(seller, id)).rejects.toMatchObject({ status: 409 });
    await db
      .update(things)
      .set({ endsAt: sql`now() - interval '1 minute'` })
      .where(eq(things.publicId, id));
    await thingsSweep();
    expect((await row(id)).status).toBe("ended");
    await expect(renewThing(seller, id)).rejects.toMatchObject({ fields: { fee: "Due" } });
    await renewThing(seller, id, await fee(5_000, "TX888"));
    await confirmPayment((await waiting()).id, reviewer.id);
    // Already looked at: it goes straight on sale.
    expect((await row(id)).status).toBe("live");
    await declineThing({ id: admin.id, canDecide: true }, (await row(id)).id, "Not allowed here", true);
    expect(await row(id)).toMatchObject({ status: "declined", extra: false });
    expect(await db.select().from(payments).where(eq(payments.status, "to_refund"))).toHaveLength(1);
  });

  it("a refused ID gives back only what a place still costs, and no payment gets past it", async () => {
    const once = await createThing(seller, await phone(seller, { fee: await fee() }));
    await confirmPayment((await waiting()).id, reviewer.id);
    await approve(once);
    // Its paid month is over, and now it stands in a free place: that fee was used.
    await db.update(things).set({ extra: false }).where(eq(things.publicId, once));
    const two = await createThing(seller, await phone(seller, { fee: await fee(5_000, "TX2222") }));
    await confirmPayment((await waiting()).id, reviewer.id);
    const three = await createThing(seller, await phone(seller, { fee: await fee(5_000, "TX3333") }));
    await db.update(users).set({ phone: "+251911999888" }).where(eq(users.id, seller.id));
    await sendId({ ...seller, phone: "+251911999888" }, { kind: "fayda", key: await put(seller, "id") });
    await decideId(reviewer.id, seller.id, "decline", await sentAt(seller), "Not their own ID");
    expect(await row(once)).toMatchObject({ status: "declined", ok: false });
    expect(await row(two)).toMatchObject({ status: "declined", extra: false });
    expect(await row(three)).toMatchObject({ status: "unpaid", ok: false });
    expect(await db.select().from(payments).where(eq(payments.status, "to_refund"))).toMatchObject([
      { reference: "TX2222" },
    ]);
    const p = await waiting();
    await expect(confirmPayment(p.id, reviewer.id)).rejects.toMatchObject({ status: 409 });
    await rejectPayment(p.id, reviewer.id, "The ID wasn't accepted", true);
    expect((await row(three)).status).toBe("unpaid");
  });
});

describe("what the team is warned about", () => {
  it("a price far below similar things, only with enough to compare", async () => {
    const owner = await makeUser();
    await giveId(seller);
    const id = await createThing(seller, await phone(seller, { priceSantim: 500_000 }));
    expect((await adminThing((await row(id)).id)).warnings.lowPrice).toBeNull();
    for (let i = 0; i < 5; i++) {
      const s = await makeShop(`phones-${i}`, owner, [
        { name: "iPhone 12 128 GB", priceSantim: 2_400_000 + i * 50_000, stock: 3 },
      ]);
      await db.execute(sql`update shops set type = 'phones' where id = ${s.shopId}`);
    }
    const { findSweep } = await import("./find-index");
    await findSweep();
    await db.update(things).set({ comparedAt: null });
    await compareThing((await row(id)).id);
    expect((await adminThing((await row(id)).id)).warnings.lowPrice).toEqual({ usualSantim: 2_500_000 });
    const flags = await db.select().from(cheatFlags);
    expect(flags.map((f) => f.kind).sort()).toEqual(["low_price", "new_account"]);
    await approve(id);
    expect((await db.select().from(cheatFlags)).every((f) => f.status === "fine")).toBe(true);
  });

  it("a photo used before by someone else, also smaller or saved again", async () => {
    await giveId(seller);
    await giveId(buyer);
    const first = await createThing(
      seller,
      await phone(seller, { photos: [await put(seller, "thing", await picture(1))] }),
    );
    await thingsSweep();
    const copy = await sharp(await picture(1, 900))
      .jpeg({ quality: 40 })
      .toBuffer();
    const second = await createThing(
      buyer,
      await phone(buyer, { photos: [await put(buyer, "thing", copy)] }),
    );
    const other = await createThing(
      buyer,
      await phone(buyer, { photos: [await put(buyer, "thing", await picture(2))] }),
    );
    const warn = async (id: string) => (await adminThing((await row(id)).id)).warnings.usedPhoto;
    expect((await warn(second)).map((w) => w.id)).toEqual([(await row(first)).id]);
    expect(await warn(other)).toEqual([]);
    expect(await warn(first)).toHaveLength(1);
    // The seller's own photo again isn't a warning.
    const mine = await createThing(
      seller,
      await phone(seller, { photos: [await put(seller, "thing", await picture(2))] }),
    );
    await db.delete(things).where(eq(things.publicId, other));
    expect(await warn(mine)).toEqual([]);
  });
});

describe("time", () => {
  it("asks before the end, once, and the buttons answer", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    await thingsSweep();
    expect(await messages(seller)).not.toContain("still for sale");
    await db.update(things).set({ endsAt: sql`now() + interval '2 days'` });
    await Promise.all([thingsSweep(), thingsSweep()]);
    await thingsSweep();
    const asks = (await db.select().from(outbox)).filter((m) => m.dedupeKey?.includes(":ask:"));
    expect(asks).toHaveLength(1);
    const t = await row(id);
    expect(await answerFromBot(buyer.id, t.id, true)).toBeNull();
    expect((await answerFromBot(seller.id, t.id, false))!.en).toContain("30 more days");
    expect(Math.round(((await row(id)).endsAt!.getTime() - Date.now()) / 86_400_000)).toBe(30);
    expect((await answerFromBot(seller.id, t.id, true))!.en).toContain("sold");
    expect((await call(buyer, "GET", `/things/${id}`)).status).toBe(404);
    expect(await answerFromBot(seller.id, t.id, false)).toBeNull();
  });

  it("ends after 30 days, tells once, and can go on again without the team", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    await db.update(things).set({ endsAt: sql`now() - interval '1 minute'` });
    expect((await listThings({})).things).toHaveLength(0);
    await Promise.all([thingsSweep(), thingsSweep()]);
    expect((await row(id)).status).toBe("ended");
    expect((await db.select().from(outbox)).filter((m) => m.dedupeKey?.includes(":ended:"))).toHaveLength(1);
    expect(await renewThing(seller, id)).toEqual({ status: "live" });
  });
});

describe("hidden", () => {
  it("a banned person's things, until the ban is over", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    await addBan(admin.id, {
      userId: seller.id,
      areas: ["sell"],
      reason: "other",
      note: "Sold a fake",
      days: 0,
    });
    expect((await listThings({})).things).toHaveLength(0);
    expect((await call(buyer, "GET", `/things/${id}`)).status).toBe(404);
    await expect(shareResult({ kind: "thing", thingId: id }, "en")).rejects.toMatchObject({ status: 404 });
    await expect(createThing(seller, await phone(seller))).rejects.toMatchObject({ code: "banned" });
    await expect(renewThing(seller, id)).rejects.toMatchObject({ code: "banned" });
    const [ban] = await db.execute<{ id: number }>(sql`select id from bans`);
    await liftBan(admin.id, ban!.id, "It was a mistake");
    expect((await listThings({})).things).toHaveLength(1);
  });

  it("everything, with the switch off", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    await setSwitch(admin.id, "sell_one", false, null);
    expect(await listThings({})).toMatchObject({ things: [], total: 0 });
    expect((await call(buyer, "GET", `/things/${id}`)).status).toBe(404);
    await expect(createThing(seller, await phone(seller))).rejects.toMatchObject({ code: "feature_off" });
    // The seller can still take it off.
    expect((await call(seller, "POST", `/sell/things/${id}/sold`, {})).status).toBe(200);
  });
});

describe("share card and web page", () => {
  it("shows the thing and that it is sold by a person", async () => {
    await giveId(seller);
    const id = await onSale(seller, {
      description: "Call 0911 223344 or @hana_sells",
      photos: [await put(seller, "thing", await picture(3))],
    });
    const card = await shareResult({ kind: "thing", thingId: id }, "en");
    expect(card.caption).toContain("Sold by a person, not a shop");
    expect((await shareImage("t", id, "1.1.1.1")).own).toBe(true);
    const page = await app.request(`/thing/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Sold by a person, not a shop");
    expect(html).toContain(`startapp=thing_${id}`);
    for (const secret of ["223344", "hana_sells", seller.phone!, "Hana"]) expect(html).not.toContain(secret);
    expect((await app.request(`/THING/${id}`)).status).toBe(200);
    expect((await app.request("/thing/zzzzzz")).status).toBe(404);
    expect((await app.request("/thing")).status).toBe(404);
    expect(await (await app.request("/sitemap-pages.xml")).text()).toContain(`/thing/${id}`);
  });
});

describe("reports", () => {
  it("a thing can be reported once, and taking it off closes the reports", async () => {
    await giveId(seller);
    const id = await onSale(seller);
    expect((await call(seller, "POST", `/things/${id}/report`, { reason: "fake" })).status).toBe(403);
    expect(await (await call(buyer, "POST", `/things/${id}/report`, { reason: "fake" })).json()).toEqual({
      already: false,
    });
    expect(await (await call(buyer, "POST", `/things/${id}/report`, { reason: "scam" })).json()).toEqual({
      already: true,
    });
    const list = (await (await call(support, "GET", "/admin/buyer-reports?status=open")).json()) as {
      reports: { id: number; shop: unknown; thing: { id: number } }[];
    };
    const t = await row(id);
    expect(list.reports[0]).toMatchObject({ shop: null, thing: { id: t.id, name: t.name } });
    await declineThing({ id: support.id, canDecide: false }, t.id, "It is a fake");
    expect((await db.select().from(reports))[0]).toMatchObject({ status: "closed" });
  });
});

describe("deleting and cleaning", () => {
  it("deleting the account removes the ID, the photos and the words", async () => {
    await giveId(seller);
    const id = await onSale(seller, { description: "My flat, door 12" });
    await deleteAccount(seller.id);
    const t = await row(id);
    expect(t).toMatchObject({ status: "removed", name: "(removed)", description: null, phone: null });
    expect(await db.select().from(idChecks)).toHaveLength(0);
    expect(bucket.size).toBe(0);
    expect((await listThings({})).things).toHaveLength(0);
  });

  it("a no stays after deleting the account", async () => {
    await giveId(seller, false);
    await decideId(reviewer.id, seller.id, "decline", await sentAt(seller), "Not their own ID");
    await deleteAccount(seller.id);
    await db
      .update(users)
      .set({ phone: "+251911000009", phoneVerifiedAt: sql`now()` })
      .where(eq(users.id, seller.id));
    const [back] = await db.select().from(users).where(eq(users.id, seller.id));
    await expect(giveId(back!, false)).rejects.toMatchObject({ status: 409 });
  });

  it("the hourly cleaner keeps what is used and removes what isn't", async () => {
    await giveId(seller, false);
    const id = await createThing(seller, await phone(seller));
    const lost = [
      await put(seller, "thing"),
      await put(seller, "id"),
      await put(seller, "fee"),
      await put(seller, "review"),
    ];
    const kept = bucket.size - lost.length;
    await removeUnusedFiles();
    expect(bucket.size).toBe(kept);
    expect(removed.sort()).toEqual(lost.sort());
    await db
      .update(things)
      .set({ status: "sold", updatedAt: sql`now() - interval '31 days'` })
      .where(eq(things.publicId, id));
    expect(await cleanThings()).toBe(1);
    expect(await cleanThings()).toBe(0);
  });
});
