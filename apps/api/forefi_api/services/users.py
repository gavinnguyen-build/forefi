"""Users, wallets, the `Me` view."""

from __future__ import annotations

import logging
import re
import secrets
import uuid
from typing import Any

import asyncpg

from .. import mapping
from .. import schemas as s
from ..auth import HANDLE_RE, Identity, PrivyProfile
from ..context import Ctx
from ..db import Pool
from ..errors import ApiError, invalid, not_found

log = logging.getLogger("forefi.users")

DEFAULT_PER_TRADE = 250_000_000
DEFAULT_PER_DAY = 1_000_000_000
DEFAULT_SLIPPAGE_BPS = 200


def handle_base(email: str | None, name: str | None) -> str:
    raw = (email.split("@", 1)[0] if email else None) or name or ""
    slug = re.sub(r"[^a-z0-9_]+", "_", raw.lower()).strip("_")[:16]
    return slug if len(slug) >= 2 else "fox"


def is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
        return True
    except ValueError:
        return False


async def _insert_user(db: Pool, privy_id: str, base: str) -> str:
    """Insert with a unique handle: `sam`, then `sam2`, `sam3`…, then a random suffix."""
    color = mapping.avatar_color_for(privy_id)
    for attempt in range(60):
        if attempt == 0:
            handle = base
        elif attempt < 20:
            handle = f"{base[:17]}{attempt + 1}"
        else:
            handle = f"{base[:14]}{secrets.randbelow(900_000) + 100_000}"
        row = await db.fetchrow(
            "insert into users (privy_id, handle, avatar_color) values ($1, $2, $3) "
            "on conflict do nothing returning id",
            privy_id, handle, color,
        )
        if row:
            return str(row["id"])
        existing = await db.fetchval("select id from users where privy_id = $1", privy_id)
        if existing:  # lost a race with another request for the same person
            return str(existing)
    raise ApiError("unavailable", "Couldn't set up your account. Try again.")


async def _upsert_wallet(db: Pool, user_id: str, address: str, wallet_id: str | None) -> None:
    try:
        await db.execute(
            """insert into wallets (user_id, chain, address, privy_wallet_id, kind)
               values ($1::uuid, 'solana', $2, $3, 'embedded')
               on conflict (user_id, chain) do update
                 set address = excluded.address,
                     privy_wallet_id = coalesce(excluded.privy_wallet_id, wallets.privy_wallet_id)""",
            user_id, address, wallet_id,
        )
    except asyncpg.UniqueViolationError:
        # The address already belongs to another row (e.g. a tracked wallet). Needs a human.
        log.warning("wallet address already attached to another user; skipped for user %s", user_id)


async def _sync_privy_wallet(ctx: Ctx, user_id: str, profile: PrivyProfile | None) -> None:
    if profile and profile.wallet_address:
        await _upsert_wallet(ctx.db, user_id, profile.wallet_address, profile.wallet_id)


async def get_or_create_user(ctx: Ctx, identity: Identity) -> str:
    existing = await ctx.db.fetchval("select id from users where privy_id = $1", identity.privy_id)
    if existing:
        return str(existing)
    if identity.dev_handle is not None:
        user_id = await _insert_user(ctx.db, identity.privy_id, identity.dev_handle)
        dev_wallet = ctx.settings.forefi_dev_wallet.strip()
        if dev_wallet:
            # Only the first dev user gets the developer's own test wallet.
            taken = await ctx.db.fetchval("select 1 from wallets where address = $1", dev_wallet)
            if not taken:
                await _upsert_wallet(ctx.db, user_id, dev_wallet, None)
        return user_id
    profile = await ctx.privy.fetch_profile(identity.privy_id)
    user_id = await _insert_user(
        ctx.db, identity.privy_id, handle_base(profile.email if profile else None, profile.name if profile else None))
    await _sync_privy_wallet(ctx, user_id, profile)
    return user_id


async def sync_session(ctx: Ctx, identity: Identity) -> str:
    """POST /auth/session: upsert the user and refresh the wallet from Privy's user record."""
    known = await ctx.db.fetchval("select id from users where privy_id = $1", identity.privy_id)
    user_id = await get_or_create_user(ctx, identity)
    if known and identity.dev_handle is None:
        await refresh_wallet(ctx, user_id)
    return user_id


async def refresh_wallet(ctx: Ctx, user_id: str) -> None:
    """Re-read the wallet from Privy (the wallet id only appears once a signer is added)."""
    privy_id = await ctx.db.fetchval("select privy_id from users where id = $1::uuid", user_id)
    if not privy_id or str(privy_id).startswith("dev:"):
        return
    await _sync_privy_wallet(ctx, user_id, await ctx.privy.fetch_profile(privy_id))


async def is_demo_user(ctx: Ctx, user_id: str) -> bool:
    """DEMO_MODE only (refused in production): the one demo account (`DEMO_USER_HANDLE`)."""
    if not ctx.settings.demo_enabled:
        return False
    handle = await ctx.db.fetchval("select handle from users where id = $1::uuid", user_id)
    return handle == ctx.settings.demo_user_handle.strip().lower()


async def one_tap_available(ctx: Ctx, user_id: str) -> bool:
    """Real 1-tap (ONE_TAP_REAL_MONEY), or the demo account in DEMO_MODE (simulated grant, paper trades only)."""
    return ctx.settings.one_tap_real_money or await is_demo_user(ctx, user_id)


async def me(ctx: Ctx, user_id: str) -> s.Me:
    row = await ctx.db.fetchrow(
        f"""select u.*, {mapping.user_cols('u', 'l_')},
                   (select count(*) from follows f where f.followee_id = u.id) as followers,
                   (select count(*) from follows f where f.follower_id = u.id) as following,
                   (select count(*) from notifications n where n.user_id = u.id and n.read_at is null) as unread
            from users u where u.id = $1::uuid""",
        user_id,
    )
    if row is None:
        raise not_found("That account")
    grant = await ctx.db.fetchrow(
        """select per_trade_micros, per_day_micros, expires_at from session_grants
           where user_id = $1::uuid and revoked_at is null and expires_at > now()
           order by created_at desc limit 1""",
        user_id,
    )
    lite = mapping.user_lite(row, "l_")
    available = await one_tap_available(ctx, user_id)
    return s.Me(
        **dict(lite),
        onboarded=row["onboarded_at"] is not None,
        one_tap=s.OneTap(
            enabled=grant is not None and available,
            available=available,
            per_trade=grant["per_trade_micros"] if grant else DEFAULT_PER_TRADE,
            per_day=grant["per_day_micros"] if grant else DEFAULT_PER_DAY,
            expires_at=grant["expires_at"] if grant else None,
        ),
        slippage_bps=row.get("slippage_bps", DEFAULT_SLIPPAGE_BPS),
        positions_public=row["positions_public"],
        notifications=row.get("notifications_pref", "all"),
        region=row["region"],
        followers=row["followers"],
        following=row["following"],
        unread_notifications=row["unread"],
    )


async def patch_me(ctx: Ctx, user_id: str, body: s.MePatch) -> None:
    sets: list[str] = []
    args: list[Any] = [user_id]

    def add(column: str, value: Any) -> None:  # `column` is a literal from this function only
        args.append(value)
        sets.append(f"{column} = ${len(args)}")

    if body.handle is not None:
        handle = body.handle.strip().lower().lstrip("@")
        if not HANDLE_RE.fullmatch(handle):
            raise invalid("Names are 2–20 letters, numbers or _.")
        add("handle", handle)
    if body.positions_public is not None:
        add("positions_public", body.positions_public)
    if body.region is not None:
        region = body.region.strip().upper()
        if region and not re.fullmatch(r"[A-Z]{2}(-[A-Z0-9]{1,3})?", region):
            raise invalid("Pick a region from the list.")
        add("region", region or None)
    if body.topics is not None:
        topics = list(dict.fromkeys(t.strip().lower() for t in body.topics if t.strip()))[:20]
        if any(t not in mapping.CATEGORIES for t in topics):
            raise invalid("Pick topics from the list.")
        add("topics", topics)
    if body.slippage_bps is not None:
        if not 10 <= body.slippage_bps <= 5000:
            raise invalid("Pick a price wiggle room between 0.1% and 50%.")
        if ctx.caps.user_prefs:
            add("slippage_bps", body.slippage_bps)
    if body.notifications is not None and ctx.caps.user_prefs:
        add("notifications_pref", body.notifications)
    if not sets:
        return
    try:
        await ctx.db.execute(f"update users set {', '.join(sets)} where id = $1::uuid", *args)
    except asyncpg.UniqueViolationError as exc:
        raise invalid("That name is taken.") from exc


async def resolve_user_id(db: Pool, id_or_handle: str) -> str:
    key = id_or_handle.strip()
    if is_uuid(key):
        found = await db.fetchval("select id from users where id = $1::uuid", key)
    else:
        found = await db.fetchval("select id from users where handle = $1", key.lower().lstrip("@"))
    if not found:
        raise not_found("That person")
    return str(found)
