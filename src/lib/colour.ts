/**
 * Shop colours (plan section 5). Buttons put white text on the shop's colour, so a colour is
 * only accepted when white text on it stays readable: a contrast of at least 4.5 to 1, the
 * usual minimum for normal-size text (WCAG 2 AA). The app darkens a light colour before it is
 * sent; the server only checks, so a hand-made request can't make buttons unreadable.
 */
export const MIN_CONTRAST = 4.5;
export const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

/** The 12 ready colours. All pass MIN_CONTRAST (tested). */
export const READY_COLOURS = [
  "#2A78C0", // blue
  "#0369A1", // ocean
  "#3949AB", // indigo
  "#6E3CC9", // purple
  "#C2185B", // pink
  "#D70015", // red
  "#C2410C", // orange
  "#8A5A2B", // brown
  "#946200", // gold
  "#1E7B34", // green
  "#0F766E", // teal
  "#1C1C1E", // black
] as const;

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

/** Contrast of white text on this colour, from 1 (none) to 21. */
export function whiteContrast(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

export function readableWithWhite(hex: string): boolean {
  return HEX_RE.test(hex) && whiteContrast(hex) >= MIN_CONTRAST;
}
