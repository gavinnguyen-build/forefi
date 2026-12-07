/**
 * Forefi featured markets (scripts/seed-featured.ts): written by us, opened from the seed wallet
 * with Forefi's market authority (docs/DECISIONS.md D1), settled by the resolver keeper.
 * Crypto questions settle from Pyth at trading close; the others from the named official source.
 * Pure planning only — no network, no keys — so it is unit-tested.
 */
import { createHash } from "node:crypto";

export type FeaturedSettle = { kind: "price_feed"; symbol: string; op: ">" | "<"; value: string } | { kind: "source"; url: string };

export interface FeaturedSpec {
  /** Stable id: pm_amm_markets.featured_key and the seed of the on-chain ids. Never change it once seeded. */
  key: string;
  question: string;
  answers: "yes_no" | string[];
  category: "crypto" | "economy" | "sports";
  /** Rules shown in the app: exactly what makes YES (or each answer) win. */
  rules: string;
  settledBy: FeaturedSettle;
  /** ISO, UTC. Trading stops (= on-chain end_ts); price markets are observed at this instant. */
  tradingStops: string;
  /** ISO, UTC. When the answer is expected to be public. */
  resultBy: string;
  /** Yes/No only; groups start evenly (the program requires 10_000 / N bps per leg). */
  startingOddsPct?: number;
}

const PYTH_RULE = (sym: string, level: string, when: string) =>
  `Resolves YES if the Pyth ${sym}/USD price published for ${when} is strictly above $${level}. ` +
  `Equal or below resolves NO. Source: Pyth Network price feed Crypto.${sym}/USD (aggregate price, not EMA). ` +
  "If no Pyth price within 60 seconds of that time is available by the result deadline plus 24 hours, the market resolves NO.";

export const FEATURED: readonly FeaturedSpec[] = [
  {
    key: "btc-above-45k-2026-12-11",
    question: "Bitcoin above $45,000 on Friday Dec 11?",
    answers: "yes_no",
    category: "crypto",
    rules: PYTH_RULE("BTC", "45,000", "Friday, December 11, 2026 at 20:00 UTC"),
    settledBy: { kind: "price_feed", symbol: "BTC", op: ">", value: "45000" },
    tradingStops: "2026-12-11T20:00:00Z",
    resultBy: "2026-12-11T20:05:00Z",
    startingOddsPct: 60,
  },
  {
    key: "eth-above-1500-2026-12-14",
    question: "Ether above $1,500 on Monday Dec 14?",
    answers: "yes_no",
    category: "crypto",
    rules: PYTH_RULE("ETH", "1,500", "Monday, December 14, 2026 at 16:00 UTC"),
    settledBy: { kind: "price_feed", symbol: "ETH", op: ">", value: "1500" },
    tradingStops: "2026-12-14T16:00:00Z",
    resultBy: "2026-12-14T16:05:00Z",
    startingOddsPct: 45,
  },
  {
    key: "sol-above-60-2026-12-18",
    question: "SOL above $60 on Friday Dec 18?",
    answers: "yes_no",
    category: "crypto",
    rules: PYTH_RULE("SOL", "60", "Friday, December 18, 2026 at 20:00 UTC"),
    settledBy: { kind: "price_feed", symbol: "SOL", op: ">", value: "60" },
    tradingStops: "2026-12-18T20:00:00Z",
    resultBy: "2026-12-18T20:05:00Z",
    startingOddsPct: 50,
  },
  {
    key: "btc-above-50k-2026-close",
    question: "Bitcoin ends 2026 above $50,000?",
    answers: "yes_no",
    category: "crypto",
    rules: PYTH_RULE("BTC", "50,000", "January 1, 2027 at 00:00 UTC"),
    settledBy: { kind: "price_feed", symbol: "BTC", op: ">", value: "50000" },
    tradingStops: "2027-01-01T00:00:00Z",
    resultBy: "2027-01-01T00:05:00Z",
    startingOddsPct: 35,
  },
  {
    key: "sol-above-70-2026-close",
    question: "SOL ends 2026 above $70?",
    answers: "yes_no",
    category: "crypto",
    rules: PYTH_RULE("SOL", "70", "January 1, 2027 at 00:00 UTC"),
    settledBy: { kind: "price_feed", symbol: "SOL", op: ">", value: "70" },
    tradingStops: "2027-01-01T00:00:00Z",
    resultBy: "2027-01-01T00:05:00Z",
    startingOddsPct: 30,
  },
  {
    key: "fomc-2026-12-decision",
    question: "What will the Fed do on December 9?",
    answers: ["Cut", "Hold", "Hike"],
    category: "economy",
    rules:
      "Settled by the FOMC statement released after the December 8–9, 2026 meeting on federalreserve.gov. " +
      "Cut: the upper bound of the federal funds target range is lowered from its level before the meeting (any size). " +
      "Hike: it is raised. Hold: it is unchanged. If no statement is released by December 11, 2026, every answer resolves NO.",
    settledBy: { kind: "source", url: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm" },
    tradingStops: "2026-12-09T18:00:00Z",
    resultBy: "2026-12-09T20:00:00Z",
  },
  {
    key: "epl-leader-2027-01-01",
    question: "Who tops the Premier League on New Year's Day?",
    answers: ["Arsenal", "Liverpool", "Manchester City", "Another club"],
    category: "sports",
    rules:
      "Settled by the official Premier League table on premierleague.com as it stands at 12:00 UTC on January 1, 2027 " +
      "(ranking by points, then the league's own tie-breakers). The club in first place wins; 'Another club' wins if it is any club not listed.",
    settledBy: { kind: "source", url: "https://www.premierleague.com/tables" },
    tradingStops: "2026-12-31T23:00:00Z",
    resultBy: "2027-01-01T12:00:00Z",
  },
];

/** u48 ids derived from the key: the same key always maps to the same on-chain PDAs. */
export function featuredIds(key: string, legs: number): { marketIds: bigint[]; groupId: bigint | null } {
  const u48 = (label: string): bigint => {
    const h = createHash("sha256").update(`forefi-featured:${key}:${label}`).digest();
    let n = 0n;
    for (const b of h.subarray(0, 6)) n = (n << 8n) | BigInt(b);
    return n === 0n ? 1n : n;
  };
  return { marketIds: Array.from({ length: legs }, (_, i) => u48(`leg:${i}`)), groupId: legs > 1 ? u48("group") : null };
}

/** The on-chain name is at most 64 bytes; cut on a character boundary. */
export function onchainName(text: string): string {
  let out = "";
  for (const ch of text.trim()) {
    if (Buffer.byteLength(out + ch, "utf8") > 64) break;
    out += ch;
  }
  return out;
}

export interface PlanInput {
  now: Date;
  /** Seed per featured market (USDC micros); split evenly across the answers of a group. */
  seedMicros: bigint;
  /** featured_key → state of the DB rows (absent = never seeded). */
  existing: ReadonlyMap<string, "pending" | "open" | "resolved" | "cancelled">;
  /** Minimum time trading must stay open after the transaction lands. */
  minLeadMs?: number;
  /** Per-leg minimum seed (program minimum is 0.001 USDC; we want a tradeable pool). */
  minLegSeedMicros?: bigint;
}

export type PlanAction = "create" | "resume" | "skip";
export interface PlanItem {
  spec: FeaturedSpec;
  action: PlanAction;
  reason: string;
  legs: number;
  seedPerLeg: bigint;
  /** Total USDC that leaves the seed wallet for this market (perLeg × legs, remainder stays). */
  seedTotal: bigint;
  ids: { marketIds: bigint[]; groupId: bigint | null };
  initialPriceBps: number;
  endTs: number;
}

export function planFeatured(specs: readonly FeaturedSpec[], input: PlanInput): PlanItem[] {
  const minLead = input.minLeadMs ?? 15 * 60_000;
  const minLeg = input.minLegSeedMicros ?? 1_000_000n;
  const seen = new Set<string>();
  return specs.map((spec) => {
    const legs = spec.answers === "yes_no" ? 1 : spec.answers.length;
    const seedPerLeg = input.seedMicros / BigInt(legs);
    const endTs = Math.floor(Date.parse(spec.tradingStops) / 1000);
    const initialPriceBps = spec.answers === "yes_no" ? (spec.startingOddsPct ?? 50) * 100 : Math.floor(10_000 / legs);
    const base = { spec, legs, seedPerLeg, seedTotal: seedPerLeg * BigInt(legs), ids: featuredIds(spec.key, legs), initialPriceBps, endTs };
    const skip = (reason: string): PlanItem => ({ ...base, action: "skip", reason });
    if (seen.has(spec.key)) return skip("duplicate key");
    seen.add(spec.key);
    const state = input.existing.get(spec.key);
    if (state === "open" || state === "resolved") return skip(`already seeded (${state})`);
    if (!Number.isFinite(endTs) || endTs * 1000 < input.now.getTime() + minLead) return skip("trading would stop too soon");
    if (Date.parse(spec.resultBy) < Date.parse(spec.tradingStops)) return skip("result before trading stops");
    if (onchainName(spec.question) !== spec.question.trim()) return skip("question longer than 64 bytes");
    if (spec.answers !== "yes_no" && (legs < 2 || legs > 32 || spec.answers.some((a) => onchainName(a) !== a.trim() || !a.trim()))) return skip("bad answers");
    if (spec.answers === "yes_no" && !(initialPriceBps >= 100 && initialPriceBps <= 9900)) return skip("bad starting odds");
    if (seedPerLeg < minLeg) return skip(`seed below ${minLeg} micros per answer`);
    if (state === "pending" || state === "cancelled") return { ...base, action: "resume", reason: "rows exist, not open yet: check chain, then finish" };
    return { ...base, action: "create", reason: "new" };
  });
}
