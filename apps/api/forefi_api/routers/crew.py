"""Crew markets: check, create, settle, dispute, add to the pool."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter

from .. import schemas as s
from ..deps import CtxDep, UserId
from ..errors import ApiError, invalid
from ..services import crew, markets, orders

router = APIRouter(prefix="/crew")


@router.post("/check", response_model=s.CreateCheck)
async def check(ctx: CtxDep, user_id: UserId, body: s.CreateMarketReq) -> s.CreateCheck:
    return await crew.check(ctx, user_id, body)


@router.post("/markets", response_model=s.CreateMarketRes)
async def create(ctx: CtxDep, user_id: UserId, body: s.CreateMarketReq) -> s.CreateMarketRes:
    return await crew.create(ctx, user_id, body)


@router.post("/markets/{market_id}/resolve", response_model=s.CrewInfo)
async def resolve(ctx: CtxDep, user_id: UserId, market_id: UUID, body: s.ResolveReq) -> s.CrewInfo:
    return await crew.propose_result(ctx, user_id, str(market_id), body)


@router.post("/markets/{market_id}/dispute", response_model=s.CrewInfo)
async def dispute(ctx: CtxDep, user_id: UserId, market_id: UUID, body: s.DisputeReq) -> s.CrewInfo:
    return await crew.dispute(ctx, user_id, str(market_id), body)


@router.get("/markets/{market_id}/liquidity", response_model=s.LiquidityQuote)
async def liquidity_quote(ctx: CtxDep, user_id: UserId, market_id: UUID, usd: str) -> s.LiquidityQuote:
    if not usd.isdigit() or int(usd) <= 0:
        raise invalid("Enter an amount.")
    await markets.crew_row_for_market(ctx.db, str(market_id))
    res = await ctx.executor.liquidity_quote(str(market_id), int(usd))
    try:
        return s.LiquidityQuote.model_validate(res)
    except ValueError as exc:
        raise ApiError("unavailable", "We're having trouble right now. Try again in a moment.") from exc


@router.post("/markets/{market_id}/liquidity", response_model=s.Order)
async def liquidity_add(ctx: CtxDep, user_id: UserId, market_id: UUID, body: s.LiquidityAddReq) -> s.Order:
    if body.usd <= 0:
        raise invalid("Enter an amount.")
    await markets.crew_row_for_market(ctx.db, str(market_id))
    res = await ctx.executor.liquidity_add(str(market_id), user_id=user_id, usd=body.usd,
                                           idempotency_key=body.idempotency_key)
    return await orders.from_executor(ctx.db, res, user_id)
