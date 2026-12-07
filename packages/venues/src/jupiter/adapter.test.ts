import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MarketRef, PriceUpdate } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { createHttpClient, RateLimiter, VenueHttpError, type FetchLike } from "../http.js";
import { createJupiterAdapter, FORECAST_PROGRAM_IDS, JUPITER_PROGRAM_IDS, JUPUSD_MINT, USDC_MINT } from "./index.js";

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../fixtures/jupiter/${name}.json`, import.meta.url), "utf8")) as T;

const WALLET = "CdzvU3te3u5jJpcKVp769Jcwr9Dd5HNeSh8AVWWSpS5d";
const REF: MarketRef = { venueMarketId: "POLY-1339768", venueEventId: "POLY-89502", meta: { provider: "polymarket" } };

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string>;
}
type Handler = (c: Call) => { status?: number; body: unknown; headers?: Record<string, string> };

/** Fake fetch: routes on "METHOD /path" (path relative to /prediction/v1) and records every call. */
function mockApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname.replace("/prediction/v1", ""),
      query: Object.fromEntries(url.searchParams),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const handler = routes[`${call.method} ${call.path}`];
    if (!handler) return new Response(JSON.stringify({ message: `no route ${call.method} ${call.path}` }), { status: 404 });
    const r = handler(call);
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  const adapter = (env: { JUP_API_KEY?: string; JUPITER_API_KEY?: string } = {}, extra: Parameters<typeof createJupiterAdapter>[1] = {}) =>
    createJupiterAdapter(env, {
      fetch: fetchImpl,
      limiter: new RateLimiter({ ratePerSec: 10_000, burst: 10_000 }),
      sleep: async () => {},
      now: () => 1_796_584_000_000,
      ...extra,
    });
  return { calls, adapter, fetchImpl };
}

const build = fixture<Record<string, any>>("order_build_buy_usdc");
const tradingOn: Handler = () => ({ body: { trading_active: true } });

describe("jupiter adapter: static facts", () => {
  const a = createJupiterAdapter({});
  it("declares collateral, payout token, programs and regions", () => {
    expect(a.id).toBe("jupiter");
    expect(a.chain).toBe("solana");
    expect(a.collateral.mint).toBe(USDC_MINT);
    expect(a.payoutToken).toEqual({ symbol: "JupUSD", mint: JUPUSD_MINT, decimals: 6 });
    expect(a.minOrder).toBe(5_000_000n);
    expect(a.programIds).toEqual([...JUPITER_PROGRAM_IDS, ...FORECAST_PROGRAM_IDS]);
    expect(a.lanes).toEqual(["hot", "new", "rounds"]);
    expect(a.regionPolicy()[0]!.blocked).toEqual(["US", "KR", "AU"]);
  });
});

describe("jupiter adapter: catalogue", () => {
  it("paginates events, skips foreign-provider and inactive ones, and tallies active markets", async () => {
    const trending = fixture<{ data: any[] }>("events_list_trending").data;
    // Synthetic: an event whose markets carry a provider we never keep.
    const foreign = { ...trending[2], eventId: "FOREIGN-1", markets: trending[2].markets.map((m: any) => ({ ...m, provider: "kalshi" })) };
    const { calls, adapter } = mockApi({
      "GET /events": (c) =>
        c.query.start === "0"
          ? { body: { data: [trending[0], foreign], pagination: { start: 0, end: 2, hasNext: true } } }
          : { body: { data: [trending[1], { ...trending[2], isActive: false }, trending[0]], pagination: { start: 2, end: 4, hasNext: false } } },
    });
    const a = adapter({}, { pageSize: 2 });
    const events = [];
    for await (const e of a.listEvents()) events.push(e);
    expect(events.map((e) => e.venueEventId)).toEqual(["POLY-89502", "POLY-89519"]); // foreign provider, inactive and duplicate dropped
    expect(events.map((e) => e.meta.cursor)).toEqual(["1", "3"]);
    expect(calls.map((c) => c.query)).toEqual([
      { provider: "polymarket", includeMarkets: "true", start: "0", end: "2" },
      { provider: "polymarket", includeMarkets: "true", start: "2", end: "4" },
    ]);
    expect(calls[0]!.headers["user-agent"]).toBe("forefi/0.1");
    expect(calls[0]!.headers["x-api-key"]).toBeUndefined();

    // countActive reuses the tally of the pass above: no further requests.
    const before = calls.length;
    const count = await a.countActive!();
    expect(calls.length).toBe(before);
    expect(count.markets).toBe(events.reduce((n, e) => n + e.markets.filter((m) => m.status === "open").length, 0));
    expect(count.volume).toBe(events.reduce((n, e) => n + (e.volume24h ?? 0n), 0n));
  });

  it("sends the API key when configured (JUP_API_KEY, else JUPITER_API_KEY) and resumes from a cursor", async () => {
    const { calls, adapter } = mockApi({ "GET /events": () => ({ body: { data: [], pagination: { hasNext: false } } }) });
    for await (const _ of adapter({ JUP_API_KEY: "jup_new" }).listEvents({ cursor: "150" })) void _;
    expect(calls[0]!.headers["x-api-key"]).toBe("jup_new");
    expect(calls[0]!.query.start).toBe("150");
    for await (const _ of adapter({ JUPITER_API_KEY: "jup_old" }).listEvents()) void _;
    expect(calls[1]!.headers["x-api-key"]).toBe("jup_old");
  });

  it("serves the hot and new lanes with small pages and never asks for another provider", async () => {
    const trending = fixture<{ data: any[] }>("events_list_trending").data;
    const { calls, adapter } = mockApi({
      "GET /events": (c) => ({ body: { data: c.query.start === "0" ? [trending[0]] : [], pagination: { hasNext: c.query.start === "0" } } }),
    });
    const a = adapter();
    const hot = [];
    for await (const e of a.listEvents({ lane: "hot" })) hot.push(e);
    expect(hot.map((e) => e.venueEventId)).toEqual(["POLY-89502"]);
    expect(calls[0]!.query).toEqual({ provider: "polymarket", includeMarkets: "true", start: "0", end: "25", sortBy: "volume", sortDirection: "desc" });
    expect(calls[1]!.query.start).toBe("25");
    for await (const _ of a.listEvents({ lane: "new" })) void _;
    expect(calls[2]!.query).toMatchObject({ provider: "polymarket", filter: "new", start: "0", end: "25" });
    expect(calls.every((c) => c.query.provider === "polymarket")).toBe(true);
  });

  it("getEvent returns null for unknown ids and for events with no market we keep", async () => {
    const poly = fixture<any>("event_multi_market");
    const { adapter } = mockApi({
      "GET /events/NOPE": () => ({ status: 404, body: "404 Not Found" }),
      "GET /events/FOREIGN-1": () => ({ body: { ...poly, eventId: "FOREIGN-1", markets: poly.markets.map((m: any) => ({ ...m, provider: "kalshi" })) } }),
      "GET /events/POLY-89502": () => ({ body: fixture("event_multi_market") }),
    });
    const a = adapter();
    expect(await a.getEvent("NOPE")).toBeNull();
    expect(await a.getEvent("FOREIGN-1")).toBeNull();
    expect((await a.getEvent("POLY-89502"))!.markets).toHaveLength(6);
  });

  it("reads history from /forecast and depth from /orderbook", async () => {
    const { calls, adapter } = mockApi({
      "GET /forecast": () => ({ body: fixture("price_history_forecast") }),
      "GET /orderbook/POLY-1339768": () => ({ body: fixture("orderbook") }),
    });
    const a = adapter();
    const pts = await a.getPriceHistory(REF, "1D");
    expect(pts).toHaveLength(60);
    expect(calls[0]!.query).toEqual({ marketId: "POLY-1339768" });
    const liq = await a.getLiquidity(REF, "yes", "buy");
    expect(liq.kind).toBe("orderbook");
    if (liq.kind === "orderbook") expect(liq.levels[0]).toEqual({ price: 517_000n, shares: 675_860_000n });
  });

  it("streams prices by polling, one call per event, emitting only changes", async () => {
    const ev = fixture<any>("event_multi_market");
    let n = 0;
    const { calls, adapter } = mockApi({
      "GET /events/POLY-89502": () => {
        n++;
        if (n === 2 || n === 3) return { status: 500, body: "boom" }; // a failed poll (and its one retry) must not end the stream
        const markets = ev.markets.map((m: any, i: number) => (i === 0 && n >= 4 ? { ...m, pricing: { ...m.pricing, buyYesPriceUsd: 530000 } } : m));
        return { body: { ...ev, markets } };
      },
      "GET /markets/POLY-999": () => ({ body: { ...fixture<any>("market"), marketId: "POLY-999" } }),
    });
    const ctl = new AbortController();
    const refs: MarketRef[] = [
      { venueMarketId: "POLY-1339768", venueEventId: "POLY-89502", meta: {} },
      { venueMarketId: "POLY-701503", meta: { eventId: "POLY-89502" } },
      { venueMarketId: "POLY-999", meta: {} },
    ];
    const got: PriceUpdate[] = [];
    for await (const u of adapter().streamPrices(refs, ctl.signal)) {
      got.push(u);
      if (got.length === 4) ctl.abort();
    }
    expect(got.slice(0, 3).map((u) => u.venueMarketId).sort()).toEqual(["POLY-1339768", "POLY-701503", "POLY-999"]);
    expect(got[3]).toMatchObject({ venueMarketId: "POLY-1339768", yesPrice: 530_000n, yesBid: 515_000n });
    expect(calls.filter((c) => c.path === "/events/POLY-89502").length).toBe(4);
  });
});

describe("jupiter adapter: quote and build", () => {
  it("throws min_size for buys under $5 before any request", async () => {
    const { calls, adapter } = mockApi({});
    const a = adapter();
    for (const wallet of [undefined, WALLET]) {
      await expect(a.quote({ market: REF, outcome: "yes", side: "buy", usd: 4_990_000n, slippageBps: 100, wallet })).rejects.toMatchObject({
        name: "VenueError",
        code: "min_size",
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses markets of a provider we do not trade", async () => {
    const { adapter } = mockApi({});
    const ref = { venueMarketId: "X-29", meta: { provider: "kalshi" } };
    await expect(adapter().quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("quotes a buy from a POST /orders build when a wallet is given", async () => {
    const { calls, adapter } = mockApi({ "GET /trading-status": tradingOn, "POST /orders": () => ({ body: build }) });
    const q = await adapter().quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET });
    expect(calls[1]!.body).toEqual({
      ownerPubkey: WALLET,
      marketId: "POLY-1339768",
      isYes: true,
      isBuy: true,
      depositAmount: "5000000",
      depositMint: USDC_MINT,
    });
    expect(q).toMatchObject({ venue: "jupiter", side: "buy", usd: 5_000_000n, shares: 9_410_000n, fee: 120_799n, limit: 9_315_900n });
    expect(q.payload.indicative).toBe(false);
    expect(q.expiresAt).toBe(1_796_584_030_000);
  });

  it("gives an indicative orderbook quote without a wallet", async () => {
    const { calls, adapter } = mockApi({ "GET /orderbook/POLY-1339768": () => ({ body: fixture("orderbook") }) });
    const q = await adapter().quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });
    expect(calls.map((c) => c.path)).toEqual(["/orderbook/POLY-1339768"]);
    expect(q.payload).toMatchObject({ indicative: true, feeEstimated: true });
    // All-in: estimated fee off first → fewer shares than the fee-free 9.67.
    expect(q.fee).toBe(250_000n);
    expect(q.shares).toBe(9_180_000n);
  });

  it("surfaces venue errors as typed errors", async () => {
    const errors = fixture<Record<string, { http: number; body: unknown }>>("errors");
    const { adapter } = mockApi({ "GET /trading-status": tradingOn, "POST /orders": () => ({ status: 400, body: errors.order_small!.body }) });
    await expect(adapter().quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({ code: "min_size" });
    const paused = mockApi({ "GET /trading-status": () => ({ body: { trading_active: false } }) });
    await expect(paused.adapter().quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({
      code: "unavailable",
      details: { reason: "trading_paused" },
    });
  });

  it("buildBuy rebuilds, checks slippage and returns the unsigned tx untouched", async () => {
    const { adapter } = mockApi({ "GET /trading-status": tradingOn, "POST /orders": () => ({ body: build }) });
    const a = adapter();
    const q = await a.quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET });
    const built = await a.buildBuy(q, WALLET);
    expect(built.venueOrderId).toBe("FiGS9uUWF65fK6XfGLCHXFPs3SJJaN2RH8xPjcFnvsAa");
    expect(built.txs).toHaveLength(1);
    expect(built.txs[0]).toMatchObject({ base64: build.transaction, submitVia: "venue", label: "Buy" });
    expect([...built.txs[0]!.programs!].sort()).toEqual([...JUPITER_PROGRAM_IDS].sort());
    expect(built.payload).toMatchObject({
      kind: "order",
      isBuy: true,
      orderPubkey: "FiGS9uUWF65fK6XfGLCHXFPs3SJJaN2RH8xPjcFnvsAa",
      positionPubkey: "Auiqqo15JTAJG4UhJofFx54krsUjPJaSPFV2gMgW5eNH",
      executionContext: { type: "create_order" },
      lastValidBlockHeight: 456303323,
      depositAmount: "5000000",
    });
    expect(() => JSON.stringify(built)).not.toThrow();

    // Same build for a different wallet: the fee payer does not match → refused.
    await expect(a.buildBuy(q, "89W37R8YooYfcqqqcP7wwPPtpkRQ65G5dtohTwyXhWzu")).rejects.toMatchObject({ code: "invalid" });
  });

  it("buildBuy fails with price_moved when the rebuild gives fewer shares than the limit", async () => {
    let n = 0;
    const worse = { ...build, order: { ...build.order, contractsMicro: "9000000", maxBuyPriceUsd: "540000" } };
    const { adapter } = mockApi({ "GET /trading-status": tradingOn, "POST /orders": () => ({ body: n++ === 0 ? build : worse }) });
    const a = adapter();
    const q = await a.quote({ market: REF, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: WALLET });
    await expect(a.buildBuy(q, WALLET)).rejects.toMatchObject({ code: "unavailable", details: { reason: "price_moved", shares: "9000000", limit: "9315900" } });
  });

  const position = { ...fixture<{ data: any[] }>("positions").data[0], ownerPubkey: WALLET };
  const POS = position.pubkey as string;
  const SELL_REF: MarketRef = { venueMarketId: position.marketId, meta: {} };
  const sellBuild = (contractsMicro: string) => ({
    ...build,
    order: { ...build.order, isBuy: false, marketId: position.marketId, positionPubkey: POS, contractsMicro, maxBuyPriceUsd: null, minSellPriceUsd: "247500", estimatedTotalFeeUsd: "300000" },
  });

  it("sells the whole position with DELETE /positions/{pubkey}", async () => {
    const { calls, adapter } = mockApi({
      "GET /positions": () => ({ body: { data: [position], pagination: { hasNext: false } } }),
      [`GET /positions/${POS}`]: () => ({ body: position }),
      [`DELETE /positions/${POS}`]: () => ({ body: sellBuild("44500000") }),
    });
    const a = adapter();
    const q = await a.quote({ market: SELL_REF, outcome: "yes", side: "sell", shares: 44_500_000n, slippageBps: 100, wallet: WALLET });
    expect(calls[0]!.query).toMatchObject({ ownerPubkey: WALLET, marketId: position.marketId, isYes: "true" });
    expect(calls[1]).toMatchObject({ method: "DELETE", body: { ownerPubkey: WALLET } });
    // 44.5 × 0.33 − 0.30 fee
    expect(q).toMatchObject({ side: "sell", shares: 44_500_000n, usd: 14_385_000n, fee: 300_000n });
    expect(q.payload).toMatchObject({ mode: "close", positionPubkey: POS });

    const built = await a.buildSell(q, WALLET);
    expect(built.txs[0]).toMatchObject({ label: "Sell", submitVia: "venue" });
    expect(built.payload).toMatchObject({ kind: "order", isBuy: false, mode: "close", expectedUsd: "14385000" });
    expect(calls.at(-1)!.method).toBe("DELETE");
  });

  it("sells part of a position with POST /orders isBuy=false", async () => {
    const { calls, adapter } = mockApi({
      "GET /positions": () => ({ body: { data: [position], pagination: { hasNext: false } } }),
      "POST /orders": () => ({ body: sellBuild("10000000") }),
    });
    const a = adapter();
    const q = await a.quote({ market: SELL_REF, outcome: "yes", side: "sell", shares: 10_004_999n, slippageBps: 100, wallet: WALLET });
    expect(calls[1]!.body).toEqual({ ownerPubkey: WALLET, positionPubkey: POS, isBuy: false, contractsMicro: "10000000" }); // floored to 0.01
    expect(q.payload.mode).toBe("partial");
    expect(q.usd).toBe(3_000_000n);
    await expect(a.quote({ market: SELL_REF, outcome: "yes", side: "sell", shares: 50_000_000n, slippageBps: 100, wallet: WALLET })).rejects.toMatchObject({
      code: "invalid",
      details: { reason: "insufficient_shares" },
    });
  });

  it("buildSell fails with price_moved when the bid dropped", async () => {
    const { adapter } = mockApi({
      "GET /positions": () => ({ body: { data: [position], pagination: { hasNext: false } } }),
      [`GET /positions/${POS}`]: () => ({ body: { ...position, sellPriceUsd: "300000" } }),
      [`DELETE /positions/${POS}`]: () => ({ body: sellBuild("44500000") }),
    });
    const a = adapter();
    const q = await a.quote({ market: SELL_REF, outcome: "yes", side: "sell", shares: 44_500_000n, slippageBps: 100, wallet: WALLET });
    await expect(a.buildSell(q, WALLET)).rejects.toMatchObject({ code: "unavailable", details: { reason: "price_moved" } });
  });
});

describe("jupiter adapter: redeem, submit, fill", () => {
  const position = { ...fixture<{ data: any[] }>("positions").data[0], ownerPubkey: WALLET };
  const POS = position.pubkey as string;
  const REF2: MarketRef = { venueMarketId: position.marketId, meta: {} };

  it("buildRedeem returns null unless the position is claimable", async () => {
    const { calls, adapter } = mockApi({ "GET /positions": () => ({ body: { data: [position], pagination: { hasNext: false } } }) });
    expect(await adapter().buildRedeem(REF2, "yes", WALLET)).toBeNull();
    expect(calls).toHaveLength(1);
    const none = mockApi({ "GET /positions": () => ({ body: { data: [], pagination: { hasNext: false } } }) });
    expect(await none.adapter().buildRedeem(REF2, "yes", WALLET)).toBeNull();
  });

  it("buildRedeem builds a claim that is sent through RPC, never /execute", async () => {
    const claimable = { ...position, claimable: true, claimed: false };
    const { calls, adapter } = mockApi({
      "GET /positions": () => ({ body: { data: [claimable], pagination: { hasNext: false } } }),
      [`POST /positions/${POS}/claim`]: () => ({ body: { transaction: build.transaction, txMeta: build.txMeta, position: { contractsMicro: "44500000", payoutAmountUsd: "44500000" } } }),
    });
    const a = adapter();
    const built = (await a.buildRedeem(REF2, "yes", WALLET))!;
    expect(calls[1]!.body).toEqual({ ownerPubkey: WALLET });
    expect(built.txs[0]).toMatchObject({ submitVia: "rpc", label: "Collect winnings" });
    expect(built.venueOrderId).toBeUndefined();
    expect(built.payload).toMatchObject({ kind: "claim", payoutAmountUsd: "44500000", payoutMint: JUPUSD_MINT });
    await expect(a.submit!("AA==", built)).rejects.toMatchObject({ code: "invalid" });
  });

  it("buildRedeem treats 'not settled yet' and 'no claim required' as nothing to do", async () => {
    const claimable = { ...position, claimable: true, claimed: false };
    const pos = () => ({ body: { data: [claimable], pagination: { hasNext: false } } });
    const early = mockApi({ "GET /positions": pos, [`POST /positions/${POS}/claim`]: () => ({ status: 400, body: { message: "Market not settled yet", code: "claim_failed" } }) });
    expect(await early.adapter().buildRedeem(REF2, "yes", WALLET)).toBeNull();
    const auto = mockApi({ "GET /positions": pos, [`POST /positions/${POS}/claim`]: () => ({ body: { message: "No claim required" } }) });
    expect(await auto.adapter().buildRedeem(REF2, "yes", WALLET)).toBeNull();
  });

  const built = {
    txs: [],
    venueOrderId: "4exvQEVwMUyX7sPCaeMcAPFhjqdU5cArJkRnkgdNNbEZ",
    payload: { kind: "order", positionPubkey: "AH8s3EwAhyBgDFRcH4yM5NH6a59qUwvcZ17KQ95VrWLH", executionContext: { type: "create_order" } },
  };

  it("submit posts the signed tx with the execution context", async () => {
    const { calls, adapter } = mockApi({ "POST /execute": () => ({ body: { status: "Success", signature: "5ig", error: null } }) });
    const res = await adapter().submit!("c2lnbmVk", built);
    expect(calls[0]!.body).toEqual({ signedTransaction: "c2lnbmVk", context: { type: "create_order" } });
    expect(res).toEqual({ signature: "5ig", venueOrderId: built.venueOrderId });
  });

  it("submit turns failures into typed errors", async () => {
    const errors = fixture<Record<string, { http: number; body: unknown }>>("errors");
    const failed = mockApi({ "POST /execute": () => ({ body: { status: "Failed", signature: null, error: "Blockhash not found" } }) });
    await expect(failed.adapter().submit!("x", built)).rejects.toMatchObject({ code: "unavailable", details: { reason: "execute_failed" } });
    const bogus = mockApi({ "POST /execute": () => ({ status: 400, body: errors.execute_bogus!.body }) });
    await expect(bogus.adapter().submit!("AA==", built)).rejects.toMatchObject({ code: "invalid", details: { venueCode: "execute_failed" } });
  });

  it("getFill: pending while the order is unknown, then filled with amounts from history", async () => {
    let known = false;
    const { calls, adapter } = mockApi({
      [`GET /orders/status/${built.venueOrderId}`]: () =>
        known
          ? { body: { orderPubkey: built.venueOrderId, status: "filled", latestEventType: "order_closed", latestSignature: "closeSig" } }
          : { status: 404, body: { message: "no order history found" } },
      "GET /history": () => ({ body: fixture("history") }),
    });
    const a = adapter();
    expect(await a.getFill(built, "userSig", WALLET)).toEqual({ state: "pending", sharesFilled: 0n, usdFilled: 0n, signature: "userSig" });
    expect(calls).toHaveLength(1);
    known = true;
    const f = await a.getFill(built, "userSig", WALLET);
    expect(f).toMatchObject({ state: "filled", sharesFilled: 44_500_000n, usdFilled: 20_519_840n });
    expect(calls.at(-1)!.query).toMatchObject({ ownerPubkey: WALLET, positionPubkey: built.payload.positionPubkey });
  });

  it("getFill: failed order (real status fixture)", async () => {
    const status = fixture<any>("order_status_failed");
    const { adapter } = mockApi({
      [`GET /orders/status/${status.orderPubkey}`]: () => ({ body: status }),
      "GET /history": () => ({ body: { data: [], pagination: { hasNext: false } } }),
    });
    const f = await adapter().getFill({ txs: [], venueOrderId: status.orderPubkey, payload: { kind: "order" } }, undefined, WALLET);
    expect(f).toMatchObject({ state: "failed", error: "order_failed", signature: status.latestSignature });
  });
});

describe("jupiter adapter: wallets and feed", () => {
  it("lists positions page by page", async () => {
    const page = fixture<any>("positions");
    const { calls, adapter } = mockApi({
      "GET /positions": (c) => (c.query.start === "0" ? { body: page } : { body: { data: [], pagination: { hasNext: false } } }),
    });
    const ps = await adapter().getPositions("89W37R8YooYfcqqqcP7wwPPtpkRQ65G5dtohTwyXhWzu");
    expect(ps).toHaveLength(3);
    expect(calls).toHaveLength(2);
    expect(ps[2]).toMatchObject({ venueMarketId: "POLY-7539023", shares: 79_450_000n, avgPrice: 237_482n });
  });

  it("lists the global feed and a wallet's fills", async () => {
    const { calls, adapter } = mockApi({ "GET /trades": () => ({ body: fixture("trades") }), "GET /history": () => ({ body: { ...fixture<any>("history"), pagination: { hasNext: false } } }) });
    const a = adapter();
    const feed = await a.listPublicTrades!({ limit: 3 });
    expect(feed).toHaveLength(3);
    expect(feed[0]!.ref).toBe("order-5273399");
    expect(await a.listPublicTrades!({ since: 1796583900000 })).toHaveLength(1);

    const mine = await a.listPublicTrades!({ wallet: "89W37R8YooYfcqqqcP7wwPPtpkRQ65G5dtohTwyXhWzu" });
    expect(mine.map((t) => t.side)).toEqual(["buy", "sell"]);
    expect(calls.at(-1)!.query).toMatchObject({ ownerPubkey: "89W37R8YooYfcqqqcP7wwPPtpkRQ65G5dtohTwyXhWzu", start: "0", end: "100" });
  });
});

describe("jupiter adapter: sports events", () => {
  const sports = fixture<any>("event_sports_multi_type");

  it("lists one event per market type and reads each back by its suffixed id", async () => {
    const { calls, adapter } = mockApi({
      "GET /events": () => ({ body: { data: [sports], pagination: { start: 0, end: 1, hasNext: false } } }),
      "GET /events/POLY-1512992": () => ({ body: sports }),
    });
    const a = adapter();
    const events = [];
    for await (const e of a.listEvents()) events.push(e);
    expect(events.map((e) => e.venueEventId)).toEqual([
      "POLY-1512992",
      "POLY-1512992:tennis_set_totals",
      "POLY-1512992:tennis_match_totals",
      "POLY-1512992:tennis_game_handicap",
      "POLY-1512992:handicap",
    ]);
    // 12 open markets (the 4 handicap ones are closed); the event volume is counted once
    expect(await a.countActive!()).toEqual({ markets: 12, volume: 3_354_000_000n });

    const sub = await a.getEvent("POLY-1512992:tennis_match_totals");
    expect(calls.at(-1)!.path).toBe("/events/POLY-1512992");
    expect(sub!.venueEventId).toBe("POLY-1512992:tennis_match_totals");
    expect(sub!.markets).toHaveLength(6);
    expect((await a.getEvent("POLY-1512992"))!.markets).toHaveLength(2);
    expect(await a.getEvent("POLY-1512992:spreads")).toBeNull(); // this match has no spread markets
  });

  it("polls prices of a sub-event through the Jupiter event id", async () => {
    const { calls, adapter } = mockApi({ "GET /events/POLY-1512992": () => ({ body: sports }) });
    const ctl = new AbortController();
    const refs: MarketRef[] = ["POLY-7616761-0", "POLY-7616765-0"].map((id) => ({ venueMarketId: id, venueEventId: "POLY-1512992:tennis_match_totals", meta: {} }));
    const got: PriceUpdate[] = [];
    for await (const u of adapter().streamPrices(refs, ctl.signal)) {
      got.push(u);
      if (got.length === 2) ctl.abort();
    }
    expect(got.map((u) => u.venueMarketId).sort()).toEqual(["POLY-7616761-0", "POLY-7616765-0"]);
    expect(calls.every((c) => c.path === "/events/POLY-1512992")).toBe(true);
  });
});

describe("jupiter adapter: leaderboard", () => {
  const boards: Record<string, string> = { weekly: "leaderboards_weekly", monthly: "leaderboards_monthly", all_time: "leaderboards_all_time" };
  const api = () => mockApi({ "GET /leaderboards": (c) => ({ body: fixture(boards[c.query.period!]!) }) });

  it("maps week/season/all onto weekly/monthly/all_time with integer money", async () => {
    const { calls, adapter } = api();
    const a = adapter();
    const week = await a.listTopWallets!({ period: "week", limit: 5 });
    expect(calls[0]!.query).toEqual({ period: "weekly", metric: "pnl", limit: "5" });
    expect(week).toHaveLength(5);
    expect(week[1]).toEqual({
      wallet: "HVxUwxuEfCwh8G1qxFCVBE6pjua9f4vsvGrzETE6PqBo",
      pnl: 6_645_431_365n,
      volume: 52_556_061_274n,
      wins: 6,
      losses: 4,
      rank: 2,
    });
    expect(week.map((w) => w.rank)).toEqual([1, 2, 3, 4, 5]);
    // a payout claimed this week for an older position: PnL without volume
    expect(week[0]).toMatchObject({ pnl: 8_245_679_209n, volume: 0n, wins: 1, losses: 0 });

    const season = await a.listTopWallets!({ period: "season", limit: 2 });
    expect(calls[1]!.query.period).toBe("monthly");
    expect(season.map((w) => w.rank)).toEqual([1, 2]);
    expect(season[0]!.wallet).toBe("HVxUwxuEfCwh8G1qxFCVBE6pjua9f4vsvGrzETE6PqBo");

    const all = await a.listTopWallets!({ period: "all" });
    expect(calls[2]!.query).toMatchObject({ period: "all_time", limit: "30" });
    expect(all[0]).toMatchObject({ wallet: "ArmhM8HaamfqKGWQn2nT9qrT1QD5RGUEdPKqHZi3ft6Z", pnl: 201_665_862_280n, volume: 313_927_064_940n });
    for (const w of [...week, ...season, ...all]) {
      expect(typeof w.pnl).toBe("bigint");
      expect(typeof w.volume).toBe("bigint");
    }
  });

  it("has no daily board: day is empty without a request, and limit is capped at 100", async () => {
    const { calls, adapter } = api();
    const a = adapter();
    expect(await a.listTopWallets!({ period: "day" })).toEqual([]);
    expect(calls).toHaveLength(0);
    await a.listTopWallets!({ period: "week", limit: 500 });
    expect(calls[0]!.query.limit).toBe("100");
  });

  it("skips malformed and duplicate rows", async () => {
    const rows = fixture<{ data: any[] }>("leaderboards_weekly").data;
    const { adapter } = mockApi({
      "GET /leaderboards": () => ({ body: { data: [rows[0], { ...rows[1], realizedPnlUsd: "12.5" }, rows[0], { realizedPnlUsd: "1" }, rows[2]] } }),
    });
    const got = await adapter().listTopWallets!({ period: "week" });
    expect(got.map((w) => [w.wallet, w.rank])).toEqual([[rows[0].ownerPubkey, 1], [rows[2].ownerPubkey, 2]]);
  });
});

describe("http layer", () => {
  const ok = (body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status: 200, headers });

  it("retries 429 and 5xx with backoff, honouring Retry-After", async () => {
    const waits: number[] = [];
    let n = 0;
    const http = createHttpClient({
      baseUrl: "https://example.test/api/",
      fetch: async () => {
        n++;
        if (n === 1) return new Response("{}", { status: 429, headers: { "retry-after": "2" } });
        if (n === 2) return new Response("oops", { status: 503 });
        return ok({ fine: true });
      },
      sleep: async (ms) => void waits.push(ms),
    });
    expect(await http.get("/x", { query: { a: 1, skip: undefined } })).toEqual({ fine: true });
    expect(n).toBe(3);
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    expect(waits[1]).toBeGreaterThan(0);
  });

  it("does not retry 4xx and exposes status + body", async () => {
    let n = 0;
    const http = createHttpClient({ baseUrl: "https://example.test", fetch: async () => (n++, new Response(JSON.stringify({ code: "nope" }), { status: 400 })), sleep: async () => {} });
    const err = await http.post("/y", { a: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(VenueHttpError);
    expect(err).toMatchObject({ status: 400, body: { code: "nope" }, method: "POST", url: "https://example.test/y" });
    expect(n).toBe(1);
  });

  it("gives up after the configured retries and wraps network errors", async () => {
    let n = 0;
    const http = createHttpClient({ baseUrl: "https://example.test", retries: 2, sleep: async () => {}, fetch: async () => { n++; throw new TypeError("fetch failed"); } });
    const err = (await http.get("/z").catch((e) => e)) as VenueHttpError;
    expect(err).toBeInstanceOf(VenueHttpError);
    expect(err.status).toBe(0);
    expect(n).toBe(3);
  });

  it("times out a hanging request", async () => {
    const http = createHttpClient({
      baseUrl: "https://example.test",
      retries: 0,
      timeoutMs: 20,
      fetch: (_u, init) => new Promise((_res, rej) => init!.signal!.addEventListener("abort", () => rej(new Error("aborted")))),
    });
    const err = (await http.get("/slow").catch((e) => e)) as VenueHttpError;
    expect(err).toBeInstanceOf(VenueHttpError);
    expect(err.status).toBe(0);
  });

  it("rate limiter spaces requests and serves high priority first", async () => {
    let t = 0;
    const limiter = new RateLimiter({ ratePerSec: 100, burst: 1 });
    const order: string[] = [];
    const started = Date.now();
    await limiter.acquire(); // takes the only token
    const jobs = [
      limiter.acquire("low").then(() => order.push("low1")),
      limiter.acquire("low").then(() => order.push("low2")),
      limiter.acquire("high").then(() => order.push("high")),
    ];
    await Promise.all(jobs);
    t = Date.now() - started;
    expect(order).toEqual(["high", "low1", "low2"]);
    expect(t).toBeGreaterThanOrEqual(25); // 3 tokens at 100/s
  });

  it("rate limiter waiters can be aborted", async () => {
    const limiter = new RateLimiter({ ratePerSec: 0.01, burst: 1 });
    await limiter.acquire();
    const ctl = new AbortController();
    const p = limiter.acquire("low", ctl.signal);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("VenueError carries code and details", () => {
    const e = new VenueError("jupiter", "min_size", "Minimum order is $5", { minMicros: "5000000" });
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ name: "VenueError", venue: "jupiter", code: "min_size", details: { minMicros: "5000000" } });
  });
});
