import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db";
import { applications, platformStaff, products, shopKinds } from "../db/schema";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { clearKindsCache } from "./kinds";
import type { User } from "./users";

const app = createApp();
const as = (u: User, method = "GET", data?: unknown): RequestInit => ({
  method,
  headers: bearer(u),
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
});
const call = (path: string, init: RequestInit = {}) => app.request(path, init);
const json = async <T = Record<string, unknown>>(r: Response) => (await r.json()) as T;

let owner: User, buyer: User, admin: User, reviewer: User;
let bole: TestShop;

const furniture = {
  nameEn: "Furniture",
  nameAm: "የቤት ዕቃዎች",
  noteEn: "Sofas, beds, tables",
  noteAm: "ሶፋ፣ አልጋ፣ ጠረጴዛ",
  icon: "home",
  colour: "#aa5500",
  mode: "order" as const,
  units: ["item" as const],
  dates: "none" as const,
  fields: [
    { label: "Material", labelAm: "ጥሬ ዕቃ" },
    { label: "Size", labelAm: "መጠን", choices: ["Small", "Large"] },
  ],
  options: ["Colour"],
  signup: true,
};

beforeEach(async () => {
  await resetDb();
  [owner, buyer, admin, reviewer] = await Promise.all([
    makeUser({ name: "Owner" }),
    makeUser({ name: "Hana" }),
    makeUser({ name: "Zeki" }),
    makeUser({ name: "Rev" }),
  ]);
  await db.insert(platformStaff).values([
    { userId: admin.id, role: "super_admin" },
    { userId: reviewer.id, role: "reviewer" },
  ]);
  bole = await makeShop("bole-mobile", owner, [{ name: "iPhone 13", priceSantim: 5_800_000, stock: 3 }]);
});

describe("shop kinds", () => {
  it("the six built-in kinds are there, in both languages", async () => {
    const r = await call("/v1/kinds", as(buyer));
    expect(r.status).toBe(200);
    const { kinds } = await json<{
      kinds: Array<{ key: string; name: { en: string; am: string }; mode: string }>;
    }>(r);
    expect(kinds.map((k) => k.key)).toEqual(["phones", "clothes", "general", "cars", "car_rental", "houses"]);
    for (const k of kinds) expect(k.name.am.length).toBeGreaterThan(1);
    expect(kinds.find((k) => k.key === "cars")!.mode).toBe("ask");
    expect(kinds.find((k) => k.key === "phones")!.mode).toBe("order");
  });

  it("only the super admin can add or edit kinds", async () => {
    expect((await call("/v1/admin/kinds", as(reviewer))).status).toBe(403);
    expect((await call("/v1/admin/kinds", as(owner, "POST", furniture))).status).toBe(403);
    expect((await call("/v1/admin/kinds/cars", as(reviewer, "PUT", furniture))).status).toBe(403);
    const r = await call("/v1/admin/kinds", as(admin, "POST", furniture));
    expect(r.status).toBe(201);
    const k = await json<{ key: string; colour: string; fields: Array<{ key: string }>; builtIn: boolean }>(
      r,
    );
    expect(k.key).toBe("furniture");
    expect(k.colour).toBe("#AA5500");
    expect(k.builtIn).toBe(false);
    expect(k.fields.map((f) => f.key)).toEqual(["material", "size"]);
    // A second one with the same name gets its own key.
    const again = await json<{ key: string }>(await call("/v1/admin/kinds", as(admin, "POST", furniture)));
    expect(again.key).toBe("furniture_2");
    const list = await json<{ kinds: Array<{ key: string; shops: number }> }>(
      await call("/v1/admin/kinds", as(admin)),
    );
    expect(list.kinds.find((x) => x.key === "phones")!.shops).toBe(1);
  });

  it("a new kind appears on sign-up, and one hidden from sign-up can't be newly picked", async () => {
    await call("/v1/admin/kinds", as(admin, "POST", furniture));
    const save = (u: User, shopType: string) => call("/v1/apply", as(u, "PUT", { shopType }));
    expect((await save(buyer, "furniture")).status).toBe(200);
    expect((await save(buyer, "no_such_kind")).status).toBe(422);
    // Closed for sign-ups: someone who already picked it keeps it; a new pick is refused.
    expect(
      (await call("/v1/admin/kinds/furniture", as(admin, "PUT", { ...furniture, signup: false }))).status,
    ).toBe(200);
    expect((await save(buyer, "furniture")).status).toBe(200);
    const other = await makeUser({ name: "Other" });
    expect((await save(other, "furniture")).status).toBe(422);
    const [app] = await db.select().from(applications).where(eq(applications.userId, buyer.id));
    expect(app!.shopType).toBe("furniture");
  });

  it("a removed field is hidden, and what shops typed comes back when it's shown again", async () => {
    const product = (facts: Record<string, string>) => ({
      name: "Pixel 8",
      categoryId: null,
      description: null,
      facts,
      optionNames: [],
      variants: [{ options: [], priceSantim: 4_000_000, onHand: 2 }],
      photos: [],
      status: "active",
    });
    const made = await call(
      "/v1/manage/bole-mobile/products",
      as(owner, "POST", product({ brand: "Google", battery: "92%" })),
    );
    expect(made.status).toBe(201);
    const { publicId } = await json<{ publicId: string }>(made);

    // The admin takes "Battery" off the phones form.
    const phones = (await db.select().from(shopKinds).where(eq(shopKinds.key, "phones")))[0]!;
    const input = {
      nameEn: phones.nameEn,
      nameAm: phones.nameAm,
      noteEn: phones.noteEn,
      noteAm: phones.noteAm,
      icon: phones.icon,
      colour: phones.colour,
      mode: phones.mode,
      units: phones.units,
      dates: phones.dates,
      options: phones.options,
      signup: true,
    };
    const without = phones.fields.filter((f) => f.key !== "battery");
    expect(
      (await call("/v1/admin/kinds/phones", as(admin, "PUT", { ...input, fields: without }))).status,
    ).toBe(200);
    const setup = await json<{ fields: Array<{ key: string }> }>(
      await call("/v1/manage/bole-mobile/catalogue", as(owner)),
    );
    expect(setup.fields.map((f) => f.key)).not.toContain("battery");

    // The owner saves the product again: the hidden value is kept, even if the app sent another.
    const p = await json<{ version: string; variants: Array<{ id: number; onHand: number }> }>(
      await call(`/v1/manage/bole-mobile/products/${publicId}`, as(owner)),
    );
    const upd = await call(
      `/v1/manage/bole-mobile/products/${publicId}`,
      as(owner, "PUT", {
        ...product({ brand: "Google", battery: "50%" }),
        version: p.version,
        variants: [{ id: p.variants[0]!.id, options: [], priceSantim: 4_000_000, onHand: 2, onHandSeen: 2 }],
      }),
    );
    expect(upd.status).toBe(200);
    const [row] = await db.select().from(products).where(eq(products.publicId, publicId));
    expect(row!.facts).toEqual({ brand: "Google", battery: "92%" });

    // Shown again, with its old key: the typed value is there.
    expect(
      (await call("/v1/admin/kinds/phones", as(admin, "PUT", { ...input, fields: phones.fields }))).status,
    ).toBe(200);
    const back = await json<{ fields: Array<{ key: string }> }>(
      await call("/v1/manage/bole-mobile/catalogue", as(owner)),
    );
    expect(back.fields.map((f) => f.key)).toContain("battery");

    // Removed again, then typed again by name with no key (as a new field): it gets its old key.
    expect(
      (await call("/v1/admin/kinds/phones", as(admin, "PUT", { ...input, fields: without }))).status,
    ).toBe(200);
    const battery = phones.fields.find((f) => f.key === "battery")!;
    const typed = [...without, { label: battery.label.toUpperCase(), labelAm: battery.labelAm }];
    expect((await call("/v1/admin/kinds/phones", as(admin, "PUT", { ...input, fields: typed }))).status).toBe(
      200,
    );
    const [after] = await db.select().from(shopKinds).where(eq(shopKinds.key, "phones"));
    const keys = after!.fields.filter((f) => !f.hidden).map((f) => f.key);
    expect(keys).toContain("battery");
    expect(keys.filter((k) => k.startsWith("battery"))).toHaveLength(1);
  });

  it("how buyers act can't change once shops use the kind", async () => {
    const phones = (await db.select().from(shopKinds).where(eq(shopKinds.key, "phones")))[0]!;
    const r = await call(
      "/v1/admin/kinds/phones",
      as(admin, "PUT", {
        nameEn: phones.nameEn,
        nameAm: phones.nameAm,
        noteEn: "",
        noteAm: "",
        icon: phones.icon,
        colour: phones.colour,
        mode: "ask",
        units: ["item"],
        dates: "none",
        fields: phones.fields,
        options: [],
        signup: true,
      }),
    );
    expect(r.status).toBe(422);
  });

  it("kinds with two-word fields save again, and a name starting with a digit gets a usable key", async () => {
    const clothes = (await db.select().from(shopKinds).where(eq(shopKinds.key, "clothes")))[0]!;
    const input = {
      nameEn: clothes.nameEn,
      nameAm: clothes.nameAm,
      noteEn: clothes.noteEn,
      noteAm: "ልብሶች",
      icon: clothes.icon,
      colour: clothes.colour,
      mode: clothes.mode,
      units: clothes.units,
      dates: clothes.dates,
      fields: clothes.fields.map(({ key, label, labelAm, choices }) => ({ key, label, labelAm, choices })),
      options: clothes.options,
      signup: true,
    };
    expect(clothes.fields.map((f) => f.key)).toContain("sizeGuide");
    expect((await call("/v1/admin/kinds/clothes", as(admin, "PUT", input))).status).toBe(200);

    const made = await call(
      "/v1/admin/kinds",
      as(admin, "POST", {
        ...furniture,
        nameEn: "4x4 trucks",
        fields: [{ label: "Engine size", labelAm: "ሞተር" }],
      }),
    );
    expect(made.status).toBe(201);
    const k = await json<{ key: string; fields: Array<{ key: string; label: string; labelAm: string }> }>(
      made,
    );
    expect(k.key).toMatch(/^[a-z]/);
    expect(k.fields[0]!.key).toBe("engineSize");
    const again = await call(
      `/v1/admin/kinds/${k.key}`,
      as(admin, "PUT", { ...furniture, nameEn: "4x4 trucks", fields: k.fields }),
    );
    expect(again.status).toBe(200);
  });

  it("while shops use a kind, its options and the price units products use stay as they are", async () => {
    const phones = (await db.select().from(shopKinds).where(eq(shopKinds.key, "phones")))[0]!;
    const base = {
      nameEn: phones.nameEn,
      nameAm: phones.nameAm,
      noteEn: phones.noteEn,
      noteAm: phones.noteAm,
      icon: phones.icon,
      colour: phones.colour,
      mode: phones.mode,
      units: phones.units,
      dates: phones.dates,
      fields: phones.fields.map(({ key, label, labelAm, choices }) => ({ key, label, labelAm, choices })),
      options: phones.options,
      signup: true,
    };
    const opt = await call(
      "/v1/admin/kinds/phones",
      as(admin, "PUT", { ...base, options: ["Storage", "Color"] }),
    );
    expect(opt.status).toBe(422);
    // Reordering breaks nothing (products are checked by name), so it's allowed, and back again.
    const flipped = [...phones.options].reverse();
    expect(
      (await call("/v1/admin/kinds/phones", as(admin, "PUT", { ...base, options: flipped }))).status,
    ).toBe(200);
    expect((await call("/v1/admin/kinds/phones", as(admin, "PUT", base))).status).toBe(200);
    // A kind nobody uses can change its options freely.
    const free = await json<{ key: string }>(await call("/v1/admin/kinds", as(admin, "POST", furniture)));
    expect(
      (await call(`/v1/admin/kinds/${free.key}`, as(admin, "PUT", { ...furniture, options: ["Size"] })))
        .status,
    ).toBe(200);

    // Houses: a flat priced per month keeps "per month" offered.
    const rent = await makeShop("cmc-homes", owner, [{ name: "Flat", priceSantim: 3_000_000, stock: 1 }], {
      type: "houses",
    });
    await db.update(products).set({ priceUnit: "month" }).where(eq(products.shopId, rent.shopId));
    const houses = (await db.select().from(shopKinds).where(eq(shopKinds.key, "houses")))[0]!;
    const h = {
      nameEn: houses.nameEn,
      nameAm: houses.nameAm,
      noteEn: houses.noteEn,
      noteAm: houses.noteAm,
      icon: houses.icon,
      colour: houses.colour,
      mode: houses.mode,
      dates: houses.dates,
      fields: houses.fields.map(({ key, label, labelAm, choices }) => ({ key, label, labelAm, choices })),
      options: [],
      signup: true,
    };
    expect((await call("/v1/admin/kinds/houses", as(admin, "PUT", { ...h, units: ["item"] }))).status).toBe(
      422,
    );
    const ok = await call("/v1/admin/kinds/houses", as(admin, "PUT", { ...h, units: ["month"] }));
    expect(ok.status, await ok.clone().text()).toBe(200);
  });

  it("a removed field no longer shows to buyers on the product page", async () => {
    await db
      .update(products)
      .set({ facts: { brand: "Apple", battery: "90%" } })
      .where(eq(products.shopId, bole.shopId));
    const phones = (await db.select().from(shopKinds).where(eq(shopKinds.key, "phones")))[0]!;
    await db
      .update(shopKinds)
      .set({ fields: phones.fields.map((f) => (f.key === "battery" ? { ...f, hidden: true } : f)) })
      .where(eq(shopKinds.key, "phones"));
    clearKindsCache();
    const p = await json<{ facts: Record<string, string> }>(
      await call(`/v1/shops/bole-mobile/products/${bole.productPublicIds[0]}`, as(buyer)),
    );
    expect(p.facts).toEqual({ brand: "Apple" });
  });

  it("every built-in kind can be saved as it is", async () => {
    for (const k of await db.select().from(shopKinds)) {
      const r = await call(
        `/v1/admin/kinds/${k.key}`,
        as(admin, "PUT", {
          nameEn: k.nameEn,
          nameAm: k.nameAm,
          noteEn: k.noteEn,
          noteAm: k.noteAm,
          icon: k.icon,
          colour: k.colour,
          mode: k.mode,
          units: k.units,
          dates: k.dates,
          fields: k.fields.map(({ key, label, labelAm, choices }) => ({ key, label, labelAm, choices })),
          options: k.options,
          signup: k.signup,
        }),
      );
      expect(r.status, `${k.key}: ${await r.clone().text()}`).toBe(200);
    }
  });

  it("bad kinds are refused", async () => {
    const bad = (patch: Record<string, unknown>) =>
      call("/v1/admin/kinds", as(admin, "POST", { ...furniture, ...patch }));
    expect((await bad({ nameAm: "" })).status).toBe(422);
    expect((await bad({ icon: "rocket" })).status).toBe(422);
    expect((await bad({ colour: "blue" })).status).toBe(422);
    expect((await bad({ units: ["day"] })).status).toBe(422); // cart shops price per item
    expect((await bad({ fields: [{ label: "Size", labelAm: "" }] })).status).toBe(422);
    expect((await bad({ options: ["A", "B", "C"] })).status).toBe(422);
    // Ask kinds never have options, and a cart kind never asks for dates.
    const ask = await json<{ options: string[]; dates: string }>(
      await bad({ mode: "ask", units: ["day"], dates: "range", options: ["Colour"] }),
    );
    expect(ask.options).toEqual([]);
    const cart = await json<{ dates: string }>(await bad({ dates: "range" }));
    expect(cart.dates).toBe("none");
  });

  it("a shop can move to a kind that exists and is open, only while it has no products", async () => {
    const look = await json<{
      version: string;
      name: string;
      accentColor: string;
      logo: string | null;
      welcomeText: string | null;
    }>(await call("/v1/manage/bole-mobile/look", as(owner)));
    const send = (type: string) =>
      call("/v1/manage/bole-mobile/look", as(owner, "PUT", { ...look, type, version: look.version }));
    expect((await send("no_such_kind")).status).toBe(422);
    // It has a product, so even a real kind is refused.
    const refused = await send("cars");
    expect(refused.status).toBe(422);
    expect((await json<{ error: { fields?: Record<string, string> } }>(refused)).error.fields?.type).toMatch(
      /products/,
    );
    void bole;

    // An empty shop can move to cars, but not to a kind closed for sign-ups.
    const empty = await makeShop("cars-ok", owner, []);
    const lookOf = async () =>
      json<{
        version: string;
        name: string;
        accentColor: string;
        logo: string | null;
        welcomeText: string | null;
      }>(await call("/v1/manage/cars-ok/look", as(owner)));
    const move = async (type: string) =>
      call("/v1/manage/cars-ok/look", as(owner, "PUT", { ...(await lookOf()), type }));
    await db.update(shopKinds).set({ signup: false }).where(eq(shopKinds.key, "houses"));
    clearKindsCache(); // changed straight in the database here, not through the admin page
    expect((await move("houses")).status).toBe(422);
    expect((await move("cars")).status).toBe(200);
    void empty;
  });
});
