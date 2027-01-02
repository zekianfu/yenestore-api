/**
 * The website's search (1 Jan 2027, design-renders-2027-01-01-search/6-website.png): the results page
 * with its filters, and the suggestions under the box at the top of every page.
 *
 * Everything works without scripts: the box is a plain form and every filter is a link. One small
 * script of our own (FIND_JS, the only one the site runs) adds the suggestions while typing. They
 * come from the server as markup built here, where every value is escaped.
 */
import { createHash } from "node:crypto";
import type { findFilters, Found } from "../services/find";
import type { Suggestions } from "../services/find-suggest";
import { searchParam } from "./start-param";
import {
  avatar,
  button,
  escapeHtml as e,
  itemCard,
  itemsCount,
  layout,
  money,
  pageUrl,
  priceText,
  SEAL,
  telegramLink,
  type Hl,
  type Page,
  type PageCtx,
} from "./web-pages";

type FindFilters = Awaited<ReturnType<typeof findFilters>>;

const YES_NO = ["sale", "rated", "verified", "stock"] as const;
type YesNo = (typeof YES_NO)[number];

/** A search as its address says it. Prices in whole ETB. */
export interface WebLook extends Record<YesNo, boolean> {
  q: string;
  /** "colour:white", "size:42" … */
  tags: string[];
  min: number | null;
  max: number | null;
  sort: string | null;
  exact: boolean;
  page: number;
}
const birr = (v: string | undefined) => (v && /^\d{1,9}$/.test(v) ? Number(v) : null);

export function readLook(get: (name: string) => string | undefined): WebLook {
  const sort = get("sort");
  return {
    q: (get("q") ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    tags: (get("f") ?? "")
      .split(",")
      .filter((t) => /^[a-z]+:[^,]{1,60}$/.test(t))
      .slice(0, 30),
    min: birr(get("min")),
    max: birr(get("max")),
    sale: get("sale") === "1",
    rated: get("rated") === "1",
    verified: get("verified") === "1",
    stock: get("stock") === "1",
    sort: sort === "up" || sort === "down" || sort === "new" ? sort : null,
    exact: get("exact") === "1",
    page: /^[1-9]\d{0,2}$/.test(get("page") ?? "") ? Number(get("page")) : 1,
  };
}

/** Its address, always in the same order. */
export function findPath(look: WebLook, hl: Hl): string {
  const p = new URLSearchParams();
  if (look.q) p.set("q", look.q);
  if (look.tags.length) p.set("f", look.tags.join(","));
  if (look.min !== null) p.set("min", String(look.min));
  if (look.max !== null) p.set("max", String(look.max));
  for (const k of YES_NO) if (look[k]) p.set(k, "1");
  if (look.sort) p.set("sort", look.sort);
  if (look.exact && look.q) p.set("exact", "1");
  if (look.page > 1) p.set("page", String(look.page));
  if (hl === "am") p.set("hl", "am");
  const s = p.toString();
  return s ? `/search?${s}` : "/search";
}

const asksNothing = (l: WebLook) =>
  !l.q && !l.tags.length && l.min === null && l.max === null && !YES_NO.some((k) => l[k]) && l.sort !== "new";

type Chip = Found["chips"][number];

/** The search with this filter taken off, chosen or read from the words. */
function without(look: WebLook, c: Chip): WebLook {
  const next = { ...look, page: 1 };
  if (c.without !== undefined) return { ...next, q: c.without, exact: false };
  if (c.group === "price") return { ...next, min: null, max: null };
  if ((YES_NO as readonly string[]).includes(c.group)) return { ...next, [c.group]: false };
  return { ...next, tags: look.tags.filter((t) => t !== `${c.group}:${c.key}`) };
}

/** What was read from the words, as chosen filters, so they can be changed beside the results. */
function chosen(look: WebLook, r: Pick<Found, "rest" | "chips">): WebLook {
  const next: WebLook = { ...look, q: r.rest, tags: [...look.tags], page: 1 };
  for (const c of r.chips) {
    if (c.without === undefined || c.group === "cat") continue;
    if (c.group === "price") {
      next.min = c.min == null ? null : Math.round(c.min / 100);
      next.max = c.max == null ? null : Math.round(c.max / 100);
    } else if ((YES_NO as readonly string[]).includes(c.group)) next[c.group as YesNo] = true;
    else if (!next.tags.includes(`${c.group}:${c.key}`)) next.tags.push(`${c.group}:${c.key}`);
  }
  return next;
}

const W = {
  search: { en: "Search", am: "ፈልግ" },
  empty: { en: "What are you looking for?", am: "ምን ይፈልጋሉ?" },
  emptyLede: {
    en: "Write it as you would say it: white shoes under 5000, 2-bedroom in Bole, iPhone 13.",
    am: "እንደሚናገሩት ይጻፉት፦ ነጭ ጫማ ከ5000 በታች፣ ባለ 2 መኝታ ቦሌ፣ አይፎን 13።",
  },
  popular: { en: "Popular", am: "ተፈላጊ" },
  new: { en: "New items", am: "አዲስ ዕቃዎች" },
  arrives: { en: "Pay when it arrives.", am: "ሲደርስ ይክፈሉ።" },
  none: { en: "No shop has these today.", am: "ዛሬ ይህ ያለው ሱቅ የለም።" },
  tryOther: { en: "Try fewer words, or other words for the same thing.", am: "ቃላት ይቀንሱ ወይም በሌላ ቃል ይሞክሩ።" },
  tell: { en: "Tell me when one comes in", am: "ሲገባ ንገሩኝ" },
  inTelegram: { en: "See these in Telegram", am: "በቴሌግራም ይዩዋቸው" },
  sorts: {
    best: { en: "Best match", am: "የሚስማማው በቅድሚያ" },
    up: { en: "Lowest price first", am: "ዝቅተኛ ዋጋ በቅድሚያ" },
    down: { en: "Highest price first", am: "ከፍተኛ ዋጋ በቅድሚያ" },
    new: { en: "Newest first", am: "አዲስ በቅድሚያ" },
  },
  filters: { en: "Filters", am: "ማጣሪያ" },
  price: { en: "Price, ETB", am: "ዋጋ፣ ብር" },
  from: { en: "From", am: "ከ" },
  to: { en: "To", am: "እስከ" },
  ok: { en: "Show", am: "አሳይ" },
  sale: { en: "On sale", am: "በቅናሽ" },
  rated: { en: "4 stars and up", am: "4 ኮከብና ከዚያ በላይ" },
  verified: { en: "Verified shops", am: "የተረጋገጡ ሱቆች" },
  stock: { en: "In stock", am: "ያለ ዕቃ" },
  more: { en: "More", am: "ተጨማሪ" },
  seeAll: { en: "See all", am: "ሁሉንም ይዩ" },
  words: { en: "Words", am: "ቃላት" },
  category: { en: "Categories", am: "ዓይነቶች" },
  items: { en: "Items", am: "ዕቃዎች" },
  shops: { en: "Shops", am: "ሱቆች" },
  prev: { en: "Previous page", am: "ያለፈው ገጽ" },
  next: { en: "Next page", am: "ቀጣይ ገጽ" },
} as const;

const X = `<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;
const DOWN = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const TICK = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const LENS = `<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13ZM15.5 15.5 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;
const GRID = `<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>`;
const FILL = `<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M17 17 7.5 7.5M7.5 15V7.5H15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function chipText(c: Chip, hl: Hl): string {
  if (c.group !== "price") return c.label[hl];
  const say = (v: number) => money(v, hl);
  if (c.min != null && c.max != null) return `${say(c.min)} – ${say(c.max)}`;
  if (c.max != null) return hl === "am" ? `እስከ ${say(c.max)}` : `Up to ${say(c.max)}`;
  return c.min != null ? (hl === "am" ? `ከ${say(c.min)} ጀምሮ` : `From ${say(c.min)}`) : c.label[hl];
}

/** Filters that are long lists of names; the others are short words or dots, side by side. */
const LISTS = new Set(["cat", "brand", "area"]);
const FIRST = 5;

function filterColumn(ctx: PageCtx, look: WebLook, r: Found, f: FindFilters): string {
  const hl = ctx.hl;
  const base = chosen(look, r);
  const on = (tag: string) => base.tags.includes(tag);
  // Only for people: search engines are told not to follow the thousands of combinations.
  const link = (next: WebLook, cls: string, inner: string, here: boolean, label = "") =>
    `<a rel="nofollow" class="${cls}${here ? " y" : ""}"${here ? ' aria-current="true"' : ""}${label ? ` aria-label="${e(label)}"` : ""} href="${e(ctx.base + findPath(next, hl))}">${inner}</a>`;
  const toggled = (tag: string): WebLook => ({
    ...base,
    tags: on(tag) ? base.tags.filter((t) => t !== tag) : [...base.tags, tag],
  });
  const row = (next: WebLook, text: string, n: number, here: boolean) =>
    link(next, "fr", `<i>${here ? TICK : ""}</i>${e(text)}<em>${n.toLocaleString("en-US")}</em>`, here);

  const kept = (["q", "sort"] as const)
    .filter((k) => base[k])
    .map((k) => `<input type="hidden" name="${k}" value="${e(base[k]!)}">`)
    .concat(
      base.tags.length ? [`<input type="hidden" name="f" value="${e(base.tags.join(","))}">`] : [],
      YES_NO.filter((k) => base[k]).map((k) => `<input type="hidden" name="${k}" value="1">`),
      hl === "am" ? ['<input type="hidden" name="hl" value="am">'] : [],
    );
  const box = (name: "min" | "max", label: string, v: number | null, end: number) =>
    `<input name="${name}" inputmode="numeric" pattern="[0-9]*" maxlength="9" aria-label="${e(label)}" placeholder="${end}" value="${v ?? ""}">`;
  const parts: string[] = [];
  if (f.price && f.price.max > f.price.min)
    parts.push(
      `<h3>${e(W.price[hl])}</h3><form class="pr2" action="/search" method="get">${kept.join("")}${box("min", W.from[hl], base.min, Math.floor(f.price.min / 100))}${box("max", W.to[hl], base.max, Math.ceil(f.price.max / 100))}<button>${e(W.ok[hl])}</button></form>`,
    );
  for (const g of f.groups) {
    const head = `<h3>${e(g.label[hl])}</h3>`;
    if (g.key === "colour")
      parts.push(
        `${head}<div class="co">${g.values
          .map((v) => {
            const tag = `colour:${v.key}`;
            // The colour comes from our own list, never from a shop.
            const hex = /^#[0-9a-fA-F]{3,8}$/.test(v.hex ?? "") ? v.hex! : "#c7c7cc";
            return link(
              toggled(tag),
              "",
              `<span style="background:${hex}"></span>`,
              on(tag),
              `${v.label[hl]}, ${itemsCount(v.items, hl)}`,
            );
          })
          .join("")}</div>`,
      );
    else if (LISTS.has(g.key)) {
      const rows = g.values.map((v) => {
        const tag = `${g.key}:${v.key}`;
        return { here: on(tag), html: row(toggled(tag), v.label[hl], v.items, on(tag)) };
      });
      const first = rows.filter((x, i) => i < FIRST || x.here);
      const rest = rows.filter((x, i) => i >= FIRST && !x.here);
      parts.push(
        `${head}${first.map((x) => x.html).join("")}${
          rest.length
            ? `<details class="mr"><summary>${e(W.more[hl])} (${rest.length})</summary>${rest.map((x) => x.html).join("")}</details>`
            : ""
        }`,
      );
    } else
      parts.push(
        `${head}<div class="sz">${g.values
          .map((v) => {
            const tag = `${g.key}:${v.key}`;
            return link(
              toggled(tag),
              "",
              e(v.label[hl]),
              on(tag),
              `${v.label[hl]}, ${itemsCount(v.items, hl)}`,
            );
          })
          .join("")}</div>`,
      );
  }
  const flags = YES_NO.filter((k) => base[k] || f[k] > 0);
  if (flags.length)
    parts.push(flags.map((k) => row({ ...base, [k]: !base[k] }, W[k][hl], f[k], base[k])).join(""));
  return parts.map((x) => `<section>${x}</section>`).join("");
}

const upper = (s: string) => (/^i[a-z]/.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1));

/** The heading: what was asked without its price, so "White shoes." for "white shoes under 5000". */
function heading(r: Found, look: WebLook, hl: Hl): string {
  const cost = r.chips.find((c) => c.group === "price" && c.without !== undefined);
  const words = (cost?.without ?? r.q).trim() || r.q;
  const picked = r.chips
    .filter((c) => c.without === undefined && c.group !== "price")
    .map((c) => c.label[hl]);
  const text =
    words ||
    picked.join(", ") ||
    (look.sort === "new" ? W.new[hl] : r.chips.map((c) => chipText(c, hl)).join(", "));
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : upper(text);
}

const shopLine = (ctx: PageCtx, s: Found["shops"][number], cls: string) => {
  const line = [s.area ?? s.city, s.rating.average !== null ? `★ ${s.rating.average.toFixed(1)}` : ""];
  return `<a class="${cls}" href="${e(pageUrl(ctx, `/${s.code}`, ctx.hl))}">${avatar(s.name, s.logoUrl, 44)}<span><span class="name">${e(s.name)}${s.verified ? SEAL : ""}</span><small>${e(line.filter(Boolean).join(" · "))}</small></span></a>`;
};

/** /search?q=… Never listed by search engines: the kinds, shops and items themselves are. */
export function searchPage(
  ctx: PageCtx,
  look: WebLook,
  r: Found | null,
  f: FindFilters | null,
  popular: string[],
  image: string,
): Page {
  const hl = ctx.hl;
  const dot = hl === "am" ? "።" : ".";
  const at = (next: Partial<WebLook>) => e(ctx.base + findPath({ ...look, page: 1, ...next }, hl));
  const words = (list: string[]) =>
    list.length
      ? `<h2>${e(W.popular[hl])}</h2><nav class="chips">${list.map((x) => `<a rel="nofollow" class="chip" href="${e(ctx.base + findPath({ ...readLook(() => undefined), q: x }, hl))}">${e(x)}</a>`).join("")}</nav>`
      : "";
  const page = (title: string, body: string) =>
    layout({
      ctx,
      path: null,
      cls: "lp sp",
      q: look.q,
      title: `${title} | ${hl === "am" ? "የኔ ስቶር" : "Yene Store"}`,
      description: W.emptyLede[hl],
      image,
      noindex: true,
      data: [],
      body,
    });

  if (!r || asksNothing(look))
    return page(
      W.search[hl],
      `<h1 class="disp long">${e(W.empty[hl])}</h1><p class="lede">${e(W.emptyLede[hl])}</p>${words(popular)}`,
    );

  const title = heading(r, look, hl);
  const fixed = r.fixed
    ? `<p class="fixd">${hl === "am" ? `የሚታየው፦ <b>${e(r.fixed.to)}</b>። በምትኩ <a rel="nofollow" href="${at({ exact: true })}">${e(r.fixed.from)}</a> ፈልግ` : `Showing <b>${e(r.fixed.to)}</b>. Search for <a rel="nofollow" href="${at({ exact: true })}">${e(r.fixed.from)}</a> instead`}</p>`
    : "";
  const chips = r.total ? r.chips : r.chips.filter((c) => c.without === undefined);
  const sorts = (["best", "up", "down", "new"] as const)
    .map(
      (s) =>
        `<a rel="nofollow"${s === r.sort ? ' aria-current="true"' : ""} href="${at({ sort: s === "best" ? null : s })}">${e(W.sorts[s][hl])}</a>`,
    )
    .join("");
  const bar =
    r.total || chips.length
      ? `<div class="rt">${chips
          .map(
            (c) =>
              `<a rel="nofollow" href="${e(ctx.base + findPath(without(look, c), hl))}">${e(chipText(c, hl))}${X}</a>`,
          )
          .join(
            "",
          )}<details class="so"><summary>${e(W.sorts[r.sort][hl])}${DOWN}</summary><div>${sorts}</div></details></div>`
      : "";
  const card = (i: Found["items"][number]) =>
    itemCard(
      ctx,
      i.shop.code,
      { ...i, wasFrom: i.wasFrom ?? null, salePct: i.salePct ?? null },
      i.shop.name,
      i.ad !== null,
    );
  const grid = (items: Found["items"]) => `<div class="grid">${items.map(card).join("")}</div>`;
  const shops = r.shops.length
    ? `<div class="rs">${r.shops
        .slice(0, 3)
        .map((s) => shopLine(ctx, s, "shop"))
        .join("")}</div>`
    : "";
  const param = searchParam(r.q);
  const telegram = param
    ? `<div class="btns">${button(telegramLink(ctx.bot, param), r.total ? W.inTelegram[hl] : W.tell[hl], r.total ? "plain" : "primary")}</div>`
    : "";
  if (!r.total)
    return page(
      title,
      `<h1 class="disp long">${e(title)}${dot}</h1>${fixed}<p class="lede">${e(W.none[hl])}${r.near.length || r.shops.length ? "" : ` ${e(W.tryOther[hl])}`}</p>${bar}${shops}${telegram}${r.near
        .map((n) => {
          const all =
            n.shop || (n.q && n.total > n.items.length)
              ? `<a rel="nofollow" href="${e(
                  n.shop
                    ? pageUrl(ctx, `/${n.shop}`, hl)
                    : ctx.base +
                        findPath(
                          {
                            ...look,
                            q: n.q,
                            exact: false,
                            sort: null,
                            page: 1,
                            tags: look.tags.filter((t) => !n.drop.includes(t.slice(0, t.indexOf(":")))),
                            ...(n.drop.includes("price") ? { min: null, max: null } : {}),
                            ...Object.fromEntries(
                              YES_NO.filter((k) => n.drop.includes(k)).map((k) => [k, false]),
                            ),
                          },
                          hl,
                        ),
                )}">${e(W.seeAll[hl])} ${n.total.toLocaleString("en-US")}</a>`
              : "";
          return `<div class="nh"><h2>${e(n.title[hl])}</h2>${all}</div>${grid(n.items)}`;
        })
        .join("")}${r.near.length ? "" : words(popular)}`,
    );
  const column = f ? filterColumn(ctx, look, r, f) : "";
  const to = (n: number, text: string) =>
    `<a rel="nofollow" class="btn plain" href="${at({ page: n })}">${e(text)}</a>`;
  return page(
    title,
    `<h1 class="disp${title.length > 14 ? " long" : ""}">${e(title)}${dot}</h1>
<p class="lede">${e(`${itemsCount(r.total, hl)}${dot} ${W.arrives[hl]}`)}</p>${fixed}${look.page === 1 ? shops : ""}${bar}
<div class="res">${column ? `<input type="checkbox" id="fo"><label for="fo">${e(W.filters[hl])}${DOWN}</label><aside class="fl">${column}</aside>` : ""}<div>${grid(r.items)}${
      look.page > 1 || r.next
        ? `<nav class="pages">${look.page > 1 ? to(look.page - 1, W.prev[hl]) : ""}${r.next ? to(r.next, W.next[hl]) : ""}</nav>`
        : ""
    }${telegram}</div></div>`,
  );
}

// ── Suggestions ──────────────────────────────────────────────

/** The panel under the box: words and the category on the left, items and shops on the right. */
export function suggestPanel(ctx: PageCtx, typed: string, s: Suggestions | null, popular: string[]): string {
  const hl = ctx.hl;
  const none = readLook(() => undefined);
  const q = typed.toLowerCase().replace(/\s+/g, " ").trim();
  const bold = (x: string) =>
    q && x.toLowerCase().startsWith(q) ? `<b>${e(x.slice(0, q.length))}</b>${e(x.slice(q.length))}` : e(x);
  const word = (x: string) =>
    `<div class="w"><a href="${e(ctx.base + findPath({ ...none, q: x }, hl))}">${LENS}<span>${bold(x)}</span></a><button type="button" tabindex="-1" data-q="${e(x)}" aria-label="${e(x)}">${FILL}</button></div>`;
  const head = (x: string) => `<h4>${e(x)}</h4>`;
  const words = s ? (s.words.length ? s.words : q ? [typed.trim()] : []) : popular;
  const left: string[] = [];
  if (words.length) left.push(head(s ? W.words[hl] : W.popular[hl]), ...words.map(word));
  const c = s?.category;
  if (c)
    left.push(
      head(W.category[hl]),
      `<a href="${e(ctx.base + findPath({ ...none, q: c.words ?? "", tags: [`cat:${c.key}`] }, hl))}">${GRID}<span>${
        c.words
          ? `${bold(c.words)}${hl === "am" ? `፣ ${e(c.label.am)}` : `, in ${e(c.label.en)}`}`
          : e(c.label[hl])
      }</span><em>${c.items.toLocaleString("en-US")}</em></a>`,
    );
  const right: string[] = [];
  if (s?.items.length)
    right.push(
      head(W.items[hl]),
      ...s.items.map(
        (i) =>
          `<a class="p" href="${e(pageUrl(ctx, `/${i.shop.code}/${i.publicId}`, hl))}">${i.photo ? `<img src="${e(i.photo)}" alt="">` : '<span class="np"></span>'}<span>${e(i.name)}<small>${e(`${priceText(i.priceFrom, i.priceTo, i.priceUnit, hl)} · ${i.shop.name}`)}</small></span></a>`,
      ),
    );
  if (s?.shops.length) right.push(head(W.shops[hl]), ...s.shops.map((x) => shopLine(ctx, x, "p")));
  if (!left.length && !right.length) return "";
  return `<div>${left.join("")}</div>${right.length ? `<div>${right.join("")}</div>` : ""}`;
}

/** The site's one script: suggestions under the box. Without it the box still searches. */
export const FIND_JS = `(()=>{
const box=document.querySelector(".q"),input=box&&box.querySelector("input"),panel=box&&box.querySelector(".pn");
if(!box||!input||!panel||!window.fetch)return;
const close=box.querySelector(".cl"),seen=new Map();let timer=0,ask=null,asked=null;
const open=(on)=>{box.classList.toggle("on",on);panel.hidden=!on||!panel.childElementCount;document.documentElement.classList.toggle("qo",on);input.setAttribute("aria-expanded",String(!panel.hidden))};
const show=(html)=>{panel.innerHTML=html;if(box.classList.contains("on"))open(true)};
const load=()=>{const q=input.value.trim();if(q===asked)return;asked=q;if(ask)ask.abort();
 if(seen.has(q))return show(seen.get(q));
 const a=ask=new AbortController(),u=new URL(box.dataset.from,location.href);u.searchParams.set("q",q);
 fetch(u,{signal:a.signal}).then(r=>r.ok?r.text():"").then(html=>{if(html)seen.set(q,html);if(asked===q)show(html)}).catch(()=>{if(asked===q)asked=null})};
const soon=()=>{clearTimeout(timer);timer=setTimeout(load,140)};
input.addEventListener("focus",()=>{open(true);load()});
input.addEventListener("input",()=>{open(true);soon()});
panel.addEventListener("click",e=>{const b=e.target.closest("button[data-q]");if(!b)return;input.value=b.dataset.q;input.focus();load()});
const links=()=>[...panel.querySelectorAll("a")];
box.addEventListener("keydown",e=>{
 if(e.key==="Escape"){open(false);input.blur();return}
 if(e.key!=="ArrowDown"&&e.key!=="ArrowUp")return;
 const all=links();if(panel.hidden||!all.length)return;e.preventDefault();
 const i=all.indexOf(document.activeElement)+(e.key==="ArrowDown"?1:-1);
 if(i<0)input.focus();else if(i<all.length)all[i].focus()});
if(close)close.addEventListener("click",()=>{open(false);input.blur()});
document.addEventListener("pointerdown",e=>{if(box.classList.contains("on")&&!box.contains(e.target))open(false)});
box.addEventListener("focusout",e=>{if(e.relatedTarget&&!box.contains(e.relatedTarget))open(false)});
window.addEventListener("pageshow",()=>open(false));
})();
`;
export const FIND_JS_TAG = createHash("sha256").update(FIND_JS).digest("hex").slice(0, 10);
