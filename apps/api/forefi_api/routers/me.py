"""Auth + /me."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Header

from .. import mapping
from .. import schemas as s
from ..auth import bearer_token, unauthorized
from ..deps import CtxDep, UserId
from ..errors import invalid
from ..services import crew, portfolio, users

router = APIRouter()


@router.post("/auth/session", response_model=s.Me)
async def auth_session(ctx: CtxDep, authorization: Annotated[str | None, Header()] = None) -> s.Me:
    token = bearer_token(authorization)
    if token is None:
        raise unauthorized()
    identity = await ctx.auth.identify(token)
    return await users.me(ctx, await users.sync_session(ctx, identity))


@router.get("/me", response_model=s.Me)
async def get_me(ctx: CtxDep, user_id: UserId) -> s.Me:
    return await users.me(ctx, user_id)


@router.patch("/me", response_model=s.Me)
async def patch_me(ctx: CtxDep, user_id: UserId, body: s.MePatch) -> s.Me:
    await users.patch_me(ctx, user_id, body)
    return await users.me(ctx, user_id)


@router.post("/me/one-tap", response_model=s.Me)
async def grant_one_tap(ctx: CtxDep, user_id: UserId, body: s.OneTapReq) -> s.Me:
    demo = not ctx.settings.one_tap_real_money and await users.is_demo_user(ctx, user_id)
    if not ctx.settings.one_tap_real_money and not demo:
        raise invalid("1-tap trading is coming soon. Confirm each trade on this phone for now.")
    if body.per_trade < 1_000_000 or body.per_day < body.per_trade:
        raise invalid("Set a per-bet limit of at least $1 and a daily limit above it.")
    signer_id = body.signer_id
    if demo:
        # DEMO_MODE: a simulated grant (no server signer exists). It only lets paper trades and auto-copy
        # run inside these limits; the executor never signs anything with it.
        signer_id = "demo-simulated"
    else:
        # The wallet id only exists once the signer is added on the device — refresh it now.
        await users.refresh_wallet(ctx, user_id)
    expires = datetime.now(UTC) + timedelta(days=ctx.settings.one_tap_days)
    async with ctx.db.acquire() as conn, conn.transaction():
        await conn.execute(
            "update session_grants set revoked_at = now() where user_id = $1::uuid and revoked_at is null", user_id)
        await conn.execute(
            """insert into session_grants (user_id, signer_id, policy, per_trade_micros, per_day_micros, expires_at)
               values ($1::uuid, $2, $3::jsonb, $4, $5, $6)""",
            user_id, signer_id, {"demo": True} if demo else {}, body.per_trade, body.per_day, expires,
        )
    return await users.me(ctx, user_id)


@router.delete("/me/one-tap", response_model=s.Me)
async def revoke_one_tap(ctx: CtxDep, user_id: UserId) -> s.Me:
    await ctx.db.execute(
        "update session_grants set revoked_at = now() where user_id = $1::uuid and revoked_at is null", user_id)
    return await users.me(ctx, user_id)


@router.post("/me/onboarded", response_model=s.Me)
async def onboarded(ctx: CtxDep, user_id: UserId) -> s.Me:
    await ctx.db.execute(
        "update users set onboarded_at = coalesce(onboarded_at, now()) where id = $1::uuid", user_id)
    return await users.me(ctx, user_id)


@router.get("/me/balance", response_model=s.Balance)
async def my_balance(ctx: CtxDep, user_id: UserId) -> s.Balance:
    return await portfolio.balance(ctx, user_id)


@router.get("/me/portfolio", response_model=s.Portfolio)
async def my_portfolio(ctx: CtxDep, user_id: UserId) -> s.Portfolio:
    return await portfolio.portfolio(ctx, user_id)


@router.post("/me/creator-earnings/withdraw", response_model=s.CreatorPayout)
async def withdraw_creator_earnings(ctx: CtxDep, user_id: UserId, body: s.CreatorWithdrawReq) -> s.CreatorPayout:
    return await crew.withdraw_earnings(ctx, user_id, body.idempotency_key)


@router.get("/me/wallet", response_model=s.WalletView)
async def my_wallet(ctx: CtxDep, user_id: UserId) -> s.WalletView:
    address = await ctx.db.fetchval("select address from wallets where user_id = $1::uuid", user_id)
    return s.WalletView(
        balance=await portfolio.balance(ctx, user_id),
        history=await portfolio.activity(ctx.db, user_id, trades=True, money=True, opened=False),
        explorer_url=portfolio.account_explorer_url(address, ctx.settings.pm_amm_cluster) if address else None,
    )


@router.get("/me/advanced", response_model=s.AdvancedInfo)
async def my_advanced(ctx: CtxDep, user_id: UserId) -> s.AdvancedInfo:
    return await portfolio.advanced(ctx.db, user_id, pm_amm_cluster=ctx.settings.pm_amm_cluster)


@router.get("/me/notifications", response_model=list[s.Notification])
async def my_notifications(ctx: CtxDep, user_id: UserId) -> list[s.Notification]:
    rows = await ctx.db.fetch(
        "select * from notifications where user_id = $1::uuid order by created_at desc limit 100", user_id)
    actor_ids = list({str(r["data"]["userId"]) for r in rows
                      if isinstance(r["data"], dict) and users.is_uuid(str(r["data"].get("userId") or ""))})
    actors: dict[str, s.UserLite] = {}
    if actor_ids:
        for u in await ctx.db.fetch(
            f"select {mapping.user_cols('u')} from users u where u.id = any($1::uuid[])", actor_ids
        ):
            actors[str(u["id"])] = mapping.user_lite(u)
    return [mapping.notification(r, actors.get(str(r["data"].get("userId"))) if isinstance(r["data"], dict) else None)
            for r in rows]


@router.post("/me/notifications/read", response_model=s.Ok)
async def read_notifications(ctx: CtxDep, user_id: UserId, body: s.ReadReq | None = None) -> s.Ok:
    ids = [i for i in (body.ids or []) if users.is_uuid(i)] if body and body.ids is not None else None
    if ids is None:
        await ctx.db.execute(
            "update notifications set read_at = now() where user_id = $1::uuid and read_at is null", user_id)
    elif ids:
        await ctx.db.execute(
            "update notifications set read_at = now() "
            "where user_id = $1::uuid and read_at is null and id = any($2::uuid[])", user_id, ids)
    return s.Ok()


@router.post("/me/push-token", response_model=s.Ok)
async def push_token(ctx: CtxDep, user_id: UserId, body: s.PushTokenReq) -> s.Ok:
    await ctx.db.execute(
        """insert into push_tokens (user_id, token, platform) values ($1::uuid, $2, $3)
           on conflict (user_id, token) do update set platform = excluded.platform""",
        user_id, body.token.strip(), body.platform,
    )
    return s.Ok()
