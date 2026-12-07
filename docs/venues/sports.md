# Sports results API: verified notes for settling football / NBA / NFL markets

Checked on 2026-12-07 against: the API-Football v3 documentation text (`api-football.com/documentation-v3`, read through its published `llms-full.txt` export mirrored at gist.github.com/sandalsoft/f210944efd03750e3c40a43d3d3888fa, because api-football.com and api-sports.io answer **403 (Cloudflare)** to every non-browser fetch from here), live keyless calls to all three API-Sports hosts, live calls to TheSportsDB v1 (free key `123`), thesportsdb.com/pricing, /documentation and /docs_terms_of_use.php, football-data.org /pricing and v4 policies plus a live anonymous call, balldontlie.io and sportmonks.com pricing pages. No code yet. Fixtures: `services/keepers/test/fixtures/sports/`.

Market types covered: "Team X wins" (Yes/No) and "home / draw / away" for one fixture.

## Candidates

| | API-Sports (API-Football v3 + API-Basketball + API-American-Football) | TheSportsDB | football-data.org v4 | balldontlie | SportMonks |
|---|---|---|---|---|---|
| Coverage | Football (all 6 leagues), NBA, NFL. Separate API per sport | Soccer, NBA, NFL, more. One API | Football only (no NBA/NFL) | NBA, NFL, EPL, LaLiga, Serie A, Bundesliga, Ligue 1, UCL | Football, cricket, F1 only (no NBA/NFL) |
| Free tier | 100 req/day per API (docs `/status` example: `"plan": "Free" … "limit_day": 100`) | 30 req/min; most v1 lists capped to **1** result (`eventsnextleague` 1, `searchevents` 1, `eventsday` 3, `eventsseason` 15) | 10 req/min registered; anonymous 100 req/24h but only area/competition lists. Our anonymous `/v4/matches` call returned `count: 0` | 5 req/min, 1 league | "a free tier" (no detail on page) |
| Current 2026/27 season on free | **No.** API-Football's own blog (via search) says free covers seasons 2022–2024 only. **UNVERIFIED** against the primary pricing page (403) | **Yes**, live data for 2026-2027 returned with key `123` | 12 competitions on free (list not on pricing page) | n/a (1 league) | n/a |
| Cheapest plan that works | Football Pro **$19/mo** (7,500 req/day) + Basketball Pro ~**$13/mo** + American-Football Pro (price not found). **All UNVERIFIED** (secondary sources; primary page 403). Each sport is a separate subscription | Small Business **$20/mo** (verified on pricing page; required for commercial use) | n/a (no NBA/NFL) | All-Access **$299.99/mo** (per-league plans $9.99/league) | Starter €29/mo, 5 leagues, football only |
| Commercial terms | Not readable (terms page 403). **UNVERIFIED** | "Commercial apps and services that use TheSportsDB API data require a Small Business subscription." No attribution required | Not stated on pricing/policies pages | Not on pricing page | Not checked |
| Status codes | Documented list per sport (below). Football separates FT / AET / PEN | **Not documented.** Seen live: `NS`, `FT`, `Q1`, `Q4` in `strStatus`, plus `strPostponed: "no"` | Documented in v4 (not re-checked) | Not checked | Documented |
| Regulation vs extra time | `score.fulltime`, `score.extratime`, `score.penalty`, and status `AET`/`PEN` | **Fails.** 2025 Copa del Rey final (Barcelona 3–2 Real Madrid, after extra time; 2–2 at 90') is returned as `intHomeScore "3"`, `intAwayScore "2"`, `strStatus "FT"`, `intHomeScoreExtra null` (fixture `thesportsdb_lookupevent_aet_merged_copadelrey.json`). We cannot tell an ET result from a 90' result | `score.regularTime/extraTime/penalties` (not re-checked) | n/a | n/a |
| Auth | Header `x-apisports-key` (same header on all hosts) | Key in URL path (v1); v2 header `X-API-KEY` (page also spells it `X_API_KEY`; **UNVERIFIED** which works). v2 is premium only | Header `X-Auth-Token` (**UNVERIFIED**, not re-read) | Not shown on page | Query `api_token` (not checked) |
| Keyless call | 403 + `{"errors":{"token":"Missing application key, …"}}` on all hosts | Works with public key `123` | 200, empty result | – | – |

ESPN and other undocumented endpoints are rejected: no published terms for commercial use.

## Choice: API-Sports

1. **Football settles correctly.** Status `FT` = "Finished in the regular time", `AET` = after extra time, `PEN` = after shoot-out, and `score.fulltime` is separate from `score.extratime` / `score.penalty`. TheSportsDB merged extra-time goals into the final score and still said `FT` (proved live). For a regulation-time market that is a wrong settlement, so TheSportsDB is out as the settlement source.
2. **Documented, stable status lists** for all three sports, and the docs promise "The fixtures ids are unique and specific to each fixture. In no case an `ID` will change."
3. One account, one header (`x-apisports-key`) and the same JSON style on all hosts. football-data.org and SportMonks do not cover NBA/NFL. balldontlie costs $299.99/mo for all leagues.

The cost is about three times TheSportsDB's (**~$32+/mo for football + basketball plus the NFL API price, UNVERIFIED**), and the **free plan cannot read the current season**, so the owner must buy paid plans before we can make live calls. Before paying, the owner should confirm on the dashboard: each API's price, whether one key works on all three hosts, and the commercial-use terms.

TheSportsDB free key (`123`) stays useful as a **dev-only** reference (it returns 2026-2027 data today and carries `idAPIfootball`, the API-Football fixture id). We do not settle on it.

## Access
| Sport | Base URL (env `SPORTS_API_BASE_*` optional) | Endpoint | Subscription |
|---|---|---|---|
| Football | `https://v3.football.api-sports.io` | `GET /fixtures` | API-Football |
| Basketball (NBA = league 12) | `https://v1.basketball.api-sports.io` | `GET /games` | API-Basketball |
| American football (NFL = league 1) | `https://v1.american-football.api-sports.io` | `GET /games` | API-American-Football |

- Header: `x-apisports-key: <SPORTS_API_KEY>`. Only GET is allowed, and only the headers `x-rapidapi-host`, `x-rapidapi-key`, `x-apisports-key` (docs: adding other headers causes an error). Keep the key in env `SPORTS_API_KEY` and never log it.
- RapidAPI accounts use a different URL and key (`https://api-football-v1.p.rapidapi.com/v3/`). We use the direct API-Sports dashboard.
- A dedicated API-NBA (`https://v2.nba.api-sports.io`) also exists (keyless call gives the same 403). We use API-Basketball league 12 instead, because the third-party capture below shows its shape. **UNVERIFIED** which one is cheaper.
- `GET /status` on each host returns the plan and `requests.current / limit_day`, and "does not count against the daily quota" (docs).

## Endpoints used

### Football (`v3.football.api-sports.io`), documented
| What | Request |
|---|---|
| Team id by name | `GET /teams?search=<name, ≥3 chars>` → `response[].team.id` |
| Upcoming by team | `GET /fixtures?team=<teamId>&next=<n ≤ 99>` or `GET /fixtures?team=<id>&season=2026&from=YYYY-MM-DD&to=YYYY-MM-DD` |
| Upcoming by league + dates | `GET /fixtures?league=<id>&season=2026&from=YYYY-MM-DD&to=YYYY-MM-DD&timezone=UTC` (add `status=NS` to filter) |
| One fixture | `GET /fixtures?id=<fixtureId>` (or `ids=a-b-c`, at most 20) |

`season` is the start year as 4 digits (the docs' PL sample dated 2019-12-26 has `season: 2019`), so 2026/27 = `2026`.

Fields we read (from the docs response samples):
- `response[0].fixture.id`, `fixture.date` (ISO with offset, UTC by default), `fixture.timestamp` (unix s)
- `fixture.status.short` (code below), `fixture.status.long`, `fixture.status.elapsed`
- `league.id`, `league.season`, `league.round` (e.g. "Regular Season - 19")
- `teams.home.id/name`, `teams.away.id/name`, `teams.home.winner` (bool or null)
- `goals.home/away` (current or final goals)
- `score.halftime`, `score.fulltime`, `score.extratime`, `score.penalty`, each `{home, away}`

The docs do not say in words whether `score.fulltime` is the 90' score when a match goes to ET, or whether `goals` includes ET goals: **UNVERIFIED**. Our rule below does not need either: an `AET`/`PEN` match was level after regulation by definition.

### Basketball (`v1.basketball.api-sports.io`): **UNVERIFIED params** (docs page 403)
- `GET /games?id=<gameId>`. Upcoming: `GET /games?league=12&season=2026-2027&date=YYYY-MM-DD` (and `team=<id>`). The third-party capture used `league=12&season=2024-2025`.
- Fields: `response[].id`, `date`, `timestamp`, `status.short`, `league.id`, `teams.home/away.{id,name}`, `scores.home/away.{quarter_1..quarter_4, over_time, total}`. In the AOT sample, `total` includes `over_time` (game 425087: home 29+31+20+26+7 = 113 = total).

### American football (`v1.american-football.api-sports.io`): docs text copied in github.com/mseewaters/betting-nfl
- `GET /games?id=<gameId>`. "This endpoint requires at least one of these parameters id, date, league, team, live, h2h." Season: `league=1&season=2026`.
- Fields: `response[].game.id`, `game.date.{date,time,timestamp,timezone}`, `game.stage` ("Regular Season", "Post Season"…), `game.status.short/long`, `league.id`, `teams.home/away.{id,name}`, `scores.home/away.{quarter_1..quarter_4, overtime, total}` (note `overtime` here vs `over_time` in basketball). `total` includes OT (game 13200: 0+10+7+3+6 = 26).

## Status codes

### Football (API-Football docs table, verbatim meanings)
| Code | Meaning | Our action |
|---|---|---|
| TBD | Time to be defined | wait |
| NS | Not started | wait |
| 1H, HT, 2H, ET, BT, P, LIVE | In play (`BT` = break in extra time, `P` = penalties in progress, `LIVE` = in play, no time data) | wait |
| INT | Interrupted, "should resume in a few minutes" | wait |
| SUSP | Suspended, "may be rescheduled another day" | wait. If not finished by deadline → void (below) |
| FT | "Finished in the regular time" | **settle** on `goals` (= `score.fulltime`) |
| AET | "Finished after extra time without going to the penalty shootout" | **settle as DRAW** at regulation |
| PEN | "Finished after the penalty shootout" | **settle as DRAW** at regulation |
| PST | "Postponed to another day, once the new date and time is known the status will change to Not Started" | wait (same id, new `fixture.date`). Void if not played by deadline |
| CANC | "Cancelled, match will not be played" | **void** |
| ABD | Abandoned; "Can be rescheduled or not, it depends on the competition" | wait until deadline, then **void** |
| AWD | Technical loss (not played) | **void** (an award is not a played result) |
| WO | WalkOver, "Victory by forfeit or absence of competitor" | **void** |
| anything else | – | wait, alert |

Docs also say: some competitions have no live score, so "the status remains in `NS`" for up to 48 h after the match. `TBD`, `PST`, `CANC` fixtures are re-checked daily.

### Basketball (from two independent third-party code copies; **UNVERIFIED** against the docs)
`NS`, `Q1`–`Q4`, `OT`, `BT`, `HT` (in play: wait) · `FT` Game Finished, `AOT` After Over Time (**settle** on `scores.*.total`) · `POST` Game Postponed (note: `POST`, not `PST`): wait, then void · `CANC`: void · `SUSP`: wait, then void · `AWD` Game Awarded: void · `ABD`: wait, then void. Seen in the capture: `FT`, `AOT`, `CANC`.

### American football (docs text copy)
`NS` · `Q1`–`Q4`, `OT`, `HT` (in play: wait) · `FT` Finished, `AOT` After Over Time (**settle** on `scores.*.total`) · `CANC` "Game cancelled and not rescheduled": void · `PST` "Game postponed and waiting for a new game date": wait, then void.
**Real data differs from the docs:** in the 2024 NFL capture, all 16 overtime games had `status.short: null`, `status.long: "Final/OT"` (never `AOT`). We treat `short == null && long == "Final/OT"` as finished. Any other null/unknown status → wait and alert.

## Settlement rule
- **Football:** result after 90 minutes plus stoppage time. `FT` → compare `goals.home` and `goals.away` (and check that it equals `score.fulltime`). If they differ, do not settle; alert. `AET`/`PEN` → result is **draw** (so "Team X wins" = NO, 1X2 = draw). Extra time and penalties are ignored.
- **NBA / NFL:** final result including overtime: compare `scores.home.total` and `scores.away.total`. An NBA tie cannot happen. An NFL regular-season game can end tied after OT: a tie settles 1X2 as draw and "Team X wins" as NO.
- **Void** (refund at entry price via the market's cancel path, not resolve-NO) on `CANC`, `AWD`, `WO`, or when a `PST`/`POST`/`SUSP`/`ABD` fixture is not finished by `kickoff + 7 days`. **UNVERIFIED**: the 7-day window is our choice, not a provider rule.
- A rescheduled fixture keeps its id (docs: ids never change, and `PST` changes back to `NS` with a new date). If the new kickoff falls before the market's deadline, the market waits and settles normally.
- Settle only after the status has been final on 2 polls at least 10 minutes apart. Store the raw response in `settle_detail`.

## League ids (API-Sports)
| League | id | Source |
|---|---|---|
| Premier League | 39 | docs sample (`"id": 39, "name": "Premier League"`) |
| Ligue 1 | 61 | docs sample |
| UEFA Champions League | 2 | docs sample |
| LaLiga | 140 | **UNVERIFIED** (consistent across third-party code). Confirm with `GET /leagues?search=…` |
| Serie A | 135 | **UNVERIFIED** (same) |
| Bundesliga | 78 | **UNVERIFIED** (same) |
| NBA (API-Basketball) | 12 | third-party capture (`"league": {"id": 12, "name": "NBA"}`) |
| NFL (API-American-Football) | 1 | docs text copy + capture (`"id": 1, "name": "NFL"`) |

TheSportsDB league ids, for reference: EPL 4328, LaLiga 4335, Serie A 4332, Bundesliga 4331, Ligue 1 4334, UCL 4480, NBA 4387, NFL 4391.

## Rate limits
- API-Sports: per-day quota by plan (free 100; Pro 7,500 **UNVERIFIED**) plus a per-minute limit. Response headers: `x-ratelimit-requests-limit`, `x-ratelimit-requests-remaining` (daily) and `X-RateLimit-Limit`, `X-RateLimit-Remaining` (per minute). Docs recommend polling fixtures once a minute only while a fixture is in progress, otherwise once a day.
- Our load: one `ids=` call (≤ 20 fixtures) per minute during live windows is far under 7,500/day.

## Seed fixture (from TheSportsDB live data; API-Football id from its `idAPIfootball` field, **UNVERIFIED** until checked with a key)
- **Arsenal vs Real Madrid**, UEFA Champions League league phase round 6, kickoff **2026-12-09 20:00 UTC**. TheSportsDB `idEvent 2594545`, API-Football fixture **1635610**. A league-phase match has no extra time.
- Alternative: **Fulham vs Brentford**, Premier League round 15, **2026-12-12 15:00 UTC**. TheSportsDB `2494140`, API-Football **1557511**.

## Fixtures (`services/keepers/test/fixtures/sports/`)
| File | What |
|---|---|
| `apisports_football_fixture_nokey_error.json` | Live, keyless `GET v3.football…/fixtures?id=1557506` → HTTP 403, exact body |
| `apisports_basketball_game_nokey_error.json` | Live, keyless basketball `/games?id=1` → 403 |
| `apisports_american_football_game_nokey_error.json` | Live, keyless american-football `/games?id=1` → 403 |
| `apisports_football_fixture_finished_docs_example.json` | **Docs example** (from the `/fixtures/headtohead` sample; same fixture object as `/fixtures`): Man Utd 4–1 Newcastle, `FT`. Rebuilt into valid JSON from the docs text |
| `apisports_football_fixtures_live_docs_example.json` | **Docs example** `/fixtures?live=all`, `HT` |
| `apisports_basketball_games_thirdparty_sample.json` | Third-party capture (github.com/fabricatorsltd/api-sports), NBA 2024-25 trimmed to `FT`, `AOT`, `CANC` (postponed/cancelled example) |
| `apisports_american_football_games_thirdparty_sample.json` | Third-party capture, NFL 2024 trimmed to `FT`, `null/"Final/OT"`, `NS` |
| `thesportsdb_lookupevent_finished_epl.json` | Live: Tottenham 1–1 Arsenal, 2026-12-06, `FT` |
| `thesportsdb_lookupevent_aet_merged_copadelrey.json` | Live: proof that TheSportsDB merges ET goals and reports `FT` |
| `thesportsdb_eventsnextleague_epl.json` | Live: next EPL fixture (free key returns 1) |
| `thesportsdb_eventsnext_team_arsenal.json` | Live: Arsenal's next fixture (seed above) |
| `thesportsdb_searchteams_arsenal.json` | Live: team search |
| `thesportsdb_eventspastleague_nba.json`, `thesportsdb_eventspastleague_nfl.json` | Live: in-progress NBA (`Q1`) and NFL (`Q4`) games |

We could not get a real API-Sports postponed fixture without a key. Once `SPORTS_API_KEY` exists, record: one finished, one `AET`/`PEN`, one `PST`, and one upcoming search per sport, and replace the docs examples.
