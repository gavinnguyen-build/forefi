"""HTTP client for services/executor (docs/ARCHITECTURE.md → Executor internal API).

The API never builds a transaction or talks to a venue: everything that moves
money goes through here.
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote as urlquote

import httpx

from .errors import ApiError

log = logging.getLogger("forefi.executor")

DOWN_MESSAGE = "We're having trouble right now. Try again in a moment."


class ExecutorClient:
    def __init__(self, base_url: str, internal_key: str, *, transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = 20.0) -> None:
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"x-internal-key": internal_key},
            timeout=timeout,
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _request(self, method: str, path: str, *, json: Any = None, params: dict[str, Any] | None = None) -> Any:
        try:
            res = await self._http.request(method, path, json=json, params=params)
        except httpx.HTTPError as exc:
            log.warning("executor unreachable: %s %s (%s)", method, path, type(exc).__name__)
            raise ApiError("unavailable", DOWN_MESSAGE) from exc
        try:
            body = res.json() if res.content else None
        except ValueError:
            body = None
        if res.status_code >= 400:
            raise ApiError.from_body(body, http_status=res.status_code)
        return body

    # ── trading
    async def quote(self, *, user_id: str, market_id: str, outcome: str, side: str, usd: int | None = None,
                    shares: int | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"userId": user_id, "marketId": market_id, "outcome": outcome, "side": side}
        if usd is not None:
            payload["usd"] = str(usd)
        if shares is not None:
            payload["shares"] = str(shares)
        return _obj(await self._request("POST", "/internal/quote", json=payload))

    async def create_order(self, *, user_id: str, quote_id: str, idempotency_key: str,
                           accept_price: bool | None = None, copied_from_user_id: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"userId": user_id, "quoteId": quote_id, "idempotencyKey": idempotency_key}
        if accept_price is not None:
            payload["acceptPrice"] = accept_price
        if copied_from_user_id is not None:
            payload["copiedFromUserId"] = copied_from_user_id
        return _obj(await self._request("POST", "/internal/orders", json=payload))

    # `user_id` is the signed-in caller: the executor answers 404 unless the resource is theirs,
    # so ownership is enforced on both sides of the internal API.
    async def get_order(self, order_id: str, *, user_id: str) -> dict[str, Any]:
        return _obj(await self._request("GET", f"/internal/orders/{urlquote(order_id, safe='')}",
                                        params={"userId": user_id}))

    async def order_signed(self, order_id: str, signed: list[str], *, user_id: str) -> dict[str, Any]:
        return _obj(await self._request("POST", f"/internal/orders/{urlquote(order_id, safe='')}/signed",
                                        json={"signed": signed, "userId": user_id}))

    # ── balance / money
    async def balance(self, user_id: str) -> int:
        body = _obj(await self._request("GET", f"/internal/balance/{urlquote(user_id, safe='')}"))
        try:
            return int(body["available"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ApiError("unavailable", DOWN_MESSAGE) from exc

    async def withdraw(self, *, user_id: str, amount: int, to_address: str) -> dict[str, Any]:
        return _obj(await self._request("POST", "/internal/withdraw",
                                        json={"userId": user_id, "amount": str(amount), "toAddress": to_address}))

    async def withdraw_signed(self, withdraw_id: str, signed: str, *, user_id: str) -> dict[str, Any]:
        return _obj(await self._request("POST", f"/internal/withdraw/{urlquote(withdraw_id, safe='')}/signed",
                                        json={"signed": signed, "userId": user_id}))

    async def creator_payout_send(self, payout_id: str) -> dict[str, Any]:
        return _obj(await self._request("POST", f"/internal/creator-payouts/{urlquote(payout_id, safe='')}/send"))

    # ── crew markets
    async def crew_create(self, *, user_id: str, req: dict[str, Any], idempotency_key: str) -> dict[str, Any]:
        return _obj(await self._request("POST", "/internal/crew/markets",
                                        json={"userId": user_id, "req": req, "idempotencyKey": idempotency_key}))

    async def liquidity_quote(self, market_id: str, usd: int) -> dict[str, Any]:
        return _obj(await self._request("GET", f"/internal/crew/markets/{urlquote(market_id, safe='')}/liquidity",
                                        params={"usd": str(usd)}))

    async def liquidity_add(self, market_id: str, *, user_id: str, usd: int, idempotency_key: str) -> dict[str, Any]:
        return _obj(await self._request(
            "POST", f"/internal/crew/markets/{urlquote(market_id, safe='')}/liquidity",
            json={"userId": user_id, "usd": str(usd), "idempotencyKey": idempotency_key}))

    # ── charts
    async def chart(self, market_id: str, range_: str) -> list[dict[str, Any]]:
        body = _obj(await self._request("GET", "/internal/chart", params={"marketId": market_id, "range": range_}))
        pts = body.get("points")
        return [p for p in pts if isinstance(p, dict)] if isinstance(pts, list) else []

    async def health(self) -> bool:
        try:
            await self._request("GET", "/internal/health")
            return True
        except ApiError:
            return False


def _obj(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise ApiError("unavailable", DOWN_MESSAGE)
    return body
