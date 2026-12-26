/**
 * Minimal structured logger: one JSON object per line in production (easy to grep and ship),
 * readable lines in development. No dependencies.
 */
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const minLevel = ORDER[(process.env.LOG_LEVEL as Level) ?? "info"] ?? ORDER.info;
const json = process.env.NODE_ENV === "production";

type DbError = Error & { code?: string; severity?: string; routine?: string; constraint_name?: string };

/** An error from the database itself (postgres.js): its message can repeat a value it was given. */
function isDbError(err: Error): err is DbError {
  return "severity" in err && "code" in err;
}

/**
 * The part of an error's message that is safe to log or send as an alert. A failed query's
 * message lists the values it ran with (phone numbers, names): only the query text is kept. A
 * database error can quote a value ('invalid input syntax for type bigint: "Hana …"', or
 * 'Key (phone)=(+251…)'): everything from the first quote to the last, and every key value, is
 * blanked (a relation or constraint name in quotes goes too; the constraint is kept separately).
 */
export function safeMessage(err: Error): string {
  if ("query" in err && "params" in err) return err.message.split("\nparams:")[0]!;
  // From the first quote to the last: a value can hold quotes itself, which the database doesn't escape.
  if (isDbError(err)) return err.message.replace(/"[\s\S]*"/, '"…"').replace(/\)=\([\s\S]*\)/, ")=(…)");
  return err.message;
}

/**
 * An error for the log, with its cause (a database error's real reason sits there). Failed
 * queries and database errors keep no stack and no detail, because those hold the values too;
 * a database error keeps its code, routine and constraint name instead.
 */
function serializeError(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error)) return err;
  const out: Record<string, unknown> = { name: err.name, message: safeMessage(err) };
  if (isDbError(err)) {
    out.code = err.code;
    out.routine = err.routine;
    if (err.constraint_name) out.constraint = err.constraint_name;
  } else if (!("query" in err && "params" in err)) out.stack = err.stack;
  if (err.cause !== undefined && depth < 3) out.cause = serializeError(err.cause, depth + 1);
  return out;
}

type ErrorListener = (msg: string, fields: Record<string, unknown>) => void;
let onError: ErrorListener | null = null;

/** Called for every error line (the alerts use it). Never throws back into the caller. */
export function setErrorListener(fn: ErrorListener | null) {
  onError = fn;
}

function write(level: Level, msg: string, data?: Record<string, unknown>) {
  if (level === "error" && onError) {
    try {
      onError(msg, data ?? {});
    } catch {
      // an alert must never break the code that logged
    }
  }
  if (ORDER[level] < minLevel) return;
  const fields = data
    ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, k === "err" ? serializeError(v) : v]))
    : {};
  const out = level === "error" || level === "warn" ? process.stderr : process.stdout;
  if (json) {
    out.write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }) + "\n");
  } else {
    const extra = Object.keys(fields).length ? " " + JSON.stringify(fields) : "";
    out.write(`${level.toUpperCase().padEnd(5)} ${msg}${extra}\n`);
  }
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) => write("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => write("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => write("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => write("error", msg, data),
};
