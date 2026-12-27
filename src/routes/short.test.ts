import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { products, shops } from "../db/schema";
import { makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";

const app = createApp();
let bole: TestShop;
let ip = 0;
/** Each test asks from its own address, so the per-address limit of one test never touches another. */
const get = (path: string, opts: { ua?: string; from?: string } = {}) =>
  app.request(path, {
    headers: {
      "x-forwarded-for": opts.from ?? `10.9.${Math.floor(ip / 250)}.${ip % 250}`,
      ...(opts.ua ? { "user-agent": opts.ua } : {}),
    },
  });

beforeEach(async () => {
  ip++;
  await resetDb();
  const owner = await makeUser({ name: "Owner" });
  bole = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
  await db
    .update(shops)
    .set({ name: "Peace phone", area: "Bole", city: "Addis Ababa" })
    .where(eq(shops.id, bole.shopId));
});

const refreshTo = (html: string) => /http-equiv="refresh" content="0; url=([^"]+)"/.exec(html)?.[1] ?? null;
const og = (html: string, prop: string) =>
  new RegExp(`property="og:${prop}" content="([^"]*)"`).exec(html)?.[1] ?? null;

describe("short links", () => {
  it("a shop link previews the shop and sends people to it in the bot", async () => {
    const r = await get("/bole-mobile");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(og(html, "title")).toBe("Peace phone");
    expect(og(html, "description")).toBe("Bole, Addis Ababa · Yene Store");
    expect(og(html, "image")).toMatch(/^http:\/\/localhost:4100\/v1\/share\/img\/s\/bole-mobile\.jpg\?v=/);
    expect(refreshTo(html)).toBe("https://t.me/yenestorebot?startapp=bole-mobile");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.get("content-security-policy")).not.toContain("script-src");
  });

  it("an item link shows the item's photo, name and price", async () => {
    const id = bole.productPublicIds[0]!;
    const html = await (await get(`/bole-mobile/${id}`)).text();
    expect(og(html, "title")).toBe("iPhone 13");
    expect(og(html, "description")).toBe("65,000 ETB · Peace phone");
    expect(og(html, "image")).toContain(`/v1/share/img/p/${id}.jpg`);
    expect(refreshTo(html)).toBe(`https://t.me/yenestorebot?startapp=bole-mobile_p${id}`);
  });

  it("apply and the bare address open sign-up and the Yene Store home", async () => {
    expect(refreshTo(await (await get("/apply")).text())).toBe("https://t.me/yenestorebot?startapp=apply");
    expect(refreshTo(await (await get("/")).text())).toBe("https://t.me/yenestorebot?startapp");
  });

  it("capitals still work", async () => {
    expect(refreshTo(await (await get("/Bole-Mobile")).text())).toBe(
      "https://t.me/yenestorebot?startapp=bole-mobile",
    );
  });

  it("a shop buyers can't see looks exactly like a mistyped link", async () => {
    const typo = await (await get("/no-such-shop")).text();
    expect(refreshTo(typo)).toBe("https://t.me/yenestorebot?startapp");
    for (const status of ["setup", "paused", "closed"] as const) {
      await db.update(shops).set({ status }).where(eq(shops.id, bole.shopId));
      const html = await (await get("/bole-mobile")).text();
      expect(html).toBe(typo);
      expect(html).not.toContain("Peace phone");
      const item = await (await get(`/bole-mobile/${bole.productPublicIds[0]}`)).text();
      expect(item).toBe(typo);
    }
  });

  it("an item no longer on sale leads to its shop", async () => {
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, bole.shopId));
    const html = await (await get(`/bole-mobile/${bole.productPublicIds[0]}`)).text();
    expect(html).not.toContain("iPhone 13");
    expect(refreshTo(html)).toBe("https://t.me/yenestorebot?startapp=bole-mobile");
  });

  it("only ever sends people to our bot, whatever the address says", async () => {
    for (const path of [
      "/bole-mobile/%22%3E%3Cscript%3E",
      "/evil.com",
      "/%2F%2Fevil.com",
      "/bole-mobile?url=https://evil.com",
      "/apply?next=https://evil.com",
    ]) {
      const r = await get(path);
      // Each one either is a Yene Store page that goes to our bot, or isn't a page at all.
      expect([200, 404]).toContain(r.status);
      if (r.status === 404) {
        expect(r.headers.get("content-type")).toContain("application/json");
        continue;
      }
      const to = refreshTo(await r.text());
      expect(to?.startsWith("https://t.me/yenestorebot?startapp")).toBe(true);
    }
  });

  it("names are escaped", async () => {
    await db.update(shops).set({ name: `"><img src=x onerror=alert(1)>` }).where(eq(shops.id, bole.shopId));
    const html = await (await get("/bole-mobile")).text();
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
  });

  it("preview fetchers get the preview without being sent on", async () => {
    const html = await (await get("/bole-mobile", { ua: "TelegramBot (like TwitterBot)" })).text();
    expect(og(html, "title")).toBe("Peace phone");
    expect(refreshTo(html)).toBeNull();
    const wa = await (await get("/bole-mobile", { ua: "WhatsApp/2.24.1 A" })).text();
    expect(refreshTo(wa)).toBeNull();
    // Telegram's own in-app browser is a person, not a preview fetcher.
    const person = await (
      await get("/bole-mobile", {
        ua: "Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36 Telegram-Android/11.5",
      })
    ).text();
    expect(refreshTo(person)).toBe("https://t.me/yenestorebot?startapp=bole-mobile");
  });

  it("past 60 look-ups a minute from one address, links still open the bot but nothing is looked up", async () => {
    const from = "10.200.0.1";
    for (let i = 0; i < 60; i++) expect((await get(`/shop-${i}x`, { from })).status).toBe(200);
    const id = bole.productPublicIds[0]!;
    const shop = await get("/bole-mobile", { from });
    expect(shop.status).toBe(200);
    expect(shop.headers.get("cache-control")).toBe("no-store");
    const html = await shop.text();
    expect(refreshTo(html)).toBe("https://t.me/yenestorebot?startapp=bole-mobile");
    // No name, so the page tells nothing: an open shop and a missing one look the same.
    expect(html).not.toContain("Peace phone");
    expect(await (await get("/no-such-shop", { from })).text()).toBe(
      html.replace(/bole-mobile/g, "no-such-shop"),
    );
    expect(refreshTo(await (await get(`/bole-mobile/${id}`, { from })).text())).toBe(
      `https://t.me/yenestorebot?startapp=bole-mobile_p${id}`,
    );
    // Another address still gets the full preview.
    expect(og(await (await get("/bole-mobile", { from: "10.200.0.2" })).text(), "title")).toBe("Peace phone");
  });

  it("people and preview fetchers are cached apart", async () => {
    expect((await get("/bole-mobile")).headers.get("vary")).toContain("User-Agent");
  });

  it("share pictures may be shown on a short link page at another address", async () => {
    const r = await get("/v1/share/img/y/home.jpg");
    expect(r.status).toBe(200);
    expect(r.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    // Everything else keeps the stricter rule.
    expect((await get("/health")).headers.get("cross-origin-resource-policy")).toBe("same-site");
  });

  it("never answers for the API's own paths", async () => {
    expect((await get("/health")).headers.get("content-type")).toContain("application/json");
    const v1 = await get("/v1/nothing-here");
    expect(v1.headers.get("content-type")).toContain("application/json");
    const tg = await get("/telegram/webhook");
    expect(tg.headers.get("content-type") ?? "").not.toContain("text/html");
  });
});
