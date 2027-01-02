import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  auctions,
  depositMoves,
  depositReturns,
  orders,
  outbox,
  payments,
  platformStaff,
  products,
  shops,
  strikes,
  variantStock,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { marketSweep } from "../jobs/market";
import { deleteAccount } from "./account";
import { auctionView, createAuction, movedEnd, placeBid, setAuctionRules } from "./auctions";
import { addBan, toDecide } from "./bans";
import { setBilling } from "./billing";
import { coveredBy, depositFor, walletOf } from "./deposit-wallet";
import { clearSwitchCache, setSwitch } from "./switches";
import { pauseShop } from "./manage-pause";
import type { User } from "./users";

const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => ({
  ...(await importActual<typeof import("./storage")>()),
  paperExists: async (key: string) => uploaded.has(key),
}));
const { personFolder } = await import("./storage");

const app = createApp();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const call = async (who: User, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
};
const etb = (n: number) => n * 100;
let admin: User, checker: User, owner: User, a: User, b: User, c: User, s: TestShop;
let n = 0;

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  uploaded.clear();
  n = 0;
  [admin, checker, owner, a, b, c] = [
    await makeUser(),
    await makeUser(),
    await makeUser({ name: "Owner" }),
    await makeUser({ name: "Liya Abebe" }),
    await makeUser({ name: "Dawit Mola" }),
    await makeUser({ name: "Sara Haile" }),
  ];
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: checker.id, role: "reviewer" },
  ]);
  await setBilling(admin.id, { payTo: { telebirrNumber: "0911000000", telebirrName: "Yene Store" } });
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 12", priceSantim: etb(30_000), stock: 5 }]);
  await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, s.shopId));
  s.shop.verifiedAt = new Date();
});

const evening = () => {
  const d = new Date(Date.now() + 24 * 3600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 17)).toISOString();
};
const input = (over: object = {}) => ({
  productId: s.productPublicIds[0]!,
  variantId: s.variants[0]!,
  firstSantim: etb(15_000),
  stepSantim: etb(500),
  reserveSantim: null,
  buyNowSantim: null,
  startsAt: null,
  endsAt: evening(),
  ...over,
});
const start = (over: object = {}) => createAuction(s.shop, s.shopId, owner.id, input(over));
const bid = (who: User, id: string, amount: number, max: number | null = null) =>
  placeBid(who, id, { amountSantim: etb(amount), maxSantim: max === null ? null : etb(max), sure: true });
const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const personReceipt = (who: User) => {
  const key = `${personFolder("fee", who.id)}${crypto.randomUUID()}.jpg`;
  uploaded.add(key);
  return key;
};
const send = (who: User, amount: number, over: object = {}) =>
  call(who, "POST", "/deposit", {
    amountSantim: etb(amount),
    method: "telebirr",
    reference: `DEP${++n}ABC`,
    receiptKey: personReceipt(who),
    ...over,
  });
const lastPayment = async () =>
  (
    await db
      .select()
      .from(payments)
      .orderBy(sql`id desc`)
      .limit(1)
  )[0]!;
/** Sends a deposit and has the team confirm it. */
const pay = async (who: User, amount: number) => {
  expect((await send(who, amount)).status).toBe(201);
  expect((await call(checker, "POST", `/admin/payments/${(await lastPayment()).id}/confirm`)).status).toBe(
    200,
  );
};
const has = async (who: User) => {
  const w = await walletOf(who.id);
  return { balance: w.balance / 100, inUse: w.inUse / 100, free: w.free / 100 };
};
const row = async (id: number) => (await db.select().from(auctions).where(eq(auctions.id, id)))[0]!;
const end = async (id: number) => {
  await db.execute(sql`update auctions set starts_at = now() - interval '2 days',
    ends_at = least(ends_at, now() - interval '1 second') where id = ${id} and status = 'open'`);
  await marketSweep();
};
const late = async (id: number) => {
  await db.execute(sql`update auctions set win_until = now() - interval '1 second' where id = ${id}`);
  await marketSweep();
};
const told = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id)).orderBy(outbox.id))
    .map((m) => (m.payload as { text: string }).text)
    .join("\n---\n");

describe("the sums", () => {
  it("rounds what is needed up to whole birr, and what it covers down, and the two agree", () => {
    expect(depositFor(etb(30_000), 5)).toBe(etb(1_500));
    expect(depositFor(etb(25_050), 5)).toBe(etb(1_253));
    expect(coveredBy(etb(1_500), 5)).toBe(etb(30_000));
    for (const pct of [1, 3, 5, 7, 13, 50])
      for (const has of [1, 7, 99, 1_253]) {
        const most = coveredBy(etb(has), pct);
        expect(depositFor(most, pct)).toBeLessThanOrEqual(etb(has));
        expect(depositFor(most + 100, pct)).toBeGreaterThan(etb(has));
      }
    expect(coveredBy(-5, 5)).toBe(0);
  });
  it("keeps an auction as long as it was chosen when it starts late, and never ends it at night", () => {
    const at = (h: number, d = 2) => new Date(Date.UTC(2027, 0, d, h - 3));
    expect(movedEnd(at(10), at(20), at(9))).toEqual(at(20));
    expect(movedEnd(at(10), at(20), at(12))).toEqual(at(22));
    expect(movedEnd(at(10), at(20), at(13))).toEqual(at(8, 3));
    expect(movedEnd(at(10), at(20), at(18))).toEqual(at(8, 3));
  });
});

describe("paying the deposit", () => {
  it("counts only once the team has seen the money, and the person is told", async () => {
    expect((await send(a, 1_500)).status).toBe(201);
    expect(await has(a)).toEqual({ balance: 0, inUse: 0, free: 0 });
    expect(await told(checker)).toContain("a deposit of 1,500 ETB");
    const p = await lastPayment();
    expect((await call(a, "POST", `/admin/payments/${p.id}/confirm`)).status).toBe(403);
    const both = await Promise.all(
      [1, 2].map(() => call(checker, "POST", `/admin/payments/${p.id}/confirm`)),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await has(a)).toEqual({ balance: 1_500, inUse: 0, free: 1_500 });
    expect(await told(a)).toContain("You can now bid up to 30,000 ETB");
  });

  it("refuses the same number twice, someone else's photo, a sixth waiting one, and odd amounts", async () => {
    expect((await send(a, 100, { reference: "SAME123" })).status).toBe(201);
    expect((await send(b, 100, { reference: "same 123" })).status).toBe(409);
    expect((await send(a, 100, { receiptKey: personReceipt(b) })).status).toBe(422);
    expect((await send(a, 5)).status).toBe(422);
    expect((await send(a, 10.5)).status).toBe(422);
    expect((await send(a, 100, { method: "bank" })).status).toBe(422);
    for (let i = 0; i < 4; i++) expect((await send(a, 100)).status).toBe(201);
    expect((await send(a, 100)).status).toBe(409);
  });

  it("writes money down that was sent while auctions were switched off, and says they can't bid", async () => {
    await db.execute(sql`update feature_switches set enabled = false where key = 'auctions'`);
    clearSwitchCache();
    await pay(a, 300);
    expect(await has(a)).toEqual({ balance: 300, inUse: 0, free: 300 });
    expect(await told(a)).toContain("You can't bid right now");
    expect((await call(a, "POST", "/deposit/back")).status).toBe(200);
  });

  it("gives nothing for money that wasn't found or is sent back, and staff can't check their own", async () => {
    await send(a, 200);
    let p = await lastPayment();
    expect(
      (await call(checker, "POST", `/admin/payments/${p.id}/reject`, { note: "Not found" })).status,
    ).toBe(200);
    expect(await told(a)).toContain("We couldn't find your deposit");
    await send(a, 200);
    p = await lastPayment();
    await call(checker, "POST", `/admin/payments/${p.id}/reject`, { note: "Too late", refund: true });
    expect((await call(admin, "POST", `/admin/payments/${p.id}/refunded`)).status).toBe(200);
    expect(await has(a)).toEqual({ balance: 0, inUse: 0, free: 0 });
    await send(checker, 200);
    p = await lastPayment();
    expect((await call(checker, "POST", `/admin/payments/${p.id}/confirm`)).status).toBe(403);
  });
});

describe("bidding with a deposit", () => {
  it("needs it for the bid and for the secret limit, and says how much is missing", async () => {
    const x = await start();
    await expect(bid(a, x.publicId, 15_000)).rejects.toMatchObject({
      code: "deposit_needed",
      fields: { needSantim: etb(750), haveSantim: 0 },
    });
    await pay(a, 750);
    await expect(bid(a, x.publicId, 15_000, 20_000)).rejects.toMatchObject({
      fields: { needSantim: etb(1_000), haveSantim: etb(750) },
    });
    const view = await bid(a, x.publicId, 15_000);
    expect(view.deposit).toMatchObject({ pct: 5, upToSantim: etb(15_000), waitingSantim: 0 });
    expect(await has(a)).toEqual({ balance: 750, inUse: 750, free: 0 });
    // Raising the limit needs more; the same money isn't counted twice.
    await expect(bid(a, x.publicId, 15_000, 16_000)).rejects.toMatchObject({ code: "deposit_needed" });
    await pay(a, 250);
    await bid(a, x.publicId, 15_000, 20_000);
    expect((await has(a)).inUse).toBe(1_000);
  });

  it("is free again when someone bids more, and works for the next auction", async () => {
    const x = await start();
    const t = await makeShop("merkato", await makeUser(), [
      { name: "TV", priceSantim: etb(20_000), stock: 1 },
    ]);
    await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, t.shopId));
    const y = await createAuction({ ...t.shop, verifiedAt: new Date() }, t.shopId, owner.id, {
      ...input(),
      productId: t.productPublicIds[0]!,
      variantId: t.variants[0]!,
    });
    await pay(a, 800);
    await pay(b, 1_000);
    await bid(a, x.publicId, 15_000);
    await expect(bid(a, y.publicId, 15_000)).rejects.toMatchObject({ code: "deposit_needed" });
    await bid(b, x.publicId, 15_500);
    expect((await has(a)).free).toBe(800);
    await bid(a, y.publicId, 15_000);
    expect((await has(a)).free).toBe(50);
  });

  it("can't be used twice by bidding in two auctions at the same moment", async () => {
    const x = await start();
    const t = await makeShop("merkato", await makeUser(), [
      { name: "TV", priceSantim: etb(20_000), stock: 1 },
    ]);
    await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, t.shopId));
    const y = await createAuction({ ...t.shop, verifiedAt: new Date() }, t.shopId, owner.id, {
      ...input(),
      productId: t.productPublicIds[0]!,
      variantId: t.variants[0]!,
    });
    await pay(a, 800);
    const done = await Promise.allSettled([
      bid(a, x.publicId, 15_000),
      bid(a, y.publicId, 15_000),
      call(a, "POST", "/deposit/back").then((r) => {
        if (r.status !== 200) throw new Error("refused");
      }),
    ]);
    expect(done.filter((d) => d.status === "fulfilled").length).toBeLessThanOrEqual(2);
    const w = await walletOf(a.id);
    expect(w.inUse).toBeLessThanOrEqual(w.balance);
    expect(w.balance).toBeGreaterThanOrEqual(0);
  });

  it("needs it to buy at once, and not at all where the auction began without one", async () => {
    const x = await start({ buyNowSantim: etb(20_000) });
    expect((await call(a, "POST", `/auctions/${x.publicId}/buy`)).body.error.code).toBe("deposit_needed");
    await pay(a, 1_000);
    expect((await call(a, "POST", `/auctions/${x.publicId}/buy`)).status).toBe(200);
    expect((await has(a)).inUse).toBe(1_000);
    await setAuctionRules(admin.id, { depositPct: 0 });
    await db.update(auctions).set({ status: "unsold" }).where(eq(auctions.id, x.id));
    const y = await start();
    await setAuctionRules(admin.id, { depositPct: 10 });
    await bid(b, y.publicId, 15_000);
    expect((await auctionView(y.publicId, b)).deposit).toBeNull();
  });
});

describe("after the end", () => {
  const won = async (amount = 20_000) => {
    const x = await start();
    await pay(a, amount / 20);
    await bid(a, x.publicId, 15_000, amount);
    await end(x.id);
    return x;
  };
  const pickup = { order: { fulfilment: "pickup" } };

  it("stays in use until the order is delivered, then it is free", async () => {
    const x = await won();
    expect((await has(a)).inUse).toBe(750);
    expect((await call(a, "POST", `/auctions/${x.publicId}/finish`, pickup)).status).toBe(200);
    expect((await has(a)).inUse).toBe(750);
    await db.update(orders).set({ status: "delivered", deliveredAt: new Date() });
    expect(await has(a)).toEqual({ balance: 1_000, inUse: 0, free: 1_000 });
  });

  it("is lost to Yene Store only after a person from the team says so", async () => {
    const x = await won();
    await late(x.id);
    expect(await has(a)).toEqual({ balance: 1_000, inUse: 750, free: 250 });
    const { marks } = await toDecide();
    expect(marks).toMatchObject([{ userId: a.id, counted: true, depositSantim: etb(750) }]);
    const done = await Promise.all(
      [1, 2].map(() => call(checker, "POST", `/admin/strikes/${marks[0]!.id}`, { counts: true })),
    );
    expect(done.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await has(a)).toEqual({ balance: 250, inUse: 0, free: 250 });
    expect(await told(a)).toContain("Yene Store kept your deposit of 750 ETB");
    expect((await toDecide()).marks).toHaveLength(0);
  });

  it("gives it back, and takes the mark away, when the team says it wasn't their fault", async () => {
    const x = await won();
    await late(x.id);
    const [m] = (await toDecide()).marks;
    await call(checker, "POST", `/admin/strikes/${m!.id}`, { counts: false });
    expect(await has(a)).toEqual({ balance: 1_000, inUse: 0, free: 1_000 });
    expect((await db.select().from(strikes))[0]).toMatchObject({ status: "dismissed", depositState: "back" });
  });

  it("is held when the buyer cancels the order they won, and free when the shop cancels it", async () => {
    const x = await won();
    await call(a, "POST", `/auctions/${x.publicId}/finish`, pickup);
    const [o] = await db.select().from(orders);
    expect((await call(a, "POST", `/shops/bole-mobile/orders/${o!.publicId}/cancel`)).status).toBe(200);
    expect(await has(a)).toEqual({ balance: 1_000, inUse: 750, free: 250 });
    expect((await toDecide()).marks).toMatchObject([{ why: "cancelled", depositSantim: etb(750) }]);
  });

  it("doesn't touch it when the shop stood in the way, nor for the person it is offered to next", async () => {
    const x = await start();
    await pay(a, 800);
    await pay(b, 800);
    await bid(b, x.publicId, 15_000);
    await bid(a, x.publicId, 15_500);
    await end(x.id);
    await late(x.id);
    await call(owner, "POST", `/manage/bole-mobile/auctions/${x.id}/offer`);
    expect((await row(x.id)).winnerId).toBe(b.id);
    expect((await has(b)).inUse).toBe(0);
    await late(x.id);
    expect(await db.select().from(strikes)).toHaveLength(1);
  });

  it("lets a shop that takes no orders say that the winner didn't buy, for two weeks", async () => {
    const cars = await makeShop(
      "addis-cars",
      owner,
      [{ name: "i20", priceSantim: etb(1_500_000), stock: 2 }],
      {
        type: "cars",
      },
    );
    await db.update(shops).set({ verifiedAt: new Date() }).where(eq(shops.id, cars.shopId));
    const make = () =>
      createAuction({ ...cars.shop, verifiedAt: new Date() }, cars.shopId, owner.id, {
        ...input({ firstSantim: etb(900_000), stepSantim: etb(10_000) }),
        productId: cars.productPublicIds[0]!,
        variantId: cars.variants[0]!,
      });
    await pay(a, 45_000);
    for (const bought of [true, false]) {
      const x = await make();
      await bid(a, x.publicId, 900_000);
      await end(x.id);
      await call(a, "POST", `/auctions/${x.publicId}/finish`, { order: null });
      expect((await has(a)).inUse).toBe(45_000);
      const path = `/manage/addis-cars/auctions/${x.id}/bought`;
      expect((await call(a, "POST", path, { bought: false })).status).toBe(403);
      expect((await call(owner, "POST", path, { bought })).status).toBe(200);
      expect((await call(owner, "POST", path, { bought })).status).toBe(409);
      expect((await has(a)).inUse).toBe(bought ? 0 : 45_000);
    }
    expect((await toDecide()).marks).toMatchObject([{ counted: false, depositSantim: etb(45_000) }]);
  });

  it("doesn't bind a person to an old bid whose deposit is used elsewhere by now", async () => {
    const x = await start();
    await pay(a, 800);
    await pay(b, 800);
    await pay(c, 800);
    await bid(c, x.publicId, 15_000);
    await bid(a, x.publicId, 15_500);
    await bid(b, x.publicId, 16_000);
    expect((await call(a, "POST", "/deposit/back")).status).toBe(200);
    await addBan(admin.id, {
      userId: b.id,
      areas: ["auction"],
      reason: "cheating",
      note: "Shill bids",
      days: 9,
    });
    expect((await row(x.id)).leaderId).toBe(c.id);
    expect((await has(a)).inUse).toBe(0);
  });
});

describe("sending it back", () => {
  it("leaves at once, goes to their checked number, and is settled once", async () => {
    await pay(a, 1_500);
    const x = await start();
    await bid(a, x.publicId, 15_000);
    expect((await call(a, "POST", "/deposit/back")).body).toMatchObject({
      balanceSantim: etb(750),
      freeSantim: 0,
      goingBackSantim: etb(750),
    });
    expect((await call(a, "POST", "/deposit/back")).status).toBe(409);
    const list = (await call(checker, "GET", "/admin/payments?tab=refund")).body;
    expect(list).toMatchObject({
      counts: { refund: 1 },
      returns: [{ santim: etb(750), name: "Liya Abebe" }],
    });
    const at = `/admin/deposit-returns/${list.returns[0].id}`;
    expect((await call(a, "GET", at)).status).toBe(403);
    expect((await call(checker, "GET", at)).body).toMatchObject({
      phone: a.phone,
      paid: [{ reference: "DEP1ABC" }],
    });
    const done = await Promise.all(
      [1, 2].map(() => call(checker, "POST", at, { sent: true, reference: "OUT 77 X" })),
    );
    expect(done.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await told(a)).toContain("Transaction number: OUT77X");
    expect(await has(a)).toEqual({ balance: 750, inUse: 750, free: 0 });
  });

  it("is in the deposit again when it couldn't be sent", async () => {
    await pay(a, 500);
    await call(a, "POST", "/deposit/back");
    const [r] = await db.select().from(depositReturns);
    await call(checker, "POST", `/admin/deposit-returns/${r!.id}`, { sent: false, note: "Number is off" });
    expect(await has(a)).toEqual({ balance: 500, inUse: 0, free: 500 });
    expect((await call(a, "POST", "/deposit/back")).status).toBe(200);
  });

  it("works for a banned person, and the account waits until it is settled", async () => {
    await pay(a, 500);
    await addBan(admin.id, {
      userId: a.id,
      areas: ["auction"],
      reason: "other",
      note: "For a test",
      days: 5,
    });
    await expect(deleteAccount(a.id)).rejects.toMatchObject({ status: 409 });
    // Sent by then: it is written down all the same, and comes back with the rest.
    await pay(a, 100);
    expect((await call(a, "POST", "/deposit/back")).status).toBe(200);
    await expect(deleteAccount(a.id)).rejects.toMatchObject({ status: 409 });
    const [r] = await db.select().from(depositReturns);
    await call(checker, "POST", `/admin/deposit-returns/${r!.id}`, { sent: true, reference: "OUT1234" });
    await deleteAccount(a.id);
    expect((await db.select().from(depositReturns))[0]!.phone).toBeNull();
    expect((await db.select().from(depositMoves)).reduce((t, m) => t + m.santim, 0)).toBe(0);
  });
});

describe("who can host", () => {
  const unverified = async () => {
    await db.update(shops).set({ verifiedAt: null }).where(eq(shops.id, s.shopId));
    s.shop.verifiedAt = null;
  };
  const fee = (over: object = {}) => {
    const receiptKey = `b/${s.shopId}/${crypto.randomUUID()}.jpg`;
    uploaded.add(receiptKey);
    return {
      method: "telebirr" as const,
      reference: `HOST${++n}`,
      receiptKey,
      amountSantim: etb(200),
      ...over,
    };
  };
  const host = (over: object = {}) => call(owner, "POST", "/manage/bole-mobile/auctions", input(over));

  it("is free for a verified shop, and costs the fee for another", async () => {
    expect((await host()).status).toBe(201);
    await db.update(auctions).set({ status: "unsold" });
    await unverified();
    const r = await host();
    expect(r.status).toBe(409);
    expect(r.body.error.fields).toMatchObject({ fee: "Due", amountSantim: etb(200) });
    expect((await call(owner, "GET", "/manage/bole-mobile/auctions")).body).toMatchObject({
      feeSantim: etb(200),
      verified: false,
    });
    await setAuctionRules(admin.id, { hostFeeSantim: 0 });
    expect((await host()).status).toBe(201);
  });

  it("starts once the team has seen the fee, and nobody else sees it before", async () => {
    await unverified();
    const r = await host({ fee: fee() });
    expect(r.status).toBe(201);
    expect(await row(r.body.number)).toMatchObject({ status: "paying" });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 5, held: 1 });
    expect((await call(a, "GET", `/auctions/${r.body.id}`)).status).toBe(404);
    await pay(a, 800);
    await expect(bid(a, r.body.id, 15_000)).rejects.toMatchObject({ status: 404 });
    const [p] = await db.select().from(payments).where(eq(payments.kind, "hosting"));
    await db.execute(
      sql`update auctions set starts_at = starts_at - interval '2 hours', ends_at = ends_at - interval '2 hours'`,
    );
    const before = await row(r.body.number);
    expect((await call(checker, "POST", `/admin/payments/${p!.id}/confirm`)).status).toBe(200);
    const on = await row(r.body.number);
    expect(on.status).toBe("open");
    expect(on.endsAt.getTime() - on.startsAt.getTime()).toBeGreaterThanOrEqual(
      before.endsAt.getTime() - before.startsAt.getTime() - 1000,
    );
    expect(await told(owner)).toContain("Your auction is on");
    await bid(a, r.body.id, 15_000);
  });

  it("gives the piece back, and the fee too, when the auction isn't accepted", async () => {
    await unverified();
    const r = await host({ fee: fee() });
    const [p] = await db.select().from(payments).where(eq(payments.kind, "hosting"));
    expect(
      (
        await call(checker, "POST", `/admin/payments/${p!.id}/reject`, {
          note: "A copy of a brand",
          refund: true,
        })
      ).status,
    ).toBe(200);
    expect(await row(r.body.number)).toMatchObject({ status: "stopped", stopReason: "A copy of a brand" });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 5, held: 0 });
    expect(await told(owner)).toContain("We will send your fee back");
    expect((await call(checker, "POST", `/admin/payments/${p!.id}/confirm`)).status).toBe(409);
  });

  it("puts an unchecked fee on the list to send back when the shop changes its mind", async () => {
    await unverified();
    const r = await host({ fee: fee() });
    const stop = { reason: "Sold it already" };
    expect(
      (await call(owner, "POST", `/manage/bole-mobile/auctions/${r.body.number}/stop`, stop)).status,
    ).toBe(200);
    const [p] = await db.select().from(payments).where(eq(payments.kind, "hosting"));
    expect(p!.status).toBe("to_refund");
    // Nobody had looked at the money yet, so it can also turn out that it never came.
    expect(
      (await call(admin, "POST", `/admin/payments/${p!.id}/not-received`, { note: "Never came" })).status,
    ).toBe(200);
  });

  it("keeps a record of a fee sent as the badge came: the auction is free and the money goes back", async () => {
    const r = await host({ fee: fee() });
    expect(r.status).toBe(201);
    expect((await row(r.body.number)).status).toBe("open");
    expect(await db.select().from(payments)).toMatchObject([{ kind: "hosting", status: "to_refund" }]);
    expect(await told(owner)).toContain("We will send your fee back");
    expect(await told(checker)).toContain("Fee to send back");
  });

  it("writes down a fee sent at the old price, for the team to decide", async () => {
    await unverified();
    await setAuctionRules(admin.id, { hostFeeSantim: etb(300) });
    const r = await host({ fee: fee() });
    expect(r.status).toBe(201);
    expect((await row(r.body.number)).status).toBe("paying");
    expect(await db.select().from(payments)).toMatchObject([{ amountSantim: etb(200), status: "waiting" }]);
    expect(await told(checker)).toContain("The fee is 300 ETB now");
  });

  it("shows the team what the fee is now", async () => {
    await unverified();
    await setAuctionRules(admin.id, { hostFeeSantim: etb(300) });
    await host({ fee: fee() });
    const [p] = await db.select().from(payments);
    expect((await call(checker, "GET", `/admin/payments/${p!.id}`)).body).toMatchObject({
      amountSantim: etb(200),
      feeNowSantim: etb(300),
    });
  });

  it("never loses a fee that was sent: what became impossible is written down to send back", async () => {
    await unverified();
    const back = async (reason: string) => {
      const r = await host({ fee: fee() });
      expect(r.status).toBe(201);
      expect(await row(r.body.number)).toMatchObject({ status: "stopped", stopReason: reason });
      const p = await lastPayment();
      expect(p).toMatchObject({ kind: "hosting", status: "to_refund", note: reason });
      expect(p.auctionId).toBe(r.body.number);
    };
    await db.update(variantStock).set({ onHand: 0 });
    await back("None of this item is free. Check the stock.");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 0, held: 0 });
    await db.update(variantStock).set({ onHand: 5 });
    await db.update(products).set({ platformHiddenAt: new Date() });
    await back("Buyers can't see this item, so it can't be auctioned.");
    await db.update(products).set({ platformHiddenAt: null });
    await setSwitch(admin.id, "auctions", false, null);
    await back("Auctions are paused for now. Running auctions get back the time they miss.");
    expect(await told(owner)).toContain("This auction can't start");
    expect(await told(checker)).toContain("Check that it arrived, then send it back");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 5, held: 0 });
  });

  it("doesn't count the minutes it took to pay against the shop", async () => {
    await unverified();
    const r = await host({ fee: fee(), endsAt: inHours(0.7) });
    // Only the hours of the day are still looked at.
    if (r.status === 422) return expect(r.body.error.message).toContain("between 08:00 and 22:00");
    const a = await row(r.body.number);
    expect(a.status).toBe("paying");
    expect(a.endsAt.getTime() - a.startsAt.getTime()).toBe(3600_000);
  });

  it("looks at an auction before the shop pays for it, and keeps nothing of that", async () => {
    await unverified();
    const check = (over: object = {}) =>
      call(owner, "POST", "/manage/bole-mobile/auctions/check", input(over));
    expect((await check()).status).toBe(200);
    expect(await db.select().from(auctions)).toHaveLength(0);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 5, held: 0 });
    expect((await check({ reserveSantim: etb(100) })).status).toBe(422);
    await host({ fee: fee() });
    expect((await check()).status).toBe(409);
    expect((await call(a, "POST", "/manage/bole-mobile/auctions/check", input())).status).toBe(403);
  });

  it("keeps the shop from pausing during an auction it paid for, also before the first bid", async () => {
    await unverified();
    await host({ fee: fee() });
    const [p] = await db.select().from(payments);
    await call(checker, "POST", `/admin/payments/${p!.id}/confirm`);
    await expect(pauseShop(s.shopId, owner.id, null)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a receipt of another shop and the same number twice", async () => {
    await unverified();
    expect((await host({ fee: fee({ receiptKey: `b/999/${crypto.randomUUID()}.jpg` }) })).status).toBe(422);
    expect(await db.select().from(payments)).toHaveLength(0);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 5, held: 0 });
    expect((await host({ fee: fee({ reference: "TWICE99" }) })).status).toBe(201);
    await db.update(auctions).set({ status: "unsold" });
    expect((await host({ fee: fee({ reference: "TWICE99" }) })).status).toBe(409);
    expect(
      await db
        .select()
        .from(payments)
        .where(and(eq(payments.kind, "hosting"))),
    ).toHaveLength(1);
  });
});
