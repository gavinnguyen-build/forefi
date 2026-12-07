"""Demo mode (scripts/demo): only the demo user gets a balance without a wallet; refused in production."""

from __future__ import annotations

import httpx
import pytest

from forefi_api.context import Ctx
from forefi_api.main import create_app
from forefi_api.settings import Settings

from .conftest import FakeExecutor, auth, login

pytestmark = pytest.mark.anyio


def test_demo_mode_is_refused_in_production() -> None:
    settings = Settings(_env_file=None, env="production", demo_mode=True, internal_key="x" * 40)
    with pytest.raises(RuntimeError, match="production"):
        create_app(settings)
    assert Settings(_env_file=None, env="development", demo_mode=True).demo_enabled is True
    assert Settings(_env_file=None, env="production").demo_enabled is False


async def test_demo_user_balance_without_wallet(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    await login(client, "devfirst")  # takes the dev wallet
    tun = await login(client, "tun")
    other = await login(client, "sam")
    fake_executor.balances[tun] = 250_000_000
    fake_executor.balances[other] = 99_000_000
    # Demo mode off: no wallet → 0, the executor is not asked.
    assert (await client.get("/v1/me/balance", headers=auth("tun"))).json()["available"] == "0"
    ctx.settings.demo_mode = True
    try:
        assert (await client.get("/v1/me/balance", headers=auth("tun"))).json()["available"] == "250000000"
        # Only the demo user.
        assert (await client.get("/v1/me/balance", headers=auth("sam"))).json()["available"] == "0"
    finally:
        ctx.settings.demo_mode = False


async def test_demo_one_tap_is_simulated_for_the_demo_user_only(client: httpx.AsyncClient, ctx: Ctx) -> None:
    await login(client, "tun")
    await login(client, "sam")
    body = {"signerId": "dev", "perTrade": "25000000", "perDay": "100000000"}
    # Demo mode off: 1-tap is "coming soon" for everyone (ONE_TAP_REAL_MONEY is off).
    me = (await client.get("/v1/me", headers=auth("tun"))).json()
    assert me["oneTap"]["available"] is False
    assert (await client.post("/v1/me/one-tap", headers=auth("tun"), json=body)).status_code == 422
    ctx.settings.demo_mode = True
    try:
        assert (await client.get("/v1/me", headers=auth("tun"))).json()["oneTap"]["available"] is True
        assert (await client.get("/v1/me", headers=auth("sam"))).json()["oneTap"]["available"] is False
        assert (await client.post("/v1/me/one-tap", headers=auth("sam"), json=body)).status_code == 422
        res = await client.post("/v1/me/one-tap", headers=auth("tun"), json=body)
        assert res.status_code == 200, res.text
        assert res.json()["oneTap"] | {"expiresAt": None} == {
            "enabled": True, "available": True, "perTrade": "25000000", "perDay": "100000000", "expiresAt": None}
        grant = await ctx.db.fetchrow("select signer_id, policy from session_grants where revoked_at is null")
        assert grant["signer_id"] == "demo-simulated"
        assert grant["policy"] == {"demo": True}
    finally:
        ctx.settings.demo_mode = False
    # Off again: the stored demo grant does not turn 1-tap on.
    assert (await client.get("/v1/me", headers=auth("tun"))).json()["oneTap"]["enabled"] is False


async def test_demo_deposit_processes_then_credits(client: httpx.AsyncClient, ctx: Ctx) -> None:
    tun = await login(client, "tun")
    ctx.settings.demo_mode = True
    try:
        res = await client.post("/v1/deposit/intent", headers=auth("tun"), json={"method": "apple_pay",
                                                                                  "amount": "50000000"})
        assert res.status_code == 200, res.text
        intent = res.json()
        assert intent["demo"] is True and intent["status"] == "processing"
        assert intent.get("funding") is None and intent.get("url") is None
        # Still "processing" for a short moment.
        assert (await client.get(f"/v1/deposit/{intent['id']}", headers=auth("tun"))).json()["status"] == "processing"
        await ctx.db.execute("update deposits set created_at = now() - interval '10 seconds' where id = $1::uuid",
                             intent["id"])
        assert (await client.get(f"/v1/deposit/{intent['id']}", headers=auth("tun"))).json()["status"] == "done"
        row = await ctx.db.fetchrow("select provider, status, amount_micros from deposits where user_id = $1::uuid",
                                    tun)
        assert dict(row) == {"provider": "demo", "status": "done", "amount_micros": 50_000_000}
        # Crypto: an obviously-not-real placeholder, labelled demo.
        crypto = (await client.post("/v1/deposit/intent", headers=auth("tun"),
                                    json={"method": "crypto", "amount": "20000000"})).json()
        assert crypto["demo"] is True
        assert crypto["address"].startswith("DEMO-") and "not-a-real-address" in crypto["address"]
        assert "Demo" in crypto["network"]
        # The activity row says Demo.
        hist = (await client.get("/v1/me/wallet", headers=auth("tun"))).json()["history"]
        assert any(h["kind"] == "added" and h["title"] == "Apple Pay · Demo" for h in hist)
    finally:
        ctx.settings.demo_mode = False
    # Without demo mode: no simulated deposit; the real path needs a wallet.
    res = await client.post("/v1/deposit/intent", headers=auth("tun"), json={"method": "card", "amount": "50000000"})
    assert res.status_code != 200 or res.json().get("demo") is None
    assert await ctx.db.fetchval("select count(*) from deposits where provider = 'demo' and status = 'processing'") == 1


async def test_demo_withdraw_needs_no_signature(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    await login(client, "tun")
    fake_executor.demo_withdraw = True
    body = {"amount": "5000000", "toAddress": "So11111111111111111111111111111111111111112"}
    try:
        # The API only trusts a demo answer in demo mode.
        res = await client.post("/v1/withdraw", headers=auth("tun"), json=body)
        assert res.status_code != 200 or not res.json().get("demo")
        ctx.settings.demo_mode = True
        res = await client.post("/v1/withdraw", headers=auth("tun"), json=body)
        assert res.status_code == 200, res.text
        assert res.json()["demo"] is True and res.json()["toSign"]["base64"] == ""
        hist = (await client.get("/v1/me/wallet", headers=auth("tun"))).json()["history"]
        assert any(h["kind"] == "withdrew" and h["title"] == "Your wallet · Demo" for h in hist)
    finally:
        ctx.settings.demo_mode = False


async def test_auto_copy_of_a_tracked_sharp_notifies_the_follower_when_filled(
    client: httpx.AsyncClient, ctx: Ctx, fake_executor: FakeExecutor
) -> None:
    from .conftest import seed_event

    tun = await login(client, "tun")
    whale = str(await ctx.db.fetchval(
        "insert into users (handle, kind) values ('whale', 'tracked') returning id"))
    _, mids = await seed_event(ctx.db, "BTC above $120k")
    rule = {"perTrade": "10000000", "perDay": "15000000", "active": True}
    assert (await client.put(f"/v1/copy-rules/{whale}", headers=auth("tun"), json=rule)).status_code == 200
    fake_executor.order_state = "RECONCILED"  # a paper trade fills at once

    async def whale_buy(ref: str) -> None:
        await ctx.db.execute(
            "insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref) "
            "values ($1::uuid, 'trade', $2::uuid, 'yes', 'buy', 500000000, 600000, $3)", whale, mids[0], ref)

    await whale_buy("sig-1")
    await ctx.copy_engine.poll_once()
    orders = await ctx.db.fetch("select usd_micros, copied_from_user_id, idempotency_key from orders "
                                "where user_id = $1::uuid", tun)
    assert [(r["usd_micros"], str(r["copied_from_user_id"])) for r in orders] == [(10_000_000, whale)]
    assert orders[0]["idempotency_key"].startswith("copy:")
    note = await ctx.db.fetchrow("select kind, title from notifications where user_id = $1::uuid and kind = 'order'",
                                 tun)
    assert dict(note) == {"kind": "order", "title": "Copied whale: bought YES · $10"}
    # The rule's daily cap: a second $10 would make $20 > $15.
    await whale_buy("sig-2")
    await ctx.copy_engine.poll_once()
    assert await ctx.db.fetchval("select count(*) from orders where user_id = $1::uuid", tun) == 1


async def test_demo_deposit_credits_even_if_the_app_stops_polling(client: httpx.AsyncClient, ctx: Ctx) -> None:
    tun = await login(client, "tun")
    ctx.settings.demo_mode = True
    try:
        intent = (await client.post("/v1/deposit/intent", headers=auth("tun"),
                                    json={"method": "card", "amount": "25000000"})).json()
        await ctx.db.execute("update deposits set created_at = now() - interval '10 seconds' where id = $1::uuid",
                             intent["id"])
        await client.get("/v1/me/balance", headers=auth("tun"))
        assert await ctx.db.fetchval("select status from deposits where user_id = $1::uuid", tun) == "done"
    finally:
        ctx.settings.demo_mode = False
