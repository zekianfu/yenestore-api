/**
 * Proves a backup really restores (R7): downloads it, loads it into a separate, empty database
 * named yenestore_restore_check, and compares every table's row count with the live database.
 * The live database is only read. Run it after the first backup, then once a month:
 *   RESTORE_DATABASE_URL=postgres://…/yenestore_restore_check node dist/scripts/restore-check.js [backup key]
 * Without a key it checks the newest backup.
 */
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { dbSsl } from "../src/config/db-ssl";
import { sql as live } from "../src/db";
import { env } from "../src/env";
import { downloadBackup, listBackups, pgConnection, run } from "../src/jobs/backup";

async function main() {
  const target = process.env.RESTORE_DATABASE_URL ?? "";
  if (!URL.canParse(target) || new URL(target).pathname !== "/yenestore_restore_check")
    throw new Error("RESTORE_DATABASE_URL must name a database called yenestore_restore_check");
  if (new URL(target).pathname === new URL(env.DATABASE_URL).pathname)
    throw new Error("refusing: the restore database must not be the live one");

  const all = await listBackups();
  const key = process.argv[2] ?? all.at(-1)?.key;
  if (!key) throw new Error("no backups found in db-backups/");
  const backup = all.find((b) => b.key === key);
  if (!backup) throw new Error(`no backup called ${key}`);
  console.log(
    `checking ${key} (${Math.round(backup.size / 1024)} KB, made ${backup.modified.toISOString()})`,
  );

  const dir = await fs.mkdtemp(join(tmpdir(), "yene-restore-"));
  const file = join(dir, "db.dump");
  try {
    await downloadBackup(key, file);
    const conn = pgConnection(target);
    await run(
      process.env.PG_RESTORE_PATH ?? "pg_restore",
      [
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-privileges",
        "--exit-on-error",
        // The same as the real restore (RUNBOOK): all of it goes in, or nothing does.
        "--single-transaction",
        "--dbname",
        conn.url,
        file,
      ],
      conn.env,
      30 * 60_000,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  const restored = postgres(target, { max: 1, ssl: dbSsl(env.DATABASE_SSL), onnotice: () => {} });
  try {
    const tables = await live<{ name: string }[]>`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`;
    let missing = 0;
    console.log(`\n${"table".padEnd(26)}${"backup".padStart(10)}${"live now".padStart(10)}`);
    for (const { name } of tables) {
      const [l] = await live<{ n: number }[]>`select count(*)::int as n from ${live(name)}`;
      const exists = await restored<{ t: string | null }[]>`select to_regclass(${"public." + name}) as t`;
      if (!exists[0]?.t) {
        missing++;
        console.log(`${name.padEnd(26)}${"MISSING".padStart(10)}${String(l!.n).padStart(10)}`);
        continue;
      }
      const [r] = await restored<{ n: number }[]>`select count(*)::int as n from ${restored(name)}`;
      console.log(`${name.padEnd(26)}${String(r!.n).padStart(10)}${String(l!.n).padStart(10)}`);
    }
    const [lm] = await live<{ n: number }[]>`select count(*)::int as n from drizzle.__drizzle_migrations`;
    const [rm] = await restored<{ n: number }[]>`select count(*)::int as n from drizzle.__drizzle_migrations`;
    console.log(`\nmigrations: backup ${rm!.n}, live ${lm!.n}`);
    if (missing || rm!.n !== lm!.n) {
      console.error("RESTORE CHECK FAILED: tables or migrations differ (see above)");
      process.exitCode = 1;
    } else {
      console.log(
        "restore check passed: every table is there. Counts can differ by what changed since the backup.",
      );
    }
  } finally {
    await restored.end({ timeout: 5 });
  }
}

main()
  .catch((err: unknown) => {
    console.error(`restore check FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(() => void live.end({ timeout: 5 }));
