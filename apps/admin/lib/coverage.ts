import type { Queryable } from "./db";
import { ratioBps, toBigInt } from "./format";

export const COVERAGE_GOAL_BPS = 8_000; // SPEC §9: ≥ 80% overall

export interface SnapshotRow {
  venue_id: string;
  venue_name: string;
  enabled: boolean;
  total_active: number;
  indexed: number;
  volume_total_micros: string;
  volume_indexed_micros: string;
  ts: Date;
}

export interface CoverageLine {
  venueId: string;
  venueName: string;
  enabled: boolean;
  indexed: number;
  total: number;
  countBps: number | null;
  volumeIndexedMicros: string;
  volumeTotalMicros: string;
  volumeBps: number | null;
  ts: Date;
}

export function toCoverageLine(r: SnapshotRow): CoverageLine {
  return {
    venueId: r.venue_id,
    venueName: r.venue_name,
    enabled: r.enabled,
    indexed: r.indexed,
    total: r.total_active,
    countBps: ratioBps(r.indexed, r.total_active),
    volumeIndexedMicros: r.volume_indexed_micros,
    volumeTotalMicros: r.volume_total_micros,
    volumeBps: ratioBps(r.volume_indexed_micros, r.volume_total_micros),
    ts: r.ts,
  };
}

export interface CoverageTotals {
  indexed: number;
  total: number;
  countBps: number | null;
  volumeIndexedMicros: string;
  volumeTotalMicros: string;
  volumeBps: number | null;
  countMeetsGoal: boolean | null;
  volumeMeetsGoal: boolean | null;
}

export function coverageTotals(lines: CoverageLine[]): CoverageTotals {
  let indexed = 0;
  let total = 0;
  let vi = 0n;
  let vt = 0n;
  for (const l of lines) {
    indexed += l.indexed;
    total += l.total;
    vi += toBigInt(l.volumeIndexedMicros)!;
    vt += toBigInt(l.volumeTotalMicros)!;
  }
  const countBps = ratioBps(indexed, total);
  const volumeBps = ratioBps(vi, vt);
  return {
    indexed,
    total,
    countBps,
    volumeIndexedMicros: vi.toString(),
    volumeTotalMicros: vt.toString(),
    volumeBps,
    countMeetsGoal: countBps === null ? null : countBps >= COVERAGE_GOAL_BPS,
    volumeMeetsGoal: volumeBps === null ? null : volumeBps >= COVERAGE_GOAL_BPS,
  };
}

const COLS = `s.venue_id, v.name as venue_name, v.enabled, s.total_active, s.indexed,
              s.volume_total_micros::text as volume_total_micros, s.volume_indexed_micros::text as volume_indexed_micros, s.ts`;

export async function loadLatestCoverage(db: Queryable): Promise<CoverageLine[]> {
  const r = await db.query<SnapshotRow>(
    `select distinct on (s.venue_id) ${COLS}
       from coverage_snapshots s join venues v on v.id = s.venue_id
      order by s.venue_id, s.ts desc, s.id desc`,
  );
  return r.rows.map(toCoverageLine);
}

export async function loadCoverageHistory(db: Queryable, perVenue = 24): Promise<CoverageLine[]> {
  const r = await db.query<SnapshotRow>(
    `select venue_id, venue_name, enabled, total_active, indexed, volume_total_micros, volume_indexed_micros, ts from (
       select ${COLS}, row_number() over (partition by s.venue_id order by s.ts desc, s.id desc) as rn
         from coverage_snapshots s join venues v on v.id = s.venue_id
     ) x where rn <= $1 order by venue_id, ts desc`,
    [perVenue],
  );
  return r.rows.map(toCoverageLine);
}

export interface OpenCount {
  key: string;
  events: number;
  markets: number;
}

export async function loadOpenCounts(db: Queryable): Promise<{ byVenue: OpenCount[]; byCategory: OpenCount[] }> {
  const q = (col: string) => `
    select k as key, sum(events)::int as events, sum(markets)::int as markets from (
      select ${col} as k, count(*) as events, 0 as markets from events e where e.status = 'open' group by 1
      union all
      select ${col} as k, 0, count(*) from markets m join events e on e.id = m.event_id where m.status = 'open' group by 1
    ) x group by k order by markets desc, k`;
  const venue = await db.query<OpenCount>(q("e.venue_id"));
  const cat = await db.query<OpenCount>(q("e.category"));
  // Venues with nothing open still get a row.
  const all = await db.query<{ id: string }>("select id from venues order by id");
  const byVenue = [...venue.rows];
  for (const v of all.rows) if (!byVenue.some((x) => x.key === v.id)) byVenue.push({ key: v.id, events: 0, markets: 0 });
  return { byVenue, byCategory: cat.rows };
}
