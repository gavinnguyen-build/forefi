/**
 * Pure mapping from Jupiter Prediction API shapes to the shared venue model.
 * No I/O here, so every function is unit-tested against the real fixtures.
 */
import type {
  FillStatus,
  Liquidity,
  MarketRef,
  MarketStatus,
  NormalizedEvent,
  NormalizedMarket,
  Outcome,
  PricePoint,
  PriceUpdate,
  PublicTrade,
  QuoteRequest,
  Side,
  TopWallet,
  VenuePosition,
  VenueQuote,
} from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { VenueHttpError } from "../http.js";
import {
  FORECAST_MAX_ORDER_MICROS,
  FORECAST_MIN_ORDER_MICROS,
  JUPITER_EST_FEE_BPS,
  JUPITER_MIN_ORDER_MICROS,
  JUPITER_SHARE_STEP,
  JUPUSD_MINT,
  PROVIDER_FORECAST,
  PROVIDER_POLYMARKET,
  USDC_MINT,
  type JupErrorBody,
  type JupEvent,
  type JupForecastPoint,
  type JupHistoryEvent,
  type JupLeaderboardEntry,
  type JupLeaderboardPeriod,
  type JupMarket,
  type JupOrderBuild,
  type JupOrderStatus,
  type JupOrderbook,
  type JupPosition,
  type JupTrade,
} from "./types.js";
import { decimalToMicros, intField, intOrZero, mulDivCeil, mulDivFloor, numberToMicros, unixToIso } from "./units.js";

const ONE = 1_000_000n;
const VENUE = "jupiter";

export type ForefiCategory = "sports" | "crypto" | "politics" | "economy" | "culture" | "weather" | "other";

/** Jupiter categories [DOC]: crypto, sports, politics, esports, culture, economics, tech, finance, climate & science, weather, mentions. */
const CATEGORY_MAP: Record<string, ForefiCategory> = {
  sports: "sports",
  esports: "sports",
  crypto: "crypto",
  politics: "politics",
  economics: "economy",
  finance: "economy",
  culture: "culture",
  mentions: "culture",
  weather: "weather",
  "climate & science": "weather",
  tech: "other",
};

export function mapCategory(raw: string | null | undefined): ForefiCategory {
  return CATEGORY_MAP[(raw ?? "").trim().toLowerCase()] ?? "other";
}

/**
 * Books we index and trade: Polymarket (default) and Jupiter Forecast (`bisonfi`).
 * Anything else — in particular Kalshi, whose data may not be used in any form — is dropped.
 */
export function isTradableProvider(provider: string | null | undefined): boolean {
  const p = provider ?? PROVIDER_POLYMARKET;
  return p === PROVIDER_POLYMARKET || p === PROVIDER_FORECAST;
}

export function isForecastRef(ref: Pick<MarketRef, "venueMarketId" | "meta">): boolean {
  return ref.meta?.provider === PROVIDER_FORECAST || ref.venueMarketId.startsWith("BISON-");
}

/** Smallest / largest deposit a market accepts, in USDC micros. */
export function orderBounds(ref: Pick<MarketRef, "venueMarketId" | "meta">): { min: bigint; max?: bigint } {
  return isForecastRef(ref) ? { min: FORECAST_MIN_ORDER_MICROS, max: FORECAST_MAX_ORDER_MICROS } : { min: JUPITER_MIN_ORDER_MICROS };
}

function toOutcome(v: string | null | undefined): Outcome | undefined {
  const s = (v ?? "").toLowerCase();
  return s === "yes" || s === "no" ? s : undefined;
}

/** `pricing.*` are JSON numbers holding integer micro USD; 0 (seen on closed markets) and null mean "no price". */
function price(v: number | null | undefined): bigint | undefined {
  const p = intField(v);
  return p !== undefined && p > 0n ? p : undefined;
}

export function marketStatus(m: Pick<JupMarket, "status" | "result">): MarketStatus {
  if (m.status === "cancelled") return "cancelled";
  // A resolved market stays `closed` with `result` set.
  if (toOutcome(m.result)) return "resolved";
  return m.status === "open" ? "open" : "closed";
}

export function normalizeMarket(m: JupMarket, ev: { eventId?: string; title?: string; single: boolean }): NormalizedMarket {
  const yesLabel = m.marketOptions?.find((o) => o.buyYes)?.label;
  // Single Yes/No event: the market title is just "Yes", so the question is the event title.
  // Sports sub-markets: title is "Over"/"Down"; the option label ("O 0.5") is the readable answer.
  const title = ev.single ? ev.title || m.title || m.marketId : (m.isTeamMarket && yesLabel) || m.title || m.marketId;
  const rules = [m.rulesPrimary, m.rulesSecondary].map((r) => (r ?? "").trim()).filter(Boolean).join("\n\n");
  const out: NormalizedMarket = {
    venueMarketId: m.marketId,
    title,
    status: marketStatus(m),
    meta: {
      provider: m.provider ?? "polymarket",
      eventId: m.eventId ?? ev.eventId ?? null,
      rawTitle: m.title ?? null,
      isTeamMarket: m.isTeamMarket ?? false,
      marketOptions: m.marketOptions ?? null,
      sportsMarketType: m.sportsMarketType ?? null,
      sportsLine: m.sportsLine ?? null,
      clobTokenIds: m.clobTokenIds ?? null,
      conditionId: m.conditionId ?? null,
      marketResultPubkey: m.marketResultPubkey ?? null,
      openTime: m.openTime ?? null,
      resolveAt: m.resolveAt ?? null,
      // Unit of pricing.volume is UNVERIFIED (docs/venues/jupiter.md), so it is not mapped to `volume`.
      rawVolume: m.pricing?.volume ?? null,
      depositMint: USDC_MINT,
      payoutMint: JUPUSD_MINT,
      // Read by the API as MarketLite.minUsd; the executor rejects below it.
      minUsdMicros: JUPITER_MIN_ORDER_MICROS.toString(),
    },
  };
  const result = toOutcome(m.result);
  if (result) out.result = result;
  const close = unixToIso(m.closeTime);
  if (close) out.closeTime = close;
  const p = m.pricing ?? {};
  const yesPrice = price(p.buyYesPriceUsd);
  const noPrice = price(p.buyNoPriceUsd);
  const yesBid = price(p.sellYesPriceUsd);
  const noBid = price(p.sellNoPriceUsd);
  if (yesPrice !== undefined) out.yesPrice = yesPrice;
  if (noPrice !== undefined) out.noPrice = noPrice;
  if (yesBid !== undefined) out.yesBid = yesBid;
  if (noBid !== undefined) out.noBid = noBid;
  if (rules) out.resolutionRules = rules;
  return out;
}

/** Separator between the Jupiter event id and the sports market type in a derived event id. */
export const SUB_EVENT_SEP = ":";

/** "POLY-1:spreads" → "POLY-1": the id Jupiter knows. Plain ids pass through. */
export function baseEventId(venueEventId: string): string {
  const i = venueEventId.indexOf(SUB_EVENT_SEP);
  return i < 0 ? venueEventId : venueEventId.slice(0, i);
}

const MAIN_SPORTS_TYPE = "moneyline";
const SPORTS_TYPE_LABELS: Record<string, string> = {
  spreads: "Spread",
  totals: "Total",
  handicap: "Handicap",
  first_half_spreads: "First half spread",
  second_half_spreads: "Second half spread",
};

/**
 * Display label for a `sportsMarketType`. The API gives no label for top-level
 * market types, so it is the type key made readable: sport prefix dropped,
 * underscores to spaces ("soccer_exact_score" → "Exact score").
 */
export function sportsTypeLabel(type: string): string {
  const known = SPORTS_TYPE_LABELS[type];
  if (known) return known;
  const words = type.replace(/^(soccer|tennis|f1|nba|nfl|nhl|mlb|ufc|cricket)_/, "").replace(/_+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : type;
}

function buildEvent(e: JupEvent, group: JupMarket[], skipped: number, sub?: { type: string }): NormalizedEvent {
  const baseTitle = e.metadata?.title ?? e.eventId;
  const title = sub ? `${baseTitle} · ${sportsTypeLabel(sub.type)}` : baseTitle;
  const single = group.length === 1;
  const markets = group.map((m) => normalizeMarket(m, { eventId: e.eventId, title, single }));

  // Only markets that can still be traded decide between Yes/No and "many answers";
  // closed and resolved ones are still emitted so they can be settled.
  const open = markets.filter((m) => m.status === "open");
  const isMulti = open.length > 0 ? open.length > 1 : markets.length > 1;
  // Titles stay the answer label ("Over 21.5") even for the last open answer, so a market is never renamed mid-life.

  let status: MarketStatus;
  if (open.length > 0 && e.isActive !== false) status = "open";
  else if (markets.every((m) => m.status === "cancelled")) status = "cancelled";
  else if (markets.every((m) => m.status === "resolved" || m.status === "cancelled")) status = "resolved";
  else status = "closed";

  const out: NormalizedEvent = {
    venue: "jupiter",
    venueEventId: sub ? `${e.eventId}${SUB_EVENT_SEP}${sub.type}` : e.eventId,
    title,
    category: mapCategory(e.category),
    status,
    isMulti,
    markets,
    provider: PROVIDER_POLYMARKET,
    meta: {
      provider: PROVIDER_POLYMARKET,
      jupiterCategory: e.category ?? null,
      subcategory: e.subcategory ?? null,
      tags: e.tags ?? [],
      slug: e.metadata?.slug ?? null,
      subtitle: e.metadata?.subtitle ?? null,
      isLive: e.isLive ?? false,
      beginAt: unixToIso(e.beginAt) ?? null,
      closeCondition: e.closeCondition ?? null,
      skippedMarkets: skipped,
      payoutMint: JUPUSD_MINT,
      // The id Jupiter knows; equal to venueEventId unless this is a per-type sports event.
      jupiterEventId: e.eventId,
      sportsMarketType: sub?.type ?? null,
    },
  };
  if (e.metadata?.imageUrl) out.imageUrl = e.metadata.imageUrl;
  if (e.metadata?.closeTime) out.closeTime = e.metadata.closeTime;
  // Rules are per market (free text from the provider). For a Yes/No event they are the event's rules too.
  const only = single ? markets[0] : open.length === 1 ? open[0] : undefined;
  const rules = only ? only.resolutionRules : (e.closeCondition ?? "").trim() || undefined;
  if (rules) out.rules = rules;
  if (!sub) {
    // Jupiter reports volume per event only; it stays on the main event so nothing is counted twice.
    const v24 = intField(e.volume24hr);
    const vol = intField(e.volumeUsd);
    if (v24 !== undefined) out.volume24h = v24;
    if (vol !== undefined) out.volume = vol;
  }
  return out;
}

/**
 * One Jupiter event → one or more events of ours.
 *
 * Sports events bundle unrelated questions (winner, spreads, totals, props…)
 * under one event id. When any market carries `sportsMarketType`:
 *   - `moneyline` markets (and markets without a type) stay on the event itself,
 *     id unchanged; its answers are the sides;
 *   - every other type becomes its own event `"<eventId>:<type>"`, titled
 *     "<event title> · <type label>", whose answers are the lines ("Over 21.5").
 * Jupiter Forecast events (all markets `bisonfi`) become one round event (normalizeForecastEvent).
 * Everything else maps 1:1. Every tradable market is emitted exactly once.
 * Markets of any other provider (Kalshi) are dropped; an event left with none yields [].
 */
export function normalizeEvents(e: JupEvent, nowMs: number = Date.now()): NormalizedEvent[] {
  const all = e.markets ?? [];
  if (all.length > 0 && all.every((m) => m.provider === PROVIDER_FORECAST)) {
    const round = normalizeForecastEvent(e, nowMs);
    return round ? [round] : [];
  }
  const tradable = all.filter((m) => (m.provider ?? PROVIDER_POLYMARKET) === PROVIDER_POLYMARKET);
  if (tradable.length === 0) return [];
  const skipped = all.length - tradable.length;
  if (!tradable.some((m) => m.sportsMarketType)) return [buildEvent(e, tradable, skipped)];

  const main: JupMarket[] = [];
  const byType = new Map<string, JupMarket[]>();
  for (const m of tradable) {
    const type = m.sportsMarketType;
    if (!type || type === MAIN_SPORTS_TYPE) main.push(m);
    else byType.set(type, [...(byType.get(type) ?? []), m]);
  }
  const out: NormalizedEvent[] = [];
  if (main.length > 0) out.push(buildEvent(e, main, skipped));
  for (const [type, group] of byType) out.push(buildEvent(e, group, 0, { type }));
  return out;
}

/**
 * The event carrying Jupiter's own id (for sports: the moneyline event).
 * null when there is no market we can trade, or no market belongs to the main event.
 */
export function normalizeEvent(e: JupEvent): NormalizedEvent | null {
  return normalizeEvents(e).find((ev) => ev.venueEventId === e.eventId) ?? null;
}

// ── Jupiter Forecast (provider "bisonfi") ─────────────────────────────────
// Verified shape: fixtures/jupiter/forecast_events_all.json + docs/venues/jupiter.md "Forecast".

const FORECAST_SOURCES: Record<string, string> = {
  BTC: "Chainlink BTC/USD data stream",
  SPCX: "Pyth Pro Equity.US.SPCX/USD",
};

function forecastSide(m: JupMarket): "up" | "down" | undefined {
  const s = (m.outcomeSide ?? "").toLowerCase();
  if (s === "up" || s === "down") return s;
  if (/-UP$/i.test(m.marketId)) return "up";
  if (/-DOWN$/i.test(m.marketId)) return "down";
  return undefined;
}

/**
 * A Forecast side is a market of its own that pays $1 when its side wins, so a result of
 * "yes"/"no" is taken as-is and "up"/"down" (UNVERIFIED form) is compared with the side.
 */
function forecastResult(m: JupMarket): Outcome | undefined {
  const r = (m.result ?? "").toLowerCase();
  if (r === "yes" || r === "no") return r;
  const side = forecastSide(m);
  if ((r === "up" || r === "down") && side) return r === side ? "yes" : "no";
  return undefined;
}

/**
 * Open only while the API says so AND the close time is in the future: rounds live 5 minutes
 * and the API keeps `status: "closed"`/`lifecycleStatus: "resolving"` long after close, so a
 * round must never look tradable past `closeTime` even before the next refresh.
 */
export function forecastMarketStatus(m: JupMarket, nowMs: number, result?: Outcome): MarketStatus {
  if (m.status === "cancelled") return "cancelled";
  if (result) return "resolved";
  const lifecycle = (m.lifecycleStatus ?? "open").toLowerCase();
  const closeMs = typeof m.closeTime === "number" ? m.closeTime * 1000 : undefined;
  const open = m.status === "open" && m.tradable !== false && lifecycle === "open" && (closeMs === undefined || closeMs > nowMs);
  return open ? "open" : "closed";
}

function forecastAsset(e: JupEvent): string {
  const tags = (e.tags ?? []).map((t) => t.toLowerCase());
  if (tags.includes("spcx") || (e.subcategory ?? "").toLowerCase() === "spcx") return "SPCX";
  const raw = (e.metadata?.series || e.subcategory || "").trim();
  return raw ? raw.toUpperCase() : "BTC";
}

function forecastDurationMin(e: JupEvent, m: JupMarket): number {
  for (const t of e.tags ?? []) {
    const hit = /^(\d+)m$/i.exec(t.trim());
    if (hit) return Number(hit[1]);
  }
  if (typeof m.openTime === "number" && typeof m.closeTime === "number" && m.closeTime > m.openTime) {
    return Math.round((m.closeTime - m.openTime) / 60);
  }
  return 0;
}

function forecastMarket(m: JupMarket, eventId: string, side: "up" | "down", result: Outcome | undefined, nowMs: number): NormalizedMarket {
  const out: NormalizedMarket = {
    venueMarketId: m.marketId,
    title: m.sideLabel || m.title || (side === "up" ? "Up" : "Down"),
    status: forecastMarketStatus(m, nowMs, result),
    meta: {
      provider: PROVIDER_FORECAST,
      eventId: m.eventId ?? eventId,
      outcomeSide: side,
      // Orders always send isYes=true: the market id selects the side [DOC].
      buyOutcome: "yes",
      outcomeMint: m.outcomeMint ?? null,
      outcomeTokenProgram: m.outcomeTokenProgram ?? null,
      marketPda: m.marketPda ?? null,
      tradable: m.tradable ?? null,
      lifecycleStatus: m.lifecycleStatus ?? null,
      openTime: m.openTime ?? null,
      // Deposits and payouts are USDC only for Forecast [DOC].
      depositMint: USDC_MINT,
      payoutMint: USDC_MINT,
      minUsdMicros: FORECAST_MIN_ORDER_MICROS.toString(),
      maxUsdMicros: FORECAST_MAX_ORDER_MICROS.toString(),
    },
  };
  if (result) out.result = result;
  const close = unixToIso(m.closeTime);
  if (close) out.closeTime = close;
  // No `pricing` object was present on any Forecast market captured (all closed); used when it appears.
  const p = m.pricing ?? {};
  const yesPrice = price(p.buyYesPriceUsd);
  const yesBid = price(p.sellYesPriceUsd);
  if (yesPrice !== undefined) out.yesPrice = yesPrice;
  if (yesBid !== undefined) out.yesBid = yesBid;
  return out;
}

/**
 * One Forecast round (one event, an UP and a DOWN market) → one event with `round` set
 * (the `events.round` shape of migration 0003). null when the event is not a well-formed round.
 * `nowMs` closes markets whose close time has passed even if the API still says open.
 */
export function normalizeForecastEvent(e: JupEvent, nowMs: number = Date.now()): NormalizedEvent | null {
  const ms = (e.markets ?? []).filter((m) => m.provider === PROVIDER_FORECAST);
  const upRaw = ms.find((m) => forecastSide(m) === "up");
  const downRaw = ms.find((m) => forecastSide(m) === "down");
  if (!upRaw || !downRaw) return null;

  // Exactly one side wins: a result on one side settles the other.
  let upResult = forecastResult(upRaw);
  let downResult = forecastResult(downRaw);
  if (upResult && !downResult) downResult = upResult === "yes" ? "no" : "yes";
  if (downResult && !upResult) upResult = downResult === "yes" ? "no" : "yes";

  const up = forecastMarket(upRaw, e.eventId, "up", upResult, nowMs);
  const down = forecastMarket(downRaw, e.eventId, "down", downResult, nowMs);
  const markets = [up, down];
  const asset = forecastAsset(e);
  const durationMin = forecastDurationMin(e, upRaw);
  const opensAt = unixToIso(upRaw.openTime) ?? unixToIso(e.beginAt) ?? null;
  const closesAt = unixToIso(upRaw.closeTime) ?? e.metadata?.closeTime ?? null;
  if (!opensAt || !closesAt) return null;

  let status: MarketStatus;
  if (markets.some((m) => m.status === "open")) status = "open";
  else if (markets.every((m) => m.status === "cancelled")) status = "cancelled";
  else if (markets.every((m) => m.status === "resolved")) status = "resolved";
  else status = "closed";

  const source = FORECAST_SOURCES[asset];
  const out: NormalizedEvent = {
    venue: "jupiter",
    venueEventId: e.eventId,
    title: e.metadata?.title || `${asset} Up/Down (${durationMin}m)`,
    // Quick rounds live under crypto (BTC and SPCX alike).
    category: "crypto",
    closeTime: closesAt,
    status,
    isMulti: true,
    markets,
    provider: PROVIDER_FORECAST,
    round: {
      asset,
      durationMin,
      opensAt,
      closesAt,
      up: { venueMarketId: up.venueMarketId, outcome: "yes" },
      down: { venueMarketId: down.venueMarketId, outcome: "yes" },
    },
    meta: {
      provider: PROVIDER_FORECAST,
      jupiterEventId: e.eventId,
      jupiterCategory: e.category ?? null,
      subcategory: e.subcategory ?? null,
      tags: e.tags ?? [],
      isLive: e.isLive ?? false,
      payoutMint: USDC_MINT,
    },
  };
  // Rules from the Forecast docs; the API sends empty rulesPrimary for these markets.
  out.rules = `Up wins if the ${asset} price at the close of the round is at or above its price at the open. Otherwise Down wins.`;
  if (source) out.resolutionSource = source;
  if (e.metadata?.imageUrl) out.imageUrl = e.metadata.imageUrl;
  const v24 = intField(e.volume24hr);
  const vol = intField(e.volumeUsd);
  if (v24 !== undefined) out.volume24h = v24;
  if (vol !== undefined) out.volume = vol;
  return out;
}

export function priceUpdate(m: JupMarket, ts: number): PriceUpdate {
  const p = m.pricing ?? {};
  const u: PriceUpdate = { venue: "jupiter", venueMarketId: m.marketId, ts };
  const yesPrice = price(p.buyYesPriceUsd);
  const noPrice = price(p.buyNoPriceUsd);
  const yesBid = price(p.sellYesPriceUsd);
  const noBid = price(p.sellNoPriceUsd);
  if (yesPrice !== undefined) u.yesPrice = yesPrice;
  if (noPrice !== undefined) u.noPrice = noPrice;
  if (yesBid !== undefined) u.yesBid = yesBid;
  if (noBid !== undefined) u.noBid = noBid;
  return u;
}

const RANGE_MS: Record<"1H" | "1D" | "1W" | "1M", number> = {
  "1H": 3_600_000,
  "1D": 86_400_000,
  "1W": 7 * 86_400_000,
  "1M": 30 * 86_400_000,
};

/** `/forecast` has no range parameter (≈7 days of 5-minute points), so the range is cut client-side. `ts` is epoch ms. */
export function forecastToPoints(points: JupForecastPoint[], range: "1H" | "1D" | "1W" | "1M" | "ALL", nowMs: number): PricePoint[] {
  const from = range === "ALL" ? 0 : nowMs - RANGE_MS[range];
  const out: PricePoint[] = [];
  for (const p of points) {
    if (typeof p?.end_period_ts !== "number" || typeof p.numerical_forecast !== "number") continue;
    const ts = p.end_period_ts * 1000;
    if (ts < from) continue;
    // numerical_forecast is a JSON number in percent (52.7). percent × 10^4 = micros per share,
    // so parse its fixed-point string with 4 decimals instead of multiplying a float.
    let yes = numberToMicros(p.numerical_forecast, 4);
    if (yes < 0n) yes = 0n;
    if (yes > ONE) yes = ONE;
    out.push({ ts, yesPrice: yes });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export interface BookLevel {
  price: bigint;
  shares: bigint;
}

/**
 * Executable levels, best first. Both book arrays are BIDS, ascending
 * (docs/venues/jupiter.md "Pricing, depth"): to sell X you hit X's bids; to
 * buy X you lift the opposite side's bids at `1 − p`.
 */
export function bookLevels(book: JupOrderbook, outcome: Outcome, side: Side): BookLevel[] {
  const own = (outcome === "yes" ? book.yes_dollars : book.no_dollars) ?? [];
  const opposite = (outcome === "yes" ? book.no_dollars : book.yes_dollars) ?? [];
  const src = side === "sell" ? own : opposite;
  const levels: BookLevel[] = [];
  for (const lvl of src) {
    if (!Array.isArray(lvl) || typeof lvl[0] !== "string" || typeof lvl[1] !== "number") continue;
    const bid = decimalToMicros(lvl[0]);
    // Size is a JSON number of contracts (fractional): toFixed(6) string → micro contracts.
    const shares = numberToMicros(lvl[1]);
    if (bid <= 0n || bid >= ONE || shares <= 0n) continue;
    levels.push({ price: side === "sell" ? bid : ONE - bid, shares });
  }
  // sell: highest bid first. buy: lowest ask first.
  levels.sort((a, b) => (side === "sell" ? (a.price > b.price ? -1 : a.price < b.price ? 1 : 0) : a.price < b.price ? -1 : a.price > b.price ? 1 : 0));
  return levels;
}

export function toLiquidity(levels: BookLevel[]): Liquidity {
  return { kind: "orderbook", levels };
}

const floorStep = (shares: bigint): bigint => (shares / JUPITER_SHARE_STEP) * JUPITER_SHARE_STEP;

function applySlippageDown(v: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.min(10_000, Math.trunc(slippageBps))));
  return (v * (10_000n - bps)) / 10_000n;
}

/** Below the market's minimum → `min_size` (the executor shows it as `invalid`); above Forecast's 1,000 USDC → `invalid`. */
export function assertMinOrder(usd: bigint | undefined, bounds: { min: bigint; max?: bigint } = { min: JUPITER_MIN_ORDER_MICROS }): asserts usd is bigint {
  if (usd === undefined || usd <= 0n) throw new VenueError(VENUE, "invalid", "buy quote needs a positive `usd`");
  if (usd < bounds.min) {
    throw new VenueError(VENUE, "min_size", `Minimum order is $${bounds.min / ONE}`, { minMicros: bounds.min.toString() });
  }
  if (bounds.max !== undefined && usd > bounds.max) {
    throw new VenueError(VENUE, "invalid", `Maximum order is $${bounds.max / ONE}`, { reason: "above_max", maxMicros: bounds.max.toString() });
  }
}

const CENT = 10_000n;
const ceilCent = (v: bigint): bigint => ((v + CENT - 1n) / CENT) * CENT;

/**
 * Estimated trading fee on a notional (USDC micros), for the reference quote only:
 * JUPITER_EST_FEE_BPS of it, rounded up to the cent. Never used once a build exists.
 */
export function estimateFee(notional: bigint): bigint {
  if (notional <= 0n) return 0n;
  return ceilCent(mulDivCeil(notional, JUPITER_EST_FEE_BPS, 10_000n));
}

/**
 * Total fee of a build: `estimatedTotalFeeUsd`, or the sum of its parts if that is larger
 * (protocol + venue + integrator), so no fee field is ever missed.
 */
export function buildFee(o: Pick<JupOrderBuild["order"], "estimatedTotalFeeUsd" | "estimatedProtocolFeeUsd" | "estimatedVenueFeeUsd" | "estimatedIntegratorFeeUsd">): bigint {
  const total = intOrZero(o.estimatedTotalFeeUsd);
  const parts = intOrZero(o.estimatedProtocolFeeUsd) + intOrZero(o.estimatedVenueFeeUsd) + intOrZero(o.estimatedIntegratorFeeUsd);
  return total > parts ? total : parts;
}

/**
 * Reference quote from the orderbook, used when no wallet is known (the real quote is the
 * POST /orders build, which needs one). All-in like the real one: the estimated fee
 * (estimateFee) comes off the deposit before shares are bought, and off sell proceeds.
 * `payload.feeEstimated = true` marks it; the executor labels the fee "estimated".
 */
export function indicativeQuote(req: QuoteRequest, levels: BookLevel[], nowMs: number, ttlMs: number): VenueQuote {
  if (levels.length === 0) throw new VenueError(VENUE, "no_liquidity", "empty orderbook");
  let usd: bigint;
  let shares: bigint;
  let fee: bigint;
  if (req.side === "buy") {
    assertMinOrder(req.usd, orderBounds(req.market));
    fee = estimateFee(req.usd);
    let remaining = req.usd - fee;
    let got = 0n;
    for (const l of levels) {
      if (remaining <= 0n) break;
      const full = mulDivCeil(l.shares, l.price, ONE);
      if (full <= remaining) {
        got += l.shares;
        remaining -= full;
      } else {
        got += mulDivFloor(remaining, ONE, l.price);
        remaining = 0n;
      }
    }
    shares = floorStep(got);
    if (remaining > 0n || shares <= 0n) throw new VenueError(VENUE, "no_liquidity", "not enough depth for this size");
    usd = req.usd;
  } else {
    if (req.shares === undefined || req.shares <= 0n) throw new VenueError(VENUE, "invalid", "sell quote needs positive `shares`");
    let remaining = req.shares;
    let proceedsNum = 0n;
    for (const l of levels) {
      if (remaining <= 0n) break;
      const take = l.shares < remaining ? l.shares : remaining;
      proceedsNum += take * l.price;
      remaining -= take;
    }
    if (remaining > 0n) throw new VenueError(VENUE, "no_liquidity", "not enough depth for this size");
    shares = req.shares;
    const gross = proceedsNum / ONE;
    fee = estimateFee(gross);
    usd = gross - fee;
    if (usd <= 0n) throw new VenueError(VENUE, "no_liquidity", "position is worth nothing at the current bid");
  }
  return {
    venue: "jupiter",
    market: req.market,
    outcome: req.outcome,
    side: req.side,
    usd,
    shares,
    avgPrice: req.side === "buy" ? mulDivCeil(usd, ONE, shares) : mulDivFloor(usd, ONE, shares),
    fee,
    limit: applySlippageDown(req.side === "buy" ? shares : usd, req.slippageBps),
    expiresAt: nowMs + ttlMs,
    payload: {
      kind: req.side,
      indicative: true,
      feeIncluded: true,
      feeEstimated: true,
      feeBps: JUPITER_EST_FEE_BPS.toString(),
      source: "orderbook",
      slippageBps: req.slippageBps,
    },
  };
}

/**
 * Reference quote at one known price (Forecast has no orderbook: `/orderbook` → 404
 * `orderbook_not_available`). Same all-in rule as indicativeQuote; unlimited depth assumed.
 */
export function indicativeQuoteAtPrice(req: QuoteRequest, priceMicros: bigint, nowMs: number, ttlMs: number): VenueQuote {
  if (priceMicros <= 0n || priceMicros >= ONE) throw new VenueError(VENUE, "no_liquidity", "no price for this market");
  const q = indicativeQuote(req, [{ price: priceMicros, shares: 1n << 62n }], nowMs, ttlMs);
  return { ...q, payload: { ...q.payload, source: "market_price" } };
}

/**
 * Firm buy quote from a POST /orders build (the build IS the quote).
 *  - usd    = the USDC deposit. All of it leaves the balance; whatever the keeper does not use comes back when the order closes.
 *  - shares = order.contractsMicro, already sized at the server's max price and net of fees.
 *  - fee    = order.estimatedTotalFeeUsd (never computed locally).
 *  - limit  = min shares we accept when the transaction is rebuilt in buildBuy (Jupiter takes no slippage parameter).
 */
export function quoteFromBuyBuild(req: QuoteRequest, build: JupOrderBuild, nowMs: number, ttlMs: number): VenueQuote {
  assertMinOrder(req.usd, orderBounds(req.market));
  const o = build.order;
  const fee = buildFee(o);
  if (fee >= req.usd) throw new VenueError(VENUE, "no_liquidity", "the fee takes the whole amount");
  // contractsMicro is already net of the fee [LIVE: $5 → 9.41 @ 0.517 with a $0.1208 fee]. Defensive
  // cap: never more shares than (deposit − every fee field) buys at the server's max price.
  let shares = intOrZero(o.contractsMicro);
  const maxPrice = intField(o.maxBuyPriceUsd);
  if (maxPrice !== undefined && maxPrice > 0n) {
    const cap = floorStep(mulDivFloor(req.usd - fee, ONE, maxPrice));
    if (cap < shares) shares = cap;
  }
  if (shares <= 0n) throw new VenueError(VENUE, "no_liquidity", "order build returned zero contracts");
  return {
    venue: "jupiter",
    market: req.market,
    outcome: req.outcome,
    side: "buy",
    usd: req.usd,
    shares,
    avgPrice: mulDivCeil(req.usd, ONE, shares),
    fee,
    limit: applySlippageDown(shares, req.slippageBps),
    expiresAt: nowMs + ttlMs,
    payload: {
      kind: "buy",
      indicative: false,
      marketId: req.market.venueMarketId,
      isYes: req.outcome === "yes",
      depositMint: USDC_MINT,
      depositAmount: req.usd.toString(),
      contractsMicro: o.contractsMicro,
      maxBuyPriceUsd: o.maxBuyPriceUsd ?? null,
      orderCostUsd: o.orderCostUsd ?? null,
      estimatedTotalFeeUsd: o.estimatedTotalFeeUsd ?? null,
      feeIncluded: true,
      feeEstimated: false,
      positionPubkey: o.positionPubkey,
      executionModel: build.executionModel ?? null,
      payoutMint: isForecastRef(req.market) ? USDC_MINT : JUPUSD_MINT,
      slippageBps: req.slippageBps,
    },
  };
}

/**
 * Firm sell quote from a sell build (DELETE /positions/{pk} or POST /orders isBuy=false).
 * UNVERIFIED: no sell build could be captured (needs a real position). The
 * response is documented as "same shape as the buy build"; it carries no
 * proceeds field we can rely on, so proceeds = contracts × current sell price
 * (from the position) − order.estimatedTotalFeeUsd.
 */
export function quoteFromSellBuild(
  req: QuoteRequest,
  build: JupOrderBuild,
  pos: { positionPubkey: string; sellPriceUsd: bigint; mode: "close" | "partial" },
  nowMs: number,
  ttlMs: number,
): VenueQuote {
  const o = build.order;
  const shares = intOrZero(o.contractsMicro);
  if (shares <= 0n) throw new VenueError(VENUE, "invalid", "sell build returned zero contracts");
  const fee = buildFee(o);
  const gross = mulDivFloor(shares, pos.sellPriceUsd, ONE);
  const usd = gross - fee;
  if (usd <= 0n) throw new VenueError(VENUE, "no_liquidity", "sell proceeds do not cover the fee");
  const floorPrice = intField(o.minSellPriceUsd);
  return {
    venue: "jupiter",
    market: req.market,
    outcome: req.outcome,
    side: "sell",
    usd,
    shares,
    avgPrice: mulDivFloor(usd, ONE, shares),
    fee,
    limit: applySlippageDown(usd, req.slippageBps),
    expiresAt: nowMs + ttlMs,
    payload: {
      kind: "sell",
      indicative: false,
      mode: pos.mode,
      marketId: req.market.venueMarketId,
      isYes: req.outcome === "yes",
      positionPubkey: pos.positionPubkey,
      contractsMicro: o.contractsMicro,
      refSellPriceUsd: pos.sellPriceUsd.toString(),
      // The only protection enforced on chain is the server-chosen floor price (a live position showed 25% slippage).
      minSellPriceUsd: o.minSellPriceUsd ?? null,
      onChainMinUsd: floorPrice !== undefined ? (mulDivFloor(shares, floorPrice, ONE) - fee).toString() : null,
      estimatedTotalFeeUsd: o.estimatedTotalFeeUsd ?? null,
      feeIncluded: true,
      feeEstimated: false,
      executionModel: build.executionModel ?? null,
      payoutMint: isForecastRef(req.market) ? USDC_MINT : JUPUSD_MINT,
      slippageBps: req.slippageBps,
    },
  };
}

/**
 * Order status + the wallet's history rows → FillStatus.
 * The status endpoint only says created/partiallyfilled/filled/failed; the
 * amounts live in the `order_filled` history row of the same order.
 */
export function mapFill(status: JupOrderStatus | null, history: JupHistoryEvent[], orderPubkey: string): FillStatus {
  const none: FillStatus = { state: "pending", sharesFilled: 0n, usdFilled: 0n };
  if (!status) return none;
  const s = (status.status ?? "").toLowerCase();
  const closed = status.latestEventType === "order_closed" || s === "filled" || s === "failed";
  const signature = status.latestSignature || undefined;

  // UNVERIFIED: whether one order can produce several order_filled rows; the newest row is used.
  const fills = history.filter((h) => h.eventType === "order_filled" && h.orderPubkey === orderPubkey).sort((a, b) => b.id - a.id);
  const fill = fills[0];
  const sharesFilled = fill ? intOrZero(fill.filledContractsMicro) : 0n;
  // buy: what left the balance (cost + fee). sell: what arrived (net of fee).
  const usdFilled = !fill ? 0n : fill.isBuy ? intOrZero(fill.totalCostUsd) + intOrZero(fill.feeUsd) : intOrZero(fill.netProceedsUsd);
  const withSig = (f: FillStatus): FillStatus => {
    const sig = fill?.signature || signature;
    return sig ? { ...f, signature: sig } : f;
  };

  if (s === "failed") {
    if (sharesFilled > 0n) return withSig({ state: "partial", sharesFilled, usdFilled });
    return withSig({ state: "failed", sharesFilled: 0n, usdFilled: 0n, error: "order_failed" });
  }
  if (s === "filled") {
    // History can lag the status endpoint; report pending until the amounts are readable.
    if (!fill) return withSig(none);
    return withSig({ state: "filled", sharesFilled, usdFilled });
  }
  if (s === "partiallyfilled") {
    if (closed && fill) return withSig({ state: "partial", sharesFilled, usdFilled });
    return withSig({ state: "pending", sharesFilled, usdFilled });
  }
  // created / pending / anything new in a BETA API.
  return withSig(none);
}

export function positionToVenue(p: JupPosition): VenuePosition | null {
  const shares = intOrZero(p.contractsMicro);
  if (shares <= 0n) return null;
  const out: VenuePosition = {
    venueMarketId: p.marketId,
    outcome: p.isYes ? "yes" : "no",
    shares,
    meta: {
      positionPubkey: p.pubkey,
      eventId: p.eventId ?? null,
      sellPriceUsd: p.sellPriceUsd ?? null,
      markPriceUsd: p.markPriceUsd ?? null,
      openOrders: p.openOrders ?? 0,
      claimed: p.claimed ?? false,
      marketStatus: p.marketMetadata?.status ?? null,
      result: p.marketMetadata?.result ?? null,
      provider: p.marketMetadata?.provider ?? (p.marketId.startsWith("BISON-") ? PROVIDER_FORECAST : null),
      // Forecast pays out in USDC by itself [DOC]; Polymarket payouts were seen in JupUSD.
      payoutMint: p.marketId.startsWith("BISON-") ? USDC_MINT : JUPUSD_MINT,
    },
  };
  const avg = intField(p.avgPriceUsd);
  if (avg !== undefined) out.avgPrice = avg;
  if (p.claimable && !p.claimed) out.claimable = intOrZero(p.payoutUsd);
  return out;
}

/** Global `/trades` feed row. `ts` is epoch ms. */
export function tradeFromFeed(t: JupTrade): PublicTrade | null {
  const outcome = toOutcome(t.side);
  const side = t.action === "buy" || t.action === "sell" ? t.action : undefined;
  if (!outcome || !side) return null;
  return {
    venue: "jupiter",
    venueMarketId: t.marketId,
    wallet: t.ownerPubkey,
    outcome,
    side,
    usd: intOrZero(t.amountUsd),
    price: intOrZero(t.priceUsd),
    ts: t.timestamp * 1000,
    ref: t.id,
  };
}

/** Per-wallet `/history` row; only fills are trades. The feed id for the same fill is `order-<id>`. */
export function tradeFromHistory(h: JupHistoryEvent): PublicTrade | null {
  if (h.eventType !== "order_filled" || typeof h.isBuy !== "boolean" || typeof h.isYes !== "boolean") return null;
  return {
    venue: "jupiter",
    venueMarketId: h.marketId,
    wallet: h.ownerPubkey,
    outcome: h.isYes ? "yes" : "no",
    side: h.isBuy ? "buy" : "sell",
    usd: h.isBuy ? intOrZero(h.totalCostUsd) : intOrZero(h.grossProceedsUsd),
    price: intOrZero(h.avgFillPriceUsd),
    ts: h.timestamp * 1000,
    ref: `order-${h.id}`,
  };
}

/** Venue HTTP error → typed VenueError. Anything already typed passes through. */
export function mapJupiterError(e: unknown): unknown {
  if (!(e instanceof VenueHttpError)) return e;
  const body = (e.body && typeof e.body === "object" ? e.body : {}) as JupErrorBody;
  const code = body.code ?? "";
  const msg = body.message ?? (typeof e.body === "string" ? e.body.slice(0, 200) : e.message);
  const d = { venueCode: code || undefined, httpStatus: e.status, requestId: body.request_id };
  const mk = (c: ConstructorParameters<typeof VenueError>[1], reason?: string) =>
    new VenueError(VENUE, c, msg, reason ? { ...d, reason } : d, e);

  if (code === "unsupported_region" || /not available in your region/i.test(msg)) return mk("region_blocked");
  if (/minimum order/i.test(msg)) return mk("min_size");
  // Forecast [DOC forecast.md]: round closed / no routable liquidity / dust sell below 0.01 token.
  if (code === "bisonfi_market_not_tradable") return mk("market_closed", code);
  if (code === "no_route") return mk("no_liquidity", code);
  if (code === "bisonfi_position_too_small") return mk("min_size", code);
  if (code === "orderbook_not_available") return mk("no_liquidity", code);
  if (code === "INSUFFICIENT_FUNDS" || /insufficient funds/i.test(msg)) return mk("invalid", "insufficient_funds");
  if (/not settled|market (is )?(closed|not open|resolved|settled)|trading (is )?(closed|disabled|paused)/i.test(msg)) return mk("market_closed");
  if (/liquidity/i.test(msg)) return mk("no_liquidity");
  if (e.status === 429) return mk("unavailable", "rate_limited");
  if (e.status === 0 || e.status >= 500) return mk("unavailable", e.status === 0 ? "network" : "venue_5xx");
  if (e.status === 401 || e.status === 403) return mk("unavailable", "auth");
  return mk("invalid", code || undefined);
}

export function marketRefEventId(ref: MarketRef): string | undefined {
  const fromMeta = ref.meta?.eventId;
  // meta.eventId is always Jupiter's id; venueEventId may be a per-type sports id ("POLY-1:spreads").
  if (typeof fromMeta === "string" && fromMeta) return fromMeta;
  return ref.venueEventId ? baseEventId(ref.venueEventId) : undefined;
}

/**
 * Our periods → Jupiter leaderboard periods. Jupiter has no daily board, so
 * "day" has no mapping. "weekly" is a calendar week (Mon 00:00 UTC, 7 days)
 * and "monthly" a calendar month; "season" uses the monthly board, the longest
 * bounded window the API offers.
 */
export const LEADERBOARD_PERIOD: Record<"day" | "week" | "season" | "all", JupLeaderboardPeriod | null> = {
  day: null,
  week: "weekly",
  season: "monthly",
  all: "all_time",
};

function count(v: string | number | null | undefined): number | undefined {
  const n = intField(v);
  return n === undefined || n < 0n || n > 2_147_483_647n ? undefined : Number(n);
}

/** `/leaderboards` row → TopWallet. `rank` is the 1-based position in the response. */
export function topWalletFromLeaderboard(e: JupLeaderboardEntry, rank: number): TopWallet | null {
  if (!e || typeof e.ownerPubkey !== "string" || !e.ownerPubkey) return null;
  const out: TopWallet = { wallet: e.ownerPubkey, pnl: intOrZero(e.realizedPnlUsd), volume: intOrZero(e.totalVolumeUsd), rank };
  const wins = count(e.correctPredictions);
  const losses = count(e.wrongPredictions);
  if (wins !== undefined) out.wins = wins;
  if (losses !== undefined) out.losses = losses;
  return out;
}
