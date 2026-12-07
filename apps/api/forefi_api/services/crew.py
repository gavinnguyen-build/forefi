"""Crew markets (user-made, on the pm_amm venue): checks, create, propose result, dispute."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from typing import Any

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..errors import ApiError, forbidden, invalid
from . import markets, orders, users
from .crew_data import spec

CREATOR_FEE_PCT = 1  # 2% fee on the pool, half of it to the creator (SPEC §11)
MIN_LEAD = timedelta(minutes=5)
MAX_DURATION = timedelta(days=365)

# A simple content check: markets about harming people are not allowed.
_BANNED = re.compile(
    r"\b(kill(s|ed|ing)?|murder(s|ed|ing)?|assassinat\w*|suicide|self[- ]harm|overdose|rape[ds]?|"
    r"die[sd]?|dying|death of|shoot(s|ing)?|bomb(s|ed|ing)?|terror\w*|kidnap\w*|child (porn|abuse)\w*|"
    r"sex tape|doxx?\w*|lynch\w*)\b",
    re.IGNORECASE,
)


def validate(req: s.CreateMarketReq, ctx: Ctx, now: datetime | None = None) -> str | None:
    """Returns a user-facing reason when the market can't be opened, else None."""
    now = now or datetime.now(UTC)
    st = ctx.settings
    q = req.question.strip()
    if not 10 <= len(q) <= 140:
        return "Write the question in 10–140 characters."
    if req.answers != "yes_no":
        labels = [a.strip() for a in req.answers]
        if not 2 <= len(labels) <= 32:
            return "Add between 2 and 32 answers."
        if any(not 1 <= len(a) <= 40 for a in labels):
            return "Each answer needs 1–40 characters."
        if len({a.lower() for a in labels}) != len(labels):
            return "Two answers are the same."
    # The rule text is generated from the data choice (crew_data.spec), never typed by the creator.
    if not 1 <= len(req.yes_if.strip()) <= 1200:
        return "Pick what settles this market."
    stops, by = _aware(req.trading_stops), _aware(req.result_by)
    if stops < now + MIN_LEAD:
        return "Trading has to stop in the future."
    if stops > now + MAX_DURATION:
        return "Trading can stay open for up to a year."
    if by < stops:
        return "The result can't come before trading stops."
    if not 1 <= req.starting_odds_pct <= 99:
        return "Starting odds go from 1% to 99%."
    if req.seed < st.crew_min_seed_micros:
        return f"Put at least {mapping.fmt_usd(st.crew_min_seed_micros)} in the pool."
    if req.seed > st.crew_max_seed_micros:
        return f"The pool can start with up to {mapping.fmt_usd(st.crew_max_seed_micros)}."
    if len(req.tagged) > 50 or any(not users.is_uuid(t) for t in req.tagged):
        return "Tag up to 50 people."
    if req.visibility == "tagged" and not req.tagged:
        return "Tag at least one person, or open it to everyone."
    texts = [q, req.yes_if] + ([] if req.answers == "yes_no" else list(req.answers))
    if any(_BANNED.search(t) for t in texts):
        return "This question isn't allowed. Markets can't be about someone getting hurt."
    return None


def _aware(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


async def derive(ctx: Ctx, req: s.CreateMarketReq) -> tuple[s.CreateMarketReq, str | None]:
    """Re-derives rule, answers, category and times from the data choice (docs/DECISIONS.md D6). Returns the
    request as it will be stored and a user-facing reason when the data choice can't make a market."""
    try:
        d = await spec.derive(req.settled_by, http=ctx.data.http, sports=ctx.data.sports, st=ctx.settings)
    except spec.Invalid as exc:
        return req, str(exc)
    p = d.preview
    return req.model_copy(update={
        "settled_by": d.settled_by, "yes_if": p.yes_if, "answers": p.answers, "category": p.category,
        "trading_stops": p.trading_stops, "result_by": p.result_by}), None


async def preview(ctx: Ctx, sb: s.SettledByFeed | s.SettledByWeather | s.SettledByEcon | s.SettledBySports,
                  tz: str | None = None) -> s.DataPreview:
    try:
        return (await spec.derive(sb, http=ctx.data.http, sports=ctx.data.sports, st=ctx.settings, tz=tz)).preview
    except spec.Invalid as exc:
        return spec.failed(str(exc))


async def check(ctx: Ctx, viewer_id: str, req: s.CreateMarketReq) -> s.CreateCheck:
    req, reason = await derive(ctx, req)
    reason = reason or validate(req, ctx)
    similar: s.EventCard | None = None
    if len(req.question.strip()) >= 3:
        # OR the words together so a near-duplicate with different phrasing is still found.
        row = await ctx.db.fetchrow(
            f"""with q as (select replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery as tsq)
                select {markets.EVENT_COLS} from events e, q
                where e.status = 'open' and e.search @@ q.tsq and {markets.visible_sql('$1')}
                  and ts_rank(e.search, q.tsq) > 0.05
                order by ts_rank(e.search, q.tsq) desc, e.volume_24h_micros desc limit 1""",
            viewer_id, req.question.strip(),
        )
        if row is not None:
            similar = (await markets.build_bundles(ctx.db, [row], viewer_id))[0].card
    return s.CreateCheck(ok=reason is None, reason=reason, similar=similar, total=req.seed,
                         creator_fee_pct=CREATOR_FEE_PCT,
                         creator_earnings=await creator_earnings(ctx.db, viewer_id))


async def creator_earnings(db: Any, user_id: str) -> int:
    """Creator fees earned so far across every market the user opened (USDC micros)."""
    total = await db.fetchval(
        "select coalesce(sum(pm.creator_fees_micros), 0)::bigint from pm_amm_markets pm "
        "join markets m on m.id = pm.market_id "
        f"where pm.creator_id = $1::uuid and {markets.collateral_market_sql('m')}",
        user_id)
    return int(total or 0)


MIN_CREATOR_WITHDRAW_MICROS = 1_000_000  # $1


async def creator_available(db: Any, user_id: str) -> int:
    """Earned creator fees Forefi still holds for the user (USDC micros): the `creator_ledger` view
    (migration 0005) — earned on Forefi-authority markets minus every payout that has not failed. Fees earned in
    an earlier devnet TEST collateral are not dollars Forefi holds, so they are left out."""
    row = await db.fetchrow("select earned_micros, paid_micros from creator_ledger where user_id = $1::uuid", user_id)
    if not row:
        return 0
    other = await db.fetchval(
        "select coalesce(sum(pm.creator_fees_micros), 0)::bigint from pm_amm_markets pm "
        "join markets m on m.id = pm.market_id "
        "where pm.creator_id = $1::uuid and pm.authority is not null "
        "and not exists (select 1 from wallets w where w.user_id = pm.creator_id and w.address = pm.authority) "
        f"and not {markets.collateral_market_sql('m')}",
        user_id)
    return max(0, int(row["earned_micros"]) - int(other or 0) - int(row["paid_micros"]))


def _payout(row: Any) -> s.CreatorPayout:
    return s.CreatorPayout(id=str(row["id"]), amount=int(row["amount_micros"]), state=row["state"])


async def withdraw_earnings(ctx: Ctx, user_id: str, idempotency_key: str) -> s.CreatorPayout:
    """POST /me/creator-earnings/withdraw (docs/DECISIONS.md D5): book the full available amount as a
    payout, then ask the executor to send it from Forefi's wallet to the user's own wallet.
    A per-user advisory lock makes the check-and-insert atomic, so double taps can't over-withdraw;
    the same idempotency key always returns the same payout."""
    key = idempotency_key.strip()
    if not key:
        raise invalid("Check “idempotencyKey” and try again.")
    async with ctx.db.acquire() as conn, conn.transaction():
        await conn.execute("select pg_advisory_xact_lock(hashtext('creator_payout:' || $1))", user_id)
        row = await conn.fetchrow(
            "select id, amount_micros, state from creator_payouts where user_id = $1::uuid and idempotency_key = $2",
            user_id, key)
        if row is None:
            available = await creator_available(conn, user_id)
            if available < MIN_CREATOR_WITHDRAW_MICROS:
                raise invalid("Nothing to withdraw yet")
            row = await conn.fetchrow(
                """insert into creator_payouts (user_id, amount_micros, idempotency_key)
                   values ($1::uuid, $2, $3) returning id, amount_micros, state""",
                user_id, available, key)
    if row["state"] in ("requested", "sending"):
        try:
            res = await ctx.executor.creator_payout_send(str(row["id"]))
            if res.get("state") in ("requested", "sending", "sent", "failed"):
                row = {**dict(row), "state": res["state"]}
        except ApiError:
            # The row is booked; the executor's reconcile loop sends it (crash-safe either way).
            pass
    return _payout(row)


async def create(ctx: Ctx, viewer_id: str, req: s.CreateMarketReq) -> s.CreateMarketRes:
    req, reason = await derive(ctx, req)
    reason = reason or validate(req, ctx)
    if reason:
        raise invalid(reason)
    if not req.idempotency_key:
        raise invalid("Check “idempotencyKey” and try again.")
    tagged = list(dict.fromkeys(t for t in req.tagged if t != viewer_id))
    payload = req.model_dump(mode="json", by_alias=True, exclude={"idempotency_key"})
    res = await ctx.executor.crew_create(user_id=viewer_id, req=payload, idempotency_key=req.idempotency_key)
    event_id = str(res["eventId"])
    market_ids = [str(m) for m in res.get("marketIds") or []]

    sb = req.settled_by
    mode = "oracle"  # every new crew market settles from data (D6)
    detail: dict[str, Any] = {
        "settledBy": sb.model_dump(mode="json", by_alias=True),
        "yesIf": req.yes_if.strip(),
        "visibility": req.visibility,
        "resultBy": _aware(req.result_by).isoformat(),
    }
    # Off-chain fields are ours; the executor owns the on-chain ones. Upsert so either side may write first.
    for market_id in market_ids:
        await ctx.db.execute(
            """insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode,
                                           resolution_detail, bond_micros, invited)
               values ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, 0, $7::uuid[])
               on conflict (market_id) do update
                 set resolution_mode = excluded.resolution_mode, resolution_detail = excluded.resolution_detail,
                     bond_micros = 0, invited = excluded.invited""",
            market_id, viewer_id, req.seed, req.starting_odds_pct * 100, mode, detail, tagged,
        )
    first_time = None
    if market_ids:
        first_time = await ctx.db.fetchval(
            """insert into posts (user_id, kind, market_id, body, source_ref)
               values ($1::uuid, 'market_created', $2::uuid, $3, $4)
               on conflict (source_ref) do nothing returning id""",
            viewer_id, market_ids[0], req.question.strip(), f"created:{event_id}",
        )
    if first_time and tagged:
        handle = await ctx.db.fetchval("select handle from users where id = $1::uuid", viewer_id)
        await ctx.notifier.notify_many(
            tagged, "challenge", f"{handle} challenged you", req.question.strip(),
            {"userId": viewer_id, "eventId": event_id, "marketId": market_ids[0], "action": "view"})
    order = None
    if isinstance(res.get("order"), dict) and isinstance(res["order"].get("id"), str):
        row = await orders.fetch_row(ctx.db, res["order"]["id"], viewer_id)
        order = mapping.order(row, res["order"].get("toSign")) if row else None
    return s.CreateMarketRes(event_id=event_id, order=order)


async def propose_result(ctx: Ctx, viewer_id: str, market_id: str, body: s.ResolveReq) -> s.CrewInfo:
    """Creator picks the result after trading stops → 24h for anyone holding to dispute.
    The keeper sends the actual resolution once the window closes (SPEC §19 #8)."""
    row = await markets.crew_row_for_market(ctx.db, market_id)
    info = markets.crew_info_from_row(row, viewer_id)
    if str(row["creator_id"]) != viewer_id:
        raise forbidden("Only the person who opened this market can settle it.")
    if row["resolution_mode"] == "oracle":
        raise invalid("This market settles itself from its data.")
    if info.phase == "trading":
        raise invalid("Trading is still open. You can settle once it stops.")
    if info.phase != "awaiting_result":
        raise invalid("A result is already in.")
    proof = (body.proof_url or "").strip() or None
    if proof and not re.fullmatch(r"https?://\S+", proof):
        raise invalid("Add a link that shows the result.")
    hours = ctx.settings.crew_dispute_window_hours
    updated = await ctx.db.fetchval(
        """update pm_amm_markets
           set proposed_outcome = $2, proposed_evidence = $3, proposed_at = now(),
               dispute_deadline = now() + make_interval(hours => $4)
           where market_id = $1::uuid and proposed_outcome is null and outcome is null returning market_id""",
        market_id, body.outcome, proof, hours,
    )
    if updated is None:
        raise invalid("A result is already in.")
    holders = await ctx.db.fetch(
        "select distinct user_id from positions where market_id = $1::uuid and shares > 0 and user_id <> $2::uuid",
        market_id, viewer_id,
    )
    if holders:
        title = await ctx.db.fetchval(
            "select e.title from markets m join events e on e.id = m.event_id where m.id = $1::uuid", market_id)
        await ctx.notifier.notify_many(
            [str(h["user_id"]) for h in holders], "dispute",
            f"{info.creator.handle} says {body.outcome.upper()}",
            f"{title} · Disagree? You have {hours}h.",
            {"userId": viewer_id, "eventId": str(row["event_id"]), "marketId": market_id,
             "outcome": body.outcome, "action": "view"})
    return markets.crew_info_from_row(await markets.crew_row_for_market(ctx.db, market_id), viewer_id)


async def dispute(ctx: Ctx, viewer_id: str, market_id: str, body: s.DisputeReq) -> s.CrewInfo:
    row = await markets.crew_row_for_market(ctx.db, market_id)
    info = markets.crew_info_from_row(row, viewer_id)
    if str(row["creator_id"]) == viewer_id:
        raise forbidden("You can't dispute your own result.")
    if info.phase == "disputed":
        raise invalid("This result is already being reviewed.")
    if info.phase != "proposed" or not info.can_dispute:
        raise invalid("There's no result to dispute right now.")
    proof = (body.proof_url or "").strip()
    if proof and not re.fullmatch(r"https?://\S+", proof):
        raise invalid("Add a link that shows the result.")
    evidence = body.why.strip() + (f"\n{proof}" if proof else "")
    claim = "no" if row["proposed_outcome"] == "yes" else "yes"
    # The bond is recorded off-chain for now (SPEC §0.3 / §19 #8); a moderator decides.
    bond = max(int(row["bond_micros"]), ctx.settings.crew_dispute_bond_micros)
    await ctx.db.execute(
        "insert into disputes (market_id, reporter_id, bond_micros, claim, evidence) "
        "values ($1::uuid, $2::uuid, $3, $4, $5)",
        market_id, viewer_id, bond, claim, evidence,
    )
    handle = await ctx.db.fetchval("select handle from users where id = $1::uuid", viewer_id)
    title = await ctx.db.fetchval(
        "select e.title from markets m join events e on e.id = m.event_id where m.id = $1::uuid", market_id)
    await ctx.notifier.notify(
        str(row["creator_id"]), "dispute", f"{handle} disputed your result", title,
        {"userId": viewer_id, "eventId": str(row["event_id"]), "marketId": market_id, "outcome": claim,
         "action": "view"})
    return markets.crew_info_from_row(await markets.crew_row_for_market(ctx.db, market_id), viewer_id)
