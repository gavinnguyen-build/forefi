/**
 * Jupiter Forecast (provider "bisonfi"), all-in fee math and the rate limit.
 * Fixtures: fixtures/jupiter/forecast_*.json (live captures, 2026-12-07). No round was live at
 * capture time, so "open" cases are the real closed rounds with status/time fields changed —
 * every such change is spelled out in the test.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MarketRef, QuoteRequest } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { createHttpClient, exhaustedWindowMs, RateLimiter, type FetchLike } from "../http.js";
import { createJupiterAdapter, jupiterLimiter, jupiterRps } from "./index.js";
import {
  buildFee,
  estimateFee,
  forecastMarketStatus,
  indicativeQuoteAtPrice,
  normalizeEvents,
  normalizeForecastEvent,
  orderBounds,
  quoteFromBuyBuild,
} from "./normalize.js";
import { FORECAST_ISSUER_PROGRAM, TOKEN_2022_PROGRAM, USDC_MINT, type JupEvent, type JupOrderBuild } from "./types.js";

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../fixtures/jupiter/${name}.json`, import.meta.url), "utf8")) as T;

const rounds = fixture<{ body: { data: JupEvent[] } }>("forecast_events_all").body.data;
const live = fixture<{ body: { data: JupEvent[] } }>("forecast_events_live").body.data;
const ROUND = rounds[0]!; // BTC 15m, open 1781133300 → close 1781134200, lifecycleStatus "resolving"
const OPEN_MS = 1781133300 * 1000;
const CLOSE_MS = 1781134200 * 1000;

/** The real round with the API's "open" state (as documented) instead of the captured "resolving". */
function asOpen(e: JupEvent): JupEvent {
  return { ...e, isLive: true, markets: e.markets!.map((m) => ({ ...m, status: "open", lifecycleStatus: "open", tradable: true })) };
}

describe("forecast: normalising real rounds", () => {
  it("captured state: no live round, three stale BTC 15m rounds", () => {
    expect(live).toEqual([]);
    expect(rounds).toHaveLength(3);
    expect(rounds.every((e) => e.markets!.every((m) => m.provider === "bisonfi" && m.pricing === undefined))).toBe(true);
  });

  it("maps a round onto the events.round shape of migration 0003", () => {
    const ev = normalizeForecastEvent(ROUND, CLOSE_MS + 60_000)!;
    expect(ev).toMatchObject({
      venue: "jupiter",
      venueEventId: "BISON-DtrKKWUSnyVGWVNJs9GEyxwncnHMCKJLyazrA9dSityH",
      title: "Bitcoin Up/Down (15m)",
      category: "crypto",
      provider: "bisonfi",
      isMulti: true,
      // lifecycleStatus "resolving", result null → closed, not resolved
      status: "closed",
      closeTime: "2026-06-10T23:30:00.000Z",
      resolutionSource: "Chainlink BTC/USD data stream",
    });
    expect(ev.round).toEqual({
      asset: "BTC",
      durationMin: 15,
      opensAt: "2026-06-10T23:15:00.000Z",
      closesAt: "2026-06-10T23:30:00.000Z",
      up: { venueMarketId: "BISON-DtrKKWUSnyVGWVNJs9GEyxwncnHMCKJLyazrA9dSityH-UP", outcome: "yes" },
      down: { venueMarketId: "BISON-DtrKKWUSnyVGWVNJs9GEyxwncnHMCKJLyazrA9dSityH-DOWN", outcome: "yes" },
    });
    // Markets in UP, DOWN order whatever the API order (the fixture lists DOWN first).
    expect(ev.markets.map((m) => m.title)).toEqual(["Up", "Down"]);
    expect(ev.markets[0]!.meta).toMatchObject({
      provider: "bisonfi",
      outcomeSide: "up",
      buyOutcome: "yes",
      outcomeMint: "6ffHXKCSV6vKCoPJcUCCg7tnGnWQad2PDANKKbChpPA1",
      depositMint: USDC_MINT,
      payoutMint: USDC_MINT,
      minUsdMicros: "5000000",
      maxUsdMicros: "1000000000",
    });
    expect(ev.markets.every((m) => m.yesPrice === undefined)).toBe(true);
    expect(ev.rules).toMatch(/at or above/);
  });

  it("normalizeEvents routes an all-bisonfi event to the round normaliser", () => {
    const [ev] = normalizeEvents(ROUND, CLOSE_MS + 1);
    expect(ev!.round?.asset).toBe("BTC");
    for (const e of rounds) expect(normalizeEvents(e, CLOSE_MS).length).toBe(1);
  });

  it("is open only while the API says open AND the close time is ahead", () => {
    const open = asOpen(ROUND);
    expect(normalizeForecastEvent(open, OPEN_MS + 60_000)!.status).toBe("open");
    expect(normalizeForecastEvent(open, OPEN_MS + 60_000)!.markets.every((m) => m.status === "open")).toBe(true);
    // Past closeTime it is closed even if the API still says "open" (rounds live 5–15 minutes).
    expect(normalizeForecastEvent(open, CLOSE_MS)!.status).toBe("closed");
    // tradable=false or lifecycle≠open → closed
    expect(forecastMarketStatus({ ...open.markets![0]!, tradable: false }, OPEN_MS)).toBe("closed");
    expect(forecastMarketStatus({ ...open.markets![0]!, lifecycleStatus: "settled" }, OPEN_MS)).toBe("closed");
    expect(forecastMarketStatus({ ...open.markets![0]!, status: "cancelled" }, OPEN_MS)).toBe("cancelled");
  });

  it("settles both sides from one result (yes/no, or up/down)", () => {
    const withResult = (side: "UP" | "DOWN", result: string): JupEvent => ({
      ...ROUND,
      markets: ROUND.markets!.map((m) => (m.marketId.endsWith(`-${side}`) ? { ...m, result } : m)),
    });
    const a = normalizeForecastEvent(withResult("UP", "yes"), CLOSE_MS + 1)!;
    expect(a.status).toBe("resolved");
    expect(a.markets.map((m) => [m.title, m.status, m.result])).toEqual([["Up", "resolved", "yes"], ["Down", "resolved", "no"]]);
    const b = normalizeForecastEvent(withResult("DOWN", "down"), CLOSE_MS + 1)!;
    expect(b.markets.map((m) => m.result)).toEqual(["no", "yes"]);
  });

  it("reads SPCX rounds and 5-minute lengths from tags", () => {
    const spcx: JupEvent = { ...ROUND, category: "finance", subcategory: "stocks", tags: ["spcx", "5m"], metadata: { ...ROUND.metadata, title: "SPCX Up/Down (5m)", series: "spcx" } };
    const ev = normalizeForecastEvent(spcx, CLOSE_MS)!;
    expect(ev.round).toMatchObject({ asset: "SPCX", durationMin: 5 });
    expect(ev.category).toBe("crypto");
    expect(ev.resolutionSource).toBe("Pyth Pro Equity.US.SPCX/USD");
  });

  it("returns null for a malformed round (one side missing)", () => {
    expect(normalizeForecastEvent({ ...ROUND, markets: [ROUND.markets![0]!] }, 0)).toBeNull();
  });
});

describe("all-in fee math (integer micros)", () => {
  it("estimates 5% of notional rounded up to the cent", () => {
    expect(estimateFee(5_000_000n)).toBe(250_000n);
    expect(estimateFee(5_000_001n)).toBe(260_000n); // 250_000.05 → next cent
    expect(estimateFee(1n)).toBe(10_000n);
    expect(estimateFee(0n)).toBe(0n);
  });

  it("takes the larger of the total and the sum of the fee parts", () => {
    expect(buildFee({ estimatedTotalFeeUsd: "120799", estimatedVenueFeeUsd: "120799", estimatedProtocolFeeUsd: "0" })).toBe(120_799n);
    expect(buildFee({ estimatedTotalFeeUsd: "100", estimatedVenueFeeUsd: "100", estimatedIntegratorFeeUsd: "50" })).toBe(150n);
    expect(buildFee({})).toBe(0n);
  });

  const build = fixture<JupOrderBuild>("order_build_buy_usdc");
  const POLY: MarketRef = { venueMarketId: "POLY-1339768", meta: { provider: "polymarket" } };
  const buy = (market: MarketRef, usd: bigint): QuoteRequest => ({ market, outcome: "yes", side: "buy", usd, slippageBps: 100 });

  it("caps build shares at (deposit − fees) / max price", () => {
    // Real build: 9.41 already ≤ (5 − 0.120799)/0.517 = 9.43 → unchanged.
    expect(quoteFromBuyBuild(buy(POLY, 5_000_000n), build, 0, 1).shares).toBe(9_410_000n);
    // A build claiming fee-free shares (5/0.517 = 9.67) is cut to the all-in 9.43.
    const greedy = { ...build, order: { ...build.order, contractsMicro: "9670000" } };
    expect(quoteFromBuyBuild(buy(POLY, 5_000_000n), greedy, 0, 1).shares).toBe(9_430_000n);
    // Payout shown = shares × $1, so it is net of fees too.
  });

  it("applies Forecast bounds: 5 to 1,000 USDC", () => {
    const FC: MarketRef = { venueMarketId: "BISON-x-UP", meta: { provider: "bisonfi" } };
    expect(orderBounds(FC)).toEqual({ min: 5_000_000n, max: 1_000_000_000n });
    expect(orderBounds(POLY)).toEqual({ min: 5_000_000n });
    expect(() => quoteFromBuyBuild(buy(FC, 1_000_000_001n), build, 0, 1)).toThrowError(/Maximum order is \$1000/);
    try {
      quoteFromBuyBuild(buy(FC, 4_000_000n), build, 0, 1);
      expect.unreachable();
    } catch (e) {
      expect((e as VenueError).code).toBe("min_size");
      expect((e as VenueError).details.minMicros).toBe("5000000");
    }
    const q = quoteFromBuyBuild(buy(FC, 5_000_000n), build, 0, 1);
    expect(q.payload.payoutMint).toBe(USDC_MINT);
  });

  it("prices a Forecast reference quote from the market price, all-in", () => {
    const FC: MarketRef = { venueMarketId: "BISON-x-UP", meta: { provider: "bisonfi" } };
    const q = indicativeQuoteAtPrice(buy(FC, 10_000_000n), 500_000n, 0, 1);
    expect(q.fee).toBe(500_000n);
    expect(q.shares).toBe(19_000_000n); // (10 − 0.50) / 0.50
    expect(q.payload).toMatchObject({ feeEstimated: true, source: "market_price" });
    expect(() => indicativeQuoteAtPrice(buy(FC, 10_000_000n), 0n, 0, 1)).toThrowError(VenueError);
  });
});

describe("forecast: adapter flow", () => {
  const WALLET = "CdzvU3te3u5jJpcKVp769Jcwr9Dd5HNeSh8AVWWSpS5d";
  const UP: MarketRef = { venueMarketId: "BISON-DtrKKWUSnyVGWVNJs9GEyxwncnHMCKJLyazrA9dSityH-UP", venueEventId: ROUND.eventId, meta: { provider: "bisonfi" } };
  const realBuild = fixture<JupOrderBuild>("order_build_buy_usdc");
  // The real Polymarket build reshaped the way the spec documents a Forecast build:
  // no order account, executionModel atomic_swap, settlement auto, context type bisonfi_swap.
  const forecastBuild: JupOrderBuild = {
    ...realBuild,
    executionModel: "atomic_swap",
    settlement: "auto",
    jupiterSwapRequestId: "req-1",
    execution: { endpoint: "/api/v1/execute", context: { type: "bisonfi_swap", jupiterSwapRequestId: "req-1", ownerPubkey: WALLET } },
    order: { ...realBuild.order, orderPubkey: null, marketId: UP.venueMarketId },
  };

  function api(routes: Record<string, (q: URLSearchParams, body: unknown) => { status?: number; body: unknown }>) {
    const calls: { method: string; path: string; query: URLSearchParams; body: unknown }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? "GET";
      const path = url.pathname.replace("/prediction/v1", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, query: url.searchParams, body });
      const h = routes[`${method} ${path}`];
      if (!h) return new Response(JSON.stringify({ message: "no route" }), { status: 404 });
      const r = h(url.searchParams, body);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    };
    const adapter = createJupiterAdapter({}, { fetch: fetchImpl, limiter: new RateLimiter({ ratePerSec: 10_000, burst: 10_000 }), sleep: async () => {}, now: () => OPEN_MS + 60_000 });
    return { calls, adapter };
  }

  it("lists live rounds with provider=bisonfi&filter=live and nothing else", async () => {
    const { calls, adapter } = api({ "GET /events": () => ({ body: { data: [asOpen(ROUND), rounds[1]], pagination: { hasNext: false } } }) });
    const out = [];
    for await (const e of adapter.listEvents({ lane: "rounds" })) out.push(e);
    expect(calls[0]!.query.get("provider")).toBe("bisonfi");
    expect(calls[0]!.query.get("filter")).toBe("live");
    expect(out.map((e) => [e.venueEventId, e.status])).toEqual([[ROUND.eventId, "open"], [rounds[1]!.eventId, "closed"]]);
  });

  it("buys UP with isYes=true and depositMint=USDC, fills on /execute, no claim", async () => {
    const { calls, adapter } = api({
      "GET /trading-status": () => ({ body: { trading_active: true } }),
      "POST /orders": () => ({ body: forecastBuild }),
      "POST /execute": () => ({ body: { status: "Success", signature: "sig-1", error: null } }),
      "GET /history": () => ({ body: { data: [], pagination: { hasNext: false } } }),
    });
    const q = await adapter.quote({ market: UP, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET });
    expect(calls.find((c) => c.path === "/orders")!.body).toEqual({
      ownerPubkey: WALLET, marketId: UP.venueMarketId, isYes: true, isBuy: true, depositAmount: "5000000", depositMint: USDC_MINT,
    });
    const built = await adapter.buildBuy(q, WALLET);
    expect(built.venueOrderId).toBeUndefined();
    expect(built.payload).toMatchObject({ executionModel: "atomic_swap", settlement: "auto", payoutMint: USDC_MINT, depositMint: USDC_MINT });
    const sent = await adapter.submit!("signed", built);
    expect(sent.signature).toBe("sig-1");
    expect(calls.find((c) => c.path === "/execute")!.body).toEqual({ signedTransaction: "signed", context: forecastBuild.execution!.context });
    expect(await adapter.getFill(built, undefined, WALLET)).toMatchObject({ state: "pending" });
    // History has no row yet → the build's own numbers; no /orders/status polling.
    expect(await adapter.getFill(built, "sig-1", WALLET)).toEqual({ state: "filled", sharesFilled: 9_410_000n, usdFilled: 5_000_000n, signature: "sig-1" });
    expect(calls.some((c) => c.path.startsWith("/orders/status"))).toBe(false);
    expect(await adapter.buildRedeem(UP, "yes", WALLET)).toBeNull();
  });

  it("uses the history row for the swap when Jupiter has written it", async () => {
    const { adapter } = api({
      "GET /history": () => ({ body: { data: [{ id: 1, eventType: "order_filled", signature: "sig-1", timestamp: 0, marketId: UP.venueMarketId, ownerPubkey: WALLET, isBuy: true, filledContractsMicro: "9400000", totalCostUsd: "4880000", feeUsd: "120000" }] } }),
    });
    const built = { txs: [], payload: { executionModel: "atomic_swap", isBuy: true, contractsMicro: "9410000", depositAmount: "5000000" } };
    expect(await adapter.getFill(built, "sig-1", WALLET)).toEqual({ state: "filled", sharesFilled: 9_400_000n, usdFilled: 5_000_000n, signature: "sig-1" });
  });

  it("refuses 'no' on a Forecast side and buys outside 5–1,000 USDC before any request", async () => {
    const { calls, adapter } = api({});
    await expect(adapter.quote({ market: UP, outcome: "no", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({ code: "invalid", details: { reason: "forecast_side" } });
    await expect(adapter.quote({ market: UP, outcome: "yes", side: "buy", usd: 1_000_000_001n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({ code: "invalid", details: { reason: "above_max" } });
    expect(calls).toHaveLength(0);
  });

  it("reference quote without a wallet reads /markets (Forecast has no orderbook)", async () => {
    const { calls, adapter } = api({ [`GET /markets/${UP.venueMarketId}`]: () => ({ body: { ...fixture<{ body: object }>("forecast_market").body, pricing: { buyYesPriceUsd: 520000, sellYesPriceUsd: 500000 } } }) });
    const q = await adapter.quote({ market: UP, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });
    expect(calls.map((c) => c.path)).toEqual([`/markets/${UP.venueMarketId}`]);
    expect(q.fee).toBe(250_000n);
    expect(q.shares).toBe(9_130_000n); // (5 − 0.25) / 0.52
    const none = api({ [`GET /markets/${UP.venueMarketId}`]: () => ({ body: fixture<{ body: object }>("forecast_market").body }) });
    await expect(none.adapter.quote({ market: UP, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 })).rejects.toMatchObject({ code: "no_liquidity" });
  });

  it("lets Forecast programs through the static allowlist", () => {
    expect(adapter().programIds).toEqual(expect.arrayContaining([FORECAST_ISSUER_PROGRAM, TOKEN_2022_PROGRAM]));
    function adapter() {
      return createJupiterAdapter({});
    }
  });
});

describe("rate limit", () => {
  it("defaults to 1 req/s with a key, 0.5 without, JUP_RPS overrides", () => {
    expect(jupiterRps({})).toBe(0.5);
    expect(jupiterRps({ JUP_API_KEY: "k" })).toBe(1);
    expect(jupiterRps({ JUPITER_API_KEY: "k" })).toBe(1);
    expect(jupiterRps({ JUP_RPS: "3" })).toBe(3);
    expect(jupiterRps({ JUP_RPS: "nope", JUP_API_KEY: "k" })).toBe(1);
  });

  it("never exceeds the 60 s window: burst + 60 × rate ≤ 60 × rps", async () => {
    let t = 0;
    const lim = jupiterLimiter(1, () => t);
    let granted = 0;
    // Drive the bucket with a fake clock: try to take a token every 100 ms for 60 s.
    const pending: Promise<void>[] = [];
    for (let i = 0; i < 200; i++) pending.push(lim.acquire("low").then(() => void granted++));
    for (; t <= 60_000; t += 100) {
      (lim as unknown as { pump(): void }).pump();
      await Promise.resolve();
    }
    expect(granted).toBeLessThanOrEqual(60);
    expect(granted).toBeGreaterThanOrEqual(55);
  });

  it("reads an exhausted window from the budget headers", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(exhaustedWindowMs(h({ "x-ratelimit-remaining": "5", "x-ratelimit-reset": "100" }), 0)).toBeUndefined();
    expect(exhaustedWindowMs(h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" }), 40_000)).toBe(60_000);
    expect(exhaustedWindowMs(h({ "x-ratelimit-remaining": "0" }), 0)).toBe(1_000);
    expect(exhaustedWindowMs(h({}), 0)).toBeUndefined();
  });

  it("pauses the shared bucket when remaining hits 0, and honours 429 Retry-After", async () => {
    const penalties: number[] = [];
    const lim = new RateLimiter({ ratePerSec: 1000, burst: 1000 });
    const orig = lim.penalize.bind(lim);
    lim.penalize = (ms: number) => {
      penalties.push(ms);
      orig(0);
    };
    let n = 0;
    const slept: number[] = [];
    const resetAt = Math.floor(Date.now() / 1000) + 30;
    const http = createHttpClient({
      baseUrl: "https://x",
      limiter: lim,
      sleep: async (ms) => void slept.push(ms),
      fetch: async () => {
        n++;
        if (n === 1) return new Response("{}", { status: 200, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) } });
        if (n === 2) return new Response("{}", { status: 429, headers: { "retry-after": "7" } });
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    await http.get("/a");
    expect(penalties[0]).toBeGreaterThan(25_000);
    expect(await http.get("/b")).toEqual({ ok: true });
    expect(penalties[1]).toBe(7_000);
    expect(slept[0]).toBeGreaterThanOrEqual(7_000);
  });
});
