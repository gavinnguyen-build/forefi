"""Explore: events, detail, chart, comments, watch, search."""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Query

from .. import schemas as s
from ..deps import CtxDep, OptionalUserId, UserId
from ..services import feed, markets

router = APIRouter()


@router.get("/events", response_model=s.EventsPage)
async def list_events(
    ctx: CtxDep,
    viewer: OptionalUserId,
    category: str | None = None,
    sort: str | None = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> s.EventsPage:
    offset = markets.decode_offset(cursor)
    rows, total = await markets.list_events(ctx.db, viewer, category=category, sort=sort, q=q, offset=offset,
                                            limit=limit)
    bundles = await markets.build_bundles(ctx.db, rows, viewer)
    nxt = markets.encode_offset(offset + limit) if offset + len(rows) < total else None
    return s.EventsPage(items=[b.card for b in bundles], next=nxt, total=total)


@router.get("/rounds", response_model=s.RoundsPage)
async def list_rounds(
    ctx: CtxDep,
    viewer: OptionalUserId,
    asset: Annotated[str | None, Query(max_length=20)] = None,
    duration: Annotated[int | None, Query(ge=1, le=1440)] = None,
) -> s.RoundsPage:
    return s.RoundsPage(items=await markets.list_rounds(ctx.db, viewer, asset=asset, duration=duration))


@router.get("/events/{event_id}", response_model=s.EventDetail)
async def event_detail(ctx: CtxDep, viewer: OptionalUserId, event_id: UUID) -> s.EventDetail:
    return await markets.event_detail(ctx, str(event_id), viewer)


@router.get("/events/{event_id}/chart", response_model=s.Chart)
async def event_chart(ctx: CtxDep, viewer: OptionalUserId, event_id: UUID,
                      range: Annotated[s.ChartRange, Query()] = "1D") -> s.Chart:  # noqa: A002
    return await markets.event_chart(ctx, str(event_id), viewer, range)


@router.get("/events/{event_id}/underlying", response_model=s.UnderlyingChart | None)
async def event_underlying(ctx: CtxDep, viewer: OptionalUserId, event_id: UUID,
                           range: Annotated[s.ChartRange, Query()] = "1D") -> s.UnderlyingChart | None:  # noqa: A002
    return await markets.event_underlying(ctx, str(event_id), viewer, range)


@router.get("/events/{event_id}/comments", response_model=list[s.Comment])
async def list_comments(ctx: CtxDep, viewer: OptionalUserId, event_id: UUID) -> list[s.Comment]:
    await markets.get_event_row(ctx.db, str(event_id), viewer)
    return await markets.list_comments(ctx.db, str(event_id), viewer)


@router.post("/events/{event_id}/comments", response_model=s.Comment)
async def add_comment(ctx: CtxDep, user_id: UserId, event_id: UUID, body: s.CommentReq) -> s.Comment:
    await markets.get_event_row(ctx.db, str(event_id), user_id)
    return await markets.add_comment(ctx.db, str(event_id), user_id, body.body)


@router.post("/events/{event_id}/watch", response_model=s.Ok)
async def watch(ctx: CtxDep, user_id: UserId, event_id: UUID) -> s.Ok:
    await markets.get_event_row(ctx.db, str(event_id), user_id)
    await ctx.db.execute(
        "insert into watchlist (user_id, event_id) values ($1::uuid, $2::uuid) on conflict do nothing",
        user_id, str(event_id))
    return s.Ok()


@router.delete("/events/{event_id}/watch", response_model=s.Ok)
async def unwatch(ctx: CtxDep, user_id: UserId, event_id: UUID) -> s.Ok:
    await ctx.db.execute(
        "delete from watchlist where user_id = $1::uuid and event_id = $2::uuid", user_id, str(event_id))
    return s.Ok()


@router.get("/search", response_model=s.SearchResult)
async def search(ctx: CtxDep, viewer: OptionalUserId,
                 q: Annotated[str, Query(max_length=200)] = "") -> s.SearchResult:
    term = q.strip()
    if not term:
        return s.SearchResult(markets=[], markets_total=0, people=[])
    rows, total = await markets.search_events(ctx.db, viewer, term)
    bundles = await markets.build_bundles(ctx.db, rows, viewer)
    return s.SearchResult(markets=[b.card for b in bundles], markets_total=total,
                          people=await feed.search_people(ctx.db, viewer, term))
