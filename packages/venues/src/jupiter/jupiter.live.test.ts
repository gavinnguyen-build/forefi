/**
 * Live contract tests against https://api.jup.ag/prediction/v1.
 * Run: pnpm --filter @forefi/venues test:live   (excluded from `test`).
 *
 * Read-only, plus ONE `POST /orders` build for a freshly generated throwaway
 * public key. Nothing is ever signed or submitted — there is no private key
 * anywhere in this file. About 10 requests in total, paced by the adapter's
 * own limiter (keyless: 0.45 req/s), so the suite takes ~20–30 s.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MarketRef, NormalizedEvent } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { createJupiterAdapter, inspectTransaction, JUPITER_PROGRAM_IDS } from "./index.js";
import { base58Encode } from "./tx.js";

const adapter = createJupiterAdapter({ JUP_API_KEY: process.env.JUP_API_KEY ?? process.env.JUPITER_API_KEY }, { pageSize: 3 });
const T = 90_000;

let events: NormalizedEvent[] = [];
let ref: MarketRef;

describe.sequential("jupiter live (read-only)", () => {
  it("lists live Forecast rounds (may be empty) in the events.round shape", async () => {
    const rounds: NormalizedEvent[] = [];
    for await (const e of adapter.listEvents({ lane: "rounds" })) rounds.push(e);
    for (const e of rounds) {
      expect(e.provider).toBe("bisonfi");
      expect(e.round).toMatchObject({ up: { outcome: "yes" }, down: { outcome: "yes" } });
      expect([5, 15]).toContain(e.round!.durationMin);
      expect(e.markets.every((m) => m.meta.provider === "bisonfi")).toBe(true);
    }
  }, T);

  it("lists active events with normalised markets", async () => {
    for await (const e of adapter.listEvents()) {
      events.push(e);
      if (events.length >= 3) break;
    }
    expect(events).toHaveLength(3);
    for (const e of events) {
      expect(e.venue).toBe("jupiter");
      expect(e.venueEventId).toMatch(/^POLY-/);
      expect(e.title.length).toBeGreaterThan(0);
      expect(["sports", "crypto", "politics", "economy", "culture", "weather", "other"]).toContain(e.category);
      expect(e.markets.length).toBeGreaterThan(0);
      expect(e.isMulti).toBe(e.markets.length > 1);
      for (const m of e.markets) {
        expect(m.meta.provider).toBe("polymarket");
        expect(["open", "closed", "resolved", "cancelled"]).toContain(m.status);
        for (const p of [m.yesPrice, m.noPrice, m.yesBid, m.noBid]) {
          if (p !== undefined) {
            expect(typeof p).toBe("bigint");
            expect(p > 0n && p <= 1_000_000n).toBe(true);
          }
        }
      }
    }
    const open = events.flatMap((e) => e.markets.filter((m) => m.status === "open" && m.yesPrice !== undefined).map((m) => ({ e, m })))[0];
    expect(open, "at least one open, priced market in the first page").toBeDefined();
    ref = { venueMarketId: open!.m.venueMarketId, venueEventId: open!.e.venueEventId, meta: open!.m.meta };
  }, T);

  it("gets one event", async () => {
    const e = await adapter.getEvent(ref.venueEventId!);
    expect(e).not.toBeNull();
    expect(e!.venueEventId).toBe(ref.venueEventId);
    expect(e!.markets.some((m) => m.venueMarketId === ref.venueMarketId)).toBe(true);
  }, T);

  it("reads price history from /forecast", async () => {
    const pts = await adapter.getPriceHistory(ref, "ALL");
    expect(pts.length).toBeGreaterThan(0);
    for (let i = 0; i < pts.length; i++) {
      expect(pts[i]!.yesPrice >= 0n && pts[i]!.yesPrice <= 1_000_000n).toBe(true);
      if (i > 0) expect(pts[i]!.ts).toBeGreaterThanOrEqual(pts[i - 1]!.ts);
    }
    expect(pts[pts.length - 1]!.ts).toBeGreaterThan(Date.now() - 3 * 86_400_000);
  }, T);

  it("reads the orderbook as executable levels", async () => {
    const liq = await adapter.getLiquidity(ref, "yes", "buy");
    expect(liq.kind).toBe("orderbook");
    if (liq.kind !== "orderbook") return;
    expect(liq.levels.length).toBeGreaterThan(0);
    for (let i = 0; i < liq.levels.length; i++) {
      const l = liq.levels[i]!;
      expect(l.price > 0n && l.price < 1_000_000n).toBe(true);
      expect(l.shares > 0n).toBe(true);
      if (i > 0) expect(l.price >= liq.levels[i - 1]!.price).toBe(true);
    }
  }, T);

  it("gets one polled price update", async () => {
    const ctl = new AbortController();
    let first;
    for await (const u of adapter.streamPrices([{ venueMarketId: ref.venueMarketId, meta: {} }], ctl.signal)) {
      first = u;
      ctl.abort();
    }
    expect(first).toMatchObject({ venue: "jupiter", venueMarketId: ref.venueMarketId });
    expect(typeof first!.yesPrice).toBe("bigint");
  }, T);

  let trader: string | undefined;
  it("reads the global public trade feed", async () => {
    const trades = await adapter.listPublicTrades!({});
    expect(trades.length).toBeGreaterThan(0);
    for (const t of trades) {
      expect(t.venue).toBe("jupiter");
      expect(t.ref).toMatch(/^order-\d+$/);
      expect(["buy", "sell"]).toContain(t.side);
      expect(["yes", "no"]).toContain(t.outcome);
      expect(t.usd > 0n).toBe(true);
      expect(t.price > 0n && t.price <= 1_000_000n).toBe(true);
      expect(t.ts).toBeGreaterThan(1_700_000_000_000);
    }
    trader = trades[0]!.wallet;
  }, T);

  it("reads the public leaderboards (weekly, monthly, all-time; no daily)", async () => {
    expect(await adapter.listTopWallets!({ period: "day" })).toEqual([]);
    for (const period of ["week", "season", "all"] as const) {
      const top = await adapter.listTopWallets!({ period, limit: 10 });
      expect(top.length).toBeGreaterThan(0);
      expect(top.length).toBeLessThanOrEqual(10);
      expect(top.map((w) => w.rank)).toEqual(top.map((_, i) => i + 1));
      for (const w of top) {
        expect(w.wallet).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
        expect(typeof w.pnl).toBe("bigint");
        expect(w.volume >= 0n).toBe(true);
        expect(Number.isInteger(w.wins)).toBe(true);
        expect(Number.isInteger(w.losses)).toBe(true);
      }
      // sorted by realized PnL, best first
      for (let i = 1; i < top.length; i++) expect(top[i - 1]!.pnl >= top[i]!.pnl).toBe(true);
    }
  }, T);

  it("reads a public wallet's fills and positions", async () => {
    const mine = await adapter.listPublicTrades!({ wallet: trader!, limit: 5 });
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((t) => t.wallet === trader)).toBe(true);
    const positions = await adapter.getPositions(trader!);
    for (const p of positions) {
      expect(p.shares > 0n).toBe(true);
      expect(typeof p.meta?.positionPubkey).toBe("string");
    }
  }, T);

  it("gives an indicative quote without a wallet and enforces the $5 minimum", async () => {
    await expect(adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 1_000_000n, slippageBps: 100 })).rejects.toMatchObject({ code: "min_size" });
    const q = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });
    expect(q.payload.indicative).toBe(true);
    expect(q.shares > 5_000_000n).toBe(true); // price < $1 → more than 5 shares for $5
  }, T);

  it("POST /orders build only, for a throwaway pubkey (never signed, never submitted)", async () => {
    // 32 random bytes: nobody holds a key for this address, so the result can never be signed.
    const throwaway = base58Encode(randomBytes(32));
    try {
      const q = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: throwaway });
      // The API built an order for an unfunded wallet: check the shape end to end.
      expect(q.payload.indicative).toBe(false);
      expect(q.shares > 0n).toBe(true);
      expect(q.fee >= 0n).toBe(true);
      const built = await adapter.buildBuy(q, throwaway);
      const tx = inspectTransaction(built.txs[0]!.base64)!;
      expect(tx.signers[0]).toBe(throwaway);
      expect(tx.signed[0]).toBe(false);
      for (const p of tx.programs) expect(JUPITER_PROGRAM_IDS).toContain(p);
      expect(built.venueOrderId).toBeTruthy();
      console.info("live build:", { shares: q.shares, fee: q.fee, programs: tx.programs });
    } catch (e) {
      // Expected for an empty wallet: the API checks the balance at build time.
      expect(e).toBeInstanceOf(VenueError);
      const ve = e as VenueError;
      console.info("live build refused:", ve.code, ve.details.reason ?? ve.details.venueCode, "-", ve.message);
      expect(["invalid", "region_blocked", "unavailable"]).toContain(ve.code);
      if (ve.code === "invalid") expect(ve.details.reason).toBe("insufficient_funds");
    }
  }, T);
});
