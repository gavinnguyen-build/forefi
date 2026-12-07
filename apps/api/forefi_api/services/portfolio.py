"""Balance, positions, settlements, activity."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..db import Pool
from ..errors import ApiError, not_found
from . import deposit, markets, orders, users

log = logging.getLogger("forefi.portfolio")

POSITION_SQL = """
select p.user_id, p.market_id, p.outcome, p.shares, p.cost_micros, p.realized_pnl_micros,
       m.title as market_title, m.event_id, m.status as market_status,
       m.yes_price_micros, m.no_price_micros, m.yes_bid_micros, m.no_bid_micros,
       e.title as event_title, e.is_multi, e.image_url, e.category
from positions p
join markets m on m.id = p.market_id
join events e on e.id = m.event_id
where p.user_id = $1::uuid and p.shares > 0 and m.status in ('open', 'closed')
"""


def position_sql() -> str:
    """POSITION_SQL without crew markets in an earlier collateral (markets.collateral_market_sql)."""
    return POSITION_SQL + f" and {markets.collateral_market_sql('m')}"


SETTLED_SQL = """
select st.id, st.user_id, st.market_id, st.outcome, st.shares, st.cost_micros, st.payout_micros, st.won,
       st.seen_at, st.created_at, m.title as market_title, m.event_id, m.result,
       e.title as event_title, e.image_url, e.category, e.is_multi
from settlements st
join markets m on m.id = st.market_id
join events e on e.id = m.event_id
"""


def settled_sql(where: str) -> str:
    """SETTLED_SQL + `where` (no leading "where"), without crew markets in an earlier collateral."""
    return SETTLED_SQL + f" where {markets.collateral_market_sql('m')} and {where}"


async def open_positions(db: Pool, user_id: str, *, event_id: str | None = None) -> list[s.PositionRow]:
    if event_id is not None:
        rows = await db.fetch(position_sql() + " and m.event_id = $2::uuid order by p.updated_at desc",
                              user_id, event_id)
    else:
        rows = await db.fetch(position_sql() + " order by p.updated_at desc", user_id)
    return [mapping.position_row(r) for r in rows]


async def _demo_user(ctx: Ctx, user_id: str) -> bool:
    """Demo mode only: the demo user has a demo balance (kept by the executor) even without a wallet."""
    return await users.is_demo_user(ctx, user_id)


async def available(ctx: Ctx, user_id: str) -> int:
    """Spendable now — the executor is the source of truth; last known value if it is down."""
    has_wallet = await ctx.db.fetchval("select 1 from wallets where user_id = $1::uuid", user_id)
    demo = await _demo_user(ctx, user_id)
    if not has_wallet and not demo:
        return 0
    if demo:
        await deposit.settle_demo(ctx, user_id)
    key = f"forefi:api:balance:{user_id}"
    try:
        value = await ctx.executor.balance(user_id)
    except ApiError:
        if ctx.redis is not None:
            try:
                cached = await ctx.redis.get(key)
                if cached is not None:
                    return int(cached)
            except Exception:
                log.debug("balance cache read failed", exc_info=True)
        return 0
    if ctx.redis is not None:
        try:
            await ctx.redis.set(key, str(value), ex=86_400)
        except Exception:
            log.debug("balance cache write failed", exc_info=True)
    return value


async def balance(ctx: Ctx, user_id: str, *, available_micros: int | None = None) -> s.Balance:
    avail = available_micros if available_micros is not None else await available(ctx, user_id)
    positions = await open_positions(ctx.db, user_id)
    running = await ctx.db.fetchrow(
        """select count(*) as n,
                  coalesce(sum(usd_micros) filter (where side = 'buy'), 0)::bigint as amount,
                  (array_agg(id order by created_at desc))[1] as newest
           from orders where user_id = $1::uuid and state = any($2::text[])""",
        user_id, list(mapping.PENDING_STATES),
    )
    return s.Balance(
        available=avail,
        in_bets=sum(p.value for p in positions),
        in_progress=s.InProgress(
            count=int(running["n"]), amount=int(running["amount"]),
            order_id=str(running["newest"]) if running["newest"] else None),
    )


async def settled(db: Pool, user_id: str, limit: int = 50) -> list[s.SettledRow]:
    rows = await db.fetch(settled_sql("st.user_id = $1::uuid order by st.created_at desc limit $2"),
                          user_id, limit)
    return [mapping.settled_row(r) for r in rows]


async def settlement(db: Pool, settlement_id: str, user_id: str) -> s.SettledRow:
    row = await db.fetchrow(settled_sql("st.id = $1::uuid and st.user_id = $2::uuid"), settlement_id, user_id)
    if row is None:
        raise not_found("That result")
    return mapping.settled_row(row)


async def portfolio(ctx: Ctx, user_id: str) -> s.Portfolio:
    db = ctx.db
    positions = await open_positions(db, user_id)
    banner = await db.fetchrow(
        settled_sql("st.user_id = $1::uuid and st.won and st.seen_at is null order by st.created_at desc limit 1"),
        user_id)
    return s.Portfolio(
        value=sum(p.value for p in positions),
        pnl=sum(p.value - p.cost for p in positions),
        win_banner=mapping.settled_row(banner) if banner else None,
        open=positions,
        pending=await orders.pending(db, user_id),
        settled=await settled(db, user_id),
        made=await markets.made_rows(db, user_id, user_id),
    )


def day_label(at: datetime, now: datetime | None = None) -> str:
    """"Today" / "Yesterday" / "Dec 3" (UTC days)."""
    now = now or datetime.now(UTC)
    days = (now.date() - at.astimezone(UTC).date()).days
    if days <= 0:
        return "Today"
    if days == 1:
        return "Yesterday"
    label = f"{at.strftime('%b')} {at.day}"
    return label if at.year == now.year else f"{label}, {at.year}"


def _sub(at: datetime, *parts: str | None) -> str:
    return " · ".join([day_label(at), *[p for p in parts if p]])


def _shares(n_micros: int) -> str:
    n = mapping.fmt_shares(n_micros)
    return f"{n} {'share' if n == '1' else 'shares'}"


async def activity(db: Pool, user_id: str, *, trades: bool, money: bool, opened: bool,
                   limit: int = 100) -> list[s.ActivityRow]:
    """Newest first. `trades` = bought/sold/won/lost, `money` = added/withdrew/fees, `opened` = markets made.

    `title` is the market name (or the money source) only — the app adds "Won · " / "Bought YES · " itself.
    """
    out: list[s.ActivityRow] = []
    if trades:
        for r in await db.fetch(
            """select o.id, o.side, o.outcome, o.usd_micros, o.usd_filled_micros, o.shares_filled, o.created_at,
                      m.event_id, m.title as market_title, e.title as event_title, e.is_multi, e.category,
                      e.image_url, cu.handle as copied_handle
               from orders o join markets m on m.id = o.market_id join events e on e.id = m.event_id
               left join users cu on cu.id = o.copied_from_user_id
               where o.user_id = $1::uuid and o.state = any($2::text[]) and o.shares_filled > 0
                 and """ + markets.collateral_market_sql("m") + """
               order by o.created_at desc limit $3""",
            user_id, list(mapping.DONE_STATES), limit,
        ):
            usd = int(r["usd_filled_micros"]) or int(r["usd_micros"])
            buy = r["side"] == "buy"
            out.append(s.ActivityRow(
                id=f"order:{r['id']}", kind="bought" if buy else "sold", title=r["event_title"],
                category=mapping.category(r["category"]), image_url=r["image_url"],
                sub=_sub(r["created_at"], r["market_title"] if r["is_multi"] else None,
                         _shares(int(r["shares_filled"])),
                         f"copied {r['copied_handle']}" if r["copied_handle"] else None),
                amount=-usd if buy else usd, outcome=r["outcome"], event_id=str(r["event_id"]), at=r["created_at"]))
        for r in await db.fetch(
            settled_sql("st.user_id = $1::uuid order by st.created_at desc limit $2"), user_id, limit
        ):
            out.append(s.ActivityRow(
                id=f"settled:{r['id']}", kind="won" if r["won"] else "lost", title=r["event_title"],
                category=mapping.category(r["category"]), image_url=r["image_url"],
                sub=_sub(r["created_at"], r["market_title"] if r["is_multi"] else None, _shares(int(r["shares"]))),
                amount=int(r["payout_micros"]) if r["won"] else -int(r["cost_micros"]),
                outcome=r["outcome"] if r["outcome"] in ("yes", "no") else None,
                event_id=str(r["event_id"]), at=r["created_at"]))
    if money:
        labels = {"apple_pay": "Apple Pay", "card": "Card", "crypto": "Crypto"}
        for r in await db.fetch(
            "select id, method, provider, amount_micros, updated_at from deposits "
            "where user_id = $1::uuid and status = 'done' order by updated_at desc limit $2", user_id, limit,
        ):
            label = labels.get(r["method"], "Deposit")
            if r["provider"] == "demo":  # DEMO_MODE: simulated, no money moved
                label = f"{label} · Demo"
            out.append(s.ActivityRow(id=f"deposit:{r['id']}", kind="added", title=label,
                                     sub=_sub(r["updated_at"]), amount=int(r["amount_micros"]), at=r["updated_at"]))
        for r in await db.fetch(
            "select id, amount_micros, status, tx, created_at from withdrawals "
            "where user_id = $1::uuid and status in ('sent', 'done') order by created_at desc limit $2",
            user_id, limit,
        ):
            demo_w = str(r["tx"] or "").startswith("demo-")  # DEMO_MODE: simulated, nothing was sent
            out.append(s.ActivityRow(id=f"withdrawal:{r['id']}", kind="withdrew",
                                     title="Your wallet · Demo" if demo_w else "Your wallet",
                                     sub=_sub(r["created_at"], "Done" if r["status"] == "done" else "On its way"),
                                     amount=-int(r["amount_micros"]), at=r["created_at"]))
    if money or opened:
        seen_events: set[str] = set()
        for r in await db.fetch(
            """select pm.market_id, pm.creator_fees_micros, pm.created_at, pm.last_accrue_at,
                      m.event_id, e.title as event_title, e.category, e.image_url
               from pm_amm_markets pm join markets m on m.id = pm.market_id join events e on e.id = m.event_id
               where pm.creator_id = $1::uuid and """ + markets.collateral_market_sql("m") + """
               order by pm.created_at desc limit $2""",
            user_id, limit,
        ):
            event_id = str(r["event_id"])
            cat, img = mapping.category(r["category"]), r["image_url"]
            if money and int(r["creator_fees_micros"]) > 0:
                at = r["last_accrue_at"] or r["created_at"]
                out.append(s.ActivityRow(
                    id=f"fees:{r['market_id']}", kind="fees", title=r["event_title"], category=cat, image_url=img,
                    sub=_sub(at, "Creator fees"), amount=int(r["creator_fees_micros"]), event_id=event_id, at=at))
            if opened and event_id not in seen_events:
                seen_events.add(event_id)
                out.append(s.ActivityRow(id=f"opened:{event_id}", kind="opened", title=r["event_title"],
                                         category=cat, image_url=img, sub=_sub(r["created_at"]),
                                         # "Opened · … +$4.20 fees": what the market has earned its creator so far.
                                         amount=int(r["creator_fees_micros"]) or None,
                                         event_id=event_id, at=r["created_at"]))
    out.sort(key=lambda a: a.at, reverse=True)
    return out[:limit]


def explorer_url(signature: str, venue: str, pm_amm_cluster: str) -> str:
    """Solana Explorer link; pm-AMM runs on the configured cluster, every other Solana venue on mainnet."""
    devnet = venue == "pm_amm" and pm_amm_cluster.strip().lower() == "devnet"
    return f"https://explorer.solana.com/tx/{signature}" + ("?cluster=devnet" if devnet else "")


def account_explorer_url(address: str, cluster: str) -> str:
    """The user's wallet on Solana Explorer; devnet when crew markets (pm-AMM) run there (the demo wallet does too)."""
    devnet = cluster.strip().lower() == "devnet"
    return f"https://explorer.solana.com/address/{address}" + ("?cluster=devnet" if devnet else "")


def _action(side: str | None, outcome: str | None) -> str | None:
    if side not in ("buy", "sell") or outcome not in ("yes", "no"):
        return None
    return f"{'Buy' if side == 'buy' else 'Sell'} {outcome.upper()}"


async def advanced(db: Pool, user_id: str, pm_amm_cluster: str = "mainnet") -> s.AdvancedInfo:
    """Settings → Advanced only: the one place technical details may appear."""
    address = await db.fetchval("select address from wallets where user_id = $1::uuid", user_id)
    signer = await db.fetchval(
        """select signer_id from session_grants
           where user_id = $1::uuid and revoked_at is null and expires_at > now()
           order by created_at desc limit 1""", user_id)
    rows = await db.fetch(
        """select o.id, o.venue_id, o.legs, o.created_at, o.side, o.outcome, o.usd_micros,
                  coalesce(e.title, m.title) as title
             from orders o left join markets m on m.id = o.market_id left join events e on e.id = m.event_id
            where o.user_id = $1::uuid order by o.created_at desc limit 20""", user_id)
    result: list[tuple[datetime, s.AdvancedOrder]] = []
    for r in rows:
        legs: list[s.AdvancedLeg] = []
        raw: Any = r["legs"]
        simulated = 0
        for leg in raw if isinstance(raw, list) else []:
            if isinstance(leg, dict):
                sig = leg.get("signature")
                step = str(leg.get("step") or "step")
                if leg.get("paper"):
                    step = "Demo trade (paper, live price, no transaction)"
                    simulated += 1
                elif leg.get("demo"):
                    step = "Demo trade (no transaction)"
                    simulated += 1
                legs.append(s.AdvancedLeg(step=step, signature=str(sig) if sig else None,
                                          explorer_url=explorer_url(str(sig), r["venue_id"], pm_amm_cluster)
                                          if sig else None))
        demo = bool(legs) and simulated == len(legs) and not any(leg.signature for leg in legs)
        result.append((r["created_at"], s.AdvancedOrder(
            id=str(r["id"]), venue=r["venue_id"], legs=legs, title=r["title"],
            action="Open market" if any(leg.step == "create" for leg in legs) else _action(r["side"], r["outcome"]),
            usd=int(r["usd_micros"]), at=r["created_at"], demo=demo)))
    # Settled markets the user held: the settle transaction (Forefi's market authority) and the automatic collect.
    settled = await db.fetch(
        """select st.id, st.created_at, st.redeem_tx, m.venue_id, coalesce(e.title, m.title) as title,
                  pm.resolved_tx
             from settlements st join markets m on m.id = st.market_id join events e on e.id = m.event_id
             left join pm_amm_markets pm on pm.market_id = st.market_id
            where st.user_id = $1::uuid and (st.redeem_tx is not null or pm.resolved_tx is not null)
            order by st.created_at desc limit 10""", user_id)
    seen_sigs: set[str] = set()  # one market settles once, even when the user held both answers
    for r in settled:
        legs = [s.AdvancedLeg(step=step, signature=sig, explorer_url=explorer_url(sig, r["venue_id"], pm_amm_cluster))
                for step, sig in (("resolve", r["resolved_tx"]), ("collect", r["redeem_tx"]))
                if sig and sig not in seen_sigs]
        seen_sigs.update(leg.signature for leg in legs if leg.signature)
        if not legs:
            continue
        result.append((r["created_at"], s.AdvancedOrder(
            id=str(r["id"]), venue=r["venue_id"], legs=legs, title=r["title"],
            action="Settle" if any(leg.step == "resolve" for leg in legs) else "Collect",
            usd=None, at=r["created_at"], demo=False)))
    result.sort(key=lambda x: x[0], reverse=True)
    return s.AdvancedInfo(address=address or "", one_tap_signer_id=signer, orders=[o for _, o in result])
