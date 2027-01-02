import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

/** Brings the test database (never the dev one) up to the latest migrations before the tests. */
export default async function setup() {
  const url = `postgres://yene:yene-local-only@127.0.0.1:${process.env.TEST_DB_PORT ?? "5440"}/yenestore_test`;
  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(client), {
      migrationsFolder: fileURLToPath(new URL("../db/migrations", import.meta.url)),
    });
  } finally {
    await client.end();
  }
}
