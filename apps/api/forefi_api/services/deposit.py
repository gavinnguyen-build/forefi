"""Adding money (docs/venues/deposit.md).

`crypto`  → a deposit address from a `DepositProvider` (Relay). Funds always
            arrive as dollars in the user's own wallet; the API never holds them.
`apple_pay` / `card` → the app opens Privy's funding sheet; the server only
            records the intent.
DEMO_MODE  → the demo account's deposits are simulated (provider `demo`): any method
            "processes" for a few seconds, then credits the executor's paper ledger.
            No money moves and no real address is handed out. Refused in production
            (Settings.demo_enabled raises).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, Protocol

import httpx

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..errors import ApiError, invalid, not_found
from . import users

log = logging.getLogger("forefi.deposit")

DepositState = Literal["pending", "processing", "done", "failed"]
FIAT_INTENT_TTL = timedelta(hours=1)
MIN_DEPOSIT_MICROS = 5_000_000
MAX_DEPOSIT_MICROS = 30_000_000_000
# DEMO_MODE: how long a simulated deposit "processes" before it credits the demo balance.
DEMO_DEPOSIT_SECONDS = 3
# Obviously not an address: nobody can send real money to it.
DEMO_DEPOSIT_ADDRESS = "DEMO-ONLY-not-a-real-address-nothing-to-send"


@dataclass(frozen=True)
class DepositAddress:
    address: str
    network: str  # shown inside the "send crypto" sub-screen only
    provider_ref: str
    raw: dict[str, Any] = field(default_factory=dict)


class DepositProvider(Protocol):
    id: str

    async def create(self, *, recipient: str, amount_micros: int, network: str | None) -> DepositAddress: ...

    async def status(self, provider_ref: str) -> DepositState: ...

    async def aclose(self) -> None: ...


# Relay ids (docs/venues/deposit.md → "Chain and token ids").
RELAY_SOLANA_CHAIN_ID = 792703809
SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
# Origins we offer. Only Base USDC was verified live in the docs; add more from
# `POST /currencies/v2 {"depositAddressOnly": true}` rather than hardcoding guesses.
RELAY_ORIGINS: dict[str, dict[str, Any]] = {
    "base": {"chain_id": 8453, "currency": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "label": "Base · USDC",
             # "refund the original sender" = the origin chain's native-currency address.
             "refund_to": "0x0000000000000000000000000000000000000000"},
}
_RELAY_STATE: dict[str, DepositState] = {
    "waiting": "pending", "depositing": "processing", "pending": "processing", "submitted": "processing",
    "success": "done", "refund": "failed",
}


class RelayDepositProvider:
    """Relay deposit addresses: one HTTP call returns an address that forwards to the user's wallet."""

    id = "relay"

    def __init__(self, api_key: str, *, transport: httpx.AsyncBaseTransport | None = None,
                 base_url: str = "https://api.relay.link") -> None:
        self._http = httpx.AsyncClient(base_url=base_url, headers={"x-api-key": api_key}, timeout=15.0,
                                       transport=transport)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def create(self, *, recipient: str, amount_micros: int, network: str | None) -> DepositAddress:
        origin = RELAY_ORIGINS.get((network or "base").strip().lower())
        if origin is None:
            raise invalid("Pick a network from the list.")
        try:
            res = await self._http.post("/quote/v3", json={
                "user": "0x000000000000000000000000000000000000dEaD",
                "originChainId": origin["chain_id"],
                "originCurrency": origin["currency"],
                "destinationChainId": RELAY_SOLANA_CHAIN_ID,
                "destinationCurrency": SOLANA_USDC_MINT,
                "recipient": recipient,
                "amount": str(amount_micros),
                "tradeType": "EXACT_INPUT",
                "useDepositAddress": True,
                "refundTo": origin["refund_to"],
            })
            body = res.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ApiError("unavailable", "Couldn't get a deposit address. Try again in a moment.") from exc
        if res.status_code >= 400 or not isinstance(body, dict):
            log.warning("deposit provider rejected the request: HTTP %s", res.status_code)
            raise ApiError("unavailable", "Couldn't get a deposit address. Try again in a moment.")
        address = None
        for step in body.get("steps") or []:
            dep = step.get("depositAddress") if isinstance(step, dict) else None
            # v2 returns a string, v3 documents an object {address, type, …}.
            address = dep.get("address") if isinstance(dep, dict) else dep
            if isinstance(address, str) and address:
                break
        if not isinstance(address, str) or not address:
            raise ApiError("unavailable", "Couldn't get a deposit address. Try again in a moment.")
        return DepositAddress(address=address, network=origin["label"], provider_ref=address,
                              raw={"requestId": body.get("requestId"), "details": body.get("details")})

    async def status(self, provider_ref: str) -> DepositState:
        """Track by deposit address — the quote-time request id is not a stable handle."""
        try:
            res = await self._http.get("/requests/v3", params={"depositAddress": provider_ref})
            body = res.json() if res.status_code < 400 else {}
            requests = body.get("requests") if isinstance(body, dict) else body
            states: list[DepositState] = []
            for req in requests if isinstance(requests, list) else []:
                request_id = req.get("id") or req.get("requestId") if isinstance(req, dict) else None
                if not request_id:
                    continue
                st = await self._http.get("/intents/status/v3", params={"requestId": request_id})
                sb = st.json() if st.status_code < 400 else {}
                raw = sb.get("status") if isinstance(sb, dict) else None
                if raw == "success" and not sb.get("txHashes"):
                    states.append("processing")  # settled only once the destination transfer is known
                elif raw == "failure":
                    states.append("failed" if sb.get("refundFailReason") else "processing")
                elif raw in _RELAY_STATE:
                    states.append(_RELAY_STATE[raw])
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("deposit status check failed (%s)", type(exc).__name__)
            return "pending"
        for wanted in ("done", "processing", "failed"):
            if wanted in states:
                return wanted
        return "pending"


def _intent(r: Any) -> s.DepositIntent:
    payload = r["payload"] if isinstance(r["payload"], dict) else {}
    funding = payload.get("funding")
    return s.DepositIntent(
        id=str(r["id"]),
        method=r["method"],
        amount=int(r["amount_micros"]),
        url=payload.get("url"),
        address=payload.get("address"),
        network=payload.get("network"),
        expires_at=payload.get("expiresAt"),
        status=r["status"],
        funding=s.Funding.model_validate(funding) if isinstance(funding, dict) else None,
        demo=True if r["provider"] == "demo" else None,
    )


async def create_intent(ctx: Ctx, user_id: str, req: s.DepositReq) -> s.DepositIntent:
    if not MIN_DEPOSIT_MICROS <= req.amount <= MAX_DEPOSIT_MICROS:
        raise invalid(f"Add between {mapping.fmt_usd(MIN_DEPOSIT_MICROS)} and {mapping.fmt_usd(MAX_DEPOSIT_MICROS)}.")
    if await users.is_demo_user(ctx, user_id):
        demo_payload: dict[str, Any] = {"demo": True, "note": "Demo deposit: simulated, no money moves"}
        if req.method == "crypto":
            demo_payload.update({"address": DEMO_DEPOSIT_ADDRESS, "network": "Testnet · Demo (nothing to send)"})
        row = await ctx.db.fetchrow(
            """insert into deposits (user_id, method, provider, amount_micros, status, payload)
               values ($1::uuid, $2, 'demo', $3, 'processing', $4::jsonb) returning *""",
            user_id, req.method, req.amount, demo_payload,
        )
        return _intent(row)
    wallet = await ctx.db.fetchval("select address from wallets where user_id = $1::uuid", user_id)
    if not wallet:
        raise ApiError("unavailable", "Your account is still being set up. Try again in a moment.")
    if req.method == "crypto":
        provider = ctx.deposit_provider
        if provider is None:
            raise ApiError("unavailable", "Adding money with crypto isn't switched on yet. Use a card or Apple Pay.")
        dep = await provider.create(recipient=wallet, amount_micros=req.amount, network=req.network)
        payload: dict[str, Any] = {"address": dep.address, "network": dep.network, "providerRef": dep.provider_ref,
                                   "raw": dep.raw}
        provider_id = provider.id
    else:
        expires = datetime.now(UTC) + FIAT_INTENT_TTL
        payload = {
            "expiresAt": expires.isoformat(),
            "funding": {"handler": "privy_fund_solana_wallet", "address": wallet, "asset": "USDC",
                        "amount": mapping.usd_decimal(req.amount),
                        "paymentMethod": "apple_pay" if req.method == "apple_pay" else "card"},
        }
        provider_id = "privy_funding"
    row = await ctx.db.fetchrow(
        """insert into deposits (user_id, method, provider, amount_micros, payload)
           values ($1::uuid, $2, $3, $4, $5::jsonb) returning *""",
        user_id, req.method, provider_id, req.amount, payload,
    )
    return _intent(row)


async def settle_demo(ctx: Ctx, user_id: str) -> None:
    """DEMO_MODE only: finish the demo account's simulated deposits once their moment has passed, even if the
    app stopped polling (the paper ledger counts `done` rows only)."""
    if not await users.is_demo_user(ctx, user_id):
        return
    await ctx.db.execute(
        """update deposits set status = 'done', updated_at = now()
           where user_id = $1::uuid and provider = 'demo' and status = 'processing'
             and created_at <= now() - make_interval(secs => $2)""",
        user_id, DEMO_DEPOSIT_SECONDS,
    )


async def get_intent(ctx: Ctx, user_id: str, deposit_id: str) -> s.DepositIntent:
    row = await ctx.db.fetchrow(
        "select * from deposits where id = $1::uuid and user_id = $2::uuid", deposit_id, user_id)
    if row is None:
        raise not_found("That deposit")
    if row["status"] not in ("pending", "processing"):
        return _intent(row)
    payload = row["payload"] if isinstance(row["payload"], dict) else {}
    new_status: str = row["status"]
    if row["provider"] == "relay" and ctx.deposit_provider is not None and payload.get("providerRef"):
        polled = await ctx.deposit_provider.status(str(payload["providerRef"]))
        if not (polled == "pending" and row["status"] == "processing"):  # never step backwards
            new_status = polled
    elif row["provider"] == "demo":
        # DEMO_MODE only: a short "processing" moment, then the paper ledger counts it (executor demo.ts).
        if not await users.is_demo_user(ctx, user_id):
            new_status = "failed"
        elif datetime.now(UTC) - row["created_at"] >= timedelta(seconds=DEMO_DEPOSIT_SECONDS):
            new_status = "done"
    elif row["provider"] == "privy_funding":
        # The card sheet runs on the device; the money shows up in the balance by itself.
        if datetime.now(UTC) - row["created_at"] > FIAT_INTENT_TTL:
            new_status = "expired"
    if new_status != row["status"]:
        row = await ctx.db.fetchrow(
            "update deposits set status = $2, updated_at = now() where id = $1::uuid returning *",
            deposit_id, new_status,
        )
    return _intent(row)
