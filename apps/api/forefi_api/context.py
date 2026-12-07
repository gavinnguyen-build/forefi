"""Everything a request handler or worker needs, built once in `main.create_app`."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from .db import Pool, SchemaCaps
from .settings import Settings

if TYPE_CHECKING:
    from .auth import Authenticator, PrivyClient
    from .executor_client import ExecutorClient
    from .services.copy_engine import CopyEngine
    from .services.crew_data import DataSources
    from .services.deposit import DepositProvider
    from .services.notifier import Notifier
    from .ws import RealtimeHub


@dataclass
class Ctx:
    settings: Settings
    db: Pool
    redis: Any | None
    caps: SchemaCaps
    executor: ExecutorClient
    privy: PrivyClient
    auth: Authenticator
    notifier: Notifier
    deposit_provider: DepositProvider | None
    copy_engine: CopyEngine
    hub: RealtimeHub
    data: DataSources
