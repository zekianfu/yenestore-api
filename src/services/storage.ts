import { createHmac, randomUUID } from "node:crypto";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { env, storageReady } from "../env";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import type { ShopId } from "../db/scope";
import { requireOn } from "./switches";

/**
 * Photo storage (same approach as LENS): the phone uploads straight to the bucket with a
 * short-lived presigned POST, so photos never pass through this server. The POST policy fixes
 * the file type, the size and the exact key, and every key sits under its shop's own folder,
 * so a photo can only ever be attached to the shop that asked for the upload.
 */
const s3 = storageReady
  ? new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
      // A slow or unreachable storage fails in seconds instead of holding requests open.
      requestHandler: { connectionTimeout: 3000, requestTimeout: 10_000, throwOnRequestTimeout: true },
      maxAttempts: 2,
    })
  : null;

export const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
export type ImageType = keyof typeof IMAGE_TYPES;
/** Plan section 5: up to 5 MB. The app shrinks photos well below this before sending. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export type UploadKind = "product" | "logo" | "post" | "ad" | "page";

const FOLDER: Record<UploadKind, string> = {
  product: "p",
  logo: "logo",
  post: "post",
  ad: "ad",
  page: "page",
};
// s/0/ad/… holds Yene Store's own banners (no shop has id 0).
const KEY_RE = /^s\/(\d{1,9})\/(p|logo|post|ad|page)\/[0-9a-f-]{36}\.(jpg|png|webp)$/;

/** True if the key is a photo of this shop, of this kind. Anything else is refused. */
export function keyBelongsTo(key: string, shopId: ShopId, kind: UploadKind): boolean {
  const m = KEY_RE.exec(key);
  return Boolean(m && Number(m[1]) === shopId && m[2] === FOLDER[kind]);
}

function requireStorage(): S3Client {
  if (!s3) throw new ApiError(503, "storage_off", "Photo uploads aren't set up yet.");
  return s3;
}

export async function createUpload(shopId: ShopId, kind: UploadKind, contentType: ImageType) {
  await requireOn("uploads");
  const client = requireStorage();
  const key = `s/${shopId}/${FOLDER[kind]}/${randomUUID()}.${IMAGE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(client, {
    Bucket: env.S3_BUCKET!,
    Key: key,
    Conditions: [
      ["content-length-range", 1, MAX_IMAGE_BYTES],
      ["eq", "$Content-Type", contentType],
    ],
    // Keys are never reused, so a photo can be cached for good.
    Fields: { "Content-Type": contentType, "Cache-Control": "public, max-age=31536000, immutable" },
    Expires: 300,
  });
  // The signature covers the policy, not the address, so the phone may send it through a proxy.
  // Path-style storage (AletCloud, RustFS) puts the bucket in the path; virtual-hosted style
  // puts it in the host name, so there S3_UPLOAD_URL must already be the bucket's address.
  const uploadUrl = !env.S3_UPLOAD_URL
    ? url
    : env.S3_FORCE_PATH_STYLE
      ? `${env.S3_UPLOAD_URL}/${env.S3_BUCKET}`
      : env.S3_UPLOAD_URL;
  return { url: uploadUrl, fields, key, publicUrl: mediaUrl(key)! };
}

/** Saves a photo the server made itself (from a Telegram post, a copy), where the shop's own uploads go. */
export async function savePhoto(shopId: ShopId, bytes: Buffer, like = ".webp"): Promise<string> {
  const ext = /\.(jpg|png)$/.exec(like)?.[1] ?? "webp";
  const key = `s/${shopId}/${FOLDER.product}/${randomUUID()}.${ext}`;
  await requireStorage().send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET!,
      Key: key,
      Body: bytes,
      ContentType: ext === "jpg" ? "image/jpeg" : `image/${ext}`,
      CacheControl: "public, max-age=31536000, immutable",
    }),
  );
  return key;
}

/**
 * An unused upload older than this may be removed by the hourly cleaner (after 24 hours), so a
 * new photo or logo older than this is refused when it's attached: the two can never overlap.
 */
export const FRESH_UPLOAD_MS = 12 * 60 * 60_000;

/** The photo really was uploaded recently and is within the size limit. */
export async function objectExists(key: string): Promise<boolean> {
  const client = requireStorage();
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET!, Key: key }));
    const size = head.ContentLength ?? 0;
    const age = head.LastModified ? Date.now() - head.LastModified.getTime() : Infinity;
    return size > 0 && size <= MAX_IMAGE_BYTES && age < FRESH_UPLOAD_MS;
  } catch {
    return false;
  }
}

/** Removes photos no longer used. Best effort: a failure only leaves an unused file behind. */
export async function deleteObjects(keys: string[]): Promise<void> {
  if (!s3 || keys.length === 0) return;
  try {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: env.S3_BUCKET!,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  } catch (err) {
    log.warn("could not delete unused photos", { count: keys.length, err });
  }
}

// ── Private papers (plan section 4.1): licence, ID and shop photo of an application ──

/** "receipt" is the opening fee's receipt (paywall), kept with the application's other papers. */
export type PaperKind = "licence" | "id" | "shop" | "receipt";
const PAPER_RE = /^a\/(\d{1,9})\/(licence|id|shop|receipt)\/[0-9a-f-]{36}\.(jpg|png|webp)$/;

function requirePrivate(): S3Client {
  const client = requireStorage();
  if (!env.S3_PRIVATE_BUCKET) throw new ApiError(503, "storage_off", "Uploads aren't set up yet.");
  return client;
}

/** True if the key is a paper of this application, of this kind. */
export function paperBelongsTo(key: string, applicationId: number, kind: PaperKind): boolean {
  const m = PAPER_RE.exec(key);
  return Boolean(m && Number(m[1]) === applicationId && m[2] === kind);
}

/** A presigned POST into the private bucket. Nothing is ever cached or served publicly. */
export async function createPaperUpload(applicationId: number, kind: PaperKind, contentType: ImageType) {
  // The "uploads" switch is checked by the caller, which knows if this is a resend.
  const client = requirePrivate();
  const bucket = env.S3_PRIVATE_BUCKET!;
  const key = `a/${applicationId}/${kind}/${randomUUID()}.${IMAGE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(client, {
    Bucket: bucket,
    Key: key,
    Conditions: [
      ["content-length-range", 1, MAX_IMAGE_BYTES],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType, "Cache-Control": "private, no-store" },
    // Short: the address works for one upload window only, so a sent paper can't be swapped later.
    Expires: 120,
  });
  const uploadUrl = !env.S3_UPLOAD_URL
    ? url
    : env.S3_FORCE_PATH_STYLE
      ? `${env.S3_UPLOAD_URL}/${bucket}`
      : env.S3_UPLOAD_URL;
  return { url: uploadUrl, fields, key };
}

/** With fresh, also uploaded recently: an older upload may be removed by the cleaner meanwhile. */
export async function paperExists(key: string, fresh = false): Promise<boolean> {
  const client = requirePrivate();
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: env.S3_PRIVATE_BUCKET!, Key: key }));
    const size = head.ContentLength ?? 0;
    const age = head.LastModified ? Date.now() - head.LastModified.getTime() : Infinity;
    return size > 0 && size <= MAX_IMAGE_BYTES && (!fresh || age < FRESH_UPLOAD_MS);
  } catch {
    return false;
  }
}

/**
 * Reads one paper for platform staff (step 3b). The server passes it through, so the private
 * bucket never needs a public address. Only the three image types are ever served.
 */
export async function readPaper(
  key: string,
): Promise<{ body: ReadableStream; type: ImageType; size: number }> {
  const client = requirePrivate();
  if (!PAPER_RE.test(key) && !RECEIPT_RE.test(key) && !isPrivatePersonKey(key))
    throw new ApiError(404, "not_found", "Photo not found.");
  try {
    const got = await client.send(new GetObjectCommand({ Bucket: env.S3_PRIVATE_BUCKET!, Key: key }));
    const type = got.ContentType as ImageType;
    const size = got.ContentLength ?? 0;
    if (!got.Body || !(type in IMAGE_TYPES) || size <= 0 || size > MAX_IMAGE_BYTES) {
      got.Body?.transformToWebStream()
        .cancel()
        .catch(() => {});
      throw new ApiError(404, "not_found", "Photo not found.");
    }
    return { body: got.Body.transformToWebStream(), type, size };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(404, "not_found", "Photo not found.");
  }
}

/**
 * Removes everything under an application's folder except the papers it keeps. Files newer than
 * 10 minutes stay, because the phone may be uploading one that is about to be attached.
 */
export async function prunePapers(applicationId: number, keep: Array<string | null>): Promise<void> {
  if (!s3 || !env.S3_PRIVATE_BUCKET) return;
  try {
    const listed = await s3.send(
      new ListObjectsV2Command({
        Bucket: env.S3_PRIVATE_BUCKET,
        Prefix: `a/${applicationId}/`,
        MaxKeys: 200,
      }),
    );
    const cutoff = Date.now() - 10 * 60_000;
    const stale = (listed.Contents ?? [])
      .filter((o) => o.Key && !keep.includes(o.Key) && (o.LastModified?.getTime() ?? 0) < cutoff)
      .map((o) => o.Key!);
    await deletePapers(stale);
  } catch (err) {
    log.warn("could not prune papers", { applicationId, err });
  }
}

/** Removes papers no longer used. Best effort, like deleteObjects. */
export async function deletePapers(keys: string[]): Promise<void> {
  if (!s3 || !env.S3_PRIVATE_BUCKET || keys.length === 0) return;
  try {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: env.S3_PRIVATE_BUCKET,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  } catch (err) {
    log.warn("could not delete unused papers", { count: keys.length, err });
  }
}

/**
 * One page of stored files under a folder ("s/" photos and logos, "a/" papers), for the cleaner.
 * Returns nothing when storage isn't set up.
 */
export async function listStored(
  where: "public" | "private",
  prefix: string,
  opts: { token?: string; startAfter?: string } = {},
): Promise<{ items: Array<{ key: string; modified: Date }>; next?: string }> {
  const bucket = where === "public" ? env.S3_BUCKET : env.S3_PRIVATE_BUCKET;
  if (!s3 || !bucket) return { items: [] };
  const page = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: opts.token,
      StartAfter: opts.token ? undefined : opts.startAfter,
      MaxKeys: 1000,
    }),
  );
  return {
    items: (page.Contents ?? [])
      .filter((o) => o.Key && o.LastModified)
      .map((o) => ({ key: o.Key!, modified: o.LastModified! })),
    next: page.IsTruncated ? page.NextContinuationToken : undefined,
  };
}

export const PHOTO_KEY_RE = KEY_RE;
export const PAPER_KEY_RE = PAPER_RE;

// ── Plan payment receipts (paywall): private, under the shop's own folder b/<shop>/ ──

const RECEIPT_RE = /^b\/(\d{1,9})\/[0-9a-f-]{36}\.(jpg|png|webp)$/;
export const RECEIPT_KEY_RE = RECEIPT_RE;

export function receiptBelongsTo(key: string, shopId: number): boolean {
  const m = RECEIPT_RE.exec(key);
  return Boolean(m && Number(m[1]) === shopId);
}

/** A presigned POST for one receipt photo of this shop, into the private bucket. */
export async function createReceiptUpload(shopId: number, contentType: ImageType) {
  await requireOn("uploads");
  const client = requirePrivate();
  const bucket = env.S3_PRIVATE_BUCKET!;
  const key = `b/${shopId}/${randomUUID()}.${IMAGE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(client, {
    Bucket: bucket,
    Key: key,
    Conditions: [
      ["content-length-range", 1, MAX_IMAGE_BYTES],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType, "Cache-Control": "private, no-store" },
    Expires: 120,
  });
  const uploadUrl = !env.S3_UPLOAD_URL
    ? url
    : env.S3_FORCE_PATH_STYLE
      ? `${env.S3_UPLOAD_URL}/${bucket}`
      : env.S3_UPLOAD_URL;
  return { url: uploadUrl, fields, key };
}

// ── Photos a person sends, not a shop ────────────────────────

/**
 * <letter>/<tag>/<uuid>.<ext>. The tag comes from the person and what the photo is for, so only
 * who uploaded a photo can attach it, and nobody can read a Telegram id, or that a review and a
 * thing for sale are by the same person, from an address.
 */
export const PERSON_PHOTOS = {
  thing: { letter: "t", open: true },
  review: { letter: "r", open: true },
  id: { letter: "i", open: false },
  problem: { letter: "q", open: false },
  /** The receipt of what a person paid: a place for a thing, or a deposit to bid. */
  fee: { letter: "f", open: false },
} as const;
export type PersonPhoto = keyof typeof PERSON_PHOTOS;
const personKeyRe = (kind: PersonPhoto) =>
  new RegExp(`^${PERSON_PHOTOS[kind].letter}/[0-9a-f]{16}/[0-9a-f-]{36}\\.(jpg|png|webp)$`);
const THING_KEY_RE = personKeyRe("thing");
export const PERSON_KEY_RE = Object.fromEntries(
  (Object.keys(PERSON_PHOTOS) as PersonPhoto[]).map((k) => [k, personKeyRe(k)]),
) as Record<PersonPhoto, RegExp>;
const isPrivatePersonKey = (key: string) =>
  (Object.keys(PERSON_PHOTOS) as PersonPhoto[]).some(
    (k) => !PERSON_PHOTOS[k].open && PERSON_KEY_RE[k].test(key),
  );

export const personFolder = (kind: PersonPhoto, userId: number) =>
  `${PERSON_PHOTOS[kind].letter}/${createHmac("sha256", env.SESSION_SECRET)
    .update(`photo:${kind}:${userId}`)
    .digest("hex")
    .slice(0, 16)}/`;

/** True if this person uploaded the key, for this use. */
export const personKeyOk = (key: string, kind: PersonPhoto, userId: number) =>
  PERSON_KEY_RE[kind].test(key) && key.startsWith(personFolder(kind, userId));

/** A presigned POST for one photo by this person. */
export async function createPersonUpload(userId: number, kind: PersonPhoto, contentType: ImageType) {
  await requireOn("uploads");
  const { open } = PERSON_PHOTOS[kind];
  const client = open ? requireStorage() : requirePrivate();
  const bucket = open ? env.S3_BUCKET! : env.S3_PRIVATE_BUCKET!;
  const key = `${personFolder(kind, userId)}${randomUUID()}.${IMAGE_TYPES[contentType]}`;
  const { url, fields } = await createPresignedPost(client, {
    Bucket: bucket,
    Key: key,
    Conditions: [
      ["content-length-range", 1, MAX_IMAGE_BYTES],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: {
      "Content-Type": contentType,
      "Cache-Control": open ? "public, max-age=31536000, immutable" : "private, no-store",
    },
    Expires: open ? 300 : 120,
  });
  const uploadUrl = !env.S3_UPLOAD_URL
    ? url
    : env.S3_FORCE_PATH_STYLE
      ? `${env.S3_UPLOAD_URL}/${bucket}`
      : env.S3_UPLOAD_URL;
  return { url: uploadUrl, fields, key };
}

/**
 * Reads one shop photo from the public bucket (for the share card, which Telegram needs as JPEG).
 * Null when storage is off, the key isn't a shop photo, or the file is missing or too big.
 */
export async function readPublicImage(key: string): Promise<Buffer | null> {
  return fetchPublicImage(key).catch(() => null);
}

/** The same, but it throws when the storage doesn't answer, for work that can wait and try again. */
export async function fetchPublicImage(key: string): Promise<Buffer | null> {
  if (!s3 || !(KEY_RE.test(key) || THING_KEY_RE.test(key))) return null;
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
    const size = got.ContentLength ?? 0;
    if (!got.Body || size <= 0 || size > MAX_IMAGE_BYTES) {
      got.Body?.transformToWebStream()
        .cancel()
        .catch(() => {});
      return null;
    }
    return Buffer.from(await got.Body.transformToByteArray());
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    // Not there: asking again changes nothing. A refused key (401, 403) says nothing about the photo.
    if (status === 400 || status === 404 || status === 410) return null;
    throw err;
  }
}

/** Address a phone reads a stored photo from. Old full addresses are passed through unchanged. */
export function mediaUrl(key: string | null | undefined): string | null {
  if (!key) return null;
  if (/^https?:\/\//.test(key)) return key;
  if (!env.S3_PUBLIC_URL) return null;
  return `${env.S3_PUBLIC_URL}/${key}`;
}
