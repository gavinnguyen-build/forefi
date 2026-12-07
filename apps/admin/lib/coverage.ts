import type { Queryable } from "./db";

/**
 * Coverage = how many markets people can trade here, per source. Counted from our own index:
 * no share of an outside catalogue, no industry-wide %.
 *
 * Source of the number, per source: the indexer's latest `coverage_snapshots.by_source`, else a live count of
 * open markets in `events` / `markets` grouped by `events.provider`.
 */
export type Source = "polymarket" | "forecast" | "crew" | "world";

export const SOURCES: { source: Source; label: string }[] = [
  { source: "polymarket", label: "Polymarket" },
  { source: "forecast", label: "Forecast" },
  { source: "crew", label: "Crew" },
  { source: "world", label: "World" },
];

/** `events.provider` (and `by_source` keys) → source. */
export const PROVIDER_SOURCE: Record<string, Source> = {
  polymarket: "polymarket",
  bisonfi: "forecast",
  forecast: "forecast",
  crew: "crew",
  world: "world",
};

/** Same mapping in SQL, on `events e`; old rows without a provider fall back to their venue. */
const SOURCE_SQL = `coalesce(nullif(e.provider, ''), case e.venue_id when 'pm_amm' then 'crew' when 'world' then 'world' when 'jupiter' then 'polymarket' end)`;

/** A `by_source` value: a count, or `{markets: n}`. */
export function snapshotCount(v: unknown): number | null {
  const raw = v !== null && typeof v === "object" ? ((v as Record<string, unknown>).markets ?? (v as Record<string, unknown>).tradable) : v;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  return null;
}

export interface SnapshotRow {
  venue_id: string;
  by_source: unknown;
  ts: Date;
}

export interface Counted {
  markets: number;
  ts: Date | null;
}

/** Newest value per source across the venues' snapshots. */
export function latestBySource(rows: SnapshotRow[]): Map<Source, Counted> {
  const out = new Map<Source, Counted>();
  for (const r of rows) {
    const by = r.by_source !== null && typeof r.by_source === "object" ? (r.by_source as Record<string, unknown>) : {};
    for (const [key, value] of Object.entries(by)) {
      const source = PROVIDER_SOURCE[key];
      const n = snapshotCount(value);
      if (!source || n === null) continue;
      const seen = out.get(source);
      if (!seen || (seen.ts && r.ts > seen.ts)) out.set(source, { markets: n, ts: r.ts });
    }
  }
  return out;
}

export interface SourceLine {
  source: Source;
  label: string;
  /** What the app shows. */
  markets: number;
  updatedAt: Date | null;
  from: "snapshot" | "index" | "none";
  /** Live count of open markets in our index, for comparison. */
  indexed: number;
}

export function sourceLines(snapshots: Map<Source, Counted>, live: Map<Source, Counted>): SourceLine[] {
  return SOURCES.map(({ source, label }) => {
    const snap = snapshots.get(source);
    const idx = live.get(source);
    if (snap) return { source, label, markets: snap.markets, updatedAt: snap.ts, from: "snapshot", indexed: idx?.markets ?? 0 };
    if (idx) return { source, label, markets: idx.markets, updatedAt: idx.ts, from: "index", indexed: idx.markets };
    return { source, label, markets: 0, updatedAt: null, from: "none", indexed: 0 };
  });
}

export const coverageTotal = (lines: SourceLine[]) => lines.reduce((n, l) => n + l.markets, 0);

export async function loadLiveCounts(db: Queryable): Promise<Map<Source, Counted>> {
  const r = await db.query<{ source: string | null; n: number; ts: Date | null }>(
    `select ${SOURCE_SQL} as source, count(*)::int as n, max(m.updated_at) as ts
       from markets m join events e on e.id = m.event_id
      where m.status = 'open' and e.status = 'open' and (e.close_time is null or e.close_time > now())
      group by 1`,
  );
  const out = new Map<Source, Counted>();
  for (const row of r.rows) {
    const source = row.source ? PROVIDER_SOURCE[row.source] : undefined;
    if (source) out.set(source, { markets: row.n, ts: row.ts });
  }
  return out;
}

export async function loadSourceCoverage(db: Queryable): Promise<SourceLine[]> {
  const snaps = await db.query<SnapshotRow>(
    `select distinct on (venue_id) venue_id, by_source, ts from coverage_snapshots
      where by_source <> '{}'::jsonb order by venue_id, ts desc, id desc`,
  );
  return sourceLines(latestBySource(snaps.rows), await loadLiveCounts(db));
}

export interface HistoryRow {
  venueId: string;
  ts: Date;
  counts: Partial<Record<Source, number>>;
}

export async function loadCoverageHistory(db: Queryable, limit = 24): Promise<HistoryRow[]> {
  const r = await db.query<SnapshotRow>(
    `select venue_id, by_source, ts from coverage_snapshots where by_source <> '{}'::jsonb order by ts desc, id desc limit $1`,
    [limit],
  );
  return r.rows.map((row) => ({ venueId: row.venue_id, ts: row.ts, counts: Object.fromEntries([...latestBySource([row])].map(([s, c]) => [s, c.markets])) }));
}

export interface OpenCount {
  key: string;
  events: number;
  markets: number;
}

export async function loadOpenCounts(db: Queryable): Promise<{ bySource: OpenCount[]; byCategory: OpenCount[] }> {
  const q = (col: string) => `
    select k as key, sum(events)::int as events, sum(markets)::int as markets from (
      select ${col} as k, count(*) as events, 0 as markets from events e where e.status = 'open' group by 1
      union all
      select ${col} as k, 0, count(*) from markets m join events e on e.id = m.event_id where m.status = 'open' group by 1
    ) x group by k order by markets desc, k`;
  const src = await db.query<OpenCount>(q(SOURCE_SQL));
  const cat = await db.query<OpenCount>(q("e.category"));
  const label = (k: string | null) => SOURCES.find((s) => s.source === (k ? PROVIDER_SOURCE[k] : undefined))?.label ?? k ?? "(none)";
  const bySource = src.rows.map((r) => ({ ...r, key: label(r.key) }));
  // Every source gets a row, even with nothing open.
  for (const s of SOURCES) if (!bySource.some((x) => x.key === s.label)) bySource.push({ key: s.label, events: 0, markets: 0 });
  return { bySource, byCategory: cat.rows };
}
