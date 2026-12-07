"""API-Sports for sports crew markets (docs/venues/sports.md): one key (`x-apisports-key`), one host per sport.

- Football  https://v3.football.api-sports.io  GET /teams?search= · GET /fixtures?team=&next= · GET /fixtures?id=
  response[]: {fixture: {id, date, timestamp, status: {short}}, league: {id, name}, teams: {home: {name}, away: {name}}}
- Basketball https://v1.basketball.api-sports.io     GET /games?league=12&season=2026-2027 · GET /games?id=
  response[]: {id, date, timestamp, status: {short}, league: {id, name}, teams: {home: {name}, away: {name}}}
- American football https://v1.american-football.api-sports.io  GET /games?league=1&season=2026 · GET /games?id=
  response[]: {game: {id, date: {timestamp}, status: {short, long}}, league: {id, name}, teams: {...}}
Only the leagues below are offered. Without SPORTS_API_KEY the create flow says sports aren't available.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from ... import schemas as s
from ...settings import Settings
from .http import DataHttp, DataUnavailable

HOSTS = {
    "football": "https://v3.football.api-sports.io",
    "basketball": "https://v1.basketball.api-sports.io",
    "american_football": "https://v1.american-football.api-sports.io",
}
#: API-Sports league id → our label. EPL/Ligue 1/UCL ids are in the docs; LaLiga/Serie A/Bundesliga are UNVERIFIED.
FOOTBALL_LEAGUES = {39: "Premier League", 140: "LaLiga", 135: "Serie A", 78: "Bundesliga", 61: "Ligue 1",
                    2: "Champions League"}
NBA, NFL = 12, 1
#: How long trading may stay open after kickoff: none. The value is read from kickoff + this.
RESULT_AFTER = {"football": timedelta(hours=3), "basketball": timedelta(hours=4),
                "american_football": timedelta(hours=5)}


class SportsUnavailable(Exception):
    pass


@dataclass(frozen=True)
class Game:
    sport: str
    id: str
    league_id: int
    league: str
    home: str
    away: str
    kickoff: datetime
    status: str | None
    status_long: str | None

    @property
    def can_draw(self) -> bool:
        return self.sport in ("football", "american_football")

    def choice(self) -> s.FixtureChoice:
        return s.FixtureChoice(sport=self.sport, fixture_id=self.id, league=self.league,
                               home=self.home, away=self.away, kickoff=self.kickoff, can_draw=self.can_draw)


def _ts(v: Any) -> datetime | None:
    try:
        return datetime.fromtimestamp(int(v), UTC)
    except (TypeError, ValueError, OverflowError):
        return None


def parse_game(sport: str, r: dict[str, Any]) -> Game | None:
    """One `response[]` item of any of the three APIs → Game, or None when a field we need is missing."""
    if not isinstance(r, dict):
        return None
    league = r.get("league") or {}
    teams = r.get("teams") or {}
    if sport == "football":
        fx = r.get("fixture") or {}
        gid, kickoff, status = fx.get("id"), _ts(fx.get("timestamp")), fx.get("status") or {}
    elif sport == "basketball":
        gid, kickoff, status = r.get("id"), _ts(r.get("timestamp")), r.get("status") or {}
    else:
        g = r.get("game") or {}
        gid, kickoff, status = g.get("id"), _ts((g.get("date") or {}).get("timestamp")), g.get("status") or {}
    home, away = (teams.get("home") or {}).get("name"), (teams.get("away") or {}).get("name")
    lid = league.get("id")
    if gid is None or kickoff is None or not home or not away or not isinstance(lid, int):
        return None
    other = "NBA" if lid == NBA else "NFL" if lid == NFL else None
    name = FOOTBALL_LEAGUES.get(lid) if sport == "football" else other
    return Game(sport=sport, id=str(gid), league_id=lid, league=name or str(league.get("name") or ""), home=str(home),
                away=str(away), kickoff=kickoff, status=status.get("short"), status_long=status.get("long"))


def _offered(g: Game) -> bool:
    if g.sport == "football":
        return g.league_id in FOOTBALL_LEAGUES
    return g.league_id == (NBA if g.sport == "basketball" else NFL)


class SportsClient:
    def __init__(self, http: DataHttp, st: Settings) -> None:
        self.http, self.key = http, st.sports_api_key

    @property
    def available(self) -> bool:
        return bool(self.key)

    async def _get(self, sport: str, path: str, params: dict[str, str], ttl: float) -> list[Any]:
        if not self.key:
            raise SportsUnavailable()
        body = await self.http.get_json("api-sports", HOSTS[sport] + path, params,
                                        headers={"x-apisports-key": self.key}, ttl=ttl)
        errors = body.get("errors") if isinstance(body, dict) else None
        if errors:  # API-Sports answers 200 with {"errors": {...}} for a bad key, quota, bad params
            raise DataUnavailable("api-sports")
        resp = body.get("response") if isinstance(body, dict) else None
        return resp if isinstance(resp, list) else []

    async def game(self, sport: str, game_id: str) -> Game | None:
        if not game_id.isdigit():
            return None
        rows = await self._get(sport, "/fixtures" if sport == "football" else "/games", {"id": game_id}, ttl=60)
        g = parse_game(sport, rows[0]) if rows else None
        return g if g and g.id == game_id else None

    async def search(self, q: str, now: datetime) -> list[Game]:
        """Upcoming, not-started games in the offered leagues whose team names match `q` (≥ 3 characters)."""
        t = q.strip().lower()
        if len(t) < 3:
            return []
        found: list[Game] = []
        teams = await self._get("football", "/teams", {"search": t[:40]}, ttl=24 * 3600)
        for team in teams[:4]:
            tid = (team.get("team") or {}).get("id") if isinstance(team, dict) else None
            if not isinstance(tid, int):
                continue
            for r in await self._get("football", "/fixtures", {"team": str(tid), "next": "10"}, ttl=600):
                g = parse_game("football", r)
                if g:
                    found.append(g)
        nba_season = f"{now.year}-{now.year + 1}" if now.month >= 8 else f"{now.year - 1}-{now.year}"
        nfl_season = str(now.year if now.month >= 3 else now.year - 1)
        for sport, league, season in (("basketball", NBA, nba_season), ("american_football", NFL, nfl_season)):
            for r in await self._get(sport, "/games", {"league": str(league), "season": season}, ttl=3600):
                g = parse_game(sport, r)
                if g and (t in g.home.lower() or t in g.away.lower()):
                    found.append(g)
        horizon = now + timedelta(days=30)
        seen: set[tuple[str, str]] = set()
        out: list[Game] = []
        for g in sorted(found, key=lambda x: x.kickoff):
            if (g.sport, g.id) in seen or not _offered(g) or g.status != "NS":
                continue
            if not (now + timedelta(minutes=10) <= g.kickoff <= horizon):
                continue
            seen.add((g.sport, g.id))
            out.append(g)
        return out[:30]
