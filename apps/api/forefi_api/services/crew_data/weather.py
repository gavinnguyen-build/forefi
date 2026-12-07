"""Open-Meteo for weather crew markets (docs/venues/weather.md).

- Geocoding: GET {geocoding}/v1/search?name=&count=&language=en&format=json → {results?: [{id, name, latitude,
  longitude, country, admin1, timezone, population?}]} (no `results` key when nothing matches).
- Settlement reads the Historical Weather API (keeper), `models=ecmwf_ifs`, from the 4th local day after the date.
- The free hosts are for non-commercial use only; with OPEN_METEO_API_KEY set we use the `customer-` hosts and send
  `apikey` (never logged).
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ... import schemas as s
from ...settings import Settings
from .http import DataHttp

#: Days after the local day ends before the value is read (IFS archive runs ~2 days behind, plus one of margin).
READ_AFTER_DAYS = 3
#: How far ahead a weather market may be dated.
MAX_AHEAD_DAYS = 60


def geocoding_url(st: Settings) -> str:
    if st.open_meteo_geocoding_url:
        return st.open_meteo_geocoding_url.rstrip("/")
    return "https://customer-geocoding-api.open-meteo.com" if st.open_meteo_api_key else \
        "https://geocoding-api.open-meteo.com"


def _coord(v: object) -> str | None:
    if isinstance(v, Decimal | int):
        return format(Decimal(v).quantize(Decimal("0.0001")), "f")
    return None


async def search_cities(http: DataHttp, st: Settings, q: str) -> list[s.WeatherPlace]:
    name = q.strip()
    if len(name) < 2:
        return []
    params = {"name": name[:80], "count": "10", "language": "en", "format": "json"}
    if st.open_meteo_api_key:
        params["apikey"] = st.open_meteo_api_key
    body = await http.get_json("open-meteo", f"{geocoding_url(st)}/v1/search", params, ttl=24 * 3600)
    out: list[s.WeatherPlace] = []
    for r in body.get("results") or [] if isinstance(body, dict) else []:
        lat, lon, tz = _coord(r.get("latitude")), _coord(r.get("longitude")), r.get("timezone")
        if lat is None or lon is None or not isinstance(tz, str) or not valid_zone(tz):
            continue
        out.append(s.WeatherPlace(id=str(r.get("id")), name=str(r.get("name") or ""), admin1=r.get("admin1"),
                                  country=str(r.get("country") or r.get("country_code") or ""),
                                  lat=lat, lon=lon, timezone=tz))
    return out


def valid_zone(tz: str) -> bool:
    try:
        ZoneInfo(tz)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    return True


def day_bounds(d: date, tz: str) -> tuple[datetime, datetime]:
    """Start of the local day `d` and of the next one, as aware datetimes."""
    z = ZoneInfo(tz)
    return datetime.combine(d, time(0), z), datetime.combine(d + timedelta(days=1), time(0), z)


def times(d: date, tz: str) -> tuple[datetime, datetime]:
    """(tradingStops, resultBy): trading stops when the local day starts; read from 3 days after it ends."""
    start, end = day_bounds(d, tz)
    return start, end + timedelta(days=READ_AFTER_DAYS)


def utc_offset_label(d: date, tz: str) -> str:
    off = datetime.combine(d, time(12), ZoneInfo(tz)).utcoffset() or timedelta(0)
    mins = int(off.total_seconds() // 60)
    sign = "+" if mins >= 0 else "−"
    h, m = divmod(abs(mins), 60)
    return f"UTC{sign}{h}" + (f":{m:02d}" if m else "")
