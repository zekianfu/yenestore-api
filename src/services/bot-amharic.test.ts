import { asc, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { outbox, shopMembers, users } from "../db/schema";
import { makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { changeStatus, placeOrder } from "./orders";
import type { User } from "./users";

/**
 * Bot messages go out in the language each person chose (src/lib/say.ts). Here everyone chose
 * Amharic, and a whole order is walked through: no message or button may come out in English.
 */
let owner: User;
let manager: User;
let buyer: User;
let s: TestShop;

beforeEach(async () => {
  await resetDb();
  [owner, manager, buyer] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  await db
    .update(users)
    .set({ language: "am" })
    .where(inArray(users.id, [owner.id, manager.id, buyer.id]));
  s = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 1 }]);
  await db.insert(shopMembers).values({ shopId: s.shopId, userId: manager.id, role: "manager" });
});

const ETHIOPIC = /[\u1200-\u137f]/;
// Words that would only be there if a message or button were left in English.
const ENGLISH = /\b(Order|order|Open|View|Confirm|Call|Please|Thank|Total|Buyer|Collect|Running|Sold|cash)\b/;

describe("an order, for people who chose Amharic", () => {
  it("every message and button about it is in Amharic", async () => {
    const o = await placeOrder(s.shop, s.shopId, buyer, {
      items: [{ variantId: s.variants[0]!, qty: 1, priceSantim: 6_500_000 }],
      fulfilment: "pickup",
    });
    const staffActor = { kind: "staff" as const, userId: owner.id };
    // Confirming takes the last one: the owner and manager also hear it is sold out.
    for (const to of ["confirmed", "ready_for_pickup", "delivered"] as const)
      await changeStatus(s.shop, s.shopId, o.id, to, staffActor);

    const rows = await db.select().from(outbox).orderBy(asc(outbox.id));
    const keys = rows.map((r) => r.dedupeKey ?? "");
    expect(keys.some((k) => k.endsWith(":buyer:placed"))).toBe(true);
    expect(keys.some((k) => k.endsWith(":buyer:delivered"))).toBe(true);
    expect(keys.some((k) => k.endsWith(":new"))).toBe(true);
    expect(keys.some((k) => k.endsWith(":low"))).toBe(true);
    for (const r of rows) {
      const p = r.payload as {
        text: string;
        reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> };
      };
      const buttons = (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
      for (const words of [p.text, ...buttons]) {
        expect(words, r.dedupeKey ?? "").toMatch(ETHIOPIC);
        expect(words, r.dedupeKey ?? "").not.toMatch(ENGLISH);
      }
    }
    // Amounts in birr, the shop's name as typed.
    const placed = rows.find((r) => r.dedupeKey?.endsWith(":buyer:placed"))!.payload as { text: string };
    expect(placed.text).toContain("65,000 ብር");
    expect(placed.text).toContain("bole-mobile");
  });
});
