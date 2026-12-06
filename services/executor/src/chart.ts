import type { PricePoint } from "@forefi/shared-types";
import type { Adapters } from "./adapters.js";
import { getMarket, marketRef, type Queryable } from "./db.js";
import { invalid, notFound } from "./errors.js";

export type ChartRange = "1H" | "1D" | "1W" | "1M" | "ALL";
const RANGE_MS: Record<ChartRange, number | null> = { "1H": 3_600_000, "1D": 86_400_000, "1W": 7 * 86_400_000, "1M": 30 * 86_400_000, ALL: null };
const MAX_POINTS = 240;

export interface ChartPoint {
  /** unix ms */
  t: number;
  /** chance of YES, 0–100 (one decimal) */
  c: number;
}

/** 640_000 micros per share → 64.0 (a display percentage, not money). */
export function toChance(yesPriceMicros: bigint): number {
  const tenths = (yesPriceMicros + 500n) / 1_000n;
  return Math.max(0, Math.min(100, Number(tenths) / 10));
}

export function downsample<T>(points: T[], max = MAX_POINTS): T[] {
  if (points.length <= max) return points;
  const out: T[] = [];
  const step = (points.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * step)]!);
  return out;
}

export class ChartService {
  constructor(
    private readonly db: Queryable,
    private readonly adapters: Adapters,
  ) {}

  private async stored(marketId: string, range: ChartRange): Promise<ChartPoint[]> {
    const ms = RANGE_MS[range];
    const r = await this.db.query<{ ts: Date; yes_price_micros: bigint }>(
      `select ts, yes_price_micros from price_points where market_id = $1 and ($2::bigint is null or ts >= now() - ($2::bigint * interval '1 millisecond')) order by ts`,
      [marketId, ms],
    );
    return r.rows.map((p) => ({ t: p.ts.getTime(), c: toChance(p.yes_price_micros) }));
  }

  /** GET /internal/chart — price_points first; otherwise the venue's history, cached into price_points. */
  async chart(marketId: string, range: string): Promise<{ points: ChartPoint[] }> {
    if (!(range in RANGE_MS)) throw invalid("range must be 1H, 1D, 1W, 1M or ALL");
    const r = range as ChartRange;
    let points = await this.stored(marketId, r);
    if (points.length < 2) {
      const market = await getMarket(this.db, marketId);
      if (!market) throw notFound("Market");
      const adapter = this.adapters[market.venue_id];
      if (adapter) {
        let history: PricePoint[] = [];
        try {
          history = await adapter.getPriceHistory(marketRef(market), r);
        } catch (err) {
          console.warn(`[executor] chart history ${marketId}:`, err instanceof Error ? err.message : err);
        }
        if (history.length > 0) {
          const ts = history.map((p) => new Date(p.ts < 1e12 ? p.ts * 1000 : p.ts).toISOString());
          const prices = history.map((p) => p.yesPrice.toString());
          await this.db.query(
            `insert into price_points (market_id, ts, yes_price_micros)
             select $1, t, p from unnest($2::timestamptz[], $3::bigint[]) as x(t, p)
             on conflict (market_id, ts) do nothing`,
            [marketId, ts, prices],
          );
          points = await this.stored(marketId, r);
        }
      }
    }
    return { points: downsample(points) };
  }
}
