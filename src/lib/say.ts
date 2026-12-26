/**
 * Bot message words in the person's own language. A builder gives both versions with `both()`;
 * queueMessage picks the one for whoever the message goes to (users.language), when it is queued.
 *
 * Amharic for those who chose it; everyone else gets English, as in the app: no language chosen
 * yet means English, and Afaan Oromoo is not written yet. The Amharic is a draft that a native
 * speaker should read before real shops use it.
 *
 * Text someone typed (a shop name, a note, a staff message to shop owners) is never translated:
 * a plain string goes out exactly as it is.
 */

export type Lang = "am" | "en";

/** The same words in both languages. */
export interface Both {
  en: string;
  am: string;
}
export type Say = string | Both;

export const both = (en: string, am: string): Both => ({ en, am });

export const isBoth = (s: Say): s is Both => typeof s !== "string";

export function pick(s: Say, lang: Lang): string {
  return typeof s === "string" ? s : s[lang];
}

/** A saved language as the bot writes it. */
export function langOf(language: string | null | undefined): Lang {
  return language === "am" ? "am" : "en";
}

const amount = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

/** 125000 santim → "1,250 ብር". */
export function etbAm(santim: number): string {
  return `${amount.format(santim / 100)} ብር`;
}

/** A money amount in both languages: "1,250 ETB" / "1,250 ብር". */
export function etbBoth(santim: number): Both {
  return both(`${amount.format(santim / 100)} ETB`, etbAm(santim));
}

const dayEn = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Africa/Addis_Ababa",
});
const dayAmFmt = new Intl.DateTimeFormat("am-ET", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Africa/Addis_Ababa",
});

/** A calendar day in Addis Ababa, in both languages: "1 Apr 2027" / "1 ኤፕሪል 2027". */
export function dayBoth(at: Date): Both {
  return both(dayEn.format(at), dayAmFmt.format(at));
}

const momentOpts = {
  weekday: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Africa/Addis_Ababa",
} as const;
const momentEn = new Intl.DateTimeFormat("en-GB", { ...momentOpts, month: "short" });
const momentAm = new Intl.DateTimeFormat("am-ET", { ...momentOpts, month: "long" });

/** A day and time in Addis Ababa: "Tue, 29 Dec 2026, 20:00" / "ማክሰ 29 ዲሴምበር 2026 20:00". */
export function momentBoth(at: Date): Both {
  return both(momentEn.format(at), momentAm.format(at));
}

/** A length of time in its largest whole unit: "3 days", "6 hours", "45 minutes" (and Amharic). */
export function lengthBoth(minutes: number): Both {
  const n = (x: number) => x.toLocaleString("en-US");
  if (minutes % 1440 === 0) {
    const d = minutes / 1440;
    return both(`${n(d)} ${d === 1 ? "day" : "days"}`, `${n(d)} ቀን`);
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return both(`${n(h)} ${h === 1 ? "hour" : "hours"}`, `${n(h)} ሰዓት`);
  }
  return both(`${n(minutes)} ${minutes === 1 ? "minute" : "minutes"}`, `${n(minutes)} ደቂቃ`);
}
