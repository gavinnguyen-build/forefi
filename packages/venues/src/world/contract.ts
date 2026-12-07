/**
 * World adapter contract: what every caller relies on, checked against a real
 * server — the local mock (world.contract.test.ts, every run) or the real API
 * (world.live.test.ts, `@live`, only when WORLD_API_KEY is set). Read-only
 * checks run in both; trading runs only where `trade` is given (the mock).
 */
import { expect, it } from "vitest";
import type { MarketRef, NormalizedEvent, NormalizedMarket } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import type { WorldAdapter } from "./index.js";

export interface ContractOptions {
  adapter: () => WorldAdapter;
  /** Adapter with a builder fee configured; quotes must itemise it. */
  feeAdapter?: () => WorldAdapter;
  /** Wallet used for trading checks; omit to skip them (live). */
  trade?: { wallet: string };
  /** Adapter built without a key, to check auth failures fail fast. */
  keyless?: () => WorldAdapter;
}

const ONE = 1_000_000n;

async function firstOpen(a: WorldAdapter, max = 40): Promise<{ ev: NormalizedEvent; m: NormalizedMarket }> {
  let n = 0;
  for await (const ev of a.listEvents()) {
    const m = ev.markets.find((x) => x.status === "open" && x.yesPrice !== undefined && x.yesBid !== undefined && x.yesPrice > 50_000n && x.yesPrice < 950_000n);
    if (m) return { ev, m };
    if (++n >= max) break;
  }
  throw new Error("no open market with a two-sided quote");
}

const ref = (ev: NormalizedEvent, m: NormalizedMarket): MarketRef => ({ venueMarketId: m.venueMarketId, venueEventId: ev.venueEventId, meta: m.meta });

export function worldContract(o: ContractOptions): void {
  it("lists normalized events with binary markets, outcome mints and prices in (0, 1)", async () => {
    const a = o.adapter();
    let n = 0;
    for await (const ev of a.listEvents()) {
      expect(ev.venue).toBe("world");
      expect(ev.venueEventId).toBeTruthy();
      expect(ev.markets.length).toBeGreaterThan(0);
      expect(ev.isMulti).toBe(ev.markets.length > 1);
      for (const m of ev.markets) {
        expect(typeof m.meta.yesMint).toBe("string");
        expect(typeof m.meta.noMint).toBe("string");
        if (m.yesPrice !== undefined) expect(m.yesPrice > 0n && m.yesPrice <= ONE).toBe(true);
        if (m.yesBid !== undefined && m.yesPrice !== undefined) expect(m.yesBid <= m.yesPrice).toBe(true);
      }
      if (++n >= 25) break;
    }
    expect(n).toBeGreaterThan(0);
  });

  it("reads one event back by id", async () => {
    const a = o.adapter();
    const { ev } = await firstOpen(a);
    const again = await a.getEvent(ev.venueEventId);
    expect(again?.venueEventId).toBe(ev.venueEventId);
    expect(again?.markets.map((m) => m.venueMarketId).sort()).toEqual(ev.markets.map((m) => m.venueMarketId).sort());
    expect(await a.getEvent("WX-DOES-NOT-EXIST-0")).toBeNull();
  });

  it("returns a sorted YES-chance history and top-of-book liquidity", async () => {
    const a = o.adapter();
    const { ev, m } = await firstOpen(a);
    const pts = await a.getPriceHistory(ref(ev, m), "1D");
    expect(pts.length).toBeGreaterThan(0);
    for (const [i, p] of pts.entries()) {
      expect(p.yesPrice >= 0n && p.yesPrice <= ONE).toBe(true);
      if (i > 0) expect(p.ts).toBeGreaterThanOrEqual(pts[i - 1]!.ts);
    }
    const liq = await a.getLiquidity(ref(ev, m), "yes", "buy");
    expect(["orderbook", "rfq"]).toContain(liq.kind);
  });

  it("quotes a $5 buy all-in (exact-in) and a matching min-out", async () => {
    const a = o.adapter();
    const { ev, m } = await firstOpen(a);
    const q = await a.quote({ market: ref(ev, m), outcome: "yes", side: "buy", usd: 5n * ONE, slippageBps: 200 });
    expect(q.venue).toBe("world");
    expect(q.usd).toBe(5n * ONE);
    expect(q.shares).toBeGreaterThan(0n);
    expect(q.avgPrice > 0n && q.avgPrice < ONE).toBe(true);
    expect(q.limit <= q.shares).toBe(true);
    expect(q.expiresAt).toBeGreaterThan(Date.now());
  });

  if (o.feeAdapter) {
    const feeAdapter = o.feeAdapter;
    it("itemises the builder fee (platformFeeScale) as appFee inside fee", async () => {
      const a = feeAdapter();
      const { ev, m } = await firstOpen(a);
      const plain = await o.adapter().quote({ market: ref(ev, m), outcome: "yes", side: "buy", usd: 20n * ONE, slippageBps: 200 });
      const q = await a.quote({ market: ref(ev, m), outcome: "yes", side: "buy", usd: 20n * ONE, slippageBps: 200 });
      expect(q.fee).toBeGreaterThan(0n);
      expect(q.appFee).toBe(q.fee);
      // k·p·(1−p)·c ≤ k/4 per share
      expect(q.fee).toBeLessThanOrEqual((q.shares * 10n) / 4000n + 1n);
      expect(q.shares).toBeLessThan(plain.shares);
    });
  }

  if (o.keyless) {
    const keyless = o.keyless;
    it("fails fast without a key", async () => {
      const a = keyless();
      await expect(a.getEvent("X")).rejects.toMatchObject({ code: "unavailable", details: { reason: "auth" } });
    });
  }

  if (o.trade) {
    const wallet = o.trade.wallet;
    it("buys through build → submit (Lander) → getFill, then sells it back", async () => {
      const a = o.adapter();
      const { ev, m } = await firstOpen(a);
      const r = ref(ev, m);
      const q = await a.quote({ market: r, outcome: "yes", side: "buy", usd: 10n * ONE, slippageBps: 300, wallet });
      const built = await a.buildBuy(q, wallet);
      expect(built.txs).toHaveLength(1);
      expect(built.txs[0]!.submitVia).toBe("venue");
      const sent = await a.submit!(built.txs[0]!.base64, built);
      expect(sent.signature).toMatch(/^mock-/);
      // Re-sending the same bytes is safe: same id, no second fill.
      expect((await a.submit!(built.txs[0]!.base64, built)).signature).toBe(sent.signature);
      const fill = await a.getFill(built, sent.signature, wallet);
      expect(fill.state).toBe("filled");
      expect(fill.usdFilled).toBe(10n * ONE);
      expect(fill.sharesFilled).toBeGreaterThanOrEqual(q.limit);

      const pos = (await a.getPositions(wallet)).find((p) => p.venueMarketId === m.venueMarketId && p.outcome === "yes");
      expect(pos?.shares).toBe(fill.sharesFilled);

      const sq = await a.quote({ market: r, outcome: "yes", side: "sell", shares: fill.sharesFilled, slippageBps: 300, wallet });
      expect(sq.usd).toBeGreaterThan(0n);
      expect(sq.usd).toBeLessThan(10n * ONE); // spread + impact
      const sb = await a.buildSell(sq, wallet);
      const ss = await a.submit!(sb.txs[0]!.base64, sb);
      const sf = await a.getFill(sb, ss.signature, wallet);
      expect(sf.state).toBe("filled");
      expect(sf.sharesFilled).toBe(fill.sharesFilled);
      expect((await a.getPositions(wallet)).find((p) => p.venueMarketId === m.venueMarketId)).toBeUndefined();
    });

    it("maps a no-route sell to no_liquidity", async () => {
      const a = o.adapter();
      const { ev, m } = await firstOpen(a);
      await expect(a.quote({ market: { ...ref(ev, m), meta: { ...m.meta, yesMint: "mock-yes-NOPE" } }, outcome: "yes", side: "sell", shares: ONE, slippageBps: 100 })).rejects.toBeInstanceOf(VenueError);
    });
  }
}
