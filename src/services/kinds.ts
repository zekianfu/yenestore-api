import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db, type Conn } from "../db";
import { auditLog, products, shopKinds, shops, type KindField } from "../db/schema";
import { ApiError } from "../lib/errors";

/**
 * Shop kinds from the database (kinds.png K6–K7). Read often (every product save, sign-up, the
 * marketplace), changed rarely by the super admin, so they are kept for a few seconds; a change
 * made on this server is seen at once, one made on another server within KINDS_TTL_MS.
 */
export type Kind = typeof shopKinds.$inferSelect;
export const KINDS_TTL_MS = 15_000;
let cache: { at: number; list: Kind[] } | null = null;

export function clearKindsCache() {
  cache = null;
}

export async function allKinds(conn: Conn = db): Promise<Kind[]> {
  if (conn === db && cache && Date.now() - cache.at < KINDS_TTL_MS) return cache.list;
  const list = await conn.select().from(shopKinds).orderBy(asc(shopKinds.sort), asc(shopKinds.key));
  if (conn === db) cache = { at: Date.now(), list };
  return list;
}

export async function findKind(key: string, conn: Conn = db): Promise<Kind | undefined> {
  return (await allKinds(conn)).find((k) => k.key === key);
}

/** The shop's own kind: always there (shops.type points at it). */
export async function kindOf(key: string, conn: Conn = db): Promise<Kind> {
  const k = await findKind(key, conn);
  if (!k) throw new ApiError(500, "internal", `Shop kind ${key} is missing.`);
  return k;
}

/** A kind chosen by someone (sign-up, the Look page, a filter): it must exist; for sign-up it
 * must also still be offered. */
export async function requireKind(
  key: string,
  field: string,
  opts: { signup?: boolean } = {},
): Promise<Kind> {
  const k = await findKind(key);
  if (!k || (opts.signup && !k.signup))
    throw new ApiError(422, "validation_failed", "Pick what you sell from the list.", { [field]: "Invalid" });
  return k;
}

/** What the app shows about a kind (names in both languages, shown fields only). */
export function publicKind(k: Kind) {
  return {
    key: k.key,
    name: { en: k.nameEn, am: k.nameAm },
    note: { en: k.noteEn, am: k.noteAm },
    icon: k.icon,
    colour: k.colour,
    mode: k.mode,
    units: k.units,
    dates: k.dates,
    fields: k.fields
      .filter((f) => !f.hidden)
      .map(({ key, label, labelAm, choices }) => ({ key, label, labelAm, choices })),
    options: k.options,
    suggestions: k.suggestions,
    signup: k.signup,
  };
}
export type PublicKind = ReturnType<typeof publicKind>;

// ── Super admin: add and edit kinds ──────────────────────────

const UNITS = ["item", "day", "month"] as const;
const ICONS = [
  "device",
  "shirt",
  "box",
  "car",
  "key",
  "home",
  "bag",
  "shop",
  "globe",
  "star",
  "brush",
  "camera",
  "people",
  "truck",
];
export const KIND_ICONS = ICONS;
export const MAX_KIND_FIELDS = 12;

export interface KindInput {
  nameEn: string;
  nameAm: string;
  noteEn: string;
  noteAm: string;
  icon: string;
  colour: string;
  mode: "order" | "ask";
  units: Array<(typeof UNITS)[number]>;
  dates: "none" | "range" | "day";
  /** A field without a key is new; one with a key keeps what shops typed in it. */
  fields: Array<Omit<KindField, "key"> & { key?: string }>;
  options: string[];
  signup: boolean;
}

const invalid = (field: string, message: string) =>
  new ApiError(422, "validation_failed", message, { [field]: message });

const tidy = (s: string, max: number) => s.trim().replace(/\s+/g, " ").slice(0, max);

function fieldKey(label: string, taken: Set<string>): string {
  let base =
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join("")
      .slice(0, 20) || "field";
  // A key starts with a letter ("4 doors" → "f4Doors"), as the routes require.
  if (/^[0-9]/.test(base)) base = `f${base}`.slice(0, 20);
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}${n}`;
  taken.add(key);
  return key;
}

/** Checks a kind as sent by the editor. Fields already known keep their key, so what shops typed
 * stays attached; a field left out of the list is kept hidden (never lost). */
function cleanKind(input: KindInput, before: Kind | null) {
  const nameEn = tidy(input.nameEn, 40);
  const nameAm = tidy(input.nameAm, 40);
  if (nameEn.length < 2) throw invalid("nameEn", "Write the name.");
  if (nameAm.length < 2) throw invalid("nameAm", "Write the name in Amharic.");
  if (!ICONS.includes(input.icon)) throw invalid("icon", "Pick a picture from the list.");
  if (!/^#[0-9a-fA-F]{6}$/.test(input.colour)) throw invalid("colour", "Pick a colour.");
  if (input.mode !== "order" && input.mode !== "ask") throw invalid("mode", "Pick how buyers act.");
  const units = [...new Set(input.units)].filter((u) => (UNITS as readonly string[]).includes(u));
  if (units.length === 0) throw invalid("units", "Pick what a price is for.");
  if (input.mode === "order" && units.some((u) => u !== "item"))
    throw invalid("units", "Order-with-cart shops price per item.");
  const dates = input.mode === "ask" ? input.dates : "none";
  if (!["none", "range", "day"].includes(dates)) throw invalid("dates", "Pick what a request asks for.");
  const options =
    input.mode === "ask" ? [] : [...new Set(input.options.map((o) => tidy(o, 20)).filter(Boolean))];
  if (options.length > 2) throw invalid("options", "At most 2 options.");
  const shown = input.fields.filter((f) => !f.hidden);
  if (shown.length > MAX_KIND_FIELDS) throw invalid("fields", `At most ${MAX_KIND_FIELDS} fields.`);

  const old = before?.fields ?? [];
  const taken = new Set(old.map((f) => f.key));
  const fields: KindField[] = [];
  const seen = new Set<string>();
  const sentKeys = new Set(shown.map((f) => f.key).filter((k): k is string => Boolean(k)));
  for (const f of shown) {
    const label = tidy(f.label, 30);
    const labelAm = tidy(f.labelAm, 30);
    // One letter is enough: in Amharic a single letter can be a whole word ("ለ", "for").
    if (label.length < 1 || labelAm.length < 1)
      throw invalid("fields", "Every field needs a name in both languages.");
    // A field typed again with the name of a removed one gets its key back, so what shops typed
    // in it shows again.
    const again = f.key
      ? undefined
      : old.find(
          (o) => !sentKeys.has(o.key) && !seen.has(o.key) && o.label.toLowerCase() === label.toLowerCase(),
        );
    const known = f.key && old.some((o) => o.key === f.key) ? f.key : (again?.key ?? fieldKey(label, taken));
    if (seen.has(known)) throw invalid("fields", "A field is listed twice.");
    seen.add(known);
    const choices = [...new Set((f.choices ?? []).map((c) => tidy(c, 40)).filter(Boolean))].slice(0, 20);
    fields.push({ key: known, label, labelAm, ...(choices.length ? { choices } : {}) });
  }
  // Fields removed from the list stay, hidden, so products keep what was typed in them.
  for (const o of old) if (!seen.has(o.key)) fields.push({ ...o, hidden: true });

  return {
    nameEn,
    nameAm,
    noteEn: tidy(input.noteEn ?? "", 80),
    noteAm: tidy(input.noteAm ?? "", 80),
    icon: input.icon,
    colour: input.colour.toUpperCase(),
    mode: input.mode,
    units: units as Kind["units"],
    dates: dates as Kind["dates"],
    fields,
    options,
    signup: Boolean(input.signup),
  };
}

/** Every kind with how many shops use it (the admin's list, K6). */
export async function adminKinds() {
  const counts = await db
    .select({ type: shops.type, n: sql<number>`count(*)::int` })
    .from(shops)
    .groupBy(shops.type);
  const by = new Map(counts.map((c) => [c.type, c.n]));
  return (await allKinds(db)).map((k) => ({ ...k, shops: by.get(k.key) ?? 0 }));
}

function keyFor(name: string, taken: Set<string>): string {
  let base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 20) || "kind";
  // A key starts with a letter ("4x4 trucks" → "k4x4_trucks"), as the routes require.
  if (/^[0-9]/.test(base)) base = `k${base}`.slice(0, 20);
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base.slice(0, 20)}_${n}`;
  return key;
}

export async function createKind(actorId: number, input: KindInput) {
  const clean = cleanKind(input, null);
  const row = await db.transaction(async (tx) => {
    // One new kind at a time, so two with the same name can't get the same key.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('yenestore:shop-kinds'))`);
    const taken = new Set((await tx.select({ key: shopKinds.key }).from(shopKinds)).map((r) => r.key));
    const key = keyFor(clean.nameEn, taken);
    const [k] = await tx
      .insert(shopKinds)
      .values({ key, ...clean, builtIn: false, updatedBy: actorId })
      .returning();
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "kinds.create",
      target: `kind:${key}`,
      data: { name: clean.nameEn },
    });
    return k!;
  });
  clearKindsCache();
  return row;
}

export async function updateKind(actorId: number, key: string, input: KindInput) {
  const row = await db.transaction(async (tx) => {
    const [before] = await tx.select().from(shopKinds).where(eq(shopKinds.key, key)).for("update");
    if (!before) throw new ApiError(404, "not_found", "That shop kind doesn't exist.");
    const clean = cleanKind(input, before);
    // How buyers act can't change once shops use the kind: their products, orders and requests
    // were made for the old way.
    const [used] = await tx.select({ id: shops.id }).from(shops).where(eq(shops.type, key)).limit(1);
    if (used && clean.mode !== before.mode)
      throw invalid("mode", "Shops already use this kind, so how buyers act can't change.");
    // Products are saved with the kind's options as their version names: changing them would
    // switch versions (and their stock) off the next time a shop saves a product.
    // Reordering, adding one, or clearing the list (shops then name their own) breaks nothing;
    // renaming or removing one, or fixing a list where shops named their own, does.
    const breaks =
      clean.options.length > 0 &&
      (before.options.length === 0 || before.options.some((o) => !clean.options.includes(o)));
    if (used && breaks)
      throw invalid(
        "options",
        "Shops already use this kind, so its options can only be added to or reordered.",
      );
    // A price unit products still use can't be taken away, or they could no longer be saved.
    const dropped = before.units.filter((u) => !clean.units.includes(u));
    if (dropped.length) {
      const [priced] = await tx
        .select({ id: products.id })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(and(eq(shops.type, key), inArray(products.priceUnit, dropped)))
        .limit(1);
      if (priced)
        throw invalid("units", "Products are still priced that way, so that choice can't be removed.");
    }
    const [k] = await tx
      .update(shopKinds)
      .set({ ...clean, updatedAt: sql`now()`, updatedBy: actorId })
      .where(eq(shopKinds.key, key))
      .returning();
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "kinds.update",
      target: `kind:${key}`,
      data: { name: clean.nameEn },
    });
    return k!;
  });
  clearKindsCache();
  return row;
}
