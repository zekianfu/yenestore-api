/**
 * What a Mini App link opens (plan section 3.2). The value is Telegram's signed `start_param`.
 *
 *   bole-mobile              a shop
 *   bole-mobile_p8K3fQ       one product
 *   bole-mobile_oX7k2...     one of the buyer's orders (from a bot message)
 *   manage                   "Manage shop" (owner and staff)
 *   manage_bole-mobile       manage that shop
 *   manage_bole-mobile_o12   one order in it (from the owner's alert)
 *   manage_bole-mobile_team  its team page (from the "someone joined" message)
 *   manage_bole-mobile_billing its plan and payments (from a paywall reminder)
 *   manage_bole-mobile_verify  its verified badge page (from a badge message)
 *   manage_bole-mobile_ads   its ads (Promote and My ads, from an ad message)
 *   manage_bole-mobile_requests  its buyer requests (cars, rentals, houses; from a request message)
 *   manage_bole-mobile_money | _day | _messages | _page | _channels  its money, closing the day, the summaries, its page editor, its channels
 *   bole-mobile_c12 | bole-mobile_p8K3fQ_c12  the same shop or product, from the button of channel post 12
 *   admin_r12               one shop request (from the staff alert)
 *   admin_p12               one payment to check (paywall staff alert)
 *   admin_a12               one ad to check (ads staff alert)
 *   admin_s<16 characters>  a link to join Yene Store's own staff
 *   apply | admin | join_<16 characters>
 *   pc_<32 characters>       signing in on a computer, from the code on its screen (2 Jan)
 *   alerts | alerts_12      the buyer's item alerts, or one of them (from an alert message)
 *   thing_p8K3fQ            something a person sells without a shop; sell: the person's own ones
 *   question_12             one question and its answers, for either side
 *   admin_t12 | admin_c12   a thing to check, an order problem to look at (staff alerts)
 *
 * `_` separates the parts; shop codes never contain it. Opening a link grants nothing by
 * itself: the server checks who the person is on every request.
 */
export type Entry =
  | { kind: "home" }
  | { kind: "shop"; code: string; post?: number }
  | { kind: "product"; code: string; productId: string; post?: number }
  | { kind: "order"; code: string; orderId: string }
  | {
      kind: "manage";
      code?: string;
      orderNumber?: number;
      page?:
        | "team"
        | "billing"
        | "verify"
        | "ads"
        | "requests"
        | "money"
        | "day"
        | "messages"
        | "page"
        | "channels"
        | "problems";
    }
  | { kind: "apply" }
  | {
      kind: "admin";
      requestId?: number;
      paymentId?: number;
      adId?: number;
      thingId?: number;
      problemId?: number;
    }
  | { kind: "thing"; thingId: string }
  | { kind: "sell" }
  | { kind: "question"; questionId: number }
  | { kind: "staffJoin"; token: string }
  | { kind: "join"; token: string }
  | { kind: "computer"; code: string }
  | { kind: "alerts"; alertId?: number }
  | { kind: "unknown" };

export const SHOP_CODE_RE = /^[a-z][a-z0-9-]{2,29}$/;

/** Codes no shop can take (plan section 3.1), plus anything starting with join, apply or deleted-. */
const RESERVED = new Set([
  "apply",
  "manage",
  "admin",
  "join",
  "help",
  "yenestore",
  "yene",
  "shop",
  "order",
  "orders",
  "cart",
  "p",
  "o",
  "start",
  "settings",
  "alerts",
  // Paths this server already answers, so they can't be short links (routes/short.ts).
  "health",
  "telegram",
  "about",
  "products",
  "shops",
  // Selling without a shop, and questions.
  "thing",
  "things",
  "sell",
  "question",
  "questions",
]);

export function isValidShopCode(code: string): boolean {
  return (
    SHOP_CODE_RE.test(code) &&
    !code.includes("--") &&
    !RESERVED.has(code) &&
    !code.startsWith("join") &&
    !code.startsWith("apply") &&
    // Shops Yene Store deleted are renamed deleted-<id> (27 Dec).
    !code.startsWith("deleted-")
  );
}

export function parseStartParam(raw: string | undefined): Entry {
  if (!raw) return { kind: "home" };
  if (raw === "apply") return { kind: "apply" };
  if (raw === "admin") return { kind: "admin" };
  if (raw === "manage") return { kind: "manage" };
  if (raw === "alerts") return { kind: "alerts" };
  if (raw === "sell") return { kind: "sell" };

  const parts = raw.split("_");
  if (parts[0] === "admin") {
    const staff = parts.length === 2 ? /^s([A-Za-z0-9-]{16})$/.exec(parts[1]!) : null;
    if (staff) return { kind: "staffJoin", token: staff[1]! };
    const m = parts.length === 2 ? /^r([1-9]\d{0,8})$/.exec(parts[1]!) : null;
    if (m) return { kind: "admin", requestId: Number(m[1]) };
    const p = parts.length === 2 ? /^p([1-9]\d{0,8})$/.exec(parts[1]!) : null;
    if (p) return { kind: "admin", paymentId: Number(p[1]) };
    const t = parts.length === 2 ? /^([tc])([1-9]\d{0,8})$/.exec(parts[1]!) : null;
    if (t) return { kind: "admin", [t[1] === "t" ? "thingId" : "problemId"]: Number(t[2]) };
    const a = parts.length === 2 ? /^a([1-9]\d{0,8})$/.exec(parts[1]!) : null;
    return a ? { kind: "admin", adId: Number(a[1]) } : { kind: "unknown" };
  }
  if (parts[0] === "alerts") {
    const m = parts.length === 2 ? /^([1-9]\d{0,8})$/.exec(parts[1]!) : null;
    return m ? { kind: "alerts", alertId: Number(m[1]) } : { kind: "unknown" };
  }
  // A shop that took the word before it was reserved keeps its own links ("thing", "thing_p…").
  if (parts[0] === "thing" && parts.length === 2 && /^[A-Za-z0-9]{6}$/.test(parts[1]!))
    return { kind: "thing", thingId: parts[1]! };
  if (parts[0] === "question" && parts.length === 2 && /^[1-9]\d{0,8}$/.test(parts[1]!))
    return { kind: "question", questionId: Number(parts[1]) };
  if (parts[0] === "pc") {
    return parts.length === 2 && /^[0-9a-f]{32}$/.test(parts[1]!)
      ? { kind: "computer", code: parts[1]! }
      : { kind: "unknown" };
  }
  if (parts[0] === "join") {
    return parts.length === 2 && /^[A-Za-z0-9-]{16}$/.test(parts[1]!)
      ? { kind: "join", token: parts[1]! }
      : { kind: "unknown" };
  }
  if (parts[0] === "manage") {
    const code = parts[1];
    if (!code || !SHOP_CODE_RE.test(code) || parts.length > 3) return { kind: "unknown" };
    if (parts.length === 2) return { kind: "manage", code };
    if (parts[2] === "team") return { kind: "manage", code, page: "team" };
    if (parts[2] === "billing") return { kind: "manage", code, page: "billing" };
    if (parts[2] === "verify") return { kind: "manage", code, page: "verify" };
    if (parts[2] === "ads") return { kind: "manage", code, page: "ads" };
    if (parts[2] === "requests") return { kind: "manage", code, page: "requests" };
    if (parts[2] === "money") return { kind: "manage", code, page: "money" };
    if (parts[2] === "page") return { kind: "manage", code, page: "page" };
    if (parts[2] === "channels") return { kind: "manage", code, page: "channels" };
    if (parts[2] === "day") return { kind: "manage", code, page: "day" };
    if (parts[2] === "problems") return { kind: "manage", code, page: "problems" };
    if (parts[2] === "messages") return { kind: "manage", code, page: "messages" };
    const m = /^o([1-9]\d{0,8})$/.exec(parts[2]!);
    return m ? { kind: "manage", code, orderNumber: Number(m[1]) } : { kind: "unknown" };
  }

  // A channel post's button (services/channels.ts) adds which post it was, at the end.
  const from = parts.length > 1 ? /^c([1-9]\d{0,8})$/.exec(parts[parts.length - 1]!) : null;
  const post = from ? { post: Number(from[1]) } : {};
  if (from) parts.pop();
  const [code, rest] = parts;
  // Old codes stay valid forever, so only the format is checked here, not the reserved list.
  if (!code || !SHOP_CODE_RE.test(code) || parts.length > 2) return { kind: "unknown" };
  if (rest === undefined) return { kind: "shop", code, ...post };
  const product = /^p([A-Za-z0-9]{6})$/.exec(rest);
  if (product) return { kind: "product", code, productId: product[1]!, ...post };
  const order = from ? null : /^o([A-Za-z0-9]{10})$/.exec(rest);
  if (order) return { kind: "order", code, orderId: order[1]! };
  return { kind: "unknown" };
}

/**
 * Short links, answered by this server (routes/short.ts), for what people share, copy, print or
 * read in a message: <base>/apply, <base>/<shop>, <base>/<shop>/<item>, and <base> for Yene Store.
 * Buttons inside Telegram keep the t.me links below, which open the app without a browser step.
 * A shop whose code is one of this server's own paths (made before it was reserved) keeps t.me.
 */
const ROUTE_TAKEN = new Set(["health", "telegram", "about", "thing"]);
export function shortHomeLink(base: string): string {
  return base;
}
export function shortShopLink(base: string, bot: string, code: string): string {
  return ROUTE_TAKEN.has(code) ? shopLink(bot, code) : `${base}/${code}`;
}
export function shortProductLink(base: string, bot: string, code: string, productPublicId: string): string {
  return ROUTE_TAKEN.has(code)
    ? productLink(bot, code, productPublicId)
    : `${base}/${code}/${productPublicId}`;
}

/** Yene Store itself: opens the app on the marketplace home (Telegram's "main Mini App" link). */
export function homeLink(bot: string): string {
  return `https://t.me/${bot}?startapp`;
}
export function shopLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=${code}`;
}
export function productLink(bot: string, code: string, productPublicId: string): string {
  return `https://t.me/${bot}?startapp=${code}_p${productPublicId}`;
}
export function orderLink(bot: string, code: string, orderPublicId: string): string {
  return `https://t.me/${bot}?startapp=${code}_o${orderPublicId}`;
}
export function manageLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}`;
}
export function manageChannelsLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_channels`;
}
/** The same shop or product link, saying which channel post it was tapped in. */
export function fromPost(link: string, postId: number): string {
  return `${link}_c${postId}`;
}
export function manageTeamLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_team`;
}
export function adminRequestLink(bot: string, requestId: number): string {
  return `https://t.me/${bot}?startapp=admin_r${requestId}`;
}
export function adminPaymentLink(bot: string, paymentId: number): string {
  return `https://t.me/${bot}?startapp=admin_p${paymentId}`;
}
export function manageBillingLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_billing`;
}
export function manageVerifyLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_verify`;
}
export function adminAdLink(bot: string, adId: number): string {
  return `https://t.me/${bot}?startapp=admin_a${adId}`;
}
export function manageAdsLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_ads`;
}
export function manageRequestsLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_requests`;
}
export function staffJoinLink(bot: string, token: string): string {
  return `https://t.me/${bot}?startapp=admin_s${token}`;
}
export function joinLink(bot: string, token: string): string {
  return `https://t.me/${bot}?startapp=join_${token}`;
}
export function manageOrderLink(bot: string, code: string, orderNumber: number): string {
  return `https://t.me/${bot}?startapp=manage_${code}_o${orderNumber}`;
}
export function alertsLink(bot: string, alertId?: number): string {
  return `https://t.me/${bot}?startapp=alerts${alertId ? `_${alertId}` : ""}`;
}
/** Something a person sells without a shop: its web page, and the app page behind it. */
export const shortThingLink = (base: string, publicId: string) => `${base}/thing/${publicId}`;
export function thingLink(bot: string, publicId: string): string {
  return `https://t.me/${bot}?startapp=thing_${publicId}`;
}
export function sellLink(bot: string): string {
  return `https://t.me/${bot}?startapp=sell`;
}
export function questionLink(bot: string, threadId: number): string {
  return `https://t.me/${bot}?startapp=question_${threadId}`;
}
export function manageProblemsLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=manage_${code}_problems`;
}
export function adminThingLink(bot: string, thingId: number): string {
  return `https://t.me/${bot}?startapp=admin_t${thingId}`;
}
export function adminProblemLink(bot: string, problemId: number): string {
  return `https://t.me/${bot}?startapp=admin_c${problemId}`;
}
export function computerLink(bot: string, code: string): string {
  return `https://t.me/${bot}?startapp=pc_${code}`;
}
