"""Auto-copy (SPEC §0.9, §10): buy the same side at the live price with the follower's own amount.

Triggered for every new `posts(kind='trade')` row — directly for our own users'
fills, and by `poll_once` for trades the indexer posts for tracked wallets.
Safe to run twice: the order idempotency key is `copy:<postId>:<followerId>`.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from .. import mapping
from ..errors import ApiError

if TYPE_CHECKING:
    from ..context import Ctx

log = logging.getLogger("forefi.copy")

SAME_PCT = 0  # copy_rules.per_trade_micros = 0 means "same share of balance as the trader"
MIN_COPY_MICROS = 1_000_000


class CopyEngine:
    def __init__(self) -> None:
        self.ctx: Ctx | None = None
        self._watermark = datetime.now(UTC)

    def bind(self, ctx: Ctx) -> None:
        self.ctx = ctx

    # ── one post
    async def process_post(self, post_id: str) -> list[str]:
        """Returns the ids of the orders placed for this post."""
        ctx = self._ctx()
        post = await ctx.db.fetchrow(
            """select p.id, p.user_id, p.market_id, p.outcome, p.side, p.usd_micros,
                      m.status as market_status, m.event_id, m.title as market_title,
                      e.title as event_title, e.status as event_status,
                      u.kind as user_kind, u.handle, o.copied_from_user_id
               from posts p
               join markets m on m.id = p.market_id
               join events e on e.id = m.event_id
               join users u on u.id = p.user_id
               left join orders o on o.id = p.order_id
               where p.id = $1::uuid and p.kind = 'trade'""",
            post_id,
        )
        if post is None or post["copied_from_user_id"] is not None:
            return []
        if post["outcome"] not in ("yes", "no") or post["market_status"] != "open" or post["event_status"] != "open":
            return []
        opts = ("r.stop_loss_micros, r.copy_sells" if ctx.caps.copy_opts
                else "0::bigint as stop_loss_micros, false as copy_sells")
        rules = await ctx.db.fetch(
            f"""select r.user_id, r.per_trade_micros, r.per_day_micros, {opts}, fu.handle as follower_handle
                from copy_rules r join users fu on fu.id = r.user_id
                where r.target_id = $1 and r.active and r.user_id <> $1 and fu.kind = 'user'""",
            post["user_id"],
        )
        placed: list[str] = []
        for rule in rules:
            try:
                order_id = await self._copy_one(ctx, post, rule)
            except ApiError as exc:
                log.info("copy skipped for post %s: %s", post_id, exc.code)
                continue
            except Exception:
                log.exception("copy failed for post %s", post_id)
                continue
            if order_id:
                placed.append(order_id)
        return placed

    async def _copy_one(self, ctx: Ctx, post: Any, rule: Any) -> str | None:
        follower, target = str(rule["user_id"]), str(post["user_id"])
        market_id, outcome = str(post["market_id"]), post["outcome"]
        key = f"copy:{post['id']}:{follower}"
        if await ctx.db.fetchval(
            "select 1 from orders where user_id = $1::uuid and idempotency_key = $2", follower, key
        ):
            return None

        side = post["side"] or "buy"
        amount = 0
        if side == "sell":
            if not rule["copy_sells"]:
                return None
            shares = await ctx.db.fetchval(
                "select shares from positions where user_id = $1::uuid and market_id = $2::uuid and outcome = $3",
                follower, market_id, outcome,
            )
            if not shares or int(shares) <= 0:
                return None
            quote = await ctx.executor.quote(user_id=follower, market_id=market_id, outcome=outcome, side="sell",
                                             shares=int(shares))
        else:
            if await self._stop_loss_hit(ctx, follower, target, int(rule["stop_loss_micros"])):
                await ctx.db.execute(
                    "update copy_rules set active = false where user_id = $1::uuid and target_id = $2::uuid",
                    follower, target)
                await ctx.notifier.notify(follower, "copied", f"Auto-copy of {post['handle']} paused",
                                          "It reached the loss limit you set.", {"userId": target, "action": "view"})
                return None
            amount = int(rule["per_trade_micros"])
            if amount == SAME_PCT:
                amount = await self._same_pct_amount(ctx, follower, target, int(post["usd_micros"] or 0))
            if amount < MIN_COPY_MICROS:
                return None
            spent = await ctx.db.fetchval(
                """select coalesce(sum(usd_micros), 0)::bigint from orders
                   where user_id = $1::uuid and copied_from_user_id = $2::uuid and side = 'buy'
                     and created_at > now() - interval '24 hours' and state <> all($3::text[])""",
                follower, target, list(mapping.DEAD_STATES),
            )
            if int(spent) + amount > int(rule["per_day_micros"]):
                return None
            quote = await ctx.executor.quote(user_id=follower, market_id=market_id, outcome=outcome, side="buy",
                                             usd=amount)

        quote_id = quote.get("id") or quote.get("quoteId")
        if not isinstance(quote_id, str):
            return None
        order = await ctx.executor.create_order(user_id=follower, quote_id=quote_id, idempotency_key=key,
                                                copied_from_user_id=target)
        order_id = order.get("id")
        if order.get("state") in mapping.DONE_STATES:
            # Filled right away (1-tap, or a paper trade in DEMO_MODE): tell the follower what was copied.
            what = (f"bought {outcome.upper()} · {mapping.fmt_usd(amount)}" if side == "buy"
                    else f"sold {outcome.upper()}")
            # Kind "order" (title + body), not "copied" — that one reads "<user> copied your trade" for the trader.
            await ctx.notifier.notify(
                follower, "order", f"Copied {post['handle']}: {what}", post["event_title"],
                {"userId": target, "eventId": str(post["event_id"]), "marketId": market_id, "outcome": outcome,
                 "orderId": str(order_id) if order_id else None, "action": "view"})
        if post["user_kind"] == "user":
            await ctx.notifier.notify(
                target, "copied", f"{rule['follower_handle']} copied your trade", post["event_title"],
                {"userId": follower, "eventId": str(post["event_id"]), "marketId": market_id, "outcome": outcome,
                 "action": "view"})
        return str(order_id) if order_id else None

    async def _same_pct_amount(self, ctx: Ctx, follower: str, target: str, trade_usd: int) -> int:
        """Same share of balance: trade ÷ (trader's balance before the trade) × follower's balance."""
        if trade_usd <= 0:
            return 0
        target_left = await ctx.executor.balance(target)
        mine = await ctx.executor.balance(follower)
        return mine * trade_usd // (target_left + trade_usd)

    async def _stop_loss_hit(self, ctx: Ctx, follower: str, target: str, stop_loss: int) -> bool:
        """Loss on everything copied from this trader: open positions at sell price + closed results."""
        if stop_loss <= 0:
            return False
        rows = await ctx.db.fetch(
            """with copied as (
                 select distinct market_id, outcome from orders
                 where user_id = $1::uuid and copied_from_user_id = $2::uuid and side = 'buy')
               select p.shares, p.cost_micros, p.realized_pnl_micros, p.outcome,
                      m.yes_price_micros, m.no_price_micros, m.yes_bid_micros, m.no_bid_micros
               from copied c
               join positions p on p.user_id = $1::uuid and p.market_id = c.market_id and p.outcome = c.outcome
               join markets m on m.id = p.market_id""",
            follower, target,
        )
        pnl = 0
        for r in rows:
            value = mapping.position_value(int(r["shares"]), mapping.sell_price(r, r["outcome"]))
            pnl += value - int(r["cost_micros"]) + int(r["realized_pnl_micros"])
        settled = await ctx.db.fetchval(
            """select coalesce(sum(st.payout_micros - st.cost_micros), 0)::bigint from settlements st
               where st.user_id = $1::uuid and exists (
                 select 1 from orders o where o.user_id = $1::uuid and o.copied_from_user_id = $2::uuid
                   and o.side = 'buy' and o.market_id = st.market_id and o.outcome = st.outcome)""",
            follower, target,
        )
        return -(pnl + int(settled)) >= stop_loss

    # ── background loop
    async def poll_once(self) -> None:
        """Pick up what did not arrive over Redis: tracked-wallet posts and missed fills."""
        from . import orders  # local import: orders uses the engine

        ctx = self._ctx()
        missed = await ctx.db.fetch(
            """select o.id from orders o join users u on u.id = o.user_id
               where o.state = any($1::text[]) and o.shares_filled > 0 and o.quote_id is not null
                 and u.kind = 'user' and o.updated_at > now() - interval '30 minutes'
                 and not exists (select 1 from posts p where p.source_ref = 'order:' || o.id::text)
               order by o.updated_at limit 100""",
            list(mapping.DONE_STATES),
        )
        for r in missed:
            await orders.on_order_update(ctx, str(r["id"]))

        posts = await ctx.db.fetch(
            """select p.id, p.user_id, p.market_id, p.outcome, p.side, p.usd_micros, p.created_at, u.handle,
                      m.event_id, m.title as market_title, e.title as event_title, e.is_multi
               from posts p join users u on u.id = p.user_id
               join markets m on m.id = p.market_id join events e on e.id = m.event_id
               where p.kind = 'trade' and p.order_id is null and p.created_at > $1
               order by p.created_at limit 200""",
            self._watermark,
        )
        for p in posts:
            self._watermark = max(self._watermark, p["created_at"])
            if p["outcome"] in ("yes", "no") and p["usd_micros"] is not None:
                await orders.notify_followers_of_trade(
                    ctx, user_id=str(p["user_id"]), handle=p["handle"], side=p["side"] or "buy",
                    outcome=p["outcome"], usd=int(p["usd_micros"]), event_id=str(p["event_id"]),
                    market_id=str(p["market_id"]), event_title=p["event_title"],
                    answer=p["market_title"] if p["is_multi"] else None)
            await self.process_post(str(p["id"]))

    async def run(self) -> None:
        ctx = self._ctx()
        while True:
            try:
                await self.poll_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("copy engine tick failed")
            await asyncio.sleep(ctx.settings.copy_poll_seconds)

    def _ctx(self) -> Ctx:
        if self.ctx is None:
            raise RuntimeError("CopyEngine is not bound to an app context")
        return self.ctx
