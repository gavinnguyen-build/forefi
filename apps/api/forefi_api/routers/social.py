"""Feed, sharps, follow, profiles, copy rules, leaderboard, settlements."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from fastapi import APIRouter

from .. import schemas as s
from ..deps import CtxDep, UserId
from ..services import feed, portfolio

router = APIRouter()


@router.get("/feed", response_model=s.FeedPage)
async def get_feed(ctx: CtxDep, user_id: UserId, tab: Literal["following", "foryou", "live"] = "foryou",
                   cursor: str | None = None) -> s.FeedPage:
    return await feed.feed(ctx, user_id, tab, cursor)


@router.get("/sharps", response_model=list[s.SharpPick])
async def get_sharps(ctx: CtxDep, user_id: UserId) -> list[s.SharpPick]:
    return await feed.sharps(ctx.db, user_id)


@router.post("/follow", response_model=s.Ok)
async def follow(ctx: CtxDep, user_id: UserId, body: s.FollowReq) -> s.Ok:
    await feed.follow(ctx.db, user_id, str(UUID(body.user_id)) if _is_uuid(body.user_id) else _bad())
    return s.Ok()


@router.delete("/follow/{target_id}", response_model=s.Ok)
async def unfollow(ctx: CtxDep, user_id: UserId, target_id: UUID) -> s.Ok:
    await feed.unfollow(ctx.db, user_id, str(target_id))
    return s.Ok()


@router.get("/users/{id_or_handle}", response_model=s.Profile)
async def get_profile(ctx: CtxDep, user_id: UserId, id_or_handle: str) -> s.Profile:
    return await feed.profile(ctx, user_id, id_or_handle)


@router.put("/copy-rules/{target_id}", response_model=s.CopyRule)
async def put_copy_rule(ctx: CtxDep, user_id: UserId, target_id: UUID, body: s.CopyRule) -> s.CopyRule:
    return await feed.put_copy_rule(ctx, user_id, str(target_id), body)


@router.delete("/copy-rules/{target_id}", response_model=s.Ok)
async def delete_copy_rule(ctx: CtxDep, user_id: UserId, target_id: UUID) -> s.Ok:
    await feed.delete_copy_rule(ctx.db, user_id, str(target_id))
    return s.Ok()


@router.get("/leaderboard", response_model=s.Leaderboard)
async def get_leaderboard(ctx: CtxDep, user_id: UserId,
                          period: Literal["day", "week", "season"] = "week") -> s.Leaderboard:
    return await feed.leaderboard(ctx.db, user_id, period)


@router.get("/settlements/{settlement_id}", response_model=s.SettledRow)
async def get_settlement(ctx: CtxDep, user_id: UserId, settlement_id: UUID) -> s.SettledRow:
    return await portfolio.settlement(ctx.db, str(settlement_id), user_id)


@router.post("/settlements/{settlement_id}/seen", response_model=s.Ok)
async def settlement_seen(ctx: CtxDep, user_id: UserId, settlement_id: UUID) -> s.Ok:
    await portfolio.settlement(ctx.db, str(settlement_id), user_id)
    await ctx.db.execute(
        "update settlements set seen_at = coalesce(seen_at, now()) where id = $1::uuid and user_id = $2::uuid",
        str(settlement_id), user_id)
    return s.Ok()


def _is_uuid(value: str) -> bool:
    from ..services.users import is_uuid

    return is_uuid(value)


def _bad() -> str:
    from ..errors import invalid

    raise invalid("Check “userId” and try again.")
