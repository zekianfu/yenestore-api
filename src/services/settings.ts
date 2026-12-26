/**
 * Platform settings a super admin can change (step 3d-4c): the cities applicants pick from,
 * and the ready reasons offered when asking an applicant for more or declining.
 *
 * No row means the built-in default below, so nothing changes until someone edits a list.
 * Changing a list never touches what was already saved: a shop keeps its city even if that
 * city is later taken off the list.
 */
import { eq } from "drizzle-orm";
import { db } from "../db";
import { auditLog, platformSettings } from "../db/schema";
import { ApiError } from "../lib/errors";

export const SETTING_KEYS = ["cities", "ask_reasons", "decline_reasons", "support_contact"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

const DEFAULTS: Record<SettingKey, string[]> = {
  cities: [
    "Addis Ababa",
    "Adama",
    "Arba Minch",
    "Bahir Dar",
    "Bishoftu",
    "Debre Birhan",
    "Dessie",
    "Dire Dawa",
    "Gondar",
    "Harar",
    "Hawassa",
    "Hosaena",
    "Jijiga",
    "Jimma",
    "Mekelle",
    "Shashamane",
  ],
  ask_reasons: [
    "The licence photo is blurry. Please take a clearer photo in good light.",
    "Please add a photo where the business name and the owner's name can be read.",
    "Please pin the shop at its real place: stand at the shop and pin it again.",
  ],
  decline_reasons: [
    "We couldn't confirm that the business is real.",
    "The papers don't match the business name.",
    "This business already has a shop on Yene Store.",
    "We can't sell these items on Yene Store.",
  ],
  /** The Telegram username buyers and shops write to from Help (without @). Empty: no contact row. */
  support_contact: [],
};

/** "Other" always ends the city list, so a business in an unlisted town can still apply. */
export const OTHER_CITY = "Other";

const LIMITS: Record<SettingKey, { items: number; length: number }> = {
  cities: { items: 60, length: 40 },
  ask_reasons: { items: 12, length: 200 },
  decline_reasons: { items: 12, length: 200 },
  support_contact: { items: 1, length: 33 },
};

/** A Telegram username: 5–32 letters, digits or _, starting with a letter. */
const TELEGRAM_USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

export async function getSetting(key: SettingKey): Promise<string[]> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, key));
  const list = Array.isArray(row?.value)
    ? (row.value as unknown[]).filter((x): x is string => typeof x === "string")
    : null;
  return list ?? DEFAULTS[key];
}

/** The cities applicants can pick, "Other" last. */
export async function cityList(): Promise<string[]> {
  return [...(await getSetting("cities")), OTHER_CITY];
}

export async function allSettings() {
  const [cities, ask, decline, support] = await Promise.all(SETTING_KEYS.map((k) => getSetting(k)));
  return { cities: cities!, ask_reasons: ask!, decline_reasons: decline!, support_contact: support! };
}

/** Help's contact: the saved Telegram username, or null when none is set. */
export async function supportContact(): Promise<string | null> {
  return (await getSetting("support_contact"))[0] ?? null;
}

/** Replaces one list: trimmed, empty lines dropped, repeats dropped, within the limits. */
export async function setSetting(actorId: number, key: SettingKey, values: string[]) {
  const { items, length } = LIMITS[key];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const v of values) {
    let s = v.replace(/\s+/g, " ").trim();
    if (key === "support_contact") s = s.replace(/^@/, "").replace(/^https?:\/\/t\.me\//i, "");
    if (!s) continue;
    if (key === "support_contact" && !TELEGRAM_USERNAME.test(s))
      throw new ApiError(422, "validation_failed", "Write a Telegram username, like @yenestore_help.");
    if (s.length > length)
      throw new ApiError(422, "validation_failed", `Keep each line under ${length} characters.`);
    if (key === "cities" && s.toLowerCase() === OTHER_CITY.toLowerCase()) continue; // Always there.
    if (seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    clean.push(s);
  }
  if (clean.length === 0 && key !== "support_contact")
    throw new ApiError(422, "validation_failed", "Keep at least one line.");
  if (clean.length > items) throw new ApiError(422, "validation_failed", `At most ${items} lines.`);
  await db.transaction(async (tx) => {
    await tx
      .insert(platformSettings)
      .values({ key, value: clean, updatedBy: actorId })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: clean, updatedBy: actorId, updatedAt: new Date() },
      });
    await tx.insert(auditLog).values({
      actorUserId: actorId,
      action: "platform.setting",
      target: `setting:${key}`,
      data: { key, count: clean.length },
    });
  });
  return allSettings();
}
