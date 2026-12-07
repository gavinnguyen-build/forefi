"""From a data choice to a market: the fixed rule text (what the resolver keeper checks, word for word), the answers,
the times and a suggested question. Deterministic: the same choice always gives the same text (docs/DECISIONS.md D6).

The creator may reword the question; everything else here is re-derived by the server on /crew/check and
/crew/markets, so what the client sends for yesIf / answers / times is never trusted.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ... import schemas as s
from ...settings import Settings
from . import econ, prices, weather
from .http import DataHttp, DataUnavailable, fmt_dec, parse_dec
from .sports import RESULT_AFTER, SportsClient, SportsUnavailable

MIN_LEAD = timedelta(minutes=5)
# Price markets: the read time is when trading stops. pm-AMM refuses a market ending within 300 s of its creation
# (docs/venues/pm_amm.md), so even the demo floor keeps a margin for signing and landing the create transaction.
PRICE_MIN_LEAD = timedelta(hours=1)
DEMO_PRICE_MIN_LEAD = timedelta(minutes=7)
MAX_AHEAD = timedelta(days=365)
MONTHS = econ.MONTHS


@dataclass
class Derived:
    settled_by: s.SettledByFeed | s.SettledByWeather | s.SettledByEcon | s.SettledBySports
    preview: s.DataPreview


class Invalid(Exception):
    """A user-facing reason the data choice can't make a market."""


# ───────────── formatting ─────────────
def _utc(dt: datetime) -> datetime:
    return (dt if dt.tzinfo else dt.replace(tzinfo=UTC)).astimezone(UTC)


def short_day(d: date) -> str:
    return f"{MONTHS[d.month - 1][:3]} {d.day}"


def local_day(dt: datetime, tz: str | None) -> date:
    """The calendar day of `dt` in the user's zone (IANA name); UTC when missing or unknown."""
    if tz:
        try:
            return _utc(dt).astimezone(ZoneInfo(tz)).date()
        except (ZoneInfoNotFoundError, ValueError):
            pass
    return _utc(dt).date()


def long_day(d: date) -> str:
    return f"{MONTHS[d.month - 1]} {d.day}, {d.year}"


def long_time(dt: datetime) -> str:
    u = _utc(dt)
    return f"{long_day(u.date())} at {u:%H:%M} UTC"


def _deadline(result_by: datetime, st: Settings) -> str:
    return long_time(result_by + timedelta(hours=st.crew_result_grace_hours))


def _value(text: str | None, *, signed: bool = False, max_dp: int, lo: Decimal, hi: Decimal) -> Decimal:
    d = parse_dec(text or "", signed=signed, max_dp=max_dp)
    if d is None or not lo <= d <= hi:
        raise Invalid("Enter the level as a number.")
    return d


def _canon(d: Decimal) -> str:
    """Canonical decimal string stored in the spec ('45000', '4.25', '-3.5')."""
    t = format(d, "f")
    if "." in t:
        t = t.rstrip("0").rstrip(".")
    return "0" if t in ("-0", "") else t


def _preview(question: str, yes_if: str, answers: str | list[str], category: str, stops: datetime,
             result_by: datetime, label: str) -> s.DataPreview:
    return s.DataPreview(ok=True, question=question[:140], yes_if=yes_if, answers=answers,
                         category=category, trading_stops=_utc(stops), result_by=_utc(result_by), label=label)


def price_min_lead(st: Settings) -> timedelta:
    """Short price markets (minutes away) exist only in demo mode; `demo_short_markets` raises in production."""
    return DEMO_PRICE_MIN_LEAD if st.demo_short_markets else PRICE_MIN_LEAD


# ───────────── per kind ─────────────
async def _price(sb: s.SettledByFeed, http: DataHttp, st: Settings, now: datetime,
                 tz: str | None = None) -> Derived:
    f = prices.find(sb.symbol, devnet_onchain=st.pyth_devnet_onchain)
    if f is None:
        raise Invalid("Pick a price from the list.")
    if sb.at is None:
        raise Invalid("Pick when the price is read.")
    at = _utc(sb.at).replace(second=0, microsecond=0)
    lead = price_min_lead(st)
    if at < now + lead:
        mins = int(lead.total_seconds() // 60)
        raise Invalid("Pick a time at least an hour from now." if mins >= 60
                      else f"Pick a time at least {mins} minutes from now.")
    if at > now + MAX_AHEAD:
        raise Invalid("Pick a time within a year.")
    v = _value(sb.value, max_dp=8, lo=Decimal("0.00000001"), hi=Decimal("1000000000"))
    if f.hours != prices.ANY_TIME:
        try:
            sched = await prices.schedule_for(http, st.pyth_hermes_url, f)
        except DataUnavailable as exc:
            raise Invalid("We can't check market hours right now. Try again.") from exc
        if sched is None or not prices.is_open(sched, at):
            raise Invalid(f"{f.name} only trades {f.hours}. Pick a time when it's open.")
    value = _canon(v)
    shown = fmt_dec(v)
    money = shown if f.group == "fx" else f"{f.unit}{shown}"
    who = f.symbol if f.group == "fx" else f.name
    stops, result_by = at, at + timedelta(minutes=5)
    op_word = "above" if sb.op == ">" else "below"
    question = f"{who} {op_word} {money} on {short_day(local_day(at, tz))}?"
    yes_if = (
        f"Resolves YES if the Pyth {f.pyth_symbol} price published for {long_time(at)} is strictly {op_word} {money}. "
        f"Equal or {'below' if sb.op == '>' else 'above'} resolves NO. Source: Pyth Network price feed {f.pyth_symbol} "
        f"(aggregate price, not EMA). If no Pyth price within 60 seconds of that time is available by "
        f"{_deadline(result_by, st)}, the market resolves NO."
    )
    norm = s.SettledByFeed(kind="price_feed", symbol=f.symbol, feed_id=f.feed_id, op=sb.op, value=value, at=at)
    category = "crypto" if f.group == "crypto" else "economy"
    return Derived(norm, _preview(question, yes_if, "yes_no", category, stops, result_by, f"Pyth · {f.symbol}"))


def _weather(sb: s.SettledByWeather, st: Settings, now: datetime) -> Derived:
    p = sb.place
    if not weather.valid_zone(p.timezone):
        raise Invalid("Pick a city from the list.")
    lat, lon = parse_dec(p.lat, signed=True, max_dp=6), parse_dec(p.lon, signed=True, max_dp=6)
    if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180) or not p.name.strip():
        raise Invalid("Pick a city from the list.")
    try:
        day = date.fromisoformat(sb.date)
    except ValueError as exc:
        raise Invalid("Pick a day.") from exc
    stops, result_by = weather.times(day, p.timezone)
    if stops < now + MIN_LEAD:
        raise Invalid("Pick a day that hasn't started there yet.")
    if stops > now + timedelta(days=weather.MAX_AHEAD_DAYS):
        raise Invalid(f"Pick a day within {weather.MAX_AHEAD_DAYS} days.")
    place = p.name.strip()
    where = f"{place}, {p.country} ({fmt_dec(lat.quantize(Decimal('0.01')))}, {fmt_dec(lon.quantize(Decimal('0.01')))})"
    local = f"{long_day(day)} (local day, {p.timezone}, {weather.utc_offset_label(day, p.timezone)})"
    src = (f"Source: Open-Meteo historical weather API, ECMWF IFS model, read from {long_time(result_by)}. "
           "Weather data by Open-Meteo.com (CC BY 4.0).")
    tail = f"If the value is not available by {_deadline(result_by, st)}, the market resolves NO."
    if sb.metric == "rain":
        op, value = None, None
        question = f"Will it rain in {place} on {short_day(day)}?"
        yes_if = (f"Resolves YES if the total precipitation in {where} on {local} is 0.1 mm or more "
                  f"(daily precipitation_sum). Less resolves NO. {src} {tail}")
    else:
        if sb.op is None:
            raise Invalid("Pick above or below.")
        op = sb.op
        word = "above" if op == ">" else "below"
        other = "below" if op == ">" else "above"
        if sb.metric == "temp_max":
            v = _value(sb.value, signed=True, max_dp=1, lo=Decimal(-80), hi=Decimal(60))
            question = f"{place} {word} {fmt_dec(v)}°C on {short_day(day)}?"
            yes_if = (f"Resolves YES if the highest temperature in {where} on {local} is strictly {word} "
                      f"{fmt_dec(v)} °C (daily temperature_2m_max). Equal or {other} resolves NO. {src} {tail}")
        else:
            v = _value(sb.value, max_dp=1, lo=Decimal(0), hi=Decimal(1000))
            question = f"{'More' if op == '>' else 'Less'} than {fmt_dec(v)} mm of rain in {place} on {short_day(day)}?"
            yes_if = (f"Resolves YES if the total precipitation in {where} on {local} is strictly {word} "
                      f"{fmt_dec(v)} mm (daily precipitation_sum). Equal or {other} resolves NO. {src} {tail}")
        value = _canon(v)
    norm = s.SettledByWeather(kind="weather", place=p, metric=sb.metric, op=op, value=value, date=day.isoformat())
    return Derived(norm, _preview(question, yes_if, "yes_no", "weather", stops, result_by, f"Open-Meteo · {place}"))


FRED_NOTICE = ("This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of "
               "St. Louis.")


def _econ(sb: s.SettledByEcon, st: Settings, now: datetime) -> Derived:
    x = econ.BY_ID.get(sb.series_id)
    if x is None:
        raise Invalid("Pick a number from the list.")
    per = econ.find_period(x, sb.period, now)
    if per is None:
        raise Invalid("Pick a date from the list.")
    v = _value(sb.value, max_dp=x.decimals, lo=Decimal(0), hi=Decimal(100))
    shown = fmt_dec(v)
    word = "above" if sb.op == ">" else "below"
    other = "below" if sb.op == ">" else "above"
    obs = date.fromisoformat(per.period)
    tail = f"If the value is not available by {_deadline(per.result_by, st)}, the market resolves NO. {FRED_NOTICE}"
    if x.kind == "fomc":
        meeting = obs - timedelta(days=1)
        question = f"Fed rate top {word} {shown}% after the {short_day(meeting)} meeting?"
        yes_if = (f"Resolves YES if the upper bound of the federal funds target range in effect on {long_day(obs)} "
                  f"(the day after the {long_day(meeting)} FOMC decision) is strictly {word} {shown}%, as published by "
                  f"FRED, series DFEDTARU (St. Louis Fed). Equal or {other} resolves NO. {tail}")
    elif x.kind == "yoy":
        month = f"{MONTHS[obs.month - 1]} {obs.year}"
        prev = f"{MONTHS[obs.month - 1]} {obs.year - 1}"
        question = f"US inflation {word} {shown}% in {month}?"
        yes_if = (f"Resolves YES if US CPI inflation for {month}, year over year, is strictly {word} {shown}%. "
                  f"It is computed as (CPI-U index for {month} ÷ CPI-U index for {prev} − 1) × 100, rounded half up "
                  f"to one decimal, from FRED series CPIAUCNS (not seasonally adjusted). Equal or {other} resolves NO. "
                  f"{tail}")
    else:
        month = f"{MONTHS[obs.month - 1]} {obs.year}"
        question = f"US unemployment {word} {shown}% in {month}?"
        yes_if = (f"Resolves YES if the US unemployment rate for {month}, as first published (FRED series UNRATE, "
                  f"initial release), is strictly {word} {shown}%. Later revisions don't count. "
                  f"Equal or {other} resolves NO. {tail}")
    norm = s.SettledByEcon(kind="econ", series_id=x.series_id, period=per.period, op=sb.op, value=_canon(v))
    return Derived(norm, _preview(question, yes_if, "yes_no", "economy", per.trading_stops, per.result_by,
                                  f"FRED · {x.fred_ids[0]}"))


async def _sports(sb: s.SettledBySports, client: SportsClient, st: Settings, now: datetime) -> Derived:
    try:
        g = await client.game(sb.sport, sb.fixture_id)
    except SportsUnavailable as exc:
        raise Invalid("Sports aren't available right now.") from exc
    except DataUnavailable as exc:
        raise Invalid("We can't reach the results service right now. Try again.") from exc
    if g is None:
        raise Invalid("Pick a match from the list.")
    if g.status != "NS" or g.kickoff < now + MIN_LEAD:
        raise Invalid("This match has already started.")
    if g.kickoff > now + timedelta(days=60):
        raise Invalid("Pick a match in the next two months.")
    if sb.pick == "draw" and not g.can_draw:
        raise Invalid("This game can't end in a draw.")
    home, away = g.home, g.away
    stops, result_by = g.kickoff, g.kickoff + RESULT_AFTER[g.sport]
    match = f"the {g.league} match {home} v {away} (kick-off {long_time(g.kickoff)})"
    if g.sport == "football":
        how = ("It is settled on the score after 90 minutes plus stoppage time: extra time and penalties don't count, "
               "so a match level after 90 minutes is a draw.")
    elif g.sport == "american_football":
        how = "Overtime counts. A tie after overtime is a draw."
    else:
        how = "Overtime counts."
    void = "postponed, cancelled, abandoned, suspended, or awarded without being played to the end"
    src = f"Source: API-Sports, fixture {g.id}."
    deadline = _deadline(result_by, st)
    answers: str | list[str] = "yes_no"
    if sb.pick == "match":
        answers = [home, "Draw", away] if g.can_draw else [home, away]
        question = f"{home} v {away}: who wins?"
        draw = "Draw, " if g.can_draw else ""
        yes_if = (f"The winning answer is the result of {match}: {home}, {draw}or {away}. {how} "
                  f"If the match is {void}, or has no final result by {deadline}, every answer resolves NO. {src}")
    else:
        if sb.pick == "draw":
            question = f"{home} v {away}: a draw?"
            yes_if = f"Resolves YES if {match} ends in a draw. {how} A win for either team resolves NO."
        else:
            team, other = (home, away) if sb.pick == "home" else (away, home)
            question = f"Will {home} beat {away}?" if sb.pick == "home" else f"Will {away} win at {home}?"
            yes_if = (f"Resolves YES if {team} wins {match}. {how} "
                      f"{'A draw or ' if g.can_draw else ''}a {other} win resolves NO.")
        yes_if += f" If the match is {void}, or has no final result by {deadline}, the market resolves NO. {src}"
    norm = s.SettledBySports(kind="sports", sport=g.sport, fixture_id=g.id, league=g.league,
                             home=home, away=away, kickoff=g.kickoff, pick=sb.pick)
    return Derived(norm, _preview(question, yes_if, answers, "sports", stops, result_by, f"{home} v {away}"))


async def derive(sb: s.SettledByFeed | s.SettledByWeather | s.SettledByEcon | s.SettledBySports, *, http: DataHttp,
                 sports: SportsClient, st: Settings, now: datetime | None = None, tz: str | None = None) -> Derived:
    """Raises `Invalid` with a user-facing reason. `tz` (the device's IANA zone) only words the suggested question
    of a price market in the user's calendar day; the rule text stays in UTC."""
    now = now or datetime.now(UTC)
    if isinstance(sb, s.SettledByFeed):
        return await _price(sb, http, st, now, tz)
    if isinstance(sb, s.SettledByWeather):
        return _weather(sb, st, now)
    if isinstance(sb, s.SettledByEcon):
        return _econ(sb, st, now)
    return await _sports(sb, sports, st, now)


def failed(reason: str, now: datetime | None = None) -> s.DataPreview:
    now = now or datetime.now(UTC)
    return s.DataPreview(ok=False, reason=reason, question="", yes_if="", answers="yes_no", category="other",
                         trading_stops=now, result_by=now, label="")
