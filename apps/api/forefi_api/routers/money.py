"""Adding and taking out money, and the public coverage page."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter

from .. import mapping
from .. import schemas as s
from ..deps import CtxDep, UserId
from ..errors import ApiError, invalid, not_found
from ..services import deposit

router = APIRouter()

_BASE58 = re.compile(r"[1-9A-HJ-NP-Za-km-z]{32,44}")


@router.post("/deposit/intent", response_model=s.DepositIntent)
async def deposit_intent(ctx: CtxDep, user_id: UserId, body: s.DepositReq) -> s.DepositIntent:
    return await deposit.create_intent(ctx, user_id, body)


@router.get("/deposit/{deposit_id}", response_model=s.DepositIntent)
async def deposit_status(ctx: CtxDep, user_id: UserId, deposit_id: UUID) -> s.DepositIntent:
    return await deposit.get_intent(ctx, user_id, str(deposit_id))


@router.post("/withdraw", response_model=s.WithdrawIntent)
async def withdraw(ctx: CtxDep, user_id: UserId, body: s.WithdrawReq) -> s.WithdrawIntent:
    """Always signed on the device (CLAUDE.md #2): the executor only returns something to sign."""
    address = body.to_address.strip()
    if body.amount <= 0:
        raise invalid("Enter an amount.")
    if not _BASE58.fullmatch(address):
        raise invalid("That address doesn't look right.")
    res = await ctx.executor.withdraw(user_id=user_id, amount=body.amount, to_address=address)
    if ctx.settings.demo_enabled and res.get("demo") is True and isinstance(res.get("id"), str):
        # DEMO_MODE (executor demo.ts): the demo balance was debited; nothing is sent, nothing to sign.
        return s.WithdrawIntent(id=res["id"], to_sign=s.ToSign(base64="", label="Demo withdrawal (nothing is sent)"),
                                demo=True)
    to_sign = res.get("toSign")
    if not isinstance(res.get("id"), str) or not isinstance(to_sign, dict) or not to_sign.get("base64"):
        raise ApiError("unavailable", "We're having trouble right now. Try again in a moment.")
    return s.WithdrawIntent(id=res["id"], to_sign=s.ToSign(base64=str(to_sign["base64"]),
                                                           label=str(to_sign.get("label") or "Confirm")))


@router.post("/withdraw/{withdraw_id}/signed")
async def withdraw_signed(ctx: CtxDep, user_id: UserId, withdraw_id: UUID,
                          body: s.WithdrawSignedReq) -> dict[str, str]:
    owned = await ctx.db.fetchval(
        "select 1 from withdrawals where id = $1::uuid and user_id = $2::uuid", str(withdraw_id), user_id)
    if not owned:
        raise not_found("That withdrawal")
    res = await ctx.executor.withdraw_signed(str(withdraw_id), body.signed, user_id=user_id)
    status = str(res.get("status") or "sent")
    return {"status": status if status in ("awaiting_signature", "sent", "done", "failed") else "sent"}


# Sources in the order people see them; World joins later. Labels only — never internal ids (CLAUDE.md #10).
_COVERAGE_ORDER: tuple[s.MarketSource, ...] = ("polymarket", "forecast", "crew", "world")
_SNAPSHOT_KEYS: dict[str, s.MarketSource] = {**mapping.PROVIDER_SOURCE, **{k: k for k in _COVERAGE_ORDER}}


def _snapshot_count(value: Any) -> int | None:
    """`by_source` values: a count, or {"markets": n, ...}."""
    if isinstance(value, dict):
        value = value.get("markets", value.get("tradable"))
    if isinstance(value, bool):
        return None
    if isinstance(value, int) or (isinstance(value, str) and value.isdigit()):
        return max(0, int(value))
    return None


@router.get("/coverage", response_model=s.CoverageView)
async def coverage(ctx: CtxDep) -> s.CoverageView:
    """Tradable markets per source: the indexer's latest `by_source` count, else a live count of our own index."""
    found: dict[str, tuple[int, datetime]] = {}
    snaps = await ctx.db.fetch(
        """select distinct on (venue_id) venue_id, by_source, ts from coverage_snapshots
           where by_source <> '{}'::jsonb order by venue_id, ts desc""")
    for r in snaps:
        by_source = r["by_source"] if isinstance(r["by_source"], dict) else {}
        for key, value in by_source.items():
            source = _SNAPSHOT_KEYS.get(str(key))
            n = _snapshot_count(value)
            if source is None or n is None:
                continue
            if source not in found or r["ts"] > found[source][1]:
                found[source] = (n, r["ts"])
    live = await ctx.db.fetch(
        f"""select {mapping.SOURCE_SQL} as source, count(*) as n, max(m.updated_at) as ts
            from markets m join events e on e.id = m.event_id
            where m.status = 'open' and e.status = 'open' and (e.close_time is null or e.close_time > now())
              and not {mapping.DEMO_SQL}
            group by 1""")
    # Demo markets (World mock) are shown as "Demo" and never added to the total.
    demo_sources = {
        mapping.PROVIDER_SOURCE.get(str(r["source"]))
        for r in await ctx.db.fetch(
            f"""select distinct {mapping.SOURCE_SQL} as source from events e
                where e.status = 'open' and {mapping.DEMO_SQL}""")
    }
    counted = {mapping.PROVIDER_SOURCE.get(str(r["source"]), None): r for r in live if r["source"]}
    out: list[s.CoverageSource] = []
    for source in _COVERAGE_ORDER:
        label = mapping.SOURCE_LABEL[source]
        if source in found:
            n, ts = found[source]
            out.append(s.CoverageSource(source=source, label=label, markets=n, updated_at=ts))
        elif source in counted:
            r = counted[source]
            out.append(s.CoverageSource(source=source, label=label, markets=int(r["n"]), updated_at=r["ts"]))
        elif source in demo_sources:
            out.append(s.CoverageSource(source=source, label=label, markets=0, updated_at=None, note="Demo"))
        elif source == "world":
            out.append(s.CoverageSource(source=source, label=label, markets=0, updated_at=None, note="Coming soon"))
        else:
            out.append(s.CoverageSource(source=source, label=label, markets=0, updated_at=None))
    stamps = [x.updated_at for x in out if x.updated_at is not None]
    return s.CoverageView(total=sum(x.markets for x in out), sources=out,
                          updated_at=max(stamps) if stamps else datetime.now(UTC))
