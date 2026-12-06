"""FastAPI dependencies: app context and the signed-in user."""

from __future__ import annotations

from typing import Annotated, cast

from fastapi import Depends, Header, Request

from .auth import bearer_token, unauthorized
from .context import Ctx
from .services import users


def get_ctx(request: Request) -> Ctx:
    return cast(Ctx, request.app.state.ctx)


CtxDep = Annotated[Ctx, Depends(get_ctx)]


async def current_user_id(ctx: CtxDep, authorization: Annotated[str | None, Header()] = None) -> str:
    token = bearer_token(authorization)
    if token is None:
        raise unauthorized()
    identity = await ctx.auth.identify(token)
    return await users.get_or_create_user(ctx, identity)


async def optional_user_id(ctx: CtxDep, authorization: Annotated[str | None, Header()] = None) -> str | None:
    """Anonymous browsing is allowed on read-only market routes; a bad token is still a 401."""
    if bearer_token(authorization) is None:
        return None
    return await current_user_id(ctx, authorization)


UserId = Annotated[str, Depends(current_user_id)]
OptionalUserId = Annotated[str | None, Depends(optional_user_id)]
