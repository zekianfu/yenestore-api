/** What every route file needs to read a request (moved out of v1.ts, unchanged). */
import type { Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";

/** Reads and validates a JSON body; a bad body → 422 with the field messages. */
export async function body<T extends z.ZodType>(
  c: { req: { json: () => Promise<unknown> } },
  schema: T,
): Promise<z.infer<T>> {
  const raw = await c.req.json().catch(() => {
    throw new ApiError(400, "bad_request", "Send a JSON body.");
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = Object.fromEntries(
      parsed.error.issues.map((i) => [i.path.join(".") || "body", i.message]),
    );
    throw new ApiError(422, "validation_failed", "Please check the form.", fields);
  }
  return parsed.data;
}

export const positiveInt = z.coerce.number().int().positive().max(2_000_000_000);

/** A number in the path: a malformed one is simply "not found", never a server error. */
export const idParam = (c: Context, name = "id", what = "This page wasn't found.") => {
  const n = positiveInt.safeParse(c.req.param(name));
  if (!n.success) throw new ApiError(404, "not_found", what);
  return n.data;
};

/** A private photo passed through for those who may see it. Never cached anywhere. */
export function paperResponse(paper: { body: ReadableStream; type: string; size: number }) {
  return new Response(paper.body, {
    headers: {
      "Content-Type": paper.type,
      "Content-Length": String(paper.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
