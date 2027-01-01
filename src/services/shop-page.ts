/**
 * The shop's own front page (owner-cms, picture 3): parts the owner puts in order (a top line,
 * banners, collections, new arrivals, best sellers, questions, about), and ready-made holiday
 * looks. Everything is kept as one draft; buyers see only what was last published.
 *
 * - A banner with dates shows only then, and while it shows the banners without dates step aside,
 *   so the usual one comes back by itself. A holiday look works the same way, and also changes the
 *   shop's colour until it ends.
 * - A part that is on but empty is simply not shown to buyers.
 */
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLog, products, shopPages } from "../db/schema";
import { inShop, type ShopId } from "../db/scope";
import { ApiError } from "../lib/errors";
import { planAllowsTools } from "./billing";
import { listProducts } from "./catalogue";
import { keyBelongsTo, mediaUrl, objectExists } from "./storage";

export type Opens =
  { to: "part"; id: string } | { to: "product"; id: string } | { to: "category"; id: number } | null;

interface Base {
  id: string;
  on: boolean;
}
interface BannerWords {
  photo: string | null;
  title: string;
  sub: string;
  opens: Opens;
}
export type Part =
  | (Base & { kind: "line"; text: string })
  | (Base & { kind: "banner"; from: string | null; until: string | null } & BannerWords)
  | (Base & { kind: "collection"; title: string; items: string[] })
  | (Base & { kind: "new" })
  | (Base & { kind: "best" })
  | (Base & { kind: "faq"; items: { q: string; a: string }[] })
  | (Base & { kind: "about"; text: string; photo: string | null });

export const LOOKS = { genna: "#D70015", timket: "#1E7B34", fasika: "#C2410C" } as const;
export type LookKey = keyof typeof LOOKS;
export const LOOK_KEYS = Object.keys(LOOKS) as LookKey[];
export type Look = BannerWords & { from: string; until: string };

export interface PageDoc {
  parts: Part[];
  looks: Partial<Record<LookKey, Look>>;
}

/** How many of each part a page may hold. */
const MOST: Record<Part["kind"], number> = {
  line: 1,
  banner: 4,
  collection: 6,
  new: 1,
  best: 1,
  faq: 1,
  about: 1,
};
/** Items shown on the page itself; "See all" opens the rest. */
const ON_PAGE = 4;
const IN_LIST = 24;

/** What a shop starts with: every part there to switch on, nothing shown yet. */
export const startingPage = (): PageDoc => ({
  parts: [
    { id: "line", kind: "line", on: false, text: "" },
    {
      id: "banner",
      kind: "banner",
      on: false,
      photo: null,
      title: "",
      sub: "",
      opens: null,
      from: null,
      until: null,
    },
    { id: "new", kind: "new", on: false },
    { id: "best", kind: "best", on: false },
    { id: "faq", kind: "faq", on: false, items: [] },
    { id: "about", kind: "about", on: false, text: "", photo: null },
  ],
  looks: {},
});

const photosOf = (d: PageDoc) =>
  [
    ...d.parts.map((p) => (p.kind === "banner" || p.kind === "about" ? p.photo : null)),
    ...Object.values(d.looks).map((l) => l.photo),
  ].filter((k): k is string => k !== null);

const line = (s: string) => s.trim().replace(/\s+/g, " ");
const words = (s: string) =>
  s
    .trim()
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");

/** The page as it will be kept: tidy words, no half-open dates, only this shop's own items. */
async function tidy(shopId: ShopId, doc: PageDoc): Promise<PageDoc> {
  const bad = (message: string) => new ApiError(422, "validation_failed", message);
  const ids = new Set(doc.parts.map((p) => p.id));
  if (ids.size !== doc.parts.length)
    throw new ApiError(422, "validation_failed", "Please reload the page and try again.");
  for (const kind of Object.keys(MOST) as Part["kind"][])
    if (doc.parts.filter((p) => p.kind === kind).length > MOST[kind])
      throw new ApiError(422, "validation_failed", "There is no room for another part of this kind.");
  const dates = (from: string | null, until: string | null) => {
    if (from && until && new Date(from) >= new Date(until)) throw bad("It must end after it starts.");
  };
  const wanted = doc.parts.flatMap((p) => (p.kind === "collection" ? p.items : []));
  const mine = wanted.length
    ? await db
        .select({ id: products.publicId })
        .from(products)
        .where(
          inShop(
            products.shopId,
            shopId,
            inArray(products.publicId, [...new Set(wanted)]),
            isNull(products.deletedAt),
          ),
        )
    : [];
  const own = new Set(mine.map((p) => p.id));
  const parts = doc.parts.map((p): Part => {
    if (p.kind === "line") return { ...p, text: line(p.text) };
    if (p.kind === "banner") {
      dates(p.from, p.until);
      return { ...p, title: line(p.title), sub: line(p.sub) };
    }
    if (p.kind === "collection")
      return { ...p, title: line(p.title), items: [...new Set(p.items)].filter((i) => own.has(i)) };
    if (p.kind === "faq")
      return { ...p, items: p.items.map((i) => ({ q: line(i.q), a: words(i.a) })).filter((i) => i.q || i.a) };
    if (p.kind === "about") return { ...p, text: words(p.text) };
    return p;
  });
  const looks: PageDoc["looks"] = {};
  for (const k of LOOK_KEYS) {
    const l = doc.looks[k];
    if (!l) continue;
    dates(l.from, l.until);
    looks[k] = { ...l, title: line(l.title), sub: line(l.sub) };
  }
  return { parts, looks };
}

async function stored(shopId: ShopId) {
  const [row] = await db.select().from(shopPages).where(eq(shopPages.shopId, shopId));
  return row ?? null;
}

/** The editor's page: the draft, whether it differs from what buyers see, and how it will look. */
export async function pageEditor(shopId: ShopId, shopType: string) {
  const row = await stored(shopId);
  const draft = row?.draft ?? startingPage();
  const tools = await planAllowsTools(shopId);
  return {
    ...draft,
    version: row?.version ?? 0,
    changed: row !== null && !isDeepStrictEqual(row.draft, row.live ?? startingPage()),
    published: row?.live != null,
    /** Holiday looks and discount codes come with the shop's plan. */
    tools,
    photos: Object.fromEntries(photosOf(draft).map((k) => [k, mediaUrl(k)])),
    front: await front(shopId, shopType, draft, tools),
  };
}

const moved = () => new ApiError(409, "conflict", "Someone else changed this page. Reload to see it.");

export async function savePage(
  shopId: ShopId,
  shopType: string,
  actorId: number,
  version: number,
  input: PageDoc,
) {
  const [before, doc, tools] = await Promise.all([
    stored(shopId),
    tidy(shopId, input),
    planAllowsTools(shopId),
  ]);
  if ((before?.version ?? 0) !== version) throw moved();
  const was = before?.draft ?? startingPage();
  if (!tools && LOOK_KEYS.some((k) => doc.looks[k] && !isDeepStrictEqual(doc.looks[k], was.looks[k])))
    throw new ApiError(409, "plan_limit", "Holiday looks come with a bigger plan.");
  const known = new Set([...photosOf(was), ...(before?.live ? photosOf(before.live) : [])]);
  for (const key of new Set(photosOf(doc))) {
    if (known.has(key)) continue;
    if (!keyBelongsTo(key, shopId, "page") || !(await objectExists(key)))
      throw new ApiError(422, "validation_failed", "The photo didn't finish uploading. Try again.");
  }
  // The version is checked again in the same statement, so of two saves at once only one is kept.
  const [saved] = await db
    .insert(shopPages)
    .values({ shopId, draft: doc, version: 1, updatedBy: actorId })
    .onConflictDoUpdate({
      target: shopPages.shopId,
      set: {
        draft: doc,
        version: sql`${shopPages.version} + 1`,
        updatedBy: actorId,
        updatedAt: sql`now()`,
      },
      setWhere: eq(shopPages.version, version),
    })
    .returning({ version: shopPages.version });
  if (!saved) throw moved();
  return pageEditor(shopId, shopType);
}

/** Buyers see the draft from now on. */
export async function publishPage(shopId: ShopId, shopType: string, actorId: number, version: number) {
  await db.transaction(async (tx) => {
    const done = await tx
      .update(shopPages)
      .set({
        live: sql`${shopPages.draft}`,
        version: sql`${shopPages.version} + 1`,
        publishedAt: sql`now()`,
        updatedBy: actorId,
        updatedAt: sql`now()`,
      })
      .where(and(eq(shopPages.shopId, shopId), eq(shopPages.version, version)))
      .returning({ id: shopPages.shopId });
    if (!done.length) throw moved();
    await tx.insert(auditLog).values({ shopId, actorUserId: actorId, action: "shop.page", data: {} });
  });
  return pageEditor(shopId, shopType);
}

/** Throws the draft away: back to what buyers see. */
export async function resetPage(shopId: ShopId, shopType: string, actorId: number, version: number) {
  const done = await db
    .update(shopPages)
    .set({
      draft: sql`coalesce(${shopPages.live}, ${JSON.stringify(startingPage())}::jsonb)`,
      version: sql`${shopPages.version} + 1`,
      updatedBy: actorId,
      updatedAt: sql`now()`,
    })
    .where(and(eq(shopPages.shopId, shopId), eq(shopPages.version, version)))
    .returning({ id: shopPages.shopId });
  if (!done.length) throw moved();
  return pageEditor(shopId, shopType);
}

// ── What buyers see ─────────────────────────────────────────

/** The shop's best sellers of the last 90 days, orders and shop sales together, most sold first. */
async function bestSellers(shopId: ShopId): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    select p.public_id as id from (
      select i.variant_id, i.qty from orders o
        join order_items i on i.shop_id = o.shop_id and i.order_id = o.id
        where o.shop_id = ${shopId} and o.status = 'delivered' and o.delivered_at > now() - interval '90 days'
      union all
      select i.variant_id, i.qty from shop_sales s
        join shop_sale_items i on i.shop_id = s.shop_id and i.sale_id = s.id
        where s.shop_id = ${shopId} and s.voided_at is null and s.created_at > now() - interval '90 days'
    ) sold
    join variants v on v.shop_id = ${shopId} and v.id = sold.variant_id
    join products p on p.shop_id = v.shop_id and p.id = v.product_id and p.status = 'active'
    group by p.id order by sum(sold.qty) desc, p.id desc limit ${IN_LIST}`);
  return rows.map((r) => r.id);
}

type ItemsPart = Extract<Part, { kind: "collection" | "new" | "best" }>;
const isItems = (p: Part): p is ItemsPart => p.kind === "collection" || p.kind === "new" || p.kind === "best";

async function itemsOf(shopId: ShopId, shopType: string, p: ItemsPart, limit: number) {
  if (p.kind === "new") return (await listProducts(shopId, { newest: true, limit, shopType })).items;
  const ids = p.kind === "collection" ? p.items : await bestSellers(shopId);
  if (ids.length === 0) return [];
  const { items } = await listProducts(shopId, { publicIds: ids, limit: IN_LIST, shopType });
  // Best sellers that are sold out leave no empty promise; a collection is the owner's own choice.
  return (p.kind === "best" ? items.filter((i) => i.inStock) : items).slice(0, limit);
}

const running = (from: string | null, until: string | null, now: number) =>
  (!from || now >= new Date(from).getTime()) && (!until || now < new Date(until).getTime());

/** The holiday look running now (null: none, or the shop's plan doesn't have them). */
function lookNow(doc: PageDoc, tools: boolean, now: number) {
  if (!tools) return null;
  const key = LOOK_KEYS.find((k) => doc.looks[k] && running(doc.looks[k].from, doc.looks[k].until, now));
  return key ? { key, colour: LOOKS[key], ...doc.looks[key]! } : null;
}

type Card = Awaited<ReturnType<typeof listProducts>>["items"][number];
/** A part as buyers get it, photos as addresses and lists filled in. */
export type ShownPart =
  | { id: string; kind: "line"; text: string }
  | { id: string; kind: "banner"; photo: string | null; title: string; sub: string; opens: Opens }
  | { id: string; kind: "collection" | "new" | "best"; title: string; items: Card[]; more: boolean }
  | { id: string; kind: "faq"; items: { q: string; a: string }[] }
  | { id: string; kind: "about"; text: string; photo: string | null };

async function front(shopId: ShopId, shopType: string, doc: PageDoc, tools: boolean, now = Date.now()) {
  const look = lookNow(doc, tools, now);
  const lists = new Map(
    await Promise.all(
      doc.parts
        .filter(isItems)
        .map(async (p) => [p.id, await itemsOf(shopId, shopType, p, IN_LIST)] as const),
    ),
  );
  const opens = (o: Opens) => (o?.to === "part" && !lists.get(o.id)?.length ? null : o);
  const shown = (b: BannerWords, id: string) => ({
    id,
    kind: "banner" as const,
    photo: mediaUrl(b.photo),
    title: b.title,
    sub: b.sub,
    opens: opens(b.opens),
  });
  const banners = doc.parts.filter((p) => p.kind === "banner" && p.on && running(p.from, p.until, now));
  const dated = banners.some((p) => p.kind === "banner" && (p.from || p.until));
  const firstBanner = doc.parts.find((p) => p.kind === "banner")?.id;

  const parts = doc.parts.flatMap((p): ShownPart[] => {
    // The look's banner takes the place of the shop's own, even when those are off.
    if (p.kind === "banner") {
      if (look)
        return p.id === firstBanner && (look.photo || look.title) ? [shown(look, `look-${look.key}`)] : [];
      if (!banners.includes(p) || (dated && !p.from && !p.until) || (!p.photo && !p.title)) return [];
      return [shown(p, p.id)];
    }
    if (!p.on) return [];
    if (p.kind === "line") return p.text ? [{ id: p.id, kind: p.kind, text: p.text }] : [];
    if (p.kind === "faq") {
      const items = p.items.filter((i) => i.q && i.a);
      return items.length ? [{ id: p.id, kind: p.kind, items }] : [];
    }
    if (p.kind === "about")
      return p.text || p.photo ? [{ id: p.id, kind: p.kind, text: p.text, photo: mediaUrl(p.photo) }] : [];
    const items = lists.get(p.id)!;
    if (!items.length) return [];
    return [
      {
        id: p.id,
        kind: p.kind,
        title: p.kind === "collection" ? p.title : "",
        items: items.slice(0, ON_PAGE),
        more: items.length > ON_PAGE,
      },
    ];
  });
  // No banner part left to stand in for: the look's goes on top.
  if (look && !firstBanner && (look.photo || look.title)) parts.unshift(shown(look, `look-${look.key}`));
  return { accent: look?.colour ?? null, parts };
}

/** The published page for buyers, or null when the shop never published one. */
export async function shopFront(shopId: ShopId, shopType: string) {
  const row = await stored(shopId);
  if (!row?.live) return null;
  return front(shopId, shopType, row.live, await planAllowsTools(shopId));
}

/** "See all" of one list on the published page; editors may also ask for the draft's. */
export async function frontItems(shopId: ShopId, shopType: string, partId: string, draft = false) {
  const row = await stored(shopId);
  const doc = draft ? row?.draft : row?.live;
  const p = doc?.parts.find((x) => x.id === partId);
  if (!p || !isItems(p)) throw new ApiError(404, "not_found", "Not found.");
  return {
    kind: p.kind,
    title: p.kind === "collection" ? p.title : "",
    items: await itemsOf(shopId, shopType, p, IN_LIST),
  };
}
