import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { QuoteRequest } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { VenueHttpError } from "../http.js";
import {
  assertMinOrder,
  bookLevels,
  forecastToPoints,
  indicativeQuote,
  mapCategory,
  mapFill,
  mapJupiterError,
  baseEventId,
  marketRefEventId,
  normalizeEvent,
  normalizeEvents,
  sportsTypeLabel,
  positionToVenue,
  quoteFromBuyBuild,
  quoteFromSellBuild,
  tradeFromFeed,
  tradeFromHistory,
} from "./normalize.js";
import { inspectTransaction } from "./tx.js";
import { JUPITER_PROGRAM_IDS, JUPUSD_MINT, USDC_MINT, type JupEvent, type JupHistoryEvent, type JupOrderBuild, type JupOrderStatus } from "./types.js";
import { decimalToMicros, intField, numberToMicros, unixToIso } from "./units.js";

export const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../fixtures/jupiter/${name}.json`, import.meta.url), "utf8")) as T;

const REF = { venueMarketId: "POLY-1339768", venueEventId: "POLY-89502", meta: { provider: "polymarket" } };
const buyReq = (usd: bigint, slippageBps = 100): QuoteRequest => ({ market: REF, outcome: "yes", side: "buy", usd, slippageBps });

describe("units", () => {
  it("parses decimal strings without floats", () => {
    expect(decimalToMicros("0.5160")).toBe(516_000n);
    expect(decimalToMicros("12")).toBe(12_000_000n);
    expect(decimalToMicros(".5")).toBe(500_000n);
    expect(decimalToMicros("-1.25")).toBe(-1_250_000n);
    expect(decimalToMicros("0.51000002")).toBe(510_000n);
    expect(decimalToMicros("0.0000005")).toBe(1n);
    expect(decimalToMicros("0.0000015", 6, "floor")).toBe(1n);
    expect(decimalToMicros("0.0000011", 6, "ceil")).toBe(2n);
    expect(decimalToMicros("52.70", 4)).toBe(527_000n);
  });
  it("rejects anything that is not a plain decimal", () => {
    for (const bad of ["", ".", "1e6", "abc", "1,000", "NaN", "0x10"]) expect(() => decimalToMicros(bad)).toThrow();
    expect(() => numberToMicros(Number.NaN)).toThrow();
    expect(() => intField("1.5")).toThrow();
    expect(() => intField(1.5)).toThrow();
  });
  it("converts JSON numbers through toFixed", () => {
    expect(numberToMicros(197.27)).toBe(197_270_000n);
    expect(numberToMicros(0.1 + 0.2)).toBe(300_000n);
    expect(numberToMicros(52.7, 4)).toBe(527_000n);
    expect(intField("112937583000000")).toBe(112_937_583_000_000n);
    expect(intField(null)).toBeUndefined();
    expect(unixToIso("1764011593.705")).toBe("2025-11-24T19:13:13.000Z");
  });
});

describe("event normalisation", () => {
  it("normalises the trending list", () => {
    const page = fixture<{ data: JupEvent[] }>("events_list_trending");
    const events = page.data.map(normalizeEvent);
    expect(events).toHaveLength(3);
    for (const e of events) {
      expect(e).not.toBeNull();
      expect(e!.venue).toBe("jupiter");
      expect(e!.category).toBe("crypto");
      expect(e!.status).toBe("open");
      expect(e!.markets.length).toBeGreaterThan(0);
      expect(e!.meta.payoutMint).toBe(JUPUSD_MINT);
      // meta must survive JSON (it is stored in Postgres): no bigint inside.
      expect(() => JSON.stringify(e!.meta)).not.toThrow();
      for (const m of e!.markets) expect(() => JSON.stringify(m.meta)).not.toThrow();
    }
    const first = events[0]!;
    expect(first.venueEventId).toBe("POLY-89502");
    expect(first.title).toBe("What price will Bitcoin hit in 2026?");
    expect(first.volume).toBe(112_937_583_000_000n);
    expect(first.volume24h).toBe(5_224_888_000_000n);
    expect(first.closeTime).toBe("2027-01-01T05:00:00Z");
    expect(first.imageUrl).toContain("BTC");
  });

  it("normalises a multi-outcome event into one market per answer", () => {
    const ev = normalizeEvent(fixture<JupEvent>("event_multi_market"))!;
    expect(ev.isMulti).toBe(true);
    expect(ev.markets).toHaveLength(6);
    expect(ev.markets.map((m) => m.title)).toEqual(["↓ 40,000", "↓ 35,000", "↓ 30,000", "↓ 25,000", "↓ 20,000", "↓ 15,000"]);
    const m = ev.markets[0]!;
    expect(m.venueMarketId).toBe("POLY-1339768");
    expect(m.status).toBe("open");
    expect(m.yesPrice).toBe(519_000n);
    expect(m.yesBid).toBe(515_000n);
    expect(m.noPrice).toBe(485_000n);
    expect(m.noBid).toBe(481_000n);
    expect(m.closeTime).toBe("2027-01-01T05:00:00.000Z");
    expect(m.resolutionRules).toContain("Binance");
    expect(m.volume).toBeUndefined(); // unit of pricing.volume is unverified
    expect(m.meta).toMatchObject({ provider: "polymarket", eventId: "POLY-89502", payoutMint: JUPUSD_MINT, depositMint: USDC_MINT, minUsdMicros: "5000000" });
    expect(Array.isArray(m.meta.clobTokenIds)).toBe(true);
  });

  it("uses the event title for a single Yes/No market and the option label for team markets", () => {
    const base = fixture<JupEvent>("event_multi_market");
    const single = normalizeEvent({ ...base, markets: [{ ...base.markets![0]!, title: "Yes" }] })!;
    expect(single.isMulti).toBe(false);
    expect(single.markets[0]!.title).toBe("What price will Bitcoin hit in 2026?");
    expect(single.rules).toContain("Binance");

    const team = normalizeEvent({
      ...base,
      category: "sports",
      markets: [
        { marketId: "POLY-7543613-0", provider: "polymarket", title: "Over", status: "open", isTeamMarket: true, marketOptions: [{ label: "O 0.5", buyYes: true }] },
        { marketId: "POLY-7543613-1", provider: "polymarket", title: "Under", status: "closed", result: "no", isTeamMarket: true, marketOptions: [{ label: "U 0.5", buyYes: true }], pricing: { buyYesPriceUsd: 0, sellYesPriceUsd: 0 } },
      ],
    })!;
    expect(team.category).toBe("sports");
    expect(team.markets.map((m) => m.title)).toEqual(["O 0.5", "U 0.5"]);
    expect(team.markets[1]!.status).toBe("resolved");
    expect(team.markets[1]!.result).toBe("no");
    expect(team.markets[1]!.yesPrice).toBeUndefined(); // 0 = no price
  });

  it("keeps only Polymarket and Forecast markets: any other provider is dropped", () => {
    const poly = fixture<JupEvent>("event_multi_market");
    // Synthetic: two Polymarket markets relabelled with a provider we must never index.
    const foreign = poly.markets!.slice(0, 2).map((m, i) => ({ ...m, marketId: `X-${i}`, provider: "kalshi" }));
    const ev = normalizeEvent({ ...poly, markets: [...poly.markets!, ...foreign] })!;
    expect(ev.markets).toHaveLength(6);
    expect(ev.markets.every((m) => m.meta.provider === "polymarket")).toBe(true);
    expect(ev.meta.skippedMarkets).toBe(2);
    expect(ev.provider).toBe("polymarket");
    expect(normalizeEvents({ ...poly, markets: foreign })).toEqual([]);
  });

  it("maps Jupiter categories onto ours", () => {
    expect(mapCategory("crypto")).toBe("crypto");
    expect(mapCategory("esports")).toBe("sports");
    expect(mapCategory("economics")).toBe("economy");
    expect(mapCategory("finance")).toBe("economy");
    expect(mapCategory("mentions")).toBe("culture");
    expect(mapCategory("Climate & Science")).toBe("weather");
    expect(mapCategory("tech")).toBe("other");
    expect(mapCategory(null)).toBe("other");
  });
});

describe("orderbook and history", () => {
  const book = fixture<Record<string, never>>("orderbook");

  it("turns the bid-only book into executable levels", () => {
    const buyYes = bookLevels(book, "yes", "buy");
    const sellYes = bookLevels(book, "yes", "sell");
    // Best YES ask = 1 − best NO bid (0.483) = 0.517 = buyYesPriceUsd in market.json.
    expect(buyYes[0]).toEqual({ price: 517_000n, shares: 675_860_000n });
    expect(buyYes[1]).toEqual({ price: 518_000n, shares: 110_030_000n });
    // Best YES bid 0.516 = sellYesPriceUsd.
    expect(sellYes[0]).toEqual({ price: 516_000n, shares: 100_000_000n });
    expect(sellYes[1]).toEqual({ price: 515_000n, shares: 139_540_000n });
    for (let i = 1; i < buyYes.length; i++) expect(buyYes[i]!.price >= buyYes[i - 1]!.price).toBe(true);
    for (let i = 1; i < sellYes.length; i++) expect(sellYes[i]!.price <= sellYes[i - 1]!.price).toBe(true);
    expect(bookLevels(book, "no", "sell")[0]!.price).toBe(483_000n);
    expect(bookLevels(book, "no", "buy")[0]!.price).toBe(484_000n);
  });

  it("builds an indicative quote from depth, flagged as such", () => {
    const q = indicativeQuote(buyReq(5_000_000n), bookLevels(book, "yes", "buy"), 1_000, 30_000);
    // All-in: the estimated 5% fee ($0.25) comes off first, then floor(4.75 / 0.517) to 0.01 share.
    expect(q.fee).toBe(250_000n);
    expect(q.shares).toBe(9_180_000n);
    expect(q.usd).toBe(5_000_000n);
    expect(q.limit).toBe(9_088_200n);
    expect(q.expiresAt).toBe(31_000);
    expect(q.payload).toMatchObject({ indicative: true, feeIncluded: true, feeEstimated: true, feeBps: "500" });
    // Never more shares than the real build gave for the same $5 (9.41, order_build_buy_usdc.json).
    expect(q.shares <= 9_410_000n).toBe(true);

    const sell = indicativeQuote({ market: REF, outcome: "yes", side: "sell", shares: 150_000_000n, slippageBps: 0 }, bookLevels(book, "yes", "sell"), 0, 1);
    // gross 100 × 0.516 + 50 × 0.515 = 77.35; fee ceil-to-cent(5%) = 3.87; net 73.48
    expect(sell.fee).toBe(3_870_000n);
    expect(sell.usd).toBe(73_480_000n);
    expect(sell.avgPrice).toBe(489_866n);
    expect(sell.limit).toBe(73_480_000n);
  });

  it("walks several levels and reports missing depth", () => {
    const levels = [
      { price: 500_000n, shares: 10_000_000n },
      { price: 600_000n, shares: 10_000_000n },
    ];
    const q = indicativeQuote(buyReq(8_000_000n), levels, 0, 1);
    expect(q.shares).toBe(14_330_000n); // $0.40 fee, then 10 @ 0.50 + 4.33 @ 0.60
    expect(() => indicativeQuote(buyReq(12_000_000n), levels, 0, 1)).toThrowError(/depth/);
    expect(() => indicativeQuote(buyReq(5_000_000n), [], 0, 1)).toThrowError(VenueError);
  });

  it("converts forecast points and cuts the range client-side", () => {
    const pts = fixture<{ forecast_history: { numerical_forecast: number; end_period_ts: number }[] }>("price_history_forecast").forecast_history;
    const lastTs = pts[pts.length - 1]!.end_period_ts * 1000;
    const all = forecastToPoints(pts, "ALL", lastTs);
    expect(all).toHaveLength(60);
    expect(all[0]).toEqual({ ts: 1796564415000, yesPrice: 524_000n });
    expect(all[1]!.yesPrice).toBe(537_500n);
    expect(all[all.length - 1]).toEqual({ ts: lastTs, yesPrice: 527_000n });
    const hour = forecastToPoints(pts, "1H", lastTs);
    expect(hour.length).toBeGreaterThan(0);
    expect(hour.length).toBeLessThan(60);
    expect(hour.every((p) => p.ts >= lastTs - 3_600_000)).toBe(true);
  });
});

describe("quote math from an order build", () => {
  const build = fixture<JupOrderBuild>("order_build_buy_usdc");

  it("reads shares and fee from the API's own estimate", () => {
    const q = quoteFromBuyBuild(buyReq(5_000_000n), build, 1_000, 30_000);
    expect(q.usd).toBe(5_000_000n);
    expect(q.shares).toBe(9_410_000n);
    expect(q.fee).toBe(120_799n);
    expect(q.avgPrice).toBe(531_350n); // all-in: ceil(5 / 9.41)
    expect(q.limit).toBe(9_315_900n); // 1% slippage on shares
    expect(q.expiresAt).toBe(31_000);
    expect(q.payload).toMatchObject({
      kind: "buy",
      indicative: false,
      marketId: "POLY-1339768",
      isYes: true,
      depositAmount: "5000000",
      contractsMicro: "9410000",
      maxBuyPriceUsd: "517000",
      estimatedTotalFeeUsd: "120799",
      payoutMint: JUPUSD_MINT,
    });
    expect(() => JSON.stringify(q.payload)).not.toThrow();
  });

  it("rejects buys under $5 with a typed error", () => {
    expect(() => assertMinOrder(4_999_999n)).toThrowError(VenueError);
    try {
      quoteFromBuyBuild(buyReq(1_000_000n), build, 0, 1);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(VenueError);
      expect((e as VenueError).code).toBe("min_size");
    }
    expect(() => assertMinOrder(5_000_000n)).not.toThrow();
  });

  it("derives sell proceeds from the position's sell price minus the estimated fee", () => {
    const sellBuild: JupOrderBuild = {
      transaction: "",
      order: { orderPubkey: "o", positionPubkey: "p", isBuy: false, isYes: true, contractsMicro: "50010000", minSellPriceUsd: "750000", estimatedTotalFeeUsd: "1014940" },
    };
    const q = quoteFromSellBuild(
      { market: REF, outcome: "yes", side: "sell", shares: 50_010_000n, slippageBps: 200 },
      sellBuild,
      { positionPubkey: "p", sellPriceUsd: 990_000n, mode: "close" },
      0,
      1,
    );
    // Same numbers as the real sell fill in history.json: gross 49.5099, fee 1.01494, net 48.49496.
    expect(q.usd).toBe(48_494_960n);
    expect(q.fee).toBe(1_014_940n);
    expect(q.shares).toBe(50_010_000n);
    expect(q.limit).toBe(47_525_060n);
    expect(q.payload).toMatchObject({ mode: "close", positionPubkey: "p", onChainMinUsd: "36492560" });
  });

  it("reads the top-level programs and signers from the built transaction", () => {
    const tx = inspectTransaction(build.transaction)!;
    expect(tx.version).toBe(0);
    expect(tx.numRequiredSignatures).toBe(2);
    expect(tx.signers[0]).toBe("CdzvU3te3u5jJpcKVp769Jcwr9Dd5HNeSh8AVWWSpS5d"); // user = fee payer
    expect(tx.signers[1]).toBe("AJooF3xRkSx1PUC5Y9dNZHy9LMHcx5xKhPxj4iW4jepf"); // Jupiter co-signer
    expect(tx.signed).toEqual([false, true]); // co-signature already present, user slot empty
    expect(tx.recentBlockhash).toBe(build.txMeta!.blockhash);
    expect([...tx.programs].sort()).toEqual([...JUPITER_PROGRAM_IDS].sort());
    expect(inspectTransaction("AA==")).toBeUndefined();
    expect(inspectTransaction("not base64 at all")).toBeUndefined();
  });
});

describe("fill status mapping", () => {
  const history = fixture<{ data: JupHistoryEvent[] }>("history").data;
  const BUY = "4exvQEVwMUyX7sPCaeMcAPFhjqdU5cArJkRnkgdNNbEZ";
  const SELL = "GeX7KavHtEMkDiKd875Qtfxh4oVihUQLPcsUVe6eDUwe";
  const st = (orderPubkey: string, status: string, latestEventType = "order_closed"): JupOrderStatus => ({ orderPubkey, status, latestEventType, latestSignature: "sig" });

  it("maps a failed order (real status fixture)", () => {
    const status = fixture<JupOrderStatus>("order_status_failed");
    const f = mapFill(status, history, status.orderPubkey);
    expect(f).toMatchObject({ state: "failed", sharesFilled: 0n, usdFilled: 0n, error: "order_failed" });
    expect(f.signature).toBe(status.latestSignature);
  });

  it("maps a filled buy: cost + fee leave the balance", () => {
    const f = mapFill(st(BUY, "filled"), history, BUY);
    expect(f.state).toBe("filled");
    expect(f.sharesFilled).toBe(44_500_000n); // 44.52 requested, 44.5 filled
    expect(f.usdFilled).toBe(19_580_000n + 939_840n);
    expect(f.signature).toMatch(/^uaBmdX9s/);
  });

  it("maps a filled sell: net proceeds arrive", () => {
    const f = mapFill(st(SELL, "filled"), history, SELL);
    expect(f).toMatchObject({ state: "filled", sharesFilled: 50_010_000n, usdFilled: 48_494_960n });
  });

  it("stays pending while unknown, created, or while history lags", () => {
    expect(mapFill(null, [], BUY).state).toBe("pending");
    expect(mapFill(st(BUY, "created", "order_created"), history, BUY).state).toBe("pending");
    expect(mapFill(st(BUY, "filled"), [], BUY).state).toBe("pending");
    expect(mapFill(st(BUY, "somethingnew", "x"), history, BUY).state).toBe("pending");
  });

  it("reports partial fills", () => {
    expect(mapFill(st(BUY, "partiallyfilled", "order_filled"), history, BUY)).toMatchObject({ state: "pending", sharesFilled: 44_500_000n });
    expect(mapFill(st(BUY, "partiallyfilled", "order_closed"), history, BUY).state).toBe("partial");
    expect(mapFill(st(BUY, "failed"), history, BUY)).toMatchObject({ state: "partial", sharesFilled: 44_500_000n });
  });
});

describe("positions and public trades", () => {
  it("maps positions", () => {
    const rows = fixture<{ data: Parameters<typeof positionToVenue>[0][] }>("positions").data;
    const p = positionToVenue(rows[0]!)!;
    expect(p).toMatchObject({ venueMarketId: "POLY-7543613-0", outcome: "yes", shares: 44_500_000n, avgPrice: 440_000n });
    expect(p.claimable).toBeUndefined();
    expect(p.meta).toMatchObject({ positionPubkey: "AH8s3EwAhyBgDFRcH4yM5NH6a59qUwvcZ17KQ95VrWLH", sellPriceUsd: "330000" });
    expect(positionToVenue({ ...rows[0]!, claimable: true, claimed: false })!.claimable).toBe(44_500_000n);
    expect(positionToVenue({ ...rows[0]!, contractsMicro: "0" })).toBeNull();
  });

  it("maps the global feed", () => {
    const rows = fixture<{ data: Parameters<typeof tradeFromFeed>[0][] }>("trades").data;
    const trades = rows.map(tradeFromFeed);
    expect(trades).toHaveLength(6);
    expect(trades[0]).toEqual({
      venue: "jupiter",
      venueMarketId: "POLY-7577474-0",
      wallet: "3jX7eBuPzuMrmd7BKCWgXuf2cmkY3myzbX5H6xSDovYW",
      outcome: "yes",
      side: "sell",
      usd: 31_802_020n,
      price: 629_891n,
      ts: 1796583920000,
      ref: "order-5273399",
    });
  });

  it("maps wallet history: fills only, same ref as the feed", () => {
    const rows = fixture<{ data: JupHistoryEvent[] }>("history").data;
    const trades = rows.map(tradeFromHistory).filter((t) => t !== null);
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ side: "buy", outcome: "yes", usd: 19_580_000n, price: 440_000n, ref: "order-5273382" });
    expect(trades[1]).toMatchObject({ side: "sell", usd: 49_509_900n, price: 990_000n });
  });
});

describe("error mapping", () => {
  const errors = fixture<Record<string, { http: number; body: unknown }>>("errors");
  const mapped = (key: string): VenueError => {
    const f = errors[key]!;
    const e = mapJupiterError(new VenueHttpError("POST", "https://api.jup.ag/x", f.http, f.body));
    expect(e).toBeInstanceOf(VenueError);
    return e as VenueError;
  };

  it("maps real error responses to typed codes", () => {
    expect(mapped("order_small").code).toBe("min_size");
    expect(mapped("orderbook_forecast")).toMatchObject({ code: "no_liquidity", details: { venueCode: "orderbook_not_available" } });
    // A closed Forecast round answered with the generic error, not bisonfi_market_not_tradable (LIVE 2026-12-07).
    expect(mapped("order_forecast_closed_round").code).toBe("invalid");
    expect(mapped("order_build_jupusd")).toMatchObject({ code: "invalid", details: { reason: "insufficient_funds" } });
    expect(mapped("badmarket")).toMatchObject({ code: "invalid", details: { httpStatus: 404, venueCode: "market_not_found" } });
    expect(mapped("execute_bogus").code).toBe("invalid");
    expect(mapped("events_big").code).toBe("invalid");
  });

  it("maps region, settlement and transport failures", () => {
    const http = (status: number, body: unknown) => mapJupiterError(new VenueHttpError("POST", "u", status, body)) as VenueError;
    // Documented shape [DOC prediction/index.md]: standard envelope, code unsupported_region. HTTP status
    // is not documented (POST /orders lists only 400), so the mapping keys on code/message, any status.
    for (const status of [400, 403, 451]) {
      expect(http(status, { type: "invalid_request_error", code: "unsupported_region", message: "Trading is not available in your region", request_id: "r" }).code).toBe("region_blocked");
    }
    expect(http(400, { message: "Trading is not available in your region" }).code).toBe("region_blocked");
    expect(http(400, { code: "bisonfi_market_not_tradable", message: "x" }).code).toBe("market_closed");
    expect(http(400, { code: "no_route", message: "x" }).code).toBe("no_liquidity");
    expect(http(400, { code: "bisonfi_position_too_small", message: "x" }).code).toBe("min_size");
    expect(http(400, { message: "Market not settled yet" }).code).toBe("market_closed");
    expect(http(429, { message: "Too many requests" })).toMatchObject({ code: "unavailable", details: { reason: "rate_limited" } });
    expect(http(502, "Bad gateway").code).toBe("unavailable");
    expect(http(0, null).code).toBe("unavailable");
    expect(http(404, "404 Not Found")).toMatchObject({ code: "invalid", details: { httpStatus: 404 } });
    const other = new Error("x");
    expect(mapJupiterError(other)).toBe(other);
  });
});

describe("sports events: one event per market type", () => {
  const raw = fixture<JupEvent>("event_sports_multi_type");
  const events = normalizeEvents(raw);
  const byId = Object.fromEntries(events.map((e) => [e.venueEventId, e]));

  it("keeps moneyline on the event itself and gives every other type its own event", () => {
    expect(events.map((e) => e.venueEventId)).toEqual([
      "POLY-1512992",
      "POLY-1512992:tennis_set_totals",
      "POLY-1512992:tennis_match_totals",
      "POLY-1512992:tennis_game_handicap",
      "POLY-1512992:handicap",
    ]);
    // every tradable market exactly once
    const ids = events.flatMap((e) => e.markets.map((m) => m.venueMarketId));
    expect(ids.sort()).toEqual(raw.markets!.map((m) => m.marketId).sort());
    expect(new Set(ids).size).toBe(16);

    const main = byId["POLY-1512992"]!;
    expect(main).toMatchObject({ title: "Trnava 2: Andrej Martin vs Gabriel Debru", category: "sports", status: "open", isMulti: true, volume: 3_354_000_000n });
    expect(main.markets.map((m) => m.title)).toEqual(["Andrej Martin", "Gabriel Debru"]);
    expect(main.meta).toMatchObject({ jupiterEventId: "POLY-1512992", sportsMarketType: null });
    expect(normalizeEvent(raw)).toEqual(main);
  });

  it("titles sub-events by type and their markets by line, from the API's own option labels", () => {
    const totals = byId["POLY-1512992:tennis_match_totals"]!;
    expect(totals.title).toBe("Trnava 2: Andrej Martin vs Gabriel Debru · Match totals");
    expect(totals.markets.map((m) => m.title)).toEqual(["Over 21.5", "Under 21.5", "Over 22.5", "Under 22.5", "Over 23.5", "Under 23.5"]);
    expect(totals.isMulti).toBe(true);
    expect(totals.imageUrl).toBe(byId["POLY-1512992"]!.imageUrl);
    expect(totals.closeTime).toBe("2026-12-15T09:00:00Z");
    expect(totals.category).toBe("sports");
    // volume is reported per Jupiter event only: not repeated on sub-events
    expect(totals.volume).toBeUndefined();
    expect(totals.meta).toMatchObject({ jupiterEventId: "POLY-1512992", sportsMarketType: "tennis_match_totals" });
    // markets keep Jupiter's event id, which is what the API is called with
    expect(totals.markets[0]!.meta).toMatchObject({ eventId: "POLY-1512992", sportsLine: "21.5", sportsMarketType: "tennis_match_totals" });
    expect(marketRefEventId({ venueMarketId: "POLY-7616761-0", venueEventId: totals.venueEventId, meta: {} })).toBe("POLY-1512992");

    expect(byId["POLY-1512992:tennis_game_handicap"]!.markets.map((m) => m.title)).toEqual(["Gabriel Debru -5.5", "Andrej Martin +5.5"]);
    expect(byId["POLY-1512992:tennis_set_totals"]!.title).toMatch(/ · Set totals$/);
  });

  it("emits closed markets with their status but does not count them toward isMulti", () => {
    // all four handicap markets were closed 50-50 ("draw"): the sub-event is closed, markets still emitted
    const handicap = byId["POLY-1512992:handicap"]!;
    expect(handicap.title).toMatch(/ · Handicap$/);
    expect(handicap.status).toBe("closed");
    expect(handicap.markets.map((m) => m.status)).toEqual(["closed", "closed", "closed", "closed"]);

    // one open market left among several → a Yes/No event; the others stay in it for settlement
    const markets = raw.markets!.map((m, i) => (m.sportsMarketType === "tennis_match_totals" && i !== 4 ? { ...m, status: "closed", result: "no" } : m));
    const totals = normalizeEvents({ ...raw, markets }).find((e) => e.venueEventId.endsWith(":tennis_match_totals"))!;
    expect(totals.isMulti).toBe(false);
    expect(totals.status).toBe("open");
    expect(totals.markets.map((m) => m.status)).toEqual(["open", "resolved", "resolved", "resolved", "resolved", "resolved"]);
    expect(totals.markets[0]!.title).toBe("Over 21.5");
    expect(totals.rules).toBe(totals.markets[0]!.resolutionRules);

    // the same rule outside sports
    const multi = fixture<JupEvent>("event_multi_market");
    const left = normalizeEvent({ ...multi, markets: multi.markets!.map((m, i) => (i === 0 ? { ...m, status: "open", result: null } : { ...m, status: "closed", result: "no" })) })!;
    expect(left.isMulti).toBe(false);
    expect(left.markets).toHaveLength(multi.markets!.length);
  });

  it("leaves untyped events alone and drops the main event when no market belongs to it", () => {
    const multi = fixture<JupEvent>("event_multi_market");
    expect(normalizeEvents(multi).map((e) => e.venueEventId)).toEqual([multi.eventId]);
    const noMoneyline = { ...raw, markets: raw.markets!.filter((m) => m.sportsMarketType !== "moneyline") };
    expect(normalizeEvent(noMoneyline)).toBeNull();
    expect(normalizeEvents(noMoneyline)).toHaveLength(4);
    // a market without a type inside a typed event stays with the main event
    const mixed = normalizeEvents({ ...raw, markets: [...raw.markets!, { ...raw.markets![0]!, marketId: "POLY-X", sportsMarketType: null }] });
    expect(mixed[0]!.markets.map((m) => m.venueMarketId)).toContain("POLY-X");
  });

  it("makes type labels readable without inventing them", () => {
    expect(sportsTypeLabel("spreads")).toBe("Spread");
    expect(sportsTypeLabel("totals")).toBe("Total");
    expect(sportsTypeLabel("soccer_exact_score")).toBe("Exact score");
    expect(sportsTypeLabel("both_teams_to_score")).toBe("Both teams to score");
    expect(sportsTypeLabel("f1_race_winner")).toBe("Race winner");
    expect(baseEventId("POLY-1:spreads")).toBe("POLY-1");
    expect(baseEventId("OAIAGI")).toBe("OAIAGI");
  });
});
