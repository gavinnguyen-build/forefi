"""asyncpg pool. Every query is parameterised; identifiers are never built from user input."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any

import asyncpg

log = logging.getLogger("forefi.db")

Pool = Any  # asyncpg.Pool (asyncpg ships no type stubs)
Record = Any  # asyncpg.Record


async def _init_connection(conn: Any) -> None:
    for typ in ("json", "jsonb"):
        await conn.set_type_codec(typ, encoder=json.dumps, decoder=json.loads, schema="pg_catalog")


async def create_pool(dsn: str, *, min_size: int = 1, max_size: int = 10) -> Pool:
    return await asyncpg.create_pool(dsn, min_size=min_size, max_size=max_size, init=_init_connection)


@dataclass(frozen=True)
class SchemaCaps:
    """Columns added by `apps/api/migrations/0002_api_prefs.sql`.

    The base schema (infra 0001) has nowhere to keep slippage, the notification
    preference or the stop-loss / copy-sells options of a copy rule. Until that
    migration is applied the API runs with defaults and says so in the log.
    """

    user_prefs: bool = False
    copy_opts: bool = False


async def detect_caps(pool: Pool) -> SchemaCaps:
    rows = await pool.fetch(
        """select table_name, column_name from information_schema.columns
           where table_schema = current_schema()
             and ((table_name = 'users' and column_name in ('slippage_bps', 'notifications_pref'))
               or (table_name = 'copy_rules' and column_name in ('stop_loss_micros', 'copy_sells')))"""
    )
    have = {(r["table_name"], r["column_name"]) for r in rows}
    caps = SchemaCaps(
        user_prefs={("users", "slippage_bps"), ("users", "notifications_pref")} <= have,
        copy_opts={("copy_rules", "stop_loss_micros"), ("copy_rules", "copy_sells")} <= have,
    )
    if not (caps.user_prefs and caps.copy_opts):
        log.warning(
            "apps/api/migrations/0002_api_prefs.sql is not applied: slippage, notification preference, "
            "stop-loss and copy-sells are not persisted (defaults are used)"
        )
    return caps
