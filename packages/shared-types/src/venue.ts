import type { Micros, PriceMicros, Shares } from "./money.js";

/** `pm_amm` = PREDICT pm-AMM (Solana). Never abbreviate to "predict" (CLAUDE.md #4). */
export type VenueId = "jupiter" | "world" | "pm_amm";
export type ChainId = "solana";
export type Outcome = "yes" | "no";
export type Side = "buy" | "sell";
export type MarketStatus = "open" | "closed" | "resolved" | "cancelled";

export interface TokenRef {
  symbol: string;
  mint: string;
  decimals: number;
}

export interface NormalizedMarket {
  venueMarketId: string;
  /** Answer label inside a multi-outcome event ("Arsenal"); the question for a Yes/No event. */
  title: string;
  status: MarketStatus;
  result?: Outcome;
  closeTime?: string;
  /** Price to BUY one share (ask). */
  yesPrice?: PriceMicros;
  noPrice?: PriceMicros;
  /** Price received when SELLING one share (bid). */
  yesBid?: PriceMicros;
  noBid?: PriceMicros;
  volume24h?: Micros;
  volume?: Micros;
  liquidity?: Micros;
  resolutionRules?: string;
  resolutionSource?: string;
  /** Venue specifics the adapter needs later (mints, tickers, upstream provider…). */
  meta: Record<string, unknown>;
}

/** An event has 1..n markets: one for Yes/No, many for "many answers". */
export interface NormalizedEvent {
  venue: VenueId;
  venueEventId: string;
  title: string;
  category: string;
  imageUrl?: string;
  rules?: string;
  resolutionSource?: string;
  closeTime?: string;
  status: MarketStatus;
  isMulti: boolean;
  volume24h?: Micros;
  volume?: Micros;
  markets: NormalizedMarket[];
  meta: Record<string, unknown>;
  /**
   * Which book the event comes from inside its venue (`events.provider`):
   * jupiter → "polymarket" | "bisonfi" (Jupiter Forecast); pm_amm → "crew"; world → "world".
   */
  provider?: string;
  /** Jupiter Forecast round (`events.round`, migration 0003). Only set when provider = "bisonfi". */
  round?: RoundRef;
}

/** One side of an up/down round: the market to buy and the outcome that wins on that side. */
export interface RoundSideRef {
  venueMarketId: string;
  outcome: Outcome;
}

/** Short up/down round (Jupiter Forecast). Stored as-is in `events.round` (jsonb). */
export interface RoundRef {
  /** "BTC" | "SPCX" */
  asset: string;
  /** 5 | 15 */
  durationMin: number;
  /** ISO. */
  opensAt: string;
  /** ISO. */
  closesAt: string;
  up: RoundSideRef;
  down: RoundSideRef;
}

/**
 * Prioritised slices of a venue catalogue, for indexers that cannot afford a
 * full pass every few minutes (Jupiter: 0.5–1 request/s for the whole org).
 *   all    — the whole catalogue (default; resumable through `cursor`)
 *   hot    — highest 24h volume first, a few pages only
 *   new    — newest listings, a few pages only
 *   rounds — live short rounds (Jupiter Forecast)
 */
export type ListLane = "all" | "hot" | "new" | "rounds";

export interface PriceUpdate {
  venue: VenueId;
  venueMarketId: string;
  yesPrice?: PriceMicros;
  noPrice?: PriceMicros;
  yesBid?: PriceMicros;
  noBid?: PriceMicros;
  ts: number;
}

export interface PricePoint {
  ts: number;
  yesPrice: PriceMicros;
}

export type Liquidity =
  | { kind: "orderbook"; levels: { price: PriceMicros; shares: Shares }[] }
  | { kind: "amm"; reserves: Record<string, string>; params: Record<string, string> }
  | { kind: "rfq" };

/** What the adapter needs to know about a market; comes from `markets` + `meta`. */
export interface MarketRef {
  venueMarketId: string;
  venueEventId?: string;
  meta: Record<string, unknown>;
}

export interface QuoteRequest {
  market: MarketRef;
  outcome: Outcome;
  side: Side;
  /** buy: USDC the user spends (all-in). sell: omit and pass `shares`. */
  usd?: Micros;
  shares?: Shares;
  slippageBps: number;
  /** User wallet; some venues need it to quote. */
  wallet?: string;
}

/** All-in quote in the user's home currency (USDC micros). */
export interface VenueQuote {
  venue: VenueId;
  market: MarketRef;
  outcome: Outcome;
  side: Side;
  /** buy: total USDC leaving the balance. sell: total USDC arriving. Fees included. */
  usd: Micros;
  shares: Shares;
  avgPrice: PriceMicros;
  /** Venue + swap fees already contained in `usd`. */
  fee: Micros;
  /**
   * Part of `fee` that is Forefi's own builder fee, collected on chain by the
   * venue for us (World `platformFeeScale`). Shown as its own breakdown line.
   */
  appFee?: Micros;
  /** Worst acceptable: min shares (buy) / min USDC (sell). */
  limit: bigint;
  expiresAt: number;
  /** Opaque, adapter-specific; passed back into build*(). */
  payload: Record<string, unknown>;
}

/** A base64 Solana transaction for the user's wallet to sign. */
export interface UnsignedTx {
  base64: string;
  /** Programs this tx invokes — checked against the session-signer allowlist before signing. */
  programs?: string[];
  /**
   * rpc       — we broadcast the signed tx to a Solana RPC (default).
   * venue     — the venue broadcasts after we sign (submit()).
   * simulated — NOT a Solana transaction: a demo venue (WORLD_MODE=mock) fills it
   *             itself. Never signed, never broadcast; the executor only accepts it
   *             for venues it runs in demo mode, and never stores its ids as signatures.
   */
  submitVia?: "rpc" | "venue" | "simulated";
  label: string;
}

export interface BuildResult {
  txs: UnsignedTx[];
  /** Venue-side handle to poll (order pubkey, request id…). */
  venueOrderId?: string;
  payload?: Record<string, unknown>;
}

export interface FillStatus {
  state: "pending" | "filled" | "partial" | "failed";
  sharesFilled: Shares;
  usdFilled: Micros;
  signature?: string;
  error?: string;
}

export interface VenuePosition {
  venueMarketId: string;
  outcome: Outcome;
  shares: Shares;
  avgPrice?: PriceMicros;
  /** Resolved and paid out / payable. */
  claimable?: Micros;
  meta?: Record<string, unknown>;
}

/** A public trade by some wallet — feeds the "Tracked wallet" social cards. */
export interface PublicTrade {
  venue: VenueId;
  venueMarketId: string;
  wallet: string;
  outcome: Outcome;
  side: Side;
  usd: Micros;
  price: PriceMicros;
  ts: number;
  ref: string;
}

/** One row of a venue's own public leaderboard — seeds the tracked-wallet set (SPEC §0.8). */
export interface TopWallet {
  wallet: string;
  /** Realized PnL over the period as the venue reports it (may be negative). */
  pnl: Micros;
  volume: Micros;
  wins?: number;
  losses?: number;
  /** 1-based position on the venue's board for the requested period. */
  rank: number;
  displayName?: string;
}

export interface RegionRule {
  /** ISO 3166-1 alpha-2, or "US-NY" style subdivisions. */
  blocked: string[];
  reason: string;
}

export interface VenueAdapter {
  readonly id: VenueId;
  readonly chain: ChainId;
  readonly collateral: TokenRef;
  /** Program ids this venue's transactions may invoke (session-signer allowlist). */
  readonly programIds: string[];

  /** Lanes other than "all" that `listEvents` serves. Absent = only "all". */
  readonly lanes?: readonly ListLane[];
  listEvents(opts?: { cursor?: string; signal?: AbortSignal; lane?: ListLane }): AsyncIterable<NormalizedEvent>;
  /** Total active markets the venue itself reports, for coverage. */
  countActive?(): Promise<{ markets: number; volume?: Micros }>;
  getEvent(venueEventId: string): Promise<NormalizedEvent | null>;
  streamPrices(markets: MarketRef[], signal?: AbortSignal): AsyncIterable<PriceUpdate>;
  getPriceHistory(market: MarketRef, range: "1H" | "1D" | "1W" | "1M" | "ALL"): Promise<PricePoint[]>;
  getLiquidity(market: MarketRef, outcome: Outcome, side: Side): Promise<Liquidity>;

  quote(req: QuoteRequest): Promise<VenueQuote>;
  buildBuy(q: VenueQuote, wallet: string): Promise<BuildResult>;
  buildSell(q: VenueQuote, wallet: string): Promise<BuildResult>;
  buildRedeem(market: MarketRef, outcome: Outcome, wallet: string): Promise<BuildResult | null>;
  /** After signing: hand the signed tx to the venue if it broadcasts itself. */
  submit?(signedBase64: string, built: BuildResult): Promise<{ signature?: string; venueOrderId?: string }>;
  getFill(built: BuildResult, signature: string | undefined, wallet: string): Promise<FillStatus>;

  getPositions(wallet: string): Promise<VenuePosition[]>;
  /** Recent public trades, optionally for one wallet. */
  listPublicTrades?(opts: { wallet?: string; since?: number; limit?: number }): Promise<PublicTrade[]>;
  /**
   * The venue's own leaderboard, best first. Periods the venue does not offer
   * resolve to an empty list (never an approximation from another period).
   */
  listTopWallets?(opts: { period: "day" | "week" | "season" | "all"; limit?: number }): Promise<TopWallet[]>;
  regionPolicy(): RegionRule[];
}

/**
 * pm-AMM only: crew-market lifecycle beyond plain trading. Exposed by the
 * pm_amm adapter as `adapter.crew` and used by the executor + keepers.
 */
export interface PmAmmCrew {
  /**
   * Creates the market and seeds it in one go. `name` ≤ 64 bytes on chain.
   * `creator` funds the seed (and pays the tx fee); `authority` (default: creator) becomes
   * `market.authority` — it signs `initialize_market`, pays the account rent, is the only key
   * that can resolve, and receives the creator half of the swap fee (docs/DECISIONS.md D1).
   * When they differ the transaction needs both signatures.
   */
  buildCreateMarket(p: { creator: string; authority?: string; name: string; endTs: number; initialPriceBps: number; seed: Micros; /** u48; default random. Fixed ids make re-runs idempotent (the PDA is derived from it). */ marketId?: bigint }): Promise<BuildResult & { marketAddress: string }>;
  /** Multiple choice: a group of 2..32 binary legs. Same creator/authority split as above. */
  buildCreateGroup(p: { creator: string; authority?: string; name: string; answers: string[]; endTs: number; seed: Micros; groupId?: bigint; legIds?: bigint[] }): Promise<BuildResult & { groupAddress: string; marketAddresses: string[] }>;
  /** Only `market.authority` can sign this, and only after end_ts. */
  buildResolve(market: MarketRef, outcome: Outcome, authority: string): Promise<BuildResult>;
  /**
   * Group only: `cancel_group_market` (authority, after end_ts) + the permissionless cascade —
   * every leg resolves NO. `market` = any leg or the group itself. A standalone market has no
   * cancel instruction on chain.
   */
  buildCancelGroup?(market: MarketRef, authority: string): Promise<BuildResult>;
  /**
   * Creator half of the swap fee paid on one market, read from chain: the increase of
   * `market.authority`'s USDC account in every successful swap on that market, newest first,
   * stopping at `until` (exclusive). `newest` = the cursor for the next call.
   */
  readCreatorFees?(market: MarketRef, opts?: { until?: string; maxSignatures?: number }): Promise<{ fees: Micros; swaps: number; newest: string | null }>;
  quoteLiquidity(market: MarketRef, usd: Micros): Promise<{ pool: Micros; poolAfter: Micros; shareBps: number }>;
  buildAddLiquidity(market: MarketRef, usd: Micros, wallet: string): Promise<BuildResult>;
  /** Permissionless crank that pays LPs their released liquidity. null = nothing to do. */
  buildAccrue(market: MarketRef, payer: string): Promise<BuildResult | null>;
  /** Devnet only: mint test USDC to a wallet through the public faucet. */
  faucet?(wallet: string): Promise<{ ok: boolean; detail?: string }>;
}
export type PmAmmAdapter = VenueAdapter & { crew: PmAmmCrew; cluster: "devnet" | "mainnet" };
