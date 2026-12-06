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
