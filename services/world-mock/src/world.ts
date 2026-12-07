/**
 * Simulated World catalogue: events → binary markets, deterministic chance
 * paths, lifecycle (active → determined → finalized) and the documented
 * response shapes (docs/venues/world.md). Prices are probabilities, i.e. the
 * simulation itself; every money amount derived from them is a bigint.
 */
import { CATALOG, DAILY_ASSETS, DAILY_OFFSETS, type EventTpl, type MockCategory } from "./catalog.js";
import type { MockClock } from "./clock.js";
import { gauss, rng, unit } from "./rng.js";

export const CASH_MINT = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const ONE = 1_000_000n;

/** One simulated step of the chance path. */
const STEP = 300;
/** History before the epoch so charts have something to draw. */
const HISTORY = 7 * 86_400;
const DAY = 86_400;
/** Half the simulated bid/ask spread, micros. */
export const HALF_SPREAD = 10_000n;
const MIN_P = 10_000n;
const MAX_P = 990_000n;

export interface MockMarket {
  ticker: string;
  eventTicker: string;
  index: number;
  title: string;
  yesSubTitle: string;
  noSubTitle: string;
  yesMint: string;
  noMint: string;
  marketLedger: string;
}

export interface MockEvent {
  ticker: string;
  seriesTicker: string;
  category: MockCategory;
  tags: string[];
  title: string;
  subtitle: string;
  openTime: number;
  closeTime: number;
  dispute: number;
  /** Simulated seconds before close during which the chance leans toward the result. */
  lean: number;
  depthUsd: number;
  vol: number;
  /** Starting chance per market. */
  p0: number[];
  mutuallyExclusive: boolean;
  rule: string;
  tokens: Record<string, string>;
  source: { name: string; url?: string };
  markets: MockMarket[];
}

export type Lifecycle = "active" | "determined" | "finalized";

export interface MarketState {
  status: Lifecycle;
  /** "yes" | "no" | "" (not determined yet). */
  result: "yes" | "no" | "";
  /** Chance micros (mid) while active; null after close. */
  mid: bigint | null;
  ask: bigint | null;
  bid: bigint | null;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function dateCode(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  return `${String(d.getUTCFullYear()).slice(2)}${MONTHS[d.getUTCMonth()]}${String(d.getUTCDate()).padStart(2, "0")}`;
}

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clampP = (v: bigint) => (v < MIN_P ? MIN_P : v > MAX_P ? MAX_P : v);
const toMicros = (p: number): bigint => clampP(BigInt(Math.round(p * 1e6)));

export interface WorldSimOptions {
  seed: string;
  clock: MockClock;
}

/** Overrides set through the mock control API (force a result now). */
interface Forced {
  winner: number;
  at: number;
}

export class WorldSim {
  readonly seed: string;
  readonly clock: MockClock;
  private readonly staticEvents: MockEvent[];
  private readonly daily = new Map<string, MockEvent>();
  private readonly paths = new Map<string, number[][]>();
  private readonly forced = new Map<string, Forced>();
  /** Volume added by simulated orders, whole micros per event. */
  private readonly extraVolume = new Map<string, bigint>();

  constructor(opts: WorldSimOptions) {
    this.seed = opts.seed;
    this.clock = opts.clock;
    this.staticEvents = CATALOG.map((t) => this.fromTemplate(t));
  }

  // ── catalogue ──

  private fromTemplate(t: EventTpl): MockEvent {
    const epoch = this.clock.epoch;
    const closeTime = Math.round(epoch + t.hours * 3600);
    const ticker = `${t.series}-${dateCode(closeTime)}-${t.code}`;
    const answers = t.answers ?? [{ code: "", label: "Yes", p: t.p ?? 0.5 }];
    const single = !t.answers;
    return {
      ticker,
      seriesTicker: t.series,
      category: t.category,
      tags: t.tags,
      title: t.title,
      subtitle: t.subtitle,
      openTime: epoch - HISTORY,
      closeTime,
      dispute: t.dispute ?? 1800,
      lean: Math.min(12 * 3600, Math.max(600, t.hours * 3600 * 0.5)),
      depthUsd: t.depthUsd,
      vol: t.vol ?? 0.4,
      p0: answers.map((a) => a.p),
      mutuallyExclusive: !single,
      rule: t.rule,
      tokens: t.tokens ?? {},
      source: t.source,
      markets: answers.map((a, i) => {
        const mt = single ? ticker : `${ticker}-${a.code}`;
        return {
          ticker: mt,
          eventTicker: ticker,
          index: i,
          title: single ? t.title : `${t.title}: ${a.label}`,
          yesSubTitle: single ? "Yes" : a.label,
          noSubTitle: single ? "No" : `Not ${a.label}`,
          yesMint: `mock-yes-${mt}`,
          noMint: `mock-no-${mt}`,
          marketLedger: `mock-ledger-${mt}`,
        };
      }),
    };
  }

  private dailyEvent(asset: (typeof DAILY_ASSETS)[number], day: number): MockEvent {
    const dayStart = day * DAY;
    const ticker = `WX${asset.code}D-${dateCode(dayStart)}`;
    const hit = this.daily.get(ticker);
    if (hit) return hit;
    const ev: MockEvent = {
      ticker,
      seriesTicker: `WX${asset.code}D`,
      category: "crypto",
      tags: [asset.name.toLowerCase(), "up-down"],
      title: `${asset.name} up or down today?`,
      subtitle: `Up/Down · ${new Date(dayStart * 1000).toISOString().slice(0, 10)}`,
      openTime: dayStart - DAY,
      closeTime: dayStart + DAY,
      dispute: 0,
      lean: 6 * 3600,
      depthUsd: asset.depthUsd,
      vol: 0.9,
      p0: [0.5],
      mutuallyExclusive: false,
      rule: `Resolves Yes if the ${asset.code}/USD reference price at {close} is at or above its price at {open}.`,
      tokens: { open: new Date(dayStart * 1000).toISOString() },
      source: { name: "Reference price feed" },
      markets: [
        { ticker, eventTicker: ticker, index: 0, title: `${asset.name} up or down today?`, yesSubTitle: "Up", noSubTitle: "Down", yesMint: `mock-yes-${ticker}`, noMint: `mock-no-${ticker}`, marketLedger: `mock-ledger-${ticker}` },
      ],
    };
    this.daily.set(ticker, ev);
    return ev;
  }

  /** Every event listed at simulated time `t` (static ones stay listed after they settle). */
  events(t = this.clock.sim()): MockEvent[] {
    const day = Math.floor(t / DAY);
    const dailies = DAILY_OFFSETS.flatMap((o) => DAILY_ASSETS.map((a) => this.dailyEvent(a, day + o)));
    return [...this.staticEvents, ...dailies];
  }

  event(ticker: string, t = this.clock.sim()): MockEvent | undefined {
    return this.events(t).find((e) => e.ticker === ticker) ?? this.daily.get(ticker);
  }

  market(ticker: string, t = this.clock.sim()): { event: MockEvent; market: MockMarket } | undefined {
    for (const e of this.events(t)) {
      const m = e.markets.find((x) => x.ticker === ticker);
      if (m) return { event: e, market: m };
    }
    for (const e of this.daily.values()) {
      const m = e.markets.find((x) => x.ticker === ticker);
      if (m) return { event: e, market: m };
    }
    return undefined;
  }

  byMint(mint: string, t = this.clock.sim()): { event: MockEvent; market: MockMarket; outcome: "yes" | "no" } | undefined {
    const m = /^mock-(yes|no)-(.+)$/.exec(mint);
    if (!m) return undefined;
    const hit = this.market(m[2]!, t);
    return hit ? { ...hit, outcome: m[1] as "yes" | "no" } : undefined;
  }

  // ── lifecycle ──

  /** Index of the winning market (mutually exclusive) or, for a single market, 0 = Yes / -1 = No. */
  winner(e: MockEvent): number {
    const f = this.forced.get(e.ticker);
    if (f) return f.winner;
    const r = unit(this.seed, `${e.ticker}:result`);
    if (!e.mutuallyExclusive) return r < (e.p0[0] ?? 0.5) ? 0 : -1;
    const total = e.p0.reduce((a, b) => a + b, 0);
    let acc = 0;
    for (const [i, p] of e.p0.entries()) {
      acc += p / total;
      if (r < acc) return i;
    }
    return e.p0.length - 1;
  }

  closeTime(e: MockEvent): number {
    const f = this.forced.get(e.ticker);
    return f ? Math.min(f.at, e.closeTime) : e.closeTime;
  }

  /** Forces a result now (mock control API). `winner`: market index, or -1 = No for a single market. */
  force(eventTicker: string, winner: number | undefined, t = this.clock.sim()): boolean {
    const e = this.event(eventTicker, t);
    if (!e || t >= this.closeTime(e)) return false;
    this.forced.set(e.ticker, { winner: winner ?? this.winner(e), at: t });
    return true;
  }

  status(e: MockEvent, t = this.clock.sim()): Lifecycle {
    const close = this.closeTime(e);
    if (t < close) return "active";
    return t < close + e.dispute ? "determined" : "finalized";
  }

  resultOf(e: MockEvent, m: MockMarket): "yes" | "no" {
    const w = this.winner(e);
    return e.mutuallyExclusive ? (w === m.index ? "yes" : "no") : w === 0 ? "yes" : "no";
  }

  // ── chance paths ──

  /** Raw logit path per market up to step k (cached, extended on demand). */
  private path(e: MockEvent, k: number): number[][] {
    let p = this.paths.get(e.ticker);
    if (!p) {
      p = e.p0.map((p0) => [logit(Math.min(0.97, Math.max(0.03, p0)))]);
      this.paths.set(e.ticker, p);
    }
    const sigma = 0.6 * e.vol * Math.sqrt(STEP / DAY);
    for (const [i, xs] of p.entries()) {
      if (xs.length > k) continue;
      // mean-reverting toward the start so long paths stay in a sensible range
      const anchor = logit(Math.min(0.97, Math.max(0.03, e.p0[i] ?? 0.5)));
      while (xs.length <= k) {
        const last = xs[xs.length - 1]!;
        // one generator per step: the path never depends on the order it was read in
        const noise = gauss(rng(`${this.seed}|${e.ticker}|${i}|${xs.length}`));
        xs.push(last + 0.004 * (anchor - last) + sigma * noise);
      }
    }
    return p;
  }

  /** Chance (0–1, float) of each market at simulated time t, including the drift toward the result near close. */
  chances(e: MockEvent, t = this.clock.sim()): number[] {
    const close = this.closeTime(e);
    const tt = Math.min(Math.max(t, e.openTime), close);
    const k = Math.floor((tt - e.openTime) / STEP);
    const xs = this.path(e, k).map((path) => path[k]!);
    let ps = e.mutuallyExclusive
      ? (() => {
          const ex = xs.map((x) => Math.exp(x));
          const s = ex.reduce((a, b) => a + b, 0);
          return ex.map((x) => x / s);
        })()
      : xs.map(sigmoid);
    // The run-up to close leans toward the result, so a settle never looks like a coin flip.
    const span = e.lean;
    const a = span > 0 ? Math.min(1, Math.max(0, (tt - (close - span)) / span)) : 1;
    const lean = a * a * 0.85;
    if (lean > 0) {
      ps = ps.map((p, i) => {
        const m = e.markets[i]!;
        const target = this.resultOf(e, m) === "yes" ? 1 : 0;
        return (1 - lean) * p + lean * target;
      });
    }
    return ps;
  }

  state(e: MockEvent, m: MockMarket, t = this.clock.sim()): MarketState {
    const status = this.status(e, t);
    if (status !== "active") return { status, result: this.resultOf(e, m), mid: null, ask: null, bid: null };
    const mid = toMicros(this.chances(e, t)[m.index] ?? 0.5);
    return { status, result: "", mid, ask: clampP(mid + HALF_SPREAD), bid: clampP(mid - HALF_SPREAD) };
  }

  /** Depth in micros of dollars. */
  depth(e: MockEvent): bigint {
    return BigInt(e.depthUsd) * ONE;
  }

  /** Simulated traded volume, whole micros: a steady background flow + what simulated orders added. */
  volume(e: MockEvent, t = this.clock.sim()): { total: bigint; day: bigint; traders: number; trades: number } {
    const perDay = BigInt(Math.round(e.depthUsd * 0.35 * (0.6 + unit(this.seed, `${e.ticker}:vol`))));
    const end = Math.min(t, this.closeTime(e));
    const lived = Math.max(0, end - e.openTime);
    const base = (perDay * ONE * BigInt(Math.floor(lived))) / BigInt(DAY);
    const day = (perDay * ONE * BigInt(Math.floor(Math.min(lived, DAY)))) / BigInt(DAY);
    const extra = this.extraVolume.get(e.ticker) ?? 0n;
    const total = base + extra;
    const trades = Number(total / (85n * ONE));
    return { total, day: day + extra, traders: Math.max(1, Math.floor(trades / 3.2)), trades };
  }

  addVolume(eventTicker: string, micros: bigint): void {
    this.extraVolume.set(eventTicker, (this.extraVolume.get(eventTicker) ?? 0n) + micros);
  }

  /** YES chance history `[ts, micros]` at `resolution` seconds between startTs and endTs (simulated). */
  history(e: MockEvent, m: MockMarket, startTs: number, endTs: number, resolution: number): { ts: number; p: bigint }[] {
    const out: { ts: number; p: bigint }[] = [];
    const res = Math.max(STEP, resolution);
    const from = Math.max(startTs, e.openTime);
    const to = Math.min(endTs, this.closeTime(e) + e.dispute);
    // never more than 2,000 points
    const stride = Math.max(res, Math.ceil((to - from) / 2000 / STEP) * STEP);
    for (let ts = from - (from % stride) + stride; ts <= to; ts += stride) {
      if (ts >= this.closeTime(e)) {
        out.push({ ts, p: this.resultOf(e, m) === "yes" ? ONE : 0n });
        break;
      }
      out.push({ ts, p: toMicros(this.chances(e, ts)[m.index] ?? 0.5) });
    }
    return out;
  }
}

/** micros → fixed-point probability string with 8 decimals ("0.51000000"). */
export function prob8(v: bigint | null): string | null {
  if (v === null) return null;
  const whole = v / ONE;
  const frac = (v % ONE).toString().padStart(6, "0");
  return `${whole}.${frac}00`;
}

/** micros → decimal string with up to 6 decimals ("0.51"). */
export function dec6(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % ONE).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / ONE}${frac ? `.${frac}` : ""}`;
}
