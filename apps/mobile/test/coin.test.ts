import { describe, expect, it } from "vitest";
import { BTC_COIN, coinFor } from "../src/ui/coin";

describe("coinFor", () => {
  it("draws the asset a crypto market names", () => {
    expect(coinFor("Solana above $60.9 on Dec 7?").symbol).toBe("◎");
    expect(coinFor("SOL/USD at 18:00").symbol).toBe("◎");
    expect(coinFor("Will Ethereum hit $5k?").symbol).toBe("Ξ");
    expect(coinFor("Will Bitcoin trade above $150k before the month ends?")).toBe(BTC_COIN);
  });

  it("the first asset named wins", () => {
    expect(coinFor("Solana flips Bitcoin?").symbol).toBe("◎");
    expect(coinFor("Bitcoin above Solana?")).toBe(BTC_COIN);
  });

  it("falls back to the canvas ₿ (no false hits inside words)", () => {
    expect(coinFor(null)).toBe(BTC_COIN);
    expect(coinFor("Crypto market cap above $4T?")).toBe(BTC_COIN);
    expect(coinFor("Solar output record? Something else")).toBe(BTC_COIN);
  });
});
