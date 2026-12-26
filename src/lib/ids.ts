import { randomInt } from "node:crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Random id for links. Look-alike letters (0/O, 1/l/I) are left out so ids can be read aloud. */
export function randomId(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

/** 6 characters: `<shop>_p<id>` product links. ~3·10^10 values. */
export const newProductPublicId = () => randomId(6);
/** 10 characters: buyer order links. Not guessable (~3·10^17 values). */
export const newOrderPublicId = () => randomId(10);
