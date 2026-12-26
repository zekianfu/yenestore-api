export type DbSsl = false | "require" | "prefer" | "verify-full";

/**
 * Maps DATABASE_SSL (disable | require | prefer | verify-full) to the postgres.js `ssl` option.
 * require and prefer encrypt but don't check the certificate; verify-full checks it and the name.
 * Anything else is refused, so a typo can never quietly turn encryption off.
 */
export function dbSsl(value = process.env.DATABASE_SSL): DbSsl {
  if (value === undefined || value === "" || value === "disable") return false;
  if (value === "require" || value === "prefer" || value === "verify-full") return value;
  throw new Error("DATABASE_SSL must be disable, require, prefer or verify-full");
}
