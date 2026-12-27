import type { Context, Hono } from "hono";
import { env } from "../env";
import { clientIp, rateLimit } from "../lib/rate-limit";
import { SHOP_CODE_RE } from "../lib/start-param";
import { linkPreview, yeneCardImage, type LinkPreview } from "../services/share";

/**
 * Short links (owner, 27 Dec): <base>/apply, <base>/<shop>, <base>/<shop>/<item>, and <base>.
 *
 * Each answers a small page that previews well when pasted (Telegram, WhatsApp, Facebook: the
 * shop's logo or the item's photo, its name and price) and sends the visitor on to the bot.
 *
 * Safe by design:
 * - It only ever sends people to t.me/<our bot>, built from values checked here or read from
 *   the database; nothing in the address can name another site.
 * - A shop buyers can't see (hidden, paused, closed, not open yet) and an item not on sale get
 *   exactly the same answer as a mistyped link: the Yene Store page. Nothing about them leaks.
 * - One address can look up 60 shop or item links a minute, so nobody can try every shop name
 *   against the database; past that, links still open the bot, just without a preview.
 * - Names come from shops, so every value is escaped, and the page allows no scripts at all.
 */
const PRODUCT_RE = /^[A-Za-z0-9]{6}$/;

/** Link preview fetchers: they read the page but must not be sent on (they'd preview the bot). */
// (Not Viber or Pinterest: their names are also in their in-app browsers, which are people.)
const PREVIEW_BOT =
  /TelegramBot|WhatsApp|facebookexternalhit|Facebot|Twitterbot|Slackbot|LinkedInBot|Discordbot|SkypeUriPreview|Googlebot|bingbot|Applebot|redditbot|vkShare|Embedly/i;

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );

const HOME: LinkPreview = {
  title: "Yene Store",
  description: "Shops in Telegram: order, pay on delivery. Breaking the limits.",
  image: "",
  startapp: "",
};
const APPLY: LinkPreview = {
  title: "Open your shop on Yene Store",
  description: "Sell in Telegram: your own shop link, orders and cash on delivery.",
  image: "",
  startapp: "apply",
};

/** t.me/<our bot>?startapp=<value>: the value is always one checked here or read from the database. */
const telegramLink = (startapp: string) =>
  startapp
    ? `https://t.me/${env.TELEGRAM_BOT_USERNAME}?startapp=${startapp}`
    : `https://t.me/${env.TELEGRAM_BOT_USERNAME}?startapp`;

function page(p: LinkPreview, selfUrl: string, follow: boolean): string {
  // Built only from our bot's name and a checked start value; never from the request itself.
  const target = telegramLink(p.startapp);
  const image = p.image || yeneCardImage();
  const e = escapeHtml;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(p.title)}</title>
<meta name="description" content="${e(p.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Yene Store">
<meta property="og:title" content="${e(p.title)}">
<meta property="og:description" content="${e(p.description)}">
<meta property="og:image" content="${e(image)}">
<meta property="og:url" content="${e(selfUrl)}">
<meta name="twitter:card" content="summary_large_image">
${follow ? `<meta http-equiv="refresh" content="0; url=${e(target)}">\n` : ""}<style>
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;font:16px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#fff;color:#111;text-align:center;padding:24px;box-sizing:border-box}
img{width:120px;height:120px;border-radius:50%;object-fit:cover}
h1{font-size:20px;margin:4px 0 0}
p{margin:0;color:#8e8e93;font-size:14px}
a{margin-top:10px;display:inline-block;background:#2a78c0;color:#fff;text-decoration:none;font-weight:600;padding:13px 26px;border-radius:12px}
</style>
</head>
<body>
<img src="${e(image)}" alt="">
<h1>${e(p.title)}</h1>
<p>${e(p.description)}</p>
<a href="${e(target)}">Open in Telegram · በቴሌግራም ክፈት</a>
</body>
</html>`;
}

const PAGE_CSP = () =>
  `default-src 'none'; img-src ${new URL(env.PUBLIC_API_URL).origin}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function answer(c: Context, p: LinkPreview, self: string) {
  const follow = !PREVIEW_BOT.test(c.req.header("user-agent") ?? "");
  c.header("Content-Security-Policy", PAGE_CSP());
  // Short, so a shop that closes stops previewing within a minute. People and preview
  // fetchers get different pages (only people are sent on), so a cache must keep them apart.
  c.header("Cache-Control", "public, max-age=60");
  c.header("Vary", "User-Agent");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(page(p, self, follow));
}

/** Checked before any database lookup, so a flood of guesses never reaches the database. */
const overLimit = (c: Context) =>
  !rateLimit(`short-look:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 60,
    windowMs: 60_000,
  }).ok;

/**
 * Over the limit the database isn't asked, but the visitor still goes on to the bot with the
 * code as typed (already checked against the code format). Many phones share one address on
 * mobile networks, and Telegram builds previews from a few addresses, so they must not be stuck.
 * This tells nothing about a shop: open, hidden or missing, the answer is the same.
 */
const UNCHECKED: Omit<LinkPreview, "startapp"> = {
  title: "Yene Store",
  description: "Open in Telegram",
  image: "",
};
const unchecked = (c: Context, startapp: string, self: string) => {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", PAGE_CSP());
  c.header("Referrer-Policy", "no-referrer");
  return c.html(page({ ...UNCHECKED, startapp }, self, !PREVIEW_BOT.test(c.req.header("user-agent") ?? "")));
};

const base = () => env.SHORT_LINK_URL ?? env.PUBLIC_API_URL;

/**
 * Mounted last, after /health, /v1 and /telegram, so it never answers for them. A code is three
 * or more characters starting with a letter, so /v1/... never reaches here; /telegram/... is
 * turned away below. Codes are matched in lower case, so a link typed in capitals still works.
 */
export function mountShortLinks(app: Hono) {
  app.get("/", (c) => answer(c, HOME, base()));
  app.get("/apply", (c) => answer(c, APPLY, `${base()}/apply`));

  app.get("/:code{[A-Za-z][A-Za-z0-9-]{2,40}}", async (c) => {
    const code = c.req.param("code").toLowerCase();
    if (code === "telegram" || code === "health") return c.notFound();
    if (code === "apply") return answer(c, APPLY, `${base()}/apply`);
    if (!SHOP_CODE_RE.test(code)) return answer(c, HOME, base());
    if (overLimit(c)) return unchecked(c, code, `${base()}/${code}`);
    const found = SHOP_CODE_RE.test(code) ? await linkPreview(code) : null;
    return found ? answer(c, found, `${base()}/${found.startapp}`) : answer(c, HOME, base());
  });

  app.get("/:code{[A-Za-z][A-Za-z0-9-]{2,40}}/:item{[A-Za-z0-9]{1,40}}", async (c) => {
    const code = c.req.param("code").toLowerCase();
    if (code === "telegram" || code === "health") return c.notFound();
    const item = c.req.param("item");
    if (!SHOP_CODE_RE.test(code)) return answer(c, HOME, base());
    if (overLimit(c))
      return PRODUCT_RE.test(item)
        ? unchecked(c, `${code}_p${item}`, `${base()}/${code}/${item}`)
        : unchecked(c, code, `${base()}/${code}`);
    const found = PRODUCT_RE.test(item) ? await linkPreview(code, item) : null;
    if (found) return answer(c, found, `${base()}/${code}/${item}`);
    // An item that's gone still leads to its shop, when the shop itself is open.
    const shop = await linkPreview(code);
    return shop ? answer(c, shop, `${base()}/${shop.startapp}`) : answer(c, HOME, base());
  });
}
