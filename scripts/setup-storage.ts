/**
 * Creates the photo bucket (if missing), makes its objects publicly readable so
 * product photos can be served directly, and allows the Mini App (MINIAPP_URL) to
 * upload straight from the phone (CORS). Works with any S3-compatible service: the
 * local RustFS container or AletCloud object storage. Adapted from LENS.
 *
 *   npm run storage:setup
 */
import "../src/config/load-dotenv";
import { applyS3Aliases } from "../src/config/s3-aliases";
import {
  CreateBucketCommand,
  DeleteBucketPolicyCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  S3Client,
} from "@aws-sdk/client-s3";

async function main() {
  applyS3Aliases();
  const bucket = process.env.S3_BUCKET!;
  const s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION ?? "us-east-1",
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    },
  });

  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`• bucket ${bucket} exists`);
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`✓ created bucket ${bucket}`);
  }

  // Public read for objects only (no listing, no writes). Some providers only offer this as a
  // switch in their console and refuse bucket policies from a key scoped to one bucket.
  try {
    await s3.send(
      new PutBucketPolicyCommand({
        Bucket: bucket,
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: "*",
              Action: ["s3:GetObject"],
              Resource: [`arn:aws:s3:::${bucket}/*`],
            },
          ],
        }),
      }),
    );
    console.log("✓ public-read policy applied");
  } catch (err) {
    console.warn("! could not apply the public-read policy; turn on public read in the storage console", err);
  }

  await setupPrivate(s3);

  // Uploads from the Mini App: presigned POST, then the photo is shown back.
  const adminOrigin = process.env.MINIAPP_URL?.replace(/\/+$/, "");
  if (!adminOrigin) {
    console.warn("! MINIAPP_URL is not set: skipped the CORS rule, so uploads will fail in the browser");
    return;
  }
  try {
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [adminOrigin],
              AllowedMethods: ["POST", "GET"],
              AllowedHeaders: ["*"],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
    console.log(`✓ CORS rule applied (uploads allowed from ${adminOrigin})`);
  } catch (err) {
    // Some providers manage CORS only in their console.
    console.warn(`! could not apply the CORS rule; set it in the storage console instead`, err);
  }
}

/**
 * The private bucket for application papers: created if missing, any bucket policy removed so
 * nothing in it can be read without keys, and uploads allowed from the Mini App (POST only).
 */
async function setupPrivate(s3: S3Client) {
  const bucket = process.env.S3_PRIVATE_BUCKET;
  if (!bucket) {
    console.warn("! S3_PRIVATE_BUCKET is not set: applications can't upload their papers");
    return;
  }
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`• private bucket ${bucket} exists`);
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`✓ created private bucket ${bucket}`);
  }
  try {
    await s3.send(new DeleteBucketPolicyCommand({ Bucket: bucket }));
    console.log("✓ private bucket has no public policy");
  } catch (err) {
    console.warn("! could not clear the private bucket's policy; check it is not public", err);
  }
  const origin = process.env.MINIAPP_URL?.replace(/\/+$/, "");
  if (!origin) return;
  try {
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [origin],
              AllowedMethods: ["POST"],
              AllowedHeaders: ["*"],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
    console.log(`✓ private bucket CORS rule applied (uploads only, from ${origin})`);
  } catch (err) {
    console.warn("! could not apply the private bucket's CORS rule", err);
  }
}

main().catch((err) => {
  console.error("✗ storage setup failed", err);
  process.exit(1);
});
