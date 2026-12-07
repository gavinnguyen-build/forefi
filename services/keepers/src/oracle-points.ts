/**
 * Samples the Pyth feeds of crew price markets into `oracle_points` (migration 0007), so the app can draw the
 * underlying price next to the market's level (GET /v1/events/{id}/underlying). Keyless: on-chain sources only
 * (pyth-onchain.ts `observe`); a Hermes source (keyed) has no `observe` and this keeper does nothing.
 * One account read per distinct feed per tick — devnet RPC rate-limits, so keep the set small.
 */
import type { Db } from "./db.js";
import type { PriceSource } from "./pyth.js";

export const ORACLE_POINTS_KEEP_DAYS = 30;

export interface OraclePointsDeps {
  db: Db;
  prices: PriceSource;
  now?: () => Date;
}

/** Distinct feeds of unsettled crew price markets closing within 7 days ahead or 2 hours back. */
export async function feedsToSample(db: Db, now: Date): Promise<string[]> {
  const r = await db.query<{ feed_id: string | null }>(
    `select distinct lower(regexp_replace(pm.resolution_detail->'settledBy'->>'feedId', '^0x', '')) as feed_id
       from pm_amm_markets pm join markets m on m.id = pm.market_id
      where pm.resolution_mode = 'oracle' and pm.outcome is null
        and pm.resolution_detail->'settledBy'->>'kind' = 'price_feed'
        and m.status in ('open','closed')
        and m.close_time > $1::timestamptz - interval '2 hours'
        and m.close_time < $1::timestamptz + interval '7 days'`,
    [now],
  );
  return r.rows.map((x) => x.feed_id).filter((x): x is string => !!x);
}

export async function sampleOraclePoints(deps: OraclePointsDeps): Promise<{ feeds: number; stored: number; pruned: number }> {
  const out = { feeds: 0, stored: 0, pruned: 0 };
  if (!deps.prices.observe) return out;
  const now = (deps.now ?? (() => new Date()))();
  for (const feedId of await feedsToSample(deps.db, now)) {
    out.feeds++;
    const p = await deps.prices.observe(feedId).catch(() => null);
    if (!p) continue;
    const r = await deps.db.query(
      `insert into oracle_points (feed_id, ts, price, expo) values ($1, to_timestamp($2), $3, $4) on conflict do nothing`,
      [feedId, p.publishTime, p.price.toString(), p.expo],
    );
    out.stored += r.rowCount ?? 0;
  }
  const pr = await deps.db.query(`delete from oracle_points where ts < $1::timestamptz - ($2::int * interval '1 day')`, [now, ORACLE_POINTS_KEEP_DAYS]);
  out.pruned = pr.rowCount ?? 0;
  return out;
}
