/** Routes of the marketplace round (2 January 2027). Mounted in v1.ts, after the sign-in check. */
import { Hono } from "hono";
import { z } from "zod";
import { BAN_AREAS, BAN_REASONS } from "../db/schema";
import type { AuthEnv } from "../middleware/auth";
import { requirePlatform } from "../services/admin-applications";
import { ALL_STAFF } from "../services/admin-shops";
import {
  addBan,
  banList,
  changeBan,
  decideFlag,
  decideStrike,
  getBanRules,
  liftBan,
  myBans,
  setBanRules,
  toDecide,
} from "../services/bans";
import { auctionRoutes } from "./auctions";
import { buy } from "./buy";
import { deals } from "./deals";
import { catalogueRoutes } from "./catalogue";
import { photoRoutes } from "./photo-search";
import { postRoutes } from "./posts";
import { body, idParam, positiveInt } from "./helpers";
import { sell } from "./sell";

export const market = new Hono<AuthEnv>();
market.route("/", auctionRoutes);
market.route("/", deals);
market.route("/", buy);
market.route("/", sell);
market.route("/", postRoutes);
market.route("/", catalogueRoutes);
market.route("/", photoRoutes);

// ── Bans ─────────────────────────────────────────────────────

const days = z.number().int().min(0).max(3650);
const note = z.string().max(300);
const areas = z.array(z.enum(BAN_AREAS)).min(1).max(BAN_AREAS.length);

market.get("/me/bans", async (c) =>
  c.json({ bans: await myBans(c.get("user")), rules: await getBanRules() }),
);

market.get("/admin/bans", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  const q = z
    .object({
      over: z.enum(["0", "1"]).optional(),
      before: positiveInt.optional(),
      user: z.coerce.number().int().positive().optional(),
      shop: positiveInt.optional(),
    })
    .safeParse(c.req.query());
  const v = q.success ? q.data : {};
  const list = await banList({
    over: v.over === "1",
    before: v.before,
    userId: v.user,
    shopId: v.shop,
    full: role === "super_admin",
  });
  return c.json({ ...list, rules: await getBanRules(), canChange: role === "super_admin" });
});

market.get("/admin/bans/decide", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json({
    ...(await toDecide()),
    rules: await getBanRules(),
    canBan: role === "super_admin",
    canDecide: role !== "support",
  });
});

market.put("/admin/bans/rules", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({
      noBuyTimes: z.number().int().min(1).max(20).optional(),
      noBuyDays: days.optional(),
      cheatDays: days.optional(),
    }),
  );
  return c.json({ rules: await setBanRules(user.id, input) });
});

market.post("/admin/bans", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z
      .object({
        userId: positiveIntBig().optional(),
        shopId: positiveInt.optional(),
        areas,
        reason: z.enum(BAN_REASONS),
        note,
        days,
      })
      .refine((v) => (v.userId === undefined) !== (v.shopId === undefined), "Choose a person or a shop."),
  );
  await addBan(user.id, input);
  return c.json({ ok: true }, 201);
});

market.put("/admin/bans/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(c, z.object({ days, note }));
  await changeBan(user.id, idParam(c), input.days, input.note);
  return c.json({ ok: true });
});

market.post("/admin/bans/:id/lift", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await liftBan(user.id, idParam(c), (await body(c, z.object({ note }))).note);
  return c.json({ ok: true });
});

market.post("/admin/strikes/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin", "reviewer"]);
  await decideStrike(user.id, idParam(c), (await body(c, z.object({ counts: z.boolean() }))).counts);
  return c.json({ ok: true });
});

market.post("/admin/flags/:id", async (c) => {
  const user = c.get("user");
  const role = await requirePlatform(user.id, ["super_admin", "reviewer"]);
  const input = await body(
    c,
    z.union([
      z.object({ fine: z.literal(true) }),
      z.object({ fine: z.literal(false), who: z.enum(["person", "shop"]), days, areas, note }),
    ]),
  );
  await decideFlag({ id: user.id, canBan: role === "super_admin" }, idParam(c), input);
  return c.json({ ok: true });
});

/** Telegram ids pass 2^31, unlike our own. */
function positiveIntBig() {
  return z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
}
