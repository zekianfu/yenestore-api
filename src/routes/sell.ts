/**
 * Selling without a shop, questions, an item's reviews and "Problem with my order" (2 January 2027).
 * Mounted in market.ts, after the sign-in check.
 */
import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  CONDITIONS,
  ID_KINDS,
  PROBLEM_ANSWERS,
  PROBLEM_REASONS,
  products,
  REPORT_REASONS,
} from "../db/schema";
import { shortLinkBase } from "../env";
import { ApiError } from "../lib/errors";
import { sharedRateLimit } from "../lib/rate-limit";
import { shortThingLink } from "../lib/start-param";
import type { AuthEnv } from "../middleware/auth";
import { requirePlatform } from "../services/admin-applications";
import { ALL_STAFF } from "../services/admin-shops";
import { adminId, createIdUpload, decideId, openIdPhoto, sendId, waitingIds } from "../services/id-check";
import {
  buyerSays,
  closeProblem,
  createProblemUpload,
  photoForBuyer,
  photoForShop,
  photoForTeam,
  problemOfOrder,
  shopAnswers,
  shopOpenProblems,
  shopProblems,
  teamProblem,
  teamProblems,
  tellProblem,
} from "../services/order-problems";
import {
  answer,
  ask,
  myQuestions,
  myThreadAbout,
  myUnread,
  publicAnswers,
  readThread,
  shopQuestions,
  shopWaiting,
  showAnswer,
  stopThread,
} from "../services/questions";
import { reportThing, reportThread } from "../services/reports";
import { createReviewUpload, itemReviews } from "../services/reviews";
import { requireMember, resolveShop, resolveVisibleShop } from "../services/shops";
import { IMAGE_TYPES, type ImageType } from "../services/storage";
import {
  adminThing,
  adminThings,
  approveThing,
  createThing,
  createThingUpload,
  declineThing,
  endThing,
  getSellSettings,
  listThings,
  ownThing,
  renewThing,
  sellPage,
  setSellSettings,
  THING_CHECKERS,
  THING_KINDS,
  thingAreas,
  thingPage,
  thingPhone,
  updateThing,
} from "../services/things";
import { body, idParam, paperResponse, positiveInt } from "./helpers";

export const sell = new Hono<AuthEnv>();

const CHECKERS = [...THING_CHECKERS];
const EDITORS = ["owner", "manager"] as const;
const code = (c: Context) => c.req.param("code") ?? "";
const publicId = (c: Context, name = "id", what = "This isn't for sale any more.") => {
  const id = c.req.param(name) ?? "";
  if (!/^[A-Za-z0-9]{6,10}$/.test(id)) throw new ApiError(404, "not_found", what);
  return id;
};
const orderId = (c: Context) => publicId(c, "publicId", "Order not found.");
const page = (c: Context) => {
  const a = positiveInt.optional().safeParse(c.req.query("after") || undefined);
  return a.success ? a.data : undefined;
};
const photoAt = (c: Context) => {
  const n = z.coerce.number().int().min(0).max(9).safeParse(c.req.param("n"));
  if (!n.success) throw new ApiError(404, "not_found", "Photo not found.");
  return n.data;
};
const limit = async (key: string, most: number, minutes = 10) => {
  const r = await sharedRateLimit(key, { limit: most, windowMs: minutes * 60_000 });
  if (!r.ok) throw new ApiError(429, "rate_limited", "Too many attempts. Please wait a moment.");
};
const contentType = z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]);
const photoLimit = (userId: number) => limit(`person-photo:${userId}`, 40);
/** Telegram ids pass 2^31, unlike our own. */
const personParam = (c: Context) => {
  const n = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).safeParse(c.req.param("userId"));
  if (!n.success) throw new ApiError(404, "not_found", "This page wasn't found.");
  return n.data;
};

// ── What people sell ─────────────────────────────────────────

sell.get("/things", async (c) =>
  c.json(
    await listThings({
      q: c.req.query("q")?.slice(0, 80),
      category: c.req.query("category")?.slice(0, 24) || undefined,
      after: page(c),
    }),
  ),
);
sell.get("/things/:id", async (c) => {
  const user = c.get("user");
  const thing = await thingPage(user, publicId(c));
  return c.json({
    ...thing,
    link: shortThingLink(shortLinkBase, thing.id),
    question: await myThreadAbout(user.id, "thing", thing.id),
  });
});
sell.post("/things/:id/phone", async (c) => c.json(await thingPhone(c.get("user"), publicId(c))));

const reportBody = z.object({ reason: z.enum(REPORT_REASONS), note: z.string().max(1000).nullish() });
sell.post("/things/:id/report", async (c) => {
  const user = c.get("user");
  await limit(`report:${user.id}`, 10);
  const { reason, note } = await body(c, reportBody);
  return c.json(await reportThing(user.id, publicId(c), reason, note), 201);
});

// ── The seller's side ────────────────────────────────────────

const fee = z.object({
  method: z.enum(["telebirr", "bank"]),
  reference: z.string().max(80),
  receiptKey: z.string().max(160),
  amountSantim: z.number().int().positive(),
});
const thing = z.object({
  name: z.string().max(200),
  priceSantim: z.number().int().positive(),
  talks: z.boolean(),
  category: z.string().max(24),
  condition: z.enum(CONDITIONS),
  area: z.string().max(100),
  description: z.string().max(2000).nullish(),
  showPhone: z.boolean(),
  photos: z.array(z.string().max(160)).max(6),
});

sell.get("/sell", async (c) => c.json(await sellPage(c.get("user"))));
sell.get("/sell/choices", (c) => c.json({ kinds: THING_KINDS, areas: thingAreas(), conditions: CONDITIONS }));
sell.post("/sell/photo", async (c) => {
  const user = c.get("user");
  await photoLimit(user.id);
  const input = await body(c, z.object({ kind: z.enum(["thing", "fee", "id"]), contentType }));
  return c.json(
    input.kind === "id"
      ? await createIdUpload(user, input.contentType)
      : await createThingUpload(user, input.kind, input.contentType),
  );
});
sell.post("/sell/id", async (c) => {
  const user = c.get("user");
  await limit(`sell-id:${user.id}`, 5, 60);
  const input = await body(c, z.object({ kind: z.enum(ID_KINDS), key: z.string().max(160) }));
  return c.json({ id: await sendId(user, input) }, 201);
});
sell.post("/sell/things", async (c) => {
  const input = await body(c, thing.extend({ clientKey: z.string().min(8).max(40), fee: fee.optional() }));
  return c.json({ id: await createThing(c.get("user"), input) }, 201);
});
sell.get("/sell/things/:id", async (c) => c.json(await ownThing(c.get("user"), publicId(c))));
sell.put("/sell/things/:id", async (c) =>
  c.json(await updateThing(c.get("user"), publicId(c), await body(c, thing))),
);
sell.post("/sell/things/:id/renew", async (c) => {
  const input = await body(c, z.object({ fee: fee.optional() }));
  return c.json(await renewThing(c.get("user"), publicId(c), input.fee));
});
sell.post("/sell/things/:id/sold", async (c) => {
  await endThing(c.get("user"), publicId(c), "sold");
  return c.json({ ok: true });
});
sell.delete("/sell/things/:id", async (c) => {
  await endThing(c.get("user"), publicId(c), "removed");
  return c.json({ ok: true });
});

// ── Questions ────────────────────────────────────────────────

const words = z.object({ body: z.string().max(2000) });
sell.post("/questions", async (c) => {
  const input = await body(
    c,
    words.extend({
      kind: z.enum(["item", "thing", "auction"]),
      id: z.string().max(12),
      shop: z.string().max(40).optional(),
    }),
  );
  return c.json({ id: await ask(c.get("user"), input, input.body) }, 201);
});
sell.get("/questions", async (c) => c.json(await myQuestions(c.get("user").id, page(c))));
sell.get("/questions/unread", async (c) => c.json({ unread: await myUnread(c.get("user").id) }));
sell.get("/questions/:id", async (c) => c.json(await readThread(c.get("user").id, idParam(c))));
sell.post("/questions/:id", async (c) => {
  const user = c.get("user");
  await answer(user, idParam(c), (await body(c, words)).body);
  return c.json(await readThread(user.id, idParam(c)), 201);
});
sell.post("/questions/:id/stop", async (c) => {
  await stopThread(c.get("user").id, idParam(c));
  return c.json({ ok: true });
});
sell.post("/questions/:id/report", async (c) => {
  const user = c.get("user");
  await limit(`report:${user.id}`, 10);
  const { reason, note } = await body(c, reportBody);
  return c.json(await reportThread(user.id, idParam(c), reason, note), 201);
});

/** What an item's page shows under it: its own stars and reviews, and answers the shop shows. */
sell.get("/shops/:code/products/:publicId/talk", async (c) => {
  const { shopId } = await resolveVisibleShop(code(c));
  const [p] = await db
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.shopId, shopId),
        eq(products.publicId, publicId(c, "publicId")),
        eq(products.status, "active"),
      ),
    );
  if (!p) throw new ApiError(404, "not_found", "This item is no longer available.");
  const after = page(c);
  const [reviews, answers, question] = await Promise.all([
    itemReviews(shopId, p.id, after),
    after ? [] : publicAnswers("item", p.id),
    after ? null : myThreadAbout(c.get("user").id, "item", p.id),
  ]);
  return c.json({ ...reviews, answers, question });
});

sell.post("/shops/:code/orders/:publicId/review-photo", async (c) => {
  const user = c.get("user");
  await photoLimit(user.id);
  const { shopId } = await resolveShop(code(c));
  const input = await body(c, z.object({ contentType }));
  return c.json(await createReviewUpload(user, shopId, orderId(c), input.contentType));
});

// ── Problem with my order ────────────────────────────────────

sell.get("/shops/:code/orders/:publicId/problem", async (c) => {
  const { shopId } = await resolveShop(code(c));
  return c.json(await problemOfOrder(shopId, c.get("user").id, orderId(c)));
});
sell.post("/shops/:code/orders/:publicId/problem-photo", async (c) => {
  const user = c.get("user");
  await photoLimit(user.id);
  const { shopId } = await resolveShop(code(c));
  const input = await body(c, z.object({ contentType }));
  return c.json(await createProblemUpload(user, shopId, orderId(c), input.contentType));
});
sell.post("/shops/:code/orders/:publicId/problem", async (c) => {
  const user = c.get("user");
  await limit(`problem:${user.id}`, 10);
  const { shopId } = await resolveShop(code(c));
  const input = await body(
    c,
    z.object({
      reason: z.enum(PROBLEM_REASONS),
      body: z.string().max(2000).nullish(),
      photos: z.array(z.string().max(160)).max(3).optional(),
    }),
  );
  await tellProblem(user, shopId, orderId(c), input);
  return c.json(await problemOfOrder(shopId, user.id, orderId(c)), 201);
});
for (const what of ["solved", "team"] as const)
  sell.post(`/shops/:code/orders/:publicId/problem/${what}`, async (c) => {
    const user = c.get("user");
    const { shopId } = await resolveShop(code(c));
    await buyerSays(user, shopId, orderId(c), what);
    return c.json(await problemOfOrder(shopId, user.id, orderId(c)));
  });
sell.get("/shops/:code/orders/:publicId/problem/photos/:n", async (c) => {
  const { shopId } = await resolveShop(code(c));
  return paperResponse(await photoForBuyer(shopId, c.get("user").id, orderId(c), photoAt(c)));
});

// ── The shop ─────────────────────────────────────────────────

const member = (c: Context<AuthEnv>, roles?: readonly ("owner" | "manager")[]) =>
  requireMember(c.get("user").id, code(c), roles);

/** Small counts for the shop's own pages. */
sell.get("/manage/:code/asks", async (c) => {
  const { shopId } = await member(c);
  const [questions, problems] = await Promise.all([shopWaiting(shopId), shopOpenProblems(shopId)]);
  return c.json({ questions, problems });
});
sell.get("/manage/:code/questions", async (c) => {
  const { shopId } = await member(c);
  return c.json(await shopQuestions(shopId, c.req.query("tab") !== "all", page(c)));
});
sell.post("/manage/:code/questions/:id/show", async (c) => {
  const { shopId } = await member(c, EDITORS);
  const { show } = await body(c, z.object({ show: z.boolean() }));
  await showAnswer(shopId, c.get("user").id, idParam(c), show);
  return c.json({ ok: true });
});
sell.get("/manage/:code/problems", async (c) => {
  const { shopId } = await member(c);
  return c.json(await shopProblems(shopId, c.req.query("tab") === "all" ? "all" : "open", page(c)));
});
sell.post("/manage/:code/problems/:id", async (c) => {
  const { shopId } = await member(c, EDITORS);
  const input = await body(
    c,
    z.object({ answer: z.enum(PROBLEM_ANSWERS), note: z.string().max(1000).nullish() }),
  );
  await shopAnswers(shopId, c.get("user").id, idParam(c), input);
  return c.json({ ok: true });
});
sell.get("/manage/:code/problems/:id/photos/:n", async (c) => {
  const { shopId } = await member(c);
  return paperResponse(await photoForShop(shopId, idParam(c), photoAt(c)));
});

// ── Yene Store's team ────────────────────────────────────────

sell.get("/admin/things", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  const tab = z.enum(["waiting", "live", "declined"]).catch("waiting").parse(c.req.query("tab"));
  return c.json({ ...(await adminThings(tab, page(c))), settings: await getSellSettings() });
});
sell.put("/admin/things/settings", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({
      free: z.number().int().min(0).max(100).optional(),
      feeSantim: z.number().int().min(0).max(10_000_000).optional(),
    }),
  );
  return c.json({ settings: await setSellSettings(user.id, input) });
});
sell.get("/admin/things/:id", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json({ ...(await adminThing(idParam(c))), canDecide: role !== "support" });
});
sell.post("/admin/things/:id/approve", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  await approveThing(user.id, idParam(c), (await body(c, z.object({ seen: z.string().max(40) }))).seen);
  return c.json({ ok: true });
});
sell.post("/admin/things/:id/decline", async (c) => {
  const user = c.get("user");
  const role = await requirePlatform(user.id, ALL_STAFF);
  const input = await body(c, z.object({ reason: z.string().max(600), refund: z.boolean().optional() }));
  await declineThing({ id: user.id, canDecide: role !== "support" }, idParam(c), input.reason, input.refund);
  return c.json({ ok: true });
});

// IDs: only those who check them. Each opening of a photo is written down.
sell.get("/admin/ids", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return c.json({ ids: await waitingIds() });
});
sell.get("/admin/ids/:userId", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return c.json(await adminId(personParam(c)));
});
sell.get("/admin/ids/:userId/photo", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  return paperResponse(await openIdPhoto(user.id, personParam(c)));
});
sell.post("/admin/ids/:userId", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const input = await body(
    c,
    z.object({
      decision: z.enum(["approve", "ask", "decline"]),
      sentAt: z.string().max(40),
      note: z.string().max(600).nullish(),
    }),
  );
  await decideId(user.id, personParam(c), input.decision, input.sentAt, input.note);
  return c.json({ ok: true });
});

sell.get("/admin/problems", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await teamProblems(c.req.query("tab") === "all" ? "all" : "waiting", page(c)));
});
sell.get("/admin/problems/:id", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await teamProblem(idParam(c)));
});
sell.post("/admin/problems/:id/close", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ALL_STAFF);
  const input = await body(c, z.object({ outcome: z.string().max(1000), moneyBack: z.boolean().nullish() }));
  await closeProblem(user.id, idParam(c), input.outcome, input.moneyBack ?? null);
  return c.json({ ok: true });
});
sell.get("/admin/problems/:id/photos/:n", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return paperResponse(await photoForTeam(idParam(c), photoAt(c)));
});
