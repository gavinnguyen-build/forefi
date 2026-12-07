"""Small HTTP client for the crew-market data sources: short timeouts, an in-memory TTL cache, JSON numbers
parsed as `Decimal` (never float), and errors that never echo the request URL (it may carry a key)."""

from __future__ import annotations

import json
import re
import time
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx


class DataUnavailable(Exception):
    """The provider could not answer right now (network, 5xx, bad key). Safe to show as 'try again'."""

    def __init__(self, source: str, status: int | None = None) -> None:
        super().__init__(f"{source} unavailable" + (f" ({status})" if status else ""))
        self.source = source
        self.status = status


class DataHttp:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None, timeout: float = 6.0,
                 max_entries: int = 2000) -> None:
        self._client = httpx.AsyncClient(timeout=timeout, transport=transport,
                                         headers={"accept": "application/json", "user-agent": "forefi-api"})
        self._cache: dict[str, tuple[float, Any]] = {}
        self._max = max_entries

    async def get_json(self, source: str, url: str, params: dict[str, str] | None = None, *, ttl: float = 300,
                       headers: dict[str, str] | None = None, ok_status: tuple[int, ...] = (200,)) -> Any:
        key = url + "?" + "&".join(f"{k}={v}" for k, v in sorted((params or {}).items()))
        hit = self._cache.get(key)
        now = time.monotonic()
        if hit and hit[0] > now:
            return hit[1]
        try:
            r = await self._client.get(url, params=params, headers=headers)
        except httpx.HTTPError as exc:
            raise DataUnavailable(source) from exc
        if r.status_code not in ok_status:
            raise DataUnavailable(source, r.status_code)
        try:
            body = json.loads(r.text, parse_float=Decimal)
        except ValueError as exc:
            raise DataUnavailable(source, r.status_code) from exc
        if len(self._cache) >= self._max:
            self._cache.clear()
        if ttl > 0:
            self._cache[key] = (now + ttl, body)
        return body

    async def aclose(self) -> None:
        await self._client.aclose()


_DEC = re.compile(r"-?\d{1,12}(\.\d{1,8})?")


def parse_dec(text: str, *, signed: bool = False, max_dp: int = 8) -> Decimal | None:
    """A user threshold: '68000', '4.25', '-3.5' (signed only). None when it isn't one."""
    t = text.strip()
    if not _DEC.fullmatch(t) or (t.startswith("-") and not signed):
        return None
    if "." in t and len(t.split(".", 1)[1].rstrip("0")) > max_dp:  # "-2.50" is 1 decimal
        return None
    try:
        return Decimal(t)
    except InvalidOperation:
        return None


def fmt_dec(d: Decimal) -> str:
    """'45000' → '45,000', '4.25' → '4.25' (no exponent, grouping on the whole part)."""
    s = format(d, "f")
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    neg = s.startswith("-")
    s = s.lstrip("-")
    whole, _, frac = s.partition(".")
    whole = f"{int(whole):,}"
    return ("-" if neg else "") + whole + (f".{frac}" if frac else "")
