/** Saved items, the cart of all shops, and ordering again (services/saved.ts, basket.ts). */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { sharedRateLimit } from "../lib/rate-limit";
import { SHOP_CODE_RE } from "../lib/start-param";
import type { AuthEnv } from "../middleware/auth";
import { basket, orderAgain } from "../services/basket";
import { saveItem, savedKeys, savedList, unsaveItem, wantBack } from "../services/saved";
import { resolveShop, resolveVisibleShop } from "../services/shops";
import { body, positiveInt } from "./helpers";

export const buy = new Hono<AuthEnv>();

const code = z.string().regex(SHOP_CODE_RE);
const param = (c: Context<AuthEnv>, name: string) => c.req.param(name) ?? "";
const limited = async (c: Context<AuthEnv>) => {
  const ok = await sharedRateLimit(`saved:${c.get("user").id}`, { limit: 120, windowMs: 10 * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", "Too many tries. Please wait a few minutes.");
};

buy.get("/saved", async (c) => c.json(await savedList(c.get("user").id)));
buy.get("/saved/keys", async (c) => c.json(await savedKeys(c.get("user").id)));

buy.put("/saved/:code/:item", async (c) => {
  await limited(c);
  const { shopId } = await resolveVisibleShop(param(c, "code"));
  await saveItem(c.get("user").id, shopId, param(c, "item"));
  return c.json({ saved: true });
});

// A closed shop's item can still be taken off the list.
buy.delete("/saved/:code/:item", async (c) => {
  await limited(c);
  const { shopId } = await resolveShop(param(c, "code"));
  await unsaveItem(c.get("user").id, shopId, param(c, "item"));
  return c.json({ saved: false });
});

buy.put("/saved/:code/:item/back", async (c) => {
  await limited(c);
  const { on } = await body(c, z.object({ on: z.boolean() }));
  const { shopId } = await resolveVisibleShop(param(c, "code"));
  await wantBack(c.get("user").id, shopId, param(c, "item"), on);
  return c.json({ on });
});

buy.post("/cart", async (c) => {
  const { shops } = await body(
    c,
    z.object({
      shops: z
        .array(
          z.object({
            code,
            lines: z
              .array(z.object({ variantId: positiveInt, qty: z.number().int().min(1).max(1000) }))
              .min(1)
              .max(20),
          }),
        )
        .max(20),
    }),
  );
  return c.json(await basket(c.get("user").id, shops));
});

buy.post("/shops/:code/orders/:id/again", async (c) =>
  c.json(await orderAgain(c.get("user").id, param(c, "code"), param(c, "id"))),
);
