"""Crew markets: check, create, settle, dispute, add to the pool."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID

from fastapi import APIRouter

from .. import schemas as s
from ..deps import CtxDep, UserId
from ..errors import ApiError, invalid
from ..services import crew, markets, orders
from ..services.crew_data import econ, prices, spec, weather
from ..services.crew_data.http import DataUnavailable
from ..services.crew_data.sports import SportsUnavailable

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


# ───────────── data choices for the create flow (docs/DECISIONS.md D6) ─────────────
@router.get("/data/prices", response_model=s.PriceChoices)
async def data_prices(ctx: CtxDep, user_id: UserId, q: str = "") -> s.PriceChoices:
    st = ctx.settings
    return s.PriceChoices(items=prices.search(q, devnet_onchain=st.pyth_devnet_onchain),
                          min_lead_minutes=int(spec.price_min_lead(st).total_seconds() // 60))


@router.get("/data/weather/cities", response_model=s.WeatherPlaces)
async def data_cities(ctx: CtxDep, user_id: UserId, q: str = "") -> s.WeatherPlaces:
    try:
        return s.WeatherPlaces(items=await weather.search_cities(ctx.data.http, ctx.settings, q))
    except DataUnavailable as exc:
        raise ApiError("unavailable", "We can't search cities right now. Try again.") from exc


@router.get("/data/econ/series", response_model=s.EconChoices)
async def data_econ(ctx: CtxDep, user_id: UserId) -> s.EconChoices:
    now = datetime.now(UTC)
    items = [s.EconChoice(series_id=x.series_id, name=x.name, unit=x.unit, decimals=x.decimals, periods=per,
                          latest=await econ.latest(ctx.data.http, ctx.settings, x))
             for x, per in econ.choices(now) if per]
    return s.EconChoices(items=items)


@router.get("/data/sports/fixtures", response_model=s.FixtureChoices)
async def data_fixtures(ctx: CtxDep, user_id: UserId, q: str = "") -> s.FixtureChoices:
    if not ctx.data.sports.available:
        raise ApiError("unavailable", "Sports aren't available right now.")
    try:
        games = await ctx.data.sports.search(q, datetime.now(UTC))
    except (DataUnavailable, SportsUnavailable) as exc:
        raise ApiError("unavailable", "We can't load matches right now. Try again.") from exc
    return s.FixtureChoices(items=[g.choice() for g in games])


@router.post("/data/preview", response_model=s.DataPreview)
async def data_preview(ctx: CtxDep, user_id: UserId, body: s.DataPreviewReq) -> s.DataPreview:
    return await crew.preview(ctx, body.settled_by, body.tz)
