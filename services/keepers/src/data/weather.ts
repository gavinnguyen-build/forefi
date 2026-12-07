/**
 * Weather crew markets from Open-Meteo's Historical Weather API (docs/venues/weather.md — every fact there is from
 * the real docs/source or a live call; fixtures in test/fixtures/weather/).
 *
 *  GET {archive}/v1/archive?latitude&longitude&start_date=D&end_date=D&daily=temperature_2m_max,precipitation_sum
 *      &timezone=<zone>&models=ecmwf_ifs[&apikey=…]
 *  → { utc_offset_seconds, latitude, longitude, daily_units, daily: { time: [D], temperature_2m_max: [24.5|null],
 *      precipitation_sum: [1.10|null] } }   errors: { error: true, reason } (400) · 401 on customer hosts without key.
 *
 * Open-Meteo uses the zone's offset AT REQUEST TIME for the day boundaries (DST in the range is ignored), so we
 * send a fixed-offset zone (Etc/GMT∓h) when the offset on the market day differs from today's, and we check
 * `utc_offset_seconds` in the answer.
 */
import type { Outcome, SettledByWeather } from "@forefi/shared-types";
import { beyond, compareDecimal, isDecimal, parseJsonExact } from "./decimal.js";
import type { DataDecision } from "./types.js";

export const DEFAULT_ARCHIVE_URL = "https://archive-api.open-meteo.com";
export const CUSTOMER_ARCHIVE_URL = "https://customer-archive-api.open-meteo.com";
export const WEATHER_MODEL = "ecmwf_ifs";
/** Same as apps/api crew_data/weather.py READ_AFTER_DAYS: reads start 3 days after the local day ends (= resultBy). */
export const READ_AFTER_DAYS = 3;
export const RAIN_MIN_MM = "0.1";

/** Offset of `tz` at instant `t`, in seconds ("GMT+07:00" from Intl). */
export function offsetSeconds(tz: string, t: Date): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!m) return 0;
  const secs = Number(m[2]) * 3600 + Number(m[3]) * 60;
  return m[1] === "-" ? -secs : secs;
}

/** Noon of the local day, as a UTC instant: good enough to read the day's offset. */
function noonOf(date: string, tz: string): Date {
  const guess = new Date(`${date}T12:00:00Z`);
  return new Date(guess.getTime() - offsetSeconds(tz, guess) * 1000);
}

/**
 * Which `timezone` to send so that Open-Meteo's day = the place's local day `date`. null when it can't be
 * expressed (a non-whole-hour offset that differs from today's) — the market then waits and expires.
 */
export function zoneForDay(tz: string, date: string, now: Date): { zone: string; offset: number } | null {
  const want = offsetSeconds(tz, noonOf(date, tz));
  if (offsetSeconds(tz, now) === want) return { zone: tz, offset: want };
  if (want % 3600 !== 0) return null;
  const h = want / 3600;
  return { zone: h === 0 ? "Etc/GMT" : `Etc/GMT${h > 0 ? "-" : "+"}${Math.abs(h)}`, offset: want };
}

export interface WeatherReading {
  /** Exact source text of the number, or null when Open-Meteo has no value yet. */
  tempMax: string | null;
  precip: string | null;
  utcOffsetSeconds: number;
  gridLat: string;
  gridLon: string;
  url: string;
  zone: string;
  fetchedAt: string;
}

/**
 * Pure decision for one weather market given a reading (or none yet).
 *  - temp_max / precip: strictly above / below the threshold → YES; equal → NO.
 *  - rain: YES when the day's total is 0.1 mm or more.
 *  - no value, or the answer is for a different UTC offset than the local day → wait (expiry handles the rest).
 */
export function decideWeather(sb: SettledByWeather, r: WeatherReading | null, expectedOffset: number | null): DataDecision {
  if (!r) return { kind: "wait", why: "no_data" };
  if (expectedOffset !== null && r.utcOffsetSeconds !== expectedOffset) return { kind: "wait", why: "offset_mismatch" };
  const raw = sb.metric === "temp_max" ? r.tempMax : r.precip;
  if (raw === null || !isDecimal(raw)) return { kind: "wait", why: "no_data" };
  let yes: boolean;
  if (sb.metric === "rain") yes = compareDecimal(raw, RAIN_MIN_MM) >= 0;
  else {
    if (!sb.op || !sb.value || !isDecimal(sb.value)) return { kind: "wait", why: "bad_spec" };
    yes = beyond(raw, sb.op, sb.value);
  }
  const outcome: Outcome = yes ? "yes" : "no";
  return {
    kind: "resolve",
    outcome,
    evidence: {
      source: "open-meteo",
      model: WEATHER_MODEL,
      metric: sb.metric,
      date: sb.date,
      place: `${sb.place.name}, ${sb.place.country}`,
      lat: sb.place.lat,
      lon: sb.place.lon,
      value: raw,
      unit: sb.metric === "temp_max" ? "°C" : "mm",
      op: sb.metric === "rain" ? ">=" : sb.op,
      threshold: sb.metric === "rain" ? RAIN_MIN_MM : sb.value,
      utcOffsetSeconds: r.utcOffsetSeconds,
      zone: r.zone,
      gridLat: r.gridLat,
      gridLon: r.gridLon,
      url: r.url,
      fetchedAt: r.fetchedAt,
    },
  };
}

export interface WeatherSource {
  daily(sb: SettledByWeather, now: Date): Promise<{ reading: WeatherReading | null; expectedOffset: number | null }>;
}

export function createOpenMeteo(cfg: { url?: string; apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): WeatherSource {
  const base = (cfg.url || (cfg.apiKey ? CUSTOMER_ARCHIVE_URL : DEFAULT_ARCHIVE_URL)).replace(/\/+$/, "");
  const f = cfg.fetchImpl ?? fetch;
  return {
    async daily(sb, now) {
      const z = zoneForDay(sb.place.timezone, sb.date, now);
      if (!z) return { reading: null, expectedOffset: null };
      const params = new URLSearchParams({
        latitude: sb.place.lat,
        longitude: sb.place.lon,
        start_date: sb.date,
        end_date: sb.date,
        daily: "temperature_2m_max,precipitation_sum",
        timezone: z.zone,
        models: WEATHER_MODEL,
      });
      const publicUrl = `${base}/v1/archive?${params.toString()}`; // stored as evidence: never carries the key
      if (cfg.apiKey) params.set("apikey", cfg.apiKey);
      const res = await f(`${base}/v1/archive?${params.toString()}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000) });
      const text = await res.text();
      if (res.status === 400 && /out of allowed range/.test(text)) return { reading: null, expectedOffset: z.offset }; // day not reached yet
      if (!res.ok) throw new Error(`open-meteo archive → ${res.status} ${text.slice(0, 120)}`);
      const body = parseJsonExact(text) as { utc_offset_seconds?: string; latitude?: string; longitude?: string; daily?: { time?: string[]; temperature_2m_max?: (string | null)[]; precipitation_sum?: (string | null)[] } };
      const i = body.daily?.time?.indexOf(sb.date) ?? -1;
      if (i < 0) return { reading: null, expectedOffset: z.offset };
      return {
        expectedOffset: z.offset,
        reading: {
          tempMax: body.daily?.temperature_2m_max?.[i] ?? null,
          precip: body.daily?.precipitation_sum?.[i] ?? null,
          utcOffsetSeconds: Number(body.utc_offset_seconds ?? NaN),
          gridLat: String(body.latitude ?? ""),
          gridLon: String(body.longitude ?? ""),
          url: publicUrl,
          zone: z.zone,
          fetchedAt: now.toISOString(),
        },
      };
    },
  };
}
