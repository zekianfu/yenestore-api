import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { applications, outbox, platformStaff } from "../db/schema";
import { bearer, makeUser, resetDb } from "../test/fixtures";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

// Storage is not running in tests: pretend these keys were uploaded, and record deletions.
const uploaded = new Set<string>();
const deleted: string[] = [];
let headDelayMs = 0;
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    paperExists: async (key: string) => {
      if (headDelayMs) await new Promise((r) => setTimeout(r, headDelayMs));
      return uploaded.has(key);
    },
    deletePapers: async (keys: string[]) => void deleted.push(...keys),
    createPaperUpload: async (id: number, kind: string) => ({
      url: "https://upload.test",
      fields: {},
      key: `a/${id}/${kind}/00000000-0000-4000-8000-000000000001.webp`,
    }),
  };
});

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const paper = (id: number, kind: string, n = 1) =>
  `a/${id}/${kind}/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.webp`;

type View = {
  application: { id: number; status: string; hasProof: boolean; proof: string | null } | null;
  missing: string[];
  phoneOk: boolean;
};
const save = async (u: User, patch: Record<string, unknown>) => call("/v1/apply", as(u, "PUT", patch));
const saved = async (u: User, patch: Record<string, unknown>) => {
  const res = await save(u, patch);
  expect(res.status).toBe(200);
  return (await res.json()) as View;
};
const submit = (u: User) => call("/v1/apply/submit", as(u, "POST", { agree: true }));

let seller: User, admin: User;

/** A complete application with a licence, ready to send. */
async function complete(u: User) {
  const v = await saved(u, {
    shopName: "  Bole   Mobile ",
    shopType: "phones",
    city: "Addis Ababa",
    area: "Bole",
    proof: "licence",
    tin: "0012345678",
    lat: 9.0108,
    lng: 38.7613,
  });
  const key = paper(v.application!.id, "licence");
  uploaded.add(key);
  return saved(u, { proofKey: key });
}

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  uploaded.clear();
  deleted.length = 0;
  headDelayMs = 0;
  [seller, admin] = await Promise.all([makeUser({ name: "Abebe" }), makeUser()]);
  await db.insert(platformStaff).values({ userId: admin!.id, role: "super_admin" });
});

async function enableStrictSignup() {
  for (const k of [
    "signup_proof",
    "signup_tin",
    "signup_pin",
    "signup_shop_photo",
    "signup_review",
    "signup_terms",
    "signup_approval",
    "signup_reapply_wait",
  ] as const) {
    await setSwitch(admin!.id, k, true, null);
  }
}

describe("simple default sign-up (optional checks off)", () => {
  it("creates the shop right away with just name, kind, city, and verified phone", async () => {
    const first = await saved(seller!, { shopName: "Bole Mobile", shopType: "phones", city: "Addis Ababa" });
    expect(first.application!.status).toBe("draft");
    expect(first.missing).toEqual([]);

    const res = await call("/v1/apply/submit", as(seller!, "POST", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as View & { approvedCode: string | null };
    expect(body.application!.status).toBe("approved");
    expect(body.approvedCode).toBeTruthy();
  });

  it("lets a declined applicant apply again immediately when the 30-day wait is off", async () => {
    await saved(seller!, { shopName: "First Shop", shopType: "phones", city: "Addis Ababa" });
    await db.update(applications).set({
      status: "declined",
      decidedAt: sql`now() - interval '1 hour'`,
      decisionNote: "Try again",
    });
    const again = await saved(seller!, { shopName: "Second Shop" });
    expect(again.application!.status).toBe("draft");
  });

  it("hides an old approved application after its shop is closed", async () => {
    await saved(seller!, { shopName: "Old Shop", shopType: "phones", city: "Addis Ababa" });
    const created = await call("/v1/apply/submit", as(seller!, "POST", {}));
    expect(created.status).toBe(200);
    await db.execute(sql`update shops set status = 'closed'`);
    const fresh = (await (await call("/v1/apply", as(seller!))).json()) as View;
    expect(fresh.application).toBeNull();
  });
});

describe("applying, step by step (with strict sign-up switches on)", () => {
  beforeEach(async () => {
    await enableStrictSignup();
  });
  it("saves each step, says what is missing, and sends once everything is there", async () => {
    const empty = (await (await call("/v1/apply", as(seller!))).json()) as View & { cities: string[] };
    expect(empty.application).toBeNull();
    expect(empty.cities).toContain("Addis Ababa");

    const first = await saved(seller!, { shopName: "Bole Mobile", shopType: "phones", city: "Addis Ababa" });
    expect(first.application!.status).toBe("draft");
    expect(first.missing).toEqual(["proof"]);

    // The papers come after choosing licence or ID; the TIN goes with a licence.
    const before = await call(
      "/v1/apply/uploads",
      as(seller!, "POST", { kind: "licence", contentType: "image/webp" }),
    );
    expect(before.status).toBe(422);
    expect((await saved(seller!, { proof: "licence" })).missing).toEqual(["proof", "tin"]);

    expect((await save(seller!, { tin: "12345" })).status).toBe(422);
    expect((await save(seller!, { lat: 51.5, lng: -0.12 })).status).toBe(422);
    expect((await submit(seller!)).status).toBe(422);

    const done = await complete(seller!);
    expect(done.missing).toEqual([]);
    const res = await submit(seller!);
    expect(res.status).toBe(200);
    expect(((await res.json()) as View).application!.status).toBe("submitted");

    const [row] = await db.select().from(applications);
    expect(row!.shopName).toBe("Bole Mobile");
    expect(row!.phone).toBe(seller!.phone);
    expect(row!.agreedAt).not.toBeNull();

    const messages = await db.select().from(outbox);
    expect(messages.find((m) => m.chatId === seller!.id)).toBeTruthy();
    expect((messages.find((m) => m.chatId === admin!.id)!.payload as { text: string }).text).toBe(
      "New shop request: Bole Mobile (Addis Ababa).",
    );

    // Sent: nothing changes until it's checked.
    expect((await save(seller!, { shopName: "Other" })).status).toBe(409);
    expect((await submit(seller!)).status).toBe(409);
  });

  it("the shop's pin is optional, and can be taken away again", async () => {
    await complete(seller!);
    const cleared = await saved(seller!, { lat: null, lng: null });
    expect(cleared.missing).toEqual([]);
    const [row] = await db.select().from(applications);
    expect(row!.lat).toBeNull();
    expect(row!.lng).toBeNull();
    expect((await submit(seller!)).status).toBe(200);
  });

  it("must agree to the terms", async () => {
    await complete(seller!);
    expect((await call("/v1/apply/submit", as(seller!, "POST", {}))).status).toBe(422);
    expect((await call("/v1/apply/submit", as(seller!, "POST", { agree: false }))).status).toBe(422);
  });

  it("a home seller with no licence sends an ID photo; no TIN needed", async () => {
    const v = await saved(seller!, {
      shopName: "Home Bakes",
      shopType: "general",
      city: "Adama",
      proof: "id",
      lat: 8.54,
      lng: 39.27,
    });
    const key = paper(v.application!.id, "id");
    uploaded.add(key);
    expect((await saved(seller!, { proofKey: key })).missing).toEqual([]);
    expect((await submit(seller!)).status).toBe(200);
    const alert = (await db.select().from(outbox).where(eq(outbox.chatId, admin!.id)))[0]!;
    expect((alert.payload as { text: string }).text).toContain("No licence, ID photo instead.");
  });

  it("switching licence ↔ ID starts that photo again and deletes the old one", async () => {
    const v = await complete(seller!);
    const old = paper(v.application!.id, "licence");
    const after = await saved(seller!, { proof: "id" });
    expect(after.application!.hasProof).toBe(false);
    expect(deleted).toEqual([old]);
  });
});

describe("papers are checked", () => {
  it("refuses a photo of another application, of the wrong kind, or that never arrived", async () => {
    const other = await makeUser();
    const mine = await saved(seller!, { proof: "licence" });
    const theirs = await saved(other, { proof: "licence" });
    const id = mine.application!.id;
    const foreign = paper(theirs.application!.id, "licence");
    const wrongKind = paper(id, "id");
    const missingFile = paper(id, "licence", 2);
    uploaded.add(foreign).add(wrongKind);
    for (const key of [foreign, wrongKind, missingFile, "s/1/p/x.webp", "../../etc"])
      expect((await save(seller!, { proofKey: key })).status).toBe(422);
    expect((await saved(seller!, {})).application!.hasProof).toBe(false);
  });
});

describe("saves sent together", () => {
  it("switching to licence while an ID photo is being attached never leaves an ID photo on a licence", async () => {
    const v = await saved(seller!, { proof: "id" });
    const id = v.application!.id;
    headDelayMs = 25; // the storage check is slow, as on a real network
    for (let n = 1; n <= 6; n++) {
      await saved(seller!, { proof: "id" });
      const key = paper(id, "id", n);
      uploaded.add(key);
      await Promise.all([save(seller!, { proofKey: key }), save(seller!, { proof: "licence" })]);
      const [row] = await db.select().from(applications).where(eq(applications.id, id));
      if (row!.proofKey) expect(row!.proofKey.split("/")[2]).toBe(row!.proof);
    }
  });
});

describe("who can apply", () => {
  it("a phone not shared from Telegram, or an anonymous +888 number, is not enough", async () => {
    const noPhone = await makeUser({ phone: null });
    expect((await complete(noPhone)).missing).toEqual(["phone"]);
    expect((await submit(noPhone)).status).toBe(422);
    const anon = await makeUser({ phone: "+88812345678" });
    expect((await complete(anon)).missing).toEqual(["phone"]);
  });

  it("one open application per person, even when the first saves arrive together", async () => {
    const results = await Promise.all([1, 2, 3, 4].map((n) => save(seller!, { area: `Area ${n}` })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await db.select().from(applications)).toHaveLength(1);
  });

  it("after a decline, a new application can start only after 30 days (when wait switch is on)", async () => {
    await enableStrictSignup();
    await complete(seller!);
    await submit(seller!);
    await db.update(applications).set({
      status: "declined",
      decidedAt: sql`now() - interval '29 days'`,
      decisionNote: "Not a real shop",
    });
    const waiting = await save(seller!, { shopName: "Again" });
    expect(waiting.status).toBe(409);
    const view = (await (await call("/v1/apply", as(seller!))).json()) as {
      application: { status: string; decisionNote: string; reapplyAfter: string };
    };
    expect(view.application).toMatchObject({ status: "declined", decisionNote: "Not a real shop" });
    expect(new Date(view.application.reapplyAfter).getTime()).toBeGreaterThan(Date.now());

    await db.update(applications).set({ decidedAt: sql`now() - interval '31 days'` });
    const again = await saved(seller!, { shopName: "Again" });
    expect(again.application!.status).toBe("draft");
    expect(await db.select().from(applications)).toHaveLength(2);
  });

  it("each person sees only their own application", async () => {
    await complete(seller!);
    const other = await makeUser();
    const theirs = (await (await call("/v1/apply", as(other))).json()) as View;
    expect(theirs.application).toBeNull();
  });
});
