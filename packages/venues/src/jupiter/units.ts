/**
 * Money parsing helpers (CLAUDE.md #5: integers only). Shared with the World
 * adapter. Everything here goes string → bigint; a float is never multiplied.
 */

export type Rounding = "floor" | "ceil" | "round";

/**
 * Plain decimal string → integer scaled by 10^decimals.
 * "0.5160" → 516_000n (decimals 6). Extra fractional digits are rounded per
 * `rounding` (default: half-up). Rejects exponents, NaN, empty strings.
 */
export function decimalToMicros(input: string, decimals = 6, rounding: Rounding = "round"): bigint {
  const s = input.trim();
  const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new Error(`invalid decimal: ${JSON.stringify(input)}`);
  const neg = m[1] === "-";
  const whole = m[2] || "0";
  const frac = m[3] ?? "";
  const kept = frac.slice(0, decimals).padEnd(decimals, "0");
  const rest = frac.slice(decimals);
  let v = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(kept || "0");
  if (rest !== "" && /[1-9]/.test(rest)) {
    // Rounding is applied to the magnitude, then the sign is restored.
    if (rounding === "ceil") v += 1n;
    else if (rounding === "round" && rest.charCodeAt(0) >= 53 /* "5" */) v += 1n;
  }
  return neg ? -v : v;
}

/**
 * JS number → micros. Only for fields the API hands us as a JSON number
 * (orderbook sizes, forecast percentages): we go through `toFixed` so the
 * conversion is a string parse, not `Math.round(x * 1e6)`.
 */
export function numberToMicros(n: number, decimals = 6): bigint {
  if (!Number.isFinite(n)) throw new Error(`invalid number: ${n}`);
  if (Math.abs(n) >= 1e15) throw new Error(`number too large for exact conversion: ${n}`);
  return decimalToMicros(n.toFixed(decimals), decimals);
}

/**
 * Integer base-unit field (micro USD, micro contracts) → bigint.
 * Accepts an integer string or a safe-integer JSON number; null/undefined/"" → undefined.
 */
export function intField(v: string | number | null | undefined): bigint | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`not a safe integer: ${v}`);
    return BigInt(v);
  }
  if (!/^-?\d+$/.test(v)) throw new Error(`not an integer string: ${JSON.stringify(v)}`);
  return BigInt(v);
}

/** Like intField but 0 when absent. */
export function intOrZero(v: string | number | null | undefined): bigint {
  return intField(v) ?? 0n;
}

/** Unix seconds (number or numeric string, possibly with decimals) → ISO string. */
export function unixToIso(v: string | number | null | undefined): string | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(Math.floor(n) * 1000).toISOString();
}

export function mulDivFloor(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b) / d;
}

export function mulDivCeil(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b + d - 1n) / d;
}
