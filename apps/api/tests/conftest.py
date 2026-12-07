"""Test harness: a throwaway database built from the migration files on the dev Postgres,
and a fake executor (httpx MockTransport) that writes the rows the real one would."""

from __future__ import annotations

import json
import secrets
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import asyncpg
import httpx
import pytest
import pytest_asyncio

from forefi_api.context import Ctx
from forefi_api.main import build_ctx, close_ctx, create_app
from forefi_api.settings import REPO_ROOT, Settings

MIGRATIONS = [
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0001_init.sql",
    REPO_ROOT / "apps" / "api" / "migrations" / "0002_api_prefs.sql",
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0003_sources_rounds.sql",
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0004_forefi_crew.sql",
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0005_creator_payouts.sql",
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0006_crew_data_markets.sql",
    REPO_ROOT / "infra" / "supabase" / "migrations" / "0007_oracle_points.sql",
]
FIXTURES = REPO_ROOT / "apps" / "api" / "tests" / "fixtures"
KEEPER_FIXTURES = REPO_ROOT / "services" / "keepers" / "test" / "fixtures"


class FakeData:
    """Stands in for the crew-market data providers (Pyth metadata, Open-Meteo geocoding, FRED, API-Sports).
    Answers come from the recorded fixtures; sports games are set per test in `games`."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.games: dict[str, dict[str, Any]] = {}
        self.down = False

    def reset(self) -> None:
        self.calls, self.games, self.down = [], {}, False

    async def handle(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        self.calls.append(f"{url.host}{url.path}")
        if self.down:
            return httpx.Response(503, text="down")
        if url.host == "hermes.pyth.network" and url.path == "/v2/price_feeds":
            name = {"equity": "pf_equity_AAPL", "metal": "pf_metal_XAU", "fx": "pf_fx_EUR"}.get(
                url.params.get("asset_type", ""))
            body = (FIXTURES / "pyth" / f"{name}.json").read_text() if name else "[]"
            return httpx.Response(200, text=body)
        if url.host.endswith("geocoding-api.open-meteo.com"):
            q = url.params.get("name", "").lower()
            f = KEEPER_FIXTURES / "weather" / ("geocoding_hanoi.json" if "hanoi" in q else "geocoding_no_results.json")
            return httpx.Response(200, text=f.read_text())
        if url.host.endswith("api-sports.io"):
            if request.headers.get("x-apisports-key") != "sports-test-key":
                return httpx.Response(200, json={"errors": {"token": "Missing application key"}, "response": []})
            if url.path == "/teams":
                return httpx.Response(200, json={"errors": [], "response": [{"team": {"id": 42, "name": "Arsenal"}}]})
            if url.path in ("/fixtures", "/games") and "id" in url.params:
                g = self.games.get(url.params["id"])
                return httpx.Response(200, json={"errors": [], "response": [g] if g else []})
            if url.path == "/fixtures":
                return httpx.Response(200, json={"errors": [], "response": list(self.games.values())})
            return httpx.Response(200, json={"errors": [], "response": []})
        if url.host == "api.stlouisfed.org":
            return httpx.Response(400, text=(KEEPER_FIXTURES / "fred" / "error_no_api_key.json").read_text())
        return httpx.Response(404, text="no fake for this host")


class FakeExecutor:
    """Speaks the internal API of docs/ARCHITECTURE.md and owns the same tables the executor owns."""

    def __init__(self) -> None:
        self.db: Any = None
        self.balances: dict[str, int] = {}
        self.fail: dict[str, tuple[int, dict[str, Any]]] = {}  # path prefix → (status, ApiErrorBody)
        self.down = False
        self.order_state = "ACCEPTED"
        self.calls: list[tuple[str, str, Any]] = []
        self.payout_state = "sent"
        self.demo_withdraw = False  # answer /internal/withdraw like the executor's demo book (DEMO_MODE)

    def reset(self) -> None:
        self.balances, self.fail, self.down, self.order_state, self.calls = {}, {}, False, "ACCEPTED", []
        self.payout_state = "sent"
        self.demo_withdraw = False

    async def handle(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("executor down")
        assert request.headers.get("x-internal-key") == "test-key"
        path = request.url.path
        body: Any = json.loads(request.content) if request.content else None
        self.calls.append((request.method, path, body))
        for prefix, (status, err) in self.fail.items():
            if path.startswith(prefix):
                return httpx.Response(status, json=err)
        if path == "/internal/quote":
            return await self._quote(body)
        if path == "/internal/orders" and request.method == "POST":
            return await self._order(body)
        if path.startswith("/internal/orders/") and path.endswith("/signed"):
            oid = path.split("/")[3]
            await self.db.execute("update orders set state = 'PLACING' where id = $1::uuid", oid)
            return httpx.Response(200, json={"id": oid, "state": "PLACING"})
        if path.startswith("/internal/orders/"):
            oid = path.split("/")[3]
            return httpx.Response(200, json={"id": oid, "toSign": [{"base64": "AAEC", "label": "Confirm your bet"}]})
        if path.startswith("/internal/balance/"):
            return httpx.Response(200, json={"available": str(self.balances.get(path.split("/")[3], 0))})
        if path == "/internal/withdraw" and self.demo_withdraw:
            wid = await self.db.fetchval(
                "insert into withdrawals (user_id, to_address, amount_micros, status, tx) "
                "values ($1::uuid, $2, $3, 'done', 'demo-' || gen_random_uuid()::text) returning id",
                body["userId"], body["toAddress"], int(body["amount"]))
            return httpx.Response(200, json={"id": str(wid), "toSign": {"base64": "", "label": "Demo"}, "demo": True})
        if path == "/internal/withdraw":
            wid = await self.db.fetchval(
                "insert into withdrawals (user_id, to_address, amount_micros) values ($1::uuid, $2, $3) returning id",
                body["userId"], body["toAddress"], int(body["amount"]))
            return httpx.Response(200, json={"id": str(wid), "toSign": {"base64": "AAEC", "label": "Send money"}})
        if path.startswith("/internal/withdraw/"):
            return httpx.Response(200, json={"status": "sent", "tx": "5igSECRETtx"})
        if path.startswith("/internal/creator-payouts/") and path.endswith("/send"):
            pid = path.split("/")[3]
            row = await self.db.fetchrow(
                "update creator_payouts set state = $2 where id = $1::uuid and state in ('requested', 'sending') "
                "returning id, amount_micros, state", pid, self.payout_state)
            row = row or await self.db.fetchrow(
                "select id, amount_micros, state from creator_payouts where id = $1::uuid", pid)
            return httpx.Response(200, json={"id": str(row["id"]), "amount": str(row["amount_micros"]),
                                             "state": row["state"], "signature": None})
        if path == "/internal/crew/markets":
            return await self._crew(body)
        if path.endswith("/liquidity") and request.method == "GET":
            usd = int(request.url.params["usd"])
            return httpx.Response(200, json={"pool": "50000000", "poolAfter": str(50_000_000 + usd),
                                             "feeSharePct": 12.5, "paidBackUntil": "2027-01-01T00:00:00Z"})
        if path == "/internal/chart":
            return httpx.Response(200, json={"points": [{"t": 1, "c": 40}, {"t": 2, "c": 46.5}]})
        if path == "/internal/health":
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"code": "not_found", "message": "No such route."})

    async def _quote(self, b: dict[str, Any]) -> httpx.Response:
        m = await self.db.fetchrow("select * from markets where id = $1::uuid", b["marketId"])
        if m is None:
            return httpx.Response(404, json={"code": "not_found", "message": "That market wasn't found."})
        price = int(m["yes_price_micros"] if b["outcome"] == "yes" else m["no_price_micros"])
        if b["side"] == "buy":
            usd = int(b["usd"])
            shares = usd * 1_000_000 // price
        else:
            shares = int(b["shares"])
            usd = shares * price // 1_000_000
        expires = datetime.now(UTC) + timedelta(seconds=30)
        qid = await self.db.fetchval(
            """insert into quotes (user_id, market_id, outcome, side, usd_micros, shares, avg_price_micros,
                                   venue_id, expires_at)
               values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9) returning id""",
            b["userId"], b["marketId"], b["outcome"], b["side"], usd, shares, price, m["venue_id"], expires)
        out: dict[str, Any] = {
            "id": str(qid), "userId": b["userId"], "marketId": b["marketId"], "outcome": b["outcome"],
            "side": b["side"], "usdMicros": str(usd), "shares": str(shares), "avgPriceMicros": str(price),
            "feeMicros": "0", "venueId": m["venue_id"], "expiresAt": expires.isoformat(),
            "payout": str(shares), "etaSeconds": 2, "breakdown": [{"label": "Fees", "amount": "0"}],
        }
        if b["side"] == "sell":
            out["profit"] = "1500000"
        return httpx.Response(200, json=out)

    async def _order(self, b: dict[str, Any]) -> httpx.Response:
        q = await self.db.fetchrow("select * from quotes where id = $1::uuid", b["quoteId"])
        if q is None:
            return httpx.Response(409, json={"code": "quote_expired", "message": "That price expired."})
        row = await self.db.fetchrow(
            """insert into orders (user_id, market_id, quote_id, idempotency_key, outcome, side, usd_micros,
                                   shares_est, venue_id, state, copied_from_user_id)
               values ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid)
               on conflict (user_id, idempotency_key) do update set updated_at = now()
               returning id, state""",
            b["userId"], q["market_id"], q["id"], b["idempotencyKey"], q["outcome"], q["side"], q["usd_micros"],
            q["shares"], q["venue_id"], self.order_state, b.get("copiedFromUserId"))
        out: dict[str, Any] = {"id": str(row["id"]), "state": row["state"]}
        if row["state"] == "NEEDS_SIGNATURE":
            out["toSign"] = [{"base64": "AAEC", "label": "Confirm your bet"}]
        return httpx.Response(200, json=out)

    async def _crew(self, b: dict[str, Any]) -> httpx.Response:
        req = b["req"]
        eid = await self.db.fetchval(
            """insert into events (venue_id, venue_event_id, title, category, close_time, creator_user_id)
               values ('pm_amm', $1, $2, $3, $4, $5::uuid) returning id""",
            f"crew-{b['idempotencyKey']}", req["question"], req["category"],
            datetime.fromisoformat(req["tradingStops"].replace("Z", "+00:00")), b["userId"])
        price = req["startingOddsPct"] * 10_000
        mid = await self.db.fetchval(
            """insert into markets (event_id, venue_id, venue_market_id, title, close_time, yes_price_micros,
                                    no_price_micros, liquidity_micros)
               values ($1, 'pm_amm', $2, $3, $4, $5, $6, $7) returning id""",
            eid, f"crew-m-{b['idempotencyKey']}", req["question"],
            datetime.fromisoformat(req["tradingStops"].replace("Z", "+00:00")), price, 1_000_000 - price,
            int(req["seed"]))
        return httpx.Response(200, json={"eventId": str(eid), "marketIds": [str(mid)], "order": None})


class PushSink:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []
        self.fail = False

    async def handle(self, request: httpx.Request) -> httpx.Response:
        if self.fail:
            raise httpx.ConnectError("push down")
        self.messages += json.loads(request.content)
        return httpx.Response(200, json={"data": []})


@pytest_asyncio.fixture(scope="session")
async def database_url() -> AsyncIterator[str]:
    base = Settings().database_url
    name = f"forefi_test_{secrets.token_hex(4)}"
    admin = await asyncpg.connect(base)
    await admin.execute(f'create database "{name}"')
    url = base.rsplit("/", 1)[0] + f"/{name}"
    try:
        conn = await asyncpg.connect(url)
        for path in MIGRATIONS:
            await conn.execute(path.read_text())
        await conn.close()
        yield url
    finally:
        await admin.execute(f'drop database if exists "{name}" with (force)')
        await admin.close()


@pytest_asyncio.fixture(scope="session")
async def fake_executor() -> FakeExecutor:
    return FakeExecutor()


@pytest_asyncio.fixture(scope="session")
async def push() -> PushSink:
    return PushSink()


@pytest_asyncio.fixture(scope="session")
async def fake_data() -> FakeData:
    return FakeData()


@pytest_asyncio.fixture(scope="session")
async def ctx(database_url: str, fake_executor: FakeExecutor, push: PushSink, fake_data: FakeData
              ) -> AsyncIterator[Ctx]:
    settings = Settings(
        _env_file=None,
        env="test", database_url=database_url, internal_key="test-key", forefi_dev_auth="1",
        forefi_dev_wallet="DevWa11et1111111111111111111111111111111111", background_tasks=False,
        privy_app_id="", privy_app_secret="", relay_api_key="",
        sports_api_key="sports-test-key", fred_api_key="", open_meteo_api_key="",
    )
    c = await build_ctx(settings, executor_transport=httpx.MockTransport(fake_executor.handle),
                        push_transport=httpx.MockTransport(push.handle),
                        data_transport=httpx.MockTransport(fake_data.handle))
    fake_executor.db = c.db
    assert c.caps.user_prefs and c.caps.copy_opts
    yield c
    await close_ctx(c)


@pytest_asyncio.fixture(autouse=True)
async def clean(ctx: Ctx, fake_executor: FakeExecutor, push: PushSink, fake_data: FakeData) -> AsyncIterator[None]:
    yield
    await ctx.notifier.drain()
    await ctx.db.execute(
        """truncate users, events, market_groups, coverage_snapshots, audit_log, quotes, orders, posts,
                    notifications, deposits, withdrawals, disputes restart identity cascade""")
    fake_executor.reset()
    fake_data.reset()
    ctx.data.http._cache.clear()
    push.messages.clear()
    push.fail = False


@pytest_asyncio.fixture
async def client(ctx: Ctx) -> AsyncIterator[httpx.AsyncClient]:
    app = create_app(ctx=ctx)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api") as c:
        yield c


def auth(handle: str) -> dict[str, str]:
    return {"authorization": f"Bearer dev:{handle}"}


async def login(client: httpx.AsyncClient, handle: str) -> str:
    res = await client.post("/v1/auth/session", headers=auth(handle))
    assert res.status_code == 200, res.text
    return str(res.json()["id"])


async def seed_event(
    db: Any, title: str, *, venue: str = "jupiter", category: str = "crypto",
    markets: list[tuple[str, int | None, int | None]] | None = None, volume: int = 1_000_000,
    close_in: timedelta | None = timedelta(days=7), creator: str | None = None,
) -> tuple[str, list[str]]:
    """markets = [(title, yes_price_micros, prev_yes_price_micros)]."""
    markets = markets or [(title, 600_000, 550_000)]
    eid = await db.fetchval(
        """insert into events (venue_id, venue_event_id, title, category, is_multi, volume_24h_micros,
                               volume_micros, close_time, rules, creator_user_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'Resolves YES if it happens.', $9::uuid) returning id""",
        venue, uuid.uuid4().hex, title, category, len(markets) > 1, volume, volume * 10,
        datetime.now(UTC) + close_in if close_in is not None else None, creator)
    ids: list[str] = []
    for i, (mt, yes, prev) in enumerate(markets):
        mid = await db.fetchval(
            """insert into markets (event_id, venue_id, venue_market_id, title, yes_price_micros, no_price_micros,
                                    yes_bid_micros, no_bid_micros, prev_yes_price_micros, sort_order, close_time)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id""",
            eid, venue, uuid.uuid4().hex, mt, yes, 1_000_000 - yes if yes is not None else None,
            yes - 10_000 if yes is not None else None, 990_000 - yes if yes is not None else None, prev, i,
            datetime.now(UTC) + close_in if close_in is not None else None)
        ids.append(str(mid))
    return str(eid), ids


async def seed_position(db: Any, user_id: str, market_id: str, outcome: str, shares: int, cost: int,
                        venue: str = "jupiter") -> None:
    await db.execute(
        """insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros)
           values ($1::uuid, $2::uuid, $3, $4, $5, $6)""",
        user_id, market_id, outcome, venue, shares, cost)


def assert_no_floats(value: Any, path: str = "$") -> None:
    """Money must never travel as a JSON number with a fraction. Chart points and one percentage are exempt."""
    if isinstance(value, float):
        raise AssertionError(f"float leaked at {path}: {value!r}")
    if isinstance(value, dict):
        for k, v in value.items():
            if k in ("c", "feeSharePct"):
                continue
            assert_no_floats(v, f"{path}.{k}")
    elif isinstance(value, list):
        for i, v in enumerate(value):
            assert_no_floats(v, f"{path}[{i}]")


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
