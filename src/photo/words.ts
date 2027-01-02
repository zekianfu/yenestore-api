/** What the server and its photo process (child.ts) say to each other. */

/** The picture the model looks at: 224 by 224. */
export const SIDE = 224;
/** How many numbers it makes of it. */
export const NUMBERS = 384;

export type Ask = { n: number } & (
  | { do: "read"; rgb: Uint8Array }
  | { do: "add"; photos: [id: number, numbers: Int8Array][] }
  | { do: "near"; numbers: Int8Array; least: number; most: number }
);
/** `n` is the question's; 0 is said once, when it is ready. */
export interface Answer {
  n: number;
  numbers?: Int8Array;
  found?: { id: number; alike: number }[];
  failed?: string;
}
