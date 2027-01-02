import { eq, sql } from "drizzle-orm";
import type { Bot } from "grammy";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { createBot, START_TEXT } from "../bot/bot";
import { db } from "../db";
import {
  platformStaff,
  postMessages,
  productLooks,
  productPhotos,
  products,
  shops,
  variants,
} from "../db/schema";
import { NUMBERS } from "../photo/words";
import { bearer, makeShop, makeUser, resetDb, type TestShop } from "../test/fixtures";
import { indexProducts } from "./find-index";
import { forgetAnswers, photoSweep } from "./photo-search";
import { deleteShop } from "./shop-delete";
import { clearSwitchCache, setSwitch } from "./switches";
import type { User } from "./users";

/**
 * In place of the model: a photo's numbers are its middle colour, so red things look like red
 * things. The real one is a separate process (photo-model.test.ts).
 */
const model = vi.hoisted(() => ({
  ready: false,
  busy: false,
  life: 1,
  reads: 0,
  has: new Map<number, Int8Array>(),
}));
vi.mock("./photo-model", () => ({
  modelReady: () => model.ready,
  modelLife: () => model.life,
  startModel: async () => void (model.ready = true),
  stopModel: () => void (model.ready = false),
  askModel: async (q: {
    do: string;
    rgb: Buffer;
    photos: [number, Int8Array][];
    numbers: Int8Array;
    least: number;
    most: number;
  }) => {
    if (!model.ready || model.busy) return null;
    if (q.do === "read") {
      model.reads++;
      const at = (q.rgb.length / 3 / 2 + 112) * 3;
      const v = new Int8Array(384);
      for (let i = 0; i < 3; i++) v[i] = q.rgb[at + i]! / 2;
      return { n: 1, numbers: v };
    }
    if (q.do === "add") {
      for (const [id, v] of q.photos) model.has.set(id, v);
      return { n: 1 };
    }
    const size = (v: Int8Array) => Math.hypot(...v) || 1;
    const found = [...model.has]
      .map(([id, v]) => ({
        id,
        alike: v.reduce((s, x, i) => s + x * q.numbers[i]!, 0) / size(v) / size(q.numbers),
      }))
      .filter((f) => f.alike >= q.least)
      .sort((a, b) => b.alike - a.alike)
      .slice(0, q.most);
    return { n: 1, found };
  },
}));
const telegram = vi.hoisted(() => ({ photo: null as Buffer | null, asked: [] as string[] }));
vi.mock("../bot/photo", async (actual) => ({
  ...(await actual<typeof import("../bot/photo")>()),
  photoFromTelegram: async (_: unknown, id: string) => {
    telegram.asked.push(id);
    return telegram.photo;
  },
}));

const picture = (colour: string, type: "jpeg" | "webp" = "jpeg") =>
  sharp({ create: { width: 300, height: 240, channels: 3, background: colour } })
    .toFormat(type)
    .toBuffer();
const COLOURS: Record<string, string> = { red: "#e01010", brick: "#c83020", blue: "#1010e0" };
const files = new Map<string, Buffer | null>();
const sweep = () =>
  photoSweep(
    () => false,
    async (key) => files.get(key) ?? null,
  );

const app = createApp();
const call = async (u: User, path: string, data?: unknown) => {
  const res = await app.request(`/v1${path}`, {
    headers: bearer(u),
    ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
};
const ask = async (u: User, colour: string) =>
  call(u, "/find/photo", { photo: (await picture(colour)).toString("base64") });
const names = (r: { body: { items: { name: string }[] } }) => r.body.items.map((i) => i.name);

let owner: User, buyer: User, admin: User;
let A: TestShop, B: TestShop;
const idOf = async (name: string) =>
  (await db.select({ id: products.id }).from(products).where(eq(products.name, name)))[0]!.id;
async function photoOf(name: string, colour: string, key = `${name}.webp`) {
  const id = await idOf(name);
  const [p] = await db.select().from(products).where(eq(products.id, id));
  files.set(key, await picture(COLOURS[colour] ?? colour));
  await db.delete(productPhotos).where(eq(productPhotos.productId, id));
  await db.insert(productPhotos).values({ shopId: p!.shopId, productId: id, url: key, sort: 0 });
  await indexProducts([id]);
}

beforeEach(async () => {
  await resetDb();
  clearSwitchCache();
  forgetAnswers();
  Object.assign(model, { ready: false, busy: false, reads: 0, life: model.life + 1, has: new Map() });
  Object.assign(telegram, { photo: null, asked: [] });
  files.clear();
  [owner, buyer, admin] = [await makeUser(), await makeUser(), await makeUser()];
  await db.insert(platformStaff).values({ userId: admin.id, role: "super_admin" });
  A = await makeShop(
    "hana-bags",
    owner,
    [
      { name: "Red leather bag", priceSantim: 120_000, stock: 3 },
      { name: "Blue leather bag", priceSantim: 90_000, stock: 3 },
    ],
    { type: "general", name: "Hana Bags" },
  );
  B = await makeShop("selam", await makeUser(), [{ name: "Brick tote bag", priceSantim: 70_000, stock: 3 }], {
    type: "general",
    name: "Selam",
  });
  await photoOf("Red leather bag", "red");
  await photoOf("Blue leather bag", "blue");
  await photoOf("Brick tote bag", "brick");
});
/** Switched on by the super admin: the first round starts the model, the next reads the photos. */
async function on() {
  await setSwitch(admin.id, "photo_search", true, null);
  await sweep();
  return sweep();
}

describe("search with a photo", () => {
  it("is off at first: no camera, no model, no answer", async () => {
    expect(await sweep()).toBe(0);
    expect(model.ready).toBe(false);
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: false });
    expect((await ask(buyer, "#f00")).status).toBe(503);
    expect(await db.select().from(productLooks)).toEqual([]);
    // Words in the address that look like a photo's numbers don't get past the switch either.
    expect((await call(buyer, `/find?v=${"A".repeat(512)}`)).status).toBe(503);
    expect((await call(buyer, "/find?q=bag")).body.total).toBe(3);
  });

  it("finds what looks like it in every open shop, the most alike first", async () => {
    expect(await on()).toBe(3);
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: true });
    const r = await ask(buyer, COLOURS.red!);
    expect(r.status).toBe(200);
    expect(r.body.v).toMatch(/^[\w-]{512}$/);
    expect(r.body.category).toMatchObject({ key: "bags", label: { en: "Bags" } });
    const found = await call(buyer, `/find?v=${r.body.v}`);
    expect(names(found)).toEqual(["Red leather bag", "Brick tote bag"]);
    expect(found.body).toMatchObject({ total: 2, sort: "best", next: null, near: [] });
  });

  it("goes on like any other search: words, filters, prices", async () => {
    await on();
    const { v } = (await ask(buyer, COLOURS.red!)).body;
    expect(names(await call(buyer, `/find?v=${v}&q=tote`))).toEqual(["Brick tote bag"]);
    expect(names(await call(buyer, `/find?v=${v}&sort=up`))).toEqual(["Brick tote bag", "Red leather bag"]);
    expect(names(await call(buyer, `/find?v=${v}&max=800`))).toEqual(["Brick tote bag"]);
    expect(names(await call(buyer, `/find?v=${v}&f=cat:bags`))).toHaveLength(2);
    expect(names(await call(buyer, `/find?v=${v}&f=cat:shoes`))).toEqual([]);
    expect(names(await call(buyer, `/find?v=${v}&shop=hana-bags`))).toEqual(["Red leather bag"]);
    // The Filters page counts only what looks like the photo.
    expect((await call(buyer, `/find/filters?v=${v}`)).body).toMatchObject({ total: 2, stock: 2 });
    // Not numbers of ours: an ordinary search.
    expect((await call(buyer, `/find?v=${v}x&q=bag`)).body.total).toBe(3);
  });

  it("never shows a closed shop's items or hidden ones", async () => {
    await on();
    const { v } = (await ask(buyer, COLOURS.red!)).body;
    await db.update(shops).set({ status: "paused" }).where(eq(shops.id, B.shopId));
    expect(names(await call(buyer, `/find?v=${v}`))).toEqual(["Red leather bag"]);
    await db
      .update(products)
      .set({ status: "hidden" })
      .where(eq(products.id, await idOf("Red leather bag")));
    await indexProducts([await idOf("Red leather bag")]);
    expect((await call(buyer, `/find?v=${v}`)).body.total).toBe(0);
  });

  it("isn't thrown off by what can't be shown: a closed shop's twin of the photo", async () => {
    await photoOf("Blue leather bag", "#602020");
    await on();
    // Alike, but less than half as much as the twin is.
    const twin = await idOf("Brick tote bag");
    const far = await idOf("Blue leather bag");
    const { v } = (await ask(buyer, COLOURS.red!)).body;
    const numbers = new Int8Array(Buffer.from(v, "base64url"));
    model.has.clear();
    model.has.set(twin, numbers);
    const less = new Int8Array(384);
    less[0] = 40;
    less[1] = 110;
    model.has.set(far, less);
    forgetAnswers();
    await sweep();
    model.has.set(far, less);
    model.has.set(twin, numbers);
    model.has.delete(await idOf("Red leather bag"));
    expect(names(await call(buyer, `/find?v=${v}`))).toEqual(["Brick tote bag"]);
    forgetAnswers();
    await sweep();
    model.has.set(far, less);
    model.has.set(twin, numbers);
    model.has.delete(await idOf("Red leather bag"));
    await db.update(shops).set({ status: "closed" }).where(eq(shops.id, B.shopId));
    expect(names(await call(buyer, `/find?v=${v}`))).toEqual(["Blue leather bag"]);
  });

  it("shows the camera only once it knows the shops' photos", async () => {
    await setSwitch(admin.id, "photo_search", true, null);
    await sweep();
    expect(model.ready).toBe(true);
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: false });
    expect((await ask(buyer, COLOURS.red!)).status).toBe(503);
    await sweep();
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: true });
    // Started anew: it knows nothing until it is told again.
    model.has.clear();
    model.life++;
    expect((await ask(buyer, COLOURS.red!)).status).toBe(503);
  });

  it("takes no big picture from the app, however small its file", async () => {
    await on();
    const big = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: "#f00" } })
      .webp()
      .toBuffer();
    expect((await call(buyer, "/find/photo", { photo: big.toString("base64") })).status).toBe(422);
  });

  it("says so when it is no photo, too big, too many, or it has no time", async () => {
    await on();
    const say = async (photo: string) => {
      const r = await call(buyer, "/find/photo", { photo });
      return [r.status, r.body.error?.code];
    };
    expect(await say(Buffer.from("<svg>".repeat(40)).toString("base64"))).toEqual([422, "validation_failed"]);
    expect(await say("A".repeat(62_000))).toEqual([422, "validation_failed"]);
    expect(await say("not a photo at all, only words".repeat(10))).toEqual([422, "validation_failed"]);
    expect((await call(buyer, "/find/photo", { photo: "A".repeat(80_000) })).status).toBe(413);
    model.busy = true;
    expect((await ask(buyer, "#f00")).status).toBe(503);
    model.busy = false;
    let last = 200;
    for (let i = 0; i < 25 && last === 200; i++) last = (await ask(buyer, "#f00")).status;
    expect(last).toBe(429);
    expect((await ask(owner, "#f00")).status).toBe(200);
  });

  it("needs a signed-in person", async () => {
    await on();
    expect((await app.request("/v1/find/photo")).status).toBe(401);
  });

  it("stops when it is switched off again", async () => {
    await on();
    await setSwitch(admin.id, "photo_search", false, null);
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: false });
    await sweep();
    expect(model.ready).toBe(false);
  });
});

describe("the shops' photos", () => {
  it("are read once, and again only when the first photo is another one", async () => {
    await on();
    expect(model.reads).toBe(3);
    expect(await sweep()).toBe(0);
    await photoOf("Blue leather bag", "red", "new.webp");
    expect(await sweep()).toBe(1);
    expect(model.reads).toBe(4);
    const { v } = (await ask(buyer, COLOURS.red!)).body;
    expect((await call(buyer, `/find?v=${v}`)).body.total).toBe(3);
  });

  it("that can't be read wait a day, and don't hold up the others", async () => {
    files.set("Red leather bag.webp", null);
    files.set("Blue leather bag.webp", Buffer.from("broken"));
    expect(await on()).toBe(3);
    expect(model.has.size).toBe(1);
    expect(await sweep()).toBe(0);
    files.set("Red leather bag.webp", await picture("#f00"));
    await db.execute(sql`update product_looks set updated_at = now() - interval '25 hours'`);
    expect(await sweep()).toBe(2);
    expect(model.has.size).toBe(2);
  });

  it("are not given up for a day when the storage doesn't answer", async () => {
    await setSwitch(admin.id, "photo_search", true, null);
    await sweep();
    const down = () =>
      photoSweep(
        () => false,
        async () => {
          throw new Error("storage");
        },
      );
    expect(await down()).toBe(0);
    expect(await db.select().from(productLooks)).toEqual([]);
    expect((await call(buyer, "/find/photo")).body).toEqual({ on: false });
    expect(await sweep()).toBe(3);
  });

  it("are not held up by one that can never be read", async () => {
    await setSwitch(admin.id, "photo_search", true, null);
    await sweep();
    const all = await db.select({ url: productPhotos.url }).from(productPhotos);
    const bad = all[all.length - 1]!.url;
    const round = () =>
      photoSweep(
        () => false,
        async (key) => {
          if (key === bad) throw new Error("storage");
          return Buffer.from(key);
        },
      );
    expect(await round()).toBe(2);
    expect(await db.select().from(productLooks)).toHaveLength(2);
    await round();
    await round();
    expect(await db.select().from(productLooks)).toHaveLength(3);
  });

  it("are searched although two can never be read", async () => {
    await setSwitch(admin.id, "photo_search", true, null);
    await sweep();
    const [good] = await db.select({ url: productPhotos.url }).from(productPhotos);
    const round = () =>
      photoSweep(
        () => false,
        async (key) => {
          if (key !== good!.url) throw new Error("storage");
          return Buffer.from(key);
        },
      );
    for (let i = 0; i < 4; i++) await round();
    expect((await call(buyer, "/find/photo")).body).toMatchObject({ on: true });
  });

  it("are told again to a model that started anew", async () => {
    await on();
    expect(model.has.size).toBe(3);
    model.has.clear();
    model.life++;
    await sweep();
    expect(model.has.size).toBe(3);
    expect(model.reads).toBe(3);
  });

  it("are not taken for read while the model is busy", async () => {
    await setSwitch(admin.id, "photo_search", true, null);
    await sweep();
    model.busy = true;
    expect(await sweep()).toBe(0);
    model.busy = false;
    expect(await sweep()).toBe(3);
  });

  it("go with their shop and their product", async () => {
    await on();
    await deleteShop(A.shopId, admin.id, "Hana Bags", "Asked for by the owner");
    expect((await db.select().from(productLooks)).map((l) => l.shopId)).toEqual([B.shopId]);
  });
});

describe("a photo sent to the bot", () => {
  let bot: Bot;
  let calls: { method: string; payload: Record<string, unknown> }[];
  let n = 0;
  beforeEach(() => {
    calls = [];
    bot = createBot("0:offline-test-token");
    bot.botInfo = { id: 1, is_bot: true, first_name: "Yene Store", username: "yenestorebot" } as never;
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    });
  });
  const send = async (u: User, more: Record<string, unknown> = {}, id = ++n) => {
    await bot.handleUpdate({
      update_id: ++n,
      message: {
        message_id: id,
        date: 1_800_000_000,
        chat: { id: u.id, type: "private", first_name: "A" },
        from: { id: u.id, is_bot: false, first_name: "A" },
        photo: [
          { file_id: "small", file_unique_id: "s", width: 90, height: 90 },
          { file_id: "middle", file_unique_id: "m", width: 320, height: 320 },
          { file_id: "big", file_unique_id: "b", width: 1280, height: 1280 },
        ],
        ...more,
      },
    } as never);
  };
  const answers = () => calls.filter((c) => c.method !== "sendChatAction");

  it("is answered with the items that look like it", async () => {
    await on();
    telegram.photo = await picture(COLOURS.red!, "webp");
    await send(buyer);
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    const [a] = answers();
    expect(a!.method).toBe("sendPhoto");
    expect(a!.payload.caption).toMatch(
      /^<b>These look like it<\/b>\n\n1\. <a href="https:\/\/t\.me\/yenestorebot\?startapp=[^"]+">Red leather bag<\/a>\n1,200 ETB · Hana Bags\n2\. .*Brick tote bag/,
    );
    // A small size is enough, and the photo itself is nowhere.
    expect(telegram.asked).toEqual(["middle"]);
    expect(await db.select().from(postMessages)).toEqual([]);
  });

  it("is answered once: for an album, and when Telegram sends it again", async () => {
    await on();
    telegram.photo = await picture(COLOURS.red!);
    const again = ++n;
    await send(buyer, {}, again);
    await send(buyer, {}, again);
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    for (let i = 0; i < 3; i++) await send(buyer, { media_group_id: "album" });
    await vi.waitFor(() => expect(answers()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 100));
    expect(answers()).toHaveLength(2);
  });

  it("says so when nothing looks like it, or it can't be read", async () => {
    await on();
    telegram.photo = await picture("#00ff00");
    await send(buyer);
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]!.payload.text).toMatch(/^No shop has anything that looks like this today/);
    telegram.photo = null;
    await send(buyer);
    await vi.waitFor(() => expect(answers()).toHaveLength(2));
    expect(answers()[1]!.payload.text).toBe("This photo can't be read. Please try another one.");
  });

  it("gets the way in while the search is off, and a shop's post is still a post", async () => {
    await send(buyer);
    expect(answers()[0]!.payload.text).toBe(START_TEXT);
    expect(telegram.asked).toEqual([]);
    await on();
    await send(owner, { caption: "New bag\n1,200 birr" });
    expect(await db.select().from(postMessages)).toHaveLength(1);
    expect(answers()).toHaveLength(1);
  });
});

it("keeps as many numbers as the table and the address expect", async () => {
  await on();
  const [l] = await db.select().from(productLooks).limit(1);
  expect(l!.numbers).toHaveLength(NUMBERS);
  expect(await db.select().from(variants)).toHaveLength(3);
});
