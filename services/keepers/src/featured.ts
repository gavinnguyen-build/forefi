/**
 * Forefi featured markets (scripts/seed-featured.ts): written by us, opened from the seed wallet
 * with Forefi's market authority (docs/DECISIONS.md D1), settled by the resolver keeper.
 * Every one settles from machine-readable data (docs/DECISIONS.md D6): Pyth prices at trading close, FRED
 * (Fed funds upper bound), API-Sports (a fixture result) and Open-Meteo (rain). The rule texts below follow
 * apps/api crew_data/spec.py word for word in substance, so they say exactly what the resolver keeper checks.
 * Pure planning only — no network, no keys — so it is unit-tested.
 */
import { createHash } from "node:crypto";
import type { CrewSettledBy } from "@forefi/shared-types";

export type FeaturedSettle = CrewSettledBy;

export interface FeaturedSpec {
  /** Stable id: pm_amm_markets.featured_key and the seed of the on-chain ids. Never change it once seeded. */
  key: string;
  question: string;
  answers: "yes_no" | string[];
  category: "crypto" | "economy" | "sports" | "weather";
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
    key: "fed-cut-2026-12-09",
    question: "Will the Fed cut rates on December 9?",
    answers: "yes_no",
    category: "economy",
    rules:
      "Resolves YES if the upper bound of the federal funds target range in effect on December 10, 2026 (the day after the " +
      "December 9, 2026 FOMC decision) is strictly below 4%, as published by FRED, series DFEDTARU (St. Louis Fed). " +
      "The upper bound was 4% before the meeting. Equal or above resolves NO. If the value is not available by " +
      "December 11, 2026 at 18:00 UTC, the market resolves NO. " +
      "This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis.",
    settledBy: { kind: "econ", seriesId: "DFEDTARU", period: "2026-12-10", op: "<", value: "4" },
    tradingStops: "2026-12-09T05:00:00Z", // 00:00 New York on the decision day; the statement is at 14:00 ET
    resultBy: "2026-12-10T18:00:00Z",
    startingOddsPct: 25,
  },
  {
    // API-Football fixture id from TheSportsDB's idAPIfootball (docs/venues/sports.md): the seed script checks it
    // against API-Sports (teams + kick-off) before opening, and skips it without SPORTS_API_KEY.
    key: "ucl-ars-rma-2026-12-09",
    question: "Arsenal v Real Madrid: who wins?",
    answers: ["Arsenal", "Draw", "Real Madrid"],
    category: "sports",
    rules:
      "The winning answer is the result of the Champions League match Arsenal v Real Madrid (kick-off December 9, 2026 at " +
      "20:00 UTC): Arsenal, Draw, or Real Madrid. It is settled on the score after 90 minutes plus stoppage time: extra " +
      "time and penalties don't count, so a match level after 90 minutes is a draw. If the match is postponed, cancelled, " +
      "abandoned, suspended, or awarded without being played to the end, or has no final result by December 10, 2026 at " +
      "23:00 UTC, every answer resolves NO. Source: API-Sports, fixture 1635610.",
    settledBy: { kind: "sports", sport: "football", fixtureId: "1635610", league: "Champions League", home: "Arsenal", away: "Real Madrid", kickoff: "2026-12-09T20:00:00Z", pick: "match" },
    tradingStops: "2026-12-09T20:00:00Z",
    resultBy: "2026-12-09T23:00:00Z",
  },
  {
    key: "rain-hcmc-2026-12-31",
    question: "Will it rain in Ho Chi Minh City on New Year's Eve?",
    answers: "yes_no",
    category: "weather",
    rules:
      "Resolves YES if the total precipitation in Ho Chi Minh City, Vietnam (10.82, 106.63) on December 31, 2026 (local day, " +
      "Asia/Ho_Chi_Minh, UTC+7) is 0.1 mm or more (daily precipitation_sum). Less resolves NO. Source: Open-Meteo historical " +
      "weather API, ECMWF IFS model, read from January 3, 2027 at 17:00 UTC. Weather data by Open-Meteo.com (CC BY 4.0). " +
      "If the value is not available by January 4, 2027 at 17:00 UTC, the market resolves NO.",
    settledBy: {
      kind: "weather",
      place: { id: "1566083", name: "Ho Chi Minh City", admin1: "Ho Chi Minh City (HCMC)", country: "Vietnam", lat: "10.8230", lon: "106.6297", timezone: "Asia/Ho_Chi_Minh" },
      metric: "rain",
      date: "2026-12-31",
    },
    tradingStops: "2026-12-30T17:00:00Z", // 00:00 local on Dec 31
    resultBy: "2027-01-03T17:00:00Z", // 3 local days after the day ends (00:00 local Jan 4)
    startingOddsPct: 20,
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
