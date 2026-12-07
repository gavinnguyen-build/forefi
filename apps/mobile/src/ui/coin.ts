/** Pure (no React Native): which coin a crypto market draws — tested in test/coin.test.ts. */
/** The coin drawn on crypto glyphs and scenes: the canvas ₿, or the asset the market is about. */
export interface Coin {
  color: string;
  symbol: string;
}
export const BTC_COIN: Coin = { color: "#F7931A", symbol: "₿" }; // canvas crypto glyph
const COINS: [RegExp, Coin][] = [
  [/\b(solana|sol)\b/i, { color: "#9945FF", symbol: "◎" }],
  [/\b(ethereum|ether|eth)\b/i, { color: "#627EEA", symbol: "Ξ" }],
  [/\b(bitcoin|btc)\b/i, BTC_COIN],
];
/** Coin for a crypto market from its title ("Solana above $60.9 on Dec 7?" → ◎); ₿ when no known asset is named. */
export function coinFor(title?: string | null): Coin {
  const t = title ?? "";
  let best: { at: number; coin: Coin } | null = null;
  for (const [re, coin] of COINS) {
    const m = re.exec(t);
    if (m && (best === null || m.index < best.at)) best = { at: m.index, coin };
  }
  return best?.coin ?? BTC_COIN;
}
