"""D6: crew markets settle from data only — choices for the create flow, the generated rules and times."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

from forefi_api import schemas as s
from forefi_api.context import Ctx
from forefi_api.services.crew_data import econ, prices, spec, weather
from forefi_api.services.crew_data.http import fmt_dec, parse_dec

from .conftest import FakeData, FakeExecutor, auth, login

HANOI = {"id": "1581130", "name": "Hanoi", "admin1": "Hanoi", "country": "Vietnam", "lat": "21.0245",
         "lon": "105.8412", "timezone": "Asia/Bangkok"}


def _game(gid: int, kickoff: datetime, status: str = "NS", league: int = 2) -> dict[str, Any]:
    """An API-Football `response[]` item in the documented shape."""
    return {"fixture": {"id": gid, "timestamp": int(kickoff.timestamp()), "date": kickoff.isoformat(),
                        "status": {"short": status, "long": "Not Started"}},
            "league": {"id": league, "name": "UEFA Champions League"},
            "teams": {"home": {"id": 42, "name": "Arsenal"}, "away": {"id": 541, "name": "Real Madrid"}},
            "goals": {"home": None, "away": None}}


# ───────────── pure ─────────────
def test_decimals() -> None:
    assert parse_dec("45000") is not None and parse_dec("-3.5") is None and parse_dec("-3.5", signed=True) is not None
    assert parse_dec("1.123", max_dp=2) is None and parse_dec("1e5") is None and parse_dec("") is None
    assert fmt_dec(parse_dec("45000") or 0) == "45,000" and fmt_dec(parse_dec("4.25") or 0) == "4.25"  # type: ignore[arg-type]


def test_market_hours_from_pyth_schedule() -> None:
    aapl = "America/New_York;0930-1600,0930-1600,0930-1600,0930-1600,0930-1600,C,C;1225/C,1127/0930-1300"
    assert prices.is_open(aapl, datetime(2026, 12, 8, 15, 0, tzinfo=UTC)) is True  # Tue 10:00 ET
    assert prices.is_open(aapl, datetime(2026, 12, 8, 14, 31, tzinfo=UTC)) is False  # 09:31 ET: inside the margin
    assert prices.is_open(aapl, datetime(2026, 12, 12, 16, 0, tzinfo=UTC)) is False  # Saturday
    assert prices.is_open(aapl, datetime(2026, 12, 25, 16, 0, tzinfo=UTC)) is False  # holiday
    assert prices.is_open(aapl, datetime(2026, 11, 27, 19, 0, tzinfo=UTC)) is False  # half day, 14:00 ET
    assert prices.is_open("America/New_York;O,O,O,O,O,O,O;", datetime(2026, 12, 12, tzinfo=UTC)) is True
    assert prices.is_open("garbage", datetime(2026, 12, 12, tzinfo=UTC)) is None


def test_cpi_yoy_is_exact_half_up() -> None:
    assert econ.yoy_pct("336.940", "324.800") == "3.7"  # BLS headline, Sep 2026
    assert econ.yoy_pct("100.05", "100") == "0.1"
    assert econ.yoy_pct("99", "100") == "-1.0"


def test_econ_periods_stop_before_the_value_can_be_known() -> None:
    now = datetime(2026, 12, 7, 4, 0, tzinfo=UTC)
    fed = econ.periods(econ.BY_ID["DFEDTARU"], now)
    assert fed[0].period == "2026-12-10" and fed[0].label == "After the Dec 9 Fed meeting"
    assert fed[0].trading_stops == datetime(2026, 12, 9, 5, 0, tzinfo=UTC)  # 00:00 New York; statement at 14:00 ET
    assert fed[0].result_by == datetime(2026, 12, 10, 18, 0, tzinfo=UTC)
    months = econ.periods(econ.BY_ID["UNRATE"], now)
    assert [p.period for p in months] == ["2026-12-01", "2027-01-01", "2027-02-01"]  # November already over
    assert months[0].trading_stops == datetime(2027, 1, 1, 5, 0, tzinfo=UTC)


def test_weather_times_are_the_local_day() -> None:
    stops, by = weather.times(date(2026, 12, 31), "Asia/Ho_Chi_Minh")
    assert stops == datetime(2026, 12, 30, 17, 0, tzinfo=UTC) and by == datetime(2027, 1, 3, 17, 0, tzinfo=UTC)
    assert weather.utc_offset_label(date(2026, 7, 1), "Europe/London") == "UTC+1"
    assert weather.utc_offset_label(date(2026, 7, 1), "Asia/Kolkata") == "UTC+5:30"


async def test_generated_rules(ctx: Ctx) -> None:
    now = datetime(2026, 12, 7, 4, 0, tzinfo=UTC)
    st = ctx.settings

    async def derive(sb: Any) -> spec.Derived:
        return await spec.derive(sb, http=ctx.data.http, sports=ctx.data.sports, st=st, now=now)

    rain = await derive(s.SettledByWeather(kind="weather", place=s.WeatherPlace(**HANOI), metric="rain",
                                           date="2026-12-12"))
    p = rain.preview
    assert p.question == "Will it rain in Hanoi on Dec 12?" and p.category == "weather" and p.answers == "yes_no"
    assert "0.1 mm or more" in p.yes_if and "Asia/Bangkok, UTC+7" in p.yes_if and "Open-Meteo.com" in p.yes_if
    assert "resolves NO" in p.yes_if and p.trading_stops == datetime(2026, 12, 11, 17, 0, tzinfo=UTC)
    assert rain.settled_by.op is None and rain.settled_by.value is None  # type: ignore[union-attr]

    hot = await derive(s.SettledByWeather(kind="weather", place=s.WeatherPlace(**HANOI), metric="temp_max",
                                          op="<", value="-2.50", date="2026-12-12"))
    assert hot.preview.question == "Hanoi below -2.5°C on Dec 12?" and hot.settled_by.value == "-2.5"  # type: ignore[union-attr]
    assert "strictly below -2.5 °C" in hot.preview.yes_if and "Equal or above resolves NO" in hot.preview.yes_if

    fed = await derive(s.SettledByEcon(kind="econ", series_id="DFEDTARU", period="2026-12-10", op="<", value="4.00"))
    assert fed.preview.question == "Fed rate top below 4% after the Dec 9 meeting?"
    assert "DFEDTARU" in fed.preview.yes_if and "FRED® API" in fed.preview.yes_if and fed.settled_by.value == "4"  # type: ignore[union-attr]

    cpi = await derive(s.SettledByEcon(kind="econ", series_id="CPI_YOY", period="2027-01-01", op=">", value="2.9"))
    assert cpi.preview.question == "US inflation above 2.9% in January 2027?" and "CPIAUCNS" in cpi.preview.yes_if

    btc = await derive(s.SettledByFeed(kind="price_feed", symbol="btc", op=">", value="45000",
                                       at=datetime(2026, 12, 11, 20, 0, 30, tzinfo=UTC)))
    assert btc.preview.question == "Bitcoin above $45,000 on Dec 11?" and btc.preview.category == "crypto"
    assert btc.settled_by.at == datetime(2026, 12, 11, 20, 0, tzinfo=UTC)  # type: ignore[union-attr]
    assert btc.preview.result_by - btc.preview.trading_stops == timedelta(minutes=5)

    for bad, why in [
        (s.SettledByWeather(kind="weather", place=s.WeatherPlace(**HANOI), metric="rain", date="2026-12-07"),
         "started"),
        (s.SettledByWeather(kind="weather", place=s.WeatherPlace(**HANOI), metric="precip", op=">", value="-1",
                            date="2026-12-12"), "number"),
        (s.SettledByEcon(kind="econ", series_id="DFEDTARU", period="2026-12-11", op="<", value="4"), "list"),
        (s.SettledByEcon(kind="econ", series_id="GDP", period="2026-12-01", op="<", value="4"), "list"),
        (s.SettledByFeed(kind="price_feed", symbol="AAPL", op=">", value="200",
                         at=datetime(2026, 12, 12, 16, 0, tzinfo=UTC)), "open"),  # Saturday
    ]:
        try:
            await derive(bad)
        except spec.Invalid as exc:
            assert why in str(exc), (bad, exc)
        else:
            raise AssertionError(f"accepted {bad}")
    ok = await derive(s.SettledByFeed(kind="price_feed", symbol="AAPL", op=">", value="200",
                                      at=datetime(2026, 12, 8, 18, 0, tzinfo=UTC)))
    assert ok.preview.category == "economy" and "Equity.US.AAPL/USD" in ok.preview.yes_if


# ───────────── endpoints ─────────────
async def test_data_choices(client: httpx.AsyncClient, ctx: Ctx, fake_data: FakeData) -> None:
    await login(client, "sam")
    p = (await client.get("/v1/crew/data/prices", headers=auth("sam"), params={"q": "gold"})).json()
    assert [x["symbol"] for x in p["items"]] == ["XAU"] and p["items"][0]["hours"].startswith("Sun 18:00")
    assert len((await client.get("/v1/crew/data/prices", headers=auth("sam"))).json()["items"]) == len(prices.FEEDS)

    cities = (await client.get("/v1/crew/data/weather/cities", headers=auth("sam"), params={"q": "Hanoi"})).json()
    assert cities["items"][0]["name"] == "Hanoi" and cities["items"][0]["country"] == "Vietnam"
    assert cities["items"][0]["timezone"] == "Asia/Bangkok" and cities["items"][0]["lat"] == "21.0245"
    none = (await client.get("/v1/crew/data/weather/cities", headers=auth("sam"), params={"q": "zzzz"})).json()
    assert none["items"] == []

    series = (await client.get("/v1/crew/data/econ/series", headers=auth("sam"))).json()["items"]
    assert [x["seriesId"] for x in series] == ["DFEDTARU", "CPI_YOY", "UNRATE"]
    assert all(x["periods"] for x in series) and "latest" not in series[0]  # no FRED key in tests

    kick = (datetime.now(UTC) + timedelta(days=2)).replace(second=0, microsecond=0)
    fake_data.games = {"1635610": _game(1635610, kick), "99": _game(99, kick, league=999)}
    fx = (await client.get("/v1/crew/data/sports/fixtures", headers=auth("sam"), params={"q": "arsenal"})).json()
    assert len(fx["items"]) == 1  # league 999 isn't offered
    item = fx["items"][0]
    assert {k: item[k] for k in ("sport", "fixtureId", "league", "home", "away", "canDraw")} == {
        "sport": "football", "fixtureId": "1635610", "league": "Champions League", "home": "Arsenal",
        "away": "Real Madrid", "canDraw": True}
    assert datetime.fromisoformat(item["kickoff"].replace("Z", "+00:00")) == kick


async def test_preview_and_create_sports_group(
    client: httpx.AsyncClient, ctx: Ctx, fake_data: FakeData, fake_executor: FakeExecutor
) -> None:
    await login(client, "sam")
    kick = (datetime.now(UTC) + timedelta(days=2)).replace(second=0, microsecond=0)
    fake_data.games = {"1635610": _game(1635610, kick)}
    sb = {"kind": "sports", "sport": "football", "fixtureId": "1635610", "league": "x", "home": "Fake", "away": "Names",
          "kickoff": "2030-01-01T00:00:00Z", "pick": "match"}
    p = (await client.post("/v1/crew/data/preview", headers=auth("sam"), json={"settledBy": sb})).json()
    assert p["ok"] is True and p["answers"] == ["Arsenal", "Draw", "Real Madrid"]
    assert p["question"] == "Arsenal v Real Madrid: who wins?" and p["label"] == "Arsenal v Real Madrid"
    assert "every answer resolves NO" in p["yesIf"] and "extra time and penalties don't count" in p["yesIf"]
    assert datetime.fromisoformat(p["tradingStops"].replace("Z", "+00:00")) == kick

    req = {"question": "Big night in London: who takes it?", "answers": "yes_no", "category": "other", "yesIf": "x",
           "settledBy": sb, "tradingStops": kick.isoformat(), "resultBy": kick.isoformat(), "startingOddsPct": 50,
           "seed": "30000000", "bond": "5000000", "visibility": "everyone", "tagged": [], "idempotencyKey": "s1"}
    res = await client.post("/v1/crew/markets", headers=auth("sam"), json=req)
    assert res.status_code == 200, res.text
    sent = next(c for c in fake_executor.calls if c[1] == "/internal/crew/markets")[2]["req"]
    assert sent["answers"] == ["Arsenal", "Draw", "Real Madrid"] and sent["category"] == "sports"
    assert sent["question"] == "Big night in London: who takes it?"  # the creator's wording stays
    assert sent["settledBy"]["home"] == "Arsenal"
    assert sent["settledBy"]["kickoff"].startswith(kick.strftime("%Y-%m-%dT%H:%M"))
    stored = await ctx.db.fetchval("select resolution_detail from pm_amm_markets limit 1")
    assert stored["settledBy"]["kind"] == "sports" and stored["yesIf"].startswith("The winning answer")

    fake_data.games = {"1635610": _game(1635610, kick, status="1H")}
    ctx.data.http._cache.clear()
    late = (await client.post("/v1/crew/data/preview", headers=auth("sam"), json={"settledBy": sb})).json()
    assert late["ok"] is False and late["reason"] == "This match has already started."
    fake_data.down = True
    ctx.data.http._cache.clear()
    down = (await client.post("/v1/crew/data/preview", headers=auth("sam"), json={"settledBy": sb})).json()
    assert down["ok"] is False and "Try again" in down["reason"]
