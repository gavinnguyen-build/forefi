import { describe, expect, it } from "vitest";
import type { QuoteRow } from "../src/db.js";
import { appFeeOf, type QuoteDeps, QuoteService } from "../src/quote.js";

function row(fee: bigint, venueQuote: Record<string, unknown>): QuoteRow {
  return {
    id: "q1",
    user_id: "u1",
    market_id: "m1",
    outcome: "yes",
    side: "buy",
    usd_micros: 10_000_000n,
    shares: 19_000_000n,
    avg_price_micros: 526_315n,
    fee_micros: fee,
    venue_id: "world",
    candidates: [],
    payload: { venueMarketDbId: "m1", slippageBps: 200, limit: 18_000_000n, venueQuote },
    expires_at: new Date(),
    created_at: new Date(),
  } as unknown as QuoteRow;
}

const svc = (forefiFeeBps = 0) => new QuoteService({ forefiFeeBps } as unknown as QuoteDeps);

describe("quote breakdown — builder fee", () => {
  it("shows a World builder fee (VenueQuote.appFee) as the Forefi line, the rest as the trading fee", () => {
    const r = svc().describe(row(48_000n, { venue: "world", fee: 48_000n, appFee: 48_000n }), null);
    expect(r.breakdown).toEqual([
      { label: "Trading fee", amount: 0n },
      { label: "Forefi fee", amount: 48_000n },
    ]);
  });

  it("splits a venue fee that is partly ours", () => {
    const r = svc().describe(row(100_000n, { appFee: "30000" }), null);
    expect(r.breakdown).toEqual([
      { label: "Trading fee", amount: 70_000n },
      { label: "Forefi fee", amount: 30_000n },
    ]);
  });

  it("without an app fee keeps the configured Forefi bps line", () => {
    const r = svc(50).describe(row(100_000n, { fee: 100_000n }), null);
    expect(r.breakdown).toEqual([
      { label: "Trading fee", amount: 100_000n },
      { label: "Forefi fee", amount: 50_000n }, // 0.5% of $10
    ]);
  });

  it("never lets the app fee exceed the venue fee or go negative", () => {
    expect(appFeeOf(row(10n, { appFee: 99n }))).toBe(10n);
    expect(appFeeOf(row(10n, { appFee: -5 }))).toBe(0n);
    expect(appFeeOf(row(10n, { appFee: "abc" }))).toBe(0n);
    expect(appFeeOf(row(10n, {}))).toBe(0n);
  });
});
