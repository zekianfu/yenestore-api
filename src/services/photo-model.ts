/**
 * The process that tells what a photo looks like (src/photo/child.ts): its model file, its start,
 * its stop, and one question at a time with a limit on waiting. Nothing here can stop the server:
 * without the file, the memory or the process, photo search is simply not there.
 */
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../env";
import { log } from "../lib/logger";
import type { Answer, Ask } from "../photo/words";

/** DINOv2 small (Meta, Apache 2.0), 24 MB: this very file and no other. */
const MODEL_SHA = "3afdc8bc63b50558d6e5770f5b799bb82455c2311183a2de43803f343a29d917";
const MODEL_BYTES = 24_451_943;
/** It uses up to about 220 MB; the rest is the server's own room to breathe. */
const ROOM_NEEDED = 350 * 1024 * 1024;
const ANSWER_WITHIN_MS = 15_000;
const START_WITHIN_MS = 60_000;
/** Stopping sooner than this after it started counts as a failure, like not starting. */
const HEALTHY_MS = 10 * 60_000;
/** More people than this at once are asked to try again. */
const MOST_WAITING = 8;

/** Bundled as dist/photo/child.js beside dist/src; read as it is in development and tests. */
const AS_IS = import.meta.url.endsWith(".ts");
const CHILD = fileURLToPath(new URL(`../photo/child${AS_IS ? ".ts" : ".js"}`, import.meta.url));
/**
 * Left alone, Node makes a second, faster copy of the engine while it works, which takes 240 MB more
 * for a few seconds. Without it a photo takes 0.6 instead of 0.4 seconds, and the process never goes
 * past about 220 MB (measured in the Docker image over 250 photos, 2 Jan 2027).
 */
const FLAGS = ["--max-old-space-size=96", "--liftoff-only"];
if (AS_IS) FLAGS.push("--import", "tsx");

interface Running {
  process: ChildProcess;
  ready: boolean;
  asked: Map<number, { done: (a: Answer) => void; failed: (e: Error) => void }>;
}
let running: Running | null = null;
let starting: Promise<void> | null = null;
let notBefore = 0;
let failures = 0;
let count = 0;
/** Changes with every start: what the process was told before is gone with it. */
let life = 0;
export const modelLife = () => life;

export const modelReady = () => running?.ready === true;

async function modelFile(): Promise<string> {
  const file = path.join(os.tmpdir(), `yenestore-photo-${MODEL_SHA.slice(0, 16)}.onnx`);
  const right = (b: Buffer) => createHash("sha256").update(b).digest("hex") === MODEL_SHA;
  const have = await readFile(file).catch(() => null);
  if (have && right(have)) return file;
  const res = await fetch(env.PHOTO_MODEL_URL, { signal: AbortSignal.timeout(5 * 60_000) });
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!res.ok || !res.body) throw new Error(`photo model not fetched: ${res.status}`);
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MODEL_BYTES) throw new Error("photo model: not the expected file");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!right(bytes)) throw new Error("photo model: not the expected file");
  const part = `${file}.${process.pid}`;
  try {
    await writeFile(part, bytes, { mode: 0o600 });
    await rename(part, file);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
  return file;
}

/** Starts it unless it runs or failed a moment ago. Never throws; `modelReady` says if it worked. */
export function startModel(): Promise<void> {
  if (running || Date.now() < notBefore) return Promise.resolve();
  return (starting ??= start()
    .then(
      () => {
        log.info("photo search is ready");
      },
      (err: unknown) => {
        stopModel();
        failures += 1;
        const minutes = Math.min(60, 5 * 2 ** (failures - 1));
        notBefore = Date.now() + minutes * 60_000;
        log.warn("photo search did not start", { err, tryAgainInMinutes: minutes });
      },
    )
    .finally(() => {
      starting = null;
    }));
}

async function start() {
  // The room left in this container (or machine). Other systems count it too differently to judge.
  const room = process.availableMemory();
  if (process.platform === "linux" && room < ROOM_NEEDED)
    throw new Error(`not enough free memory: ${Math.round(room / 1e6)} MB`);
  const model = await modelFile();
  const child = fork(CHILD, [model], {
    execArgv: FLAGS,
    env: {},
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const mine: Running = { process: child, ready: false, asked: new Map() };
  let since = 0;
  running = mine;
  life += 1;
  await new Promise<void>((resolve, reject) => {
    const slow = setTimeout(() => reject(new Error("took too long to start")), START_WITHIN_MS);
    child.on("message", (a: Answer) => {
      if (a.n === 0) {
        clearTimeout(slow);
        mine.ready = true;
        since = Date.now();
        resolve();
        return;
      }
      const q = mine.asked.get(a.n);
      mine.asked.delete(a.n);
      if (a.failed) q?.failed(new Error(a.failed));
      else q?.done(a);
    });
    const gone = (why: string) => {
      clearTimeout(slow);
      const wasReady = mine.ready;
      mine.ready = false;
      for (const q of mine.asked.values()) q.failed(new Error("photo process stopped"));
      mine.asked.clear();
      if (running === mine) {
        // Nobody asked it to stop: a moment's rest, then the next round starts it again.
        running = null;
        if (wasReady) {
          failures = Date.now() - since > HEALTHY_MS ? 1 : failures + 1;
          const minutes = Math.min(60, 2 ** (failures - 1));
          notBefore = Date.now() + minutes * 60_000;
          log.warn("photo process stopped by itself", { why, tryAgainInMinutes: minutes });
        }
      }
      reject(new Error(`photo process stopped: ${why}`));
    };
    child.on("error", (err) => gone(err.message));
    child.on("exit", (code, signal) => gone(signal ?? String(code)));
  });
}

export function stopModel() {
  const r = running;
  running = null;
  if (r) {
    r.ready = false;
    r.process.kill("SIGKILL");
  }
}

/** For tests: as if nothing had failed before. */
export function forgetFailures() {
  failures = 0;
  notBefore = 0;
}

type Question = Ask extends infer A ? (A extends Ask ? Omit<A, "n"> : never) : never;

/** One question. Null when it isn't there, is too busy or took too long (then it is stopped). */
export async function askModel(what: Question): Promise<Answer | null> {
  const r = running;
  if (!r?.ready || r.asked.size >= MOST_WAITING) return null;
  const n = ++count;
  let slow: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Answer>((done, failed) => {
      r.asked.set(n, { done, failed });
      // It answers one at a time: those before this one have their time too.
      const within = ANSWER_WITHIN_MS * r.asked.size;
      slow = setTimeout(() => {
        // It is stuck, and so would be everything asked after this.
        r.process.kill("SIGKILL");
        failed(new Error("took too long"));
      }, within);
      r.process.send({ ...what, n } as Ask, (err) => err && failed(err));
    });
  } catch (err) {
    log.warn("photo question not answered", { about: what.do, err });
    return null;
  } finally {
    clearTimeout(slow);
    r.asked.delete(n);
  }
}
