"""Adding and taking out money, and the public coverage page."""

from __future__ import annotations

import re
from datetime import UTC, datetime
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


# User-facing names only — never internal ids (CLAUDE.md #10).
_COVERAGE_LABELS = {"jupiter": "Polymarket", "dflow": "Kalshi", "world": "World", "pm_amm": "Crew markets"}
_COVERAGE_ORDER = ("jupiter", "dflow", "world", "pm_amm")


@router.get("/coverage", response_model=s.CoverageView)
async def coverage(ctx: CtxDep) -> s.CoverageView:
    rows = await ctx.db.fetch(
        """select v.id, v.enabled, c.total_active, c.indexed, c.ts
           from venues v left join lateral (
             select total_active, indexed, ts from coverage_snapshots cs
             where cs.venue_id = v.id order by cs.ts desc limit 1) c on true""")
    by_id = {r["id"]: r for r in rows}
    out: list[s.CoverageRow] = []
    indexed = total = 0
    updated: datetime | None = None
    for venue in _COVERAGE_ORDER:
        r = by_id.get(venue)
        label = _COVERAGE_LABELS[venue]
        if venue == mapping.CREW_VENUE and (r is None or r["ts"] is None):
            live = await ctx.db.fetchval(
                "select count(*) from markets where venue_id = $1 and status = 'open'", mapping.CREW_VENUE)
            out.append(s.CoverageRow(label=label, pct=None, note=f"{int(live):,} live"))
            continue
        if r is None or r["ts"] is None:
            out.append(s.CoverageRow(label=label, pct=None, note="Coming soon"))
            continue
        updated = r["ts"] if updated is None or r["ts"] > updated else updated
        if venue == mapping.CREW_VENUE:
            # Made here, so there is nothing "outside" to compare with.
            out.append(s.CoverageRow(label=label, pct=None, note=f"{int(r['indexed']):,} live"))
            continue
        t, i = int(r["total_active"]), min(int(r["indexed"]), int(r["total_active"]))
        if not r["enabled"]:
            out.append(s.CoverageRow(label=label, pct=None, note="Coming soon"))
            continue
        indexed += i
        total += t
        out.append(s.CoverageRow(label=label, pct=mapping.div_round(i * 100, t) if t > 0 else None))
    return s.CoverageView(pct=mapping.div_round(indexed * 100, total) if total > 0 else 0, indexed=indexed,
                          total=total, rows=out, updated_at=updated or datetime.now(UTC))
