/** A shop's categories, and copying a product (2 Jan 2027). Mounted in market.ts. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../middleware/auth";
import { ApiError } from "../lib/errors";
import { sharedRateLimit } from "../lib/rate-limit";
import { categoryList, removeCategory, renameCategory } from "../services/categories";
import { copyProduct } from "../services/product-copy";
import { requireMember } from "../services/shops";
import { body, idParam, positiveInt } from "./helpers";

export const catalogueRoutes = new Hono<AuthEnv>();
const r = catalogueRoutes;
const EDITORS = ["owner", "manager"] as const;
const codeOf = (c: Context) => c.req.param("code") ?? "";

async function calm(userId: number) {
  const ok = await sharedRateLimit(`catalogue:${userId}`, { limit: 100, windowMs: 10 * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
}

r.get("/manage/:code/categories", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c), EDITORS);
  return c.json({ categories: await categoryList(shopId) });
});

r.put("/manage/:code/categories/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const { name } = await body(c, z.object({ name: z.string().max(60) }));
  await calm(user.id);
  await renameCategory(shopId, user.id, idParam(c), name);
  return c.json({ ok: true });
});

r.post("/manage/:code/categories/:id/remove", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const { moveTo } = await body(c, z.object({ moveTo: positiveInt.nullable() }));
  await calm(user.id);
  await removeCategory(shopId, user.id, idParam(c), moveTo);
  return c.json({ ok: true });
});

r.post("/manage/:code/products/:publicId/copy", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await calm(user.id);
  return c.json(await copyProduct(shop, shopId, user.id, c.req.param("publicId")), 201);
});
