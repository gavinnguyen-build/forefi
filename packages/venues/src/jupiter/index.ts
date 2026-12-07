/**
 * Jupiter Prediction adapter (docs/venues/jupiter.md — read it before
 * changing anything here; the API is BETA).
 *
 * Flow: quote() = POST /orders build (the build is the quote) → buildBuy /
 * buildSell re-build with a fresh blockhash and re-check the price →
 * user signs (the Jupiter co-signature is already in the tx; never modify
 * the message) → submit() = POST /execute → a keeper fills asynchronously
 * → getFill() polls /orders/status and reads amounts from /history.
 *
 * This file never signs anything and never sees a private key.
 */
import type {
  BuildResult,
  FillStatus,
  Liquidity,
  ListLane,
  MarketRef,
  Micros,
  NormalizedEvent,
  Outcome,
  PricePoint,
  PriceUpdate,
  PublicTrade,
  QuoteRequest,
  RegionRule,
  Side,
  TokenRef,
  TopWallet,
  VenueAdapter,
  VenuePosition,
  VenueQuote,
} from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { createHttpClient, RateLimiter, VenueHttpError, type FetchLike, type RequestOptions } from "../http.js";
import {
  assertMinOrder,
  baseEventId,
  bookLevels,
  buildFee,
  forecastToPoints,
  indicativeQuote,
  indicativeQuoteAtPrice,
  isForecastRef,
  isTradableProvider,
  LEADERBOARD_PERIOD,
  mapFill,
  mapJupiterError,
  marketRefEventId,
  normalizeEvents,
  normalizeForecastEvent,
  orderBounds,
  positionToVenue,
  priceUpdate,
  quoteFromBuyBuild,
  quoteFromSellBuild,
  toLiquidity,
  topWalletFromLeaderboard,
  tradeFromFeed,
  tradeFromHistory,
} from "./normalize.js";
import { pollPrices } from "./poll.js";
import { inspectTransaction } from "./tx.js";
import {
  FORECAST_ISSUER_PROGRAM,
  JUPITER_BASE_URL,
  JUPITER_BLOCKED_REGIONS,
  JUPITER_MIN_ORDER_MICROS,
  JUPITER_PROGRAM_IDS,
  JUPITER_SHARE_STEP,
  JUPUSD,
  PROVIDER_FORECAST,
  PROVIDER_POLYMARKET,
  TOKEN_2022_PROGRAM,
  USDC,
  USDC_MINT,
  type JupClaimBuild,
  type JupEvent,
  type JupForecastPoint,
  type JupHistoryEvent,
  type JupLeaderboardEntry,
  type JupMarket,
  type JupOrderBuild,
  type JupOrderStatus,
  type JupOrderbook,
  type JupPagination,
  type JupPosition,
  type JupTrade,
} from "./types.js";
import { intField, intOrZero, mulDivFloor } from "./units.js";

export * from "./types.js";
export {
  baseEventId,
  buildFee,
  estimateFee,
  isForecastRef,
  LEADERBOARD_PERIOD,
  mapCategory,
  mapJupiterError,
  normalizeEvents,
  normalizeForecastEvent,
  orderBounds,
  sportsTypeLabel,
  topWalletFromLeaderboard,
} from "./normalize.js";

/** Programs a Jupiter Forecast order may invoke at top level, on top of JUPITER_PROGRAM_IDS (issuer + Token-2022 [DOC]). */
export const FORECAST_PROGRAM_IDS = [FORECAST_ISSUER_PROGRAM, TOKEN_2022_PROGRAM];
export { decimalToMicros, numberToMicros } from "./units.js";
export { inspectTransaction } from "./tx.js";

const VENUE = "jupiter";
const ONE = 1_000_000n;

export interface JupiterEnv {
  /** Optional Jupiter API key (`x-api-key`). Keyless = 0.5 req/s, Free key = 1 req/s for the whole org. */
  JUP_API_KEY?: string;
  /** Older name of JUP_API_KEY, still read. */
  JUPITER_API_KEY?: string;
  /** Requests per second this process may spend (default 1 with a key, 0.5 without). */
  JUP_RPS?: string;
}

/** JUP_RPS, else the documented tier: 1 req/s with a (free) key, 0.5 keyless. */
export function jupiterRps(env: JupiterEnv): number {
  const raw = Number(env.JUP_RPS);
  if (env.JUP_RPS && Number.isFinite(raw) && raw > 0) return raw;
  return (env.JUP_API_KEY ?? env.JUPITER_API_KEY)?.trim() ? 1 : 0.5;
}

/**
 * One token bucket for every call of an adapter instance. The limit is a 60 s sliding window
 * [DOC], so burst + 60 × rate must stay under 60 × rps: the rate runs 5% under and the burst is 2.
 */
export function jupiterLimiter(rps: number, now?: () => number): RateLimiter {
  return new RateLimiter({ ratePerSec: rps * 0.95, burst: 2, now });
}

/** Lane page sizes: small, because every event comes with all its markets and rules text. */
const LANE_PAGES: Record<"hot" | "new", { pages: number; size: number }> = {
  hot: { pages: 2, size: 25 },
  new: { pages: 1, size: 25 },
};

/** Test seams and tuning; production callers pass only `env`. */
export interface JupiterDeps {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  limiter?: RateLimiter;
  baseUrl?: string;
  /** Events per page (max 100). A page of 50 is ≈3.5 MB because markets come nested with full rules text. */
  pageSize?: number;
  quoteTtlMs?: number;
  /** Minimum time between two polls of the same market in streamPrices. */
  pollMs?: number;
  retries?: number;
}

export type JupiterAdapter = VenueAdapter & {
  /** Sell proceeds and payouts arrive in this token (JupUSD), not in `collateral` (SPEC §19.3). */
  readonly payoutToken: TokenRef;
  readonly minOrder: Micros;
};

interface Page<T> {
  data?: T[] | null;
  pagination?: JupPagination | null;
}

export function createJupiterAdapter(env: JupiterEnv = {}, deps: JupiterDeps = {}): JupiterAdapter {
  const apiKey = (env.JUP_API_KEY ?? env.JUPITER_API_KEY)?.trim() || undefined;
  const now = deps.now ?? Date.now;
  const pageSize = Math.max(1, Math.min(100, deps.pageSize ?? 50));
  const quoteTtlMs = deps.quoteTtlMs ?? 30_000;
  const pollMs = deps.pollMs ?? 5_000;

  // Documented limits: keyless 30 req/min, free key 60 req/min, sliding 60 s window, per organisation.
  const limiter = deps.limiter ?? jupiterLimiter(jupiterRps(env));
  const http = createHttpClient({
    baseUrl: deps.baseUrl ?? JUPITER_BASE_URL,
    headers: apiKey ? { "x-api-key": apiKey } : {},
    limiter,
    fetch: deps.fetch,
    sleep: deps.sleep,
    retries: deps.retries ?? 3,
    timeoutMs: 20_000,
  });

  async function call<T>(method: "GET" | "POST" | "DELETE", path: string, opts: RequestOptions = {}): Promise<T> {
    try {
      return await http.request<T>(method, path, opts);
    } catch (e) {
      throw mapJupiterError(e);
    }
  }
  const isHttpStatus = (e: unknown, ...statuses: number[]): boolean =>
    e instanceof VenueError && typeof e.details.httpStatus === "number" && statuses.includes(e.details.httpStatus);

  // ── catalogue ──────────────────────────────────────────────────────────

  let lastCount: { markets: number; volume: Micros; at: number } | undefined;

  /**
   * Lanes (the API has no "updated since" filter, so freshness comes from priorities):
   *   all    — every Polymarket event, `start`/`end` pages, resumable through `cursor`;
   *   hot    — `sortBy=volume desc`, first LANE_PAGES.hot pages;
   *   new    — `filter=new`, first page;
   *   rounds — Jupiter Forecast `provider=bisonfi&filter=live` [DOC forecast.md], high priority
   *            because a round lives 5 minutes.
   * Only `polymarket` and `bisonfi` are ever requested: never `provider=kalshi` (its data may
   * not be used), and normalizeEvents drops any market of another provider again.
   */
  async function* listEvents(opts: { cursor?: string; signal?: AbortSignal; lane?: ListLane } = {}): AsyncGenerator<NormalizedEvent> {
    const lane = opts.lane ?? "all";
    if (lane === "rounds") {
      yield* listRounds(opts.signal);
      return;
    }
    if (lane === "hot" || lane === "new") {
      yield* listLane(lane, opts.signal);
      return;
    }
    let start = opts.cursor && /^\d+$/.test(opts.cursor) ? Number(opts.cursor) : 0;
    const fullPass = start === 0;
    const seen = new Set<string>();
    let markets = 0;
    let volume = 0n;
    for (;;) {
      const page = await call<Page<JupEvent>>("GET", "/events", {
        query: { provider: PROVIDER_POLYMARKET, includeMarkets: true, start, end: start + pageSize },
        signal: opts.signal,
        timeoutMs: 60_000,
      });
      const data = page.data ?? [];
      for (let i = 0; i < data.length; i++) {
        const raw = data[i]!;
        // Offsets shift while we page (no stable sort is documented), so de-duplicate inside a pass.
        if (raw.isActive === false || seen.has(raw.eventId)) continue;
        seen.add(raw.eventId);
        // A sports event fans out into one event per market type (normalizeEvents).
        for (const ev of normalizeEvents(raw, now())) {
          // Resume point: pass this back as `cursor` to continue after this Jupiter event.
          ev.meta.cursor = String(start + i + 1);
          markets += ev.markets.filter((m) => m.status === "open").length;
          volume += ev.volume24h ?? 0n;
          yield ev;
        }
      }
      if (!page.pagination?.hasNext || data.length === 0) break;
      start += pageSize;
    }
    if (fullPass) lastCount = { markets, volume, at: now() };
  }

  async function* listLane(lane: "hot" | "new", signal?: AbortSignal): AsyncGenerator<NormalizedEvent> {
    const { pages, size } = LANE_PAGES[lane];
    const seen = new Set<string>();
    for (let p = 0; p < pages; p++) {
      const start = p * size;
      const query: Record<string, string | number | boolean> = { provider: PROVIDER_POLYMARKET, includeMarkets: true, start, end: start + size };
      if (lane === "hot") Object.assign(query, { sortBy: "volume", sortDirection: "desc" });
      else query.filter = "new";
      const page = await call<Page<JupEvent>>("GET", "/events", { query, signal, timeoutMs: 60_000 });
      const data = page.data ?? [];
      for (const raw of data) {
        if (raw.isActive === false || seen.has(raw.eventId)) continue;
        seen.add(raw.eventId);
        for (const ev of normalizeEvents(raw, now())) yield ev;
      }
      if (!page.pagination?.hasNext || data.length === 0) break;
    }
  }

  async function* listRounds(signal?: AbortSignal): AsyncGenerator<NormalizedEvent> {
    const seen = new Set<string>();
    for (let start = 0; start < 500; start += 100) {
      const page = await call<Page<JupEvent>>("GET", "/events", {
        query: { provider: PROVIDER_FORECAST, filter: "live", includeMarkets: true, start, end: start + 100 },
        signal,
        priority: "high",
        retries: 1,
      });
      const data = page.data ?? [];
      for (const raw of data) {
        if (seen.has(raw.eventId)) continue;
        seen.add(raw.eventId);
        const ev = normalizeForecastEvent(raw, now());
        if (ev) yield ev;
      }
      if (!page.pagination?.hasNext || data.length === 0) break;
    }
  }

  /**
   * `/events` reports no total, so the count is a full catalogue pass
   * (≈ 6,000+ events → a few minutes keyless). The tally of the most recent
   * complete listEvents() pass is reused for 30 minutes. `volume` = 24 h volume.
   */
  async function countActive(): Promise<{ markets: number; volume?: Micros }> {
    if (!lastCount || now() - lastCount.at > 30 * 60_000) {
      for await (const _ of listEvents()) void _;
    }
    const c = lastCount!;
    return { markets: c.markets, volume: c.volume };
  }

  /**
   * Accepts Jupiter ids and our per-type sports ids ("POLY-1:spreads"). null when
   * Jupiter no longer has the event, or it no longer has markets of that type.
   */
  async function getEvent(venueEventId: string): Promise<NormalizedEvent | null> {
    try {
      const raw = await call<JupEvent>("GET", `/events/${encodeURIComponent(baseEventId(venueEventId))}`, { query: { includeMarkets: true }, timeoutMs: 30_000 });
      if (!raw || !raw.eventId) return null;
      return normalizeEvents(raw, now()).find((ev) => ev.venueEventId === venueEventId) ?? null;
    } catch (e) {
      if (isHttpStatus(e, 404)) return null;
      throw e;
    }
  }

  async function getPriceHistory(market: MarketRef, range: "1H" | "1D" | "1W" | "1M" | "ALL"): Promise<PricePoint[]> {
    const res = await call<{ forecast_history?: JupForecastPoint[] | null }>("GET", "/forecast", {
      query: { marketId: market.venueMarketId },
      timeoutMs: 30_000,
    });
    return forecastToPoints(res.forecast_history ?? [], range, now());
  }

  /**
   * No websocket exists → polling. Markets of the same event are refreshed
   * with one `/events/{id}` call; a lone market uses `/markets/{id}`. All
   * calls go through the shared limiter at low priority, so trading is never
   * starved and 429s are retried with backoff inside the HTTP layer.
   */
  function streamPrices(markets: MarketRef[], signal?: AbortSignal): AsyncIterable<PriceUpdate> {
    type Group = { eventId?: string; ids: string[] };
    const byEvent = new Map<string, string[]>();
    const groups: Group[] = [];
    for (const m of markets) {
      const ev = marketRefEventId(m);
      if (!ev) groups.push({ ids: [m.venueMarketId] });
      else byEvent.set(ev, [...(byEvent.get(ev) ?? []), m.venueMarketId]);
    }
    for (const [eventId, ids] of byEvent) groups.push(ids.length > 1 ? { eventId, ids } : { ids });

    return pollPrices<Group>({
      groups,
      minCycleMs: pollMs,
      signal,
      sleep: deps.sleep,
      now,
      fetchGroup: async (g, sig) => {
        if (g.eventId) {
          const ev = await call<JupEvent>("GET", `/events/${encodeURIComponent(g.eventId)}`, { query: { includeMarkets: true }, signal: sig, retries: 1 });
          return (ev.markets ?? []).filter((m) => g.ids.includes(m.marketId)).map((m) => priceUpdate(m, now()));
        }
        const m = await call<JupMarket>("GET", `/markets/${encodeURIComponent(g.ids[0]!)}`, { signal: sig, retries: 1 });
        return [priceUpdate(m, now())];
      },
    });
  }

  async function getBook(marketId: string): Promise<JupOrderbook> {
    return call<JupOrderbook>("GET", `/orderbook/${encodeURIComponent(marketId)}`);
  }

  async function getLiquidity(market: MarketRef, outcome: Outcome, side: Side): Promise<Liquidity> {
    return toLiquidity(bookLevels(await getBook(market.venueMarketId), outcome, side));
  }

  // ── trading ────────────────────────────────────────────────────────────

  let trading: { active: boolean; at: number } | undefined;
  async function assertTradingActive(): Promise<void> {
    if (!trading || now() - trading.at > 30_000) {
      try {
        const r = await call<{ trading_active?: boolean }>("GET", "/trading-status", { priority: "high", retries: 1 });
        trading = { active: r.trading_active !== false, at: now() };
      } catch {
        return; // status endpoint down: let POST /orders decide.
      }
    }
    if (!trading.active) throw new VenueError(VENUE, "unavailable", "Jupiter trading is paused", { reason: "trading_paused" });
  }

  function assertTradable(market: MarketRef, outcome?: Outcome): void {
    const provider = market.meta?.provider;
    if (typeof provider === "string" && !isTradableProvider(provider)) {
      throw new VenueError(VENUE, "unavailable", `${provider} markets cannot be traded through Jupiter`, { reason: "provider_disabled" });
    }
    // Forecast: each side (UP / DOWN) is its own market bought with isYes=true [DOC]; there is no "no".
    if (outcome === "no" && isForecastRef(market)) {
      throw new VenueError(VENUE, "invalid", "Forecast sides are bought as their own market", { reason: "forecast_side" });
    }
  }

  /** Forecast has no orderbook (404 orderbook_not_available): a reference quote needs the market's own price. */
  async function forecastPrice(marketId: string, side: Side): Promise<bigint> {
    const m = await call<JupMarket>("GET", `/markets/${encodeURIComponent(marketId)}`, { priority: "high" });
    const p = side === "buy" ? m.pricing?.buyYesPriceUsd : m.pricing?.sellYesPriceUsd;
    const v = intField(p);
    if (v === undefined || v <= 0n) throw new VenueError(VENUE, "no_liquidity", "no price for this round right now");
    return v;
  }

  function buildBuyOrder(marketId: string, isYes: boolean, usd: Micros, wallet: string): Promise<JupOrderBuild> {
    return call<JupOrderBuild>("POST", "/orders", {
      // depositAmount is in native units of depositMint (USDC, 6 dp). Build only — nothing is signed here.
      body: { ownerPubkey: wallet, marketId, isYes, isBuy: true, depositAmount: usd.toString(), depositMint: USDC_MINT },
      priority: "high",
    });
  }

  /** Full close → DELETE /positions/{pk}; partial → POST /orders isBuy=false with contractsMicro [DOC]. */
  function buildSellOrder(positionPubkey: string, mode: "close" | "partial", shares: bigint, wallet: string): Promise<JupOrderBuild> {
    if (mode === "close") {
      return call<JupOrderBuild>("DELETE", `/positions/${encodeURIComponent(positionPubkey)}`, { body: { ownerPubkey: wallet }, priority: "high" });
    }
    return call<JupOrderBuild>("POST", "/orders", {
      body: { ownerPubkey: wallet, positionPubkey, isBuy: false, contractsMicro: shares.toString() },
      priority: "high",
    });
  }

  async function findPosition(wallet: string, marketId: string, isYes: boolean): Promise<JupPosition | undefined> {
    const page = await call<Page<JupPosition>>("GET", "/positions", {
      query: { ownerPubkey: wallet, marketId, isYes, start: 0, end: 20 },
      priority: "high",
    });
    return (page.data ?? []).find((p) => p.marketId === marketId && p.isYes === isYes && intOrZero(p.contractsMicro) > 0n);
  }

  /** Decide close vs partial and the exact contract amount for a sell of `want` out of `held`. */
  function sellPlan(want: bigint, held: bigint): { mode: "close" | "partial"; shares: bigint } {
    if (want > held) throw new VenueError(VENUE, "invalid", "selling more than the position holds", { reason: "insufficient_shares", held: held.toString() });
    // Leaving less than one 0.01-contract step behind is a full close.
    if (held - want < JUPITER_SHARE_STEP) return { mode: "close", shares: held };
    const shares = (want / JUPITER_SHARE_STEP) * JUPITER_SHARE_STEP;
    if (shares <= 0n) throw new VenueError(VENUE, "min_size", "sell size is below 0.01 share", { minShares: JUPITER_SHARE_STEP.toString() });
    return { mode: "partial", shares };
  }

  /**
   * With a wallet: the POST /orders build is the quote (all-in: shares are net of
   * `estimatedTotalFeeUsd`). Without one: a reference quote from the book (Forecast: the market
   * price) with an estimated fee taken off first, marked `payload.feeEstimated`.
   */
  async function quote(req: QuoteRequest): Promise<VenueQuote> {
    assertTradable(req.market, req.outcome);
    const marketId = req.market.venueMarketId;
    const isYes = req.outcome === "yes";
    const forecast = isForecastRef(req.market);

    if (req.side === "buy") {
      assertMinOrder(req.usd, orderBounds(req.market)); // before any I/O
      if (!req.wallet) {
        if (forecast) return indicativeQuoteAtPrice(req, await forecastPrice(marketId, "buy"), now(), quoteTtlMs);
        return indicativeQuote(req, bookLevels(await getBook(marketId), req.outcome, "buy"), now(), quoteTtlMs);
      }
      await assertTradingActive();
      return quoteFromBuyBuild(req, await buildBuyOrder(marketId, isYes, req.usd, req.wallet), now(), quoteTtlMs);
    }

    if (req.shares === undefined || req.shares <= 0n) throw new VenueError(VENUE, "invalid", "sell quote needs positive `shares`");
    if (!req.wallet) {
      if (forecast) return indicativeQuoteAtPrice(req, await forecastPrice(marketId, "sell"), now(), quoteTtlMs);
      return indicativeQuote(req, bookLevels(await getBook(marketId), req.outcome, "sell"), now(), quoteTtlMs);
    }
    const pos = await findPosition(req.wallet, marketId, isYes);
    if (!pos) throw new VenueError(VENUE, "invalid", "no position to sell", { reason: "no_position" });
    const plan = sellPlan(req.shares, intOrZero(pos.contractsMicro));
    const sellPrice = intField(pos.sellPriceUsd);
    if (sellPrice === undefined || sellPrice <= 0n) throw new VenueError(VENUE, "no_liquidity", "no bid for this position");
    const build = await buildSellOrder(pos.pubkey, plan.mode, plan.shares, req.wallet);
    return quoteFromSellBuild(req, build, { positionPubkey: pos.pubkey, sellPriceUsd: sellPrice, mode: plan.mode }, now(), quoteTtlMs);
  }

  function toBuildResult(build: JupOrderBuild, wallet: string, label: string, extra: Record<string, unknown>): BuildResult {
    const tx = inspectTransaction(build.transaction);
    // The user must be the fee payer and the only signature still missing; anything else is not a tx we asked for.
    if (tx && tx.signers[0] !== wallet) throw new VenueError(VENUE, "invalid", "built transaction has an unexpected fee payer");
    if (build.requiredSigners && !build.requiredSigners.includes(wallet)) {
      throw new VenueError(VENUE, "invalid", "built transaction does not ask for the user's signature");
    }
    const o = build.order;
    const atomic = build.executionModel === "atomic_swap";
    const forecast = atomic || (o.marketId ?? "").startsWith("BISON-") || extra.provider === PROVIDER_FORECAST;
    const out: BuildResult = {
      txs: [
        {
          base64: build.transaction,
          // Top-level programs read from the actual bytes; static list only if the tx could not be parsed.
          programs: tx?.programs ?? (forecast ? [...JUPITER_PROGRAM_IDS, ...FORECAST_PROGRAM_IDS] : JUPITER_PROGRAM_IDS),
          // POST /execute broadcasts. Plain sendRawTransaction also works [DOC] but submit() is the tested path.
          // Forecast fills inside /execute (atomic swap), so it must go through the venue.
          submitVia: "venue",
          label,
        },
      ],
      payload: {
        kind: "order",
        // "atomic_swap" (Forecast): filled when /execute returns Success; nothing to poll.
        executionModel: build.executionModel ?? null,
        settlement: build.settlement ?? null,
        jupiterSwapRequestId: build.jupiterSwapRequestId ?? null,
        isBuy: o.isBuy,
        isYes: o.isYes,
        marketId: o.marketId ?? null,
        orderPubkey: o.orderPubkey,
        positionPubkey: o.positionPubkey,
        externalOrderId: build.externalOrderId ?? null,
        // Passed back unchanged to POST /execute.
        executionContext: build.execution?.context ?? null,
        blockhash: build.txMeta?.blockhash ?? tx?.recentBlockhash ?? null,
        // Past this height an unlanded tx is dead: the executor may mark the order failed.
        lastValidBlockHeight: build.txMeta?.lastValidBlockHeight ?? null,
        requiredSigners: build.requiredSigners ?? [wallet],
        isGasless: build.isGasless ?? false,
        contractsMicro: o.contractsMicro,
        maxBuyPriceUsd: o.maxBuyPriceUsd ?? null,
        minSellPriceUsd: o.minSellPriceUsd ?? null,
        estimatedTotalFeeUsd: o.estimatedTotalFeeUsd ?? null,
        // Forecast pays out USDC by itself [DOC]; Polymarket proceeds/payouts were seen in JupUSD (swept to USDC).
        payoutMint: forecast ? USDC_MINT : JUPUSD.mint,
        ...extra,
      },
    };
    // Forecast (atomic swap) has no order account: orderPubkey is null.
    if (o.orderPubkey) out.venueOrderId = o.orderPubkey;
    return out;
  }

  const priceMoved = (message: string, details: Record<string, unknown>) =>
    new VenueError(VENUE, "unavailable", message, { reason: "price_moved", ...details });

  async function buildBuy(q: VenueQuote, wallet: string): Promise<BuildResult> {
    if (q.side !== "buy") throw new VenueError(VENUE, "invalid", "buildBuy needs a buy quote");
    assertTradable(q.market, q.outcome);
    assertMinOrder(q.usd, orderBounds(q.market));
    await assertTradingActive();
    // Always rebuild: the quote's transaction (if any) has an old blockhash and an old price.
    const build = await buildBuyOrder(q.market.venueMarketId, q.outcome === "yes", q.usd, wallet);
    const shares = intOrZero(build.order.contractsMicro);
    if (shares < q.limit) {
      throw priceMoved("price moved beyond slippage", {
        shares: shares.toString(),
        limit: q.limit.toString(),
        maxBuyPriceUsd: build.order.maxBuyPriceUsd ?? null,
      });
    }
    return toBuildResult(build, wallet, "Buy", {
      depositMint: USDC_MINT,
      depositAmount: q.usd.toString(),
      provider: isForecastRef(q.market) ? PROVIDER_FORECAST : PROVIDER_POLYMARKET,
    });
  }

  async function buildSell(q: VenueQuote, wallet: string): Promise<BuildResult> {
    if (q.side !== "sell") throw new VenueError(VENUE, "invalid", "buildSell needs a sell quote");
    // Fresh position: confirms the holding and gives the current sell price for the slippage check.
    let pos: JupPosition | undefined;
    const pk = q.payload.positionPubkey;
    if (typeof pk === "string" && pk) {
      try {
        pos = await call<JupPosition>("GET", `/positions/${encodeURIComponent(pk)}`, { priority: "high" });
      } catch (e) {
        if (!isHttpStatus(e, 404)) throw e;
      }
    } else {
      pos = await findPosition(wallet, q.market.venueMarketId, q.outcome === "yes");
    }
    if (!pos) throw new VenueError(VENUE, "invalid", "no position to sell", { reason: "no_position" });
    const plan = sellPlan(q.shares, intOrZero(pos.contractsMicro));
    const sellPrice = intField(pos.sellPriceUsd);
    if (sellPrice === undefined || sellPrice <= 0n) throw new VenueError(VENUE, "no_liquidity", "no bid for this position");
    const build = await buildSellOrder(pos.pubkey, plan.mode, plan.shares, wallet);
    const shares = intOrZero(build.order.contractsMicro);
    // Proceeds net of every fee field.
    const usd = mulDivFloor(shares, sellPrice, ONE) - buildFee(build.order);
    if (usd < q.limit) {
      throw priceMoved("price moved beyond slippage", { usd: usd.toString(), limit: q.limit.toString(), sellPriceUsd: sellPrice.toString() });
    }
    return toBuildResult(build, wallet, "Sell", {
      mode: plan.mode,
      expectedUsd: usd.toString(),
      provider: isForecastRef(q.market) ? PROVIDER_FORECAST : PROVIDER_POLYMARKET,
    });
  }

  /**
   * Claim a resolved, winning position. null = nothing to claim (no position,
   * lost, already claimed, auto-settled, or not settled yet). The claim tx is
   * sent through our own RPC, not /execute [DOC]; payout is JupUSD, no fee.
   * Forecast never needs one: winning tokens settle and pay USDC by themselves [DOC].
   */
  async function buildRedeem(market: MarketRef, outcome: Outcome, wallet: string): Promise<BuildResult | null> {
    if (isForecastRef(market)) return null;
    const pos = await findPosition(wallet, market.venueMarketId, outcome === "yes");
    if (!pos || !pos.claimable || pos.claimed) return null;
    let res: JupClaimBuild;
    try {
      res = await call<JupClaimBuild>("POST", `/positions/${encodeURIComponent(pos.pubkey)}/claim`, { body: { ownerPubkey: wallet }, priority: "high" });
    } catch (e) {
      // 400 "Market not settled yet" / 404 position gone (claimed by the 24 h auto-claim keeper).
      if (e instanceof VenueError && (e.code === "market_closed" || isHttpStatus(e, 404))) return null;
      throw e;
    }
    if (!res.transaction) return null; // "no claim required": market settles automatically.
    const tx = inspectTransaction(res.transaction);
    if (tx && tx.signers[0] !== wallet) throw new VenueError(VENUE, "invalid", "claim transaction has an unexpected fee payer");
    return {
      txs: [{ base64: res.transaction, programs: tx?.programs ?? JUPITER_PROGRAM_IDS, submitVia: "rpc", label: "Collect winnings" }],
      payload: {
        kind: "claim",
        marketId: market.venueMarketId,
        isYes: outcome === "yes",
        positionPubkey: pos.pubkey,
        contractsMicro: res.position?.contractsMicro ?? pos.contractsMicro,
        payoutAmountUsd: res.position?.payoutAmountUsd ?? pos.payoutUsd ?? null,
        blockhash: res.txMeta?.blockhash ?? tx?.recentBlockhash ?? null,
        lastValidBlockHeight: res.txMeta?.lastValidBlockHeight ?? null,
        payoutMint: JUPUSD.mint,
      },
    };
  }

  /** POST /execute for order transactions. Re-posting the same signed tx is safe (same signature). */
  async function submit(signedBase64: string, built: BuildResult): Promise<{ signature?: string; venueOrderId?: string }> {
    if (built.payload?.kind === "claim") {
      throw new VenueError(VENUE, "invalid", "claim transactions are sent through RPC (submitVia: rpc), not /execute");
    }
    const body: Record<string, unknown> = { signedTransaction: signedBase64 };
    if (built.payload?.executionContext) body.context = built.payload.executionContext;
    const res = await call<{ status?: string; signature?: string | null; error?: unknown }>("POST", "/execute", { body, priority: "high", retries: 2 });
    if (res.status !== "Success") {
      const msg = typeof res.error === "string" ? res.error : JSON.stringify(res.error ?? res.status ?? "execute failed");
      throw new VenueError(VENUE, "unavailable", `execute failed: ${msg}`, { reason: "execute_failed" });
    }
    const out: { signature?: string; venueOrderId?: string } = {};
    if (res.signature) out.signature = res.signature;
    if (built.venueOrderId) out.venueOrderId = built.venueOrderId;
    return out;
  }

  async function walletHistory(wallet: string, positionPubkey: string | undefined, start: number, end: number): Promise<Page<JupHistoryEvent>> {
    return call<Page<JupHistoryEvent>>("GET", "/history", { query: { ownerPubkey: wallet, positionPubkey, start, end } });
  }

  /**
   * Keeper fills are asynchronous: typically 2–10 s after the user tx lands.
   * "pending" is also returned while the order is unknown to the API (tx not
   * landed yet, or never will): the executor must give up once the chain
   * passes `built.payload.lastValidBlockHeight` without the signature landing.
   */
  async function getFill(built: BuildResult, signature: string | undefined, wallet: string): Promise<FillStatus> {
    const pending: FillStatus = signature ? { state: "pending", sharesFilled: 0n, usdFilled: 0n, signature } : { state: "pending", sharesFilled: 0n, usdFilled: 0n };
    const positionPubkey = typeof built.payload?.positionPubkey === "string" ? built.payload.positionPubkey : undefined;

    if (built.payload?.kind === "claim") {
      const rows = (await walletHistory(wallet, positionPubkey, 0, 20)).data ?? [];
      const claim = rows.find((h) => h.eventType === "payout_claimed" && h.positionPubkey === positionPubkey && (!signature || h.signature === signature));
      if (!claim) return pending;
      const out: FillStatus = { state: "filled", sharesFilled: intOrZero(claim.contractsSettledMicro), usdFilled: intOrZero(claim.payoutAmountUsd) };
      if (claim.signature) out.signature = claim.signature;
      return out;
    }

    if (built.payload?.executionModel === "atomic_swap") return atomicFill(built, signature, wallet, positionPubkey);

    const orderPubkey = built.venueOrderId ?? (typeof built.payload?.orderPubkey === "string" ? built.payload.orderPubkey : undefined);
    if (!orderPubkey) throw new VenueError(VENUE, "invalid", "build result has no order pubkey");
    let status: JupOrderStatus;
    try {
      status = await call<JupOrderStatus>("GET", `/orders/status/${encodeURIComponent(orderPubkey)}`, { priority: "high" });
    } catch (e) {
      // "no order history found" right after submit [DOC].
      if (isHttpStatus(e, 400, 404)) return pending;
      throw e;
    }
    const s = (status.status ?? "").toLowerCase();
    const rows = s === "filled" || s === "failed" || s === "partiallyfilled" ? (await walletHistory(wallet, positionPubkey, 0, 50)).data ?? [] : [];
    const fill = mapFill(status, rows, orderPubkey);
    return fill.signature || !signature ? fill : { ...fill, signature };
  }

  /**
   * Forecast orders are one atomic swap inside POST /execute [DOC]: a landed signature means
   * filled, a missing one means not sent yet. Amounts come from the wallet's `order_filled`
   * history row for that signature when Jupiter has written it, else from the build (shares
   * the build promised; buy = deposit, sell = expected net proceeds). The positions
   * reconciler (GET /positions) corrects any difference afterwards.
   */
  async function atomicFill(built: BuildResult, signature: string | undefined, wallet: string, positionPubkey: string | undefined): Promise<FillStatus> {
    if (!signature) return { state: "pending", sharesFilled: 0n, usdFilled: 0n };
    const p = built.payload ?? {};
    try {
      const rows = (await walletHistory(wallet, positionPubkey, 0, 20)).data ?? [];
      const row = rows.find((h) => h.eventType === "order_filled" && h.signature === signature);
      if (row) {
        const usdFilled = row.isBuy ? intOrZero(row.totalCostUsd) + intOrZero(row.feeUsd) : intOrZero(row.netProceedsUsd);
        return { state: "filled", sharesFilled: intOrZero(row.filledContractsMicro), usdFilled, signature };
      }
    } catch {
      /* history is best effort here: the swap already settled on chain */
    }
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    const shares = intOrZero(str(p.contractsMicro));
    const usd = intOrZero(str(p.isBuy ? p.depositAmount : p.expectedUsd));
    return { state: "filled", sharesFilled: shares, usdFilled: usd, signature };
  }

  // ── wallets ────────────────────────────────────────────────────────────

  async function getPositions(wallet: string): Promise<VenuePosition[]> {
    const out: VenuePosition[] = [];
    for (let start = 0; ; start += 100) {
      const page = await call<Page<JupPosition>>("GET", "/positions", { query: { ownerPubkey: wallet, start, end: start + 100 } });
      for (const p of page.data ?? []) {
        const v = positionToVenue(p);
        if (v) out.push(v);
      }
      if (!page.pagination?.hasNext || !(page.data ?? []).length) break;
    }
    return out;
  }

  /**
   * No wallet: the global `/trades` feed (last 20 fills, no cursor — poll every
   * 1–2 min and de-duplicate on `ref`). With a wallet: that wallet's fills
   * from `/history`, newest first. `since` is epoch ms.
   */
  async function listPublicTrades(opts: { wallet?: string; since?: number; limit?: number }): Promise<PublicTrade[]> {
    const limit = Math.max(1, opts.limit ?? 50);
    const since = opts.since ?? 0;
    const out: PublicTrade[] = [];
    if (!opts.wallet) {
      const res = await call<{ data?: JupTrade[] | null }>("GET", "/trades");
      for (const t of res.data ?? []) {
        const tr = tradeFromFeed(t);
        if (tr && tr.ts >= since) out.push(tr);
      }
      return out.slice(0, limit);
    }
    // At most 5 pages (500 history rows) per call to stay polite.
    for (let start = 0, pages = 0; pages < 5 && out.length < limit; start += 100, pages++) {
      const page = await walletHistory(opts.wallet, undefined, start, start + 100);
      const rows = page.data ?? [];
      let older = false;
      for (const h of rows) {
        if (h.timestamp * 1000 < since) {
          older = true;
          continue;
        }
        const tr = tradeFromHistory(h);
        if (tr) out.push(tr);
      }
      if (older || !page.pagination?.hasNext || rows.length === 0) break;
    }
    return out.slice(0, limit);
  }

  /**
   * `GET /leaderboards?period=&metric=pnl&limit=` (public, keyless), best realized PnL first.
   * Period mapping (LEADERBOARD_PERIOD): week → `weekly` (calendar week), season → `monthly`
   * (calendar month), all → `all_time`. There is no daily board [LIVE: 400 invalid_value],
   * so "day" returns [] without a request. `limit` is capped at the API maximum of 100.
   */
  async function listTopWallets(opts: { period: "day" | "week" | "season" | "all"; limit?: number }): Promise<TopWallet[]> {
    const period = LEADERBOARD_PERIOD[opts.period];
    if (!period) return [];
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 30)));
    const res = await call<{ data?: JupLeaderboardEntry[] | null }>("GET", "/leaderboards", { query: { period, metric: "pnl", limit } });
    const out: TopWallet[] = [];
    const seen = new Set<string>();
    for (const row of res.data ?? []) {
      let top: TopWallet | null;
      try {
        top = topWalletFromLeaderboard(row, out.length + 1);
      } catch {
        continue; // a malformed money field: skip the row rather than guess
      }
      if (!top || seen.has(top.wallet)) continue;
      seen.add(top.wallet);
      out.push(top);
    }
    return out.slice(0, limit);
  }

  function regionPolicy(): RegionRule[] {
    return [
      {
        blocked: [...JUPITER_BLOCKED_REGIONS],
        // The check is on the IP that calls POST /orders (our server), so we must gate users ourselves.
        reason: "Jupiter Prediction rejects orders from the United States, South Korea and Australia (unsupported_region).",
      },
    ];
  }

  return {
    id: "jupiter",
    chain: "solana",
    collateral: USDC,
    payoutToken: JUPUSD,
    minOrder: JUPITER_MIN_ORDER_MICROS,
    // Session-signer allowlist: Polymarket orders + Forecast (issuer + Token-2022 [DOC]). The Forecast
    // swap may route through further programs (UNVERIFIED: no live build could be decoded); a tx that
    // invokes anything else is refused by the signer and goes to on-device signing.
    programIds: [...JUPITER_PROGRAM_IDS, ...FORECAST_PROGRAM_IDS],
    lanes: ["hot", "new", "rounds"] as const,
    listEvents,
    countActive,
    getEvent,
    streamPrices,
    getPriceHistory,
    getLiquidity,
    quote,
    buildBuy,
    buildSell,
    buildRedeem,
    submit,
    getFill,
    getPositions,
    listPublicTrades,
    listTopWallets,
    regionPolicy,
  };
}

export { VenueHttpError };
