/**
 * Applies pending SQL migrations. Run on every deploy before the new API version starts:
 *   npm run db:migrate            (development)
 *   node dist/scripts/migrate.js  (production container)
 */
import "../src/config/load-dotenv";
import { dbSsl } from "../src/config/db-ssl";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

// Works from source (scripts/) and from the bundle (dist/scripts/): the folder sits next to package.json.
const migrationsFolder = fileURLToPath(
  new URL(
    import.meta.url.includes("/dist/") ? "../../src/db/migrations" : "../src/db/migrations",
    import.meta.url,
  ),
);

/** Is an update waiting for a database that is already in use? Compares dates, as drizzle does. */
async function updateWaiting(client: postgres.Sql): Promise<boolean> {
  const [t] = await client`select to_regclass('drizzle.__drizzle_migrations') is not null as found`;
  if (!t?.found) return false; // a new, empty database: nothing to keep
  const [last] = await client`select max(created_at)::text as at from drizzle.__drizzle_migrations`;
  if (!last?.at) return false;
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
    entries: Array<{ when: number }>;
  };
  return journal.entries.some((e) => e.when > Number(last.at));
}

/** In production a waiting update is applied only after a fresh backup. A failed backup stops it. */
function backupFirst() {
  const script = fileURLToPath(new URL("./backup-now.js", import.meta.url));
  execFileSync(process.execPath, [script], { stdio: "inherit", timeout: 20 * 60_000 });
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const ssl = dbSsl();
  // The same rule as the API (src/env.ts): production needs real encryption.
  if (process.env.NODE_ENV === "production" && (ssl === false || ssl === "prefer"))
    throw new Error("DATABASE_SSL must be require or verify-full in production");
  const client = postgres(url, { max: 1, ssl, onnotice: () => {} });
  try {
    // Two copies starting at once take turns: the second waits, then finds nothing left to do.
    await client`select pg_advisory_lock(7723001)`;
    try {
      if (process.env.BACKUP_ENABLED === "true" && import.meta.url.includes("/dist/"))
        if (await updateWaiting(client)) backupFirst();
      await migrate(drizzle(client), { migrationsFolder });
      console.log("✓ migrations applied");
    } finally {
      await client`select pg_advisory_unlock(7723001)`;
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("✗ migration failed", err);
  process.exit(1);
});
