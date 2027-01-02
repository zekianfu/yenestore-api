/** "From your posts": items read from posts, for the shop to check and put on sale. Mounted in market.ts. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../middleware/auth";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { errorIn, langOf } from "../lib/i18n-errors";
import { sharedRateLimit } from "../lib/rate-limit";
import { MAX_OPTION_VALUES } from "../lib/shop-types";
import { MAX_PHOTOS } from "../services/manage-catalogue";
import { leaveOut, postList, postWords, savePostItem, sellPosts, waitingPosts } from "../services/posts";
import { requireMember } from "../services/shops";
import { body, idParam, positiveInt } from "./helpers";

export const postRoutes = new Hono<AuthEnv>();
const r = postRoutes;
const EDITORS = ["owner", "manager"] as const;
/** Each makes a product; the app asks again for the rest. */
const MOST_AT_ONCE = 50;
const codeOf = (c: Context) => c.req.param("code") ?? "";
const pieces = z.number().int().min(0).max(1_000_000).nullable();

async function calm(userId: number) {
  const ok = await sharedRateLimit(`post-items:${userId}`, { limit: 600, windowMs: 10 * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
}

r.get("/manage/:code/posts", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeOf(c), EDITORS);
  return c.json(await postList(shop, shopId));
});

r.get("/manage/:code/posts/count", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c), EDITORS);
  return c.json({ ...(await waitingPosts(shopId)), bot: env.TELEGRAM_BOT_USERNAME });
});

r.get("/manage/:code/posts/:id", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeOf(c), EDITORS);
  return c.json(await postWords(shopId, idParam(c)));
});

r.put("/manage/:code/posts/:id", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const input = await body(
    c,
    z.object({
      name: z.string().max(120),
      priceSantim: z.number().int().positive().max(1_000_000_000_000).nullable(),
      sizes: z.array(z.string().max(30)).max(MAX_OPTION_VALUES),
      categoryId: positiveInt.nullable(),
      pieces,
      photos: z.array(z.string().max(200)).max(MAX_PHOTOS),
    }),
  );
  await calm(user.id);
  await savePostItem(shop, shopId, idParam(c), input);
  return c.json({ ok: true });
});

r.delete("/manage/:code/posts/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  await calm(user.id);
  await leaveOut(shopId, idParam(c));
  return c.json({ ok: true });
});

r.post("/manage/:code/posts/sell", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeOf(c), EDITORS);
  const input = await body(
    c,
    z.object({ ids: z.array(positiveInt).min(1).max(MOST_AT_ONCE), pieces: pieces.default(null) }),
  );
  await calm(user.id);
  const r = await sellPosts(shop, shopId, user.id, input.ids, input.pieces);
  return c.json({ ...r, why: r.why && errorIn(langOf(c.req.header("accept-language")), r.why) });
});
