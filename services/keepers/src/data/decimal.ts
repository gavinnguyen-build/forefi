/**
 * Exact decimal handling for data settlement: values arrive as JSON numbers ("24.5", "0.10") or strings ("4.25")
 * and are compared as scaled bigints. Floats are never used for a decision (CLAUDE.md #5).
 */

/** "24.5" → { int: 245n, scale: 1 }; "-3" → { int: -3n, scale: 0 }. Throws on anything else. */
export function parseSigned(value: string): { int: bigint; scale: number } {
  const m = /^(-?)(\d{1,20})(?:\.(\d{1,18}))?$/.exec(value.trim());
  if (!m) throw new Error(`not a decimal: ${JSON.stringify(value)}`);
  const frac = m[3] ?? "";
  const int = BigInt(m[2]! + frac);
  return { int: m[1] ? -int : int, scale: frac.length };
}

export function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(value.trim());
}

/** Comparator on two decimal strings: -1, 0, 1. */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = parseSigned(a);
  const y = parseSigned(b);
  const s = Math.max(x.scale, y.scale);
  const l = x.int * 10n ** BigInt(s - x.scale);
  const r = y.int * 10n ** BigInt(s - y.scale);
  return l > r ? 1 : l < r ? -1 : 0;
}

/** ">": strictly above; "<": strictly below. Equal is never YES. */
export function beyond(value: string, op: ">" | "<", threshold: string): boolean {
  const c = compareDecimal(value, threshold);
  return op === ">" ? c > 0 : c < 0;
}

/**
 * JSON.parse that keeps every number as its source text (Node ≥ 21: the reviver's `context.source`), so "1.10"
 * stays "1.10" and never passes through a double.
 */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, ctx?: { source?: string }) {
    return typeof value === "number" && ctx?.source !== undefined ? ctx.source : value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}
