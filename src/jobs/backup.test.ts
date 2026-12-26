import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { resetDb } from "../test/fixtures";
import { backupsToRemove, markDone, maybeBackup, pgConnection, takeTurn } from "./backup";

beforeEach(resetDb);

const turn = async () =>
  (
    await db.execute<{ value: Record<string, unknown> }>(
      sql`select value from platform_settings where key = 'backup_turn'`,
    )
  )[0]?.value;
const setTurn = (done: string | null, started: string | null) =>
  db.execute(sql`
    update platform_settings set value = jsonb_strip_nulls(jsonb_build_object(
      'done', ${done}::timestamptz, 'started', ${started}::timestamptz))
    where key = 'backup_turn'`);
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

describe("daily backup (R7)", () => {
  it("one copy a day gets the turn; a failed try is retried after 2 hours", async () => {
    expect(await takeTurn()).toBe(true);
    expect(await takeTurn()).toBe(false); // another copy, a moment later
    await markDone("db-backups/x.dump", 5000);
    expect((await turn())!.key).toBe("db-backups/x.dump");
    expect(await takeTurn()).toBe(false); // done just now

    await setTurn(ago(24), ago(24));
    expect(await takeTurn()).toBe(true); // a day later
    await setTurn(ago(30), ago(1));
    expect(await takeTurn()).toBe(false); // one is running (or failed under 2 hours ago)
    await setTurn(ago(30), ago(3));
    expect(await takeTurn()).toBe(true); // the failed one is tried again
  });

  it("does nothing while backups are switched off", async () => {
    await maybeBackup();
    expect(await turn()).toBeUndefined();
  });

  it("removes backups older than 14 days but always keeps the newest 3", () => {
    const now = Date.UTC(2027, 0, 31);
    const day = (d: number) => ({
      key: `db-backups/yenestore-2027-01-${String(d).padStart(2, "0")}.dump`,
      modified: new Date(Date.UTC(2027, 0, d)),
    });
    const all = Array.from({ length: 30 }, (_, i) => day(i + 1));
    expect(backupsToRemove(all, now)).toEqual(all.slice(0, 16).map((b) => b.key));
    // A month with only 3 old backups (backups stopped): keep them all.
    const old = [day(1), day(2), day(3)];
    expect(backupsToRemove(old, now)).toEqual([]);
  });

  it("never puts the password on the command line", () => {
    const c = pgConnection("postgres://yene:p%40ss%2Fw0rd@db.example:5432/yenestore");
    expect(c.url).toBe("postgres://yene@db.example:5432/yenestore");
    expect(c.env.PGPASSWORD).toBe("p@ss/w0rd");
  });
});
