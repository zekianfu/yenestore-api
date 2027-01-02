import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  ads,
  auditLog,
  dealDays,
  dealItems,
  dealPrices,
  platformStaff,
  productPhotos,
  products,
  shopCodes,
  shopMembers,
  shops,
  variants,
  wholesale,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { setSwitch } from "../services/switches";
import { indexProducts } from "../services/find-index";
import type { User } from "../services/users";
import { clearSiteCache } from "./short";

const app = createApp();
let bole: TestShop;
let owner: User;
let ip = 0;
/** Each test asks from its own address, so the per-address limit of one test never touches another. */
const get = (path: string, opts: { ua?: string; from?: string } = {}) =>
  app.request(path, {
    headers: {
      "x-forwarded-for": opts.from ?? `10.9.${Math.floor(ip / 250)}.${ip % 250}`,
      ...(opts.ua ? { "user-agent": opts.ua } : {}),
    },
  });
const page = async (path: string, opts: { ua?: string; from?: string } = {}) => {
  const r = await get(path, opts);
  return { r, html: await r.text() };
};

const BASE = "http://localhost:4100";
/** The only script a page may have: suggestions under the search box. */
const OUR_SCRIPT = '<script src="/_w/find.js" defer></script>';
const og = (html: string, prop: string) =>
  new RegExp(`property="og:${prop}" content="([^"]*)"`).exec(html)?.[1] ?? null;
const title = (html: string) => /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? null;
const canonical = (html: string) => /rel="canonical" href="([^"]+)"/.exec(html)?.[1] ?? null;
const hrefs = (html: string) =>
  [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
// Test answers are read loosely; the assertions check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const data = (html: string): any[] =>
  [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]!));
const telegram = (html: string) => hrefs(html).filter((h) => h.startsWith("tg://"));

beforeEach(async () => {
  ip++;
  await resetDb();
  clearSiteCache();
  owner = await makeUser({ name: "Owner" });
  bole = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 6_500_000, stock: 5 }]);
  await db
    .update(shops)
    .set({ name: "Peace phone", area: "Bole", city: "Addis Ababa" })
    .where(eq(shops.id, bole.shopId));
});

describe("web pages", () => {
  it("a shop's page shows the shop and its items, and opens it in the bot", async () => {
    const { r, html } = await page("/bole-mobile");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(title(html)).toBe("Peace phone · Bole, Addis Ababa | Yene Store");
    expect(og(html, "image")).toMatch(/^http:\/\/localhost:4100\/v1\/share\/img\/s\/bole-mobile\.jpg\?v=/);
    expect(canonical(html)).toBe(`${BASE}/bole-mobile`);
    expect(html).toContain("iPhone 13");
    expect(html).toContain("65,000 ETB");
    expect(hrefs(html)).toContain(`${BASE}/bole-mobile/${bole.productPublicIds[0]}`);
    expect(telegram(html)).toContain("tg://resolve?domain=yenestorebot&startapp=bole-mobile");
    // Nobody is sent on by itself, and the page may run only our own search script.
    expect(html).not.toContain('http-equiv="refresh"');
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.get("content-security-policy")).toMatch(new RegExp(`script-src ${BASE}/_w/find\\.js;`));
    expect([...html.matchAll(/<script(?! type="application\/ld\+json")[^>]*>/g)].map((m) => m[0])).toEqual([
      '<script src="/_w/find.js" defer>',
    ]);
    expect(html).toContain('content="index, follow, max-image-preview:large"');
    const store = data(html).find((d) => d["@type"] === "Store");
    expect(store).toMatchObject({
      name: "Peace phone",
      url: `${BASE}/bole-mobile`,
      address: { addressLocality: "Bole, Addis Ababa", addressCountry: "ET" },
      paymentAccepted: "Cash",
    });
    expect(store.aggregateRating).toBeUndefined();
  });

  it("buttons open the Telegram app, never Telegram Web, with a way to get the app", async () => {
    const { html } = await page("/bole-mobile");
    expect(hrefs(html).filter((h) => h.startsWith("https://t.me"))).toEqual([]);
    expect(hrefs(html)).toContain("https://telegram.org/apps");
    expect(html).toContain("No Telegram? Get the app");
  });

  it("people and search engines get exactly the same page", async () => {
    const person = (await page("/bole-mobile", { ua: "Mozilla/5.0 (iPhone) Mobile Safari" })).html;
    clearSiteCache();
    const google = (await page("/bole-mobile", { ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" })).html;
    expect(google).toBe(person);
    expect((await get("/bole-mobile")).headers.get("vary") ?? "").not.toContain("User-Agent");
  });

  it("an item's page shows its price and product data, and orders it in the bot", async () => {
    const id = bole.productPublicIds[0]!;
    const { r, html } = await page(`/bole-mobile/${id}`);
    expect(r.status).toBe(200);
    expect(title(html)).toBe("iPhone 13 · 65,000 ETB | Peace phone");
    expect(og(html, "image")).toContain(`/v1/share/img/p/${id}.jpg`);
    expect(canonical(html)).toBe(`${BASE}/bole-mobile/${id}`);
    expect(telegram(html)).toContain(`tg://resolve?domain=yenestorebot&startapp=bole-mobile_p${id}`);
    expect(html).toContain("Pay cash when it arrives.");
    const product = data(html).find((d) => d["@type"] === "Product");
    expect(product).toMatchObject({
      name: "iPhone 13",
      sku: id,
      offers: {
        "@type": "Offer",
        price: 65000,
        priceCurrency: "ETB",
        availability: "https://schema.org/InStock",
        seller: { name: "Peace phone" },
      },
    });
    const crumbs = data(html).find((d) => d["@type"] === "BreadcrumbList");
    expect(crumbs.itemListElement.map((x: { name: string }) => x.name)).toEqual([
      "Yene Store",
      "Peace phone",
      "iPhone 13",
    ]);
  });

  it("a sold-out item and a price range say so", async () => {
    const [p] = await db.select().from(products).where(eq(products.shopId, bole.shopId));
    await db.insert(variants).values({ shopId: bole.shopId, productId: p!.id, priceSantim: 7_000_000 });
    await db.update(variants).set({ wasPriceSantim: 8_000_000 }).where(eq(variants.id, bole.variants[0]!));
    const { html } = await page(`/bole-mobile/${bole.productPublicIds[0]}`);
    expect(html).toContain("from 65,000 ETB");
    const offers = data(html).find((d) => d["@type"] === "Product").offers;
    expect(offers).toMatchObject({ "@type": "AggregateOffer", lowPrice: 65000, highPrice: 70000 });
    expect(html).toContain("−18%");
  });

  it("Amharic pages live at ?hl=am and are linked to the English ones", async () => {
    const { html } = await page("/bole-mobile?hl=am");
    expect(html).toContain('<html lang="am">');
    expect(html).toContain("65,000 ብር");
    expect(canonical(html)).toBe(`${BASE}/bole-mobile?hl=am`);
    expect(html).toContain(`hreflang="en" href="${BASE}/bole-mobile"`);
    expect(html).toContain(`hreflang="am" href="${BASE}/bole-mobile?hl=am"`);
    expect(html).toContain(`hreflang="x-default" href="${BASE}/bole-mobile"`);
    // Anything else is the English page.
    expect(canonical((await page("/bole-mobile?hl=xx")).html)).toBe(`${BASE}/bole-mobile`);
  });

  it("without ?hl the phone's language decides, there is no language switch, and ?hl still wins", async () => {
    const as = (lang: string, path = "/") => app.request(path, { headers: { "Accept-Language": lang } });
    const am = await as("am-ET,am;q=0.9,en;q=0.8");
    expect(await am.text()).toContain('<html lang="am">');
    expect(am.headers.get("Vary")).toBe("Accept-Language");
    expect(await (await as("en-US,am;q=0.5")).text()).toContain('<html lang="en">');
    expect(await (await as("en;q=0.4,am;q=0.6")).text()).toContain('<html lang="am">');
    expect(await (await as("am", "/?hl=en")).text()).toContain('<html lang="en">');
    expect(await (await as("fr")).text()).toContain('<html lang="en">');
    const html = await (await app.request("/")).text();
    expect(html).toContain('<html lang="en">');
    expect(html).not.toContain('class="lang"');
    expect(html).not.toContain(">አማርኛ</a>");
  });

  it("home, about and apply: real pages that open the bot", async () => {
    const home = await page("/");
    expect(home.r.status).toBe(200);
    expect(telegram(home.html)).toContain("tg://resolve?domain=yenestorebot&startapp");
    expect(home.html).toContain("Peace phone");
    expect(data(home.html).map((d) => d["@type"])).toEqual(["Organization", "WebSite"]);
    const apply = await page("/apply");
    expect(telegram(apply.html)).toContain("tg://resolve?domain=yenestorebot&startapp=apply");
    const about = await page("/about");
    expect(about.r.status).toBe(200);
    const faq = data(about.html).find((d) => d["@type"] === "FAQPage");
    expect(faq.mainEntity.length).toBeGreaterThan(5);
    expect(faq.mainEntity[0]).toMatchObject({ "@type": "Question", acceptedAnswer: { "@type": "Answer" } });
    const am = await page("/about?hl=am");
    expect(am.html).toContain("የኔ ስቶር ምንድን ነው?");
  });

  it("the home lists no shops while the marketplace is off", async () => {
    const admin = await makeUser();
    await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
    await setSwitch(admin.id, "marketplace", false, null);
    const { html } = await page("/");
    expect(html).not.toContain("Peace phone");
  });

  it("the home shows the woman in front of YENE STORE and the kinds band, and never mentions links", async () => {
    for (const hl of ["en", "am"] as const) {
      const { html } = await page(hl === "am" ? "/?hl=am" : "/");
      expect(html).toContain('class="hx-girl" src="/_w/girl-1000.webp"');
      expect(html).toContain('src="/_w/bag-1000.webp"');
      expect(html).toContain('class="p2-pic" src="/_w/still-1200.webp"');
      expect(html).toContain('class="p3-hand" src="/_w/hand-900.webp"');
      // Without a real item photo the item card is left out, never an empty card on the photo.
      expect(html).not.toContain('class="front nopic"');
      expect(html).toContain("<span>YENE</span> <span>STORE</span>");
      // The band rolls the same kinds the next section lists, in the page's language.
      const kinds = /class="words disp" aria-label="([^"]*)"/.exec(html)![1]!.split(", ");
      const band = /<div class="band"[^>]*>([\s\S]*?)<\/div><\/div>/.exec(html)![1]!;
      expect(kinds.length).toBeGreaterThan(0);
      for (const k of kinds) expect(band).toContain(`>${k}</span>`);
      expect(band).not.toContain("Breaking the limits");
      expect(band).not.toContain("ገደቡን መስበር");
      // Owner, 27 Dec: no badge, no slanted text, and the words never mention links.
      expect(html).not.toContain("A marketplace inside Telegram");
      expect(html).not.toContain("በቴሌግራም ውስጥ የሚሠራ ገበያ");
      expect(html).not.toContain("italic");
      const words = html
        .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, " ")
        .replace(/<[^>]+>/g, " ");
      expect(words).not.toMatch(/\blinks?\b/i);
      expect(words).not.toContain("ሊንክ");
    }
  });

  it("the home's own pictures are served, and nothing else is", async () => {
    for (const name of [
      "girl-600",
      "girl-1000",
      "bag-600",
      "bag-1000",
      "still-640",
      "still-1200",
      "hand-500",
      "hand-900",
    ]) {
      const r = await get(`/_w/${name}.webp`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("image/webp");
      expect(r.headers.get("cache-control")).toBe("public, max-age=604800");
      const body = new Uint8Array(await r.arrayBuffer());
      expect(new TextDecoder().decode(body.slice(0, 4))).toBe("RIFF");
      expect(new TextDecoder().decode(body.slice(8, 12))).toBe("WEBP");
    }
    for (const path of [
      "/_w/other.webp",
      "/_w/package.json",
      "/_w/..%2Fpackage.json",
      "/_w/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "/_w/girl-1000.webp.bak",
    ])
      expect((await get(path)).status).toBe(404);
  });

  it("capitals still work, and the page names the lower-case address", async () => {
    const { r, html } = await page("/Bole-Mobile");
    expect(r.status).toBe(200);
    expect(canonical(html)).toBe(`${BASE}/bole-mobile`);
  });

  it("a shop buyers can't see looks exactly like a mistyped link", async () => {
    const typo = await page("/no-such-shop");
    expect(typo.r.status).toBe(404);
    expect(typo.html).toContain('content="noindex, follow"');
    for (const status of ["setup", "paused", "closed"] as const) {
      await db.update(shops).set({ status }).where(eq(shops.id, bole.shopId));
      clearSiteCache();
      const shop = await page("/bole-mobile");
      expect(shop.r.status).toBe(404);
      expect(shop.html).toBe(typo.html);
      expect(shop.html).not.toContain("Peace phone");
      const item = await page(`/bole-mobile/${bole.productPublicIds[0]}`);
      expect(item.r.status).toBe(404);
      expect(item.html).toBe(typo.html);
    }
  });

  it("an item no longer on sale says so and leads to its shop", async () => {
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, bole.shopId));
    const { r, html } = await page(`/bole-mobile/${bole.productPublicIds[0]}`);
    expect(r.status).toBe(404);
    expect(r.headers.get("x-robots-tag")).toBe("noindex");
    expect(html).not.toContain("iPhone 13");
    expect(hrefs(html)).toContain(`${BASE}/bole-mobile`);
  });

  it("a shop whose owner turned listing off still works by link but asks not to be listed", async () => {
    await db.update(shops).set({ searchListed: false }).where(eq(shops.id, bole.shopId));
    const shop = await page("/bole-mobile");
    expect(shop.r.status).toBe(200);
    expect(shop.html).toContain("Peace phone");
    expect(shop.r.headers.get("x-robots-tag")).toBe("noindex");
    expect(shop.html).toContain('content="noindex, follow"');
    expect(data(shop.html)).toEqual([]);
    const item = await page(`/bole-mobile/${bole.productPublicIds[0]}`);
    expect(item.r.headers.get("x-robots-tag")).toBe("noindex");
    expect(data(item.html)).toEqual([]);
    expect((await page("/")).html).not.toContain("Peace phone");
    expect(await (await get("/sitemap-pages.xml")).text()).not.toContain("bole-mobile");
    expect(await (await get("/sitemap-items-1.xml")).text()).not.toContain("bole-mobile");
  });

  it("only ever links to our own pages and our bot, whatever the address says", async () => {
    for (const path of [
      "/bole-mobile",
      `/bole-mobile/${bole.productPublicIds[0]}`,
      "/bole-mobile/%22%3E%3Cscript%3E",
      "/evil.com",
      "/%2F%2Fevil.com",
      "/bole-mobile?url=https://evil.com",
      "/apply?next=https://evil.com",
      "/?hl=%22%3E%3Cscript%3E",
    ]) {
      const r = await get(path);
      expect([200, 404]).toContain(r.status);
      if (r.headers.get("content-type")?.includes("application/json")) continue;
      const html = await r.text();
      expect(html).not.toContain("<script>");
      for (const h of hrefs(html))
        expect(
          h === "/favicon.svg" ||
            h === "https://telegram.org/apps" ||
            h.startsWith(`${BASE}/`) ||
            h.startsWith("tg://resolve?domain=yenestorebot&startapp"),
        ).toBe(true);
    }
  });

  it("a shop's old code moves to its new one, in the same language", async () => {
    await db.insert(shopCodes).values({ code: "old-bole", shopId: bole.shopId });
    const r = await get("/old-bole");
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe(`${BASE}/bole-mobile`);
    const id = bole.productPublicIds[0]!;
    const item = await get(`/Old-Bole/${id}?hl=am`);
    expect(item.status).toBe(301);
    expect(item.headers.get("location")).toBe(`${BASE}/bole-mobile/${id}?hl=am`);
    // A closed shop's old code looks like any mistyped link.
    await db.update(shops).set({ status: "closed" }).where(eq(shops.id, bole.shopId));
    clearSiteCache();
    expect((await get("/old-bole")).status).toBe(404);
  });

  it("names are escaped, in the page and in its data", async () => {
    await db
      .update(shops)
      .set({ name: `"><img src=x onerror=alert(1)></script>` })
      .where(eq(shops.id, bole.shopId));
    const { html } = await page("/bole-mobile");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    // The data block can't be closed early: its only "</script>" is its own end.
    expect(html.replace(OUR_SCRIPT, "").match(/<\/script>/g)?.length).toBe(data(html).length);
    expect(data(html).find((d) => d["@type"] === "Store").name).toBe(
      `"><img src=x onerror=alert(1)></script>`,
    );
  });

  it("past 120 look-ups a minute from one address: try again, but the bot still opens", async () => {
    const from = "10.200.0.1";
    for (let i = 0; i < 120; i++) expect((await get(`/shop-${i}x`, { from })).status).toBe(404);
    const id = bole.productPublicIds[0]!;
    const shop = await get("/bole-mobile", { from });
    expect(shop.status).toBe(429);
    expect(shop.headers.get("retry-after")).toBe("60");
    expect(shop.headers.get("cache-control")).toBe("no-store");
    const html = await shop.text();
    expect(telegram(html)).toContain("tg://resolve?domain=yenestorebot&startapp=bole-mobile");
    // No name, so the page tells nothing: an open shop and a missing one look the same.
    expect(html).not.toContain("Peace phone");
    expect(await (await get("/no-such-shop", { from })).text()).toBe(
      html.replace(/bole-mobile/g, "no-such-shop"),
    );
    expect(telegram(await (await get(`/bole-mobile/${id}`, { from })).text())).toContain(
      `tg://resolve?domain=yenestorebot&startapp=bole-mobile_p${id}`,
    );
    // Another address still gets the page, and a page kept from a minute ago costs nothing.
    expect((await get("/bole-mobile", { from: "10.200.0.2" })).status).toBe(200);
    expect((await get("/bole-mobile", { from })).status).toBe(200);
  });
});

describe("menu, Products, Shops and ads", () => {
  const addItem = async (n: number) => {
    const [p] = await db
      .insert(products)
      .values({
        shopId: bole.shopId,
        publicId: `Zz${String(n).padStart(4, "0")}`,
        name: `Case ${n}`,
        status: "active",
        searchText: "case",
      })
      .returning();
    await db.insert(variants).values({ shopId: bole.shopId, productId: p!.id, priceSantim: 10_000 });
  };
  const ad = (v: Partial<typeof ads.$inferInsert>) =>
    db.insert(ads).values({
      place: "banner",
      shopId: bole.shopId,
      pictureKey: "https://media.example/ad.jpg",
      days: 7,
      minutes: 10_080,
      priceSantim: 0,
      status: "approved",
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 86_400_000),
      createdBy: owner.id,
      ...v,
    });
  const adsOn = async (on = true) => {
    const admin = await makeUser();
    await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
    await setSwitch(admin.id, "ads", on, null);
  };

  it("every page has the menu, which opens without scripts", async () => {
    for (const path of ["/", "/products", "/shops", "/apply", "/bole-mobile"]) {
      const { html } = await page(path);
      const menu = /<nav class="main"[\s\S]*?<\/nav>/.exec(html)![0];
      for (const to of ["/products", "/shops", "/apply", "/about"]) expect(hrefs(menu)).toContain(BASE + to);
      expect(telegram(menu)).toContain("tg://resolve?domain=yenestorebot&startapp");
      expect(menu).toContain("<details");
    }
    expect((await page("/shops?hl=am")).html).toContain(`href="${BASE}/products?hl=am"`);
  });

  it("Products lists items with their shops, and a page per kind made for searches", async () => {
    const { r, html } = await page("/products");
    expect(r.status).toBe(200);
    expect(html).toContain("1 item from 1 shop. Pay when it arrives.");
    expect(hrefs(html)).toContain(`${BASE}/bole-mobile/${bole.productPublicIds[0]}`);
    expect(hrefs(html)).toContain(`${BASE}/products/phones`);
    // A kind with nothing on sale is not offered.
    expect(hrefs(html)).not.toContain(`${BASE}/products/cars`);
    await db.update(shops).set({ type: "car_rental" }).where(eq(shops.id, bole.shopId));
    clearSiteCache();
    const kind = await page("/products/car-rental");
    expect(title(kind.html)).toBe("Car rental in Ethiopia, with prices | Yene Store");
    expect(canonical(kind.html)).toBe(`${BASE}/products/car-rental`);
    expect(kind.html).toContain("Ask the seller directly in Telegram.");
    expect(kind.html).toContain('content="index, follow');
    const list = data(kind.html).find((d) => d["@type"] === "CollectionPage");
    expect(list.mainEntity.itemListElement[0]).toMatchObject({ position: 1, name: "iPhone 13" });
    const sitemap = await (await get("/sitemap-pages.xml")).text();
    for (const x of ["/products", "/products/car-rental", "/shops", "/shops/car-rental"])
      expect(sitemap).toContain(`<loc>${BASE}${x}</loc>`);
    expect(sitemap).not.toContain("/products/cars");
  });

  it("an empty kind stays out of searches; a made-up kind or page is not found", async () => {
    const empty = await page("/products/cars");
    expect(empty.r.status).toBe(200);
    expect(empty.html).toContain("No items on sale yet.");
    expect(empty.html).toContain('content="noindex, follow"');
    for (const path of ["/products/nope", "/products/2", "/products/phones/2", "/shops/2", "/products/0"])
      expect((await get(path)).status).toBe(404);
  });

  it("long lists come in pages that don't overlap", async () => {
    for (let n = 1; n <= 50; n++) await addItem(n);
    const first = await page("/products");
    const second = await page("/products/2");
    const cards = (h: string) => [...h.matchAll(/class="nm">([^<]*)</g)].map((m) => m[1]!);
    expect(cards(first.html)).toHaveLength(48);
    expect(cards(second.html)).toEqual(["Case 2", "Case 1", "iPhone 13"]);
    expect(hrefs(first.html)).toContain(`${BASE}/products/2`);
    expect(canonical(second.html)).toBe(`${BASE}/products/2`);
    expect((await get("/products/3")).status).toBe(404);
  });

  it("hidden shops, closed shops and the marketplace switch are respected", async () => {
    await db.update(shops).set({ searchListed: false }).where(eq(shops.id, bole.shopId));
    for (const path of ["/products", "/shops", "/products/phones"]) {
      const { html } = await page(path);
      expect(html).not.toContain("iPhone 13");
      expect(html).not.toContain("Peace phone");
    }
    await db.update(shops).set({ searchListed: true, status: "paused" }).where(eq(shops.id, bole.shopId));
    clearSiteCache();
    expect((await page("/shops")).html).not.toContain("Peace phone");
    await db.update(shops).set({ status: "open" }).where(eq(shops.id, bole.shopId));
    const admin = await makeUser();
    await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
    await setSwitch(admin.id, "marketplace", false, null);
    clearSiteCache();
    expect((await page("/shops")).html).not.toContain("Peace phone");
    expect((await page("/products")).html).not.toContain("iPhone 13");
  });

  it("Shops lists open shops with their kind and place", async () => {
    const { html } = await page("/shops/phones");
    expect(html).toContain("1 shop open now.");
    expect(html).toContain("Phones · Bole");
    expect(title(html)).toBe("Phones: shops in Ethiopia | Yene Store");
  });

  it("each shop's card shows its own photos", async () => {
    const other = await makeShop("hana-bags", owner, [{ name: "Tote", priceSantim: 120_000, stock: 1 }]);
    for (const [shop, url] of [
      [bole, "https://media.example/phone.jpg"],
      [other, "https://media.example/tote.jpg"],
    ] as const) {
      const [p] = await db.select().from(products).where(eq(products.shopId, shop.shopId));
      await db.insert(productPhotos).values({ shopId: shop.shopId, productId: p!.id, url, sort: 0 });
    }
    const { html } = await page("/shops");
    const card = (code: string) =>
      html
        .split('<a class="sc"')
        .slice(1)
        .find((x) => x.includes(`/${code}"`))!;
    expect(card("bole-mobile")).toContain("phone.jpg");
    expect(card("bole-mobile")).not.toContain("tote.jpg");
    expect(card("hana-bags")).toContain("tote.jpg");
  });

  it("running ads show on the home page, always marked, and only while ads are on", async () => {
    await ad({});
    await adsOn(false);
    expect((await page("/")).html).not.toContain('class="panel ads"');
    await adsOn();
    clearSiteCache();
    const { html } = await page("/");
    const section = /<section class="panel ads">[\s\S]*?<\/section>/.exec(html)![0];
    expect(section).toContain("<b>Ad</b>Peace phone");
    expect(hrefs(section)).toContain(`${BASE}/bole-mobile`);
    expect(html).toContain("<b>06</b> / 06");
    // A shop that keeps itself off search engines isn't shown here either.
    await db.update(shops).set({ searchListed: false }).where(eq(shops.id, bole.shopId));
    clearSiteCache();
    expect((await page("/")).html).not.toContain('class="panel ads"');
  });

  it("an ad that isn't a shop's opens in the Telegram app, never in the browser", async () => {
    await adsOn();
    await ad({ shopId: null, sponsor: "Habesha Coffee", linkUrl: "https://t.me/habeshacoffee?start=yene" });
    await ad({ shopId: null, sponsor: "No link", linkUrl: null });
    const { html } = await page("/");
    expect(telegram(html)).toContain("tg://resolve?domain=habeshacoffee&start=yene");
    expect(hrefs(html).filter((h) => h.startsWith("https://t.me"))).toEqual([]);
  });

  it("a paid item comes first on Products, marked, and only once", async () => {
    await addItem(1);
    await adsOn();
    await ad({ place: "listing", pictureKey: null });
    const { html } = await page("/products");
    const cards = [...html.matchAll(/<a class="card"[\s\S]*?<\/a>/g)].map((m) => m[0]);
    expect(cards).toHaveLength(2);
    // The shop's newest item in stock: "Case 1" has no stock.
    expect(cards[0]).toContain("iPhone 13");
    expect(cards[0]).toContain('class="adtag">Ad<');
    expect(cards[1]).not.toContain("adtag");
  });
});

describe("search on the website", () => {
  let shoes: TestShop;
  const index = async () =>
    indexProducts((await db.select({ id: products.id }).from(products)).map((p) => p.id));
  beforeEach(async () => {
    shoes = await makeShop("selam-shoes", await makeUser({ name: "Selam" }), [
      { name: "White running shoes", priceSantim: 300_000, stock: 5 },
      { name: "Black leather shoes", priceSantim: 700_000, stock: 5 },
      { name: 'Shoes <b>"big"</b>', priceSantim: 450_000, stock: 5 },
    ]);
    await index();
  });
  const item = (n: number) => `${BASE}/selam-shoes/${shoes.productPublicIds[n]}`;

  it("every page has the box, a plain form that works without scripts", async () => {
    for (const path of ["/", "/products", "/shops", "/apply", "/about", "/bole-mobile", "/nothing-here"]) {
      const { html, r } = await page(path);
      expect(html, path).toMatch(/<form class="q" role="search" action="\/search" method="get"/);
      expect(r.headers.get("content-security-policy"), path).toContain("form-action 'self'");
    }
    // An Amharic page searches in Amharic.
    expect((await page("/?hl=am")).html).toContain('<input type="hidden" name="hl" value="am">');
  });

  it("reads plain words as filters, which can each be taken off or changed", async () => {
    const { r, html } = await page("/search?q=white+shoes+under+5000");
    expect(r.status).toBe(200);
    expect(title(html)).toBe("White shoes | Yene Store");
    expect(html).toContain("1 item. Pay when it arrives.");
    expect(hrefs(html)).toContain(item(0));
    expect(hrefs(html)).not.toContain(item(1));
    expect(html).toContain("Up to 5,000 ETB");
    // Without the price, the other words stay.
    expect(hrefs(html)).toContain(`${BASE}/search?q=white+shoes`);
    // Another colour beside the results keeps the price that was typed.
    const black = (await page("/search?q=shoes+under+8000")).html;
    const link = hrefs(black).find((h) => h.includes("colour%3Ablack"))!;
    expect(link).toContain("max=8000");
    const next = (await page(link.slice(BASE.length))).html;
    expect(hrefs(next)).toContain(item(1));
    expect(hrefs(next)).not.toContain(item(0));
  });

  it("fixes spelling and says so; asks for the typed words when told to", async () => {
    const { html } = await page("/search?q=shoess");
    expect(html).toContain("Showing <b>shoes</b>");
    expect(hrefs(html)).toContain(`${BASE}/search?q=shoess&exact=1`);
  });

  it("nothing found: says so, and offers to tell the buyer, in Telegram", async () => {
    const { r, html } = await page("/search?q=piano");
    expect(r.status).toBe(200);
    expect(html).toContain("No shop has these today.");
    expect(telegram(html).some((h) => h.includes("startapp=q_"))).toBe(true);
  });

  it("is never listed by search engines, and never repeats what was typed as markup", async () => {
    const { r, html } = await page('/search?q="><script>alert(1)</script>&f=brand:"><img>');
    expect(r.status).toBe(200);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img>");
    expect(html).toContain('content="noindex, follow"');
    expect(canonical(html)).toBeNull();
    const found = (await page("/search?q=big+shoes")).html;
    expect(found).toContain("Shoes &lt;b&gt;&quot;big&quot;&lt;/b&gt;");
    const robots = await (await get("/robots.txt")).text();
    expect(robots).toMatch(/^Disallow: \/search\?$/m);
    expect(await (await get("/sitemap-pages.xml")).text()).not.toContain("/search");
  });

  it("odd addresses never break the page", async () => {
    for (const q of [
      "?page=9999&q=shoes",
      "?min=x&max=-1&q=shoes",
      "?f=,,:,colour:&sort=zzz",
      "?page=0",
      `?q=${"a".repeat(3000)}`,
      "?q=%00%E1",
    ])
      expect((await get(`/search${q}`)).status, q).toBe(200);
  });

  it("only open shops and items on sale are found", async () => {
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, shoes.shopId));
    await index();
    const { html } = await page("/search?q=shoes");
    expect(hrefs(html).some((h) => h.startsWith(`${BASE}/selam-shoes`))).toBe(false);
    expect(await (await get("/_w/find?q=shoes")).text()).not.toContain("selam-shoes");
  });

  it("suggests while typing: words, items and shops, escaped, and only as a piece for our script", async () => {
    const r = await get("/_w/find?q=sho");
    const html = await r.text();
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(r.headers.get("x-robots-tag")).toBe("noindex");
    expect(hrefs(html)).toContain(`${BASE}/search?q=shoes`);
    expect(hrefs(html).some((h) => h.startsWith(`${BASE}/selam-shoes/`))).toBe(true);
    const odd = await (await get(`/_w/find?q=${encodeURIComponent('<img src=x onerror="a">')}`)).text();
    expect(odd).not.toContain("<img src=x");
    const js = await get("/_w/find.js");
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect((await get("/_w/other.js")).status).toBe(404);
  });

  it("too much typing from one address is stopped without touching its pages", async () => {
    const from = "10.77.0.1";
    let last = 200;
    for (let n = 0; n < 301; n++) last = (await get("/_w/find?q=sho", { from })).status;
    expect(last).toBe(429);
    expect((await get("/search?q=shoes", { from })).status).toBe(200);
  });

  it("works, empty, while the marketplace is switched off", async () => {
    const admin = await makeUser({ name: "Admin" });
    await setSwitch(admin.id, "marketplace", false, null);
    try {
      const { r, html } = await page("/search?q=shoes");
      expect(r.status).toBe(200);
      expect(hrefs(html)).not.toContain(item(0));
      expect((await get("/_w/find?q=sho")).status).toBe(200);
    } finally {
      await setSwitch(admin.id, "marketplace", true, null);
    }
  });
});

describe("robots.txt, sitemaps, llms.txt", () => {
  it("search and AI search may read; AI training bots may not", async () => {
    const r = await get("/robots.txt");
    expect(r.headers.get("content-type")).toContain("text/plain");
    const txt = await r.text();
    const groups = txt.split(/\n\n+/);
    const training = groups.find((g) => g.includes("User-agent: GPTBot"))!;
    for (const bot of ["GPTBot", "ClaudeBot", "Google-Extended", "Applebot-Extended", "CCBot"])
      expect(training).toContain(`User-agent: ${bot}`);
    expect(training).toContain("Disallow: /");
    const all = groups.find((g) => g.includes("User-agent: *"))!;
    expect(all).toContain("Allow: /v1/share/img/");
    expect(all).toContain("Disallow: /v1/");
    expect(all).not.toMatch(/^Disallow: \/$/m);
    // Only /health itself: a shop whose code starts with "health" is still readable.
    expect(all).toMatch(/^Disallow: \/health\$$/m);
    // AI search bots aren't named in the training group, so they follow "*".
    for (const bot of ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot"])
      expect(training).not.toContain(`User-agent: ${bot}\n`);
    expect(txt).toContain(`Sitemap: ${BASE}/sitemap.xml`);
  });

  it("the sitemaps list every open listed shop and item, in both languages", async () => {
    const index = await (await get("/sitemap.xml")).text();
    expect(index).toContain(`<loc>${BASE}/sitemap-pages.xml</loc>`);
    expect(index).toContain(`<loc>${BASE}/sitemap-items-1.xml</loc>`);
    expect(index).not.toContain("sitemap-items-2.xml");
    const pages = await (await get("/sitemap-pages.xml")).text();
    expect(pages).toContain(`<loc>${BASE}/bole-mobile</loc>`);
    expect(pages).toContain(`<loc>${BASE}/bole-mobile?hl=am</loc>`);
    expect(pages).toContain(`<loc>${BASE}/about</loc>`);
    const id = bole.productPublicIds[0]!;
    const items = await (await get("/sitemap-items-1.xml")).text();
    expect(items).toContain(`<loc>${BASE}/bole-mobile/${id}</loc>`);
    expect((await get("/sitemap-items-2.xml")).status).toBe(404);
    // A closed shop and a hidden item leave the sitemap.
    const other = await makeShop("kidus", owner, [{ name: "Scarf", priceSantim: 50_000, stock: 1 }], {
      status: "closed",
    });
    await db.update(products).set({ status: "hidden" }).where(eq(products.shopId, bole.shopId));
    clearSiteCache();
    expect(await (await get("/sitemap-pages.xml")).text()).not.toContain("kidus");
    const after = await (await get("/sitemap-items-1.xml")).text();
    expect(after).not.toContain(id);
    expect(after).not.toContain(other.productPublicIds[0]);
  });

  it("with the marketplace off, the sitemap lists only Yene Store's own pages", async () => {
    const admin = await makeUser({ name: "Admin" });
    await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
    await setSwitch(admin.id, "marketplace", false, null);
    clearSiteCache();
    const pages = await (await get("/sitemap-pages.xml")).text();
    expect(pages).toContain(`<loc>${BASE}/about</loc>`);
    expect(pages).not.toContain("bole-mobile");
    expect(await (await get("/sitemap-items-1.xml")).text()).not.toContain("bole-mobile");
  });

  it("a page number past the end is not found, without asking the database again", async () => {
    expect((await get("/sitemap-items-1.xml")).status).toBe(200);
    expect((await get("/sitemap-items-9999.xml")).status).toBe(404);
    expect((await get("/sitemap-items-2.xml")).status).toBe(404);
  });

  it("a shop whose code is one of our own pages is never listed", async () => {
    await makeShop("health", owner, [{ name: "Vitamins", priceSantim: 10_000, stock: 3 }]);
    clearSiteCache();
    expect(await (await get("/sitemap-pages.xml")).text()).not.toContain(`${BASE}/health<`);
    expect(await (await get("/sitemap-items-1.xml")).text()).not.toContain(`${BASE}/health/`);
  });

  it("llms.txt and the icon", async () => {
    const llms = await get("/llms.txt");
    expect(llms.status).toBe(200);
    const txt = await llms.text();
    expect(txt.startsWith("# Yene Store")).toBe(true);
    expect(txt).toContain(`${BASE}/about`);
    expect(txt).toContain("https://t.me/yenestorebot");
    const icon = await get("/favicon.svg");
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect((await get("/favicon.ico")).status).toBe(301);
  });

  it("share pictures may be shown on a page at another address", async () => {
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

describe("Show my shop on Google (owner)", () => {
  it("only the owner sees and changes it, and the change is recorded", async () => {
    const manager = await makeUser();
    await db.insert(shopMembers).values({ shopId: bole.shopId, userId: manager.id, role: "manager" });
    const call = (user: User, init: RequestInit = {}) =>
      app.request("/v1/manage/bole-mobile/search", { ...init, headers: bearer(user) });
    expect(await (await call(owner)).json()).toEqual({ listed: true });
    expect((await call(manager)).status).toBe(403);
    const off = await call(manager, { method: "PUT", body: JSON.stringify({ listed: false }) });
    expect(off.status).toBe(403);
    const saved = await call(owner, { method: "PUT", body: JSON.stringify({ listed: false }) });
    expect(await saved.json()).toEqual({ listed: false });
    const [s] = await db.select().from(shops).where(eq(shops.id, bole.shopId));
    expect(s!.searchListed).toBe(false);
    const logged = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.shopId, bole.shopId), eq(auditLog.action, "shop.search_listing")));
    expect(logged.map((l) => l.data)).toEqual([{ listed: false }]);
    expect((await call(owner, { method: "PUT", body: JSON.stringify({ listed: "no" }) })).status).toBe(422);
  });
});

describe("Deals day, wholesale and shared links on the website", () => {
  const day = async (from: string, to: string) => {
    const [v] = await db.select().from(variants).where(eq(variants.id, bole.variants[0]!));
    const [d] = await db
      .insert(dealDays)
      .values({
        nameEn: "Genna deals",
        nameAm: "የገና ቅናሽ",
        startsAt: sql`now() + ${from}::interval`,
        endsAt: sql`now() + ${to}::interval`,
        minPercent: 10,
        maxItems: 5,
        createdBy: owner.id,
      })
      .returning();
    const [i] = await db
      .insert(dealItems)
      .values({
        dealId: d!.id,
        shopId: bole.shopId,
        productId: v!.productId,
        status: "approved",
        sentBy: owner.id,
      })
      .returning();
    await db.insert(dealPrices).values({
      dealItemId: i!.id,
      shopId: bole.shopId,
      variantId: v!.id,
      priceSantim: 5_200_000,
      fromSantim: 6_500_000,
    });
    return d!;
  };
  const sitemap = async () => (await get("/sitemap-pages.xml")).text();

  it("/deals shows the running day, its items, and when it ends; the menu and the sitemap lead to it", async () => {
    const d = await day("-1 hour", "5 hours");
    const { r, html } = await page("/deals");
    expect(r.status).toBe(200);
    expect(title(html)).toBe("Genna deals | Yene Store");
    expect(html).toContain("Until ");
    expect(html).toContain("52,000 ETB");
    expect(html).toContain("−20%");
    expect(telegram(html)).toContain("tg://resolve?domain=yenestorebot&startapp=deals");
    expect(hrefs((await page("/")).html)).toContain(`${BASE}/deals`);
    expect(await sitemap()).toContain(`${BASE}/deals`);
    expect((await page("/DEALS")).html).toBe(html);
    expect((await page("/deals?hl=am")).html).toContain("የገና ቅናሽ");
    const item = (await page(`/bole-mobile/${bole.productPublicIds[0]}`)).html;
    expect(data(item).find((x) => x["@type"] === "Product").offers).toMatchObject({
      price: 52000,
      priceValidUntil: d.endsAt.toISOString(),
    });
    // A shop that isn't on Google isn't here either.
    await db.update(shops).set({ searchListed: false });
    clearSiteCache();
    expect((await page("/deals")).html).not.toContain("iPhone 13");
  });

  it("before the day it says when; without one, or switched off, it isn't for search engines", async () => {
    await day("2 days", "3 days");
    const ahead = (await page("/deals")).html;
    expect(ahead).toContain("Starts ");
    expect(ahead).not.toContain("52,000");
    await setSwitch(owner.id, "deals", false, null);
    clearSiteCache();
    const { r, html } = await page("/deals");
    expect(r.status).toBe(200);
    expect(html).toContain("There is no Deals day right now.");
    expect(html).toContain('content="noindex, follow"');
    expect(hrefs((await page("/")).html)).not.toContain(`${BASE}/deals`);
    expect(await sitemap()).not.toContain("/deals");
  });

  it("shows what more pieces cost, and the least that is sold", async () => {
    const [v] = await db.select().from(variants).where(eq(variants.id, bole.variants[0]!));
    await db.insert(wholesale).values({
      productId: v!.productId,
      shopId: bole.shopId,
      steps: [{ qty: 10, offSantim: 500_000 }],
      only: true,
    });
    const { html } = await page(`/bole-mobile/${bole.productPublicIds[0]}`);
    expect(html).toContain("from 10 pieces");
    expect(data(html).find((x) => x["@type"] === "Product").offers).toMatchObject({
      price: 60000,
      eligibleQuantity: { minValue: 10 },
    });
  });

  it("carries a sharer's code into Telegram, and never to the next visitor", async () => {
    const at = `/bole-mobile/${bole.productPublicIds[0]}`;
    const start = `tg://resolve?domain=yenestorebot&startapp=bole-mobile_p${bole.productPublicIds[0]}`;
    const shared = await page(`${at}?e=abcd2345`);
    expect(telegram(shared.html)).toContain(`${start}_eabcd2345`);
    expect(shared.r.headers.get("cache-control")).toBe("private, no-store");
    expect(canonical(shared.html)).toBe(`${BASE}${at}`);
    const next = await page(at);
    expect(next.html).not.toContain("abcd2345");
    expect(telegram(next.html)).toContain(start);
    expect(next.r.headers.get("cache-control")).toContain("public");
    expect((await page(`${at}?e=wxyz6789`)).html).toContain("_ewxyz6789");
    expect((await page(`${at}?e="><script>`)).html).not.toContain('<script>"');
  });
});
