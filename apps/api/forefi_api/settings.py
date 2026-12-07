"""Settings, read from the repo-root `.env` (docs/ARCHITECTURE.md → Ports & env)."""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[3]

# Collateral of pm-AMM crew markets (packages/venues/src/pm_amm/constants.ts USDC_MINT): PREDICT's mUSDC on devnet.
USDC_MINT = {
    "devnet": "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
    "mainnet": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
}
BASE58_KEY = re.compile(r"[1-9A-HJ-NP-Za-km-z]{32,44}")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=REPO_ROOT / ".env", extra="ignore", case_sensitive=False)

    env: str = "development"
    database_url: str = "postgresql://forefi:forefi@localhost:5442/forefi"
    redis_url: str = "redis://localhost:6389"
    internal_key: str = ""
    executor_url: str = "http://localhost:8790"

    privy_app_id: str = ""
    privy_app_secret: str = ""
    privy_client_id: str = ""

    relay_api_key: str = ""

    # Dev only — refused when ENV=production.
    forefi_dev_auth: str = ""
    forefi_dev_wallet: str = ""

    # Crew market limits (the pm-AMM program is unaudited: keep seeds small, SPEC §11).
    crew_min_seed_micros: int = 10_000_000
    crew_max_seed_micros: int = 5_000_000_000
    crew_dispute_bond_micros: int = 5_000_000
    crew_dispute_window_hours: int = 24
    # Same variable the resolver keeper reads: after resultBy, how long before an unsettled market → NO / cancel.
    crew_result_grace_hours: int = 24

    # Data sources for crew markets (docs/DECISIONS.md D6). Keys are never logged or sent to the client.
    pyth_hermes_url: str = "https://hermes.pyth.network"
    # Only whether it is set matters here: without it the resolver keeper reads Pyth's price feed accounts on chain,
    # and on devnet only a few of those are kept fresh (docs/venues/pyth.md), so the create flow offers only those.
    pyth_api_key: str = ""
    pm_amm_cluster: str = "mainnet"
    # Devnet only, outside production: Forefi's own TEST collateral mint instead of PREDICT's mUSDC (same variable
    # the pm_amm adapter, executor and positions read). Markets in another collateral are hidden in the app.
    pm_amm_devnet_collateral_mint: str = ""
    open_meteo_api_key: str = ""  # empty → the free (non-commercial) hosts; set for production (docs/venues/weather.md)
    open_meteo_geocoding_url: str = ""
    open_meteo_archive_url: str = ""
    fred_api_key: str = ""
    fred_api_url: str = "https://api.stlouisfed.org"
    sports_api_key: str = ""

    # Demo mode (scripts/demo). Same variables the executor and keepers read. Refused in production:
    # the API will not start with DEMO_MODE set when ENV is production.
    demo_mode: bool = False
    demo_user_handle: str = "tun"

    one_tap_days: int = 30
    # 1-tap (server-side signing within the user's limits) with real money. Off by default: every trade is
    # signed on the device until the executor's signer path is cleared. Same flag the executor reads.
    one_tap_real_money: bool = False
    # Background workers (Redis relay, trade posts, auto-copy). Tests switch them off.
    background_tasks: bool = True
    copy_poll_seconds: float = 3.0

    @property
    def is_production(self) -> bool:
        return self.env.strip().lower() in ("production", "prod")

    @property
    def demo_enabled(self) -> bool:
        if self.demo_mode and self.is_production:
            raise RuntimeError("DEMO_MODE is refused when ENV is production")
        return self.demo_mode

    @property
    def pyth_devnet_onchain(self) -> bool:
        """Price markets settle from Pyth accounts on Solana devnet (no Hermes key, pm-AMM on devnet)."""
        return not self.pyth_api_key.strip() and self.pm_amm_cluster.strip().lower() == "devnet"

    @property
    def pm_amm_collateral_mint(self) -> str:
        """The dollar token crew markets use now (mirrors services/executor devnetUsdcMint and the pm_amm adapter)."""
        cluster = self.pm_amm_cluster.strip().lower()
        if cluster in ("mainnet", "mainnet-beta"):
            return USDC_MINT["mainnet"]
        test = self.pm_amm_devnet_collateral_mint.strip()
        if test and not self.is_production and BASE58_KEY.fullmatch(test):
            return test
        return USDC_MINT["devnet"]

    @property
    def demo_short_markets(self) -> bool:
        """DEMO_MODE only (refused in production by `demo_enabled`): price markets may close a few minutes out."""
        return self.demo_enabled

    @property
    def dev_auth_enabled(self) -> bool:
        return self.forefi_dev_auth.strip().lower() in ("1", "true", "yes") and not self.is_production


@lru_cache
def get_settings() -> Settings:
    return Settings()
