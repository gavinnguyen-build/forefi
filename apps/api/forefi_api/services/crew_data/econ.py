"""Curated FRED series for economy crew markets (docs/venues/fred.md).

Every period is pre-computed here so the creator only picks from a list, and trading always stops before the
value can be known:
- DFEDTARU (Fed funds target range, upper bound; daily, every calendar day): the level effective on D+1 after an
  FOMC decision day D (FRED shows the new level from D+1 — checked on the 2025-09/10/12 and 2026-09 changes).
  Trading stops at 00:00 New York on D (the statement comes at 14:00 ET); read from D+1 12:00 UTC.
- UNRATE (monthly, 1 decimal, revised later → we settle on the FIRST release, `output_type=4`).
- CPI year over year: from CPIAUCNS (not seasonally adjusted, not revised — the index BLS uses for the headline),
  (index[M] / index[M−12] − 1) × 100 in integer math, rounded half up to 1 decimal.
Monthly periods stop trading when the month ends (nothing for month M is released before M+1 starts) and give up at
the start of M+2 (+ grace) → NO.

⚠ FRED's API terms forbid use "in connection with … gambling" (docs/venues/fred.md → Terms). Owner/legal must clear
this before production; the source can be swapped for BLS / federalreserve.gov without changing the market spec.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from ... import schemas as s
from ...settings import Settings
from .http import DataHttp, DataUnavailable

NY = ZoneInfo("America/New_York")

#: FOMC decision days (the 2nd day of each meeting), from federalreserve.gov/monetarypolicy/fomccalendars.htm,
#: read 2026-12-07. Tentative until the Fed confirms them.
FOMC_DECISIONS: tuple[date, ...] = (
    date(2026, 12, 9), date(2027, 1, 27), date(2027, 3, 17), date(2027, 4, 28), date(2027, 6, 9),
    date(2027, 7, 28), date(2027, 9, 15), date(2027, 10, 27), date(2027, 11, 17), date(2028, 1, 26),
)

MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
          "November", "December")


@dataclass(frozen=True)
class Series:
    series_id: str  # what settledBy.seriesId holds
    name: str
    unit: str
    decimals: int
    kind: str  # fomc | monthly | yoy
    fred_ids: tuple[str, ...]  # what the keeper reads


SERIES: tuple[Series, ...] = (
    Series("DFEDTARU", "Fed interest rate (top of range)", "%", 2, "fomc", ("DFEDTARU",)),
    Series("CPI_YOY", "US inflation (CPI, year over year)", "%", 1, "yoy", ("CPIAUCNS",)),
    Series("UNRATE", "US unemployment rate", "%", 1, "monthly", ("UNRATE",)),
)
BY_ID = {x.series_id: x for x in SERIES}


def _month_add(d: date, n: int) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    return date(d.year + y, m + 1, 1)


def periods(x: Series, now: datetime, lead: timedelta = timedelta(minutes=5)) -> list[s.EconPeriod]:
    out: list[s.EconPeriod] = []
    if x.kind == "fomc":
        for d in FOMC_DECISIONS:
            stops = datetime.combine(d, time(0), NY)
            if stops < now + lead:
                continue
            obs = d + timedelta(days=1)
            label = f"After the {MONTHS[d.month - 1][:3]} {d.day} Fed meeting"
            out.append(s.EconPeriod(period=obs.isoformat(), label=label, trading_stops=stops,
                                    result_by=datetime.combine(obs, time(18), UTC)))
            if len(out) == 4:
                break
        return out
    first = date(now.year, now.month, 1)
    for i in range(-1, 4):
        m = _month_add(first, i)
        stops = datetime.combine(_month_add(m, 1), time(0), NY)
        if stops < now + lead:
            continue
        out.append(s.EconPeriod(period=m.isoformat(), label=f"{MONTHS[m.month - 1]} {m.year}", trading_stops=stops,
                                result_by=datetime.combine(_month_add(m, 2), time(0), NY)))
        if len(out) == 3:
            break
    return out


def find_period(x: Series, period: str, now: datetime) -> s.EconPeriod | None:
    return next((p for p in periods(x, now) if p.period == period), None)


async def latest(http: DataHttp, st: Settings, x: Series) -> s.EconLatest | None:
    """Best effort: the latest published value, to help pick a level. None without a key or on any error."""
    if not st.fred_api_key:
        return None
    try:
        body = await http.get_json("fred", f"{st.fred_api_url.rstrip('/')}/fred/series/observations", {
            "series_id": x.fred_ids[0], "api_key": st.fred_api_key, "file_type": "json", "sort_order": "desc",
            "limit": "13" if x.kind == "yoy" else "1"}, ttl=3600)
    except DataUnavailable:
        return None
    obs = [o for o in body.get("observations") or [] if isinstance(o, dict) and o.get("value") not in (".", "", None)]
    if not obs:
        return None
    if x.kind == "yoy":
        if len(obs) < 13:
            return None
        v = yoy_pct(str(obs[0]["value"]), str(obs[12]["value"]))
        return s.EconLatest(period=str(obs[0]["date"]), value=v) if v is not None else None
    return s.EconLatest(period=str(obs[0]["date"]), value=str(obs[0]["value"]))


def yoy_pct(now_index: str, year_ago_index: str) -> str | None:
    """'337.511', '324.800' → '3.9' : (a/b − 1)·100 rounded half up to 1 decimal, exact (Decimal on the strings)."""
    try:
        a, b = Decimal(now_index), Decimal(year_ago_index)
    except ArithmeticError:
        return None
    if b <= 0:
        return None
    # tenths of a percent = round_half_up(1000·(a − b)/b), done on integers
    num, den = 1000 * (a - b), b
    scale = Decimal(10) ** max(-num.as_tuple().exponent, -den.as_tuple().exponent, 0)  # type: ignore[operator]
    n, d = int(num * scale), int(den * scale)
    q, r = divmod(abs(n), d)
    if 2 * r >= d:
        q += 1
    q = q if n >= 0 else -q
    sign = "-" if q < 0 else ""
    return f"{sign}{abs(q) // 10}.{abs(q) % 10}"


def choices(now: datetime) -> list[tuple[Series, list[s.EconPeriod]]]:
    return [(x, periods(x, now)) for x in SERIES]
