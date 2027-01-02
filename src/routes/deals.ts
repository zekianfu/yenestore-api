/** Wholesale prices, Deals day, and Share and earn. Mounted in market.ts. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import type { AuthEnv } from "../middleware/auth";
import { seesProfit } from "../services/money";
import { requireMember, resolveVisibleShop } from "../services/shops";
import { manageWholesale, quote, saveWholesale, wholesaleList } from "../services/wholesale";
import { body, positiveInt } from "./helpers";

export const deals = new Hono<AuthEnv>();

const EDITORS = ["owner", "manager"] as const;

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
