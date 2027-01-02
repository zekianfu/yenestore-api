/** A pretend photo store for tests: what was "uploaded", and what was removed. */
import { randomUUID } from "node:crypto";
import { ApiError } from "../lib/errors";
import type * as Storage from "../services/storage";
import type { User } from "../services/users";

export const bucket = new Map<string, Buffer>();
export const removed: string[] = [];
const drop = async (keys: string[]) => {
  for (const k of keys) {
    if (bucket.delete(k)) removed.push(k);
  }
};

/** For vi.mock("./storage", …): the real key rules, with the pretend store behind them. */
export const fakeStorage = (actual: typeof Storage) => ({
  ...actual,
  objectExists: async (k: string) => bucket.has(k),
  paperExists: async (k: string) => bucket.has(k),
  deleteObjects: drop,
  deletePapers: drop,
  mediaUrl: (k: string | null | undefined) => (k ? `https://img.test/${k}` : null),
  readPublicImage: async (k: string) => bucket.get(k) ?? null,
  readPaper: async (k: string) => {
    const b = bucket.get(k);
    if (!b) throw new ApiError(404, "not_found", "Photo not found.");
    return { body: new Blob([new Uint8Array(b)]).stream(), type: "image/jpeg" as const, size: b.length };
  },
  listStored: async (_bucket: string, prefix: string) => ({
    items: [...bucket.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((key) => ({ key, modified: new Date(Date.now() - 2 * 86_400_000) })),
    next: null,
  }),
});

/** Puts a photo by this person in the store. */
export async function put(user: User, kind: Storage.PersonPhoto, file: Buffer = Buffer.from("x")) {
  const { personFolder } = await import("../services/storage");
  const key = `${personFolder(kind, user.id)}${randomUUID()}.jpg`;
  bucket.set(key, file);
  return key;
}
export function clearBucket() {
  bucket.clear();
  removed.length = 0;
}
