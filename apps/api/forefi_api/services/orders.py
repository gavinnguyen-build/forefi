"""Orders as the client sees them, and what happens when one fills (feed post, follower pings)."""

from __future__ import annotations

import logging
from typing import Any

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..db import Pool
from ..errors import ApiError, not_found

log = logging.getLogger("forefi.orders")

ORDER_SQL = f"""
select o.id, o.user_id, o.market_id, o.outcome, o.side, o.usd_micros, o.shares_est, o.shares_filled,
       o.usd_filled_micros, o.avg_price_micros, o.state, o.error, o.copied_from_user_id, o.created_at,
       o.quote_id, m.title as market_title, m.event_id, e.title as event_title, e.image_url, e.category,
       {mapping.user_cols('cu', 'cu_')}
from orders o
join markets m on m.id = o.market_id
join events e on e.id = m.event_id
left join users cu on cu.id = o.copied_from_user_id
"""


async def fetch_row(db: Pool, order_id: str, user_id: str | None = None) -> Any:
    if user_id is None:
        return await db.fetchrow(ORDER_SQL + " where o.id = $1::uuid", order_id)
    return await db.fetchrow(ORDER_SQL + " where o.id = $1::uuid and o.user_id = $2::uuid", order_id, user_id)


async def get(db: Pool, order_id: str, user_id: str, to_sign: Any = None) -> s.Order:
    row = await fetch_row(db, order_id, user_id)
    if row is None:
        raise not_found("That bet")
    return mapping.order(row, to_sign)


async def from_executor(db: Pool, body: dict[str, Any], user_id: str) -> s.Order:
    """The executor writes the row before it answers; read it back and add `toSign` from the reply."""
    order_id = body.get("id")
    if not isinstance(order_id, str):
        raise ApiError("unavailable", "We're having trouble right now. Try again in a moment.")
    return await get(db, order_id, user_id, body.get("toSign"))


async def pending(db: Pool, user_id: str) -> list[s.Order]:
    rows = await db.fetch(
        ORDER_SQL + " where o.user_id = $1::uuid and o.state = any($2::text[]) order by o.created_at desc limit 50",
        user_id, list(mapping.PENDING_STATES),
    )
    return [mapping.order(r) for r in rows]


async def on_order_update(ctx: Ctx, order_id: str) -> str | None:
    """A real user's order filled → one `posts(kind='trade')` row (deduped on the order id),
    a ping to followers, and a run of the auto-copy engine. Returns the new post id, if any."""
    row = await ctx.db.fetchrow(
        """select o.id, o.user_id, o.market_id, o.outcome, o.side, o.usd_micros, o.usd_filled_micros,
                  o.shares_filled, o.avg_price_micros, o.state, o.copied_from_user_id, o.quote_id,
                  u.kind as user_kind, u.handle, m.event_id, m.title as market_title,
                  e.title as event_title, e.is_multi
           from orders o join users u on u.id = o.user_id
           join markets m on m.id = o.market_id join events e on e.id = m.event_id
           where o.id = $1::uuid""",
        order_id,
    )
    if row is None or row["state"] not in mapping.DONE_STATES:
        return None
    # Tracked wallets are posted by the indexer; liquidity adds have no quote and are not bets.
    if row["user_kind"] != "user" or int(row["shares_filled"]) <= 0 or row["quote_id"] is None:
        return None
    usd = int(row["usd_filled_micros"]) or int(row["usd_micros"])
    price = row["avg_price_micros"]
    if price is None:
        price = usd * mapping.SHARE_UNIT // int(row["shares_filled"])
    post_id = await ctx.db.fetchval(
        """insert into posts (user_id, kind, market_id, order_id, outcome, side, usd_micros, price_micros, source_ref)
           values ($1, 'trade', $2, $3, $4, $5, $6, $7, $8)
           on conflict (source_ref) do nothing returning id""",
        row["user_id"], row["market_id"], row["id"], row["outcome"], row["side"], usd, int(price),
        f"order:{row['id']}",
    )
    if post_id is None:
        return None
    post_id = str(post_id)
    if row["copied_from_user_id"] is None:  # copies don't fan out again (no A↔B ping-pong)
        await notify_followers_of_trade(ctx, user_id=str(row["user_id"]), handle=row["handle"], side=row["side"],
                                        outcome=row["outcome"], usd=usd, event_id=str(row["event_id"]),
                                        market_id=str(row["market_id"]), event_title=row["event_title"],
                                        answer=row["market_title"] if row["is_multi"] else None)
        try:
            await ctx.copy_engine.process_post(post_id)
        except Exception:
            log.exception("auto-copy failed for post %s", post_id)
    return post_id


async def notify_followers_of_trade(ctx: Ctx, *, user_id: str, handle: str, side: str, outcome: str, usd: int,
                                    event_id: str, market_id: str, event_title: str, answer: str | None) -> None:
    followers = await ctx.db.fetch("select follower_id from follows where followee_id = $1::uuid", user_id)
    if not followers:
        return
    verb = "bought" if side == "buy" else "sold"
    title = f"{handle} {verb} {outcome.upper()} · {mapping.fmt_usd(usd)}"
    body = f"{event_title} · {answer}" if answer else event_title
    await ctx.notifier.notify_many(
        [str(f["follower_id"]) for f in followers], "follow_trade", title, body,
        {"userId": user_id, "eventId": event_id, "marketId": market_id, "outcome": outcome, "usd": str(usd),
         "action": "copy" if side == "buy" else "view"},
    )
