/**
 * AletCloud writes AWS_* variables into an app when a bucket is linked to it
 * (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3, S3_BUCKET; its docs also
 * mention AWS_ENDPOINT_URL and AWS_REGION).
 * Accept those as fallbacks for our S3_* names, so a linked bucket works without
 * copying credentials by hand. Explicit S3_* values always win. Adapted from LENS; unlike LENS,
 * storage is optional here, so a name is only filled when a fallback really has a value
 * (assigning undefined to process.env would store the text "undefined").
 */
export function applyS3Aliases(e: NodeJS.ProcessEnv = process.env): void {
  const fill = (name: string, ...fallbacks: Array<string | undefined>) => {
    if (e[name]) return;
    const value = fallbacks.find(Boolean);
    if (value) e[name] = value;
  };
  fill("S3_ENDPOINT", e.AWS_ENDPOINT_URL_S3, e.AWS_ENDPOINT_URL);
  fill("S3_REGION", e.AWS_REGION, e.AWS_DEFAULT_REGION);
  // AletCloud's only region; the link doesn't send one.
  if (!e.S3_REGION && e.S3_ENDPOINT?.includes("s3.aletcloud.com")) e.S3_REGION = "et-addis-1";
  fill("S3_ACCESS_KEY_ID", e.AWS_ACCESS_KEY_ID);
  fill("S3_SECRET_ACCESS_KEY", e.AWS_SECRET_ACCESS_KEY);
  // Path-style public URL (https://endpoint/bucket) unless set explicitly. With
  // S3_FORCE_PATH_STYLE=false, set S3_PUBLIC_URL yourself (the bucket is then in the host name).
  if (!e.S3_PUBLIC_URL && e.S3_ENDPOINT && e.S3_BUCKET) {
    e.S3_PUBLIC_URL = `${e.S3_ENDPOINT.replace(/\/+$/, "")}/${e.S3_BUCKET}`;
  }
}
