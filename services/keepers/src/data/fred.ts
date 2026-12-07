/**
 * Economy crew markets from FRED (docs/venues/fred.md; fixtures in test/fixtures/fred/).
 *
 *  GET {FRED_API_URL}/fred/series/observations?series_id&api_key&file_type=json&observation_start&observation_end
 *      [&realtime_start=1776-07-04&realtime_end=9999-12-31]   (all vintages: one row per real-time period)
 *  → { observations: [{ realtime_start, realtime_end, date, value: "4.00" }] }   (value is a string; "." / "" = none)
 *
 * Series (apps/api crew_data/econ.py builds the same specs):
 *  - DFEDTARU: the level for date D+1 after an FOMC decision day (FRED shows the new level from D+1).
 *  - UNRATE: FIRST release of the month (the earliest vintage) — later revisions don't count.
 *  - CPI_YOY: CPIAUCNS (not seasonally adjusted, not revised): (idx[M] / idx[M−12] − 1)·100, half up to 1 decimal.
 * ⚠ FRED's API terms forbid use "in connection with … gambling" — legal must clear it before production (D6).
 */
import type { SettledByEcon } from "@forefi/shared-types";
import { beyond, isDecimal, parseSigned } from "./decimal.js";
import type { DataDecision } from "./types.js";

export const DEFAULT_FRED_URL = "https://api.stlouisfed.org";

export interface FredObs {
  date: string;
  value: string;
  realtime_start?: string;
  realtime_end?: string;
}

const has = (o: FredObs | undefined): o is FredObs => !!o && isDecimal(o.value);

/** (a / b − 1) × 100 rounded half up (away from zero) to 1 decimal, exact on decimal strings. */
export function yoyPct(now: string, yearAgo: string): string {
  const a = parseSigned(now);
  const b = parseSigned(yearAgo);
  if (b.int <= 0n) throw new Error("bad base index");
  const s = Math.max(a.scale, b.scale);
  const A = a.int * 10n ** BigInt(s - a.scale);
  const B = b.int * 10n ** BigInt(s - b.scale);
  const num = 1000n * (A - B); // tenths of a percent × B
  const neg = num < 0n;
  const abs = neg ? -num : num;
  let q = abs / B;
  if (2n * (abs % B) >= B) q += 1n;
  const t = neg ? -q : q;
  const sign = t < 0n ? "-" : "";
  const u = t < 0n ? -t : t;
  return `${sign}${u / 10n}.${u % 10n}`;
}

function monthsBack(period: string, n: number): string {
  const [y, m] = period.split("-").map(Number) as [number, number];
  const idx = y * 12 + (m - 1) - n;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}-01`;
}

/** What to fetch for a spec: series, observation range, and whether every vintage is needed. */
export function fredQuery(sb: SettledByEcon): { seriesId: string; start: string; end: string; vintages: boolean } {
  if (sb.seriesId === "CPI_YOY") return { seriesId: "CPIAUCNS", start: monthsBack(sb.period, 12), end: sb.period, vintages: false };
  return { seriesId: sb.seriesId, start: sb.period, end: sb.period, vintages: sb.seriesId === "UNRATE" };
}

/** Pure decision from the observations returned for `fredQuery(sb)`. */
export function decideEcon(sb: SettledByEcon, obs: FredObs[] | null, meta: { url: string; fetchedAt: string }): DataDecision {
  if (!obs) return { kind: "wait", why: "no_data" };
  if (!isDecimal(sb.value)) return { kind: "wait", why: "bad_spec" };
  let value: string;
  const evidence: Record<string, unknown> = { source: "fred", seriesId: sb.seriesId, period: sb.period, op: sb.op, threshold: sb.value, url: meta.url, fetchedAt: meta.fetchedAt };
  if (sb.seriesId === "CPI_YOY") {
    const cur = obs.find((o) => o.date === sb.period);
    const base = obs.find((o) => o.date === monthsBack(sb.period, 12));
    if (!has(cur) || !has(base)) return { kind: "wait", why: "no_data" };
    value = yoyPct(cur.value, base.value);
    Object.assign(evidence, { fredSeries: "CPIAUCNS", index: cur.value, indexYearAgo: base.value, yoy: value });
  } else {
    // Earliest vintage first: for UNRATE this is the first release; DFEDTARU has a single row.
    const rows = obs.filter((o) => o.date === sb.period && has(o)).sort((x, y) => (x.realtime_start ?? "").localeCompare(y.realtime_start ?? ""));
    const first = rows[0];
    if (!first) return { kind: "wait", why: "no_data" };
    value = first.value;
    Object.assign(evidence, { fredSeries: sb.seriesId, value, realtimeStart: first.realtime_start ?? null });
  }
  return { kind: "resolve", outcome: beyond(value, sb.op, sb.value) ? "yes" : "no", evidence: { ...evidence, value } };
}

export interface EconSource {
  observations(sb: SettledByEcon, now: Date): Promise<{ obs: FredObs[] | null; url: string }>;
}

export function createFred(cfg: { url?: string; apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): EconSource {
  const base = (cfg.url || DEFAULT_FRED_URL).replace(/\/+$/, "");
  const f = cfg.fetchImpl ?? fetch;
  return {
    async observations(sb) {
      const q = fredQuery(sb);
      const params = new URLSearchParams({ series_id: q.seriesId, file_type: "json", observation_start: q.start, observation_end: q.end });
      if (q.vintages) {
        params.set("realtime_start", "1776-07-04");
        params.set("realtime_end", "9999-12-31");
      }
      const url = `${base}/fred/series/observations?${params.toString()}`; // evidence: no key in it
      if (!cfg.apiKey) return { obs: null, url };
      params.set("api_key", cfg.apiKey);
      const res = await f(`${base}/fred/series/observations?${params.toString()}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000) });
      // Never echo the request: the key is in the query string.
      if (!res.ok) throw new Error(`fred observations → ${res.status}`);
      const body = (await res.json()) as { observations?: FredObs[] };
      const obs = (body.observations ?? []).map((o) => ({ ...o, value: String(o.value ?? "") }));
      return { obs: obs.length ? obs : null, url };
    },
  };
}
