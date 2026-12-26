/**
 * Daily database backup (R7): one server copy a day runs pg_dump and saves the file in the
 * private bucket under db-backups/, then removes backups older than 14 days (the newest 3 always
 * stay). A failure is an error line, so it reaches the alert list; the next try is 2 hours later.
 *
 * The password never goes on the command line (where other processes could read it): pg_dump
 * gets it through PGPASSWORD. The file is written to a private temporary folder and removed.
 */
import { spawn } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { env } from "../env";
import { log } from "../lib/logger";

export const BACKUP_PREFIX = "db-backups/";
const TURN_KEY = "backup_turn";
const KEEP_DAYS = 14;
const KEEP_AT_LEAST = 3;
const DUMP_TIMEOUT_MS = 30 * 60_000;

let client: S3Client | null = null;
function storage(): { s3: S3Client; bucket: string } {
  const bucket = env.S3_PRIVATE_BUCKET;
  if (!bucket || !env.S3_ENDPOINT) throw new Error("backups need S3_PRIVATE_BUCKET and S3_ENDPOINT");
  client ??= new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
    // A database file can take minutes to upload, unlike a photo.
    requestHandler: { connectionTimeout: 10_000, requestTimeout: 15 * 60_000 },
    maxAttempts: 3,
  });
  return { s3: client, bucket };
}

/** Connection details for pg_dump / pg_restore: the address without its password, plus env. */
export function pgConnection(url: string): { url: string; env: Record<string, string> } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = "";
  const extra: Record<string, string> = { PGCONNECT_TIMEOUT: "15" };
  if (password) extra.PGPASSWORD = password;
  if (env.DATABASE_SSL !== "disable") extra.PGSSLMODE = env.DATABASE_SSL;
  // verify-full checks the server's certificate against the system's trusted list, as the app does.
  if (env.DATABASE_SSL === "verify-full") extra.PGSSLROOTCERT = "system";
  return { url: u.toString(), env: extra };
}

/** Runs a program to the end; rejects with its first error line. */
export function run(bin: string, args: string[], extraEnv: Record<string, string>, timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, {
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else {
        const first = stderr.split("\n").find((l) => l.trim()) ?? "";
        reject(new Error(`${bin} stopped (${signal ?? `code ${code}`}): ${first.slice(0, 200)}`));
      }
    });
  });
}

/** Takes today's turn when the last good backup is 23+ hours old and no copy started one lately. */
export async function takeTurn(): Promise<boolean> {
  const rows = await db.execute(sql`
    insert into platform_settings (key, value) values (${TURN_KEY}, jsonb_build_object('started', now()))
    on conflict (key) do update
      set value = platform_settings.value || jsonb_build_object('started', now()), updated_at = now()
      where coalesce((platform_settings.value ->> 'done')::timestamptz, 'epoch') < now() - interval '23 hours'
        and coalesce((platform_settings.value ->> 'started')::timestamptz, 'epoch') < now() - interval '2 hours'
    returning key`);
  return rows.length > 0;
}

export async function markDone(key: string, bytes: number) {
  await db.execute(sql`
    update platform_settings
    set value = value || jsonb_build_object('done', now(), 'key', ${key}::text, 'bytes', ${bytes}::bigint),
        updated_at = now()
    where key = ${TURN_KEY}`);
}

/** All saved backups, oldest first. */
export async function listBackups(): Promise<Array<{ key: string; modified: Date; size: number }>> {
  const { s3, bucket } = storage();
  const out: Array<{ key: string; modified: Date; size: number }> = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: BACKUP_PREFIX, ContinuationToken: token }),
    );
    for (const o of page.Contents ?? [])
      if (o.Key && o.LastModified) out.push({ key: o.Key, modified: o.LastModified, size: o.Size ?? 0 });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** Which backups to remove: older than 14 days, never one of the newest 3. */
export function backupsToRemove(all: Array<{ key: string; modified: Date }>, now = Date.now()): string[] {
  const keep = new Set(all.slice(-KEEP_AT_LEAST).map((b) => b.key));
  return all
    .filter((b) => !keep.has(b.key) && now - b.modified.getTime() > KEEP_DAYS * 24 * 60 * 60_000)
    .map((b) => b.key);
}

/** Makes one backup now and saves it. Returns where it went. */
export async function runBackup(): Promise<{ key: string; bytes: number; removed: number }> {
  const { s3, bucket } = storage();
  const dir = await fs.mkdtemp(join(tmpdir(), "yene-backup-"));
  const file = join(dir, "db.dump");
  try {
    const conn = pgConnection(env.DATABASE_URL);
    await run(
      env.PG_DUMP_PATH,
      ["--format=custom", "--no-owner", "--no-privileges", "--file", file, "--dbname", conn.url],
      conn.env,
      DUMP_TIMEOUT_MS,
    );
    const { size } = await fs.stat(file);
    if (size < 1024) throw new Error(`the backup file is only ${size} bytes`);
    const stamp = new Date().toISOString().slice(0, 16).replace(":", "-");
    const key = `${BACKUP_PREFIX}yenestore-${stamp}Z.dump`;
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: createReadStream(file),
        ContentLength: size,
        ContentType: "application/octet-stream",
      }),
    );
    const old = backupsToRemove(await listBackups());
    if (old.length)
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: old.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    return { key, bytes: size, removed: old.length };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Downloads one backup into a file (for the restore check). */
export async function downloadBackup(key: string, file: string): Promise<void> {
  const { s3, bucket } = storage();
  const got = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!got.Body) throw new Error("empty backup");
  await fs.writeFile(file, got.Body as NodeJS.ReadableStream);
}

/** The runner calls this every 10 minutes; at most one copy a day makes the backup. */
export async function maybeBackup(): Promise<void> {
  if (!env.BACKUP_ENABLED) return;
  try {
    if (!(await takeTurn())) return;
    const r = await runBackup();
    await markDone(r.key, r.bytes);
    log.info("daily backup saved", r);
  } catch (err) {
    log.error("daily backup failed", { err });
  }
}
