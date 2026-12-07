import { formatUsd } from "@forefi/shared-types";

/** One-tap limits (session_grants). Enforced here because Privy's Solana policies have no USD/day caps. */
export interface OneTapLimits {
  perTradeMicros: bigint;
  perDayMicros: bigint;
}

export type LimitCheck = { ok: true } | { ok: false; reason: "per_trade" | "per_day" };

/**
 * @param usd      this order's spend
 * @param spent24h spend already signed with the one-tap signer in the last 24 hours
 */
export function checkOneTapLimits(usd: bigint, spent24h: bigint, limits: OneTapLimits): LimitCheck {
  if (usd > limits.perTradeMicros) return { ok: false, reason: "per_trade" };
  if (spent24h + usd > limits.perDayMicros) return { ok: false, reason: "per_day" };
  return { ok: true };
}

const readMicros = (v: unknown): bigint | undefined => {
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return undefined;
};

/** `markets.meta.minUsdMicros` / `maxUsdMicros`, written by the indexer from the venue's rules (Jupiter: $5; Forecast: $5–$1,000). */
export function marketOrderBounds(meta: Record<string, unknown> | null | undefined): { min?: bigint; max?: bigint } {
  const out: { min?: bigint; max?: bigint } = {};
  const min = readMicros(meta?.minUsdMicros);
  const max = readMicros(meta?.maxUsdMicros);
  if (min !== undefined && min > 0n) out.min = min;
  if (max !== undefined && max > 0n) out.max = max;
  return out;
}

/** null when a buy of `usd` fits the market's bounds, else the plain-words reason (sent as `invalid`). */
export function orderSizeProblem(usd: bigint, meta: Record<string, unknown> | null | undefined): string | null {
  const { min, max } = marketOrderBounds(meta);
  const dollars = (m: bigint): string => (m % 1_000_000n === 0n ? (m / 1_000_000n).toString() : formatUsd(m));
  if (min !== undefined && usd < min) return `Minimum is $${dollars(min)} for this market.`;
  if (max !== undefined && usd > max) return `Maximum is $${dollars(max)} for this market.`;
  return null;
}
