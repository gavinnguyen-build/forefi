import type { PmAmmAdapter } from "@forefi/shared-types";
import type { Db } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";

export interface CreatorFeesDeps {
  db: Db;
  adapter: PmAmmAdapter;
  now?: () => Date;
  log?: Logger;
  /** A market is re-read at most this often. */
  intervalMs?: number;
  limit?: number;
}

/**
 * Creator fees earned (Profile.creatorEarnings, CreateCheck.creatorEarnings): the creator half of
 * the 2% swap fee, read from chain per Forefi market — the increase of `market.authority`'s USDC
 * account in each successful swap (pm_amm `readCreatorFees`). Exact integers, no estimate.
 * Since docs/DECISIONS.md D1 that authority is Forefi's key, so the USDC sits in Forefi's wallet
 * and is owed to the market's creator (`pm_amm_markets.creator_id`); the total is kept per market.
 *
 * Idempotent: the cursor (last signature read) moves in the same compare-and-set update as the
 * total, so two keepers or a crash never count a swap twice. A market is followed until an hour
 * after trading stopped (no swap can happen after end_ts).
 */
export async function syncCreatorFees(deps: CreatorFeesDeps): Promise<{ markets: number; added: string; failed: number }> {
  const log = deps.log ?? silentLogger;
  const now = (deps.now ?? (() => new Date()))();
  const out = { markets: 0, added: 0n, failed: 0 };
  const read = deps.adapter.crew.readCreatorFees;
  if (!read) return { ...out, added: "0" };
  const cutoff = new Date(now.getTime() - (deps.intervalMs ?? 10 * 60_000));
  const due = await deps.db.query<{ market_id: string; address: string; fees_cursor: string | null }>(
    `select pm.market_id, coalesce(pm.onchain_address, m.venue_market_id) as address, pm.fees_cursor
       from pm_amm_markets pm join markets m on m.id = pm.market_id
      where m.venue_id = 'pm_amm' and pm.create_tx is not null
        and (pm.fees_synced_at is null or pm.fees_synced_at < $1)
        and (m.close_time is null or pm.fees_synced_at is null or pm.fees_synced_at < m.close_time + interval '1 hour')
      order by pm.fees_synced_at nulls first
      limit $2`,
    [cutoff, deps.limit ?? 50],
  );
  for (const row of due.rows) {
    try {
      const r = await read({ venueMarketId: row.address, meta: {} }, row.fees_cursor ? { until: row.fees_cursor } : {});
      const upd = await deps.db.query(
        `update pm_amm_markets set creator_fees_micros = creator_fees_micros + $2, fees_cursor = $3, fees_synced_at = $4
          where market_id = $1 and fees_cursor is not distinct from $5`,
        [row.market_id, r.fees.toString(), r.newest, now, row.fees_cursor],
      );
      if (upd.rowCount) {
        out.markets++;
        out.added += r.fees;
      }
    } catch (e) {
      out.failed++;
      log.warn("creator fee read failed", { marketId: row.market_id, error: errMsg(e) });
    }
  }
  return { markets: out.markets, added: out.added.toString(), failed: out.failed };
}
