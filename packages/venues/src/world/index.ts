/**
 * World (world.xyz) adapter — written from the per-endpoint OpenAPI blocks of
 * docs.world.xyz (docs/venues/world.md, re-read 2026-12-07). It has not run
 * against the real API yet (no key); its contract tests run against the local
 * mock (services/world-mock), which serves the same documented shapes. What the
 * docs leave open is marked `// TODO(world-live): verify`.
 *
 * The adapter does not know whether it talks to World or to the mock: only the
 * base URLs differ (world/config.ts decides them from WORLD_MODE).
 *
 * Flow: quote() = GET quote-api/order without a wallet → buildBuy/buildSell =
 * the same call with `userPublicKey` (returns an unsigned tx) → the user
 * PARTIALLY signs (Lander's signature slot stays empty) → submit() sends it
 * to Lander via JSON-RPC `sendTransaction` → getFill() reads the signature
 * status and token balance changes from a normal Solana RPC. There is no
 * order object, no status endpoint and no cancel.
 *
 * This file never signs anything and never sees a private key.
 */
import type {
  BuildResult,
  FillStatus,
  Liquidity,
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
  VenueAdapter,
  VenuePosition,
  VenueQuote,
} from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { createHttpClient, RateLimiter, type FetchLike, type HttpClient, type RequestOptions } from "../http.js";
import { pollPrices } from "../jupiter/poll.js";
import { inspectTransaction } from "../jupiter/tx.js";
import { intOrZero } from "../jupiter/units.js";
import {
  fillFromTransaction,
  mapWorldError,
  normalizeWorldEvent,
  outcomeMint,
  percentageHistoryToPoints,
  quoteFromOrder,
  worldLiquidity,
  worldPosition,
  worldPriceUpdate,
  worldTrade,
} from "./normalize.js";
import {
  CASH,
  DEFAULT_SOLANA_RPC_URL,
  USDC,
  WORLD_BLOCKED_REGIONS,
  WORLD_LANDER_URL,
  WORLD_METADATA_URL,
  WORLD_ORDER_URL,
  WORLD_PROGRAM_IDS,
  type RpcTransaction,
  type WorldEvent,
  type WorldMarket,
  type WorldOrderResponse,
  type WorldOrderbook,
  type WorldPosition,
  type WorldTrade,
} from "./types.js";

export * from "./types.js";
export { mapWorldError } from "./normalize.js";

const VENUE = "world";

export interface WorldEnv {
  WORLD_API_KEY?: string;
  /** Used only to confirm transactions (getSignatureStatuses / getTransaction). */
  SOLANA_RPC_URL?: string;
}

/** Test seams and tuning; production callers pass only `env`. */
export interface WorldDeps {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  limiter?: RateLimiter;
  metadataUrl?: string;
  orderUrl?: string;
  landerUrl?: string;
  /** Solana RPC used to confirm (default env.SOLANA_RPC_URL). */
  rpcUrl?: string;
  /**
   * Token the user pays with / is paid in. Default USDC, because the Forefi
   * balance is USDC and `/order` routes any input token through CASH in the same
   * transaction ("Any token works as inputMint" [docs], ~50 ms extra latency [FAQ]).
   * TODO(world-live): verify — that USDC is in the router's `/tokens` list and is accepted as a
   * sell's OUTPUT. If not, pass CASH here and swap USDC↔CASH separately (Jupiter has the pair).
   */
  tradeToken?: TokenRef;
  /**
   * "v0" by default: @solana/web3.js 1.x (used by the executor) cannot
   * deserialize the v1 format the docs recommend. `v0` is the API default and
   * Lander takes "either a v0 or a v1 transaction" [docs].
   */
  transactionVersion?: "v0" | "v1";
  /**
   * Builder fee: integer k in [0, 999] (3 implied decimals) + an existing CASH token account [docs].
   * Fee = k·p·(1−p)·contracts, in CASH, inside the trade tx. Off unless both are set (the registry
   * passes WORLD_PLATFORM_FEE_SCALE / WORLD_FEE_ACCOUNT).
   */
  platformFeeScale?: number;
  feeAccount?: string;
  quoteTtlMs?: number;
  pollMs?: number;
  pageSize?: number;
  retries?: number;
}

export type WorldAdapter = VenueAdapter & {
  /** Markets settle in CASH: auto-redeemed winnings arrive in this token, not in `collateral`. */
  readonly payoutToken: TokenRef;
};

interface JsonRpcResponse<T> {
  result?: T;
  error?: { code?: number; message?: string };
}

export function createWorldAdapter(env: WorldEnv = {}, deps: WorldDeps = {}): WorldAdapter {
  const apiKey = env.WORLD_API_KEY?.trim() || undefined;
  const now = deps.now ?? Date.now;
  const tradeToken = deps.tradeToken ?? USDC;
  const txVersion = deps.transactionVersion ?? "v0";
  const quoteTtlMs = deps.quoteTtlMs ?? 15_000;
  const pollMs = deps.pollMs ?? 3_000;
  const pageSize = deps.pageSize ?? 100;

  // TODO(world-live): verify — World publishes no rate-limit numbers ("429 … retry with backoff"). 2 req/s is a guess on the safe side.
  const limiter = deps.limiter ?? new RateLimiter({ ratePerSec: 2, burst: 5 });
  const common = { fetch: deps.fetch, sleep: deps.sleep, retries: deps.retries ?? 3, timeoutMs: 15_000 };
  const auth: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};
  const metadata = createHttpClient({ ...common, baseUrl: deps.metadataUrl ?? WORLD_METADATA_URL, headers: auth, limiter });
  const orders = createHttpClient({ ...common, baseUrl: deps.orderUrl ?? WORLD_ORDER_URL, headers: auth, limiter });
  const lander = createHttpClient({ ...common, baseUrl: deps.landerUrl ?? WORLD_LANDER_URL, headers: auth });
  // Plain Solana RPC: no World key is sent to it.
  const rpc = createHttpClient({ ...common, baseUrl: deps.rpcUrl ?? (env.SOLANA_RPC_URL?.trim() || DEFAULT_SOLANA_RPC_URL) });

  async function call<T>(client: HttpClient, method: "GET" | "POST", path: string, opts: RequestOptions = {}): Promise<T> {
    // Fail before any network call: every World host refuses unauthenticated requests.
    if (!apiKey) throw new VenueError(VENUE, "unavailable", "WORLD_API_KEY is not set", { reason: "auth" });
    try {
      return await client.request<T>(method, path, opts);
    } catch (e) {
      throw mapWorldError(e);
    }
  }
  const isHttpStatus = (e: unknown, status: number): boolean => e instanceof VenueError && e.details.httpStatus === status;

  async function rpcCall<T>(client: HttpClient, method: string, params: unknown[]): Promise<T> {
    let res: JsonRpcResponse<T>;
    try {
      res = await client.post<JsonRpcResponse<T>>("", { jsonrpc: "2.0", id: 1, method, params }, { priority: "high" });
    } catch (e) {
      throw mapWorldError(e);
    }
    if (res?.error) throw new VenueError(VENUE, "unavailable", `${method}: ${res.error.message ?? "rpc error"}`, { reason: "rpc_error", venueCode: String(res.error.code ?? "") });
    return res?.result as T;
  }

  // ── catalogue ──────────────────────────────────────────────────────────

  async function* listEvents(opts: { cursor?: string; signal?: AbortSignal } = {}): AsyncGenerator<NormalizedEvent> {
    // Cursor is an integer offset on /events [docs]; it is passed through as an opaque string.
    let cursor: string | undefined = opts.cursor;
    for (;;) {
      const page = await call<{ events?: WorldEvent[] | null; cursor?: string | number | null }>(metadata, "GET", "/api/v1/events", {
        // `status` filter values: active, initialized, determined, finalized [docs].
        query: { withNestedMarkets: true, status: "active", limit: pageSize, cursor },
        signal: opts.signal,
        timeoutMs: 30_000,
      });
      for (const raw of page.events ?? []) {
        const ev = normalizeWorldEvent(raw);
        if (!ev) continue;
        // Resume point = the page this event came from (re-reading one page is harmless: upserts).
        ev.meta.cursor = cursor ?? null;
        yield ev;
      }
      // "Loop until cursor is null" [docs].
      if (page.cursor === null || page.cursor === undefined || !(page.events ?? []).length) break;
      cursor = String(page.cursor);
    }
  }

  /** Counts active markets by paging /markets. No volume: the unit of World's volume fields is TODO(world-live): verify. */
  async function countActive(): Promise<{ markets: number; volume?: Micros }> {
    let markets = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await call<{ markets?: WorldMarket[] | null; cursor?: string | number | null }>(metadata, "GET", "/api/v1/markets", {
        query: { status: "active", limit: pageSize, cursor },
      });
      markets += (page.markets ?? []).length;
      if (page.cursor === null || page.cursor === undefined || !(page.markets ?? []).length) break;
      cursor = String(page.cursor);
    }
    return { markets };
  }

  async function getEvent(venueEventId: string): Promise<NormalizedEvent | null> {
    try {
      const raw = await call<WorldEvent>(metadata, "GET", `/api/v1/event/${encodeURIComponent(venueEventId)}`, { query: { withNestedMarkets: true } });
      return raw && raw.ticker ? normalizeWorldEvent(raw) : null;
    } catch (e) {
      if (isHttpStatus(e, 404)) return null;
      throw e;
    }
  }

  /** Seconds of history and the `resolution` (seconds; allowed: 1, 5, 15, 60, 300, 900, 3600) per range. */
  const HISTORY: Record<"1H" | "1D" | "1W" | "1M" | "ALL", { span: number; resolution: number }> = {
    "1H": { span: 3_600, resolution: 60 },
    "1D": { span: 86_400, resolution: 300 },
    "1W": { span: 7 * 86_400, resolution: 3_600 },
    "1M": { span: 30 * 86_400, resolution: 3_600 },
    // TODO(world-live): verify — maximum span / point count of percentage-history; "ALL" asks for one year at 1 h.
    ALL: { span: 365 * 86_400, resolution: 3_600 },
  };

  async function getPriceHistory(market: MarketRef, range: "1H" | "1D" | "1W" | "1M" | "ALL"): Promise<PricePoint[]> {
    const h = HISTORY[range];
    const endTs = Math.floor(now() / 1000);
    const open = typeof market.meta?.openTime === "number" ? market.meta.openTime : 0;
    const startTs = Math.max(endTs - h.span, range === "ALL" ? open : 0);
    // percentage-history is the gap-resistant YES-probability line [docs]; candlesticks blank out without a two-sided quote.
    const body = await call<unknown>(metadata, "GET", `/api/v1/market/${encodeURIComponent(market.venueMarketId)}/percentage-history`, {
      query: { startTs, endTs, resolution: h.resolution },
      timeoutMs: 30_000,
    });
    return percentageHistoryToPoints(body);
  }

  /**
   * Polling, not the websocket: the WS needs the key as a handshake HEADER
   * (impossible with Node's global WebSocket; would need the `ws` package)
   * and the docs disagree on its host. `worldPriceMessage()` already parses the
   * documented `world_prices` message for when we switch.
   * TODO(world-live): verify — the WS host (Endpoints page vs code samples), then stream.
   */
  function streamPrices(markets: MarketRef[], signal?: AbortSignal): AsyncIterable<PriceUpdate> {
    type Group = { eventTicker?: string; tickers: string[] };
    const byEvent = new Map<string, string[]>();
    const groups: Group[] = [];
    for (const m of markets) {
      const ev = m.venueEventId ?? (typeof m.meta?.eventTicker === "string" ? m.meta.eventTicker : undefined);
      if (!ev) groups.push({ tickers: [m.venueMarketId] });
      else byEvent.set(ev, [...(byEvent.get(ev) ?? []), m.venueMarketId]);
    }
    for (const [eventTicker, tickers] of byEvent) groups.push(tickers.length > 1 ? { eventTicker, tickers } : { tickers });

    return pollPrices<Group>({
      groups,
      minCycleMs: pollMs,
      signal,
      sleep: deps.sleep,
      now,
      fetchGroup: async (g, sig) => {
        if (g.eventTicker) {
          const page = await call<{ markets?: WorldMarket[] | null }>(metadata, "GET", "/api/v1/markets", {
            query: { eventTicker: g.eventTicker, limit: pageSize },
            signal: sig,
            retries: 1,
          });
          return (page.markets ?? []).filter((m) => g.tickers.includes(m.ticker)).map((m) => worldPriceUpdate(m, now()));
        }
        const m = await call<WorldMarket>(metadata, "GET", `/api/v1/market/${encodeURIComponent(g.tickers[0]!)}`, { signal: sig, retries: 1 });
        return [worldPriceUpdate(m, now())];
      },
    });
  }

  async function getLiquidity(market: MarketRef, outcome: Outcome, side: Side): Promise<Liquidity> {
    const book = await call<WorldOrderbook>(metadata, "GET", `/api/v1/market/${encodeURIComponent(market.venueMarketId)}/orderbook`);
    return worldLiquidity(book, outcome, side);
  }

  // ── trading ────────────────────────────────────────────────────────────

  function orderQuery(market: MarketRef, outcome: Outcome, side: Side, amount: bigint, slippageBps: number, wallet?: string) {
    const mint = outcomeMint(market.meta, outcome);
    const q: Record<string, string | number | boolean | undefined> = {
      inputMint: side === "buy" ? tradeToken.mint : mint,
      outputMint: side === "buy" ? mint : tradeToken.mint,
      // Exact-in, always in the INPUT token's base units: money for a buy, shares for a sell.
      amount: amount.toString(),
      slippageBps: Math.max(0, Math.trunc(slippageBps)),
    };
    // World refuses a non-zero scale without feeAccount, so both or nothing.
    if (deps.platformFeeScale !== undefined && deps.platformFeeScale > 0 && deps.feeAccount) {
      q.platformFeeScale = deps.platformFeeScale;
      q.feeAccount = deps.feeAccount;
    }
    if (wallet) {
      q.userPublicKey = wallet;
      // Server simulates and sets the CU limit; without it a bad route lands and reverts [docs].
      q.dynamicComputeUnitLimit = true;
      q.transactionVersion = txVersion;
    }
    return q;
  }

  function amountOf(side: Side, usd: Micros | undefined, shares: bigint | undefined): bigint {
    const amount = side === "buy" ? usd : shares;
    if (amount === undefined || amount <= 0n) {
      throw new VenueError(VENUE, "invalid", side === "buy" ? "buy quote needs a positive `usd`" : "sell quote needs positive `shares`");
    }
    return amount;
  }

  /** Quote only (no `userPublicKey`, so no transaction). No minimum size is documented (TODO(world-live): verify). */
  async function quote(req: QuoteRequest): Promise<VenueQuote> {
    const amount = amountOf(req.side, req.usd, req.shares);
    const res = await call<WorldOrderResponse>(orders, "GET", "/order", {
      query: orderQuery(req.market, req.outcome, req.side, amount, req.slippageBps),
      priority: "high",
    });
    return quoteFromOrder(req, res, now(), quoteTtlMs);
  }

  async function build(q: VenueQuote, wallet: string, label: string): Promise<BuildResult> {
    const amount = amountOf(q.side, q.usd, q.shares);
    const slippageBps = typeof q.payload.slippageBps === "number" ? q.payload.slippageBps : 0;
    const res = await call<WorldOrderResponse>(orders, "GET", "/order", {
      query: orderQuery(q.market, q.outcome, q.side, amount, slippageBps, wallet),
      priority: "high",
    });
    // Re-check against the quote the user accepted (min shares for a buy, min money for a sell).
    const fresh = quoteFromOrder({ market: q.market, outcome: q.outcome, side: q.side, slippageBps }, res, now(), quoteTtlMs);
    if (fresh.limit < q.limit) {
      throw new VenueError(VENUE, "unavailable", "price moved beyond slippage", {
        reason: "price_moved",
        minOut: fresh.limit.toString(),
        limit: q.limit.toString(),
      });
    }
    if (!res.transaction) throw new VenueError(VENUE, "unavailable", "order API returned no transaction", { reason: "no_transaction" });
    if (res.destinationWalletMustSign) throw new VenueError(VENUE, "invalid", "unexpected extra signer requested");
    // v0/legacy builds are inspected; a v1 build cannot be parsed here and falls back to the static list.
    const tx = inspectTransaction(res.transaction);
    if (tx && !tx.signers.includes(wallet)) throw new VenueError(VENUE, "invalid", "built transaction does not ask for the user's signature");
    return {
      txs: [
        {
          base64: res.transaction,
          programs: tx?.programs ?? WORLD_PROGRAM_IDS,
          // MUST go through submit() (Lander). A normal RPC never lands it: Lander adds the last signature.
          // The user signature must be a PARTIAL sign — "sign and send" methods fail on the empty Lander slot.
          submitVia: "venue",
          label,
        },
      ],
      // No venue order id exists; the transaction signature is the only handle.
      payload: {
        kind: "swap",
        side: q.side,
        marketTicker: q.market.venueMarketId,
        inputMint: res.inputMint,
        outputMint: res.outputMint,
        inAmount: res.inAmount,
        outAmount: res.outAmount,
        minOutAmount: fresh.limit.toString(),
        lastValidBlockHeight: res.lastValidBlockHeight ?? null,
        transactionVersion: res.transactionVersion ?? txVersion,
        settlementMint: CASH.mint,
      },
    };
  }

  async function buildBuy(q: VenueQuote, wallet: string): Promise<BuildResult> {
    if (q.side !== "buy") throw new VenueError(VENUE, "invalid", "buildBuy needs a buy quote");
    return build(q, wallet, "Buy");
  }

  async function buildSell(q: VenueQuote, wallet: string): Promise<BuildResult> {
    if (q.side !== "sell") throw new VenueError(VENUE, "invalid", "buildSell needs a sell quote");
    return build(q, wallet, "Sell");
  }

  /**
   * Always null: redemption is automatic. A crank pays winners into the
   * holder's CASH account once the market is `finalized` and burns losers
   * [docs]. A manual redeem (an `/order` from the winning mint to CASH) is
   * only needed for wallets that set `auto_redeem_disabled`, which we never do.
   */
  async function buildRedeem(_market: MarketRef, _outcome: Outcome, _wallet: string): Promise<BuildResult | null> {
    return null;
  }

  /** JSON-RPC `sendTransaction` on Lander, base64, skipPreflight [docs]. Re-sending the same signed tx is safe. */
  async function submit(signedBase64: string, _built: BuildResult): Promise<{ signature?: string; venueOrderId?: string }> {
    if (!apiKey) throw new VenueError(VENUE, "unavailable", "WORLD_API_KEY is not set", { reason: "auth" });
    const signature = await rpcCall<string>(lander, "sendTransaction", [signedBase64, { encoding: "base64", skipPreflight: true }]);
    return typeof signature === "string" && signature ? { signature } : {};
  }

  /**
   * Status = Solana signature status (there is no order endpoint). Fills are
   * atomic, so this resolves within a few seconds of submit(); the state is
   * never "partial". After `lastValidBlockHeight` an unseen tx is failed.
   */
  async function getFill(built: BuildResult, signature: string | undefined, wallet: string): Promise<FillStatus> {
    const pending: FillStatus = signature ? { state: "pending", sharesFilled: 0n, usdFilled: 0n, signature } : { state: "pending", sharesFilled: 0n, usdFilled: 0n };
    if (!signature) return pending;
    const p = built.payload ?? {};
    const statuses = await rpcCall<{ value?: ({ err: unknown; confirmationStatus?: string } | null)[] }>(rpc, "getSignatureStatuses", [
      [signature],
      { searchTransactionHistory: true },
    ]);
    const st = statuses?.value?.[0] ?? null;
    if (!st) {
      const last = typeof p.lastValidBlockHeight === "number" ? p.lastValidBlockHeight : undefined;
      if (last !== undefined) {
        const height = await rpcCall<number>(rpc, "getBlockHeight", [{ commitment: "confirmed" }]);
        if (typeof height === "number" && height > last) {
          return { state: "failed", sharesFilled: 0n, usdFilled: 0n, signature, error: "expired" };
        }
      }
      return pending;
    }
    if (st.err) return { state: "failed", sharesFilled: 0n, usdFilled: 0n, signature, error: JSON.stringify(st.err) };
    if (st.confirmationStatus !== "confirmed" && st.confirmationStatus !== "finalized") return pending;

    const side: Side = p.side === "sell" ? "sell" : "buy";
    const inputMint = typeof p.inputMint === "string" ? p.inputMint : "";
    const outputMint = typeof p.outputMint === "string" ? p.outputMint : "";
    // maxSupportedTransactionVersion 1: with 0 the RPC answers -32015 for World's v1 transactions (fixture).
    const tx = await rpcCall<RpcTransaction | null>(rpc, "getTransaction", [
      signature,
      { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 },
    ]);
    if (!tx) return pending; // confirmed but not yet served by this RPC node
    const fill = fillFromTransaction(tx, { wallet, side, inputMint, outputMint }, signature);
    if (fill.state === "filled" && (fill.sharesFilled === 0n || fill.usdFilled === 0n)) {
      // Balances not attributable to the wallet (e.g. a closed token account): fall back to the built amounts.
      const inAmt = intOrZero(typeof p.inAmount === "string" ? p.inAmount : undefined);
      const outAmt = intOrZero(typeof p.minOutAmount === "string" ? p.minOutAmount : undefined);
      return {
        ...fill,
        usdFilled: fill.usdFilled || (side === "buy" ? inAmt : outAmt),
        sharesFilled: fill.sharesFilled || (side === "buy" ? outAmt : inAmt),
      };
    }
    return fill;
  }

  // ── wallets ────────────────────────────────────────────────────────────

  async function getPositions(wallet: string): Promise<VenuePosition[]> {
    // Not paginated in the spec.
    const res = await call<{ positions?: WorldPosition[] | null }>(metadata, "GET", "/api/v1/positions", { query: { wallet } });
    const out: VenuePosition[] = [];
    for (const p of res.positions ?? []) {
      const v = worldPosition(p);
      if (v) out.push(v);
    }
    return out;
  }

  /**
   * Per-wallet only: `/trades` requires `wallet` or `mint`, and World has no
   * global feed, so without a wallet this returns []. `since` is epoch ms.
   */
  async function listPublicTrades(opts: { wallet?: string; since?: number; limit?: number }): Promise<PublicTrade[]> {
    if (!opts.wallet) return [];
    const limit = Math.max(1, Math.min(250, opts.limit ?? 100));
    const res = await call<{ trades?: WorldTrade[] | null }>(metadata, "GET", "/api/v1/trades", {
      // TODO(world-live): verify — default sort is assumed newest-first.
      query: { wallet: opts.wallet, limit },
    });
    const out: PublicTrade[] = [];
    for (const t of res.trades ?? []) {
      const tr = worldTrade(t, opts.wallet);
      if (tr && tr.ts >= (opts.since ?? 0)) out.push(tr);
    }
    return out;
  }

  function regionPolicy(): RegionRule[] {
    return [
      {
        blocked: [...WORLD_BLOCKED_REGIONS],
        reason:
          "World restricted jurisdictions (docs.world.xyz/countries), plus any jurisdiction under comprehensive US sanctions; builders must geo-block or lose API access.",
      },
    ];
  }

  return {
    id: "world",
    chain: "solana",
    collateral: tradeToken,
    payoutToken: CASH,
    programIds: [...WORLD_PROGRAM_IDS],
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
    regionPolicy,
  };
}
