"""Auth: Privy access tokens (ES256 + JWKS) and the dev-only `Bearer dev:<handle>`.

Nothing here ever sees a private key or seed (CLAUDE.md #1): Privy tokens are
verified with Privy's public keys, and the server-side user lookup returns
public wallet addresses only.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote as urlquote

import httpx
import jwt

from .errors import ApiError
from .settings import Settings

log = logging.getLogger("forefi.auth")

HANDLE_RE = re.compile(r"[a-z0-9_]{2,20}")
JWKS_TTL_SECONDS = 3600.0


def unauthorized(message: str = "Please sign in again.") -> ApiError:
    return ApiError("unauthorized", message)


@dataclass(frozen=True)
class Identity:
    """Who a bearer token belongs to."""

    privy_id: str  # "did:privy:…" or "dev:<handle>"
    dev_handle: str | None = None


@dataclass(frozen=True)
class PrivyProfile:
    wallet_address: str | None
    wallet_id: str | None
    email: str | None
    name: str | None


class PrivyClient:
    def __init__(self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.app_id = settings.privy_app_id
        self._secret = settings.privy_app_secret
        self._http = httpx.AsyncClient(timeout=10.0, transport=transport)
        self._jwks: dict[str, Any] = {}
        self._jwks_at = 0.0
        self._lock = asyncio.Lock()

    @property
    def configured(self) -> bool:
        return bool(self.app_id)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _load_jwks(self, *, force: bool = False) -> dict[str, Any]:
        async with self._lock:
            fresh = time.monotonic() - self._jwks_at < JWKS_TTL_SECONDS
            if self._jwks and fresh and not force:
                return self._jwks
            url = f"https://auth.privy.io/api/v1/apps/{urlquote(self.app_id, safe='')}/jwks.json"
            res = await self._http.get(url)
            res.raise_for_status()
            keys = res.json().get("keys") or []
            self._jwks = {k.get("kid", ""): k for k in keys if isinstance(k, dict)}
            self._jwks_at = time.monotonic()
            return self._jwks

    async def verify(self, token: str) -> str:
        """Return the Privy DID (`sub`) of a valid access token, else raise 401."""
        if not self.configured:
            raise unauthorized()
        try:
            kid = jwt.get_unverified_header(token).get("kid", "")
            keys = await self._load_jwks()
            if kid not in keys:
                keys = await self._load_jwks(force=True)
            jwk = keys.get(kid) or (next(iter(keys.values())) if len(keys) == 1 else None)
            if jwk is None:
                raise unauthorized()
            claims = jwt.decode(
                token,
                jwt.PyJWK(jwk, algorithm="ES256").key,
                algorithms=["ES256"],
                issuer="privy.io",
                audience=self.app_id,
            )
        except jwt.PyJWTError as exc:
            raise unauthorized() from exc
        except httpx.HTTPError as exc:
            log.warning("could not load sign-in keys (%s)", type(exc).__name__)
            raise ApiError("unavailable", "Sign-in is having trouble. Try again in a moment.") from exc
        sub = claims.get("sub")
        if not isinstance(sub, str) or not sub:
            raise unauthorized()
        return sub

    async def fetch_profile(self, privy_id: str) -> PrivyProfile | None:
        """The user's embedded Solana wallet (address + wallet id) and a name hint for the handle."""
        if not (self.app_id and self._secret):
            return None
        try:
            res = await self._http.get(
                f"https://auth.privy.io/api/v1/users/{urlquote(privy_id, safe='')}",
                auth=(self.app_id, self._secret),
                headers={"privy-app-id": self.app_id},
            )
            res.raise_for_status()
            return parse_privy_user(res.json())
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("user lookup failed (%s)", type(exc).__name__)
            return None


def parse_privy_user(user: Any) -> PrivyProfile:
    accounts = user.get("linked_accounts") or user.get("linkedAccounts") or [] if isinstance(user, dict) else []
    address = wallet_id = email = name = None
    for a in accounts:
        if not isinstance(a, dict):
            continue
        typ = a.get("type")
        if typ == "wallet":
            chain = a.get("chain_type") or a.get("chainType")
            client = a.get("wallet_client_type") or a.get("walletClientType")
            embedded = client in ("privy", "privy-v2") or a.get("connector_type") == "embedded"
            if chain == "solana" and embedded and isinstance(a.get("address"), str):
                # Prefer the wallet that already carries an id (id is null until a signer is added).
                if address is None or (wallet_id is None and a.get("id")):
                    address, wallet_id = a["address"], a.get("id") or None
        elif typ == "email" and not email:
            email = a.get("address")
        elif isinstance(typ, str) and typ.endswith("_oauth"):
            email = email or a.get("email")
            name = name or a.get("name") or a.get("username")
    return PrivyProfile(wallet_address=address, wallet_id=wallet_id, email=email, name=name)


class Authenticator:
    def __init__(self, settings: Settings, privy: PrivyClient) -> None:
        self._settings = settings
        self._privy = privy

    async def identify(self, token: str) -> Identity:
        token = token.strip()
        if not token:
            raise unauthorized()
        if token.startswith("dev:"):
            if not self._settings.dev_auth_enabled:
                raise unauthorized()
            handle = token[4:].strip().lower()
            if not HANDLE_RE.fullmatch(handle):
                raise unauthorized("That name can't be used.")
            return Identity(privy_id=f"dev:{handle}", dev_handle=handle)
        return Identity(privy_id=await self._privy.verify(token))


def bearer_token(header: str | None) -> str | None:
    if not header:
        return None
    scheme, _, value = header.partition(" ")
    return value.strip() if scheme.lower() == "bearer" and value.strip() else None
