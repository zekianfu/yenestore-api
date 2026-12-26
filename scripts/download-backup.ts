/**
 * Lists the daily backups, or downloads one to a file for a real restore (RUNBOOK.md, "Backups").
 *   node dist/scripts/download-backup.js                 lists them, newest last
 *   node dist/scripts/download-backup.js <key> <file>    downloads one
 * It only reads the private bucket; it never touches the database.
 */
import { downloadBackup, listBackups } from "../src/jobs/backup";

async function main() {
  const [key, file] = process.argv.slice(2);
  const all = await listBackups();
  if (!key) {
    if (!all.length) console.log("no backups found in db-backups/");
    for (const b of all)
      console.log(`${b.key}  ${Math.round(b.size / 1024)} KB  made ${b.modified.toISOString()}`);
    return;
  }
  if (!all.some((b) => b.key === key)) throw new Error(`no backup called ${key}`);
  if (!file) throw new Error("say where to save it, for example /tmp/restore.dump");
  await downloadBackup(key, file);
  console.log(`saved ${key} to ${file}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
