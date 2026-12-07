import { createHash } from "node:crypto";
import type { ListLane, NormalizedEvent, NormalizedMarket, VenueAdapter, VenueId } from "@forefi/shared-types";
import { type Db, type Queryable, toJson, withTx } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";

export interface SyncOptions {
  now?: () => Date;
  /** Events per upsert statement. */
  batchSize?: number;
  /** A price point is written at most this often per market. */
  pricePointMinMs?: number;
  /** Max getEvent() calls for events that left the venue's active list. */
  recheckLimit?: number;
  signal?: AbortSignal;
  log?: Logger;
  /** Skips rewriting events that come back unchanged (shared across passes of one worker). */
  cache?: EventCache;
  /** Writes per-source coverage while the pass runs. */
  coverage?: CoverageWriter;
}

export interface SyncResult {
  venue: VenueId;
  events: number;
  markets: number;
  pricePoints: number;
  rechecked: number;
  closed: number;
  /** false when the listing stopped early; nothing is closed in that case. */
  complete: boolean;
  /** Listed again with no change: only `updated_at` was bumped. */
  unchanged?: number;
  coverage?: CoverageRow;
}

export interface CoverageRow {
  totalActive: number;
  indexed: number;
  volumeTotal: bigint;
  volumeIndexed: bigint;
}

const DEFAULT_BATCH = 50;
export const DEFAULT_PRICE_POINT_MS = 5 * 60_000;

const s = (v: bigint | undefined): string | null => (v === undefined ? null : v.toString());

/** `events.provider` when the adapter does not say: one book per venue except Jupiter. */
const DEFAULT_PROVIDER: Record<VenueId, string> = { jupiter: "polymarket", pm_amm: "crew", world: "world" };

export function eventProvider(venue: VenueId, e: NormalizedEvent): string {
  if (e.provider) return e.provider;
  const fromMeta = e.meta?.provider;
  if (typeof fromMeta === "string" && fromMeta) return fromMeta;
  return DEFAULT_PROVIDER[venue] ?? "";
}

/** Kalshi data may not be used in any form (SPEC §0.12): never stored, whatever an adapter yields. */
const FORBIDDEN_PROVIDERS = new Set(["kalshi"]);

/** The event without markets of a forbidden provider; null when nothing is left. */
export function dropForbidden(venue: VenueId, e: NormalizedEvent): NormalizedEvent | null {
  if (FORBIDDEN_PROVIDERS.has(eventProvider(venue, e).toLowerCase())) return null;
  const markets = e.markets.filter((m) => !(typeof m.meta?.provider === "string" && FORBIDDEN_PROVIDERS.has(m.meta.provider.toLowerCase())));
  if (markets.length === 0 && e.markets.length > 0) return null;
  return markets.length === e.markets.length ? e : { ...e, markets };
}

/** SQL on `events e`: not demo data (a code constant). */
const NOT_DEMO = "coalesce(e.meta->>'demo', '') <> 'true'";

/** `coverage_snapshots.by_source` keys: the app's MarketSource names (bisonfi = Jupiter Forecast). */
const SOURCE_KEY: Record<string, string> = { polymarket: "polymarket", bisonfi: "forecast", crew: "crew", world: "world" };

/**
 * Remembers a digest of every event as last written, so a listing that returns the same
 * event again only bumps `updated_at` (which is what marks it "still listed") instead of
 * rewriting the event, its markets and its price points.
 */
export class EventCache {
  private readonly seen = new Map<string, string>();
  constructor(private readonly max = 50_000) {}

  static digest(e: NormalizedEvent): string {
    const { cursor: _c, ...meta } = e.meta ?? {};
    return createHash("sha1").update(toJson({ ...e, meta })).digest("base64");
  }
  unchanged(e: NormalizedEvent): boolean {
    return this.seen.get(`${e.venue}:${e.venueEventId}`) === EventCache.digest(e);
  }
  remember(events: NormalizedEvent[]): void {
    for (const e of events) {
      const k = `${e.venue}:${e.venueEventId}`;
      this.seen.delete(k);
      this.seen.set(k, EventCache.digest(e));
    }
    // Oldest first out (Map keeps insertion order).
    for (const k of this.seen.keys()) {
      if (this.seen.size <= this.max) break;
      this.seen.delete(k);
    }
  }
  forget(venue: VenueId, venueEventId: string): void {
    this.seen.delete(`${venue}:${venueEventId}`);
  }
}

/** Bumps `updated_at` of events listed again without any change. */
async function touchEvents(db: Queryable, venue: VenueId, ids: string[], now: Date): Promise<void> {
  if (ids.length === 0) return;
  await db.query(`update events set updated_at = $3 where venue_id = $1 and venue_event_id = any($2::text[])`, [venue, ids, now]);
}

/**
 * Upserts what changed and touches what did not. Events written are remembered in `cache`.
 */
async function writeBatch(db: Db, venue: VenueId, batch: NormalizedEvent[], now: Date, ppMs: number, cache?: EventCache): Promise<{ events: number; markets: number; pricePoints: number; unchanged: number }> {
  const changed = cache ? batch.filter((e) => !cache.unchanged(e)) : batch;
  const same = cache ? batch.filter((e) => cache.unchanged(e)).map((e) => e.venueEventId) : [];
  const r = changed.length > 0 ? await upsertEvents(db, venue, changed, now, ppMs) : { events: 0, markets: 0, pricePoints: 0 };
  await touchEvents(db, venue, same, now);
  cache?.remember(changed);
  return { ...r, unchanged: same.length };
}

export interface SourceCount {
  markets: number;
  updatedAt: string | null;
}

/** Open markets per source of one venue, with the newest write time. */
export async function countBySource(db: Queryable, venue: VenueId): Promise<Record<string, SourceCount>> {
  const r = await db.query<{ provider: string; markets: bigint; updated_at: Date | null }>(
    `select e.provider, count(m.id) as markets, max(m.updated_at) as updated_at
       from markets m join events e on e.id = m.event_id
      where m.venue_id = $1 and m.status = 'open'
        -- demo events (World mock, WORLD_MODE=mock) are never coverage
        and coalesce(e.meta->>'demo', '') <> 'true'
      group by e.provider`,
    [venue],
  );
  const out: Record<string, SourceCount> = {};
  for (const row of r.rows) {
    const key = SOURCE_KEY[row.provider] ?? (row.provider || venue);
    const prev = out[key];
    const updatedAt = row.updated_at ? row.updated_at.toISOString() : null;
    out[key] = {
      markets: (prev?.markets ?? 0) + Number(row.markets),
      updatedAt: prev?.updatedAt && (!updatedAt || prev.updatedAt > updatedAt) ? prev.updatedAt : updatedAt,
    };
  }
  return out;
}

/**
 * Writes `coverage_snapshots` rows with `by_source` while a sync is still running, at most
 * once per `minIntervalMs` per venue (forced writes ignore the interval), so coverage grows
 * chunk by chunk instead of appearing only after a full pass.
 */
export class CoverageWriter {
  private readonly last = new Map<VenueId, number>();
  constructor(
    private readonly minIntervalMs = 30_000,
    private readonly clock: () => number = Date.now,
  ) {}

  async maybeWrite(db: Queryable, venue: VenueId, now: Date, opts: { force?: boolean; totals?: CoverageRow } = {}): Promise<boolean> {
    const t = this.clock();
    if (!opts.force && t - (this.last.get(venue) ?? -Infinity) < this.minIntervalMs) return false;
    this.last.set(venue, t);
    const bySource = await countBySource(db, venue);
    const indexed = Object.values(bySource).reduce((n, x) => n + x.markets, 0);
    const c = opts.totals;
    await db.query(
      `insert into coverage_snapshots (venue_id, total_active, indexed, volume_total_micros, volume_indexed_micros, by_source, ts)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [venue, c?.totalActive ?? indexed, c?.indexed ?? indexed, (c?.volumeTotal ?? 0n).toString(), (c?.volumeIndexed ?? 0n).toString(), toJson(bySource), now],
    );
    return true;
  }
}

function sumMarkets(markets: NormalizedMarket[], pick: (m: NormalizedMarket) => bigint | undefined): bigint {
  let t = 0n;
  for (const m of markets) t += pick(m) ?? 0n;
  return t;
}

/**
 * Upserts a batch of events with their markets in one transaction, then
 * orders answers of multi events by chance and records price points.
 * Running it twice with the same input changes nothing but `updated_at`.
 */
export async function upsertEvents(
  db: Db,
  venue: VenueId,
  events: NormalizedEvent[],
  now: Date,
  pricePointMinMs = DEFAULT_PRICE_POINT_MS,
): Promise<{ events: number; markets: number; pricePoints: number }> {
  // ON CONFLICT cannot touch the same row twice in one statement.
  const byId = new Map<string, NormalizedEvent>();
  for (const e of events) byId.set(e.venueEventId, e);
  const list = [...byId.values()];
  if (list.length === 0) return { events: 0, markets: 0, pricePoints: 0 };

  const eventRows = list.map((e) => ({
    venue_event_id: e.venueEventId,
    provider: eventProvider(venue, e),
    round: e.round ?? null,
    title: e.title,
    category: (e.category || "other").toLowerCase(),
    image_url: e.imageUrl ?? null,
    rules: e.rules ?? null,
    resolution_source: e.resolutionSource ?? null,
    close_time: e.closeTime ?? null,
    status: e.status,
    is_multi: e.isMulti,
    volume_24h: (e.volume24h ?? sumMarkets(e.markets, (m) => m.volume24h)).toString(),
    volume: (e.volume ?? sumMarkets(e.markets, (m) => m.volume)).toString(),
    meta: e.meta ?? {},
  }));

  return withTx(db, async (tx) => {
    const ev = await tx.query<{ id: string; venue_event_id: string; is_multi: boolean }>(
      `insert into events (venue_id, venue_event_id, provider, round, title, category, image_url, rules, resolution_source,
                           close_time, status, is_multi, volume_24h_micros, volume_micros, meta, updated_at)
       select $1, r.venue_event_id, coalesce(r.provider, ''), r.round, r.title, r.category, r.image_url, r.rules, r.resolution_source,
              r.close_time::timestamptz, r.status, r.is_multi, r.volume_24h::bigint, r.volume::bigint,
              coalesce(r.meta, '{}'::jsonb), $3
         from jsonb_to_recordset($2::jsonb) as r(
              venue_event_id text, provider text, round jsonb, title text, category text, image_url text, rules text, resolution_source text,
              close_time text, status text, is_multi boolean, volume_24h text, volume text, meta jsonb)
       on conflict (venue_id, venue_event_id) do update set
         provider          = case when excluded.provider <> '' then excluded.provider else events.provider end,
         round             = coalesce(excluded.round, events.round),
         -- crew markets: the creator's wording (written by the API) wins over the 64-byte on-chain name
         title             = case when events.creator_user_id is not null then events.title else excluded.title end,
         category          = case when events.creator_user_id is not null then events.category else excluded.category end,
         image_url         = coalesce(excluded.image_url, events.image_url),
         rules             = case when events.creator_user_id is not null then coalesce(events.rules, excluded.rules)
                                  else coalesce(excluded.rules, events.rules) end,
         resolution_source = coalesce(excluded.resolution_source, events.resolution_source),
         close_time        = coalesce(excluded.close_time, events.close_time),
         -- a resolution is final
         status            = case when events.status = 'resolved' then events.status else excluded.status end,
         is_multi          = excluded.is_multi,
         volume_24h_micros = excluded.volume_24h_micros,
         volume_micros     = excluded.volume_micros,
         meta              = events.meta || excluded.meta,
         updated_at        = excluded.updated_at
       returning id, venue_event_id, is_multi`,
      [venue, toJson(eventRows), now],
    );
    const eventId = new Map(ev.rows.map((r) => [r.venue_event_id, r.id]));

    const seenMarket = new Set<string>();
    const marketRows: Record<string, unknown>[] = [];
    for (const e of list) {
      const id = eventId.get(e.venueEventId);
      if (!id) continue;
      for (const m of e.markets) {
        if (seenMarket.has(m.venueMarketId)) continue;
        seenMarket.add(m.venueMarketId);
        marketRows.push({
          event_id: id,
          venue_market_id: m.venueMarketId,
          title: m.title,
          resolution_rules: m.resolutionRules ?? null,
          resolution_source: m.resolutionSource ?? null,
          close_time: m.closeTime ?? e.closeTime ?? null,
          status: m.status,
          result: m.result ?? null,
          yes_price: s(m.yesPrice),
          no_price: s(m.noPrice),
          yes_bid: s(m.yesBid),
          no_bid: s(m.noBid),
          volume_24h: (m.volume24h ?? 0n).toString(),
          volume: (m.volume ?? 0n).toString(),
          liquidity: s(m.liquidity),
          meta: m.meta ?? {},
        });
      }
    }

    let marketIds: string[] = [];
    if (marketRows.length > 0) {
      const mk = await tx.query<{ id: string }>(
        `insert into markets (event_id, venue_id, venue_market_id, title, resolution_rules, resolution_source,
                              close_time, status, result, yes_price_micros, no_price_micros, yes_bid_micros,
                              no_bid_micros, volume_24h_micros, volume_micros, liquidity_micros, meta, updated_at)
         select r.event_id::uuid, $1, r.venue_market_id, r.title, r.resolution_rules, r.resolution_source,
                r.close_time::timestamptz, r.status, r.result, r.yes_price::bigint, r.no_price::bigint,
                r.yes_bid::bigint, r.no_bid::bigint, r.volume_24h::bigint, r.volume::bigint, r.liquidity::bigint,
                coalesce(r.meta, '{}'::jsonb), $3
           from jsonb_to_recordset($2::jsonb) as r(
                event_id text, venue_market_id text, title text, resolution_rules text, resolution_source text,
                close_time text, status text, result text, yes_price text, no_price text, yes_bid text,
                no_bid text, volume_24h text, volume text, liquidity text, meta jsonb)
         on conflict (venue_id, venue_market_id) do update set
           event_id          = excluded.event_id,
           title             = case when exists (select 1 from pm_amm_markets pm where pm.market_id = markets.id)
                                    then markets.title else excluded.title end,
           resolution_rules  = coalesce(excluded.resolution_rules, markets.resolution_rules),
           resolution_source = coalesce(excluded.resolution_source, markets.resolution_source),
           close_time        = coalesce(excluded.close_time, markets.close_time),
           status            = case when markets.status = 'resolved' then markets.status else excluded.status end,
           result            = coalesce(markets.result, excluded.result),
           yes_price_micros  = coalesce(excluded.yes_price_micros, markets.yes_price_micros),
           no_price_micros   = coalesce(excluded.no_price_micros, markets.no_price_micros),
           yes_bid_micros    = coalesce(excluded.yes_bid_micros, markets.yes_bid_micros),
           no_bid_micros     = coalesce(excluded.no_bid_micros, markets.no_bid_micros),
           volume_24h_micros = excluded.volume_24h_micros,
           volume_micros     = excluded.volume_micros,
           liquidity_micros  = coalesce(excluded.liquidity_micros, markets.liquidity_micros),
           meta              = markets.meta || excluded.meta,
           updated_at        = excluded.updated_at
         returning id`,
        [venue, toJson(marketRows), now],
      );
      marketIds = mk.rows.map((r) => r.id);
    }

    // "Many answers" events list the most likely answer first.
    const multi = ev.rows.filter((r) => r.is_multi).map((r) => r.id);
    if (multi.length > 0) {
      await tx.query(
        `update markets m set sort_order = o.rn
           from (select id, (row_number() over (partition by event_id
                                                order by yes_price_micros desc nulls last, title, id))::int - 1 as rn
                   from markets where event_id = any($1::uuid[])) o
          where m.id = o.id and m.sort_order is distinct from o.rn`,
        [multi],
      );
    }

    const pricePoints = await writePricePoints(tx, marketIds, now, pricePointMinMs);
    return { events: ev.rows.length, markets: marketIds.length, pricePoints };
  });
}

/**
 * One point per market, only when the price differs from the last point and
 * that point is at least `minMs` old (or there is none yet).
 */
export async function writePricePoints(q: Queryable, marketIds: string[], now: Date, minMs = DEFAULT_PRICE_POINT_MS): Promise<number> {
  if (marketIds.length === 0) return 0;
  const r = await q.query(
    `insert into price_points (market_id, ts, yes_price_micros)
     select m.id, $2::timestamptz, m.yes_price_micros
       from markets m
       left join lateral (select p.ts, p.yes_price_micros from price_points p
                           where p.market_id = m.id order by p.ts desc limit 1) lp on true
      where m.id = any($1::uuid[])
        and m.yes_price_micros is not null
        and (lp.ts is null
             or (lp.yes_price_micros <> m.yes_price_micros
                 and lp.ts <= $2::timestamptz - ($3::bigint * interval '1 millisecond')))
     on conflict do nothing`,
    [marketIds, now, String(minMs)],
  );
  return r.rowCount ?? 0;
}

/** prev_yes_price = the price ~24h ago: last point at or before now-24h, else our oldest point. */
export async function refreshPrevPrices(q: Queryable, venue: VenueId, now: Date): Promise<number> {
  const r = await q.query(
    `update markets m set prev_yes_price_micros = p.price
       from (select m2.id,
                    coalesce(
                      (select pp.yes_price_micros from price_points pp
                        where pp.market_id = m2.id and pp.ts <= $2::timestamptz - interval '24 hours'
                        order by pp.ts desc limit 1),
                      (select pp.yes_price_micros from price_points pp
                        where pp.market_id = m2.id order by pp.ts asc limit 1)) as price
               from markets m2 where m2.venue_id = $1 and m2.status = 'open') p
      where m.id = p.id and p.price is not null and m.prev_yes_price_micros is distinct from p.price`,
    [venue, now],
  );
  return r.rowCount ?? 0;
}

/** Coverage (SPEC §9): what the venue says is active vs. what we hold as open. */
export async function snapshotCoverage(db: Queryable, adapter: VenueAdapter, now: Date, log: Logger = silentLogger): Promise<CoverageRow> {
  const r = await db.query<{ indexed: bigint; vol_markets: bigint | null; vol_events: bigint | null }>(
    // Demo events (World mock) never count as coverage or volume.
    `select (select count(*) from markets m join events e on e.id = m.event_id
              where m.venue_id = $1 and m.status = 'open' and ${NOT_DEMO}) as indexed,
            (select sum(m.volume_micros)::bigint from markets m join events e on e.id = m.event_id
              where m.venue_id = $1 and m.status = 'open' and ${NOT_DEMO}) as vol_markets,
            (select sum(e.volume_micros)::bigint from events e where e.venue_id = $1 and e.status = 'open' and ${NOT_DEMO}) as vol_events`,
    [adapter.id],
  );
  const row = r.rows[0];
  const indexed = Number(row?.indexed ?? 0n);
  const vm = row?.vol_markets ?? 0n;
  const ve = row?.vol_events ?? 0n;
  const volumeIndexed = vm > ve ? vm : ve;

  let totalActive = indexed;
  let volumeTotal = volumeIndexed;
  if (adapter.countActive) {
    try {
      const c = await adapter.countActive();
      totalActive = c.markets;
      if (c.volume !== undefined) volumeTotal = c.volume;
    } catch (e) {
      log.warn("countActive failed; coverage falls back to indexed", { venue: adapter.id, error: errMsg(e) });
    }
  }
  const bySource = await countBySource(db, adapter.id);
  await db.query(
    `insert into coverage_snapshots (venue_id, total_active, indexed, volume_total_micros, volume_indexed_micros, by_source, ts)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [adapter.id, totalActive, indexed, volumeTotal.toString(), volumeIndexed.toString(), toJson(bySource), now],
  );
  return { totalActive, indexed, volumeTotal, volumeIndexed };
}

/**
 * Events that left the venue's active list. Those somebody holds are re-read
 * first (the redeem keeper needs their result), then the rest, up to `limit`.
 * Whatever is still stale afterwards is marked closed. Short rounds (`round`
 * set) are not in the full listing: refreshRounds owns them.
 */
async function reconcileDisappeared(
  db: Db,
  adapter: VenueAdapter,
  startedAt: Date,
  now: () => Date,
  limit: number,
  pricePointMinMs: number,
  log: Logger,
  cache?: EventCache,
): Promise<{ rechecked: number; closed: number }> {
  const cand = await db.query<{ id: string; venue_event_id: string }>(
    `select e.id, e.venue_event_id
       from events e
      where e.venue_id = $1 and e.updated_at < $2 and e.round is null
        and (e.status = 'open'
             or (e.status = 'closed' and exists (
                   select 1 from markets m join positions p on p.market_id = m.id
                    where m.event_id = e.id and p.shares > 0)))
      order by exists (select 1 from markets m join positions p on p.market_id = m.id
                        where m.event_id = e.id and p.shares > 0) desc,
               e.updated_at asc
      limit $3`,
    [adapter.id, startedAt, limit],
  );

  let rechecked = 0;
  for (const c of cand.rows) {
    try {
      const fresh = await adapter.getEvent(c.venue_event_id);
      rechecked++;
      if (fresh) {
        await upsertEvents(db, adapter.id, [fresh], now(), pricePointMinMs);
        cache?.remember([fresh]);
      }
    } catch (e) {
      log.warn("getEvent failed during recheck", { venue: adapter.id, event: c.venue_event_id, error: errMsg(e) });
    }
  }

  const closed = await withTx(db, async (tx) => {
    const r = await tx.query<{ id: string; venue_event_id: string }>(
      `update events set status = 'closed', updated_at = $3
        where venue_id = $1 and status = 'open' and updated_at < $2 and round is null returning id, venue_event_id`,
      [adapter.id, startedAt, now()],
    );
    const ids = r.rows.map((x) => x.id);
    // Closed here, not by a listing: the next listing must rewrite it if it comes back.
    for (const x of r.rows) cache?.forget(adapter.id, x.venue_event_id);
    if (ids.length > 0) {
      await tx.query(`update markets set status = 'closed', updated_at = $2 where event_id = any($1::uuid[]) and status = 'open'`, [
        ids,
        now(),
      ]);
    }
    return ids.length;
  });
  return { rechecked, closed };
}

/** One full sync of a venue: list → upsert → close what disappeared → 24h price → coverage. */
export async function syncVenue(db: Db, adapter: VenueAdapter, opts: SyncOptions = {}): Promise<SyncResult> {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? silentLogger;
  const batchSize = opts.batchSize ?? DEFAULT_BATCH;
  const ppMs = opts.pricePointMinMs ?? DEFAULT_PRICE_POINT_MS;
  const startedAt = now();
  const out: SyncResult = { venue: adapter.id, events: 0, markets: 0, pricePoints: 0, rechecked: 0, closed: 0, complete: false };

  const seen = new Set<string>();
  let batch: NormalizedEvent[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const r = await writeBatch(db, adapter.id, batch, now(), ppMs, opts.cache);
    out.events += r.events;
    out.markets += r.markets;
    out.pricePoints += r.pricePoints;
    out.unchanged = (out.unchanged ?? 0) + r.unchanged;
    batch = [];
    // Coverage grows chunk by chunk (throttled), not only after a full pass.
    await opts.coverage?.maybeWrite(db, adapter.id, now()).catch((e: unknown) => log.warn("coverage write failed", { venue: adapter.id, error: errMsg(e) }));
  };

  try {
    for await (const raw of adapter.listEvents({ signal: opts.signal })) {
      if (opts.signal?.aborted) break;
      if (raw.venue !== adapter.id || seen.has(raw.venueEventId)) continue;
      seen.add(raw.venueEventId);
      const ev = dropForbidden(adapter.id, raw);
      if (!ev) continue;
      batch.push(ev);
      if (batch.length >= batchSize) await flush();
    }
    await flush();
    // An empty or interrupted listing is not evidence that every market closed.
    out.complete = !opts.signal?.aborted && seen.size > 0;
  } catch (e) {
    await flush().catch(() => {});
    if (opts.signal?.aborted) log.info("sync interrupted by shutdown", { venue: adapter.id, events: out.events });
    else log.error("listEvents failed; sync is partial", { venue: adapter.id, events: out.events, error: errMsg(e) });
  }

  if (out.complete) {
    const r = await reconcileDisappeared(db, adapter, startedAt, now, opts.recheckLimit ?? 20, ppMs, log, opts.cache);
    out.rechecked = r.rechecked;
    out.closed = r.closed;
    await refreshPrevPrices(db, adapter.id, now());
    out.coverage = await snapshotCoverage(db, adapter, now(), log);
  }
  log.info("sync done", { ...out });
  return out;
}

export interface LaneResult {
  venue: VenueId;
  lane: ListLane;
  listed: number;
  events: number;
  unchanged: number;
}

/**
 * One pass over a prioritised lane (hot / new / rounds): upsert what changed, touch the
 * rest. Never closes anything — a lane is a slice of the catalogue, not all of it.
 */
export async function syncLane(db: Db, adapter: VenueAdapter, lane: ListLane, opts: SyncOptions = {}): Promise<LaneResult> {
  const now = opts.now ?? (() => new Date());
  const ppMs = opts.pricePointMinMs ?? DEFAULT_PRICE_POINT_MS;
  const out: LaneResult = { venue: adapter.id, lane, listed: 0, events: 0, unchanged: 0 };
  const byId = new Map<string, NormalizedEvent>();
  for await (const raw of adapter.listEvents({ lane, signal: opts.signal })) {
    if (opts.signal?.aborted) break;
    if (raw.venue !== adapter.id) continue;
    const ev = dropForbidden(adapter.id, raw);
    if (ev) byId.set(ev.venueEventId, ev);
  }
  const list = [...byId.values()];
  out.listed = list.length;
  for (let i = 0; i < list.length; i += DEFAULT_BATCH) {
    const r = await writeBatch(db, adapter.id, list.slice(i, i + DEFAULT_BATCH), now(), ppMs, opts.cache);
    out.events += r.events;
    out.unchanged += r.unchanged;
  }
  return out;
}

export interface RoundsResult extends LaneResult {
  /** Open rounds past their close time, marked closed without waiting for the venue. */
  expired: number;
  /** Rounds re-read one by one (overdue, or closed and still waiting for a result). */
  rechecked: number;
}

/**
 * Short up/down rounds (Jupiter Forecast) live 5–15 minutes, so they get their own fast
 * loop: (1) list live rounds; (2) close every open round whose close time has passed (no
 * request needed: trading stops at close); (3) re-read held rounds still without a result so
 * the settle keeper and the win/loss screens see it promptly (capped by `recheckLimit`).
 */
export async function refreshRounds(db: Db, adapter: VenueAdapter, opts: SyncOptions & { graceMs?: number } = {}): Promise<RoundsResult> {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? silentLogger;
  const ppMs = opts.pricePointMinMs ?? DEFAULT_PRICE_POINT_MS;
  const limit = opts.recheckLimit ?? 3;
  let lane: LaneResult = { venue: adapter.id, lane: "rounds", listed: 0, events: 0, unchanged: 0 };
  try {
    lane = await syncLane(db, adapter, "rounds", opts);
  } catch (e) {
    if (!opts.signal?.aborted) log.warn("rounds listing failed", { venue: adapter.id, error: errMsg(e) });
  }

  const expired = await withTx(db, async (tx) => {
    const r = await tx.query<{ id: string; venue_event_id: string }>(
      `update events set status = 'closed', updated_at = $2
        where venue_id = $1 and round is not null and status = 'open'
          and close_time <= $2::timestamptz - ($3::bigint * interval '1 millisecond')
        returning id, venue_event_id`,
      [adapter.id, now(), String(opts.graceMs ?? 0)],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length > 0) {
      await tx.query(`update markets set status = 'closed', updated_at = $2 where event_id = any($1::uuid[]) and status = 'open'`, [ids, now()]);
    }
    for (const x of r.rows) opts.cache?.forget(adapter.id, x.venue_event_id);
    return ids.length;
  });

  // Closed, no result yet, and somebody holds it (only then does a result matter: settlement,
  // win/loss screen). Least recently re-read first, so a round the venue leaves "resolving" for
  // long cannot starve the others; `limit` caps the requests per cycle.
  const due = await db.query<{ venue_event_id: string }>(
    `select e.venue_event_id
       from events e
      where e.venue_id = $1 and e.round is not null and e.status = 'closed'
        and exists (select 1 from markets m join positions p on p.market_id = m.id where m.event_id = e.id and p.shares > 0)
      order by e.updated_at asc
      limit $2`,
    [adapter.id, limit],
  );
  let rechecked = 0;
  for (const row of due.rows) {
    if (opts.signal?.aborted) break;
    try {
      const fresh = await adapter.getEvent(row.venue_event_id);
      rechecked++;
      if (fresh) {
        await upsertEvents(db, adapter.id, [fresh], now(), ppMs);
        opts.cache?.remember([fresh]);
      } else {
        await touchEvents(db, adapter.id, [row.venue_event_id], now()); // rotate to the back
      }
    } catch (e) {
      log.warn("round recheck failed", { venue: adapter.id, event: row.venue_event_id, error: errMsg(e) });
    }
  }
  await opts.coverage?.maybeWrite(db, adapter.id, now()).catch((e: unknown) => log.warn("coverage write failed", { venue: adapter.id, error: errMsg(e) }));
  return { ...lane, expired, rechecked };
}
