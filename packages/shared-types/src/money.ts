/**
 * Money rule (CLAUDE.md #5): integers only, never floats.
 *  - Micros: USDC base units, 6 decimals. 1_000_000n = $1.
 *  - Shares: share base units, 6 decimals. 1_000_000n = 1 share.
 *  - Price:  micros per whole share. 640_000n = 64¢.
 * Over JSON every one of these travels as a decimal string.
 */
export type Micros = bigint;
export type Shares = bigint;
export type PriceMicros = bigint;

export const MICROS_PER_USD = 1_000_000n;
export const SHARE_UNIT = 1_000_000n;

/** "12.5" → 12_500_000n. Rejects anything that is not a plain decimal. */
export function parseUsd(input: string): Micros {
  const s = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`invalid amount: ${input}`);
  const [whole = "0", frac = ""] = s.split(".");
  return BigInt(whole) * MICROS_PER_USD + BigInt(frac.padEnd(6, "0"));
}

/** 12_500_000n → "12.50" */
export function formatUsd(m: Micros, dp = 2): string {
  const neg = m < 0n;
  const abs = neg ? -m : m;
  const scale = 10n ** BigInt(6 - dp);
  const rounded = (abs + scale / 2n) / scale;
  const div = 10n ** BigInt(dp);
  const whole = (rounded / div).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = dp > 0 ? "." + (rounded % div).toString().padStart(dp, "0") : "";
  return `${neg ? "-" : ""}${whole}${frac}`;
}

/** shares bought for `usd` at `price` (floor, favours the venue). */
export function sharesFor(usd: Micros, price: PriceMicros): Shares {
  if (price <= 0n) return 0n;
  return (usd * SHARE_UNIT) / price;
}

/** cost of `shares` at `price` (ceil). */
export function costOf(shares: Shares, price: PriceMicros): Micros {
  return (shares * price + SHARE_UNIT - 1n) / SHARE_UNIT;
}

export function bps(amount: bigint, basisPoints: bigint): bigint {
  return (amount * basisPoints) / 10_000n;
}
