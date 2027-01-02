import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { groupMembers, groups, orders, outbox, platformStaff, products, shops, strikes } from "../db/schema";
import { marketSweep } from "../jobs/market";
import { bearer, makeShop, makeUser, resetDb, stockOf, type TestShop } from "../test/fixtures";
import { deleteAccount } from "./account";
import { addBan, applyBans } from "./bans";
import {
  groupView,
  joinGroup,
  saveOffer,
  shopGroups,
  startGroup,
  togetherOn,
  type PlaceInput,
} from "./groups";
import { pauseShop } from "./manage-pause";
import { cancelByBuyer } from "./orders";
import { clearSwitchCache } from "./switches";
import type { User } from "./users";

const app = createApp();
let admin: User, owner: User, p: User[], s: TestShop;
const etb = (n: number) => n * 100;
beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  admin = await makeUser();
  owner = await makeUser();
  p = [];
  for (const name of ["Liya Abebe", "Dawit Mola", "Sara Haile", "Hana T", "Abel K"])
    p.push(await makeUser({ name }));
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  s = await makeShop("kidus-fashion", owner, [{ name: "Netela", priceSantim: etb(900), stock: 10 }]);
});
const call = (who: User, method: string, path: string, data?: unknown) =>
  app.request(`/v1${path}`, {
    method,
    headers: bearer(who),
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const item = () => s.productPublicIds[0]!;
const offer = (over: object = {}) =>
  saveOffer(s.shopId, owner.id, item(), {
    offSantim: etb(180),
    people: 3,
    hours: 24,
    near: false,
    active: true,
    ...over,
  });
const place = (over: object = {}): PlaceInput => ({
  variantId: s.variants[0]!,
  fulfilment: "delivery",
  zoneId: s.zoneId,
  address: "Bole, near Edna Mall",
  unitSantim: etb(720),
  ...over,
});
const start = (who = p[0]!) => startGroup(who, s.shopId, item(), place());
const over = async () => {
  await db.execute(sql`update groups set ends_at = now() - interval '1 second' where status = 'open'`);
  await marketSweep();
};
const told = async (who: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, who.id)))
    .map((m) => (m.payload as { text: string }).text)
    .join("\n");

describe("buy together", () => {
  it("makes everyone's order only when the group is full, at the price together", async () => {
    await offer();
    const g = await start();
    expect(g).toMatchObject({ status: "open", people: 3, names: [null], mine: { unitSantim: etb(720) } });
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 1 });
    await joinGroup(p[1]!, g.id, place({ fulfilment: "pickup" }));
    expect(await db.select().from(orders)).toHaveLength(0);
    const full = await joinGroup(p[2]!, g.id, place());
    expect(full).toMatchObject({ status: "full", mine: { status: "ordered" } });
    expect(full.mine!.orderId).toBeTruthy();
    const made = await db.select().from(orders).orderBy(orders.id);
    expect(made.map((o) => [o.source, o.subtotalSantim])).toEqual(Array(3).fill(["group", etb(720)]));
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 3 });
    expect(await told(p[0]!)).toContain("The group is full");
    // The address is only kept in the order.
    expect((await db.select().from(groupMembers)).every((m) => m.address === null && m.phone === null)).toBe(
      true,
    );
    expect((await shopGroups(s.shopId)).month).toEqual({ full: 1, sold: 3, newBuyers: 3 });
    await marketSweep();
    expect(await db.select().from(orders)).toHaveLength(3);
  });

  it("lets only one of two people take the last place at the same moment", async () => {
    await offer({ people: 2 });
    const g = await start();
    const got = await Promise.allSettled([1, 2, 3, 4].map((i) => joinGroup(p[i]!, g.id, place())));
    expect(got.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.select().from(orders)).toHaveLength(2);
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 2 });
  });

  it("makes no order when it isn't full in time, and gives the pieces back", async () => {
    await offer();
    const g = await start();
    await joinGroup(p[1]!, g.id, place());
    await over();
    expect((await db.select().from(groups))[0]!.status).toBe("failed");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
    expect(await told(p[1]!)).toContain("Not enough people joined");
    await expect(joinGroup(p[2]!, g.id, place())).rejects.toMatchObject({ status: 409 });
  });

  it("gives the price when only one is missing, if the shop chose that", async () => {
    await offer({ near: true });
    const g = await start();
    await joinGroup(p[1]!, g.id, place());
    await over();
    expect(await db.select().from(orders)).toHaveLength(2);
  });

  it("refuses the shop's people, the same number twice, a wrong price and someone already in", async () => {
    await offer();
    const g = await start();
    await expect(joinGroup(owner, g.id, place())).rejects.toMatchObject({ status: 403 });
    await expect(joinGroup(p[0]!, g.id, place())).rejects.toMatchObject({ status: 409 });
    await expect(joinGroup(p[1]!, g.id, place({ unitSantim: etb(1) }))).rejects.toMatchObject({
      code: "price_changed",
    });
    await expect(joinGroup(p[1]!, g.id, place({ address: " " }))).rejects.toMatchObject({ status: 422 });
    await expect(start()).rejects.toMatchObject({ status: 409 });
    expect((await call(p[1]!, "POST", `/groups/${g.id}/stop`)).status).toBe(404);
    expect((await call(p[1]!, "PUT", `/manage/kidus-fashion/products/${item()}/together`, {})).status).toBe(
      403,
    );
    // Names are shortened, and no phone, address or id of others is sent.
    const seen = JSON.stringify(await groupView(g.id, p[3]!));
    expect(seen).toContain("Liya A.");
    for (const secret of [p[0]!.phone!, "Edna", String(p[0]!.id)]) expect(seen).not.toContain(secret);
  });

  it("keeps the price people joined at, and the offer can end while a group runs", async () => {
    await offer({ people: 2 });
    const g = await start();
    await offer({ active: false, people: 2 });
    await expect(start(p[3]!)).rejects.toMatchObject({ status: 409 });
    expect(await togetherOn(s.shopId, item(), p[1]!)).toMatchObject({
      offer: null,
      groups: [{ left: 1, name: "Liya A." }],
    });
    await db.execute(sql`update variants set price_santim = ${etb(1000)}`);
    await joinGroup(p[1]!, g.id, place({ unitSantim: etb(820) }));
    const made = await db.select().from(orders).orderBy(orders.subtotalSantim);
    expect(made.map((o) => o.subtotalSantim)).toEqual([etb(720), etb(820)]);
  });

  it("lets people leave before it's full, and an empty group is over", async () => {
    await offer();
    const g = await start();
    expect((await call(p[0]!, "POST", `/groups/${g.id}/leave`)).status).toBe(200);
    expect((await db.select().from(groups))[0]!.status).toBe("failed");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
  });

  it("tells a person whose order couldn't be made, and the others get theirs", async () => {
    await offer();
    const g = await start();
    await joinGroup(p[1]!, g.id, place({ fulfilment: "pickup" }));
    await db.update(shops).set({ pickupEnabled: false }).where(eq(shops.id, s.shopId));
    await joinGroup(p[2]!, g.id, place());
    expect(await db.select().from(orders)).toHaveLength(2);
    expect(await told(p[1]!)).toContain("your order couldn't be made");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 2 });
  });

  it("counts a cancel after the group filled as not buying", async () => {
    await offer({ people: 2 });
    const g = await start();
    const mine = (await joinGroup(p[1]!, g.id, place())).mine!;
    await cancelByBuyer(s.shop, s.shopId, p[1]!.id, mine.orderId!);
    expect((await db.select().from(strikes)).map((i) => i.userId)).toEqual([p[1]!.id]);
  });

  it("empties the places of banned people and deleted accounts, and ends with the shop", async () => {
    await offer();
    const g = await start();
    await joinGroup(p[1]!, g.id, place());
    await addBan(admin.id, {
      userId: p[0]!.id,
      areas: ["group"],
      reason: "cheating",
      note: "Fake places",
      days: 30,
    });
    await applyBans();
    expect((await groupView(g.id, p[3]!)).names).toEqual(["Dawit M."]);
    await expect(start(p[0]!)).rejects.toMatchObject({ code: "banned" });
    await joinGroup(p[2]!, g.id, place());
    await deleteAccount(p[2]!.id);
    await expect(pauseShop(s.shopId, owner.id, null)).rejects.toMatchObject({ status: 409 });
    await db.update(products).set({ platformHiddenAt: new Date() });
    await marketSweep();
    expect((await db.select().from(groups))[0]!.status).toBe("stopped");
    expect(await stockOf(s.variants[0]!)).toEqual({ onHand: 10, held: 0 });
  });

  it("refuses an offer that gives nearly everything away", async () => {
    await expect(offer({ offSantim: etb(850) })).rejects.toMatchObject({ status: 422 });
  });
});
