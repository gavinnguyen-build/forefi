/** D6: crew markets settled from weather (Open-Meteo), economy (FRED) and sports (API-Sports) data. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SettledByEcon, SettledBySports, SettledByWeather } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { beyond, compareDecimal, parseJsonExact } from "../src/data/decimal.js";
import { createFred, decideEcon, type EconSource, type FredObs, fredQuery, yoyPct } from "../src/data/fred.js";
import { decideSports, type GameState, parseGame, type SportsSource } from "../src/data/sports.js";
import { createOpenMeteo, decideWeather, offsetSeconds, type WeatherReading, type WeatherSource, zoneForDay } from "../src/data/weather.js";
import { expireDue, readyAt, resolveDataDue, runResolver } from "../src/resolver.js";
import { addCrewMarket, addUser, at, createTestDb, FakeExecutor, reset, type TestDb } from "./helpers.js";

const FIX = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (p: string) => readFileSync(resolve(FIX, p), "utf8");
const meta = { url: "https://example.test/x", fetchedAt: "2026-12-07T00:00:00Z" };

describe("exact decimals", () => {
  it("compares signed decimals of any scale, equality is never 'beyond'", () => {
    expect(compareDecimal("1.10", "1.1")).toBe(0);
    expect(compareDecimal("-3.5", "-3.45")).toBe(-1);
    expect(compareDecimal("30.0", "29.99")).toBe(1);
    expect(beyond("30", ">", "30.0")).toBe(false);
    expect(beyond("29.9", "<", "30")).toBe(true);
  });
  it("keeps JSON number source text (no float round trip)", () => {
    expect(parseJsonExact('{"a":[1.10,0.00,-2.5,null]}')).toEqual({ a: ["1.10", "0.00", "-2.5", null] });
  });
});

// ───────────────────────── weather ─────────────────────────
const hanoi = { id: "1581130", name: "Hanoi", country: "Vietnam", lat: "21.0245", lon: "105.8412", timezone: "Asia/Bangkok" };
const wx = (o: Partial<SettledByWeather>): SettledByWeather => ({ kind: "weather", place: hanoi, metric: "temp_max", op: ">", value: "28", date: "2026-12-04", ...o });
const reading = (o: Partial<WeatherReading> = {}): WeatherReading => ({ tempMax: "28.2", precip: "0.00", utcOffsetSeconds: 25200, gridLat: "21.05", gridLon: "105.8", url: "u", zone: "Asia/Bangkok", fetchedAt: "t", ...o });

describe("weather decision", () => {
  it("temp above / below, equal → NO, negative thresholds", () => {
    expect(decideWeather(wx({}), reading(), 25200)).toMatchObject({ kind: "resolve", outcome: "yes" });
    expect(decideWeather(wx({ value: "28.2" }), reading(), 25200)).toMatchObject({ kind: "resolve", outcome: "no" });
    expect(decideWeather(wx({ op: "<", value: "28.2" }), reading(), 25200)).toMatchObject({ kind: "resolve", outcome: "no" });
    expect(decideWeather(wx({ op: "<", value: "-1" }), reading({ tempMax: "-1.5" }), 25200)).toMatchObject({ kind: "resolve", outcome: "yes" });
  });
  it("rain = 0.1 mm or more; precipitation thresholds in mm", () => {
    expect(decideWeather(wx({ metric: "rain", op: null, value: null }), reading({ precip: "0.10" }), 25200)).toMatchObject({ outcome: "yes" });
    expect(decideWeather(wx({ metric: "rain", op: null, value: null }), reading({ precip: "0.00" }), 25200)).toMatchObject({ outcome: "no" });
    expect(decideWeather(wx({ metric: "precip", op: ">", value: "1.1" }), reading({ precip: "1.10" }), 25200)).toMatchObject({ outcome: "no" });
    expect(decideWeather(wx({ metric: "precip", op: ">", value: "1" }), reading({ precip: "1.10" }), 25200)).toMatchObject({ outcome: "yes", evidence: { value: "1.10", unit: "mm" } });
  });
  it("missing value or a different day boundary → wait", () => {
    expect(decideWeather(wx({}), null, null)).toEqual({ kind: "wait", why: "no_data" });
    expect(decideWeather(wx({}), reading({ tempMax: null }), 25200)).toEqual({ kind: "wait", why: "no_data" });
    expect(decideWeather(wx({}), reading({ utcOffsetSeconds: 0 }), 25200)).toEqual({ kind: "wait", why: "offset_mismatch" });
  });
  it("sends a fixed offset when the market day's offset differs from today's (Open-Meteo ignores DST)", () => {
    const dec = new Date("2026-12-07T04:00:00Z");
    expect(offsetSeconds("Europe/London", new Date("2026-07-01T12:00:00Z"))).toBe(3600);
    expect(zoneForDay("Europe/London", "2026-07-01", dec)).toEqual({ zone: "Etc/GMT-1", offset: 3600 });
    expect(zoneForDay("Europe/London", "2026-12-20", dec)).toEqual({ zone: "Europe/London", offset: 0 });
    expect(zoneForDay("Asia/Bangkok", "2026-12-20", dec)).toEqual({ zone: "Asia/Bangkok", offset: 25200 });
  });
  it("client reads the real archive answer (fixture) and keeps the exact number text; the key is not in the evidence URL", async () => {
    const body = fixture("weather/archive_hanoi_ecmwf_ifs.json");
    const seen: string[] = [];
    const src = createOpenMeteo({ apiKey: "SECRET", fetchImpl: (async (u: string) => (seen.push(u), new Response(body))) as unknown as typeof fetch });
    const r = await src.daily(wx({ metric: "precip", date: "2026-12-03" }), new Date("2026-12-07T04:00:00Z"));
    expect(seen[0]).toContain("customer-archive-api.open-meteo.com");
    expect(seen[0]).toContain("apikey=SECRET");
    expect(seen[0]).toContain("models=ecmwf_ifs");
    expect(r.reading?.url).not.toContain("SECRET");
    expect(r.reading?.utcOffsetSeconds).toBe(25200);
    expect(r.reading?.precip).toMatch(/^\d+\.\d{2}$/);
  });
  it("a day not reached yet (400 out of allowed range) is 'no data', not an error", async () => {
    const body = fixture("weather/error_future_end_date.json");
    const src = createOpenMeteo({ fetchImpl: (async () => new Response(body, { status: 400 })) as unknown as typeof fetch });
    expect((await src.daily(wx({ date: "2026-12-20" }), new Date("2026-12-07T04:00:00Z"))).reading).toBeNull();
  });
});

// ───────────────────────── economy (FRED) ─────────────────────────
const fed = (o: Partial<SettledByEcon> = {}): SettledByEcon => ({ kind: "econ", seriesId: "DFEDTARU", period: "2026-12-10", op: "<", value: "4", ...o });

describe("economy decision", () => {
  it("Fed upper bound: strict comparison on decimal strings; '.' / missing → wait", () => {
    expect(decideEcon(fed(), [{ date: "2026-12-10", value: "3.75" }], meta)).toMatchObject({ kind: "resolve", outcome: "yes", evidence: { value: "3.75" } });
    expect(decideEcon(fed(), [{ date: "2026-12-10", value: "4.00" }], meta)).toMatchObject({ kind: "resolve", outcome: "no" });
    expect(decideEcon(fed(), [{ date: "2026-12-10", value: "." }], meta)).toEqual({ kind: "wait", why: "no_data" });
    expect(decideEcon(fed(), [{ date: "2026-12-09", value: "3.75" }], meta)).toEqual({ kind: "wait", why: "no_data" });
    expect(decideEcon(fed(), null, meta)).toEqual({ kind: "wait", why: "no_data" });
  });
  it("unemployment settles on the first release, not the revision", () => {
    const sb = fed({ seriesId: "UNRATE", period: "2025-02-01", op: ">", value: "4.1" });
    const obs: FredObs[] = [
      { date: "2025-02-01", value: "4.2", realtime_start: "2026-01-09" },
      { date: "2025-02-01", value: "4.1", realtime_start: "2025-03-07" },
    ];
    expect(decideEcon(sb, obs, meta)).toMatchObject({ kind: "resolve", outcome: "no", evidence: { value: "4.1", realtimeStart: "2025-03-07" } });
    expect(fredQuery(sb)).toEqual({ seriesId: "UNRATE", start: "2025-02-01", end: "2025-02-01", vintages: true });
  });
  it("CPI year over year from the NSA index, half up to one decimal (BLS: Sep 2026 = 3.7)", () => {
    expect(yoyPct("336.940", "324.800")).toBe("3.7");
    expect(yoyPct("100.05", "100")).toBe("0.1"); // 0.05 → half up
    expect(yoyPct("99", "100")).toBe("-1.0");
    const sb = fed({ seriesId: "CPI_YOY", period: "2026-09-01", op: ">", value: "3.7" });
    expect(fredQuery(sb)).toEqual({ seriesId: "CPIAUCNS", start: "2025-09-01", end: "2026-09-01", vintages: false });
    const obs = [{ date: "2025-09-01", value: "324.800" }, { date: "2026-09-01", value: "336.940" }];
    expect(decideEcon(sb, obs, meta)).toMatchObject({ kind: "resolve", outcome: "no", evidence: { yoy: "3.7" } }); // equal → NO
    expect(decideEcon({ ...sb, value: "3.6" }, obs, meta)).toMatchObject({ outcome: "yes" });
    expect(decideEcon(sb, [obs[1]!], meta)).toEqual({ kind: "wait", why: "no_data" });
  });
  it("without a key the client asks nothing; with one the key stays out of the evidence URL", async () => {
    const calls: string[] = [];
    const f = (async (u: string) => (calls.push(u), new Response(JSON.stringify({ observations: [{ date: "2026-12-10", value: "3.75", realtime_start: "2026-12-10", realtime_end: "9999-12-31" }] })))) as unknown as typeof fetch;
    expect((await createFred({ fetchImpl: f }).observations(fed(), new Date())).obs).toBeNull();
    expect(calls).toEqual([]);
    const r = await createFred({ apiKey: "abc123", fetchImpl: f }).observations(fed(), new Date());
    expect(calls[0]).toContain("api_key=abc123");
    expect(r.url).not.toContain("abc123");
    expect(r.obs?.[0]?.value).toBe("3.75");
  });
});

// ───────────────────────── sports (API-Sports) ─────────────────────────
const KICK = "2026-12-09T20:00:00Z";
const match = (o: Partial<SettledBySports> = {}): SettledBySports => ({ kind: "sports", sport: "football", fixtureId: "1635610", league: "Champions League", home: "Arsenal", away: "Real Madrid", kickoff: KICK, pick: "home", ...o });
const game = (o: Partial<GameState> = {}): GameState => ({ status: "FT", statusLong: null, kickoff: new Date(KICK), home: 2, away: 1, fullHome: 2, fullAway: 1, raw: null, ...o });

describe("sports decision", () => {
  it("football: FT settles on the score; AET / PEN count as a draw", () => {
    expect(decideSports(match(), game(), meta)).toMatchObject({ kind: "resolve", outcome: "yes" });
    expect(decideSports(match({ pick: "away" }), game(), meta)).toMatchObject({ outcome: "no" });
    expect(decideSports(match({ pick: "draw" }), game({ home: 1, away: 1, fullHome: 1, fullAway: 1 }), meta)).toMatchObject({ outcome: "yes" });
    expect(decideSports(match(), game({ status: "AET", home: 3, away: 2 }), meta)).toMatchObject({ outcome: "no", evidence: { result: "draw" } });
    expect(decideSports(match({ pick: "draw" }), game({ status: "PEN" }), meta)).toMatchObject({ outcome: "yes" });
  });
  it("group: the winning answer's index (home 0, draw 1, away 2; NBA has no draw)", () => {
    expect(decideSports(match({ pick: "match" }), game({ home: 0, away: 3, fullHome: 0, fullAway: 3 }), meta)).toMatchObject({ kind: "resolve", winner: 2 });
    expect(decideSports(match({ pick: "match" }), game({ status: "PEN" }), meta)).toMatchObject({ winner: 1 });
    const nba = match({ sport: "basketball", pick: "match" });
    expect(decideSports(nba, game({ status: "AOT", home: 110, away: 112 }), meta)).toMatchObject({ winner: 1 });
  });
  it("postponed / cancelled / abandoned / awarded → cancel; a moved kick-off is a postponement", () => {
    for (const status of ["PST", "CANC", "ABD", "AWD", "WO"]) expect(decideSports(match(), game({ status }), meta).kind).toBe("cancel");
    expect(decideSports(match({ sport: "basketball" }), game({ status: "POST" }), meta).kind).toBe("cancel");
    expect(decideSports(match(), game({ status: "NS", kickoff: new Date("2026-12-16T20:00:00Z") }), meta)).toMatchObject({ kind: "cancel", why: "kickoff moved (postponed)" });
  });
  it("not started at the declared time, live, suspended, mismatched score → wait", () => {
    for (const status of ["NS", "1H", "HT", "ET", "P", "SUSP", "INT", "LIVE"]) expect(decideSports(match(), game({ status }), meta).kind).toBe("wait");
    expect(decideSports(match(), game({ fullHome: 1 }), meta)).toEqual({ kind: "wait", why: "score_mismatch" });
    expect(decideSports(match(), null, meta)).toEqual({ kind: "wait", why: "no_data" });
  });
  it("NFL: 'Final/OT' with a null short status is finished; a tie is a draw", () => {
    const nfl = match({ sport: "american_football", pick: "draw" });
    expect(decideSports(nfl, game({ status: null, statusLong: "Final/OT", home: 20, away: 20 }), meta)).toMatchObject({ kind: "resolve", outcome: "yes" });
  });
  it("parses the documented / captured response shapes of all three APIs", () => {
    const fb = JSON.parse(fixture("sports/apisports_football_fixture_finished_docs_example.json"));
    expect(parseGame("football", fb.response[0])).toMatchObject({ status: "FT", home: 4, away: 1, fullHome: 4, fullAway: 1 });
    const nba = JSON.parse(fixture("sports/apisports_basketball_games_thirdparty_sample.json"));
    expect(parseGame("basketball", nba.response[0])).toMatchObject({ status: "FT", home: 103, away: 107 });
    const nfl = JSON.parse(fixture("sports/apisports_american_football_games_thirdparty_sample.json"));
    expect(parseGame("american_football", nfl.response[0])).toMatchObject({ status: "FT", home: 21, away: 17 });
    expect(parseGame("american_football", nfl.response[1])).toMatchObject({ status: null, statusLong: "Final/OT" });
  });
});

// ───────────────────────── resolver with Postgres ─────────────────────────
let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await reset(t.db);
});
const rows = async (sql: string, params: unknown[] = []): Promise<any[]> => (await t.db.query(sql, params)).rows;
const AUTH = "AuthForefi1111111111111111111111111111111111";

async function dataMarket(creator: string, detail: Record<string, unknown>, o: Parameters<typeof addCrewMarket>[2] & { group?: string; sort?: number } = {}) {
  const m = await addCrewMarket(t.db, creator, o);
  await t.db.query("update pm_amm_markets set authority = $2, resolution_mode = 'oracle', resolution_detail = $3::jsonb where market_id = $1", [m.marketId, AUTH, JSON.stringify(detail)]);
  if (o.group) await t.db.query("update markets set meta = meta || jsonb_build_object('groupAddress', $2::text), sort_order = $3 where id = $1", [m.marketId, o.group, o.sort ?? 0]);
  return m;
}

class Weather implements WeatherSource {
  calls = 0;
  constructor(private r: WeatherReading | null) {}
  async daily() {
    this.calls++;
    return { reading: this.r, expectedOffset: 25200 };
  }
}
class Sports implements SportsSource {
  calls = 0;
  constructor(private g: GameState | null) {}
  async game() {
    this.calls++;
    return { game: this.g, url: "https://v3.football.api-sports.io/fixtures?id=1635610" };
  }
}
class Econ implements EconSource {
  constructor(private obs: FredObs[] | null) {}
  async observations() {
    return { obs: this.obs, url: "https://api.stlouisfed.org/fred/series/observations?series_id=DFEDTARU" };
  }
}

describe("resolver: data markets", () => {
  it("weather waits until 3 local days after the day, then resolves and stores the evidence", async () => {
    const creator = await addUser(t.db, "maker");
    const sb = wx({ date: "2026-12-04" });
    const { marketId } = await dataMarket(creator, { settledBy: sb, resultBy: "2026-12-07T17:00:00Z" }, { closeTime: "2026-12-03T17:00:00Z" });
    const executor = new FakeExecutor();
    const weather = new Weather(reading());
    expect(readyAt(sb, new Date("2026-12-03T17:00:00Z"), new Date("2026-12-07T17:00:00Z")).toISOString()).toBe("2026-12-07T17:00:00.000Z");
    expect((await resolveDataDue({ db: t.db, executor, weather, now: () => at("2026-12-07T16:59:00Z") })).resolved).toBe(0);
    expect(weather.calls).toBe(0);
    expect((await resolveDataDue({ db: t.db, executor, weather, now: () => at("2026-12-07T17:00:00Z") })).resolved).toBe(1);
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "yes" }]);
    const pm = (await rows("select outcome, settle_kind, settle_detail from pm_amm_markets where market_id = $1", [marketId]))[0];
    expect(pm).toMatchObject({ outcome: "yes", settle_kind: "resolved", settle_detail: { source: "open-meteo", value: "28.2", unit: "°C", threshold: "28" } });
  });

  it("no value yet → backs off; still none at resultBy + grace → expiry resolves NO", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await dataMarket(creator, { settledBy: wx({}), resultBy: "2026-12-07T17:00:00Z" }, { closeTime: "2026-12-03T17:00:00Z" });
    const executor = new FakeExecutor();
    expect((await resolveDataDue({ db: t.db, executor, weather: new Weather(null), now: () => at("2026-12-07T18:00:00Z") })).waiting).toBe(1);
    expect(executor.calls).toEqual([]);
    expect((await expireDue({ db: t.db, executor, now: () => at("2026-12-08T17:00:00Z") })).cancelled).toBe(1);
    expect(await rows("select outcome, settle_kind from pm_amm_markets where market_id = $1", [marketId])).toEqual([{ outcome: "no", settle_kind: "expired" }]);
  });

  it("sports group: one call resolves the winner YES and every other answer NO", async () => {
    const creator = await addUser(t.db, "maker");
    const G = "GroupSport11111111111111111111111111111111111";
    const detail = { settledBy: match({ pick: "match" }), resultBy: "2026-12-09T23:00:00Z" };
    const home = await dataMarket(creator, detail, { isMulti: true, answer: "Arsenal", closeTime: KICK, group: G, sort: 0 });
    const draw = await dataMarket(creator, detail, { eventId: home.eventId, answer: "Draw", closeTime: KICK, group: G, sort: 1 });
    const away = await dataMarket(creator, detail, { eventId: home.eventId, answer: "Real Madrid", closeTime: KICK, group: G, sort: 2 });
    const executor = new FakeExecutor();
    const sports = new Sports(game({ home: 1, away: 2, fullHome: 1, fullAway: 2 }));
    expect((await resolveDataDue({ db: t.db, executor, sports, now: () => at("2026-12-09T21:00:00Z") })).resolved).toBe(0); // before kickoff + 100 min
    const r = await runResolver({ db: t.db, executor, sports, now: () => at("2026-12-09T22:00:00Z") });
    expect(r.oracle).toBe(1);
    expect(sports.calls).toBe(1);
    expect(executor.calls).toEqual([{ op: "resolve", marketId: away.marketId, outcome: "yes" }]);
    const res = Object.fromEntries((await rows("select id, result from markets where event_id = $1", [home.eventId])).map((x) => [x.id, x.result]));
    expect(res).toEqual({ [home.marketId]: "no", [draw.marketId]: "no", [away.marketId]: "yes" });
  });

  it("a postponed match cancels: Yes/No → NO with the reason in the evidence", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await dataMarket(creator, { settledBy: match(), resultBy: "2026-12-09T23:00:00Z" }, { closeTime: KICK });
    const executor = new FakeExecutor();
    await resolveDataDue({ db: t.db, executor, sports: new Sports(game({ status: "PST" })), now: () => at("2026-12-09T22:00:00Z") });
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "cancel" }]);
    expect((await rows("select outcome, settle_kind, settle_detail from pm_amm_markets where market_id = $1", [marketId]))[0]).toMatchObject({
      outcome: "no", settle_kind: "cancelled", settle_detail: { reason: "status PST", source: "api-sports" },
    });
  });

  it("Fed rate: reads the D+1 value from 12:00 UTC", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await dataMarket(creator, { settledBy: fed(), resultBy: "2026-12-10T18:00:00Z" }, { closeTime: "2026-12-09T05:00:00Z" });
    const executor = new FakeExecutor();
    const econ = new Econ([{ date: "2026-12-10", value: "3.75" }]);
    expect((await resolveDataDue({ db: t.db, executor, econ, now: () => at("2026-12-10T11:00:00Z") })).resolved).toBe(0);
    expect((await resolveDataDue({ db: t.db, executor, econ, now: () => at("2026-12-10T12:00:00Z") })).resolved).toBe(1);
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "yes" }]);
  });
});
