/** Auctions and buy together (2 January 2027). Mounted in market.ts. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../middleware/auth";
import { sharedRateLimit } from "../lib/rate-limit";
import { ApiError } from "../lib/errors";
import { errorIn, langOf } from "../lib/i18n-errors";
import { requirePlatform } from "../services/admin-applications";
import { ALL_STAFF } from "../services/admin-shops";
import {
  adminAuctions,
  auctionBids,
  auctionFor,
  auctionList,
  auctionView,
  buyNow,
  countOpen,
  checkAuction,
  createAuction,
  dropLimit,
  finishAuction,
  giveUp,
  myAuctions,
  offerNext,
  placeBid,
  platformStop,
  saidBought,
  setAuctionRules,
  shopAuction,
  shopAuctions,
  stopAuction,
} from "../services/auctions";
import { postAuction } from "../services/channels";
import {
  askDepositBack,
  createDepositUpload,
  decideReturn,
  myDeposit,
  returnDetail,
  submitDeposit,
} from "../services/deposits";
import {
  groupView,
  joinGroup,
  leaveGroup,
  myGroups,
  saveOffer,
  shopGroups,
  startGroup,
  stopGroup,
  togetherOn,
} from "../services/groups";
import { requireMember, resolveVisibleShop } from "../services/shops";
import { body, idParam, positiveInt } from "./helpers";

export const auctionRoutes = new Hono<AuthEnv>();
const r = auctionRoutes;
const EDITORS = ["owner", "manager"] as const;
const santim = z.number().int().positive().max(1e12);
const id10 = (c: Context) => c.req.param("id") ?? "";
const codeOf = (c: Context) => c.req.param("code") ?? "";
const reason = z.object({ reason: z.string().max(300) });

/** Bidding and joining are quick taps, but never hundreds of them. */
async function calm(userId: number, what: string, limit: number) {
  const ok = await sharedRateLimit(`${what}:${userId}`, { limit, windowMs: 10 * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
}

// ── Auctions, for everyone ───────────────────────────────────

r.get("/auctions", async (c) => {
  const q = z
    .object({
      tab: z.enum(["ending", "new"]).catch("ending"),
      kind: z.string().max(40).optional(),
      page: z.coerce.number().int().min(0).max(500).catch(0),
    })
    .parse(c.req.query());
  return c.json(await auctionList(q));
});
r.get("/auctions/mine", async (c) => c.json(await myAuctions(c.get("user").id)));
r.get("/auctions/:id", async (c) => {
  const view = await auctionView(id10(c), c.get("user"));
  if (c.req.query("open") === "1" && !view.own) await countOpen(view.id);
  return c.json(view);
});
r.get("/auctions/:id/bids", async (c) => c.json(await auctionBids(id10(c), c.get("user").id)));
r.post("/auctions/:id/bids", async (c) => {
  const user = c.get("user");
  await calm(user.id, "bid", 60);
  const input = await body(
    c,
    z.object({
      amountSantim: santim,
      maxSantim: santim.nullable().default(null),
      sure: z.boolean().default(false),
    }),
  );
  return c.json(await placeBid(user, id10(c), input));
});
r.delete("/auctions/:id/limit", async (c) => c.json(await dropLimit(c.get("user"), id10(c))));
r.post("/auctions/:id/buy", async (c) => {
  await calm(c.get("user").id, "bid", 60);
  return c.json(await buyNow(c.get("user"), id10(c)));
});

const place = {
  fulfilment: z.enum(["delivery", "pickup"]),
  zoneId: positiveInt.nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
};
r.post("/auctions/:id/finish", async (c) => {
  const input = await body(
    c,
    z.object({
      order: z
        .object({ ...place, deliveryFeeSantim: z.number().int().min(0).max(1e12).optional() })
        .nullable(),
    }),
  );
  const o = input.order;
  return c.json(
    await finishAuction(
      c.get("user"),
      id10(c),
      o && {
        ...o,
        zoneId: o.zoneId ?? undefined,
        address: o.address ?? undefined,
        note: o.note ?? undefined,
      },
    ),
  );
});

// ── The deposit to bid ───────────────────────────────────────

r.get("/deposit", async (c) => c.json(await myDeposit(c.get("user"))));
r.post("/deposit/receipt", async (c) => {
  const user = c.get("user");
  await calm(user.id, "deposit-photo", 12);
  const { contentType } = await body(
    c,
    z.object({ contentType: z.enum(["image/jpeg", "image/png", "image/webp"]) }),
  );
  return c.json(await createDepositUpload(user, contentType));
});
r.post("/deposit", async (c) => {
  const user = c.get("user");
  await calm(user.id, "deposit", 12);
  await submitDeposit(
    user,
    await body(
      c,
      z.object({
        amountSantim: santim,
        method: z.enum(["telebirr", "bank"]),
        reference: z.string().max(60),
        receiptKey: z.string().max(120),
        auctionId: z
          .string()
          .regex(/^[A-Za-z0-9]{10}$/)
          .nullable()
          .default(null),
      }),
    ),
  );
  return c.json(await myDeposit(user), 201);
});
r.post("/deposit/back", async (c) => {
  const user = c.get("user");
  await calm(user.id, "deposit-back", 12);
  await askDepositBack(user);
  return c.json(await myDeposit(user));
});
r.get("/admin/deposit-returns/:id", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin", "reviewer"]);
  return c.json(await returnDetail(idParam(c)));
});
r.post("/admin/deposit-returns/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin", "reviewer"]);
  const answer = await body(
    c,
    z.union([
      z.object({ sent: z.literal(true), reference: z.string().max(60) }),
      z.object({ sent: z.literal(false), note: z.string().max(600) }),
    ]),
  );
  await decideReturn(user.id, idParam(c), answer);
  return c.json(await returnDetail(idParam(c)));
});

// ── Auctions, for the shop ───────────────────────────────────

r.get("/manage/:code/auctions", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c));
  return c.json(await shopAuctions(shopId));
});
const newAuction = z.object({
  productId: z.string().regex(/^[A-Za-z0-9]{6}$/),
  variantId: positiveInt,
  firstSantim: santim,
  stepSantim: santim,
  reserveSantim: santim.nullable().default(null),
  buyNowSantim: santim.nullable().default(null),
  startsAt: z.iso.datetime({ offset: true }).nullable().default(null),
  endsAt: z.iso.datetime({ offset: true }),
  channels: z.array(positiveInt).max(10).default([]),
  fee: z
    .object({
      method: z.enum(["telebirr", "bank"]),
      reference: z.string().max(60),
      receiptKey: z.string().max(120),
      amountSantim: santim,
    })
    .nullable()
    .default(null),
});
/** Asked before the shop is shown where to send its hosting fee. */
r.post("/manage/:code/auctions/check", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await calm(user.id, "auction-check", 60);
  await checkAuction(shop, shopId, user.id, await body(c, newAuction));
  return c.json({ ok: true });
});
r.post("/manage/:code/auctions", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await calm(user.id, "auction", 30);
  const input = await body(c, newAuction);
  const a = await createAuction(shop, shopId, user.id, input);
  // The auction stands even when its post can't be made; the page says so.
  let posted: string | null = null;
  try {
    // An auction that waits for its fee is posted when it starts.
    if (a.status === "open") await postAuction(shop, shopId, user.id, a.id, input.channels);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    posted = errorIn(langOf(c.req.header("accept-language")), err.message);
  }
  return c.json({ number: a.id, id: a.publicId, notPosted: posted }, 201);
});
r.get("/manage/:code/auctions/:id", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeOf(c));
  return c.json(await shopAuction(shopId, idParam(c), { id: user.id, role }));
});
r.post("/manage/:code/auctions/:id/post", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const { channels } = await body(c, z.object({ channels: z.array(positiveInt).min(1).max(10) }));
  await postAuction(shop, shopId, user.id, idParam(c), channels);
  return c.json({ ok: true });
});
r.post("/manage/:code/auctions/:id/stop", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await stopAuction(shopId, user.id, idParam(c), (await body(c, reason)).reason);
  return c.json({ ok: true });
});
r.post("/manage/:code/auctions/:id/bought", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await saidBought(shopId, user.id, idParam(c), (await body(c, z.object({ bought: z.boolean() }))).bought);
  return c.json({ ok: true });
});
r.post("/manage/:code/auctions/:id/offer", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await offerNext(shopId, user.id, idParam(c));
  return c.json({ ok: true });
});
r.post("/manage/:code/auctions/:id/keep", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c), EDITORS);
  await giveUp(shopId, idParam(c));
  return c.json({ ok: true });
});

// ── Auctions, for the team ───────────────────────────────────

r.get("/admin/auctions", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  const list = await adminAuctions(c.req.query("tab") === "running" ? "running" : "check");
  return c.json({ ...list, canDecide: role !== "support", canChange: role === "super_admin" });
});
r.put("/admin/auctions/rules", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({
      maxDays: z.number().int().optional(),
      finishHours: z.number().int().optional(),
      depositPct: z.number().int().optional(),
      hostFeeSantim: z.number().int().optional(),
      freeVerified: z.boolean().optional(),
    }),
  );
  return c.json({ rules: await setAuctionRules(user.id, input) });
});
r.post("/admin/auctions/:id/stop", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin", "reviewer"]);
  await platformStop(user.id, idParam(c), (await body(c, reason)).reason);
  return c.json({ ok: true });
});

// ── Buy together ─────────────────────────────────────────────

const join = z.object({ ...place, variantId: positiveInt, unitSantim: santim });

r.get("/shops/:code/products/:id/together", async (c) => {
  const { shopId } = await resolveVisibleShop(codeOf(c));
  const [together, auction] = await Promise.all([
    togetherOn(shopId, id10(c), c.get("user")),
    auctionFor(shopId, id10(c)),
  ]);
  return c.json({ together, auction });
});
r.post("/shops/:code/products/:id/groups", async (c) => {
  const user = c.get("user");
  await calm(user.id, "group", 30);
  const { shopId } = await resolveVisibleShop(codeOf(c));
  return c.json(await startGroup(user, shopId, id10(c), await body(c, join)), 201);
});
r.get("/groups/mine", async (c) => c.json(await myGroups(c.get("user").id)));
r.get("/groups/:id", async (c) => c.json(await groupView(id10(c), c.get("user"))));
r.post("/groups/:id/join", async (c) => {
  await calm(c.get("user").id, "group", 30);
  return c.json(await joinGroup(c.get("user"), id10(c), await body(c, join)));
});
r.post("/groups/:id/leave", async (c) => c.json(await leaveGroup(c.get("user"), id10(c))));

r.get("/manage/:code/groups", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c));
  return c.json(await shopGroups(shopId));
});
r.put("/manage/:code/products/:id/together", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const input = await body(
    c,
    z.object({
      offSantim: santim,
      people: z.number().int().min(2).max(20),
      hours: z.number().int().min(6).max(72),
      near: z.boolean(),
      active: z.boolean(),
    }),
  );
  return c.json(await saveOffer(shopId, user.id, id10(c), input));
});
r.post("/manage/:code/groups/:id/stop", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  return c.json(await stopGroup(shopId, user.id, id10(c), (await body(c, reason)).reason));
});
