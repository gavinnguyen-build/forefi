/**
 * Crew (pm-AMM) odds history. The indexer writes price_points at most every few minutes, so a new crew market had
 * 0–1 points and no chart. Here the executor records a point the moment its own pm-AMM trade fills: it reads the
 * pool's price back from the venue (one `streamPrices` poll) — never a computed or invented value — and stores it in
 * markets + price_points. Best effort: a failed read just leaves the point to the indexer.
 */
import type { VenueAdapter } from "@forefi/shared-types";
import { marketRef, type MarketRow, type Queryable } from "./db.js";

/** One price read: the first update the venue's price stream yields, or null after `timeoutMs`. */
export async function readLivePrice(adapter: VenueAdapter, market: MarketRow, timeoutMs = 8_000): Promise<{ yes: bigint; no: bigint | null } | null> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = (async () => {
    for await (const u of adapter.streamPrices([marketRef(market)], ac.signal)) {
      if (ac.signal.aborted) return null;
      if (u.venueMarketId === market.venue_market_id && u.yesPrice !== undefined) return { yes: u.yesPrice, no: u.noPrice ?? null };
    }
    return null;
  })();
  // The stream may sleep between polls without watching the signal: never wait on it past the timeout.
  const timeout = new Promise<null>((res) => {
    timer = setTimeout(() => res(null), timeoutMs);
  });
  try {
    return await Promise.race([first, timeout]);
  } finally {
    clearTimeout(timer);
    ac.abort();
    first.catch(() => null);
  }
}

/** Stores the price at `now` on the market row (open markets only) and as a chart point. */
export async function storePricePoint(db: Queryable, marketId: string, yes: bigint, no: bigint | null, now = new Date()): Promise<void> {
  await db.query(
    `update markets set yes_price_micros = $2, no_price_micros = coalesce($3::bigint, no_price_micros), updated_at = $4
      where id = $1 and status = 'open'`,
    [marketId, yes.toString(), no === null ? null : no.toString(), now],
  );
  await db.query(`insert into price_points (market_id, ts, yes_price_micros) values ($1, $2, $3) on conflict do nothing`, [marketId, now, yes.toString()]);
}

export async function recordFillPrice(db: Queryable, adapter: VenueAdapter, market: MarketRow, timeoutMs?: number): Promise<boolean> {
  const p = await readLivePrice(adapter, market, timeoutMs);
  if (!p) return false;
  await storePricePoint(db, market.id, p.yes, p.no);
  return true;
}
