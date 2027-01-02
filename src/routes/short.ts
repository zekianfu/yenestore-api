import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { clientIp, rateLimit } from "../lib/rate-limit";
import { searchParam, SHOP_CODE_RE } from "../lib/start-param";
import { FIND_JS, findPath, readLook, searchPage, suggestPanel, type WebLook } from "../lib/web-find";
import {
  aboutPage,
  applyPage,
  busyPage,
  FIND_SCRIPT,
  dealsPage,
  homePage,
  listPath,
  type HomeData,
  itemGonePage,
  itemPage,
  llmsTxt,
  markSvg,
  notFoundPage,
  productsPage,
  robotsTxt,
  shopPage,
  shopsPage,
  sitemapIndex,
  thingPage,
  urlSet,
  type Hl,
  type ListKind,
  type Page,
  type PageCtx,
} from "../lib/web-pages";
import {
  SITEMAP_PAGE,
  WEB_PRODUCTS_PER_PAGE,
  WEB_SHOPS_PER_PAGE,
  itemPhotoKey,
  currentCode,
  sitemapItemCount,
  sitemapItems,
  sitemapShops,
  webBanners,
  webDeals,
  webFeaturedShops,
  webKindCounts,
  webKinds,
  webListingAd,
  webNewItems,
  webStats,
  webItem,
  webProducts,
  webShop,
  webShopItems,
  webShops,
} from "../services/seo";
import { find, findFilters, readAddress } from "../services/find";
import { searchStart, suggest } from "../services/find-suggest";
import { dayNow } from "../services/deals";
import { shareImageUrl } from "../services/share";
import { sitemapThings, webThing } from "../services/things";

/**
 * The public site at the short-link address (yenestore.net): /, /products, /deals, /shops (each with a page
 * per kind: /products/cars), /about, /apply, /<shop> and /<shop>/<item>, plus robots.txt, the sitemaps and llms.txt (owner, 27 Dec: SEO and AI search).
 *
 * - Everyone gets the same page for an address and language, people and search engines alike, ending in "Open in Telegram"
 *   (no redirect: Google treats a page that only sends people on as a redirect, and treats
 *   different pages for bots and people as cloaking).
 * - Buttons only ever lead to the Telegram app (tg://resolve?domain=<our bot>, or the Telegram
 *   address staff gave an ad that isn't a shop's), telegram.org's
 *   download page, or our own pages, built from values checked here
 *   or read from the database; nothing in the address can name another site.
 * - A shop buyers can't see (paused, closed, not open yet) and an item not on sale get exactly the
 *   same answer as a mistyped link. Nothing about them leaks.
 * - One address can look up 120 shop or item pages a minute (answers kept for a minute don't
 *   count). Past that it gets "try again" (429), which search engines read as "slow down", with
 *   a button that still opens the bot.
 * - Pages run one script, our own /_w/find.js (suggestions under the search box), and nothing else may
 *   run (the Content-Security-Policy names that one file); every value is escaped (lib/web-pages.ts).
 * - /search is for people: search engines are asked to stay out of its endless combinations.
 */
const PRODUCT_RE = /^[A-Za-z0-9]{6}$/;
const PAGE_MAX_AGE = 60;
const SITEMAP_MAX_AGE = 600;

const base = () => (env.SHORT_LINK_URL ?? env.PUBLIC_API_URL).replace(/\/+$/, "");
/**
 * ?hl=am or ?hl=en wins (the addresses Google lists). Without it, the visitor's phone language decides:
 * Amharic when it is their first choice, English otherwise (owner, 27 Dec: no language switch on the site).
 */
function hlOf(c: Context): Hl {
  const asked = c.req.query("hl");
  if (asked === "am" || asked === "en") return asked;
  return firstLanguage(c.req.header("Accept-Language")) === "am" ? "am" : "en";
}

/** The visitor's most preferred language, e.g. "am" from "am-ET,am;q=0.9,en;q=0.8". */
export function firstLanguage(header: string | undefined): string | null {
  if (!header) return null;
  let best: string | null = null;
  let bestQ = 0;
  for (const part of header.slice(0, 500).split(",")) {
    const [tag = "", ...params] = part.trim().split(";");
    const qParam = params.find((x) => x.trim().toLowerCase().startsWith("q="));
    const q = qParam ? Number(qParam.trim().slice(2)) : 1;
    const lang = tag.trim().toLowerCase().split("-")[0] ?? "";
    if (!lang || lang === "*" || !Number.isFinite(q) || q <= bestQ) continue;
    best = lang;
    bestQ = q;
  }
  return best;
}
const ctxOf = (c: Context): PageCtx => ({
  base: base(),
  bot: env.TELEGRAM_BOT_USERNAME,
  hl: hlOf(c),
  deals: deals.on,
});
/** Whether the menu shows Deals: read at most once a minute, like the pages themselves. */
const deals = { at: 0, on: false };
async function readDeals() {
  if (Date.now() - deals.at < PAGE_MAX_AGE * 1000) return deals.on;
  deals.at = Date.now();
  // The menu is an extra: a page must still open without it.
  return (deals.on = await dayNow().then(
    (d) => d !== null,
    () => false,
  ));
}
const yeneImage = () => shareImageUrl("y", "home", null);

/** Where page pictures may come from: our own share pictures and the photo store. */
function pageCsp() {
  const origins = new Set(["'self'", new URL(env.PUBLIC_API_URL).origin]);
  if (env.S3_PUBLIC_URL && /^https?:\/\//.test(env.S3_PUBLIC_URL))
    origins.add(new URL(env.S3_PUBLIC_URL).origin);
  return `default-src 'none'; img-src ${[...origins].join(" ")}; style-src 'unsafe-inline'; script-src ${base()}${FIND_SCRIPT}; connect-src ${base()}/_w/find; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

// ── Answers kept for a minute ───────────────────────────────

const CACHE_MAX = 1000;
const kept = new Map<string, { at: number; page: Page }>();

function cached(key: string): Page | null {
  const hit = kept.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > PAGE_MAX_AGE * 1000) {
    kept.delete(key);
    return null;
  }
  return hit.page;
}
function keep(key: string, page: Page) {
  if (page.status === 429) return;
  kept.delete(key);
  kept.set(key, { at: Date.now(), page });
  // The oldest go first (a Map keeps insertion order).
  while (kept.size > CACHE_MAX) kept.delete(kept.keys().next().value!);
}
/** For tests: forget every kept answer. */
export function clearSiteCache() {
  kept.clear();
  sitemapKept = null;
  deals.at = 0;
}

/**
 * From someone's own link to an item (?e=…, services/earn.ts): its button carries their code into
 * Telegram. Put into this answer only, never into the kept page, and nobody else may keep it.
 */
function forSharer(c: Context, page: Page): Page {
  const code = c.req.query("e");
  const { code: shop, item } = c.req.param() as { code?: string; item?: string };
  if (!shop || !item || !code || !/^[A-Za-z0-9]{8}$/.test(code)) return page;
  const start = `${shop.toLowerCase()}_p${item}`;
  return {
    ...page,
    personal: true,
    html: page.html.replaceAll(`startapp=${start}"`, `startapp=${start}_e${code}"`),
    ...(page.location
      ? { location: `${page.location}${page.location.includes("?") ? "&" : "?"}e=${code}` }
      : {}),
  };
}

function send(c: Context, kept: Page) {
  const page = forSharer(c, kept);
  c.header("Content-Security-Policy", pageCsp());
  c.header(
    "Cache-Control",
    page.status === 429
      ? "no-store"
      : page.personal
        ? "private, no-store"
        : `public, max-age=${PAGE_MAX_AGE}`,
  );
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Language", hlOf(c));
  c.header("Vary", "Accept-Language");
  if (page.noindex) c.header("X-Robots-Tag", "noindex");
  if (page.status === 429) c.header("Retry-After", "60");
  if (page.location) return c.redirect(page.location, 301);
  return c.html(page.html, page.status as ContentfulStatusCode);
}

/** Checked before any database lookup, so a flood of guesses never reaches the database. */
const overLimit = (c: Context) =>
  !rateLimit(`short-look:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 120,
    windowMs: 60_000,
  }).ok;

/** A kept answer, or `build` run once (under the per-address limit when it reads the database). */
async function serve(c: Context, key: string, build: () => Promise<Page>, busyStart: string | null) {
  const full = `${key}|${hlOf(c)}`;
  const hit = cached(full);
  if (hit) return send(c, hit);
  if (busyStart !== null && overLimit(c)) return send(c, busyPage(ctxOf(c), busyStart, yeneImage()));
  await readDeals();
  const page = await build();
  keep(full, page);
  return send(c, page);
}

const notFound = (c: Context) => notFoundPage(ctxOf(c), yeneImage());

/** The home page: best-rated shops, new items, real photos for the big pictures, kinds and counts. */
async function homeData(): Promise<HomeData> {
  const [shops, items, kinds, stats, banners] = await Promise.all([
    webFeaturedShops(),
    webNewItems(8),
    webKinds(),
    webStats(),
    webBanners(),
  ]);
  // The big pictures: the best-rated shop's photos first, then new items' photos; each item once.
  const top = shops[0] ? await webShop(shops[0].code) : null;
  const topItems = top
    ? (await webShopItems(top)).items.map((i) => ({ ...i, shop: { code: top.code, name: top.name } }))
    : [];
  const seen = new Set<string>();
  const pictures = [...topItems, ...items].filter((i) => {
    if (!i.photo || seen.has(i.publicId)) return false;
    seen.add(i.publicId);
    return true;
  });
  return { shops, items, pictures: pictures.slice(0, 3), kinds, stats, banners };
}

/** /products and /shops, all of them or one kind; a kind or page that isn't there is not found. */
async function listAnswer(c: Context, what: ListKind, slug: string | null, page: number): Promise<Page> {
  const all = await webKindCounts();
  const kind = slug === null ? null : (all.find((k) => k.slug === slug) ?? null);
  if (slug !== null && !kind) return notFound(c);
  const counts = kind ?? {
    shops: all.reduce((n, k) => n + k.shops, 0),
    items: all.reduce((n, k) => n + k.items, 0),
  };
  const per = what === "products" ? WEB_PRODUCTS_PER_PAGE : WEB_SHOPS_PER_PAGE;
  const pages = Math.max(1, Math.ceil((what === "products" ? counts.items : counts.shops) / per));
  if (page > pages) return notFound(c);
  const list = {
    kinds: all.filter((k) => (what === "products" ? k.items : k.shops) > 0),
    kind,
    page,
    pages,
    counts,
  };
  const type = kind?.key ?? null;
  if (what === "shops")
    return shopsPage(ctxOf(c), { ...list, shops: await webShops(type, page) }, yeneImage());
  // Ads only on the first page, and the wide ones only where every kind is shown.
  const [items, ad, banners] = await Promise.all([
    webProducts(type, page),
    page === 1 ? webListingAd(type) : null,
    page === 1 && !kind ? webBanners() : [],
  ]);
  return productsPage(ctxOf(c), { ...list, items, ad, banners }, yeneImage());
}

const serveList = (c: Context, what: ListKind, slug: string | null = null, page = 1) =>
  serve(c, listPath(what, slug, page), () => listAnswer(c, what, slug, page), "");

/** Who searched, for counting a word once a day per person: never the address itself. */
const SALT = randomBytes(16);
const visitorOf = (c: Context) =>
  createHash("sha256")
    .update(SALT)
    .update(clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS))
    .digest("base64url")
    .slice(0, 16);

/** Popular words, or none while the marketplace is off. */
const popularWords = (hl: Hl) =>
  searchStart(null, hl).then(
    (s) => s.popular,
    () => [],
  );
/** The marketplace is switched off: as if nothing was found, never an error page. */
const orOff = <T>(work: Promise<T>): Promise<T | null> =>
  work.catch((err: unknown) => {
    if (err instanceof ApiError && err.code === "feature_off") return null;
    throw err;
  });

/** /search?q=…: results, filters with their counts, and the closest items when nothing matches. */
async function searchAnswer(c: Context, look: WebLook): Promise<Page> {
  const ctx = ctxOf(c);
  const asked = readAddress((name) => {
    const v = new URL(findPath(look, "en"), base()).searchParams.get(name);
    return v ?? undefined;
  });
  const empty = findPath({ ...look, page: 1 }, "en") === "/search";
  // Choosing filters is the same search going on: only the words on their own are counted.
  const count = findPath({ ...look, q: "" }, "en") === "/search";
  const [r, f, popular] = await Promise.all([
    empty ? null : orOff(find({ ...asked, visitor: visitorOf(c), count })),
    empty ? null : orOff(findFilters(asked)),
    popularWords(ctx.hl),
  ]);
  return searchPage(ctx, look, r, f, popular, yeneImage());
}
function serveSearch(c: Context) {
  const look = readLook((name) => c.req.query(name));
  return serve(c, findPath(look, "en"), () => searchAnswer(c, look), look.q ? searchParam(look.q) : "");
}

/** The panel under the box while typing: a piece of markup, for our own script only. */
async function suggestions(c: Context) {
  const q = (c.req.query("q") ?? "").slice(0, 80);
  const ip = clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS);
  c.header("X-Robots-Tag", "noindex");
  if (!rateLimit(`short-suggest:${ip}`, { limit: 300, windowMs: 60_000 }).ok) return c.body(null, 429);
  const ctx = ctxOf(c);
  const found = q.trim() ? await orOff(suggest({ q })) : null;
  const popular = q.trim() ? [] : await popularWords(ctx.hl);
  c.header("Content-Security-Policy", "default-src 'none'");
  c.header("X-Content-Type-Options", "nosniff");
  return text(c, suggestPanel(ctx, q, found, popular), "text/html; charset=utf-8", PAGE_MAX_AGE);
}

/** A shop's old code moves to its current one (same page, same language); otherwise not found. */
async function missing(c: Context, code: string, rest = ""): Promise<Page> {
  const now = await currentCode(code);
  if (!now) return notFound(c);
  return {
    status: 301,
    html: "",
    noindex: true,
    location: `${base()}/${now}${rest}${hlOf(c) === "am" ? "?hl=am" : ""}`,
  };
}

async function shopAnswer(c: Context, code: string): Promise<Page> {
  const shop = await webShop(code);
  if (!shop) return missing(c, code);
  const { items, more } = await webShopItems(shop);
  return shopPage(ctxOf(c), shop, items, more, shareImageUrl("s", shop.code, shop.logoKey));
}

async function itemAnswer(c: Context, code: string, publicId: string): Promise<Page> {
  const shop = await webShop(code);
  if (!shop) return missing(c, code, PRODUCT_RE.test(publicId) ? `/${publicId}` : "");
  const item = PRODUCT_RE.test(publicId) ? await webItem(shop, publicId) : null;
  if (!item) return itemGonePage(ctxOf(c), shop, shareImageUrl("s", shop.code, shop.logoKey));
  const photoKey = await itemPhotoKey(shop.id, item.publicId);
  return itemPage(ctxOf(c), shop, item, shareImageUrl("p", item.publicId, photoKey ?? shop.logoKey));
}

/** Something a person sells without a shop: on sale now, or the same "not found" as anything else. */
async function thingAnswer(c: Context, id: string): Promise<Page> {
  const t = PRODUCT_RE.test(id) ? await webThing(id) : null;
  return t ? thingPage(ctxOf(c), t, shareImageUrl("t", t.id, t.photoKey)) : notFound(c);
}

function text(c: Context, body: string, type: string, maxAge = SITEMAP_MAX_AGE) {
  c.header("Content-Type", type);
  c.header("Cache-Control", `public, max-age=${maxAge}`);
  return c.body(body);
}

/**
 * The home page's own pictures (web-assets/, copied into the image by the Dockerfile). Only these
 * names are ever read, so the address can't reach any other file. Read once, then kept in memory.
 */
const WEB_ASSETS = new Set([
  "girl-600.webp",
  "girl-1000.webp",
  "bag-600.webp",
  "bag-1000.webp",
  "still-640.webp",
  "still-1200.webp",
  "hand-500.webp",
  "hand-900.webp",
]);
const WEB_ASSET_MAX_AGE = 7 * 86_400;
const assetKept = new Map<string, Promise<Buffer | null>>();
function webAsset(name: string): Promise<Buffer | null> {
  let hit = assetKept.get(name);
  if (!hit) {
    hit = readFile(join(process.cwd(), "web-assets", name)).catch(() => {
      assetKept.delete(name);
      return null;
    });
    assetKept.set(name, hit);
  }
  return hit;
}

let sitemapKept: { at: number; files: Map<string, string>; count?: number } | null = null;
/** Sitemaps read every listed shop and item, so each is built at most once every 10 minutes. */
async function sitemapFile(name: string): Promise<string | null> {
  if (!sitemapKept || Date.now() - sitemapKept.at > SITEMAP_MAX_AGE * 1000)
    sitemapKept = { at: Date.now(), files: new Map() };
  const k = sitemapKept;
  const have = k.files.get(name);
  if (have !== undefined) return have;
  // The item count is kept with the files, so guessing page numbers past the end never reaches
  // the database more than once every 10 minutes.
  const itemPages = async () => {
    k.count ??= await sitemapItemCount();
    return Math.max(1, Math.ceil(k.count / SITEMAP_PAGE));
  };
  const b = base();
  let body: string | null = null;
  if (name === "sitemap.xml") {
    body = sitemapIndex(b, await itemPages());
  } else if (name === "sitemap-pages.xml") {
    const [shopRows, kinds, things] = await Promise.all([sitemapShops(), webKindCounts(), sitemapThings()]);
    const withItems = kinds.filter((k) => k.items > 0);
    const withShops = kinds.filter((k) => k.shops > 0);
    body = urlSet(b, [
      { path: "/" },
      { path: "/about" },
      { path: "/apply" },
      ...(withItems.length ? [{ path: "/products" }] : []),
      ...withItems.map((k) => ({ path: `/products/${k.slug}` })),
      ...((await readDeals()) ? [{ path: "/deals" }] : []),
      ...(withShops.length ? [{ path: "/shops" }] : []),
      ...withShops.map((k) => ({ path: `/shops/${k.slug}` })),
      ...shopRows.map((s) => ({ path: `/${s.code}`, updatedAt: s.updatedAt })),
      ...things.map((t) => ({ path: `/thing/${t.id}`, updatedAt: t.updatedAt })),
    ]);
  } else {
    const n = /^sitemap-items-([1-9][0-9]{0,3})\.xml$/.exec(name);
    // Page 1 always exists (maybe empty); a page past the end is not a sitemap.
    if (n && Number(n[1]) <= (await itemPages())) {
      const rows = await sitemapItems(Number(n[1]));
      body = urlSet(
        b,
        rows.map((r) => ({ path: `/${r.code}/${r.publicId}`, updatedAt: r.updatedAt })),
      );
    }
  }
  if (body !== null) k.files.set(name, body);
  return body;
}

/**
 * Mounted last, after /health, /v1 and /telegram, so it never answers for them. A code is three
 * or more characters starting with a letter, so /v1/... never reaches here; /telegram/... is
 * turned away below. Codes are matched in lower case, so a link typed in capitals still works.
 */
export function mountShortLinks(app: Hono) {
  app.get("/robots.txt", (c) => text(c, robotsTxt(base()), "text/plain; charset=utf-8", 3600));
  app.get("/llms.txt", (c) =>
    text(c, llmsTxt(base(), env.TELEGRAM_BOT_USERNAME), "text/plain; charset=utf-8", 3600),
  );
  app.get("/favicon.svg", (c) => text(c, markSvg(64), "image/svg+xml", 86_400));
  app.get("/favicon.ico", (c) => c.redirect("/favicon.svg", 301));
  app.get(FIND_SCRIPT, (c) => {
    c.header("X-Content-Type-Options", "nosniff");
    return text(c, FIND_JS, "text/javascript; charset=utf-8", 3600);
  });
  app.get("/_w/:file", async (c, next) => {
    const name = c.req.param("file");
    if (name === "find") return next();
    const body = WEB_ASSETS.has(name) ? await webAsset(name) : null;
    if (!body) return c.notFound();
    c.header("Content-Type", "image/webp");
    c.header("Cache-Control", `public, max-age=${WEB_ASSET_MAX_AGE}`);
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(new Uint8Array(body));
  });
  app.get("/:file{sitemap(?:-pages|-items-[0-9]{1,4})?\\.xml}", async (c) => {
    const body = await sitemapFile(c.req.param("file"));
    if (body === null) return c.notFound();
    return text(c, body, "application/xml; charset=utf-8");
  });

  app.get("/_w/find", (c) => suggestions(c));
  app.get("/search", (c) => serveSearch(c));

  app.get("/", (c) => serve(c, "/", async () => homePage(ctxOf(c), await homeData(), yeneImage()), ""));
  // The computer version is the app itself, at its own address.
  app.get("/manage", (c) => c.redirect(`${env.MINIAPP_URL.replace(/\/+$/, "")}/manage`, 302));
  app.get("/manage/*", (c) => c.redirect(`${env.MINIAPP_URL.replace(/\/+$/, "")}/manage`, 302));
  app.get("/about", (c) => serve(c, "/about", async () => aboutPage(ctxOf(c), yeneImage()), null));
  app.get("/apply", (c) => serve(c, "/apply", async () => applyPage(ctxOf(c), yeneImage()), null));

  const dealsAnswer = (c: Context) =>
    serve(c, "/deals", async () => dealsPage(ctxOf(c), await webDeals(), yeneImage()), "deals");
  app.get("/deals", dealsAnswer);

  for (const what of ["products", "shops"] as const) {
    app.get(`/${what}`, (c) => serveList(c, what));
    app.get(`/${what}/:page{[1-9][0-9]{0,3}}`, (c) => serveList(c, what, null, Number(c.req.param("page"))));
    app.get(`/${what}/:kind{[a-z][a-z0-9-]{0,23}}`, (c) => serveList(c, what, c.req.param("kind")));
    app.get(`/${what}/:kind{[a-z][a-z0-9-]{0,23}}/:page{[1-9][0-9]{0,3}}`, (c) =>
      serveList(c, what, c.req.param("kind"), Number(c.req.param("page"))),
    );
  }

  app.get("/:code{[A-Za-z][A-Za-z0-9-]{2,40}}", (c) => {
    const code = c.req.param("code").toLowerCase();
    if (code === "telegram" || code === "health") return c.notFound();
    if (code === "thing") return send(c, notFound(c));
    if (code === "apply") return serve(c, "/apply", async () => applyPage(ctxOf(c), yeneImage()), null);
    if (code === "about") return serve(c, "/about", async () => aboutPage(ctxOf(c), yeneImage()), null);
    if (code === "deals") return dealsAnswer(c);
    if (code === "products" || code === "shops") return serveList(c, code);
    if (code === "search") return serveSearch(c);
    if (!SHOP_CODE_RE.test(code)) return send(c, notFound(c));
    return serve(c, `/${code}`, () => shopAnswer(c, code), code);
  });

  app.get("/:code{[A-Za-z][A-Za-z0-9-]{2,40}}/:item{[A-Za-z0-9]{1,40}}", (c) => {
    const code = c.req.param("code").toLowerCase();
    if (code === "telegram" || code === "health") return c.notFound();
    const item = c.req.param("item");
    if (code === "thing") return serve(c, `/thing/${item}`, () => thingAnswer(c, item), `thing_${item}`);
    if (!SHOP_CODE_RE.test(code)) return send(c, notFound(c));
    return serve(
      c,
      `/${code}/${item}`,
      () => itemAnswer(c, code, item),
      PRODUCT_RE.test(item) ? `${code}_p${item}` : code,
    );
  });
}
