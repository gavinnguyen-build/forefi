"""Notifications: DB row → realtime (Redis) → Expo push. Failures never break a request."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Mapping, Sequence
from typing import Any

import httpx

from .. import mapping
from ..db import Pool, SchemaCaps

log = logging.getLogger("forefi.notifier")

EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"
# "important" keeps money and things that need the user; drops social chatter.
IMPORTANT_KINDS = frozenset({"won", "lost", "order", "resolve_needed", "dispute", "challenge"})


class Notifier:
    def __init__(self, db: Pool, redis: Any | None, caps: SchemaCaps, *,
                 transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._db = db
        self._redis = redis
        self._caps = caps
        self._http = httpx.AsyncClient(timeout=8.0, transport=transport)
        self._tasks: set[asyncio.Task[None]] = set()

    async def aclose(self) -> None:
        for t in list(self._tasks):
            t.cancel()
        await self._http.aclose()

    async def notify(self, user_id: str, kind: str, title: str, body: str | None = None,
                     data: Mapping[str, Any] | None = None) -> None:
        await self.notify_many([user_id], kind, title, body, data)

    async def notify_many(self, user_ids: Sequence[str], kind: str, title: str, body: str | None = None,
                          data: Mapping[str, Any] | None = None) -> None:
        ids = list(dict.fromkeys(str(u) for u in user_ids))
        if not ids:
            return
        try:
            rows = await self._db.fetch(
                """insert into notifications (user_id, kind, title, body, data)
                   select u.id, $2, $3, $4, $5::jsonb from users u
                   where u.id = any($1::uuid[]) and u.kind = 'user'
                   returning id, user_id, kind, title, body, data, read_at, created_at""",
                ids, kind, title, body, dict(data or {}),
            )
        except Exception:
            log.exception("could not store notifications")
            return
        self._spawn(self._deliver(rows, dict(data or {})))

    def _spawn(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def drain(self) -> None:
        """Wait for in-flight deliveries (tests)."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
            # gather() of already-finished tasks returns without yielding; yield once so their
            # done-callbacks (which empty `_tasks`) can run — otherwise this loop spins forever.
            await asyncio.sleep(0)

    async def _deliver(self, rows: Sequence[Any], data: dict[str, Any]) -> None:
        try:
            actor = None
            if data.get("userId"):
                urow = await self._db.fetchrow(
                    f"select {mapping.user_cols('u')} from users u where u.id = $1::uuid", str(data["userId"]))
                actor = mapping.user_lite(urow) if urow else None
            if self._redis is not None:
                for r in rows:
                    payload = mapping.notification(r, actor).model_dump(mode="json", by_alias=True)
                    try:
                        await self._redis.publish(f"forefi:user:{r['user_id']}",
                                                  json.dumps({"type": "notification", "notification": payload}))
                    except Exception:
                        log.warning("realtime publish failed", exc_info=True)
            await self._push(rows)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.warning("notification delivery failed", exc_info=True)

    async def _push(self, rows: Sequence[Any]) -> None:
        user_ids = [str(r["user_id"]) for r in rows]
        pref = "u.notifications_pref" if self._caps.user_prefs else "'all'"
        tokens = await self._db.fetch(
            f"""select t.user_id, t.token, {pref} as pref from push_tokens t join users u on u.id = t.user_id
                where t.user_id = any($1::uuid[])""",
            user_ids,
        )
        by_user: dict[str, list[tuple[str, str]]] = {}
        for t in tokens:
            by_user.setdefault(str(t["user_id"]), []).append((t["token"], t["pref"]))
        messages: list[dict[str, Any]] = []
        for r in rows:
            for token, user_pref in by_user.get(str(r["user_id"]), []):
                if user_pref == "off" or (user_pref == "important" and r["kind"] not in IMPORTANT_KINDS):
                    continue
                msg: dict[str, Any] = {"to": token, "title": r["title"], "sound": "default",
                                       "data": {"notificationId": str(r["id"]), "kind": r["kind"], **r["data"]}}
                if r["body"]:
                    msg["body"] = r["body"]
                messages.append(msg)
        for i in range(0, len(messages), 100):  # Expo accepts up to 100 per call
            try:
                res = await self._http.post(EXPO_PUSH_URL, json=messages[i:i + 100],
                                            headers={"accept": "application/json"})
                if res.status_code >= 400:
                    log.warning("push rejected: HTTP %s", res.status_code)
            except httpx.HTTPError as exc:
                log.warning("push failed (%s)", type(exc).__name__)
