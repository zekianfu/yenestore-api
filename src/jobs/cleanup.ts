import { cleanMarket } from "./market";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { log } from "../lib/logger";
import {
  deleteObjects,
  deletePapers,
  listStored,
  PAPER_KEY_RE,
  PERSON_KEY_RE,
  PERSON_PHOTOS,
  type PersonPhoto,
  PHOTO_KEY_RE,
  RECEIPT_KEY_RE,
} from "../services/storage";

/**
 * Housekeeping, about once an hour on one server copy only:
 * - sent or given-up bot messages older than 30 days, and finished jobs older than 7 days;
 * - uploaded photos, logos, papers and payment receipts that no row uses, once they are a day old. A new photo or
 *   logo older than 12 hours is refused when it's attached (storage.ts FRESH_UPLOAD_MS), and
 *   papers are attached right after upload, so a file being attached is never removed here.
 * Everything is done in small batches, and the file listing goes on where the last run stopped.
 */
const BATCH = 5000;
const MAX_BATCHES = 20;
const MAX_PAGES = 10;
const FILE_AGE_MS = 24 * 60 * 60_000;
const LEASE_KEY = "cleanup_lease";

export async function removeOldRows(): Promise<{ outbox: number; jobs: number }> {
  let outboxGone = 0;
  let jobsGone = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const r = await db.execute(sql`
      delete from outbox where id in (
        select id from outbox
        where status in ('sent', 'dead') and coalesce(sent_at, created_at) < now() - interval '30 days'
        limit ${BATCH})`);
    outboxGone += r.count;
    if (r.count < BATCH) break;
  }
  for (let i = 0; i < MAX_BATCHES; i++) {
    const r = await db.execute(sql`
      delete from jobs where id in (
        select id from jobs
        where status in ('done', 'failed') and coalesce(done_at, created_at) < now() - interval '7 days'
        limit ${BATCH})`);
    jobsGone += r.count;
    if (r.count < BATCH) break;
  }
  // Keys of saved forms: a second press comes within minutes, not days.
  for (let i = 0; i < MAX_BATCHES; i++) {
    const r = await db.execute(sql`
      delete from saved_keys where (shop_id, key) in (
        select shop_id, key from saved_keys where created_at < now() - interval '2 days' limit ${BATCH})`);
    if (r.count < BATCH) break;
  }
  // For you (foryou.png): what people opened and searched, and their "Not interested", last 90 days.
  // By time first (its own index), then anything left from a "Clear my history" or a deleted
  // account in the last two days (by person), so neither needs a whole-table read.
  for (const table of [sql`interest_events`, sql`interest_hides`]) {
    for (let i = 0; i < MAX_BATCHES; i++) {
      const r = await db.execute(sql`
        delete from ${table} where id in (
          select id from ${table} where created_at < now() - interval '90 days' limit ${BATCH})`);
      if (r.count < BATCH) break;
    }
    await db.execute(sql`
      delete from ${table} e using users u
      where u.id = e.user_id
        and greatest(u.interest_cleared_at, u.forgotten_at) > now() - interval '2 days'
        and e.created_at <= greatest(u.interest_cleared_at, u.forgotten_at)`);
  }
  // What people search for, in numbers by day (services/find-stats.ts): the last 90 days.
  for (const table of [sql`search_days`, sql`search_totals`, sql`shop_search_days`, sql`shop_search_words`])
    await db.execute(
      sql`delete from ${table} where day < (now() at time zone 'Africa/Addis_Ababa')::date - 90`,
    );
  // Shared limits whose window ended over an hour ago count nothing any more.
  await db.execute(sql`
    delete from rate_limits where key in (
      select key from rate_limits where reset_at < now() - interval '1 hour' limit ${BATCH * MAX_BATCHES})`);
  return { outbox: outboxGone, jobs: jobsGone };
}

/** Keys inside old rows that saved a full web address instead of a key (read once per run). */
async function keysInFullAddresses(): Promise<Set<string>> {
  const rows = await db.execute<{ u: string }>(sql`
    select url as u from product_photos where url like 'http%'
    union all select logo_url from shops where logo_url like 'http%'`);
  const out = new Set<string>();
  for (const r of rows) {
    const m = /(s\/\d+\/(?:p|logo)\/[0-9a-f-]{36}\.(?:jpg|png|webp))(?:[?#].*)?$/.exec(r.u);
    if (m) out.add(m[1]!);
  }
  return out;
}

/**
 * Keys from this list that some row still uses. Every key names its shop or application
 * ("s/12/p/…", "a/7/licence/…"), so each one is looked up through that row's index.
 */
type Folder = "photos" | "papers" | "receipts" | PersonPhoto;
const isOpen = (f: Folder) => f === "photos" || (f in PERSON_PHOTOS && PERSON_PHOTOS[f as PersonPhoto].open);

/** Photos sent by a person, not a shop: which row uses each, by the key itself (all are indexed). */
const PERSON_USED: Record<PersonPhoto, ReturnType<typeof sql>> = {
  thing: sql`exists (select 1 from thing_photos t where t.key = k)`,
  review: sql`exists (select 1 from reviews r where r.photos @> array[k])`,
  id: sql`exists (select 1 from id_checks i where i.photo_key = k)`,
  problem: sql`exists (select 1 from order_problems q where q.photos @> array[k])`,
  fee: sql`k in (select receipt_key from payments where kind::text in ('thing', 'deposit') and receipt_key is not null)`,
};

async function usedKeys(folder: Folder, keys: string[], legacy: Set<string>) {
  const used = new Set(keys.filter((k) => legacy.has(k)));
  if (keys.length === 0) return used;
  const list = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  );
  if (folder in PERSON_USED) {
    const mine = await db.execute<{ k: string }>(
      sql`select k from unnest(array[${list}]::text[]) as k where ${PERSON_USED[folder as PersonPhoto]}`,
    );
    for (const r of mine) used.add(r.k);
    return used;
  }
  const rows =
    folder === "photos"
      ? await db.execute<{ k: string }>(sql`
          select k from unnest(array[${list}]::text[]) as k
          where exists (select 1 from product_photos p
                        where p.shop_id = split_part(k, '/', 2)::int and p.url = k)
             or exists (select 1 from shops s
                        where s.id = split_part(k, '/', 2)::int and s.logo_url = k)
             or exists (select 1 from shop_posts sp
                        where sp.shop_id = split_part(k, '/', 2)::int and sp.photo_key = k)
             or exists (select 1 from channel_posts cp
                        where cp.shop_id = split_part(k, '/', 2)::int and cp.photo_key = k)
             or exists (select 1 from ads a where a.picture_key = k)
             or exists (select 1 from post_items pi
                        where pi.shop_id = split_part(k, '/', 2)::int and pi.status = 'waiting' and pi.photos ? k)
             or exists (select 1 from shop_pages sp
                        where sp.shop_id = split_part(k, '/', 2)::int
                          and (position(k in sp.draft::text) > 0 or position(k in sp.live::text) > 0))`)
      : folder === "papers"
        ? await db.execute<{ k: string }>(sql`
          select k from unnest(array[${list}]::text[]) as k
          where exists (select 1 from applications a
                        where a.id = split_part(k, '/', 2)::int
                          and (a.proof_key = k or a.shop_photo_key = k or a.fee_receipt_key = k))
             or exists (select 1 from payments p
                        where p.application_id = split_part(k, '/', 2)::int and p.receipt_key = k)`)
        : await db.execute<{ k: string }>(sql`
          select k from unnest(array[${list}]::text[]) as k
          where exists (select 1 from payments p
                        where p.shop_id = split_part(k, '/', 2)::int and p.receipt_key = k)
             or exists (select 1 from money_entries e
                        where e.shop_id = split_part(k, '/', 2)::int and e.receipt_key = k)
             or exists (select 1 from earn_payouts ep
                        where ep.shop_id = split_part(k, '/', 2)::int and ep.receipt_key = k)`);
  for (const r of rows) used.add(r.k);
  return used;
}

/** One sweep of a folder, from `after` on. Returns what it removed and where to go on next time. */
async function sweep(
  folder: Folder,
  prefix: string,
  shape: RegExp,
  after: string | null,
  legacy: Set<string>,
  now: number,
  stop: () => boolean,
): Promise<{ removed: number; after: string | null }> {
  let token: string | undefined;
  let last: string | null = after;
  let removed = 0;
  for (let page = 0; page < MAX_PAGES && !stop(); page++) {
    const { items, next } = await listStored(isOpen(folder) ? "public" : "private", prefix, {
      token,
      startAfter: after ?? undefined,
    });
    if (items.length) last = items[items.length - 1]!.key;
    const old = items
      .filter((o) => shape.test(o.key) && now - o.modified.getTime() > FILE_AGE_MS)
      .map((o) => o.key);
    const used = await usedKeys(folder, old, legacy);
    let unused = old.filter((k) => !used.has(k));
    // Asked once more right before removing, so the gap to a save is as small as it can be.
    if (unused.length) {
      const now2 = await usedKeys(folder, unused, legacy);
      unused = unused.filter((k) => !now2.has(k));
    }
    if (unused.length) {
      await (isOpen(folder) ? deleteObjects(unused) : deletePapers(unused));
      removed += unused.length;
    }
    // The end of the folder: the next run starts again from the beginning.
    if (!next) return { removed, after: null };
    token = next;
  }
  return { removed, after: last };
}

type Lease = {
  at?: string;
  photosAfter?: string | null;
  papersAfter?: string | null;
  receiptsAfter?: string | null;
} & { [K in `${PersonPhoto}After`]?: string | null };

/** Takes this hour's turn, if no copy took it in the last 55 minutes. */
async function takeTurn(): Promise<Lease | null> {
  const rows = await db.execute<{ value: Lease }>(sql`
    insert into platform_settings (key, value) values (${LEASE_KEY}, jsonb_build_object('at', now()))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('at', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'at')::timestamptz, 'epoch') < now() - interval '55 minutes'
    returning value`);
  return rows[0]?.value ?? null;
}

async function saveCursor(field: Exclude<keyof Lease, "at">, after: string | null) {
  await db.execute(sql`
    update platform_settings set value = value || jsonb_build_object(${field}::text, ${after}::text)
    where key = ${LEASE_KEY}`);
}

export async function removeUnusedFiles(
  lease: Lease = {},
  now = Date.now(),
  stop: () => boolean = () => false,
) {
  let photos = 0;
  let papers = 0;
  // Each folder on its own: a failure in one doesn't stop the other.
  try {
    const legacy = await keysInFullAddresses();
    const r = await sweep("photos", "s/", PHOTO_KEY_RE, lease.photosAfter ?? null, legacy, now, stop);
    photos = r.removed;
    await saveCursor("photosAfter", r.after);
  } catch (err) {
    log.warn("photo cleanup failed", { err });
  }
  try {
    const r = await sweep("papers", "a/", PAPER_KEY_RE, lease.papersAfter ?? null, new Set(), now, stop);
    papers = r.removed;
    await saveCursor("papersAfter", r.after);
  } catch (err) {
    log.warn("paper cleanup failed", { err });
  }
  try {
    const r = await sweep(
      "receipts",
      "b/",
      RECEIPT_KEY_RE,
      lease.receiptsAfter ?? null,
      new Set(),
      now,
      stop,
    );
    papers += r.removed;
    await saveCursor("receiptsAfter", r.after);
  } catch (err) {
    log.warn("receipt cleanup failed", { err });
  }
  for (const kind of Object.keys(PERSON_PHOTOS) as PersonPhoto[]) {
    try {
      const { letter, open } = PERSON_PHOTOS[kind];
      const from = lease[`${kind}After`] ?? null;
      const r = await sweep(kind, `${letter}/`, PERSON_KEY_RE[kind], from, new Set(), now, stop);
      if (open) photos += r.removed;
      else papers += r.removed;
      await saveCursor(`${kind}After`, r.after);
    } catch (err) {
      log.warn("photo cleanup failed", { kind, err });
    }
  }
  return { photos, papers };
}

/** `stop` is asked between pages, so shutting down never waits for a whole run. */
export async function cleanup(stop: () => boolean = () => false): Promise<void> {
  try {
    const lease = await takeTurn();
    if (!lease) return;
    const rows = await removeOldRows();
    await cleanMarket();
    const files = await removeUnusedFiles(lease, Date.now(), stop);
    if (rows.outbox || rows.jobs || files.photos || files.papers) log.info("cleanup", { ...rows, ...files });
  } catch (err) {
    log.warn("cleanup failed", { err });
  }
}
