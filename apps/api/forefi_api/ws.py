"""Realtime: one Redis subscription per process, fanned out to the right sockets.

Executor / keepers publish `forefi:user:<userId>` and `forefi:prices`
(docs/ARCHITECTURE.md → Realtime). Messages are re-shaped into the client
contract here so no internal field ever reaches the app.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from . import mapping
from .errors import ApiError
from .services import orders, portfolio, users

if TYPE_CHECKING:
    from .context import Ctx

log = logging.getLogger("forefi.ws")

USER_PATTERN = "forefi:user:*"
PRICES_CHANNEL = "forefi:prices"


class _Socket:
    def __init__(self, ws: WebSocket, user_id: str) -> None:
        self.ws = ws
        self.user_id = user_id
        self.markets: set[str] | None = None  # None = every price

    async def send(self, payload: dict[str, Any]) -> bool:
        try:
            await self.ws.send_json(payload)
            return True
        except Exception:
            return False


class RealtimeHub:
    def __init__(self) -> None:
        self.ctx: Ctx | None = None
        self._sockets: dict[str, set[_Socket]] = {}
        self._detach = False  # run(): feed post + auto-copy must not hold up the relay
        self._tasks: set[asyncio.Task[Any]] = set()

    def bind(self, ctx: Ctx) -> None:
        self.ctx = ctx

    # ── sockets
    def add(self, sock: _Socket) -> None:
        self._sockets.setdefault(sock.user_id, set()).add(sock)

    def remove(self, sock: _Socket) -> None:
        group = self._sockets.get(sock.user_id)
        if group:
            group.discard(sock)
            if not group:
                self._sockets.pop(sock.user_id, None)

    async def send_user(self, user_id: str, payload: dict[str, Any]) -> None:
        for sock in list(self._sockets.get(user_id, ())):
            if not await sock.send(payload):
                self.remove(sock)

    async def broadcast_price(self, payload: dict[str, Any]) -> None:
        market_id = payload.get("marketId")
        for group in list(self._sockets.values()):
            for sock in list(group):
                if sock.markets is not None and market_id not in sock.markets:
                    continue
                if not await sock.send(payload):
                    self.remove(sock)

    # ── Redis → sockets
    async def handle(self, channel: str, raw: Any) -> None:
        """One Redis message. Public so tests can drive it without Redis."""
        ctx = self._ctx()
        try:
            msg = json.loads(raw) if isinstance(raw, str | bytes) else raw
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        kind = msg.get("type")
        if channel == PRICES_CHANNEL:
            if kind == "price" and msg.get("marketId"):
                await self.broadcast_price({
                    "type": "price", "marketId": str(msg["marketId"]),
                    "yesPrice": _num_str(msg.get("yesPrice")), "noPrice": _num_str(msg.get("noPrice"))})
            return
        user_id = channel.rsplit(":", 1)[-1]
        if not users.is_uuid(user_id):
            return
        if kind == "order":
            inner = _inner(msg, "order")
            order_id = inner.get("id") or msg.get("orderId")
            if not isinstance(order_id, str) or not users.is_uuid(order_id):
                return
            row = await orders.fetch_row(ctx.db, order_id, user_id)
            if row is None:
                return
            order = mapping.order(row, inner.get("toSign"))
            await self.send_user(user_id, {"type": "order", "order": order.model_dump(mode="json", by_alias=True)})
            if row["state"] in mapping.DONE_STATES:
                if self._detach:
                    task = asyncio.create_task(self._after_fill(order_id))
                    self._tasks.add(task)
                    task.add_done_callback(self._tasks.discard)
                else:
                    await orders.on_order_update(ctx, order_id)
        elif kind == "balance":
            if user_id not in self._sockets:
                return
            inner = _inner(msg, "balance")
            avail = _int_or_none(inner.get("available"))
            try:
                bal = await portfolio.balance(ctx, user_id, available_micros=avail)
            except ApiError:
                return
            await self.send_user(user_id, {"type": "balance", "balance": bal.model_dump(mode="json", by_alias=True)})
        elif kind == "notification":
            if user_id not in self._sockets:
                return
            inner = _inner(msg, "notification")
            payload: dict[str, Any] | None = None
            if {"id", "title", "kind", "read", "at"} <= set(inner):
                payload = inner  # already in client shape (published by this API)
            elif isinstance(inner.get("id"), str) and users.is_uuid(inner["id"]):
                row = await ctx.db.fetchrow(
                    "select * from notifications where id = $1::uuid and user_id = $2::uuid", inner["id"], user_id)
                if row is not None:
                    payload = mapping.notification(row).model_dump(mode="json", by_alias=True)
            if payload is not None:
                await self.send_user(user_id, {"type": "notification", "notification": payload})

    async def _after_fill(self, order_id: str) -> None:
        try:
            await orders.on_order_update(self._ctx(), order_id)
        except Exception:
            log.exception("post-fill work failed for order %s", order_id)

    async def run(self) -> None:
        """Subscribe and relay forever; reconnects with a short back-off."""
        ctx = self._ctx()
        if ctx.redis is None:
            return
        self._detach = True
        while True:
            pubsub = ctx.redis.pubsub()
            try:
                await pubsub.psubscribe(USER_PATTERN)
                await pubsub.subscribe(PRICES_CHANNEL)
                async for message in pubsub.listen():
                    if message.get("type") not in ("message", "pmessage"):
                        continue
                    channel = message.get("channel")
                    if isinstance(channel, bytes):
                        channel = channel.decode()
                    try:
                        await self.handle(str(channel), message.get("data"))
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        log.exception("realtime message failed")
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("realtime subscription lost (%s); retrying", type(exc).__name__)
                await asyncio.sleep(2.0)
            finally:
                try:
                    await pubsub.aclose()
                except Exception:
                    log.debug("pubsub close failed", exc_info=True)

    def _ctx(self) -> Ctx:
        if self.ctx is None:
            raise RuntimeError("RealtimeHub is not bound to an app context")
        return self.ctx


def _inner(msg: dict[str, Any], key: str) -> dict[str, Any]:
    """Publishers may nest the payload under its type name or send it flat."""
    value = msg.get(key)
    return value if isinstance(value, dict) else msg


def _num_str(v: Any) -> str | None:
    n = _int_or_none(v)
    return str(n) if n is not None else None


def _int_or_none(v: Any) -> int | None:
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, str) and v.lstrip("-").isdigit():
        return int(v)
    return None


router = APIRouter()


@router.websocket("/ws")
async def ws_endpoint(websocket: WebSocket, token: str | None = None) -> None:
    ctx: Ctx = websocket.app.state.ctx
    try:
        identity = await ctx.auth.identify(token or "")
        user_id = await users.get_or_create_user(ctx, identity)
    except ApiError:
        await websocket.close(code=4401)
        return
    await websocket.accept()
    sock = _Socket(websocket, user_id)
    ctx.hub.add(sock)
    try:
        while True:
            msg = await websocket.receive_json()
            # Optional: {"type":"subscribe","marketIds":[…]} narrows the price stream.
            if isinstance(msg, dict) and msg.get("type") == "subscribe" and isinstance(msg.get("marketIds"), list):
                sock.markets = {str(m) for m in msg["marketIds"]}
            elif isinstance(msg, dict) and msg.get("type") == "ping":
                await sock.send({"type": "pong"})
    except (WebSocketDisconnect, ValueError):
        pass
    finally:
        ctx.hub.remove(sock)
