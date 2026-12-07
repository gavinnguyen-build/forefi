"""Demo-only short price markets and the devnet on-chain Pyth feed list."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from forefi_api import schemas as s
from forefi_api.context import Ctx
from forefi_api.services.crew_data import prices, spec
from forefi_api.settings import Settings

NOW = datetime(2026, 12, 7, 4, 0, tzinfo=UTC)


def _settings(**kw: object) -> Settings:
    return Settings(_env_file=None, **kw)  # type: ignore[arg-type]


async def _derive(ctx: Ctx, st: Settings, minutes: int, symbol: str = "SOL") -> spec.Derived:
    sb = s.SettledByFeed(kind="price_feed", symbol=symbol, op=">", value="100", at=NOW + timedelta(minutes=minutes))
    return await spec.derive(sb, http=ctx.data.http, sports=ctx.data.sports, st=st, now=NOW)


async def test_short_price_markets_only_in_demo_mode(ctx: Ctx) -> None:
    normal = _settings(env="development")
    with pytest.raises(spec.Invalid, match="an hour"):
        await _derive(ctx, normal, 10)
    assert (await _derive(ctx, normal, 61)).preview.trading_stops == NOW + timedelta(minutes=61)

    demo = _settings(env="development", demo_mode=True)
    assert spec.price_min_lead(demo) == timedelta(minutes=7)
    d = await _derive(ctx, demo, 8)
    assert d.preview.trading_stops == NOW + timedelta(minutes=8)
    # pm-AMM needs end_ts > now + 300 s: the demo floor keeps a margin above it.
    with pytest.raises(spec.Invalid, match="7 minutes"):
        await _derive(ctx, demo, 5)


def test_short_price_markets_refused_in_production() -> None:
    prod = _settings(env="production", demo_mode=True)
    with pytest.raises(RuntimeError, match="production"):
        spec.price_min_lead(prod)
    assert spec.price_min_lead(_settings(env="production")) == timedelta(hours=1)


async def test_devnet_onchain_feed_list(ctx: Ctx) -> None:
    st = _settings(env="development", pm_amm_cluster="devnet", pyth_api_key="")
    assert st.pyth_devnet_onchain
    assert [p.symbol for p in prices.search("", devnet_onchain=True)] == ["BTC", "ETH", "SOL"]
    with pytest.raises(spec.Invalid, match="list"):
        await _derive(ctx, st, 120, symbol="XAU")
    assert (await _derive(ctx, st, 120, symbol="BTC")).settled_by.symbol == "BTC"  # type: ignore[union-attr]
    assert not _settings(pm_amm_cluster="devnet", pyth_api_key="k").pyth_devnet_onchain
    assert not _settings(pm_amm_cluster="mainnet").pyth_devnet_onchain


def test_explorer_links_follow_the_pm_amm_cluster() -> None:
    from forefi_api.services.portfolio import explorer_url

    assert explorer_url("5ig", "pm_amm", "devnet") == "https://explorer.solana.com/tx/5ig?cluster=devnet"
    assert explorer_url("5ig", "pm_amm", "mainnet") == "https://explorer.solana.com/tx/5ig"
    assert explorer_url("5ig", "jupiter", "devnet") == "https://explorer.solana.com/tx/5ig"
