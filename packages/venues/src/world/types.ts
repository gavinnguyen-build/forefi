/**
 * World (world.xyz) constants and raw API shapes.
 *
 * IMPORTANT: no World API response has ever been captured (every call needs
 * an x-api-key we do not have yet — docs/venues/world.md). The shapes below
 * are transcribed from the per-endpoint OpenAPI blocks of docs.world.xyz
 * (re-read 2026-12-07). Everything is optional; what the docs leave open is
 * marked `// TODO(world-live): verify` where it is used. On-chain constants
 * are verified against mainnet.
 */
import type { TokenRef } from "@forefi/shared-types";

export const WORLD_METADATA_URL = "https://api.world.xyz";
export const WORLD_ORDER_URL = "https://quote-api.world.xyz";
/**
 * Endpoints page [docs]. TODO(world-live): verify — every code sample on the
 * WebSocket pages uses `wss://api.world.xyz/api/v1/ws` instead.
 */
export const WORLD_WS_URL = "wss://quote-api.world.xyz/api/v1/ws";
/** Transaction submission (JSON-RPC `sendTransaction` only). Lander adds the last signature. */
export const WORLD_LANDER_URL = "https://lander.world.xyz";
export const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Settlement token of every World market. Token-2022, 6 decimals [docs + chain]. */
export const CASH_MINT = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";
export const USDC: TokenRef = { symbol: "USDC", mint: USDC_MINT, decimals: 6 };
export const CASH: TokenRef = { symbol: "CASH", mint: CASH_MINT, decimals: 6 };

export const WORLD_PROGRAM = "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM";
/** Router that is the top-level program of sampled trades and CPIs into the World program [chain]. */
export const WORLD_ROUTER_PROGRAM = "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH";
export const WORLD_LANDER_SIGNER = "LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/**
 * Router + World program are the top-level programs of a real v1 buy (fixture).
 * TODO(world-live): verify — a v0 build probably also carries ComputeBudget and Associated
 * Token instructions at top level; they are listed so the allowlist does not
 * reject such a build. Token-2022 is deliberately NOT listed (a top-level
 * token instruction could be a plain transfer).
 */
export const WORLD_PROGRAM_IDS = [WORLD_ROUTER_PROGRAM, WORLD_PROGRAM, COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM];

/**
 * Restricted jurisdictions from docs.world.xyz/countries (builders must
 * geo-block or lose API access), as ISO 3166-1 alpha-2.
 */
export const WORLD_BLOCKED_REGIONS = [
  "AU", // Australia
  "BY", // Belarus
  "BE", // Belgium
  "BI", // Burundi
  "CF", // Central African Republic
  "CU", // Cuba
  "CD", // Democratic Republic of the Congo
  "ET", // Ethiopia
  "FR", // France
  "DE", // Germany
  "IR", // Iran
  "IQ", // Iraq
  "IT", // Italy
  "JP", // Japan
  "LB", // Lebanon
  "LY", // Libya
  "MM", // Myanmar
  "NL", // Netherlands
  "NI", // Nicaragua
  "KP", // North Korea
  "PL", // Poland
  "RU", // Russia
  "SG", // Singapore
  "SO", // Somalia
  "SS", // South Sudan
  "SD", // Sudan
  "SY", // Syria
  "TW", // Taiwan
  "TH", // Thailand
  "GB", // United Kingdom
  "US", // United States
  "UM", // US Minor Outlying Islands
  "VE", // Venezuela
  "YE", // Yemen
  "ZW", // Zimbabwe
];

export interface WorldRules {
  template?: string;
  tokens?: unknown;
}

export interface WorldMarketAccounts {
  marketLedger?: string;
  yesMint?: string;
  noMint?: string;
  isInitialized?: boolean;
  redemptionStatus?: string;
  scalarOutcomePct?: number | null;
}

export interface WorldMarket {
  ticker: string;
  eventTicker?: string;
  marketType?: string;
  title?: string;
  subtitle?: string;
  yesSubTitle?: string;
  noSubTitle?: string;
  imageUrl?: string | null;
  openTime?: number | null;
  closeTime?: number | null;
  expirationTime?: number | null;
  status?: string;
  result?: string;
  disputeWindowSeconds?: number | null;
  volume?: number | null;
  volumeFp?: string | null;
  volume24hFp?: string | null;
  openInterestFp?: string | null;
  uniqueTraders?: number | null;
  yesBid?: string | null;
  yesAsk?: string | null;
  noBid?: string | null;
  noAsk?: string | null;
  fractionalTradingEnabled?: boolean;
  rulesPrimary?: WorldRules | string | null;
  rulesSecondary?: WorldRules | string | null;
  accounts?: Record<string, WorldMarketAccounts> | null;
  metadata?: Record<string, unknown> | null;
}

export interface WorldEvent {
  ticker: string;
  seriesTicker?: string;
  title?: string;
  subtitle?: string;
  imageUrl?: string | null;
  strikeDate?: number | null;
  category?: string | null;
  tags?: string[] | null;
  volume?: number | null;
  volume24h?: number | null;
  liquidity?: number | null;
  uniqueTraders?: number | null;
  volumeFp?: string | null;
  volume24hFp?: string | null;
  liquidityFp?: string | null;
  settlementSources?: { name?: string; url?: string }[] | null;
  mutuallyExclusive?: boolean;
  gameEventTicker?: string | null;
  marketKind?: string | null;
  markets?: WorldMarket[] | null;
}

export interface WorldBookSide {
  bid?: number | string | null;
  ask?: number | string | null;
  bidQty?: number | string | null;
  askQty?: number | string | null;
}
export interface WorldOrderbook {
  yesMint?: string;
  noMint?: string;
  status?: string;
  yes?: WorldBookSide | null;
  no?: WorldBookSide | null;
}

/** OpenAPI `OrderResponse`. */
export interface WorldOrderResponse {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  minOutAmount: string;
  slippageBps?: number;
  priceImpactPct?: string;
  executionMode?: string;
  transactionVersion?: string;
  /** OpenAPI `PlatformFee` {amount, feeBps, mode}; the fees recipe also prints `feeAccount`. */
  platformFee?: { amount?: string; feeBps?: number; mode?: string; feeAccount?: string } | null;
  transaction?: string;
  lastValidBlockHeight?: number;
  routePlan?: { venue?: string; inputMint?: string; outputMint?: string; inAmount?: string; outAmount?: string }[];
  destinationWalletMustSign?: boolean;
}

export interface WorldPosition {
  marketTicker: string;
  eventTicker?: string;
  outcome?: string;
  outcomeMint?: string;
  settlementMint?: string;
  size?: string;
  avgEntryPrice?: string | null;
  costBasisUsd?: string | null;
  markPrice?: string | number | null;
  marketValueUsd?: string | null;
  status?: string;
}

export interface WorldTrade {
  kind?: string;
  signature?: string;
  eventIndex?: number;
  blockTimestamp?: number;
  inputMint?: string;
  inputAmount?: string;
  outputMint?: string;
  outputAmount?: string;
  signers?: string[];
  marketTicker?: string;
  side?: string;
  isAutoRedeem?: boolean;
}

export interface WorldErrorBody {
  code?: string;
  msg?: string;
}

/** `GET /api/v1/market/{ticker}/percentage-history` [docs]: `percentage` is a probability in [0, 1], `ts` unix seconds. */
export interface WorldPercentageHistory {
  yesMint?: string;
  noMint?: string;
  points?: { ts?: number; percentage?: number | string }[] | null;
}

/** `world_prices` WebSocket message [docs]: 8-decimal probability strings, nullable. */
export interface WorldPriceMessage {
  channel?: string;
  type?: string;
  market_ticker?: string;
  yes_bid?: string | null;
  yes_ask?: string | null;
  no_bid?: string | null;
  no_ask?: string | null;
}

/** The parts of a jsonParsed `getTransaction` result we read (verified against the fixture). */
export interface RpcTokenBalance {
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}
export interface RpcTransaction {
  meta?: { err: unknown; preTokenBalances?: RpcTokenBalance[]; postTokenBalances?: RpcTokenBalance[] } | null;
}
