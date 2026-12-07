/**
 * World unit tests. No World API response has ever been captured (no key),
 * so API inputs here are hand-written from the documented shapes in
 * docs/venues/world.md. The only real data is the on-chain buy transaction
 * fixture, used for the fill reader.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MarketRef, PriceUpdate } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { RateLimiter, VenueHttpError, type FetchLike } from "../http.js";
import { CASH_MINT, createWorldAdapter, USDC_MINT, WORLD_BLOCKED_REGIONS, WORLD_PROGRAM, WORLD_ROUTER_PROGRAM, type WorldEvent, type WorldMarket } from "./index.js";
import {
  fillFromTransaction,
  mapWorldError,
  normalizeWorldEvent,
  percentageHistoryToPoints,
  probToMicros,
  quoteFromOrder,
  renderRules,
  tokenDelta,
  worldLiquidity,
  worldMarketStatus,
  worldPosition,
  worldTrade,
} from "./normalize.js";

const YES_MINT = "YesMint11111111111111111111111111111111111";
const NO_MINT = "NoMint111111111111111111111111111111111111";
const WALLET = "JCFtu3et4DK14xvUA5ngn2HGGVpBgrKeCpbEEXFa7Z9q";

const market = (over: Partial<WorldMarket> = {}): WorldMarket => ({
  ticker: "WXFIFAWCM26-ARG-FRA-ARG",
  eventTicker: "WXFIFAWCM26-ARG-FRA",
  marketType: "binary",
  title: "Argentina vs France",
  yesSubTitle: "Argentina",
  status: "active",
  result: "",
  openTime: 1796000000,
  closeTime: 1796600000,
  yesBid: "0.50000000",
  yesAsk: "0.51000002",
  noBid: "0.48",
  noAsk: "0.5",
  rulesPrimary: { template: "Resolves YES if {team} wins before {deadline}.", tokens: { team: { type: "string", value: "Argentina" }, deadline: { type: "timestamp", value: 1796600000 } } },
  accounts: { [CASH_MINT]: { marketLedger: "Ledger1", yesMint: YES_MINT, noMint: NO_MINT, isInitialized: true, redemptionStatus: "closed" } },
  ...over,
});

const event = (markets: WorldMarket[]): WorldEvent => ({
  ticker: "WXFIFAWCM26-ARG-FRA",
  seriesTicker: "WXFIFAWCM26",
  title: "Argentina vs France",
  category: "sports",
  tags: ["soccer"],
  strikeDate: 1796600000,
  imageUrl: "https://example.test/img.png",
  settlementSources: [{ name: "Chainlink", url: "https://chain.link" }],
  mutuallyExclusive: true,
  markets,
});

describe("world normalisation (documented shapes)", () => {
  it("parses probabilities as fixed-point", () => {
    expect(probToMicros("0.51000002")).toBe(510_000n);
    expect(probToMicros("0.5")).toBe(500_000n);
    expect(probToMicros(0.515)).toBe(515_000n);
    expect(probToMicros("1")).toBe(1_000_000n);
    expect(probToMicros("0")).toBeUndefined();
    expect(probToMicros("1.2")).toBeUndefined();
    expect(probToMicros(null)).toBeUndefined();
    expect(probToMicros("abc")).toBeUndefined();
  });

  it("normalises a multi-market event", () => {
    const ev = normalizeWorldEvent(event([market(), market({ ticker: "WXFIFAWCM26-ARG-FRA-FRA", yesSubTitle: "France", status: "inactive", yesAsk: null, yesBid: null })]))!;
    expect(ev).toMatchObject({ venue: "world", venueEventId: "WXFIFAWCM26-ARG-FRA", category: "sports", status: "open", isMulti: true, closeTime: "2026-12-06T23:33:20.000Z" });
    expect(ev.resolutionSource).toBe("Chainlink — https://chain.link");
    expect(ev.markets.map((m) => m.title)).toEqual(["Argentina", "France"]);
    const m = ev.markets[0]!;
    expect(m).toMatchObject({ venueMarketId: "WXFIFAWCM26-ARG-FRA-ARG", status: "open", yesPrice: 510_000n, yesBid: 500_000n, noPrice: 500_000n, noBid: 480_000n });
    expect(m.resolutionRules).toBe("Resolves YES if Argentina wins before 2026-12-06T23:33:20.000Z.");
    expect(m.meta).toMatchObject({ yesMint: YES_MINT, noMint: NO_MINT, settlementMint: CASH_MINT, eventTicker: "WXFIFAWCM26-ARG-FRA", worldStatus: "active" });
    expect(ev.markets[1]!.yesPrice).toBeUndefined();
    expect(ev.volume).toBeUndefined(); // unit unverified → never mapped
    expect(() => JSON.stringify([ev.meta, ...ev.markets.map((x) => x.meta)])).not.toThrow();
  });

  it("normalises a single Yes/No event and events without markets", () => {
    const ev = normalizeWorldEvent(event([market({ title: "Will BTC be up at 15:00?" })]))!;
    expect(ev.isMulti).toBe(false);
    expect(ev.markets[0]!.title).toBe("Will BTC be up at 15:00?");
    expect(ev.rules).toContain("Argentina");
    expect(normalizeWorldEvent(event([]))).toBeNull();
    expect(normalizeWorldEvent({ ticker: "X" })).toBeNull();
  });

  it("maps the market lifecycle", () => {
    expect(worldMarketStatus({ status: "initialized" })).toBe("closed");
    expect(worldMarketStatus({ status: "active" })).toBe("open");
    expect(worldMarketStatus({ status: "inactive" })).toBe("open");
    expect(worldMarketStatus({ status: "determined", result: "yes" })).toBe("closed");
    expect(worldMarketStatus({ status: "finalized", result: "no" })).toBe("resolved");
    expect(worldMarketStatus({ status: "finalized", result: "scalar" })).toBe("cancelled");
    const resolved = normalizeWorldEvent(event([market({ status: "finalized", result: "yes" })]))!;
    expect(resolved.status).toBe("resolved");
    expect(resolved.markets[0]!.result).toBe("yes");
  });

  it("renders templated rules in every accepted token shape", () => {
    expect(renderRules({ template: "{a} beats {b}", tokens: { a: "X", b: { type: "string", value: "Y" } } })).toBe("X beats Y");
    expect(renderRules({ template: "by {t}", tokens: [{ key: "t", type: "timestamp", value: 0 }, { key: "t", type: "timestamp", value: 1796600000 }] })).toBe("by 2026-12-06T23:33:20.000Z");
    expect(renderRules({ template: "keeps {unknown}", tokens: {} })).toBe("keeps {unknown}");
    expect(renderRules("plain text")).toBe("plain text");
    expect(renderRules(null)).toBeUndefined();
  });

  it("exposes top of book only", () => {
    const book = { yes: { bid: 0.5, ask: 0.51, bidQty: 120, askQty: 80.5 }, no: null };
    expect(worldLiquidity(book, "yes", "buy")).toEqual({ kind: "orderbook", levels: [{ price: 510_000n, shares: 80_500_000n }] });
    expect(worldLiquidity(book, "yes", "sell")).toEqual({ kind: "orderbook", levels: [{ price: 500_000n, shares: 120_000_000n }] });
    expect(worldLiquidity(book, "no", "buy")).toEqual({ kind: "rfq" });
  });

  it("converts percentage history (documented: {points: [{ts, percentage in [0,1]}]})", () => {
    expect(
      percentageHistoryToPoints({
        yesMint: "Y",
        noMint: "N",
        points: [{ ts: 1796600000, percentage: 0.525 }, { ts: 1796590000, percentage: "0.4825" }, { ts: 1, percentage: 1.5 }, { percentage: 0.1 }],
      }),
    ).toEqual([
      { ts: 1796590000000, yesPrice: 482_500n },
      { ts: 1796600000000, yesPrice: 525_000n },
    ]);
    // a bare array of points is accepted too
    expect(percentageHistoryToPoints([{ ts: 10, percentage: 0.01 }])).toEqual([{ ts: 10_000, yesPrice: 10_000n }]);
    expect(percentageHistoryToPoints(null)).toEqual([]);
  });

  it("maps positions and trades", () => {
    expect(worldPosition({ marketTicker: "T", outcome: "no", size: "2500000", avgEntryPrice: "0.42", outcomeMint: NO_MINT })).toMatchObject({
      venueMarketId: "T",
      outcome: "no",
      shares: 2_500_000n,
      avgPrice: 420_000n,
    });
    expect(worldPosition({ marketTicker: "T", outcome: "yes", size: "0" })).toBeNull();

    const base = { kind: "swap", signature: "sig", eventIndex: 2, blockTimestamp: 1796584063, marketTicker: "T", side: "yes", signers: [WALLET] };
    expect(worldTrade({ ...base, inputMint: CASH_MINT, inputAmount: "25010359", outputMint: YES_MINT, outputAmount: "31706223" })).toEqual({
      venue: "world",
      venueMarketId: "T",
      wallet: WALLET,
      outcome: "yes",
      side: "buy",
      usd: 25_010_359n,
      price: 788_815n,
      ts: 1796584063000,
      ref: "sig:2",
    });
    expect(worldTrade({ ...base, inputMint: YES_MINT, inputAmount: "10000000", outputMint: USDC_MINT, outputAmount: "6000000" })).toMatchObject({ side: "sell", usd: 6_000_000n, price: 600_000n });
    expect(worldTrade({ ...base, kind: "redeem", inputMint: YES_MINT, outputMint: CASH_MINT })).toBeNull();
    expect(worldTrade({ ...base, side: "buy", inputMint: CASH_MINT, inputAmount: "1", outputMint: YES_MINT, outputAmount: "1" })).toBeNull();
  });
});

describe("world quote mapping", () => {
  const ref: MarketRef = { venueMarketId: "T", meta: { yesMint: YES_MINT, noMint: NO_MINT } };
  const order = { inputMint: USDC_MINT, inAmount: "25000000", outputMint: YES_MINT, outAmount: "31700000", otherAmountThreshold: "31383000", minOutAmount: "31383000", executionMode: "sync" };

  it("maps an exact-in buy", () => {
    const q = quoteFromOrder({ market: ref, outcome: "yes", side: "buy", usd: 25_000_000n, slippageBps: 100 }, order, 1_000, 15_000);
    expect(q).toMatchObject({ venue: "world", side: "buy", usd: 25_000_000n, shares: 31_700_000n, limit: 31_383_000n, fee: 0n, avgPrice: 788_644n, expiresAt: 16_000 });
    expect(q.payload).toMatchObject({ inputMint: USDC_MINT, outputMint: YES_MINT, minOutAmount: "31383000", slippageBps: 100 });
    expect(() => JSON.stringify(q.payload)).not.toThrow();
  });

  it("maps an exact-in sell and the platform fee", () => {
    const q = quoteFromOrder(
      { market: ref, outcome: "yes", side: "sell", shares: 10_000_000n, slippageBps: 50 },
      { inputMint: YES_MINT, inAmount: "10000000", outputMint: USDC_MINT, outAmount: "6000000", otherAmountThreshold: "5970000", minOutAmount: "5970000", platformFee: { amount: "12000", feeBps: 20 } },
      0,
      1,
    );
    expect(q).toMatchObject({ side: "sell", usd: 6_000_000n, shares: 10_000_000n, limit: 5_970_000n, fee: 12_000n, avgPrice: 600_000n });
  });

  it("refuses async execution and zero amounts", () => {
    const req = { market: ref, outcome: "yes" as const, side: "buy" as const, usd: 1n, slippageBps: 0 };
    expect(() => quoteFromOrder(req, { ...order, executionMode: "async" }, 0, 1)).toThrowError(/execution mode/);
    expect(() => quoteFromOrder(req, { ...order, outAmount: "0" }, 0, 1)).toThrowError(VenueError);
  });

  it("maps documented error codes", () => {
    const http = (status: number, body: unknown) => mapWorldError(new VenueHttpError("GET", "u", status, body)) as VenueError;
    expect(http(400, { code: "route_not_found", msg: "no route" })).toMatchObject({ code: "no_liquidity", details: { reason: "route_not_found" } });
    expect(http(400, { code: "price_impact_too_high", msg: "x" }).code).toBe("no_liquidity");
    expect(http(400, { code: "leg_price_at_limit", msg: "x" }).code).toBe("no_liquidity");
    expect(http(400, { code: "zero_out_amount", msg: "x" }).code).toBe("min_size");
    expect(http(400, { code: "invalid_fee_account", msg: "x" }).code).toBe("invalid");
    expect(http(503, { code: "amm_map_lagging", msg: "x" }).code).toBe("unavailable");
    expect(http(504, { code: "request_timed_out", msg: "x" }).code).toBe("unavailable");
    expect(http(403, null)).toMatchObject({ code: "unavailable", details: { reason: "auth" } }); // what every host returns without a key
    expect(http(429, null)).toMatchObject({ code: "unavailable", details: { reason: "rate_limited" } });
  });
});

describe("world fill from a real on-chain buy (fixture)", () => {
  const tx = JSON.parse(readFileSync(new URL("../../fixtures/world/solana-rpc.getTransaction.buy-outcome-v1.json", import.meta.url), "utf8")).response.result;
  const OUTCOME = "Efow1KwTTbYtVMMB6hTFFXiwKJZqetKXtmtXHXndgQmV";

  it("reads what the wallet paid and received", () => {
    expect(tokenDelta(tx, WALLET, CASH_MINT)).toBe(-25_010_359n);
    expect(tokenDelta(tx, WALLET, OUTCOME)).toBe(31_706_223n);
    const f = fillFromTransaction(tx, { wallet: WALLET, side: "buy", inputMint: CASH_MINT, outputMint: OUTCOME }, "sig");
    expect(f).toEqual({ state: "filled", usdFilled: 25_010_359n, sharesFilled: 31_706_223n, signature: "sig" });
  });

  it("reports failed and not-yet-available transactions", () => {
    expect(fillFromTransaction({ meta: { err: { InstructionError: [0, "Custom"] } } }, { wallet: WALLET, side: "buy", inputMint: CASH_MINT, outputMint: OUTCOME })).toMatchObject({ state: "failed" });
    expect(fillFromTransaction({ meta: null }, { wallet: WALLET, side: "buy", inputMint: CASH_MINT, outputMint: OUTCOME }).state).toBe("pending");
  });
});

describe("world adapter (mocked HTTP)", () => {
  interface Call {
    host: string;
    method: string;
    path: string;
    query: Record<string, string>;
    body: any;
    headers: Record<string, string>;
  }
  type Handler = (c: Call) => { status?: number; body: unknown };

  function mock(routes: Record<string, Handler>, env: { WORLD_API_KEY?: string; SOLANA_RPC_URL?: string } = { WORLD_API_KEY: "wk_test", SOLANA_RPC_URL: "https://rpc.example.test" }) {
    const calls: Call[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const call: Call = { host: url.host, method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: (init?.headers ?? {}) as Record<string, string> };
      calls.push(call);
      const key = body?.method ? `RPC ${url.host} ${body.method}` : `${call.method} ${url.host}${url.pathname}`;
      const h = routes[key];
      if (!h) return new Response("", { status: 404 });
      const r = h(call);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    };
    const adapter = createWorldAdapter(env, { fetch: fetchImpl, limiter: new RateLimiter({ ratePerSec: 10_000, burst: 10_000 }), sleep: async () => {}, now: () => 1_796_584_000_000 });
    return { calls, adapter };
  }

  const ref: MarketRef = { venueMarketId: "T", venueEventId: "EV", meta: { yesMint: YES_MINT, noMint: NO_MINT, eventTicker: "EV" } };
  const quoteBody = { inputMint: USDC_MINT, inAmount: "25000000", outputMint: YES_MINT, outAmount: "31700000", otherAmountThreshold: "31383000", minOutAmount: "31383000", slippageBps: 100, executionMode: "sync", transactionVersion: "v0" };

  it("declares static facts and the documented blocked jurisdictions", () => {
    const { adapter } = mock({});
    expect(adapter.id).toBe("world");
    expect(adapter.collateral.mint).toBe(USDC_MINT);
    expect(adapter.payoutToken.mint).toBe(CASH_MINT);
    expect(adapter.programIds).toEqual(expect.arrayContaining([WORLD_PROGRAM, WORLD_ROUTER_PROGRAM]));
    const blocked = adapter.regionPolicy()[0]!.blocked;
    expect(blocked).toHaveLength(35);
    expect(new Set(blocked).size).toBe(35);
    expect(blocked).toEqual(WORLD_BLOCKED_REGIONS);
    for (const c of ["US", "GB", "SG", "TW", "TH", "JP", "DE", "FR", "AU", "KP", "RU", "UM"]) expect(blocked).toContain(c);
    expect(blocked).not.toContain("VN");
    expect(blocked.every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
  });

  it("refuses to call anything without an API key", async () => {
    const { calls, adapter } = mock({}, {});
    await expect(adapter.getEvent("EV")).rejects.toMatchObject({ code: "unavailable", details: { reason: "auth" } });
    await expect(adapter.submit!("AA==", { txs: [] })).rejects.toMatchObject({ code: "unavailable" });
    expect(calls).toHaveLength(0);
  });

  it("pages events until the cursor is null and sends the key", async () => {
    const { calls, adapter } = mock({
      "GET api.world.xyz/api/v1/events": (c) =>
        c.query.cursor === undefined ? { body: { events: [event([market()])], cursor: 100 } } : { body: { events: [{ ...event([market()]), ticker: "EV2" }, { ticker: "EMPTY" }], cursor: null } },
    });
    const got = [];
    for await (const e of adapter.listEvents()) got.push(e);
    expect(got.map((e) => e.venueEventId)).toEqual(["WXFIFAWCM26-ARG-FRA", "EV2"]);
    expect(got.map((e) => e.meta.cursor)).toEqual([null, "100"]);
    expect(calls[0]!.query).toEqual({ withNestedMarkets: "true", status: "active", limit: "100" });
    expect(calls[1]!.query.cursor).toBe("100");
    expect(calls[0]!.headers["x-api-key"]).toBe("wk_test");
    expect(calls[0]!.headers["user-agent"]).toBe("forefi/0.1");
  });

  it("getEvent maps 404 to null; countActive pages markets", async () => {
    const { adapter } = mock({
      "GET api.world.xyz/api/v1/event/EV": () => ({ body: event([market()]) }),
      "GET api.world.xyz/api/v1/markets": (c) => (c.query.cursor ? { body: { markets: [market()], cursor: null } } : { body: { markets: [market(), market()], cursor: 2 } }),
    });
    expect((await adapter.getEvent("EV"))!.markets).toHaveLength(1);
    expect(await adapter.getEvent("NOPE")).toBeNull();
    expect(await adapter.countActive!()).toEqual({ markets: 3 });
  });

  it("quotes without a wallet (no transaction requested)", async () => {
    const { calls, adapter } = mock({ "GET quote-api.world.xyz/order": () => ({ body: quoteBody }) });
    const q = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 25_000_000n, slippageBps: 100, wallet: WALLET });
    expect(calls[0]!.query).toEqual({ inputMint: USDC_MINT, outputMint: YES_MINT, amount: "25000000", slippageBps: "100" });
    expect(q).toMatchObject({ usd: 25_000_000n, shares: 31_700_000n, limit: 31_383_000n });

    const sell = mock({ "GET quote-api.world.xyz/order": () => ({ body: { ...quoteBody, inputMint: NO_MINT, outputMint: USDC_MINT, inAmount: "5000000", outAmount: "2400000", minOutAmount: "2376000", otherAmountThreshold: "2376000" } }) });
    const sq = await sell.adapter.quote({ market: ref, outcome: "no", side: "sell", shares: 5_000_000n, slippageBps: 100 });
    expect(sell.calls[0]!.query).toMatchObject({ inputMint: NO_MINT, outputMint: USDC_MINT, amount: "5000000" });
    expect(sq).toMatchObject({ side: "sell", usd: 2_400_000n, shares: 5_000_000n, limit: 2_376_000n });
  });

  it("rejects quotes for markets without mints and maps route_not_found", async () => {
    const { adapter } = mock({ "GET quote-api.world.xyz/order": () => ({ status: 400, body: { code: "route_not_found", msg: "no route" } }) });
    await expect(adapter.quote({ market: { venueMarketId: "T", meta: {} }, outcome: "yes", side: "buy", usd: 1_000_000n, slippageBps: 0 })).rejects.toMatchObject({ code: "invalid", details: { reason: "missing_mint" } });
    await expect(adapter.quote({ market: ref, outcome: "yes", side: "sell", shares: 1_000_000n, slippageBps: 0 })).rejects.toMatchObject({ code: "no_liquidity" });
    await expect(adapter.quote({ market: ref, outcome: "yes", side: "buy", slippageBps: 0 })).rejects.toMatchObject({ code: "invalid" });
  });

  it("builds with the wallet, then submits to Lander and confirms over RPC", async () => {
    const real = JSON.parse(readFileSync(new URL("../../fixtures/world/solana-rpc.getTransaction.buy-outcome-v1.json", import.meta.url), "utf8")).response.result;
    const OUTCOME = "Efow1KwTTbYtVMMB6hTFFXiwKJZqetKXtmtXHXndgQmV";
    const realRef: MarketRef = { venueMarketId: "T", meta: { yesMint: OUTCOME, noMint: NO_MINT } };
    let status: unknown = null;
    let height = 100;
    const { calls, adapter } = mock({
      "GET quote-api.world.xyz/order": (c) => ({
        body: { ...quoteBody, outputMint: OUTCOME, ...(c.query.userPublicKey ? { transaction: "dHg=", lastValidBlockHeight: 500 } : {}) },
      }),
      "RPC lander.world.xyz sendTransaction": () => ({ body: { jsonrpc: "2.0", id: 1, result: "5igLander" } }),
      "RPC rpc.example.test getSignatureStatuses": () => ({ body: { result: { value: [status] } } }),
      "RPC rpc.example.test getBlockHeight": () => ({ body: { result: height } }),
      "RPC rpc.example.test getTransaction": () => ({ body: { result: real } }),
    });
    const q = await adapter.quote({ market: realRef, outcome: "yes", side: "buy", usd: 25_000_000n, slippageBps: 100 });
    const built = await adapter.buildBuy(q, WALLET);
    expect(calls[1]!.query).toMatchObject({ userPublicKey: WALLET, dynamicComputeUnitLimit: "true", transactionVersion: "v0", amount: "25000000", slippageBps: "100" });
    expect(built.venueOrderId).toBeUndefined();
    expect(built.txs[0]).toMatchObject({ base64: "dHg=", submitVia: "venue", label: "Buy" });
    expect(built.txs[0]!.programs).toEqual(adapter.programIds); // unparseable tx → static list
    expect(built.payload).toMatchObject({ kind: "swap", side: "buy", inputMint: USDC_MINT, outputMint: OUTCOME, lastValidBlockHeight: 500 });

    expect(await adapter.submit!("c2lnbmVk", built)).toEqual({ signature: "5igLander" });
    const sent = calls.at(-1)!;
    expect(sent.host).toBe("lander.world.xyz");
    expect(sent.headers["x-api-key"]).toBe("wk_test");
    expect(sent.body).toMatchObject({ method: "sendTransaction", params: ["c2lnbmVk", { encoding: "base64", skipPreflight: true }] });

    // not seen yet, blockhash still valid → pending
    expect((await adapter.getFill(built, "5igLander", WALLET)).state).toBe("pending");
    // the World key must never be sent to the plain RPC
    expect(calls.filter((c) => c.host === "rpc.example.test").every((c) => c.headers["x-api-key"] === undefined)).toBe(true);
    // not seen and past lastValidBlockHeight → failed/expired
    height = 501;
    expect(await adapter.getFill(built, "5igLander", WALLET)).toMatchObject({ state: "failed", error: "expired" });
    // on-chain error
    status = { err: { InstructionError: [2, { Custom: 6001 }] }, confirmationStatus: "confirmed" };
    expect((await adapter.getFill(built, "5igLander", WALLET)).state).toBe("failed");
    // processed only → still pending
    status = { err: null, confirmationStatus: "processed" };
    expect((await adapter.getFill(built, "5igLander", WALLET)).state).toBe("pending");
    // confirmed → amounts from the transaction's token balances (payload says USDC in; the real tx paid CASH → falls back for usd)
    status = { err: null, confirmationStatus: "confirmed" };
    const fill = await adapter.getFill(built, "5igLander", WALLET);
    expect(fill).toMatchObject({ state: "filled", sharesFilled: 31_706_223n, usdFilled: 25_000_000n, signature: "5igLander" });
    expect(calls.at(-1)!.body.params[1]).toMatchObject({ maxSupportedTransactionVersion: 1 });
    // no signature → nothing to look up
    expect((await adapter.getFill(built, undefined, WALLET)).state).toBe("pending");
  });

  it("build fails with price_moved when the fresh minimum is below the accepted limit", async () => {
    const { adapter } = mock({
      "GET quote-api.world.xyz/order": (c) => ({ body: c.query.userPublicKey ? { ...quoteBody, outAmount: "30000000", minOutAmount: "29700000", otherAmountThreshold: "29700000", transaction: "dHg=" } : quoteBody }),
    });
    const q = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 25_000_000n, slippageBps: 100 });
    await expect(adapter.buildBuy(q, WALLET)).rejects.toMatchObject({ code: "unavailable", details: { reason: "price_moved" } });
    await expect(adapter.buildSell(q, WALLET)).rejects.toMatchObject({ code: "invalid" });
  });

  it("Lander JSON-RPC errors become typed errors; redeem is automatic", async () => {
    const { adapter } = mock({ "RPC lander.world.xyz sendTransaction": () => ({ body: { error: { code: -32002, message: "simulation failed" } } }) });
    await expect(adapter.submit!("x", { txs: [] })).rejects.toMatchObject({ code: "unavailable", details: { reason: "rpc_error" } });
    expect(await adapter.buildRedeem(ref, "yes", WALLET)).toBeNull();
  });

  it("reads liquidity, history, positions and wallet trades", async () => {
    const { calls, adapter } = mock({
      "GET api.world.xyz/api/v1/market/T/orderbook": () => ({ body: { yes: { bid: 0.5, ask: 0.52, bidQty: 10, askQty: 20 }, no: null } }),
      "GET api.world.xyz/api/v1/market/T/percentage-history": () => ({ body: { yesMint: "Y", noMint: "N", points: [{ ts: 1796580000, percentage: 0.51 }] } }),
      "GET api.world.xyz/api/v1/positions": () => ({ body: { positions: [{ marketTicker: "T", outcome: "yes", size: "31706223", avgEntryPrice: "0.7888" }] } }),
      "GET api.world.xyz/api/v1/trades": () => ({
        body: { trades: [{ kind: "swap", signature: "s", eventIndex: 0, blockTimestamp: 1796584063, marketTicker: "T", side: "yes", inputMint: CASH_MINT, inputAmount: "25010359", outputMint: YES_MINT, outputAmount: "31706223" }], cursor: null },
      }),
    });
    expect(await adapter.getLiquidity(ref, "yes", "buy")).toEqual({ kind: "orderbook", levels: [{ price: 520_000n, shares: 20_000_000n }] });
    expect(await adapter.getPriceHistory(ref, "1D")).toEqual([{ ts: 1796580000000, yesPrice: 510_000n }]);
    expect(calls[1]!.query).toEqual({ startTs: "1796497600", endTs: "1796584000", resolution: "300" });
    expect(await adapter.getPositions(WALLET)).toMatchObject([{ venueMarketId: "T", shares: 31_706_223n, avgPrice: 788_800n }]);
    expect(await adapter.listPublicTrades!({})).toEqual([]);
    const trades = await adapter.listPublicTrades!({ wallet: WALLET, limit: 10 });
    expect(trades).toMatchObject([{ wallet: WALLET, side: "buy", usd: 25_010_359n }]);
    expect(calls.at(-1)!.query).toEqual({ wallet: WALLET, limit: "10" });
  });

  it("streams prices by polling one call per event", async () => {
    let n = 0;
    const { calls, adapter } = mock({
      "GET api.world.xyz/api/v1/markets": () => {
        n++;
        return { body: { markets: [market({ ticker: "A", yesAsk: n > 1 ? "0.6" : "0.51" }), market({ ticker: "B" }), market({ ticker: "C" })], cursor: null } };
      },
    });
    const ctl = new AbortController();
    const refs: MarketRef[] = [
      { venueMarketId: "A", venueEventId: "EV", meta: {} },
      { venueMarketId: "B", meta: { eventTicker: "EV" } },
    ];
    const got: PriceUpdate[] = [];
    for await (const u of adapter.streamPrices(refs, ctl.signal)) {
      got.push(u);
      if (got.length === 3) ctl.abort();
    }
    expect(got.map((u) => [u.venueMarketId, u.yesPrice])).toEqual([["A", 510_000n], ["B", 510_000n], ["A", 600_000n]]);
    expect(calls.every((c) => c.query.eventTicker === "EV")).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
