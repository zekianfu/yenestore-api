import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import {
  applications,
  auditLog,
  branches,
  outbox,
  platformStaff,
  shopCodes,
  shopMembers,
  shops,
} from "../db/schema";
import { bearer, makeShop, makeUser, resetDb } from "../test/fixtures";
import { codeCandidates } from "./admin-applications";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

// Storage is not running in tests: pretend uploaded keys exist and serve a tiny picture.
const uploaded = new Set<string>();
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  const { ApiError } = await import("../lib/errors");
  return {
    ...real,
    paperExists: async (key: string) => uploaded.has(key),
    deletePapers: async () => {},
    prunePapers: async () => {},
    readPaper: async (key: string) => {
      if (!uploaded.has(key)) throw new ApiError(404, "not_found", "Photo not found.");
      return { body: new Blob([new Uint8Array([1, 2, 3])]).stream(), type: "image/webp", size: 3 };
    },
  };
});

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const paper = (id: number, kind: string) => `a/${id}/${kind}/00000000-0000-4000-8000-000000000001.webp`;

/** A sent application with a licence. Returns its id. */
async function sendApplication(u: User, over: Record<string, unknown> = {}) {
  const res = await call(
    "/v1/apply",
    as(u, "PUT", {
      shopName: "Bole Mobile",
      shopType: "phones",
      city: "Addis Ababa",
      area: "Bole",
      proof: "licence",
      tin: "0012345678",
      lat: 9.0108,
      lng: 38.7613,
      ...over,
    }),
  );
  expect(res.status).toBe(200);
  const id = ((await res.json()) as { application: { id: number } }).application.id;
  const proof = (over.proof as string | undefined) ?? "licence";
  uploaded.add(paper(id, proof));
  expect((await call("/v1/apply", as(u, "PUT", { proofKey: paper(id, proof) }))).status).toBe(200);
  expect((await call("/v1/apply/submit", as(u, "POST", { agree: true }))).status).toBe(200);
  return id;
}

type Request = {
  id: number;
  status: string;
  shopName: string;
  applicant: { firstName: string; phone: string | null };
  checks: { phoneShared: boolean; phoneUsedBy: string[]; tinUsedBy: string[]; missing: string[] };
  suggestedCode: string | null;
  shop: { code: string; status: string } | null;
  decidedBy: string | null;
  decisionNote: string | null;
};
const open = async (u: User, id: number) => {
  const res = await call(`/v1/admin/requests/${id}`, as(u));
  expect(res.status).toBe(200);
  return (await res.json()) as Request;
};
const messagesTo = async (u: User) =>
  (await db.select().from(outbox).where(eq(outbox.chatId, u.id))).map(
    (m) => m.payload as { text: string; reply_markup?: { inline_keyboard: Array<Array<{ url: string }>> } },
  );

let seller: User, admin: User, reviewer: User, support: User, buyer: User;

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  uploaded.clear();
  [seller, admin, reviewer, support, buyer] = await Promise.all([
    makeUser({ name: "Selam" }),
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Rahel" }),
    makeUser(),
    makeUser(),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin!.id, role: "super_admin" },
    { userId: reviewer!.id, role: "reviewer" },
    { userId: support!.id, role: "support" },
  ]);
  for (const k of [
    "signup_proof",
    "signup_tin",
    "signup_terms",
    "signup_approval",
    "signup_reapply_wait",
  ] as const)
    await setSwitch(admin!.id, k, true, null);
});

describe("who can review", () => {
  it("super admin and reviewers only; support, buyers and shop owners are refused", async () => {
    const id = await sendApplication(seller!);
    for (const u of [admin!, reviewer!])
      expect((await call(`/v1/admin/requests/${id}`, as(u))).status).toBe(200);
    for (const u of [support!, buyer!, seller!]) {
      expect((await call("/v1/admin/requests", as(u))).status).toBe(403);
      expect((await call(`/v1/admin/requests/${id}`, as(u))).status).toBe(403);
      expect((await call(`/v1/admin/requests/${id}/papers/licence`, as(u))).status).toBe(403);
      expect((await call(`/v1/admin/requests/${id}/approve`, as(u, "POST", {}))).status).toBe(403);
    }
    // Removed from the team: refused at once (the role is looked up on every request).
    await db.delete(platformStaff).where(eq(platformStaff.userId, reviewer!.id));
    expect((await call("/v1/admin/requests", as(reviewer!))).status).toBe(403);
  });

  it("only sent requests are visible: a draft stays the applicant's own", async () => {
    const res = await call("/v1/apply", as(seller!, "PUT", { shopName: "Draft Shop" }));
    const id = ((await res.json()) as { application: { id: number } }).application.id;
    expect((await call(`/v1/admin/requests/${id}`, as(admin!))).status).toBe(404);
    expect((await call(`/v1/admin/requests/999999`, as(admin!))).status).toBe(404);
    expect((await call(`/v1/admin/requests/abc`, as(admin!))).status).toBe(404);
  });

  it("staff are alerted with a link to the request itself; support is not alerted", async () => {
    const id = await sendApplication(seller!);
    const [alert] = await messagesTo(admin!);
    expect(alert!.reply_markup!.inline_keyboard[0]![0]!.url).toMatch(new RegExp(`startapp=admin_r${id}$`));
    expect(await messagesTo(reviewer!)).toHaveLength(1);
    expect(await messagesTo(support!)).toHaveLength(0);
  });
});

describe("the list and the request page", () => {
  it("lists requests by tab with counts, newest first", async () => {
    const other = await makeUser();
    const a = await sendApplication(seller!);
    const b = await sendApplication(other, {
      shopName: "Hawassa Kids",
      proof: "id",
      tin: null,
      city: "Hawassa",
    });
    const res = await call("/v1/admin/requests", as(admin!));
    const list = (await res.json()) as {
      requests: Array<{ id: number; noLicence: boolean }>;
      counts: { new: number; asked: number; approvedMonth: number; declinedMonth: number; shopsOpen: number };
    };
    expect(list.requests.map((r) => r.id)).toEqual([b, a]);
    expect(list.requests[0]!.noLicence).toBe(true);
    expect(list.counts).toMatchObject({ new: 2, asked: 0, approvedMonth: 0, declinedMonth: 0 });
    const asked = (await (await call("/v1/admin/requests?tab=asked", as(admin!))).json()) as {
      requests: unknown[];
    };
    expect(asked.requests).toHaveLength(0);
  });

  it("checks the phone and the TIN against other shops and requests", async () => {
    const id = await sendApplication(seller!);
    let r = await open(admin!, id);
    expect(r.checks).toEqual({ phoneShared: true, phoneUsedBy: [], tinUsedBy: [], missing: [] });
    expect(r.applicant).toMatchObject({ firstName: "Selam", phone: seller!.phone });
    expect(r.suggestedCode).toBe("bole-mobile");

    // The same phone already owns a shop, and someone else sent the same TIN.
    await makeShop("piassa-phones", seller!, []);
    const copycat = await makeUser();
    const copy = await sendApplication(copycat, { shopName: "Copy Shop" });
    r = await open(admin!, id);
    expect(r.checks.phoneUsedBy).toEqual(["piassa-phones (their own shop)"]);
    expect(r.checks.tinUsedBy).toEqual([`request #${copy}`]);
  });

  it("serves the paper to staff without caching; a kind the request doesn't have is not found", async () => {
    const id = await sendApplication(seller!);
    const res = await call(`/v1/admin/requests/${id}/papers/licence`, as(admin!));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect((await call(`/v1/admin/requests/${id}/papers/id`, as(admin!))).status).toBe(404);
    expect((await call(`/v1/admin/requests/${id}/papers/shop`, as(admin!))).status).toBe(404);
    expect((await call(`/v1/admin/requests/${id}/papers/other`, as(admin!))).status).toBe(404);
  });
});

describe("approve", () => {
  it("makes the shop in setup, hidden from buyers, with the applicant as owner, and tells them", async () => {
    const id = await sendApplication(seller!);
    const res = await call(`/v1/admin/requests/${id}/approve`, as(reviewer!, "POST", {}));
    expect(res.status).toBe(200);
    const r = (await res.json()) as Request;
    expect(r.status).toBe("approved");
    expect(r.shop).toEqual({ code: "bole-mobile", status: "setup" });
    expect(r.decidedBy).toBe("Rahel");

    const [shop] = await db.select().from(shops).where(eq(shops.code, "bole-mobile"));
    expect(shop).toMatchObject({
      name: "Bole Mobile",
      type: "phones",
      status: "setup",
      // The buyer-facing phone is chosen on the setup checklist, never copied by itself.
      phone: null,
    });
    expect(await db.select().from(shopCodes).where(eq(shopCodes.shopId, shop!.id))).toHaveLength(1);
    expect(await db.select().from(branches).where(eq(branches.shopId, shop!.id))).toHaveLength(1);
    const [member] = await db.select().from(shopMembers).where(eq(shopMembers.shopId, shop!.id));
    expect(member).toMatchObject({ userId: seller!.id, role: "owner" });
    const [row] = await db.select().from(applications).where(eq(applications.id, id));
    expect(row).toMatchObject({ shopId: shop!.id, decidedBy: reviewer!.id });
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "application.approve"));
    expect(audit[0]).toMatchObject({ actorUserId: reviewer!.id, shopId: shop!.id });

    // Buyers can't see it yet; the owner can manage it.
    expect((await call("/v1/shops/bole-mobile", as(buyer!))).status).toBe(404);
    expect((await call("/v1/manage/bole-mobile/look", as(seller!))).status).toBe(200);

    const told = (await messagesTo(seller!)).find((m) => m.text.startsWith("Good news"))!;
    expect(told.text).toContain("Good news, Selam! Bole Mobile is approved.");
    // The link to share is the short one; the button opens the app directly.
    expect(told.text).toContain("http://localhost:4100/bole-mobile\n");
    expect(told.reply_markup!.inline_keyboard[0]![0]!.url).toMatch(/startapp=manage_bole-mobile$/);
  });

  it("once only, even when two staff press Approve at the same moment", async () => {
    const id = await sendApplication(seller!);
    const results = await Promise.all(
      [admin!, reviewer!, admin!].map((u) => call(`/v1/admin/requests/${id}/approve`, as(u, "POST", {}))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await db.select().from(shops)).toHaveLength(1);
    expect((await messagesTo(seller!)).filter((m) => m.text.startsWith("Good news"))).toHaveLength(1);
  });

  it("the next shop with a taken name gets the next free code", async () => {
    await makeShop("bole-mobile", buyer!, []);
    const id = await sendApplication(seller!);
    expect((await open(admin!, id)).suggestedCode).toBe("bole-mobile-shop");
    const r = (await (
      await call(`/v1/admin/requests/${id}/approve`, as(admin!, "POST", {}))
    ).json()) as Request;
    expect(r.shop!.code).toBe("bole-mobile-shop");
  });

  it("the link is shown while the name is typed, and skips one that is taken", async () => {
    const see = async (name: string) =>
      (await call(`/v1/apply/link?name=${encodeURIComponent(name)}`, as(seller!))).json();
    expect(await see("Zeki Car")).toEqual({ code: "zeki-car", link: "http://localhost:4100/zeki-car" });
    await makeShop("zeki-car", buyer!, []);
    expect(await see("zeki  car")).toMatchObject({ code: "zeki-car-shop" });
    expect(await see("🙂🙂")).toEqual({ code: null, link: null });
  });
});

describe("review findings (3b)", () => {
  it("a reviewer can't decide on their own request", async () => {
    const id = await sendApplication(reviewer!);
    for (const act of ["approve", "ask", "decline"])
      expect(
        (await call(`/v1/admin/requests/${id}/${act}`, as(reviewer!, "POST", { note: "Looks fine to me." })))
          .status,
      ).toBe(403);
    expect((await call(`/v1/admin/requests/${id}/approve`, as(admin!, "POST", {}))).status).toBe(200);
  });

  it("a name with no letters to spell whose only code is taken still opens and gets a random code", async () => {
    const id = await sendApplication(seller!, { shopName: "🙂🙂🙂" });
    await makeShop(`shop-${id}`, buyer!, []);
    const r = await open(admin!, id);
    expect(r.suggestedCode).toMatch(new RegExp(`^shop-${id}-[a-z0-9]{4}$`));
    const done = (await (
      await call(`/v1/admin/requests/${id}/approve`, as(admin!, "POST", {}))
    ).json()) as Request;
    expect(done.shop!.code).toMatch(new RegExp(`^shop-${id}-[a-z0-9]{4}$`));
  });

  it("two requests with the same name approved at the same moment get different codes", async () => {
    const other = await makeUser();
    const a = await sendApplication(seller!);
    const b = await sendApplication(other);
    const [ra, rb] = await Promise.all([
      call(`/v1/admin/requests/${a}/approve`, as(admin!, "POST", {})),
      call(`/v1/admin/requests/${b}/approve`, as(reviewer!, "POST", {})),
    ]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    const codes = (await db.select({ code: shops.code }).from(shops)).map((s) => s.code).sort();
    expect(codes).toEqual(["bole-mobile", "bole-mobile-shop"]);
  });

  // Step 3d: support staff now open the admin to look at shops, but still never see requests.
  it("every staff role opens the admin with its role; support can't open requests", async () => {
    const me = async (u: User) =>
      (await (await call("/v1/me", as(u))).json()) as { isAdmin: boolean; platformRole: string | null };
    expect(await me(support!)).toEqual(expect.objectContaining({ isAdmin: true, platformRole: "support" }));
    expect(await me(reviewer!)).toEqual(expect.objectContaining({ isAdmin: true, platformRole: "reviewer" }));
    expect(await me(admin!)).toEqual(expect.objectContaining({ isAdmin: true, platformRole: "super_admin" }));
    expect(await me(seller!)).toEqual(expect.objectContaining({ isAdmin: false, platformRole: null }));
    expect((await call("/v1/admin/requests", as(support!))).status).toBe(403);
  });
});

describe("ask for more and decline", () => {
  it("ask for more: the applicant is told, edits, sends again, and it comes back as new", async () => {
    const id = await sendApplication(seller!);
    expect((await call(`/v1/admin/requests/${id}/ask`, as(admin!, "POST", { note: "ok" }))).status).toBe(422);
    const res = await call(
      `/v1/admin/requests/${id}/ask`,
      as(admin!, "POST", { note: "The licence photo is blurry. Please take a clearer one." }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as Request).status).toBe("needs_info");
    // Can't be approved while they're fixing it.
    expect((await call(`/v1/admin/requests/${id}/approve`, as(admin!, "POST", {}))).status).toBe(409);

    const told = (await messagesTo(seller!)).find((m) => m.text.startsWith("About your application"))!;
    expect(told.text).toContain("The licence photo is blurry.");
    expect(told.reply_markup!.inline_keyboard[0]![0]!.url).toMatch(/startapp=apply$/);
    const mine = (await (await call("/v1/apply", as(seller!))).json()) as {
      application: { status: string; decisionNote: string };
    };
    expect(mine.application).toMatchObject({
      status: "needs_info",
      decisionNote: told.text.split("\n\n")[1],
    });

    expect((await call("/v1/apply", as(seller!, "PUT", { area: "Bole, near Edna Mall" }))).status).toBe(200);
    expect((await call("/v1/apply/submit", as(seller!, "POST", { agree: true }))).status).toBe(200);
    expect((await open(admin!, id)).status).toBe("submitted");
    const updated = (await messagesTo(admin!)).filter((m) => m.text.startsWith("Updated shop request"));
    expect(updated).toHaveLength(1);
  });

  it("decline: the reason and the date to apply again reach the applicant, who must wait", async () => {
    const id = await sendApplication(seller!);
    const res = await call(
      `/v1/admin/requests/${id}/decline`,
      as(reviewer!, "POST", { note: "We couldn't confirm the business is real." }),
    );
    expect(res.status).toBe(200);
    const r = (await res.json()) as Request;
    expect(r).toMatchObject({
      status: "declined",
      decisionNote: "We couldn't confirm the business is real.",
    });
    const told = (await messagesTo(seller!)).find((m) => m.text.startsWith("We're sorry"))!;
    expect(told.text).toMatch(/You can apply again from \d{1,2} \w+ \d{4}\.$/);
    expect((await call("/v1/apply", as(seller!, "PUT", { shopName: "Again" }))).status).toBe(409);
    // Decided: nothing else can be done to it.
    for (const act of ["approve", "ask", "decline"])
      expect(
        (await call(`/v1/admin/requests/${id}/${act}`, as(admin!, "POST", { note: "Changed my mind now." })))
          .status,
      ).toBe(409);
  });
});

describe("shop codes from names (plan section 3.1)", () => {
  it("the whole name first, then numbered; never reserved, never starting with a digit", () => {
    expect(codeCandidates("Zeki Car", 7).slice(0, 3)).toEqual(["zeki-car", "zeki-car-shop", "zeki-car-2"]);
    expect(codeCandidates("ዘኪ መኪና", 7)[0]).toBe("zeki-mekina");
    expect(codeCandidates("ቦሌ ሞባይል", 7)[0]).toBe("bole-mobayl");
    expect(codeCandidates("Kidus's Fashion", 7)[0]).toBe("kiduss-fashion");
    expect(codeCandidates("🙂", 7)).toEqual(["shop-7"]);
    expect(codeCandidates("4G Phones", 7)[0]).toBe("shop-4g-phones");
    expect(codeCandidates("Shop", 7)[0]).toBe("shop-2");
    expect(codeCandidates("Products", 7)[0]).toBe("products-shop");
    expect(codeCandidates("Apply Now", 7)).toEqual(["shop-7"]);
    expect(codeCandidates("Café Ëlla", 7)[0]).toBe("cafe-ella");
    expect(codeCandidates("A very long shop name that keeps going and going", 7)[0]).toBe(
      "a-very-long-shop-name-that",
    );
    for (const c of codeCandidates("A very long shop name that keeps going and going", 7))
      expect(c.length).toBeLessThanOrEqual(30);
  });
});
