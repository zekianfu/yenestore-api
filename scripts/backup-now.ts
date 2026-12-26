/**
 * Makes one database backup now, into the private bucket (db-backups/), as the daily job does (R7).
 *   npx tsx scripts/backup-now.ts           (development)
 *   node dist/scripts/backup-now.js         (production container)
 */
import { runBackup } from "../src/jobs/backup";
import { sql } from "../src/db";

runBackup()
  .then((r) => {
    console.log(
      `backup saved: ${r.key} (${Math.round(r.bytes / 1024)} KB), old backups removed: ${r.removed}`,
    );
  })
  .catch((err: unknown) => {
    console.error(`backup FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(() => void sql.end({ timeout: 5 }));
