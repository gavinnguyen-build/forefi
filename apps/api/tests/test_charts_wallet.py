"""App-polish contract: wallet explorer link, Advanced rows, local-day question, rules data, underlying price."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from forefi_api import mapping
from forefi_api import schemas as s
from forefi_api.context import Ctx
from forefi_api.services import markets, portfolio
from forefi_api.services.crew_data import spec

from .conftest import auth, login, seed_event

SOL_FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d"


def test_account_explorer_url_follows_the_cluster() -> None:
    assert portfolio.account_explorer_url("Abc", "devnet") == "https://explorer.solana.com/address/Abc?cluster=devnet"
    assert portfolio.account_explorer_url("Abc", " DevNet ") == "https://explorer.solana.com/address/Abc?cluster=devnet"
    assert portfolio.account_explorer_url("Abc", "mainnet") == "https://explorer.solana.com/address/Abc"
    assert portfolio.account_explorer_url("Abc", "mainnet-beta") == "https://explorer.solana.com/address/Abc"


def test_oracle_price_is_exact() -> None:
    assert markets.oracle_price_str(5_954_000_000, -8) == "59.54"
    assert markets.oracle_price_str(6_789_012_345_678, -8) == "67890.12345678"
    assert markets.oracle_price_str(15_000, -2) == "150"
    assert markets.oracle_price_str(0, -8) == "0"


def test_quote_demo_flag() -> None:
    base: dict[str, Any] = {"id": "q", "marketId": "m", "outcome": "yes", "side": "buy", "usdMicros": "1000000",
                            "shares": "2000000", "avgPriceMicros": "500000", "payout": "2000000",
                            "expiresAt": "2026-12-07T00:00:00Z", "etaSeconds": 1, "breakdown": []}
    assert mapping.quote_from_executor({**base, "demo": True}).demo is True
    plain = mapping.quote_from_executor({**base, "demo": False})
    assert plain.demo is None and "demo" not in json.loads(plain.model_dump_json(by_alias=True))


async def test_question_names_the_users_local_day(ctx: Ctx) -> None:
    now = datetime(2026, 12, 7, 10, 0, tzinfo=UTC)
    sb = s.SettledByFeed(kind="price_feed", symbol="SOL", op=">", value="59.54",
                         at=datetime(2026, 12, 7, 19, 23, tzinfo=UTC))

    async def q(tz: str | None) -> s.DataPreview:
        return (await spec.derive(sb, http=ctx.data.http, sports=ctx.data.sports, st=ctx.settings, now=now,
                                  tz=tz)).preview

    local = await q("Asia/Ho_Chi_Minh")
    assert local.question == "Solana above $59.54 on Dec 8?"
    assert "December 7, 2026 at 19:23 UTC" in local.yes_if  # the rule stays in UTC
    assert (await q(None)).question == "Solana above $59.54 on Dec 7?"
    assert (await q("Not/AZone")).question == "Solana above $59.54 on Dec 7?"
    assert (await q("../../etc/passwd")).question == "Solana above $59.54 on Dec 7?"
    assert (await q("America/Los_Angeles")).question == "Solana above $59.54 on Dec 7?"


async def test_preview_endpoint_takes_tz(client: httpx.AsyncClient) -> None:
    await login(client, "sam")
    at = (datetime.now(UTC) + timedelta(days=3)).replace(hour=20, minute=0, second=0, microsecond=0)
    body = {"settledBy": {"kind": "price_feed", "symbol": "SOL", "op": ">", "value": "60", "at": at.isoformat()}}
    utc = (await client.post("/v1/crew/data/preview", headers=auth("sam"), json=body)).json()
    vn_body = {**body, "tz": "Asia/Ho_Chi_Minh"}
    vn = (await client.post("/v1/crew/data/preview", headers=auth("sam"), json=vn_body)).json()
    assert utc["ok"] and vn["ok"]
    assert utc["question"].endswith(f"on {at:%b} {at.day}?")
    nxt = at + timedelta(days=1)
    assert vn["question"].endswith(f"on {nxt:%b} {nxt.day}?")  # 20:00 UTC is 03:00 next day in Ho Chi Minh City
    assert vn["yesIf"] == utc["yesIf"]


async def _price_market(ctx: Ctx, creator: str, at: datetime) -> tuple[str, str]:
    eid, mids = await seed_event(ctx.db, "Solana above $59.54 on Dec 7?", venue="pm_amm", creator=creator)
    detail = {"settledBy": {"kind": "price_feed", "symbol": "SOL", "feedId": SOL_FEED, "op": ">", "value": "59.54",
                            "at": at.isoformat().replace("+00:00", "Z")}, "resultBy": None}
    await ctx.db.execute(
        "insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, "
        "resolution_detail) values ($1::uuid, $2::uuid, 25000000, 5000, 'oracle', $3::jsonb)",
        mids[0], creator, detail)
    return eid, mids[0]


async def test_crew_info_carries_the_data_spec_and_underlying_points(client: httpx.AsyncClient, ctx: Ctx) -> None:
    sam = await login(client, "sam")
    at = datetime.now(UTC) + timedelta(hours=2)
    eid, _ = await _price_market(ctx, sam, at)
    ev = (await client.get(f"/v1/events/{eid}", headers=auth("sam"))).json()
    sbd = ev["crewInfo"]["settledByData"]
    assert sbd["kind"] == "price_feed" and sbd["symbol"] == "SOL" and sbd["op"] == ">" and sbd["value"] == "59.54"
    assert sbd["feedId"] == SOL_FEED

    now = datetime.now(UTC)
    await ctx.db.execute("truncate oracle_points")
    await ctx.db.executemany(
        "insert into oracle_points (feed_id, ts, price, expo) values ($1, $2, $3, -8)",
        [(SOL_FEED, now - timedelta(hours=3), 5_900_000_000), (SOL_FEED, now - timedelta(minutes=20), 5_960_000_000),
         (SOL_FEED, now - timedelta(minutes=10), 5_951_234_567), ("other", now - timedelta(minutes=5), 1)])
    u = (await client.get(f"/v1/events/{eid}/underlying", headers=auth("sam"), params={"range": "1H"})).json()
    assert u["symbol"] == "SOL" and u["name"] == "Solana" and u["unit"] == "$"
    assert u["op"] == ">" and u["level"] == "59.54" and u["at"].startswith(at.strftime("%Y-%m-%dT%H:%M"))
    assert [p["p"] for p in u["points"]] == ["59.6", "59.51234567"]
    assert all(isinstance(p["t"], int) for p in u["points"])
    every = (await client.get(f"/v1/events/{eid}/underlying", headers=auth("sam"), params={"range": "ALL"})).json()
    assert [p["p"] for p in every["points"]] == ["59", "59.6", "59.51234567"]

    # A market read 15 minutes ago: samples after its read window (the feed is still sampled for others) are left out.
    past, _ = await _price_market(ctx, sam, now - timedelta(minutes=15))
    done = (await client.get(f"/v1/events/{past}/underlying", headers=auth("sam"), params={"range": "ALL"})).json()
    assert [p["p"] for p in done["points"]] == ["59", "59.6"]

    # Not a crew price market: null.
    other, _ = await seed_event(ctx.db, "BTC above $120k")
    res = await client.get(f"/v1/events/{other}/underlying", headers=auth("sam"))
    assert res.status_code == 200 and res.json() is None
    await ctx.db.execute("truncate oracle_points")


async def test_legacy_link_market_has_no_data_spec(client: httpx.AsyncClient, ctx: Ctx) -> None:
    sam = await login(client, "sam")
    eid, mids = await seed_event(ctx.db, "Will Fi wink?", venue="pm_amm", creator=sam)
    await ctx.db.execute(
        "insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, "
        "resolution_detail) values ($1::uuid, $2::uuid, 25000000, 5000, 'source', $3::jsonb)",
        mids[0], sam, {"settledBy": {"kind": "source", "url": "https://example.com"}})
    ev = (await client.get(f"/v1/events/{eid}", headers=auth("sam"))).json()
    assert ev["crewInfo"].get("settledByData") is None
