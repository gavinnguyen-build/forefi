"""Machine-readable data that settles crew markets (docs/DECISIONS.md D6): Pyth prices, Open-Meteo weather,
FRED economic series, API-Sports results. Every outside call goes through `DataHttp` (timeouts, cache)."""

from __future__ import annotations

import httpx

from ...settings import Settings
from .http import DataHttp
from .sports import SportsClient


class DataSources:
    def __init__(self, st: Settings, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.http = DataHttp(transport=transport)
        self.sports = SportsClient(self.http, st)

    async def aclose(self) -> None:
        await self.http.aclose()
