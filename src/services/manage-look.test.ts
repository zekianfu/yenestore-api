import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { auditLog, shopMembers, shops } from "../db/schema";
import { READY_COLOURS, readableWithWhite, whiteContrast } from "../lib/colour";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { deleteProduct } from "./manage-catalogue";
import type { User } from "./users";

// Storage is not running in tests: pretend these keys were uploaded, and record deletions.
const uploaded = new Set<string>();
const deleted: string[] = [];
vi.mock("./storage", async (importActual) => {
  const real = await importActual<typeof import("./storage")>();
  return {
    ...real,
    objectExists: async (key: string) => uploaded.has(key),
    deleteObjects: async (keys: string[]) => void deleted.push(...keys),
    mediaUrl: (key: string | null | undefined) => (key ? `https://media.test/${key}` : null),
  };
});

const { getLook, updateLook } = await import("./manage-look");
const { createProduct } = await import("./manage-catalogue");
const { resolveShop } = await import("./shops");

const app = createApp();
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const logo = (shopId: number, n: number) =>
  `s/${shopId}/logo/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.webp`;

let owner: User, otherOwner: User;
let A: TestShop, B: TestShop;

/** What the Look page sends back: what it loaded, with changes. */
async function draft(shopId: TestShop["shopId"], over: Partial<Parameters<typeof updateLook>[2]> = {}) {
  const l = await getLook(shopId);
  return {
    version: l.version,
    name: l.name,
    type: l.type,
    accentColor: l.accentColor,
    logo: l.logo?.key ?? null,
    welcomeText: l.welcomeText,
    ...over,
  };
}

beforeEach(async () => {
  await resetDb();
  uploaded.clear();
  deleted.length = 0;
  [owner, otherOwner] = await Promise.all([makeUser(), makeUser()]);
  A = await makeShop("bole-mobile", owner!, [{ name: "Charger", priceSantim: 100_000, stock: 9 }]);
  B = await makeShop("merkato-style", otherOwner!, [], { type: "clothes" });
});

describe("colours", () => {
  it("every ready colour keeps white button text readable", () => {
    for (const c of READY_COLOURS) expect(whiteContrast(c), c).toBeGreaterThanOrEqual(4.5);
  });

  it("refuses a colour too light for white text, and anything that isn't a colour", async () => {
    expect(readableWithWhite("#3288D5")).toBe(false); // 3.7 to 1
    for (const accentColor of ["#3288D5", "#FFFFFF", "blue", "#12345"])
      await expect(
        updateLook(A.shopId, owner!.id, await draft(A.shopId, { accentColor })),
      ).rejects.toMatchObject({
        status: 422,
      });
  });
});

describe("publishing the look", () => {
  it("saves name, colour and welcome words, tidied, and buyers see them", async () => {
    const out = await updateLook(
      A.shopId,
      owner!.id,
      await draft(A.shopId, {
        name: "  Bole   Mobile ",
        accentColor: "#0f766e",
        welcomeText: " New and original phones.\n\nPay cash at the door. ",
      }),
    );
    expect(out).toMatchObject({
      name: "Bole Mobile",
      accentColor: "#0F766E",
      welcomeText: "New and original phones. Pay cash at the door.",
    });
    const res = await call("/v1/shops/bole-mobile", { headers: bearer(otherOwner!) });
    const page = (await res.json()) as { shop: { name: string; accentColor: string } };
    expect(page.shop).toMatchObject({ name: "Bole Mobile", accentColor: "#0F766E" });
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, "shop.look"));
    expect(audit).toHaveLength(1);
  });

  it("refuses a too-short name and too-long welcome words; empty welcome words become none", async () => {
    await expect(
      updateLook(A.shopId, owner!.id, await draft(A.shopId, { name: " x " })),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      updateLook(A.shopId, owner!.id, await draft(A.shopId, { welcomeText: "a".repeat(281) })),
    ).rejects.toMatchObject({ status: 422 });
    const out = await updateLook(A.shopId, owner!.id, await draft(A.shopId, { welcomeText: "   " }));
    expect(out.welcomeText).toBeNull();
  });

  it("a second editor can't undo the first one's change", async () => {
    const first = await draft(A.shopId, { name: "First" });
    const second = await draft(A.shopId, { name: "Second" });
    await updateLook(A.shopId, owner!.id, first);
    await expect(updateLook(A.shopId, owner!.id, second)).rejects.toMatchObject({ status: 409 });
    expect((await getLook(A.shopId)).name).toBe("First");
  });
});

describe("logo", () => {
  it("uses only this shop's finished logo uploads, and buyers get its address", async () => {
    uploaded.add(logo(A.shopId, 1)).add(logo(B.shopId, 2));
    for (const bad of [
      logo(B.shopId, 2), // another shop's
      logo(A.shopId, 9), // never finished uploading
      `s/${A.shopId}/p/00000000-0000-4000-8000-000000000001.webp`, // a product photo
      "https://evil.example/logo.png",
    ])
      await expect(
        updateLook(A.shopId, owner!.id, await draft(A.shopId, { logo: bad })),
      ).rejects.toMatchObject({
        status: 422,
      });

    const out = await updateLook(A.shopId, owner!.id, await draft(A.shopId, { logo: logo(A.shopId, 1) }));
    expect(out.logo).toEqual({ key: logo(A.shopId, 1), url: `https://media.test/${logo(A.shopId, 1)}` });
    const res = await call("/v1/shops/bole-mobile", { headers: bearer(otherOwner!) });
    const page = (await res.json()) as { shop: { logoUrl: string } };
    expect(page.shop.logoUrl).toBe(`https://media.test/${logo(A.shopId, 1)}`);
    expect(deleted).toEqual([]);
  });

  it("replacing or removing the logo deletes the old file, only after the change is saved", async () => {
    uploaded.add(logo(A.shopId, 1)).add(logo(A.shopId, 2));
    await updateLook(A.shopId, owner!.id, await draft(A.shopId, { logo: logo(A.shopId, 1) }));
    await updateLook(A.shopId, owner!.id, await draft(A.shopId, { logo: logo(A.shopId, 2) }));
    expect(deleted).toEqual([logo(A.shopId, 1)]);

    // A refused change deletes nothing.
    const stale = await draft(A.shopId, { logo: null });
    await updateLook(A.shopId, owner!.id, await draft(A.shopId, { name: "Moved on" }));
    await expect(updateLook(A.shopId, owner!.id, stale)).rejects.toMatchObject({ status: 409 });
    expect(deleted).toEqual([logo(A.shopId, 1)]);

    await updateLook(A.shopId, owner!.id, await draft(A.shopId, { logo: null }));
    expect(deleted).toEqual([logo(A.shopId, 1), logo(A.shopId, 2)]);
    expect((await getLook(A.shopId)).logo).toBeNull();
  });
});

describe("shop type", () => {
  it("can change only while the shop has no products", async () => {
    expect((await getLook(A.shopId)).typeLocked).toBe(true);
    await expect(
      updateLook(A.shopId, owner!.id, await draft(A.shopId, { type: "clothes" })),
    ).rejects.toMatchObject({ status: 422 });

    expect((await getLook(B.shopId)).typeLocked).toBe(false);
    await updateLook(B.shopId, otherOwner!.id, await draft(B.shopId, { type: "general" }));

    // Products the shop deleted don't lock it: they can never be shown again.
    for (const id of A.productPublicIds) await deleteProduct(A.shopId, owner!.id, id);
    expect((await getLook(A.shopId)).typeLocked).toBe(false);
    expect((await getLook(B.shopId)).type).toBe("general");
  });

  it("a first product saved with the old type after the type changed is refused", async () => {
    const { shop: before } = await resolveShop("merkato-style"); // loaded as "clothes"
    await updateLook(B.shopId, otherOwner!.id, await draft(B.shopId, { type: "phones" }));
    await expect(
      createProduct(before, B.shopId, otherOwner!.id, {
        name: "Dress",
        categoryId: null,
        description: null,
        facts: {},
        optionNames: ["Size"],
        variants: [{ options: ["M"], priceSantim: 450_000, onHand: 2 }],
        photos: [],
        status: "active",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("who may change the look", () => {
  it("the team may look; only owner and managers may publish; other shops get nothing", async () => {
    const staff = await makeUser();
    await db.insert(shopMembers).values({ shopId: A.shopId, userId: staff.id, role: "staff" });
    const path = "/v1/manage/bole-mobile/look";
    const got = await call(path, { headers: bearer(staff) });
    expect(got.status).toBe(200);
    const body = JSON.stringify({ ...(await draft(A.shopId)), name: "Taken over" });
    expect((await call(path, { method: "PUT", headers: bearer(staff), body })).status).toBe(403);
    expect((await call(path, { headers: bearer(otherOwner!) })).status).toBe(403);
    expect((await call(path, { method: "PUT", headers: bearer(otherOwner!), body })).status).toBe(403);
    expect(
      (
        await call("/v1/manage/bole-mobile/uploads", {
          method: "POST",
          headers: bearer(staff),
          body: JSON.stringify({ kind: "logo", contentType: "image/webp" }),
        })
      ).status,
    ).toBe(403);

    const ok = await call(path, { method: "PUT", headers: bearer(owner!), body });
    expect(ok.status).toBe(200);
    const [row] = await db.select({ name: shops.name }).from(shops).where(eq(shops.id, A.shopId));
    expect(row?.name).toBe("Taken over");
  });
});
