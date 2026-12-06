import { SHARE_UNIT } from "@forefi/shared-types";

/** Position accounting — integers only (CLAUDE.md #5). */
export interface PositionState {
  shares: bigint;
  /** Cost basis of the shares still held. */
  cost: bigint;
  realized: bigint;
}

export const EMPTY_POSITION: PositionState = { shares: 0n, cost: 0n, realized: 0n };

/** Buying adds shares and cost; the weighted average price is cost / shares. */
export function applyBuy(p: PositionState, shares: bigint, usd: bigint): PositionState {
  if (shares < 0n || usd < 0n) throw new Error("negative fill");
  return { shares: p.shares + shares, cost: p.cost + usd, realized: p.realized };
}

/**
 * Selling removes a pro-rata slice of the cost basis (floor) and books
 * proceeds − that slice as realized PnL. Selling everything clears the basis
 * exactly, so no dust is left behind.
 */
export function applySell(p: PositionState, shares: bigint, usd: bigint): PositionState {
  if (shares < 0n || usd < 0n) throw new Error("negative fill");
  const sold = shares > p.shares ? p.shares : shares;
  const costOut = sold === p.shares ? p.cost : p.shares === 0n ? 0n : (p.cost * sold) / p.shares;
  return { shares: p.shares - sold, cost: p.cost - costOut, realized: p.realized + usd - costOut };
}

/** Micros per whole share; 0 when flat. */
export function avgPrice(p: Pick<PositionState, "shares" | "cost">): bigint {
  return p.shares === 0n ? 0n : (p.cost * SHARE_UNIT) / p.shares;
}

/** Cost basis attributed to `shares` of a position (used for the sell quote's profit). */
export function costBasisOf(p: Pick<PositionState, "shares" | "cost">, shares: bigint): bigint {
  if (p.shares === 0n) return 0n;
  const s = shares > p.shares ? p.shares : shares;
  return s === p.shares ? p.cost : (p.cost * s) / p.shares;
}
