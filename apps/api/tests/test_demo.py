"""Demo mode (docs/DEMO_SCRIPT.md): only the demo user gets a balance without a wallet; refused in production."""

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
