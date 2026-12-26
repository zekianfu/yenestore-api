/**
 * Load test (R4). Plays many Telegram buyers at once against a LOCAL API copy that runs on the
 * separate yenestore_perf database with a made-up bot token. No new libraries: Node's fetch only.
 *
 *   PERF_TOKEN=<same made-up token as the API copy> npx tsx scripts/perf/load.mts [stages] [seconds]
 *   stages: comma list of how many buyers at once, default 25,100,300
 */
import { signInitData } from "../../src/lib/telegram/init-data";

const API = process.env.PERF_API ?? "http://127.0.0.1:4102";
const TOKEN = process.env.PERF_TOKEN ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(API)) throw new Error("refusing: PERF_API must be local");
if (!TOKEN.startsWith("0:perf")) throw new Error("refusing: PERF_TOKEN must be the made-up 0:perf… token");

const STAGES = (process.argv[2] ?? "25,100,300").split(",").map(Number);
const SECONDS = Number(process.argv[3] ?? 40);
const SHOPS = 300;
const BUYERS = 60_000;

type Sample = { ms: number; status: number };
const samples = new Map<string, Sample[]>();
let ipSeq = 0;
const nextIp = () => {
  ipSeq += 1;
  return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};
const rnd = (n: number) => Math.floor(Math.random() * n);

async function call(
  label: string,
  path: string,
  opts: { token?: string; ip: string; body?: unknown; method?: string },
) {
  const t0 = performance.now();
  let status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- answers of many shapes, read loosely
  let json: any = null;
  try {
    const res = await fetch(API + path, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: {
        "x-forwarded-for": opts.ip,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch {
    status = 0; // network error or 30 s timeout
  }
  const list = samples.get(label) ?? [];
  list.push({ ms: performance.now() - t0, status });
  samples.set(label, list);
  return { status, json };
}

async function signIn(uid: number, ip: string, startParam?: string) {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: uid, first_name: `Buyer${uid}`, allows_write_to_pm: true }),
  };
  if (startParam) fields.start_param = startParam;
  const r = await call("POST /session", "/v1/session", {
    ip,
    body: { initData: signInitData(fields, TOKEN) },
  });
  return r.status === 200 ? (r.json.token as string) : null;
}

/** One buyer visit: market home → search → shop → products → product → similar → reviews → cart → (30%) order. */
async function buyerVisit() {
  const ip = nextIp();
  const uid = 10_000_001 + rnd(BUYERS);
  const code = `perf-shop-${1 + rnd(SHOPS)}`;
  const token = await signIn(uid, ip, code);
  if (!token) return;
  const o = { token, ip };
  await call("GET /market", "/v1/market", o);
  await call(
    "GET /market/search",
    `/v1/market/search?q=${["iphone", "galaxy", "shirt", "model 12"][rnd(4)]}`,
    o,
  );
  await call("GET /shops/:code", `/v1/shops/${code}`, o);
  const list = await call("GET /shops/:code/products", `/v1/shops/${code}/products`, o);
  const items: Array<{ publicId?: string }> = list.json?.products ?? list.json?.items ?? [];
  const pick = items[rnd(Math.max(items.length, 1))];
  if (!pick?.publicId) return;
  const p = await call("GET product", `/v1/shops/${code}/products/${pick.publicId}`, o);
  await call("GET similar", `/v1/shops/${code}/products/${pick.publicId}/similar`, o);
  await call("GET reviews", `/v1/shops/${code}/reviews`, o);
  const v = p.json?.variants?.[0];
  if (!v) return;
  await call("POST cart", `/v1/shops/${code}/cart`, { ...o, body: { variantIds: [v.id] } });
  if (Math.random() < 0.3) {
    const clientKey = `perf${Date.now()}${rnd(1e9)}`.slice(0, 40).padEnd(16, "x");
    const r = await call("POST order", `/v1/shops/${code}/orders`, {
      ...o,
      body: {
        items: [{ variantId: v.id, qty: 1, priceSantim: v.priceSantim }],
        fulfilment: "pickup",
        clientKey,
      },
    });
    if (r.status === 201) await call("GET order", `/v1/shops/${code}/orders/${r.json.publicId}`, o);
    await call("GET /market/orders", "/v1/market/orders", o);
  }
}

/** A shop owner checking their orders. */
async function ownerVisit() {
  const ip = nextIp();
  const n = 1 + rnd(SHOPS);
  const token = await signIn(20_000_000 + n, ip);
  if (!token) return;
  await call("GET /manage orders", `/v1/manage/perf-shop-${n}/orders`, { token, ip });
}

function pct(sorted: number[], p: number) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! : 0;
}

function report(title: string, secs: number) {
  console.log(`\n=== ${title} ===`);
  console.log(
    "route".padEnd(22),
    "count".padStart(6),
    "p50".padStart(6),
    "p95".padStart(6),
    "p99".padStart(6),
    "max".padStart(6),
    " not-ok",
  );
  let total = 0;
  for (const [label, list] of [...samples].sort()) {
    total += list.length;
    const ms = list.map((s) => s.ms).sort((a, b) => a - b);
    const bad = new Map<number, number>();
    for (const s of list)
      if (s.status < 200 || s.status >= 300) bad.set(s.status, (bad.get(s.status) ?? 0) + 1);
    console.log(
      label.padEnd(22),
      String(list.length).padStart(6),
      ...[50, 95, 99, 100].map((p) => String(Math.round(pct(ms, p))).padStart(6)),
      " " + ([...bad].map(([k, v]) => `${k}×${v}`).join(" ") || "-"),
    );
  }
  console.log(`requests per second: ${Math.round(total / secs)}`);
}

async function stage(users: number, secs: number) {
  samples.clear();
  const until = Date.now() + secs * 1000;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: users }, async (_, i) => {
      while (Date.now() < until) await (i % 20 === 0 ? ownerVisit() : buyerVisit());
    }),
  );
  report(`${users} at once for ${secs} s`, (Date.now() - t0) / 1000);
}

/** The heavy staff pages, one at a time, while nothing else runs. */
async function adminPages() {
  samples.clear();
  const ip = nextIp();
  const token = await signIn(30_000_001, ip);
  if (!token) throw new Error("admin sign-in failed");
  for (let i = 0; i < 5; i++) {
    await call("GET /admin/dashboard", "/v1/admin/dashboard", { token, ip });
    await call("GET /admin/orders", "/v1/admin/orders", { token, ip });
    await call("GET /admin/orders?q", `/v1/admin/orders?q=Buyer%201000${i}`, { token, ip });
    await call("GET /admin/reports 90d", "/v1/admin/reports?from=2026-09-27&to=2026-12-25", { token, ip });
    await call("GET /admin/shops", "/v1/admin/shops", { token, ip });
  }
  report("staff pages (alone, 5 times each)", 1);
}

/** N different buyers order the same item at the same instant (stock must never go below zero). */
async function oversell(code: string, variantId: number, priceSantim: number, n: number) {
  samples.clear();
  const buyers = await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const ip = nextIp();
      return { ip, token: await signIn(10_050_001 + i, ip, code) };
    }),
  );
  const codes = new Map<string, number>();
  await Promise.all(
    buyers.map(async ({ ip, token }, i) => {
      if (!token) return;
      const r = await call("POST order (last units)", `/v1/shops/${code}/orders`, {
        token,
        ip,
        body: {
          items: [{ variantId, qty: 1, priceSantim }],
          fulfilment: "pickup",
          clientKey: `oversell-${i}-${Date.now()}`.padEnd(16, "x"),
        },
      });
      const key =
        r.status === 201 ? "201 placed" : `${r.status} ${r.json?.error?.code ?? r.json?.code ?? "?"}`;
      codes.set(key, (codes.get(key) ?? 0) + 1);
    }),
  );
  report(`${n} buyers, one item, at the same instant`, 1);
  console.log("answers:", Object.fromEntries(codes));
}

async function main() {
  if (process.argv[2] === "oversell") {
    const [, , , code, variantId, price, n] = process.argv;
    await oversell(code!, Number(variantId), Number(price), Number(n));
    return;
  }
  console.log(`API ${API}, stages ${STAGES.join(", ")}, ${SECONDS} s each`);
  await adminPages();
  for (const n of STAGES) await stage(n, SECONDS);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
