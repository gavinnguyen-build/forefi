/**
 * Sports crew markets from API-Sports (docs/venues/sports.md; fixtures in test/fixtures/sports/).
 * One key (`x-apisports-key`), one host per sport; a fixture keeps its id when postponed.
 *  - football   GET https://v3.football.api-sports.io/fixtures?id=   response[0]: { fixture: { timestamp, status: { short } },
 *               goals: { home, away }, score: { fulltime, extratime, penalty } }
 *  - basketball GET https://v1.basketball.api-sports.io/games?id=     response[0]: { timestamp, status: { short }, scores: { home: { total }, away: { total } } }
 *  - NFL        GET https://v1.american-football.api-sports.io/games?id=  response[0]: { game: { date: { timestamp }, status: { short, long } }, scores }
 *
 * Rules (the text the API generates says exactly this):
 *  - football settles on 90 minutes + stoppage: FT → the score; AET / PEN → a draw. Basketball / NFL include overtime.
 *  - postponed, cancelled, abandoned, awarded, walkover → cancel (Yes/No: NO; group: every answer NO). A fixture whose
 *    kick-off moved away from the declared one is postponed.
 *  - anything else (not started, live, suspended, interrupted) → wait; resultBy + grace → expiry.
 */
import type { Outcome, SettledBySports, SportKind } from "@forefi/shared-types";
import type { DataDecision } from "./types.js";

export const SPORTS_HOSTS: Record<SportKind, string> = {
  football: "https://v3.football.api-sports.io",
  basketball: "https://v1.basketball.api-sports.io",
  american_football: "https://v1.american-football.api-sports.io",
};

const FINISHED: Record<SportKind, string[]> = {
  football: ["FT", "AET", "PEN"],
  basketball: ["FT", "AOT"],
  american_football: ["FT", "AOT"],
};
const VOID: Record<SportKind, string[]> = {
  football: ["PST", "CANC", "ABD", "AWD", "WO"],
  basketball: ["POST", "CANC", "ABD", "AWD"],
  american_football: ["PST", "CANC", "ABD", "AWD"],
};
/** A kick-off this far from the declared one means the match was moved: postponed. */
export const MOVED_MS = 15 * 60_000;

export interface GameState {
  status: string | null;
  statusLong: string | null;
  kickoff: Date | null;
  home: number | null;
  away: number | null;
  /** Football: score.fulltime, cross-checked against goals on FT. */
  fullHome?: number | null;
  fullAway?: number | null;
  raw: unknown;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

export function parseGame(sport: SportKind, r: any): GameState | null {
  if (!r || typeof r !== "object") return null;
  if (sport === "football") {
    const ts = r.fixture?.timestamp;
    return {
      status: r.fixture?.status?.short ?? null,
      statusLong: r.fixture?.status?.long ?? null,
      kickoff: typeof ts === "number" ? new Date(ts * 1000) : null,
      home: num(r.goals?.home),
      away: num(r.goals?.away),
      fullHome: num(r.score?.fulltime?.home),
      fullAway: num(r.score?.fulltime?.away),
      raw: r,
    };
  }
  const g = sport === "basketball" ? r : r.game;
  const ts = sport === "basketball" ? r.timestamp : r.game?.date?.timestamp;
  return {
    status: g?.status?.short ?? null,
    statusLong: g?.status?.long ?? null,
    kickoff: typeof ts === "number" ? new Date(ts * 1000) : null,
    home: num(r.scores?.home?.total),
    away: num(r.scores?.away?.total),
    raw: r,
  };
}

type Result = "home" | "draw" | "away";

export function decideSports(sb: SettledBySports, g: GameState | null, meta: { url: string; fetchedAt: string }): DataDecision {
  if (!g) return { kind: "wait", why: "no_data" };
  const evidence = { source: "api-sports", sport: sb.sport, fixtureId: sb.fixtureId, status: g.status, statusLong: g.statusLong, home: g.home, away: g.away, kickoff: g.kickoff?.toISOString() ?? null, url: meta.url, fetchedAt: meta.fetchedAt };
  const status = g.status ?? "";
  if (VOID[sb.sport].includes(status)) return { kind: "cancel", why: `status ${status}`, evidence };
  // NFL reports overtime finals as { short: null, long: "Final/OT" } in real data.
  const finished = FINISHED[sb.sport].includes(status) || (sb.sport === "american_football" && !g.status && /^final/i.test(g.statusLong ?? ""));
  if (!finished) {
    if (g.kickoff && Math.abs(g.kickoff.getTime() - new Date(sb.kickoff).getTime()) > MOVED_MS && (status === "NS" || status === "TBD"))
      return { kind: "cancel", why: "kickoff moved (postponed)", evidence };
    return { kind: "wait", why: status ? `status ${status}` : "no_status" };
  }
  let result: Result;
  if (sb.sport === "football" && (status === "AET" || status === "PEN")) result = "draw";
  else {
    if (g.home === null || g.away === null) return { kind: "wait", why: "no_score" };
    if (sb.sport === "football" && (g.fullHome !== g.home || g.fullAway !== g.away)) return { kind: "wait", why: "score_mismatch" };
    result = g.home > g.away ? "home" : g.home < g.away ? "away" : "draw";
  }
  const canDraw = sb.sport !== "basketball";
  if (sb.pick === "match") {
    if (result === "draw" && !canDraw) return { kind: "wait", why: "draw_without_answer" };
    const winner = result === "home" ? 0 : result === "draw" ? 1 : canDraw ? 2 : 1;
    return { kind: "resolve", outcome: "yes", winner, evidence: { ...evidence, result } };
  }
  const outcome: Outcome = sb.pick === result ? "yes" : "no";
  return { kind: "resolve", outcome, evidence: { ...evidence, result } };
}

export interface SportsSource {
  game(sb: SettledBySports): Promise<{ game: GameState | null; url: string }>;
}

export function createApiSports(cfg: { apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): SportsSource {
  const f = cfg.fetchImpl ?? fetch;
  return {
    async game(sb) {
      const path = sb.sport === "football" ? "/fixtures" : "/games";
      const url = `${SPORTS_HOSTS[sb.sport]}${path}?id=${encodeURIComponent(sb.fixtureId)}`;
      if (!cfg.apiKey) return { game: null, url };
      const res = await f(url, { headers: { "x-apisports-key": cfg.apiKey, accept: "application/json" }, signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000) });
      if (!res.ok) throw new Error(`api-sports ${path} → ${res.status}`);
      const body = (await res.json()) as { errors?: unknown; response?: unknown[] };
      const errs = body.errors;
      if (errs && (Array.isArray(errs) ? errs.length : Object.keys(errs as object).length)) throw new Error(`api-sports ${path} errors: ${JSON.stringify(errs).slice(0, 120)}`);
      return { game: parseGame(sb.sport, body.response?.[0]), url };
    },
  };
}
