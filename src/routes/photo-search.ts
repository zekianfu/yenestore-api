/** Search with a photo. The results themselves come from GET /find?v=…. Mounted in market.ts. */
import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../middleware/auth";
import { categoryOf } from "../lib/find-words";
import { lookOf, photoSearchOn } from "../services/photo-search";
import { body } from "./helpers";

export const photoRoutes = new Hono<AuthEnv>();

/** Whether the camera shows in the search fields. */
photoRoutes.get("/find/photo", async (c) => c.json({ on: await photoSearchOn() }));

// The app sends the part inside the frame, a few hundred pixels wide: it fits an ordinary request.
photoRoutes.post("/find/photo", async (c) => {
  const input = await body(c, z.object({ photo: z.base64().min(100).max(60_000) }));
  const { v, category } = await lookOf(c.get("user").id, Buffer.from(input.photo, "base64"));
  const label = category && categoryOf(category)?.label;
  return c.json({ v, category: label ? { key: category, label } : null });
});
