/**
 * Shop kinds (kinds.png): what a shop sells decides the product fields, the options that make
 * versions, and how buyers act. The kinds live in the shop_kinds table (services/kinds.ts), so the
 * super admin can add and edit them; these helpers apply one kind's rules to a product.
 */
import type { KindField } from "../db/schema";

/** The parts of a kind the product rules need. */
export interface KindRules {
  fields: KindField[];
  options: string[];
  mode: "order" | "ask";
  units: Array<"item" | "day" | "month">;
}

/** Most options a product can have, and most values one option can have. */
export const MAX_OPTIONS = 2;
export const MAX_OPTION_VALUES = 12;
/** Most combinations (variants) one product can have. */
export const MAX_VARIANTS = 100;
export const MAX_FACT_LENGTH = 120;

/**
 * Facts are kept for the kind's shown fields (empty values dropped). A field the super admin
 * hid keeps what the shop typed before (`old`), so it comes back if the field is shown again.
 */
export function cleanFacts(
  kind: Pick<KindRules, "fields">,
  facts: Record<string, string>,
  old: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of kind.fields) {
    if (f.hidden) {
      const v = old[f.key];
      if (v) out[f.key] = v;
      continue;
    }
    const v = facts[f.key]?.trim();
    if (v) out[f.key] = v.slice(0, MAX_FACT_LENGTH);
  }
  return out;
}

/** Option names allowed for the kind: its own list, or (none fixed) up to two of the shop's own.
 * "Ask the seller" kinds have no versions: each item is one thing with one price. */
export function optionNamesAllowed(kind: Pick<KindRules, "options" | "mode">, names: string[]): boolean {
  if (kind.mode === "ask") return names.length === 0;
  if (names.length > MAX_OPTIONS) return false;
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) return false;
  const fixed = kind.options;
  return fixed.length === 0 ? true : names.every((n) => fixed.includes(n));
}
