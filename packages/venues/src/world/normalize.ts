/**
 * Pure mapping from World API shapes (documented, never captured live — see
 * types.ts) to the shared venue model.
 */
import type {
  FillStatus,
  Liquidity,
  MarketStatus,
  NormalizedEvent,
  NormalizedMarket,
  Outcome,
  PricePoint,
  PriceUpdate,
  PublicTrade,
  QuoteRequest,
  Side,
  VenuePosition,
  VenueQuote,
} from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { VenueHttpError } from "../http.js";
import { mapCategory } from "../jupiter/normalize.js";
import { decimalToMicros, intField, intOrZero, mulDivCeil, mulDivFloor, numberToMicros, unixToIso } from "../jupiter/units.js";
import {
  CASH_MINT,
  USDC_MINT,
  type RpcTokenBalance,
  type RpcTransaction,
  type WorldErrorBody,
  type WorldEvent,
  type WorldMarket,
  type WorldOrderResponse,
  type WorldOrderbook,
  type WorldPercentageHistory,
  type WorldPosition,
  type WorldPriceMessage,
  type WorldRules,
  type WorldTrade,
} from "./types.js";

const ONE = 1_000_000n;
const VENUE = "world";

/** Probability in [0,1] as a decimal string ("0.51000002") or JSON number → micros per share; out-of-range/absent → undefined. */
export function probToMicros(v: string | number | null | undefined): bigint | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  let p: bigint;
  try {
    // A JSON number goes through toFixed(6) → string → bigint, never float math.
    p = typeof v === "number" ? numberToMicros(v) : decimalToMicros(v);
  } catch {
    return undefined;
  }
  return p > 0n && p <= ONE ? p : undefined;
}

/**
 * Rules arrive as `{ template, tokens }`: a sentence with `{key}` placeholders.
 * TODO(world-live): verify — the exact shape of `tokens`. Handled: a map `key → value`, a map
 * `key → { type, value }`, or an array of `{ key|name, type, value }`.
 * `timestamp` tokens (unix seconds) are rendered as UTC ISO strings.
 */
export function renderRules(r: WorldRules | string | null | undefined): string | undefined {
  if (!r) return undefined;
  if (typeof r === "string") return r.trim() || undefined;
  if (typeof r.template !== "string" || !r.template.trim()) return undefined;
  const values = new Map<string, string>();
  const put = (key: unknown, tok: unknown) => {
    if (typeof key !== "string") return;
    let type: unknown;
    let value: unknown = tok;
    if (tok && typeof tok === "object") {
      type = (tok as { type?: unknown }).type;
      value = (tok as { value?: unknown }).value;
    }
    if (value === null || value === undefined) return;
    if (type === "timestamp" && (typeof value === "number" || /^\d+$/.test(String(value)))) {
      values.set(key, unixToIso(Number(value)) ?? String(value));
    } else values.set(key, String(value));
  };
  if (Array.isArray(r.tokens)) for (const t of r.tokens) put((t as { key?: unknown; name?: unknown })?.key ?? (t as { name?: unknown })?.name, t);
  else if (r.tokens && typeof r.tokens === "object") for (const [k, t] of Object.entries(r.tokens)) put(k, t);
  return r.template.replace(/\{(\w+)\}/g, (whole, key: string) => values.get(key) ?? whole).trim();
}

/**
 * `volume` / `volume24h` are documented only as integers.
 * TODO(world-live): verify — assumed whole dollars of CASH (1 contract pays $1); compare with `volumeFp` once keyed.
 */
export function wholeUsd(v: number | null | undefined): bigint | undefined {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return undefined;
  return BigInt(v) * ONE;
}

/** Lifecycle: initialized → active → determined → finalized; `inactive` = active with an empty book. */
export function worldMarketStatus(m: Pick<WorldMarket, "status" | "result">): MarketStatus {
  // A voided ("scalar") market pays both sides by scalarOutcomePct: closest shared status is cancelled.
  if (m.result === "scalar") return "cancelled";
  switch (m.status) {
    case "active":
    case "inactive":
      return "open";
    case "finalized":
      return "resolved";
    default:
      return "closed"; // initialized (not tradable yet), determined (dispute window), unknown
  }
}

export function normalizeWorldMarket(m: WorldMarket, ev: { ticker?: string; title?: string; single: boolean }): NormalizedMarket {
  // TODO(world-live): verify — which settlement mints can appear as keys of `accounts`; CASH is the only one documented.
  const acct = m.accounts?.[CASH_MINT] ?? null;
  // TODO(world-live): verify — that yesSubTitle is the answer label inside a multi-market event ("Arsenal").
  const title = ev.single ? m.title || ev.title || m.ticker : m.yesSubTitle || m.subtitle || m.title || m.ticker;
  const out: NormalizedMarket = {
    venueMarketId: m.ticker,
    title,
    status: worldMarketStatus(m),
    meta: {
      eventTicker: m.eventTicker ?? ev.ticker ?? null,
      worldStatus: m.status ?? null,
      settlementMint: CASH_MINT,
      yesMint: acct?.yesMint ?? null,
      noMint: acct?.noMint ?? null,
      marketLedger: acct?.marketLedger ?? null,
      isInitialized: acct?.isInitialized ?? null,
      redemptionStatus: acct?.redemptionStatus ?? null,
      scalarOutcomePct: acct?.scalarOutcomePct ?? null,
      fractionalTradingEnabled: m.fractionalTradingEnabled ?? null,
      disputeWindowSeconds: m.disputeWindowSeconds ?? null,
      openTime: m.openTime ?? null,
      // TODO(world-live): verify — unit of the *Fp volume fields (fixed-point strings; contracts or USD?) — kept raw.
      rawVolumeFp: m.volumeFp ?? null,
      rawVolume24hFp: m.volume24hFp ?? null,
      uniqueTraders: m.uniqueTraders ?? null,
      chainlink: m.metadata ?? null,
    },
  };
  if (m.result === "yes" || m.result === "no") out.result = m.result;
  const vol = wholeUsd(m.volume);
  if (vol !== undefined) out.volume = vol;
  // closeTime is a conservative outer bound for sports [docs]; status is authoritative.
  const close = unixToIso(m.closeTime);
  if (close) out.closeTime = close;
  const yesPrice = probToMicros(m.yesAsk);
  const noPrice = probToMicros(m.noAsk);
  const yesBid = probToMicros(m.yesBid);
  const noBid = probToMicros(m.noBid);
  if (yesPrice !== undefined) out.yesPrice = yesPrice;
  if (noPrice !== undefined) out.noPrice = noPrice;
  if (yesBid !== undefined) out.yesBid = yesBid;
  if (noBid !== undefined) out.noBid = noBid;
  const rules = [renderRules(m.rulesPrimary), renderRules(m.rulesSecondary)].filter(Boolean).join("\n\n");
  if (rules) out.resolutionRules = rules;
  return out;
}

export function normalizeWorldEvent(e: WorldEvent): NormalizedEvent | null {
  const raw = (e.markets ?? []).filter((m) => m && typeof m.ticker === "string");
  if (raw.length === 0) return null;
  const single = raw.length === 1;
  const title = e.title ?? e.ticker;
  const source = (e.settlementSources ?? [])
    .map((s) => [s.name, s.url].filter(Boolean).join(" — "))
    .filter(Boolean)
    .join("; ");
  const markets = raw.map((m) => {
    const nm = normalizeWorldMarket(m, { ticker: e.ticker, title, single });
    if (source) nm.resolutionSource = source;
    return nm;
  });

  let status: MarketStatus;
  if (markets.some((m) => m.status === "open")) status = "open";
  else if (markets.every((m) => m.status === "cancelled")) status = "cancelled";
  else if (markets.every((m) => m.status === "resolved" || m.status === "cancelled")) status = "resolved";
  else status = "closed";

  const out: NormalizedEvent = {
    venue: "world",
    venueEventId: e.ticker,
    title,
    // TODO(world-live): verify — World category slugs; unknown ones fall back to "other".
    category: mapCategory(e.category),
    status,
    isMulti: !single,
    markets,
    meta: {
      seriesTicker: e.seriesTicker ?? null,
      worldCategory: e.category ?? null,
      tags: e.tags ?? [],
      subtitle: e.subtitle ?? null,
      mutuallyExclusive: e.mutuallyExclusive ?? null,
      gameEventTicker: e.gameEventTicker ?? null,
      marketKind: e.marketKind ?? null,
      rawVolumeFp: e.volumeFp ?? null,
      rawVolume24hFp: e.volume24hFp ?? null,
      rawLiquidityFp: e.liquidityFp ?? null,
      uniqueTraders: e.uniqueTraders ?? null,
      settlementMint: CASH_MINT,
      // Explicit false so a stale `true` from a demo run is overwritten when the indexer merges meta.
      // Only the registry's demo wrapper (index.ts, WORLD_MODE=mock) sets it to true.
      demo: false,
    },
  };
  const volume = wholeUsd(e.volume);
  const volume24h = wholeUsd(e.volume24h);
  if (volume !== undefined) out.volume = volume;
  if (volume24h !== undefined) out.volume24h = volume24h;
  if (e.imageUrl) out.imageUrl = e.imageUrl;
  const close = unixToIso(e.strikeDate);
  if (close) out.closeTime = close;
  if (single && markets[0]?.resolutionRules) out.rules = markets[0].resolutionRules;
  if (source) out.resolutionSource = source;
  return out;
}

/** `world_prices` WebSocket message → price update; null for other channels/messages. */
export function worldPriceMessage(msg: WorldPriceMessage, ts: number): PriceUpdate | null {
  if (msg?.channel !== "world_prices" || typeof msg.market_ticker !== "string" || !msg.market_ticker) return null;
  return worldPriceUpdate({ ticker: msg.market_ticker, yesAsk: msg.yes_ask, noAsk: msg.no_ask, yesBid: msg.yes_bid, noBid: msg.no_bid }, ts);
}

export function worldPriceUpdate(m: WorldMarket, ts: number): PriceUpdate {
  const u: PriceUpdate = { venue: "world", venueMarketId: m.ticker, ts };
  const yesPrice = probToMicros(m.yesAsk);
  const noPrice = probToMicros(m.noAsk);
  const yesBid = probToMicros(m.yesBid);
  const noBid = probToMicros(m.noBid);
  if (yesPrice !== undefined) u.yesPrice = yesPrice;
  if (noPrice !== undefined) u.noPrice = noPrice;
  if (yesBid !== undefined) u.yesBid = yesBid;
  if (noBid !== undefined) u.noBid = noBid;
  return u;
}

/** Top of book only — World exposes no depth. One level, or `rfq` when that side is not quoted. */
export function worldLiquidity(book: WorldOrderbook, outcome: Outcome, side: Side): Liquidity {
  const s = outcome === "yes" ? book.yes : book.no;
  const price = probToMicros(side === "buy" ? s?.ask : s?.bid);
  const qty = side === "buy" ? s?.askQty : s?.bidQty;
  if (price === undefined || qty === null || qty === undefined || qty === "") return { kind: "rfq" };
  let shares: bigint;
  try {
    // TODO(world-live): verify — unit of bidQty/askQty. Assumed whole contracts (possibly fractional), i.e. 1.0 = 1 share.
    shares = typeof qty === "number" ? numberToMicros(qty) : decimalToMicros(qty);
  } catch {
    return { kind: "rfq" };
  }
  return shares > 0n ? { kind: "orderbook", levels: [{ price, shares }] } : { kind: "rfq" };
}

/**
 * `percentage-history` → points (`ts` epoch ms). Documented response [docs]:
 * `{ yesMint, noMint, points: [{ ts, percentage }] }` with `ts` in unix
 * seconds and `percentage` the YES probability in [0, 1] (a JSON double; it is
 * a chance, not money, and is turned into integer micros right here).
 * A bare array of points is accepted too.
 */
export function percentageHistoryToPoints(body: unknown): PricePoint[] {
  let rows: unknown = body;
  if (rows && !Array.isArray(rows) && typeof rows === "object") rows = (rows as WorldPercentageHistory).points;
  if (!Array.isArray(rows)) return [];
  const out: PricePoint[] = [];
  for (const r of rows as { ts?: unknown; percentage?: unknown }[]) {
    if (typeof r?.ts !== "number") continue;
    let yes: bigint;
    try {
      if (typeof r.percentage === "number") yes = numberToMicros(r.percentage);
      else if (typeof r.percentage === "string") yes = decimalToMicros(r.percentage);
      else continue;
    } catch {
      continue;
    }
    if (yes < 0n || yes > ONE) continue;
    out.push({ ts: r.ts * 1000, yesPrice: yes });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export function outcomeMint(meta: Record<string, unknown> | undefined, outcome: Outcome): string {
  const mint = meta?.[outcome === "yes" ? "yesMint" : "noMint"];
  if (typeof mint !== "string" || !mint) {
    throw new VenueError(VENUE, "invalid", "market has no outcome mint in meta (not initialised for CASH?)", { reason: "missing_mint" });
  }
  return mint;
}

/**
 * `/order` response → all-in quote. The order API is exact-in:
 *   buy:  inAmount = money spent, outAmount = shares, minOutAmount = min shares.
 *   sell: inAmount = shares sold, outAmount = money received, minOutAmount = min money.
 * `outAmount` is "expected out after all fees" [docs], so `usd` is already all-in.
 * Any SPL token is accepted as input and routed through CASH in one transaction [docs: quickstart tip, FAQ].
 * TODO(world-live): verify — that USDC is in `/tokens` and is accepted as the OUTPUT of a sell.
 * Builder fee: `platformFee.amount` is in CASH base units (6 dp) → counted 1:1 as dollars, like CASH itself.
 */
export function quoteFromOrder(req: QuoteRequest, r: WorldOrderResponse, nowMs: number, ttlMs: number): VenueQuote {
  // `async` exists in the schema but its World flow is undocumented: refuse rather than guess.
  if (r.executionMode !== undefined && r.executionMode !== "sync") {
    throw new VenueError(VENUE, "unavailable", `unsupported execution mode: ${r.executionMode}`, { reason: "async_execution" });
  }
  const inAmount = intOrZero(r.inAmount);
  const outAmount = intOrZero(r.outAmount);
  const minOut = intField(r.minOutAmount) ?? intField(r.otherAmountThreshold) ?? 0n;
  if (inAmount <= 0n || outAmount <= 0n) throw new VenueError(VENUE, "no_liquidity", "order API returned a zero amount");
  const buy = req.side === "buy";
  const usd = buy ? inAmount : outAmount;
  const shares = buy ? outAmount : inAmount;
  return {
    venue: "world",
    market: req.market,
    outcome: req.outcome,
    side: req.side,
    usd,
    shares,
    avgPrice: buy ? mulDivCeil(usd, ONE, shares) : mulDivFloor(usd, ONE, shares),
    // Only the builder ("platform") fee is itemised, in CASH; the LP spread is inside the price. No protocol fee schedule is published.
    fee: intOrZero(r.platformFee?.amount),
    // That itemised fee is Forefi's own builder fee (platformFeeScale), so it is also the app fee line.
    appFee: intOrZero(r.platformFee?.amount),
    limit: minOut,
    expiresAt: nowMs + ttlMs,
    payload: {
      kind: req.side,
      inputMint: r.inputMint,
      outputMint: r.outputMint,
      inAmount: r.inAmount,
      outAmount: r.outAmount,
      minOutAmount: minOut.toString(),
      slippageBps: req.slippageBps,
      priceImpactPct: r.priceImpactPct ?? null,
      platformFeeBps: r.platformFee?.feeBps ?? null,
      settlementMint: CASH_MINT,
    },
  };
}

/** Net change of `owner`'s balance in `mint` across a transaction (post − pre), in base units. */
export function tokenDelta(tx: RpcTransaction, owner: string, mint: string): bigint {
  const sum = (rows?: RpcTokenBalance[]): bigint => {
    let s = 0n;
    for (const b of rows ?? []) if (b.owner === owner && b.mint === mint) s += BigInt(b.uiTokenAmount.amount);
    return s;
  };
  return sum(tx.meta?.postTokenBalances) - sum(tx.meta?.preTokenBalances);
}

/**
 * World has no order object: a trade is one atomic transaction, so the fill
 * is read from the confirmed transaction's token balance changes.
 */
export function fillFromTransaction(
  tx: RpcTransaction,
  p: { wallet: string; side: Side; inputMint: string; outputMint: string },
  signature?: string,
): FillStatus {
  const sig = signature ? { signature } : {};
  if (!tx.meta) return { state: "pending", sharesFilled: 0n, usdFilled: 0n, ...sig };
  if (tx.meta.err) return { state: "failed", sharesFilled: 0n, usdFilled: 0n, error: JSON.stringify(tx.meta.err), ...sig };
  const spent = -tokenDelta(tx, p.wallet, p.inputMint);
  const received = tokenDelta(tx, p.wallet, p.outputMint);
  const usd = p.side === "buy" ? spent : received;
  const shares = p.side === "buy" ? received : spent;
  return { state: "filled", sharesFilled: shares > 0n ? shares : 0n, usdFilled: usd > 0n ? usd : 0n, ...sig };
}

export function worldPosition(p: WorldPosition): VenuePosition | null {
  const shares = intOrZero(p.size);
  if (shares <= 0n || (p.outcome !== "yes" && p.outcome !== "no")) return null;
  const out: VenuePosition = {
    venueMarketId: p.marketTicker,
    outcome: p.outcome,
    shares,
    meta: {
      eventTicker: p.eventTicker ?? null,
      outcomeMint: p.outcomeMint ?? null,
      settlementMint: p.settlementMint ?? CASH_MINT,
      costBasisUsd: p.costBasisUsd ?? null,
      marketValueUsd: p.marketValueUsd ?? null,
      worldStatus: p.status ?? null,
    },
  };
  const avg = probToMicros(p.avgEntryPrice);
  if (avg !== undefined) out.avgPrice = avg;
  // No `claimable`: winners are auto-redeemed by a crank and finalized positions drop out of this endpoint.
  return out;
}

const MONEY_MINTS = new Set([CASH_MINT, USDC_MINT]);

/**
 * `/trades` row → public trade. Direction and price are derived from the two
 * legs (money mint in = buy, money mint out = sell).
 * TODO(world-live): verify — that `side` is "yes" | "no" (the outcome). Rows where it is not are skipped.
 */
export function worldTrade(t: WorldTrade, wallet?: string): PublicTrade | null {
  if ((t.kind ?? "swap") !== "swap" || t.isAutoRedeem) return null;
  if (!t.signature || !t.marketTicker || !t.inputMint || !t.outputMint || typeof t.blockTimestamp !== "number") return null;
  if (t.side !== "yes" && t.side !== "no") return null;
  const buy = MONEY_MINTS.has(t.inputMint);
  const sell = MONEY_MINTS.has(t.outputMint);
  if (buy === sell) return null;
  const usd = intOrZero(buy ? t.inputAmount : t.outputAmount);
  const shares = intOrZero(buy ? t.outputAmount : t.inputAmount);
  if (usd <= 0n || shares <= 0n) return null;
  const who = wallet ?? t.signers?.[0];
  if (!who) return null;
  return {
    venue: "world",
    venueMarketId: t.marketTicker,
    wallet: who,
    outcome: t.side,
    side: buy ? "buy" : "sell",
    usd,
    price: mulDivFloor(usd, ONE, shares),
    ts: t.blockTimestamp * 1000,
    ref: `${t.signature}:${t.eventIndex ?? 0}`,
  };
}

/** Errors are JSON `{ code, msg }` [docs]. Observed without a key: 403 with an empty body. */
export function mapWorldError(e: unknown): unknown {
  if (!(e instanceof VenueHttpError)) return e;
  const body = (e.body && typeof e.body === "object" ? e.body : {}) as WorldErrorBody;
  const code = body.code ?? "";
  const msg = body.msg || (typeof e.body === "string" && e.body ? e.body.slice(0, 200) : e.message);
  const d = { venueCode: code || undefined, httpStatus: e.status };
  const mk = (c: ConstructorParameters<typeof VenueError>[1], reason?: string) =>
    new VenueError(VENUE, c, msg, reason ? { ...d, reason } : d, e);

  switch (code) {
    case "route_not_found": // also returned when selling into a market with no bid
    case "leg_price_at_limit":
    case "price_impact_too_high":
      return mk("no_liquidity", code);
    case "zero_out_amount":
      return mk("min_size", code);
    case "amm_map_not_initialized":
    case "amm_map_lagging":
    case "request_timed_out":
      return mk("unavailable", code);
  }
  // Docs: 401 = missing key, 403 = invalid/revoked; observed 403 for both. TODO(world-live): verify — whether 403 can also mean an IP geo-block.
  if (e.status === 401 || e.status === 403) return mk("unavailable", "auth");
  if (e.status === 429) return mk("unavailable", "rate_limited");
  if (e.status === 0 || e.status >= 500) return mk("unavailable", e.status === 0 ? "network" : "venue_5xx");
  return mk("invalid", code || undefined);
}
