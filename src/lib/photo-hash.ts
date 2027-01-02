/**
 * What a photo looks like in 128 bits, so the same picture is found again after it was made smaller
 * or saved again. Each bit says whether a spot is darker than the one beside it (across) or under it
 * (down), on a 9×9 grey copy.
 */
import sharp from "sharp";

export interface PhotoHash {
  across: bigint;
  down: bigint;
}

/** Null for a photo that can't be read, or is one flat colour (every flat photo looks the same). */
export async function photoHash(file: Buffer): Promise<PhotoHash | null> {
  let px: Buffer;
  try {
    px = await sharp(file, { limitInputPixels: 24_000_000, sequentialRead: true })
      .rotate()
      .flatten({ background: "#ffffff" })
      .greyscale()
      .resize(9, 9, { fit: "fill" })
      .raw()
      .toBuffer();
  } catch {
    return null;
  }
  if (Math.max(...px) - Math.min(...px) < 12) return null;
  let across = 0n;
  let down = 0n;
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      const at = px[y * 9 + x]!;
      across = (across << 1n) | (at < px[y * 9 + x + 1]! ? 1n : 0n);
      down = (down << 1n) | (at < px[(y + 1) * 9 + x]! ? 1n : 0n);
    }
  // Postgres keeps 64 bits as a signed number.
  return { across: BigInt.asIntN(64, across), down: BigInt.asIntN(64, down) };
}
