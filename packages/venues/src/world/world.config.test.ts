import { describe, expect, it } from "vitest";
import { createAdapters } from "../index.js";
import { DEFAULT_PLATFORM_FEE_SCALE, parseFeeScale, resolveWorldConfig } from "./config.js";
import { isDemoAdapter } from "./demo.js";
import { normalizeWorldEvent, quoteFromOrder, wholeUsd, worldPriceMessage } from "./normalize.js";
import { CASH_MINT, WORLD_LANDER_URL, WORLD_METADATA_URL, WORLD_ORDER_URL, WORLD_WS_URL } from "./types.js";

describe("resolveWorldConfig", () => {
  it("is disabled without a key and live with one, on the real hosts", () => {
    expect(resolveWorldConfig({}).mode).toBe("disabled");
    const live = resolveWorldConfig({ WORLD_API_KEY: "k" });
    expect(live).toMatchObject({ mode: "live", apiKey: "k", metadataUrl: WORLD_METADATA_URL, orderUrl: WORLD_ORDER_URL, wsUrl: WORLD_WS_URL, landerUrl: WORLD_LANDER_URL });
    expect(resolveWorldConfig({ WORLD_MODE: "live" })).toMatchObject({ mode: "disabled", reason: "WORLD_API_KEY is not set" });
    expect(resolveWorldConfig({ WORLD_MODE: "paper", WORLD_API_KEY: "k" }).mode).toBe("disabled");
  });

  it("live: the builder fee needs a CASH fee account, else it is off", () => {
    expect(resolveWorldConfig({ WORLD_API_KEY: "k" }).platformFeeScale).toBe(0);
    expect(resolveWorldConfig({ WORLD_API_KEY: "k", WORLD_FEE_ACCOUNT: "Fee111" })).toMatchObject({ platformFeeScale: DEFAULT_PLATFORM_FEE_SCALE, feeAccount: "Fee111" });
    expect(resolveWorldConfig({ WORLD_API_KEY: "k", WORLD_FEE_ACCOUNT: "Fee111", WORLD_PLATFORM_FEE_SCALE: "50" }).platformFeeScale).toBe(50);
  });

  it("mock: every base URL points at the mock; explicit URLs still win", () => {
    const m = resolveWorldConfig({ WORLD_MODE: "mock" });
    expect(m).toMatchObject({ mode: "mock", metadataUrl: "http://127.0.0.1:8797", orderUrl: "http://127.0.0.1:8797", landerUrl: "http://127.0.0.1:8797/lander", wsUrl: "ws://127.0.0.1:8797/api/v1/ws", rpcUrl: "http://127.0.0.1:8797/rpc" });
    expect(m.apiKey).toBeTruthy();
    expect(m.platformFeeScale).toBe(DEFAULT_PLATFORM_FEE_SCALE);
    expect(resolveWorldConfig({ WORLD_MODE: "mock", WORLD_MOCK_PORT: "9000", WORLD_METADATA_URL: "http://x" })).toMatchObject({ metadataUrl: "http://x", orderUrl: "http://127.0.0.1:9000" });
  });

  it("parses the fee scale strictly (integer 0–999)", () => {
    expect(parseFeeScale(undefined)).toBe(DEFAULT_PLATFORM_FEE_SCALE);
    expect(parseFeeScale("0")).toBe(0);
    expect(parseFeeScale("999")).toBe(999);
    expect(parseFeeScale("1000")).toBe(DEFAULT_PLATFORM_FEE_SCALE);
    expect(parseFeeScale("2.5")).toBe(DEFAULT_PLATFORM_FEE_SCALE);
  });

  it("the registry only adds World when configured, and marks the mock one demo", () => {
    expect(createAdapters({}).world).toBeUndefined();
    expect(isDemoAdapter(createAdapters({ WORLD_API_KEY: "k" }).world)).toBe(false);
    expect(isDemoAdapter(createAdapters({ WORLD_MODE: "mock" }).world)).toBe(true);
  });
});

describe("world normalisation additions", () => {
  const market = {
    ticker: "M1",
    eventTicker: "E1",
    status: "active",
    yesAsk: "0.51000000",
    yesBid: "0.49000000",
    noAsk: "0.51000000",
    noBid: "0.49000000",
    volume: 1234,
    uniqueTraders: 40,
    accounts: { [CASH_MINT]: { yesMint: "Y", noMint: "N", marketLedger: "L", isInitialized: true } },
  };

  it("maps integer volume as whole dollars (TODO(world-live)), keeps demo explicitly false", () => {
    const ev = normalizeWorldEvent({ ticker: "E1", title: "Q?", volume: 5000, volume24h: 700, uniqueTraders: 99, markets: [market] })!;
    expect(ev.volume).toBe(5_000_000_000n);
    expect(ev.volume24h).toBe(700_000_000n);
    expect(ev.markets[0]!.volume).toBe(1_234_000_000n);
    expect(ev.meta).toMatchObject({ demo: false, uniqueTraders: 99 });
    expect(wholeUsd(-1)).toBeUndefined();
    expect(wholeUsd(1.5)).toBeUndefined();
  });

  it("reports the builder fee as appFee inside fee", () => {
    const q = quoteFromOrder(
      { market: { venueMarketId: "M1", meta: {} }, outcome: "yes", side: "buy", slippageBps: 100 },
      { inputMint: CASH_MINT, inAmount: "10000000", outputMint: "Y", outAmount: "19000000", otherAmountThreshold: "18800000", minOutAmount: "18800000", executionMode: "sync", platformFee: { amount: "47500", feeBps: 47, mode: "inputMint" } },
      0,
      15_000,
    );
    expect(q.fee).toBe(47_500n);
    expect(q.appFee).toBe(47_500n);
    expect(q.payload.platformFeeBps).toBe(47);
  });

  it("parses the documented world_prices WebSocket message", () => {
    expect(worldPriceMessage({ channel: "world_prices", type: "ticker", market_ticker: "M1", yes_bid: "0.50000000", yes_ask: "0.51000002", no_bid: "0.48999999", no_ask: null }, 7)).toEqual({
      venue: "world",
      venueMarketId: "M1",
      ts: 7,
      yesPrice: 510_000n,
      yesBid: 500_000n,
      noBid: 490_000n,
    });
    expect(worldPriceMessage({ channel: "live" }, 1)).toBeNull();
  });
});
