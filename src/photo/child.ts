/**
 * What a picture looks like, as 384 small numbers: pictures that look alike have numbers alike.
 *
 * This runs as its own process (services/photo-model.ts starts it, only while photo search is on),
 * so its memory and its work are never the server's: it comes last for the processor, goes first
 * when memory runs out, and is simply started again. It gets no settings and no keys, reads only the
 * model's file, and keeps the numbers of the shops' photos in memory to compare with.
 */
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { env, InferenceSession, Tensor } from "onnxruntime-web";
import { NUMBERS, SIDE, type Answer, type Ask } from "./words";

try {
  os.setPriority(19);
} catch {
  // Not allowed here: the work is small enough without.
}
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux.
}
// The server stopped: nothing to do here any more.
process.on("disconnect", () => process.exit(0));

env.wasm.numThreads = 1;
const MEAN = [0.485, 0.456, 0.406];
const SPREAD = [0.229, 0.224, 0.225];

async function numbersOf(session: InferenceSession, rgb: Uint8Array): Promise<Int8Array> {
  const n = SIDE * SIDE;
  if (rgb.length !== n * 3) throw new Error("wrong size");
  const x = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++)
    for (let i = 0; i < n; i++) x[c * n + i] = (rgb[i * 3 + c]! / 255 - MEAN[c]!) / SPREAD[c]!;
  const out = await session.run({ pixel_values: new Tensor("float32", x, [1, 3, SIDE, SIDE]) });
  const all = out.last_hidden_state!;
  // The first of its rows is about the whole picture.
  const v = (all.data as Float32Array).slice(0, NUMBERS);
  all.dispose();
  const most = v.reduce((m, a) => Math.max(m, Math.abs(a)), 0) || 1;
  return Int8Array.from(v, (a) => Math.round((a / most) * 127));
}

/** Every photo of the shops known so far, side by side. */
const place = new Map<number, number>();
let ids = new Int32Array(1024);
let rows = new Int8Array(1024 * NUMBERS);
let lengths = new Float32Array(1024);
const lengthOf = (v: Int8Array) => Math.sqrt(v.reduce((s, a) => s + a * a, 0)) || 1;

function add(id: number, v: Int8Array) {
  let at = place.get(id);
  if (at === undefined) {
    at = place.size;
    if (at === ids.length) {
      const more = at * 2;
      const [i, r, l] = [new Int32Array(more), new Int8Array(more * NUMBERS), new Float32Array(more)];
      i.set(ids);
      r.set(rows);
      l.set(lengths);
      [ids, rows, lengths] = [i, r, l];
    }
    place.set(id, at);
    ids[at] = id;
  }
  rows.set(v, at * NUMBERS);
  lengths[at] = lengthOf(v);
}

function near(v: Int8Array, least: number, most: number) {
  const own = lengthOf(v);
  const found: { id: number; alike: number }[] = [];
  for (let i = 0; i < place.size; i++) {
    let sum = 0;
    for (let k = 0, at = i * NUMBERS; k < NUMBERS; k++) sum += v[k]! * rows[at + k]!;
    const alike = sum / (own * lengths[i]!);
    if (alike >= least) found.push({ id: ids[i]!, alike });
  }
  return found.sort((a, b) => b.alike - a.alike || b.id - a.id).slice(0, most);
}

const tell = (a: Answer) => process.send?.(a);
const session = await InferenceSession.create(readFileSync(process.argv[2]!), {
  executionProviders: ["wasm"],
  enableCpuMemArena: false,
  enableMemPattern: false,
});
process.on("message", async (ask: Ask) => {
  try {
    if (ask.do === "read") tell({ n: ask.n, numbers: await numbersOf(session, ask.rgb) });
    else if (ask.do === "near") tell({ n: ask.n, found: near(ask.numbers, ask.least, ask.most) });
    else {
      for (const [id, numbers] of ask.photos) add(id, numbers);
      tell({ n: ask.n });
    }
  } catch (err) {
    tell({ n: ask.n, failed: err instanceof Error ? err.message.slice(0, 200) : "failed" });
  }
});
tell({ n: 0 });
