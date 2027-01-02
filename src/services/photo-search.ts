/**
 * Search with a photo (2 Jan 2027, design-renders-2027-01-01-search/3-telegram.png): items whose
 * first photo looks like the one a buyer took. Behind the switch "photo_search", off at first.
 *
 * A buyer's photo is turned into numbers and dropped: it is never stored, and the numbers go back to
 * the app, which sends them again for the next page or another filter. The same search then does the
 * rest (find.ts), so only open shops and items for sale can appear.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import sharp from "sharp";
import { db, type Tx } from "../db";
import { productLooks, productSearch, shops } from "../db/schema";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { sharedRateLimit } from "../lib/rate-limit";
import { NUMBERS, SIDE } from "../photo/words";
import { askModel, modelLife, modelReady, startModel, stopModel } from "./photo-model";
import { fetchPublicImage } from "./storage";
import { isOn, requireOn } from "./switches";

const MAX_PIXELS = 24_000_000;
/** What a buyer sends: the app 320 × 320, the bot at most 1600 × 1600 (bot/photo.ts). */
const MAX_SENT = 1600 * 1600;
/** From here two photos show the same kind of thing (1 is the same photo); below, they don't. */
const LEAST_ALIKE = 0.3;
/** Next to something very alike, what is far less alike only distracts. */
const SHARE_OF_BEST = 0.5;
const MOST = 200;
/** Asked for before those that can't be shown now are taken out. */
const MOST_ASKED = 1000;

const busy = () =>
  new ApiError(503, "feature_off", "Photo search can't answer right now. Please try again in a minute.");
/** The process runs and knows the shops' photos. Before that it would say "nothing looks like it". */
const ready = () => modelReady() && knows === modelLife();
export const photoSearchOn = async () =>
  ready() && (await isOn("photo_search")) && (await isOn("marketplace"));

/** The middle of the picture in the size the model looks at, or null when it isn't a photo. */
export async function forModel(bytes: Buffer, limitInputPixels = MAX_PIXELS): Promise<Buffer | null> {
  try {
    const { format } = await sharp(bytes, { limitInputPixels }).metadata();
    if (format !== "jpeg" && format !== "png" && format !== "webp") return null;
    return await sharp(bytes, { limitInputPixels })
      .rotate()
      .resize(SIDE, SIDE, { fit: "cover" })
      .flatten({ background: "#fff" })
      .toColourspace("srgb")
      .raw()
      .toBuffer();
  } catch {
    return null;
  }
}

async function numbersOf(bytes: Buffer, pixels = MAX_PIXELS): Promise<Buffer | null | "busy"> {
  const rgb = await forModel(bytes, pixels);
  if (!rgb || rgb.length !== SIDE * SIDE * 3) return null;
  const a = await askModel({ do: "read", rgb });
  return a?.numbers ? Buffer.from(a.numbers) : "busy";
}

// ── A buyer's photo ──────────────────────────────────────────

/**
 * A person's share, in the app and in the chat with the bot together. Asked before their photo is
 * fetched or opened, which is most of the work.
 */
export async function countLook(userId: number): Promise<void> {
  await requireOn("marketplace");
  await requireOn("photo_search");
  if (!ready()) throw busy();
  const soon = await sharedRateLimit(`photo-find:${userId}`, { limit: 20, windowMs: 10 * 60_000 });
  const day =
    soon.ok &&
    (await sharedRateLimit(`photo-find-day:${userId}`, { limit: 100, windowMs: 24 * 60 * 60_000 }));
  if (!day || !day.ok)
    throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait a little.");
}

/** The numbers of a photo, as text for an address, and the category it seems to be of. */
export async function lookOf(photo: Buffer): Promise<{ v: string; category: string | null }> {
  const numbers = await numbersOf(photo, MAX_SENT);
  if (numbers === "busy") throw busy();
  if (!numbers)
    throw new ApiError(422, "validation_failed", "This photo can't be read. Please try another one.");
  const v = numbers.toString("base64url");
  return { v, category: await kindOf(await alikeIds(v)) };
}

/** Its category, when most of what looks like it is in one. */
async function kindOf(ids: readonly number[]): Promise<string | null> {
  const first = ids.slice(0, 8);
  if (first.length === 0) return null;
  const rows = await db
    .select({ id: productSearch.productId, category: productSearch.category })
    .from(productSearch)
    .where(inArray(productSearch.productId, first));
  const votes = new Map<string, number>();
  let all = 0;
  for (const r of rows) {
    // The most alike counts the most.
    const weight = 1 / (1 + first.indexOf(r.id));
    all += weight;
    votes.set(r.category, (votes.get(r.category) ?? 0) + weight);
  }
  const [best] = [...votes].sort((a, b) => b[1] - a[1]);
  return best && best[0] !== "other" && best[1] >= all * 0.6 ? best[0] : null;
}

export const LOOK_RE = new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((NUMBERS * 4) / 3)}}$`);

/** Answers of the last minutes, so the next page continues the same list. */
const answered = new Map<string, { at: number; life: number; ids: number[] }>();
const KEEP_MS = 10 * 60_000;

/** Products whose photo looks like these numbers, the most alike first. */
export async function alikeIds(v: string): Promise<number[]> {
  await requireOn("photo_search");
  if (!ready()) throw busy();
  const life = modelLife();
  const old = answered.get(v);
  if (old && old.life === life && Date.now() - old.at < KEEP_MS) return old.ids;
  const a = await askModel({
    do: "near",
    numbers: new Int8Array(Buffer.from(v, "base64url")),
    least: LEAST_ALIKE,
    most: MOST_ASKED,
  });
  if (!a?.found) throw busy();
  // A closed shop's item must not decide how alike the others have to be.
  const shown = new Set(
    a.found.length
      ? (
          await db
            .select({ id: productSearch.productId })
            .from(productSearch)
            .innerJoin(shops, eq(shops.id, productSearch.shopId))
            .where(
              and(
                eq(shops.status, "open"),
                inArray(
                  productSearch.productId,
                  a.found.map((f) => f.id),
                ),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const found = a.found.filter((f) => shown.has(f.id));
  const best = found[0]?.alike ?? 0;
  const ids = found
    .filter((f) => f.alike >= best * SHARE_OF_BEST)
    .slice(0, MOST)
    .map((f) => f.id);
  answered.delete(v);
  // "Nothing" isn't kept: the next item put on sale may be just it.
  if (ids.length) answered.set(v, { at: Date.now(), life, ids });
  for (const k of answered.keys()) {
    if (answered.size <= 50) break;
    answered.delete(k);
  }
  return ids;
}

// ── The shops' photos ────────────────────────────────────────

/** Photos read in one round: about half a second of one processor each, when nobody else needs it. */
const PER_ROUND = 10;
const PER_PAGE = 1000;
/** What the process knows already, by the database's clock, and the life it was told in. */
let told = { life: 0, at: "epoch", id: 0 };
/** How often the storage failed on a photo since it last worked. */
const failed = new Map<string, number>();
const MAX_FAILS = 3;
/** The life in which it was told everything there was, with few photos still to read. */
let knows = 0;

/** Shown items whose first photo was not read yet, or is another one now. */
const unread = () =>
  db.execute<{ id: number; shop: number; photo: string }>(sql`
    select ps.product_id as id, ps.shop_id as shop, ph.url as photo
    from product_search ps
    join lateral (select url from product_photos x where x.product_id = ps.product_id order by x.sort limit 1) ph on true
    left join product_looks l on l.product_id = ps.product_id
    where l.product_id is null or l.photo <> ph.url
      or (l.numbers is null and l.updated_at < now() - interval '1 day')
    order by ps.product_id desc limit ${PER_ROUND}`);

async function keep(p: { id: number; shop: number; photo: string }, numbers: Buffer | null) {
  await db.execute(sql`
    insert into product_looks (product_id, shop_id, photo, numbers)
    select p.id, p.shop_id, ${p.photo}, ${numbers}::bytea from products p where p.id = ${p.id} and p.shop_id = ${p.shop}
    on conflict (product_id) do update
      set photo = excluded.photo, numbers = excluded.numbers, updated_at = now()`);
}

/** Tells the process what it doesn't know yet, also what another copy read. True once it knows all. */
async function tellNews(stop: () => boolean): Promise<boolean> {
  if (told.life !== modelLife()) told = { life: modelLife(), at: "epoch", id: 0 };
  // A row can become visible a moment after a later one: each round looks back a little.
  let from = sql`${told.at}::timestamptz - interval '30 seconds'`;
  let id = 0;
  while (!stop()) {
    const rows = await db.execute<{ id: number; at: string; numbers: Buffer }>(sql`
      select product_id as id, updated_at::text as at, numbers from product_looks
      where (updated_at, product_id) > (${from}, ${id}) and numbers is not null
      order by updated_at, product_id limit ${PER_PAGE}`);
    if (rows.length === 0) return true;
    const a = await askModel({
      do: "add",
      photos: rows.filter((r) => r.numbers.length === NUMBERS).map((r) => [r.id, new Int8Array(r.numbers)]),
    });
    if (!a) return false;
    const last = rows[rows.length - 1]!;
    told = { ...told, at: last.at, id: last.id };
    if (rows.length < PER_PAGE) return true;
    from = sql`${last.at}::timestamptz`;
    id = last.id;
  }
  return false;
}

/** One round: starts or stops the process as the switch says, and reads some photos. */
export async function photoSweep(
  stop: () => boolean = () => false,
  read: (key: string) => Promise<Buffer | null> = fetchPublicImage,
): Promise<number> {
  if (!(await isOn("photo_search"))) {
    stopModel();
    return 0;
  }
  // The first start fetches the model's file: nothing waits for it.
  if (!modelReady()) {
    void startModel();
    return 0;
  }
  // First what was read before: after a restart that is nearly everything, and takes a moment.
  if (!(await tellNews(stop))) return 0;
  let done = 0;
  let inARow = 0;
  let missed = false;
  let stuck = 0;
  const some = await unread();
  for (const p of some) {
    if (stop()) break;
    let bytes: Buffer | null;
    try {
      bytes = await read(p.photo);
    } catch (err) {
      // None of these is "not a photo": they are next again. Only one that fails time after time while
      // the others can be read is left for a day, so it doesn't hold up the rest.
      const times = (failed.get(p.photo) ?? 0) + 1;
      failed.set(p.photo, times);
      log.warn("photo of a shop not read", { times, err });
      if (times >= MAX_FAILS) {
        stuck++;
        if (done > 0 || some.length === 1) await keep(p, null);
        continue;
      }
      missed = true;
      if (++inARow >= MAX_FAILS) break;
      continue;
    }
    inARow = 0;
    failed.delete(p.photo);
    const numbers = bytes ? await numbersOf(bytes) : null;
    // Busy or just gone: the same photo is next again.
    if (numbers === "busy") break;
    await keep(p, numbers);
    done++;
  }
  if (done === 0 && stuck < some.length) return 0;
  if ((done === 0 || (await tellNews(stop))) && some.length < PER_ROUND && !missed) knows = modelLife();
  return done;
}

/** Inside the change that wipes a shop. */
export const dropShopLooks = (tx: Tx, shopId: number) =>
  tx.delete(productLooks).where(eq(productLooks.shopId, shopId));

/** For tests. */
export function forgetAnswers() {
  answered.clear();
  failed.clear();
  told = { life: 0, at: "epoch", id: 0 };
  knows = 0;
}
