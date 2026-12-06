import { MICROS_PER_USD, type Outcome, SHARE_UNIT, type Side, sharesFor } from "@forefi/shared-types";

/** Integer-only stats for a wallet, replayed from its public trades. */
export interface StatTrade {
  marketId: string;
  outcome: Outcome;
  side: Side;
  usd: bigint;
  price: bigint;
  /** unix ms */
  ts: number;
}

export interface StatMarket {
  status: string;
  result: Outcome | null;
  category: string;
}

export interface Stats {
  pnl: bigint;
  volume: bigint;
  wins: number;
  losses: number;
  roiBps: number;
  topCategory: string | null;
}

export type Period = "day" | "week" | "season" | "all";
const DAY = 86_400_000;
/** Rolling windows. "season" is a rolling 90 days until product defines seasons. */
export const PERIOD_MS: Record<Period, number | null> = { day: DAY, week: 7 * DAY, season: 90 * DAY, all: null };

interface Lot {
  shares: bigint;
  cost: bigint;
  realized: bigint;
  /** Something of this position was closed with a known cost basis. */
  touched: boolean;
}

const INT4_MAX = 2_147_483_647n;

/**
 * Average-cost replay of the trades at or after `sinceMs`.
 *  - buy:  shares += usd / price, cost += usd
 *  - sell: realizes proceeds − the average cost of the shares sold. A sell with
 *          no known basis inside the window counts as volume only.
 *  - a resolved market pays $1 per winning share on what is still held.
 * A position counts as a win/loss once it is closed (sold out or resolved).
 * ROI = pnl / cost of the closed part, in basis points.
 */
export function computeStats(trades: StatTrade[], markets: Map<string, StatMarket>, sinceMs: number | null): Stats {
  const lots = new Map<string, Lot & { marketId: string; outcome: Outcome }>();
  const volByCat = new Map<string, bigint>();
  let volume = 0n;
  let closedCost = 0n;

  const ordered = trades.filter((t) => sinceMs === null || t.ts >= sinceMs).sort((a, b) => a.ts - b.ts);
  for (const t of ordered) {
    if (t.usd <= 0n) continue;
    volume += t.usd;
    const cat = markets.get(t.marketId)?.category ?? "other";
    volByCat.set(cat, (volByCat.get(cat) ?? 0n) + t.usd);

    const key = `${t.marketId}:${t.outcome}`;
    let lot = lots.get(key);
    if (!lot) {
      lot = { marketId: t.marketId, outcome: t.outcome, shares: 0n, cost: 0n, realized: 0n, touched: false };
      lots.set(key, lot);
    }
    const shares = sharesFor(t.usd, t.price);
    if (shares <= 0n) continue;
    if (t.side === "buy") {
      lot.shares += shares;
      lot.cost += t.usd;
    } else if (lot.shares > 0n) {
      const sold = shares < lot.shares ? shares : lot.shares;
      const costPart = (lot.cost * sold) / lot.shares;
      const proceeds = (t.usd * sold) / shares;
      lot.realized += proceeds - costPart;
      lot.shares -= sold;
      lot.cost -= costPart;
      closedCost += costPart;
      lot.touched = true;
    }
  }

  let pnl = 0n;
  let wins = 0;
  let losses = 0;
  for (const lot of lots.values()) {
    const m = markets.get(lot.marketId);
    const resolved = m?.status === "resolved" && m.result !== null;
    if (resolved && lot.shares > 0n) {
      const payout = m.result === lot.outcome ? (lot.shares * MICROS_PER_USD) / SHARE_UNIT : 0n;
      lot.realized += payout - lot.cost;
      closedCost += lot.cost;
      lot.shares = 0n;
      lot.cost = 0n;
      lot.touched = true;
    }
    pnl += lot.realized;
    if (lot.touched && lot.shares === 0n) {
      if (lot.realized > 0n) wins++;
      else if (lot.realized < 0n) losses++;
    }
  }

  let roi = closedCost > 0n ? (pnl * 10_000n) / closedCost : 0n;
  if (roi > INT4_MAX) roi = INT4_MAX;
  if (roi < -INT4_MAX) roi = -INT4_MAX;

  let topCategory: string | null = null;
  let best = -1n;
  for (const [cat, v] of [...volByCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (v > best) {
      best = v;
      topCategory = cat;
    }
  }
  return { pnl, volume, wins, losses, roiBps: Number(roi), topCategory };
}
