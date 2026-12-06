"""Quotes and orders — thin proxies to the executor, re-shaped for the client."""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter

from .. import mapping
from .. import schemas as s
from ..deps import CtxDep, UserId
from ..errors import ApiError, invalid, not_found
from ..services import orders, users

router = APIRouter()

_ERRORS = {402: {"model": s.ApiErrorBody}, 409: {"model": s.ApiErrorBody}, 422: {"model": s.ApiErrorBody},
           451: {"model": s.ApiErrorBody}, 503: {"model": s.ApiErrorBody}}


@router.post("/quote", response_model=s.Quote, responses=_ERRORS)  # type: ignore[arg-type]
async def quote(ctx: CtxDep, user_id: UserId, body: s.QuoteReq) -> s.Quote:
    if not users.is_uuid(body.market_id):
        raise invalid("Check “marketId” and try again.")
    if body.side == "buy":
        if body.usd is None or body.usd <= 0:
            raise invalid("Enter an amount.")
    elif body.shares is None or body.shares <= 0:
        raise invalid("Choose how much to sell.")
    res = await ctx.executor.quote(
        user_id=user_id, market_id=body.market_id, outcome=body.outcome, side=body.side,
        usd=body.usd if body.side == "buy" else None, shares=body.shares if body.side == "sell" else None)
    try:
        return mapping.quote_from_executor(res)
    except (KeyError, ValueError, TypeError) as exc:
        raise ApiError("unavailable", "We're having trouble right now. Try again in a moment.") from exc


@router.post("/orders", response_model=s.Order, responses=_ERRORS)  # type: ignore[arg-type]
async def create_order(ctx: CtxDep, user_id: UserId, body: s.OrderCreateReq) -> s.Order:
    if not users.is_uuid(body.quote_id):
        raise invalid("Check “quoteId” and try again.")
    copied_from = body.copied_from if body.copied_from and users.is_uuid(body.copied_from) else None
    if copied_from == user_id:
        copied_from = None
    res = await ctx.executor.create_order(
        user_id=user_id, quote_id=body.quote_id, idempotency_key=body.idempotency_key,
        accept_price=body.accept_price, copied_from_user_id=copied_from)
    return await orders.from_executor(ctx.db, res, user_id)


@router.get("/orders/{order_id}", response_model=s.Order)
async def get_order(ctx: CtxDep, user_id: UserId, order_id: UUID) -> s.Order:
    oid = str(order_id)
    row = await orders.fetch_row(ctx.db, oid, user_id)
    if row is None:
        raise not_found("That bet")
    to_sign = None
    if row["state"] == "NEEDS_SIGNATURE":
        try:
            to_sign = (await ctx.executor.get_order(oid, user_id=user_id)).get("toSign")
        except ApiError:
            to_sign = None
    return mapping.order(row, to_sign)


@router.post("/orders/{order_id}/signed", response_model=s.Order, responses=_ERRORS)  # type: ignore[arg-type]
async def order_signed(ctx: CtxDep, user_id: UserId, order_id: UUID, body: s.SignedReq) -> s.Order:
    oid = str(order_id)
    if await orders.fetch_row(ctx.db, oid, user_id) is None:
        raise not_found("That bet")
    if not body.signed:
        raise invalid("Nothing was signed.")
    res = await ctx.executor.order_signed(oid, body.signed, user_id=user_id)
    return await orders.get(ctx.db, oid, user_id, res.get("toSign"))
