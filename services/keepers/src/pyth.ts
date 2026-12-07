/**
 * Pyth price feeds via Hermes (docs/venues/pyth.md — every fact there is from the real docs,
 * the published `@pythnetwork/hermes-client@3.1.0` source, or a live call).
 *
 *  - Base URL: https://hermes.pyth.network (env PYTH_HERMES_URL). Since 2026-08-26 every price
 *    request needs `Authorization: Bearer <PYTH_API_KEY>`; without it Hermes answers 401.
 *  - Price at a time: GET /v2/updates/price/{publish_time}?ids[]=<id>&parsed=true
 *    → { binary, parsed: [{ id, price: { price: "int64 string", conf, expo: int, publish_time }, ema_price, metadata }] }
 *  - Feed ids: GET /v2/price_feeds?query=<sym>&asset_type=crypto (symbol "Crypto.BTC/USD").
 *  - Value = price × 10^expo. All comparisons here are integer (bigint) — never floats.
 */
import type { Outcome } from "@forefi/shared-types";

/** Verified with GET /v2/price_feeds on 2026-12-07 (symbol → feed id, no 0x). */
export const PYTH_FEEDS: Readonly<Record<string, string>> = {
  BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
};

export const DEFAULT_HERMES_URL = "https://hermes.pyth.network";
/** A price may be at most this far from the declared time to settle a market. */
export const MAX_PRICE_SKEW_SECS = 60;

export interface PythPrice {
  feedId: string;
  /** int64 as bigint. */
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number;
}

/** "BTC", "btc", "BTC/USD", "Crypto.BTC/USD" → "BTC". USD-quoted feeds only. */
export function baseSymbol(symbol: string): string | null {
  const s = symbol.trim().toUpperCase().replace(/^CRYPTO\./, "");
  const [base, quote] = s.split("/");
  if (!base || !/^[A-Z0-9]{1,15}$/.test(base)) return null;
  if (quote !== undefined && quote !== "USD") return null;
  return base;
}

/** "68000", "68000.5", "0.00001234" → { int, scale } with value = int / 10^scale. */
export function parseDecimal(value: string): { int: bigint; scale: number } {
  const v = value.trim();
  const m = /^(\d{1,20})(?:\.(\d{1,18}))?$/.exec(v);
  if (!m) throw new Error(`not a non-negative decimal: ${JSON.stringify(value)}`);
  const frac = m[2] ?? "";
  return { int: BigInt(m[1]! + frac), scale: frac.length };
}

/**
 * Compares `price × 10^expo` with the decimal `threshold`, exactly.
 * @returns -1, 0, 1 like a comparator.
 */
export function comparePrice(price: bigint, expo: number, threshold: string): -1 | 0 | 1 {
  const t = parseDecimal(threshold);
  // price·10^expo  vs  t.int·10^-scale   ⇔   price·10^(expo+scale)  vs  t.int
  const k = expo + t.scale;
  let lhs = price;
  let rhs = t.int;
  if (k >= 0) lhs = price * 10n ** BigInt(k);
  else rhs = t.int * 10n ** BigInt(-k);
  return lhs > rhs ? 1 : lhs < rhs ? -1 : 0;
}

/** ">": YES iff price is strictly above the threshold. "<": YES iff strictly below. Equal → NO. */
export function decideThreshold(p: { price: bigint; expo: number }, op: ">" | "<", threshold: string): Outcome {
  const c = comparePrice(p.price, p.expo, threshold);
  return (op === ">" ? c > 0 : c < 0) ? "yes" : "no";
}

/** Human form of an integer Pyth price, for the audit log / rules text ("68012.34"). */
export function formatPythPrice(price: bigint, expo: number): string {
  if (expo >= 0) return (price * 10n ** BigInt(expo)).toString();
  const neg = price < 0n;
  const digits = (neg ? -price : price).toString().padStart(-expo + 1, "0");
  const whole = digits.slice(0, digits.length + expo);
  const frac = digits.slice(digits.length + expo).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export interface PriceSource {
  /** Feed id for a symbol, or null when Pyth has no USD feed for it. */
  feedId(symbol: string): Promise<string | null>;
  /** The update Hermes serves for `publishTime` (unix s); null when it has none. */
  priceAt(feedId: string, publishTime: number): Promise<PythPrice | null>;
  /** On-chain sources only: read and remember the feed's current update (pyth-onchain.ts). */
  observe?(feedId: string): Promise<PythPrice | null>;
}

export class HermesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createHermes(cfg: { url?: string; apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): PriceSource {
  const base = (cfg.url || DEFAULT_HERMES_URL).replace(/\/+$/, "");
  const f = cfg.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json" };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const ids = new Map<string, string | null>(Object.entries(PYTH_FEEDS));

  async function get(path: string): Promise<unknown> {
    const res = await f(base + path, { headers, signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000) });
    if (res.status === 404) return null;
    // Never echo the request (it carries the key); the body is short and safe.
    if (!res.ok) throw new HermesError(res.status, `hermes ${path.split("?")[0]} → ${res.status} ${(await res.text()).slice(0, 120)}`);
    return res.json();
  }

  return {
    async feedId(symbol) {
      const sym = baseSymbol(symbol);
      if (!sym) return null;
      if (ids.has(sym)) return ids.get(sym) ?? null;
      const list = (await get(`/v2/price_feeds?query=${encodeURIComponent(sym)}&asset_type=crypto`)) as { id: string; attributes?: { symbol?: string } }[] | null;
      const hit = (list ?? []).find((x) => x.attributes?.symbol === `Crypto.${sym}/USD`);
      ids.set(sym, hit?.id ?? null);
      return hit?.id ?? null;
    },
    async priceAt(feedId, publishTime) {
      const id = feedId.replace(/^0x/, "");
      const body = (await get(`/v2/updates/price/${Math.floor(publishTime)}?ids%5B%5D=${id}&parsed=true`)) as { parsed?: { id: string; price: { price: string; conf: string; expo: number; publish_time: number } }[] } | null;
      const p = body?.parsed?.find((x) => x.id.replace(/^0x/, "") === id);
      if (!p) return null;
      return { feedId: id, price: BigInt(p.price.price), conf: BigInt(p.price.conf), expo: p.price.expo, publishTime: p.price.publish_time };
    },
  };
}
