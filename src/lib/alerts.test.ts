import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { db } from "../db";
import { env } from "../env";
import { alert, alertsOn, errorWords, resetAlerts } from "./alerts";
import { log, setErrorListener } from "./logger";

vi.mock("../env", async (load) => {
  const real = await load<typeof import("../env")>();
  return { ...real, telegramOnline: true, env: { ...real.env, ALERT_CHAT_IDS: [111, 222] } };
});

const fetchMock = vi.fn(async () => new Response("{}"));
beforeEach(() => {
  resetAlerts();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setErrorListener(null);
});

const sentTexts = () =>
  fetchMock.mock.calls.map(
    (c) =>
      JSON.parse(String((c as unknown as [string, RequestInit])[1].body)) as {
        chat_id: number;
        text: string;
      },
  );

describe("alerts (R7)", () => {
  it("goes to every id on the list, marked as Yene Store", async () => {
    expect(await alert("k", "the database is down")).toBe(true);
    expect(sentTexts().map((m) => m.chat_id)).toEqual([111, 222]);
    expect(sentTexts()[0]!.text).toBe("⚠️ Yene Store: the database is down");
  });

  it("sends the same kind once per window, then says how many were held back", async () => {
    const t0 = Date.now();
    await alert("k", "one", { now: t0 });
    expect(await alert("k", "two", { now: t0 + 60_000 })).toBe(false);
    expect(await alert("k", "three", { now: t0 + 120_000 })).toBe(false);
    expect(await alert("other", "different kind", { now: t0 + 120_000 })).toBe(true);
    expect(await alert("k", "four", { now: t0 + 16 * 60_000 })).toBe(true);
    const last = sentTexts().at(-1)!.text;
    expect(last).toContain("four");
    expect(last).toContain("(2 more like this");
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("is off without ids, and a failed send never throws", async () => {
    const ids = env.ALERT_CHAT_IDS;
    env.ALERT_CHAT_IDS = [];
    try {
      expect(alertsOn()).toBe(false);
      expect(await alert("k", "x")).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      env.ALERT_CHAT_IDS = ids;
    }
    fetchMock.mockRejectedValueOnce(new Error("no network"));
    await expect(alert("k2", "y")).resolves.toBe(true);
  });

  it("keeps only an error's name and first line, never the stack", () => {
    const e = new Error("connect ECONNREFUSED\nsecond line");
    expect(errorWords(e)).toBe("Error: connect ECONNREFUSED");
    expect(errorWords("a\nb")).toBe("a");
    expect(errorWords({ phone: "+251911000000" })).toBe("");
    expect(errorWords(new Error("x".repeat(500))).length).toBeLessThanOrEqual(207);
  });

  it("a failed database query: the alert names the real cause, and the log never holds its values", () => {
    const cause = new Error("connect ECONNREFUSED 127.0.0.1:5432");
    const failed = new DrizzleQueryError("select * from users where phone = $1", ["+251911000099"], cause);
    expect(errorWords(failed)).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432");
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      lines.push(String(s));
      return true;
    });
    try {
      log.error("query failed", { err: failed });
    } finally {
      spy.mockRestore();
    }
    const out = lines.join("");
    expect(out).toContain("ECONNREFUSED");
    expect(out).toContain("select * from users where phone = $1");
    expect(out).not.toContain("+251911000099");
  });

  it("a real database error that repeats a value: neither the log nor the alert holds it", async () => {
    const secret = "Hana +251911000099";
    const failed = await db.execute(sql`select ${secret}::bigint as x`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(Error);
    // The raw error really does carry the value (so this test can fail).
    expect(String((failed as Error & { cause: Error }).cause.message)).toContain("Hana");
    // The database's own message quotes the value; the alert keeps the reason, not the value.
    const words = errorWords(failed);
    expect(words).toContain("22P02");
    expect(words).toContain("invalid input syntax for type bigint");
    expect(words).not.toContain("Hana");
    expect(words).not.toContain("251911000099");
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      lines.push(String(s));
      return true;
    });
    try {
      log.error("query failed", { err: failed });
      log.warn("job failed", { err: failed });
    } finally {
      spy.mockRestore();
    }
    const out = lines.join("");
    expect(out).toContain("22P02");
    expect(out).not.toContain("Hana");
    expect(out).not.toContain("251911000099");
  });

  it("a value with quotes inside it is blanked whole", async () => {
    const failed = await db.execute(sql`select ${'Abebe "SECRET1" Kebede'}::bigint as x`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String((failed as Error & { cause: Error }).cause.message)).toContain("SECRET1");
    const words = errorWords(failed);
    expect(words).toContain("invalid input syntax for type bigint");
    expect(words).not.toContain("SECRET1");
    expect(words).not.toContain("Kebede");
  });

  it("every error line reaches the listener; warnings don't; a broken listener breaks nothing", () => {
    const seen: string[] = [];
    setErrorListener((msg) => seen.push(msg));
    log.warn("just a warning");
    log.error("something broke", { err: new Error("boom") });
    expect(seen).toEqual(["something broke"]);
    setErrorListener(() => {
      throw new Error("listener failed");
    });
    expect(() => log.error("still fine")).not.toThrow();
  });
});
