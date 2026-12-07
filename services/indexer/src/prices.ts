import type { MarketRef, PriceUpdate, VenueAdapter, VenueId } from "@forefi/shared-types";
import type { Db } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { DEFAULT_PRICE_POINT_MS, writePricePoints } from "./sync.js";

export const PRICES_CHANNEL = "forefi:prices";

/** Redis-shaped publisher; ioredis satisfies it, tests pass an array-backed fake. */
export interface Publisher {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface RefreshMarket {
  id: string;
  ref: MarketRef;
}

/**
 * Top-volume ∪ closing-soon (next 6 h) ∪ held ∪ watched open markets of one venue.
 * Short rounds are left out: refreshRounds re-lists them every few seconds.
 */
export async function selectRefreshMarkets(db: Db, venue: VenueId, topN: number): Promise<RefreshMarket[]> {
  const r = await db.query<{ id: string; venue_market_id: string; venue_event_id: string; meta: Record<string, unknown> }>(
    `select m.id, m.venue_market_id, e.venue_event_id, m.meta
       from markets m join events e on e.id = m.event_id
      where m.venue_id = $1 and m.status = 'open' and e.round is null
        and (m.id in (select id from markets where venue_id = $1 and status = 'open'
                       order by volume_24h_micros desc, id limit $2)
             or m.id in (select id from markets where venue_id = $1 and status = 'open'
                           and close_time > now() and close_time < now() + interval '6 hours'
                         order by close_time, id limit $2)
             or exists (select 1 from positions p where p.market_id = m.id and p.shares > 0)
             or exists (select 1 from watchlist w where w.event_id = m.event_id))`,
    [venue, topN],
  );
  return r.rows.map((x) => ({ id: x.id, ref: { venueMarketId: x.venue_market_id, venueEventId: x.venue_event_id, meta: x.meta ?? {} } }));
}

const s = (v: bigint | undefined): string | null => (v === undefined ? null : v.toString());

/**
 * Stores one price update; publishes and records a (throttled) price point
 * only when a price actually changed. Returns whether anything changed.
 */
export async function applyPriceUpdate(
  db: Db,
  pub: Publisher | null,
  marketId: string,
  u: PriceUpdate,
  now: Date,
  pricePointMinMs = DEFAULT_PRICE_POINT_MS,
): Promise<boolean> {
  const r = await db.query<{ yes_price_micros: bigint | null; no_price_micros: bigint | null }>(
    `update markets set
        yes_price_micros = coalesce($2::bigint, yes_price_micros),
        no_price_micros  = coalesce($3::bigint, no_price_micros),
        yes_bid_micros   = coalesce($4::bigint, yes_bid_micros),
        no_bid_micros    = coalesce($5::bigint, no_bid_micros),
        updated_at       = $6
      where id = $1 and status = 'open'
        and (yes_price_micros is distinct from coalesce($2::bigint, yes_price_micros)
          or no_price_micros  is distinct from coalesce($3::bigint, no_price_micros)
          or yes_bid_micros   is distinct from coalesce($4::bigint, yes_bid_micros)
          or no_bid_micros    is distinct from coalesce($5::bigint, no_bid_micros))
      returning yes_price_micros, no_price_micros`,
    [marketId, s(u.yesPrice), s(u.noPrice), s(u.yesBid), s(u.noBid), now],
  );
  const row = r.rows[0];
  if (!row) return false;
  await writePricePoints(db, [marketId], now, pricePointMinMs);
  if (pub) {
    await pub.publish(
      PRICES_CHANNEL,
      JSON.stringify({
        type: "price",
        marketId,
        yesPrice: row.yes_price_micros?.toString() ?? null,
        noPrice: row.no_price_micros?.toString() ?? null,
      }),
    );
  }
  return true;
}

export interface PriceLoopOptions {
  topN: number;
  /** The watch set is recomputed (and the stream restarted) this often. */
  setRefreshMs: number;
  /** Floor between stream starts, so a one-shot stream is not spun in a hot loop. */
  minPollMs: number;
  pricePointMinMs?: number;
  now?: () => Date;
  log?: Logger;
}

/** One pass: stream prices for the current watch set until `signal` fires or the stream ends. */
export async function streamOnce(
  db: Db,
  pub: Publisher | null,
  adapter: VenueAdapter,
  markets: RefreshMarket[],
  signal: AbortSignal,
  opts: Pick<PriceLoopOptions, "pricePointMinMs" | "now"> = {},
): Promise<{ updates: number; changed: number }> {
  const now = opts.now ?? (() => new Date());
  const idOf = new Map(markets.map((m) => [m.ref.venueMarketId, m.id]));
  let updates = 0;
  let changed = 0;
  if (markets.length === 0) return { updates, changed };
  for await (const u of adapter.streamPrices(markets.map((m) => m.ref), signal)) {
    if (signal.aborted) break;
    const id = idOf.get(u.venueMarketId);
    if (!id) continue;
    updates++;
    if (await applyPriceUpdate(db, pub, id, u, now(), opts.pricePointMinMs)) changed++;
  }
  return { updates, changed };
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      res();
    }
    signal.addEventListener("abort", done);
  });

/** Fast price refresh for one venue; runs until `signal` aborts. */
export async function runPriceLoop(db: Db, pub: Publisher | null, adapter: VenueAdapter, signal: AbortSignal, opts: PriceLoopOptions): Promise<void> {
  const log = opts.log ?? silentLogger;
  while (!signal.aborted) {
    const started = Date.now();
    const round = new AbortController();
    const stop = (): void => round.abort();
    signal.addEventListener("abort", stop);
    const timer = setTimeout(stop, opts.setRefreshMs);
    try {
      const markets = await selectRefreshMarkets(db, adapter.id, opts.topN);
      const r = await streamOnce(db, pub, adapter, markets, round.signal, opts);
      log.info("price round", { venue: adapter.id, watched: markets.length, ...r });
    } catch (e) {
      if (!round.signal.aborted) log.warn("price stream failed", { venue: adapter.id, error: errMsg(e) });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
    const left = opts.minPollMs - (Date.now() - started);
    if (left > 0) await sleep(left, signal);
  }
}
