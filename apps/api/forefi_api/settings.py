"""Settings, read from the repo-root `.env` (docs/ARCHITECTURE.md → Ports & env)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[3]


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
    crew_min_bond_micros: int = 5_000_000
    crew_dispute_bond_micros: int = 5_000_000
    crew_dispute_window_hours: int = 24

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
    def dev_auth_enabled(self) -> bool:
        return self.forefi_dev_auth.strip().lower() in ("1", "true", "yes") and not self.is_production


@lru_cache
def get_settings() -> Settings:
    return Settings()
