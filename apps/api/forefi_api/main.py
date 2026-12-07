"""Forefi API gateway. Run: `uv run uvicorn forefi_api.main:app --port 8787`."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import Any

import httpx
from fastapi import APIRouter, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import ws
from .auth import Authenticator, PrivyClient
from .context import Ctx
from .db import create_pool, detect_caps
from .errors import install_error_handlers
from .executor_client import ExecutorClient
from .routers import crew, markets, me, money, social, trading
from .services.copy_engine import CopyEngine
from .services.crew_data import DataSources
from .services.deposit import DepositProvider, RelayDepositProvider
from .services.notifier import Notifier
from .settings import Settings, get_settings

log = logging.getLogger("forefi.api")

_TOKEN_IN_URL = re.compile(r"(?i)\b(token|access_token)=[^&\s\"']+")


class RedactTokens(logging.Filter):
    """`/v1/ws?token=<access token>` puts a bearer token in the URL, and the server's connection
    and access logs print URLs. Tokens must never reach a log (CLAUDE.md #1 in spirit)."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = _TOKEN_IN_URL.sub(r"\1=[redacted]", record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(_TOKEN_IN_URL.sub(r"\1=[redacted]", a) if isinstance(a, str) else a
                                for a in record.args)
        return True


def install_log_redaction() -> None:
    """Idempotent. Covers uvicorn's WebSocket lines (`uvicorn.error`) and HTTP access log."""
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        logger = logging.getLogger(name)
        if not any(isinstance(f, RedactTokens) for f in logger.filters):
            logger.addFilter(RedactTokens())


async def build_ctx(
    settings: Settings,
    *,
    executor_transport: httpx.AsyncBaseTransport | None = None,
    privy_transport: httpx.AsyncBaseTransport | None = None,
    push_transport: httpx.AsyncBaseTransport | None = None,
    deposit_provider: DepositProvider | None = None,
    redis: Any | None = None,
    data_transport: httpx.AsyncBaseTransport | None = None,
) -> Ctx:
    db = await create_pool(settings.database_url)
    caps = await detect_caps(db)
    if redis is None and settings.redis_url and settings.background_tasks:
        from redis import asyncio as aioredis

        redis = aioredis.from_url(settings.redis_url, decode_responses=True)
    privy = PrivyClient(settings, transport=privy_transport)
    if deposit_provider is None and settings.relay_api_key:
        deposit_provider = RelayDepositProvider(settings.relay_api_key)
    engine, hub = CopyEngine(), ws.RealtimeHub()
    ctx = Ctx(
        settings=settings, db=db, redis=redis, caps=caps,
        executor=ExecutorClient(settings.executor_url, settings.internal_key, transport=executor_transport),
        privy=privy, auth=Authenticator(settings, privy),
        notifier=Notifier(db, redis, caps, transport=push_transport),
        deposit_provider=deposit_provider, copy_engine=engine, hub=hub,
        data=DataSources(settings, transport=data_transport),
    )
    engine.bind(ctx)
    hub.bind(ctx)
    return ctx


async def close_ctx(ctx: Ctx) -> None:
    await ctx.notifier.aclose()
    await ctx.executor.aclose()
    await ctx.privy.aclose()
    await ctx.data.aclose()
    if ctx.deposit_provider is not None:
        await ctx.deposit_provider.aclose()
    if ctx.redis is not None:
        with suppress(Exception):
            await ctx.redis.aclose()
    await ctx.db.close()


def create_app(settings: Settings | None = None, *, ctx: Ctx | None = None) -> FastAPI:
    """`ctx` lets tests inject a ready context (throwaway database, fake executor)."""
    settings = settings or (ctx.settings if ctx else get_settings())
    install_log_redaction()
    if settings.demo_enabled:  # raises when DEMO_MODE is set in production
        log.warning("DEMO MODE is ON: demo markets fill in the DB with no transactions — never in production")

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        own = ctx is None
        app.state.ctx = ctx or await build_ctx(settings)
        tasks: list[asyncio.Task[None]] = []
        if settings.background_tasks:
            tasks = [asyncio.create_task(app.state.ctx.hub.run(), name="realtime-hub"),
                     asyncio.create_task(app.state.ctx.copy_engine.run(), name="copy-engine")]
        app.state.bg_tasks = tasks
        if settings.dev_auth_enabled:
            log.warning("dev auth is ON (Bearer dev:<handle>) — never enable this in production")
        try:
            yield
        finally:
            for t in tasks:
                t.cancel()
            for t in tasks:
                with suppress(asyncio.CancelledError, Exception):
                    await t
            if own:
                await close_ctx(app.state.ctx)

    app = FastAPI(title="Forefi API", version="1.0.0", lifespan=lifespan)
    if ctx is not None:
        app.state.ctx = ctx
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
    install_error_handlers(app)

    v1 = APIRouter(prefix="/v1")
    for module in (me, markets, trading, social, crew, money):
        v1.include_router(module.router)
    v1.include_router(ws.router)
    app.include_router(v1)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        c: Ctx = app.state.ctx
        db_ok = True
        try:
            await c.db.fetchval("select 1")
        except Exception:
            db_ok = False
        # Container healthcheck (docs/DEPLOY.md): DB, Redis, and the background loops still running.
        redis_ok: bool | None = None
        if c.redis is not None:
            try:
                redis_ok = bool(await asyncio.wait_for(c.redis.ping(), 2))
            except Exception:
                redis_ok = False
        loops = {t.get_name(): not t.done() for t in getattr(app.state, "bg_tasks", [])}
        ok = db_ok and redis_ok is not False and all(loops.values())
        return {"ok": ok, "db": db_ok, "redis": redis_ok, "loops": loops,
                "executor": await c.executor.health(), "env": settings.env}

    return app


app = create_app()
