/**
 * Raw Jupiter Prediction API shapes, as captured in
 * packages/venues/fixtures/jupiter/ (see docs/venues/jupiter.md).
 * Only fields the adapter reads are typed; everything is optional/nullable
 * because the API is BETA and inconsistent about types.
 */
import type { TokenRef } from "@forefi/shared-types";

export const JUPITER_BASE_URL = "https://api.jup.ag/prediction/v1";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Sell proceeds and payouts land in JupUSD, not USDC (SPEC §19.3). The executor counts it in the balance and sweeps it. */
export const JUPUSD_MINT = "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD";
export const USDC: TokenRef = { symbol: "USDC", mint: USDC_MINT, decimals: 6 };
export const JUPUSD: TokenRef = { symbol: "JupUSD", mint: JUPUSD_MINT, decimals: 6 };

export const JUPITER_PREDICTION_PROGRAM = "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp";
export const JUPITER_AGGREGATOR_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** Top-level programs of a create-order / claim transaction (decoded from a live build). */
export const JUPITER_PROGRAM_IDS = [
  JUPITER_PREDICTION_PROGRAM,
  JUPITER_AGGREGATOR_V6,
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
];

/** $5 minimum order [DOC + LIVE]. */
export const JUPITER_MIN_ORDER_MICROS = 5_000_000n;
/** Fills round down to 0.01 contract [DOC]. */
export const JUPITER_SHARE_STEP = 10_000n;
/** Buy orders from these IPs are rejected with `unsupported_region` [DOC]. */
export const JUPITER_BLOCKED_REGIONS = ["US", "KR", "AU"];

export interface JupPagination {
  start: number;
  end: number;
  total?: number;
  hasNext: boolean;
}

export interface JupPricing {
  buyYesPriceUsd?: number | null;
  sellYesPriceUsd?: number | null;
  buyNoPriceUsd?: number | null;
  sellNoPriceUsd?: number | null;
  volume?: number | null;
}

export interface JupMarket {
  marketId: string;
  eventId?: string;
  provider?: string | null;
  title?: string | null;
  status?: string | null;
  result?: string | null;
  openTime?: number | null;
  closeTime?: number | null;
  resolveAt?: string | null;
  marketResultPubkey?: string | null;
  rulesPrimary?: string | null;
  rulesSecondary?: string | null;
  imageUrl?: string | null;
  outcomes?: string[] | null;
  marketOptions?: { label: string; buyYes: boolean }[] | null;
  clobTokenIds?: string[] | null;
  conditionId?: string | null;
  isTeamMarket?: boolean | null;
  team?: { name?: string; abbreviation?: string } | null;
  sportsLine?: string | null;
  sportsMarketType?: string | null;
  pricing?: JupPricing | null;
}

export interface JupEvent {
  eventId: string;
  isActive?: boolean;
  isLive?: boolean;
  category?: string | null;
  subcategory?: string | null;
  tags?: string[] | null;
  metadata?: {
    title?: string;
    subtitle?: string;
    slug?: string;
    series?: string;
    imageUrl?: string | null;
    closeTime?: string | null;
  } | null;
  volumeUsd?: string | null;
  volume24hr?: string | null;
  beginAt?: string | null;
  closeCondition?: string | null;
  rulesPdf?: string | null;
  markets?: JupMarket[] | null;
  /**
   * Per-period groups ("Set 1", …) holding extra markets that are NOT in `markets[]` [LIVE].
   * Not indexed yet: see docs/venues/jupiter.md "Sports events".
   */
  sportsMarketGroups?: unknown[] | null;
}

/** `[price, size]`; price is a decimal string in the *_dollars arrays. Both sides are bids, ascending. */
export type JupBookLevel = [string, number];
export interface JupOrderbook {
  yes_dollars?: JupBookLevel[] | null;
  no_dollars?: JupBookLevel[] | null;
}

export interface JupForecastPoint {
  numerical_forecast: number;
  end_period_ts: number;
}

export interface JupOrder {
  orderPubkey: string;
  positionPubkey: string;
  marketId?: string;
  isBuy: boolean;
  isYes: boolean;
  contractsMicro: string;
  maxBuyPriceUsd?: string | null;
  minSellPriceUsd?: string | null;
  slippageBps?: number | null;
  maxSlippageBps?: number | null;
  orderCostUsd?: string | null;
  newAvgPriceUsd?: string | null;
  payoutUsd?: string | null;
  estimatedTotalFeeUsd?: string | null;
}

/** Response of POST /orders and DELETE /positions/{pubkey}. */
export interface JupOrderBuild {
  transaction: string;
  txMeta?: { blockhash: string; lastValidBlockHeight: number };
  externalOrderId?: string;
  requiredSigners?: string[];
  isGasless?: boolean;
  order: JupOrder;
  execution?: { endpoint?: string; context?: unknown };
}

export interface JupClaimBuild {
  transaction?: string | null;
  txMeta?: { blockhash: string; lastValidBlockHeight: number };
  position?: { contractsMicro?: string; payoutAmountUsd?: string };
  message?: string;
}

export interface JupOrderStatus {
  orderPubkey: string;
  status?: string | null;
  latestEventType?: string | null;
  latestSignature?: string | null;
  history?: { eventType?: string; status?: string; signature?: string; timestamp?: number }[];
}

export interface JupHistoryEvent {
  id: number;
  eventType: string;
  signature?: string;
  timestamp: number;
  orderPubkey?: string;
  positionPubkey?: string;
  marketId: string;
  ownerPubkey: string;
  isBuy?: boolean;
  isYes?: boolean;
  filledContractsMicro?: string | null;
  contractsSettledMicro?: string | null;
  avgFillPriceUsd?: string | null;
  totalCostUsd?: string | null;
  feeUsd?: string | null;
  grossProceedsUsd?: string | null;
  netProceedsUsd?: string | null;
  payoutAmountUsd?: string | null;
}

export interface JupPosition {
  pubkey: string;
  ownerPubkey?: string;
  marketId: string;
  eventId?: string;
  isYes: boolean;
  contractsMicro: string;
  avgPriceUsd?: string | null;
  markPriceUsd?: string | null;
  sellPriceUsd?: string | null;
  payoutUsd?: string | null;
  openOrders?: number | null;
  claimable?: boolean | null;
  claimed?: boolean | null;
  marketMetadata?: { status?: string | null; result?: string | null; provider?: string | null } | null;
}

export interface JupTrade {
  id: string;
  ownerPubkey: string;
  marketId: string;
  eventId?: string;
  action: string;
  side: string;
  amountUsd: string;
  priceUsd: string;
  timestamp: number;
}

/** `GET /leaderboards` row. Counts are numbers here (strings in `/profiles`); USD fields are micro-USD strings. */
export interface JupLeaderboardEntry {
  ownerPubkey: string;
  realizedPnlUsd?: string | number | null;
  totalVolumeUsd?: string | number | null;
  predictionsCount?: string | number | null;
  correctPredictions?: string | number | null;
  wrongPredictions?: string | number | null;
  winRatePct?: string | null;
  period?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
}

/** Periods `GET /leaderboards` accepts [LIVE: anything else is 400 invalid_value]. Max `limit` is 100. */
export type JupLeaderboardPeriod = "all_time" | "weekly" | "monthly";

export interface JupErrorBody {
  type?: string;
  message?: string;
  code?: string;
  param?: string;
  request_id?: string;
}
