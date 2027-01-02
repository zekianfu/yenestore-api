/** Wholesale prices, Deals day, and Share and earn. Mounted in market.ts. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { sharedRateLimit } from "../lib/rate-limit";
import type { AuthEnv } from "../middleware/auth";
import { requirePlatform } from "../services/admin-applications";
import { ALL_STAFF } from "../services/admin-shops";
import {
  adminDay,
  adminDays,
  buyTopPlace,
  cancelDay,
  dealChoices,
  dealsPage,
  decideItem,
  remind,
  saveDay,
  sendItems,
  shopDay,
  shopDays,
  withdrawItem,
} from "../services/deals";
import {
  adminEarn,
  answerPayout,
  manageEarn,
  myCard,
  myEarnings,
  myLink,
  myPayout,
  payPage,
  payoutReceiptKey,
  saveEarn,
  sayPaid,
  setTelebirr,
} from "../services/earn";
import { seesProfit } from "../services/money";
import { requireMember, resolveVisibleShop } from "../services/shops";
import { manageWholesale, quote, saveWholesale, wholesaleList } from "../services/wholesale";
import { createReceiptUpload, IMAGE_TYPES, readPaper, type ImageType } from "../services/storage";
import { body, idParam, positiveInt } from "./helpers";

export const deals = new Hono<AuthEnv>();

const EDITORS = ["owner", "manager"] as const;
const OWNER = ["owner"] as const;

const codeParam = (c: Context) => {
  const code = c.req.param("code") ?? "";
  if (!/^[a-z0-9-]{3,30}$/.test(code)) throw new ApiError(404, "not_found", "Shop not found.");
  return code;
};
const itemParam = (c: Context) => {
  const id = c.req.param("publicId") ?? "";
  if (!/^[A-Za-z0-9]{6}$/.test(id)) throw new ApiError(404, "not_found", "Product not found.");
  return id;
};
const santim = z.number().int().positive().max(100_000_000_000);
const imageType = z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]);
const publicId = z.string().regex(/^[A-Za-z0-9]{6}$/);
const kindKey = z.string().regex(/^[a-z][a-z0-9_]{0,23}$/);

// ── Wholesale prices ─────────────────────────────────────────

deals.get("/market/wholesale", async (c) => {
  const q = z.object({ type: kindKey.optional(), before: positiveInt.optional() }).safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  return c.json(await wholesaleList(q.data));
});

/** What this cart costs now: the cart's own prices are only what the phone remembers. */
deals.post("/shops/:code/quote", async (c) => {
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  const { lines } = await body(
    c,
    z.object({
      lines: z
        .array(z.object({ variantId: positiveInt, qty: z.number().int().min(1).max(1000) }))
        .min(1)
        .max(50),
    }),
  );
  return c.json(await quote(shop, shopId, lines));
});

deals.get("/manage/:code/products/:publicId/wholesale", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  const page = await manageWholesale(shop, shopId, itemParam(c), await seesProfit(shopId, role));
  return c.json({ ...page, canChange: role !== "staff" });
});

deals.put("/manage/:code/products/:publicId/wholesale", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      steps: z.array(z.object({ qty: z.number().int().min(1).max(1_000_000), offSantim: santim })).max(10),
      together: z.boolean(),
      only: z.boolean(),
      lowSantim: z.number().int().min(0).max(100_000_000_000),
    }),
  );
  await saveWholesale(shop, shopId, user.id, itemParam(c), input);
  const page = await manageWholesale(shop, shopId, itemParam(c), await seesProfit(shopId, role));
  return c.json({ ...page, canChange: true });
});

/** A place to put the photo of a Telebirr or bank receipt: for a top place, or for someone paid. */
deals.post("/manage/:code/receipt-uploads", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  await calm(`receipt-upload:${user.id}`, 12, 10, "Too many photos in a short time. Please wait.");
  const { contentType } = await body(c, z.object({ contentType: imageType }));
  return c.json(await createReceiptUpload(shopId, contentType));
});

async function calm(key: string, limit: number, minutes: number, sorry: string) {
  const ok = await sharedRateLimit(key, { limit, windowMs: minutes * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", sorry);
}

// ── Deals day: buyers ────────────────────────────────────────

deals.get("/market/deals", async (c) => {
  const q = z
    .object({
      type: kindKey.optional(),
      from: z.coerce.number().int().min(0).max(100_000).optional(),
      home: z.literal("1").optional(),
    })
    .safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  return c.json(await dealsPage(c.get("user").id, { ...q.data, home: q.data.home === "1" }));
});

deals.put("/market/deals/:id/remind", async (c) => {
  const { on } = await body(c, z.object({ on: z.boolean() }));
  await remind(c.get("user").id, idParam(c), on);
  return c.json({ on });
});

// ── Deals day: shops ─────────────────────────────────────────

deals.get("/manage/:code/deals", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json({ ...(await shopDays(shop, shopId)), canPay: role === "owner" });
});
deals.get("/manage/:code/deals/:id", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json({ ...(await shopDay(shop, shopId, idParam(c))), canPay: role === "owner" });
});
deals.get("/manage/:code/deals/:id/choices", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await dealChoices(shopId, idParam(c), c.req.query("q")?.slice(0, 60)));
});
deals.post("/manage/:code/deals/:id/items", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const { items } = await body(
    c,
    z.object({
      items: z
        .array(
          z.union([
            z.object({
              publicId,
              prices: z
                .array(z.object({ variantId: positiveInt, priceSantim: santim }))
                .min(1)
                .max(200),
            }),
            z.object({ publicId, percent: z.number().int().min(1).max(95) }),
          ]),
        )
        .min(1)
        .max(100),
    }),
  );
  const id = idParam(c);
  await sendItems(shop, shopId, user.id, id, items);
  return c.json({ ...(await shopDay(shop, shopId, id)), canPay: role === "owner" });
});
deals.post("/manage/:code/deal-items/:id/withdraw", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const day = await withdrawItem(shopId, user.id, idParam(c));
  return c.json({ ...(await shopDay(shop, shopId, day)), canPay: role === "owner" });
});
/** A top place is paid by the owner, like ads and the plan. */
deals.post("/manage/:code/deal-items/:id/top", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), OWNER);
  await calm(`pay:${user.id}`, 10, 60, "Too many payments in a short time. Please wait.");
  const input = await body(
    c,
    z.object({
      method: z.enum(["telebirr", "bank"]),
      reference: z.string().max(60),
      receiptKey: z.string().max(200),
      amountSantim: z.number().int().nonnegative(),
    }),
  );
  const day = await buyTopPlace(shopId, user.id, idParam(c), input);
  return c.json({ ...(await shopDay(shop, shopId, day)), canPay: role === "owner" });
});

// ── Deals day: the team ──────────────────────────────────────

const dayBody = z.object({
  nameEn: z.string().max(80),
  nameAm: z.string().max(80),
  startsAt: z.string().max(40),
  endsAt: z.string().max(40),
  minPercent: z.number().int(),
  maxItems: z.number().int(),
  topSantim: z.number().int().min(0).max(100_000_000),
  topPlaces: z.number().int(),
  tell: z.boolean(),
});

deals.get("/admin/deals", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json({ ...(await adminDays()), canChange: role === "super_admin" });
});
deals.post("/admin/deals", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json({ id: await saveDay(user.id, null, await body(c, dayBody)) });
});
deals.get("/admin/deals/:id", async (c) => {
  const role = await requirePlatform(c.get("user").id, ALL_STAFF);
  const q = z
    .object({
      tab: z.enum(["waiting", "approved", "other"]).default("waiting"),
      before: positiveInt.optional(),
    })
    .safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad filter.");
  return c.json({
    ...(await adminDay(idParam(c), q.data.tab, q.data.before)),
    canChange: role === "super_admin",
    canDecide: role !== "support",
  });
});
deals.put("/admin/deals/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json({ id: await saveDay(user.id, idParam(c), await body(c, dayBody)) });
});
deals.post("/admin/deals/:id/cancel", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { note } = await body(c, z.object({ note: z.string().max(300) }));
  await cancelDay(user.id, idParam(c), note);
  return c.json({ ok: true });
});
deals.post("/admin/deal-items/:id/decide", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin", "reviewer"]);
  const decision = await body(
    c,
    z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), note: z.string().max(300) }),
    ]),
  );
  await decideItem(user.id, idParam(c), decision);
  return c.json({ ok: true });
});

// ── Share and earn: shops ────────────────────────────────────

deals.get("/manage/:code/earn", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await manageEarn(shop, shopId, await seesProfit(shopId, role)));
});
deals.put("/manage/:code/earn", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      active: z.boolean(),
      percent: z.number().int(),
      everything: z.boolean(),
      items: z.array(publicId).max(500),
    }),
  );
  await saveEarn(shop, shopId, user.id, input);
  return c.json(await manageEarn(shop, shopId, await seesProfit(shopId, role)));
});
deals.get("/manage/:code/earn/pay/:id", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await payPage(shopId, idParam(c)));
});
deals.post("/manage/:code/earn/pay/:id", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({ amountSantim: santim, receiptKey: z.string().max(200).nullable().optional() }),
  );
  await sayPaid(shop, shopId, user.id, idParam(c), input);
  return c.json(await manageEarn(shop, shopId, await seesProfit(shopId, role)));
});

// ── Share and earn: buyers ───────────────────────────────────

deals.get("/me/payout", async (c) => c.json(await myPayout(c.get("user"))));
deals.put("/me/payout", async (c) => {
  const user = c.get("user");
  const { telebirr } = await body(c, z.object({ telebirr: z.string().max(30) }));
  await setTelebirr(user.id, telebirr);
  return c.json(await myPayout(user));
});
deals.post("/shops/:code/products/:publicId/earn", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  await calm(`earn-link:${user.id}`, 60, 10, "Too many shares in a short time. Please wait.");
  return c.json(await myLink(shop, shopId, user, itemParam(c)));
});
/** The item's card with this person's link in it, for Telegram's share box. */
deals.post("/shops/:code/products/:publicId/earn/card", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  await calm(`share:${user.id}`, 30, 10, "Too many shares in a short time. Please wait.");
  return c.json(await myCard(shop, shopId, user, itemParam(c)));
});
deals.get("/me/earnings", async (c) => c.json(await myEarnings(c.get("user"))));
deals.post("/me/earnings/payouts/:id", async (c) => {
  const user = c.get("user");
  const { got } = await body(c, z.object({ got: z.boolean() }));
  await answerPayout(user.id, idParam(c), got);
  return c.json(await myEarnings(user));
});
/** The receipt photo of the shop, for the person it paid only. Never cached anywhere. */
deals.get("/me/earnings/payouts/:id/receipt", async (c) => {
  const paper = await readPaper(await payoutReceiptKey(c.get("user").id, idParam(c)));
  return new Response(paper.body, {
    headers: {
      "Content-Type": paper.type,
      "Content-Length": String(paper.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
});

// ── Share and earn: the team ─────────────────────────────────

deals.get("/admin/earn", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await adminEarn());
});
