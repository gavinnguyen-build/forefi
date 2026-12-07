"""Feed tabs, sharps, leaderboard, profile, copy rules."""

from __future__ import annotations

import base64
from datetime import datetime
from typing import Any, Literal

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..db import Pool
from ..errors import invalid, not_found
from . import crew, markets, portfolio
from .copy_engine import SAME_PCT

PAGE = 20
_SHARP_U = (
    "(u.kind = 'tracked' or exists (select 1 from user_stats ss where ss.user_id = u.id and ss.period = 'all' "
    "and ss.wins + ss.losses >= 5 and ss.wins * 100 >= 60 * (ss.wins + ss.losses)))"
)

_POST_SQL = f"""
select p.id, p.kind, p.user_id, p.market_id, p.outcome, p.side, p.usd_micros, p.price_micros, p.created_at,
       m.event_id, {mapping.user_cols('u', 'u_')},
       (select count(*) from comments c where c.post_id = p.id) as n_comments
from posts p
join users u on u.id = p.user_id
join markets m on m.id = p.market_id
join events e on e.id = m.event_id
where p.kind in ('trade', 'market_created') and {markets.visible_sql('$1')}
"""


def _encode_cursor(at: datetime, post_id: Any) -> str:
    return base64.urlsafe_b64encode(f"{at.isoformat()}|{post_id}".encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> tuple[datetime, str]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        ts, _, pid = raw.partition("|")
        if not pid:
            raise ValueError
        return datetime.fromisoformat(ts), pid
    except (ValueError, UnicodeDecodeError) as exc:
        raise invalid("That page link is no longer valid.") from exc


async def _post_rows(db: Pool, viewer_id: str, where: str, cursor: str | None, limit: int,
                     exclude: list[Any] | None = None) -> list[Any]:
    args: list[Any] = [viewer_id]
    sql = _POST_SQL + f" and {where}"
    if cursor:
        ts, pid = _decode_cursor(cursor)
        args += [ts, pid]
        sql += " and (p.created_at, p.id) < ($2, $3::uuid)"
    if exclude:
        args.append(exclude)
        sql += f" and p.id <> all(${len(args)}::uuid[])"
    args.append(limit)
    sql += f" order by p.created_at desc, p.id desc limit ${len(args)}"
    return list(await db.fetch(sql, *args))


async def _post_items(db: Pool, rows: list[Any], viewer_id: str) -> list[s.FeedItem]:
    if not rows:
        return []
    event_ids = list({r["event_id"] for r in rows})
    events = await db.fetch(
        f"select {markets.EVENT_COLS} from events e where e.id = any($1::uuid[])", event_ids)
    bundles = {b.card.id: b for b in await markets.build_bundles(db, events, viewer_id)}
    items: list[s.FeedItem] = []
    for r in rows:
        bundle = bundles.get(str(r["event_id"]))
        market = bundle.markets.get(str(r["market_id"])) if bundle else None
        if bundle is None or market is None:
            continue
        user = mapping.user_lite(r, "u_")
        if r["kind"] == "market_created":
            items.append(s.FeedCreated(id=str(r["id"]), user=user, event=bundle.card, market=market,
                                       at=r["created_at"]))
        elif r["outcome"] in ("yes", "no") and r["usd_micros"] is not None and r["price_micros"] is not None:
            items.append(s.FeedTrade(
                id=str(r["id"]), user=user, outcome=r["outcome"],
                side=r["side"] if r["side"] in ("buy", "sell") else "buy",
                usd=int(r["usd_micros"]), price=int(r["price_micros"]), event=bundle.card, market=market,
                comments=int(r["n_comments"]), at=r["created_at"]))
    return items


async def _hot_items(db: Pool, viewer_id: str, limit: int = 5) -> list[s.FeedItem]:
    """System cards: the biggest 24h movers (computed, not stored)."""
    rows = await db.fetch(
        f"""select m.id as market_id, m.event_id, m.updated_at
            from markets m join events e on e.id = m.event_id
            where m.status = 'open' and e.status = 'open' and e.round is null and m.yes_price_micros is not null
              and m.prev_yes_price_micros is not null and m.yes_price_micros <> m.prev_yes_price_micros
              and {markets.visible_sql('$1')}
            order by abs(m.yes_price_micros - m.prev_yes_price_micros) desc, e.volume_24h_micros desc
            limit 30""",
        viewer_id,
    )
    picked: dict[Any, Any] = {}
    for r in rows:
        picked.setdefault(r["event_id"], r)
        if len(picked) >= limit:
            break
    if not picked:
        return []
    events = await db.fetch(
        f"select {markets.EVENT_COLS} from events e where e.id = any($1::uuid[])", list(picked))
    bundles = {b.card.id: b for b in await markets.build_bundles(db, events, viewer_id)}
    items: list[s.FeedItem] = []
    for event_id, r in picked.items():
        bundle = bundles.get(str(event_id))
        market = bundle.markets.get(str(r["market_id"])) if bundle else None
        if bundle and market:
            items.append(s.FeedHot(id=f"hot:{r['market_id']}", event=bundle.card, market=market, at=r["updated_at"]))
    return items


async def _live_items(db: Pool, viewer_id: str) -> list[s.FeedItem]:
    """Quick rounds first (soonest close), then the other markets that close within a day."""
    items: list[s.FeedItem] = [
        s.FeedRound(id=f"round:{card.id}", event=card, at=card.round.opens_at)
        for card in await markets.list_rounds(db, viewer_id) if card.round is not None
    ]
    events = await db.fetch(
        f"""select {markets.EVENT_COLS} from events e
            where e.status = 'open' and e.round is null
              and e.close_time > now() and e.close_time <= now() + interval '24 hours'
              and {markets.visible_sql('$1')}
            order by e.volume_24h_micros desc, e.id limit 30""",
        viewer_id,
    )
    for b in await markets.build_bundles(db, events, viewer_id):
        if b.leading and b.card.close_time:
            items.append(s.FeedHot(id=f"live:{b.card.id}", event=b.card, market=b.leading, at=b.card.close_time))
    return items


async def feed(ctx: Ctx, viewer_id: str, tab: Literal["following", "foryou", "live"],
               cursor: str | None) -> s.FeedPage:
    db = ctx.db
    if tab == "live":
        return s.FeedPage(items=await _live_items(db, viewer_id))
    if tab == "following":
        where = "p.user_id in (select followee_id from follows where follower_id = $1::uuid)"
        rows = await _post_rows(db, viewer_id, where, cursor, PAGE + 1)
        more = len(rows) > PAGE
        rows = rows[:PAGE]
        nxt = _encode_cursor(rows[-1]["created_at"], rows[-1]["id"]) if more and rows else None
        return s.FeedPage(items=await _post_items(db, rows, viewer_id), next=nxt)

    # For you: sharps / tracked wallets, new crew markets, and hot cards.
    where = f"p.user_id <> $1::uuid and (p.kind = 'market_created' or {_SHARP_U})"
    rows = await _post_rows(db, viewer_id, where, cursor, PAGE + 1)
    more = len(rows) > PAGE
    rows = rows[:PAGE]
    nxt = _encode_cursor(rows[-1]["created_at"], rows[-1]["id"]) if more and rows else None
    if not cursor and len(rows) < PAGE:
        # Early days: not enough sharps yet — top the first page up with other recent trades.
        rows += await _post_rows(db, viewer_id, "p.user_id <> $1::uuid", None, PAGE - len(rows),
                                 exclude=[r["id"] for r in rows])
    items = await _post_items(db, rows, viewer_id)
    if cursor:
        return s.FeedPage(items=items, next=nxt)
    hot = await _hot_items(db, viewer_id)
    mixed: list[s.FeedItem] = []
    for i, item in enumerate(items):
        mixed.append(item)
        if (i + 1) % 3 == 0 and hot:
            mixed.append(hot.pop(0))
    if hot and len(items) < 3:  # short feed: show the movers too
        mixed.extend(hot)
    return s.FeedPage(items=mixed, next=nxt)


# ───────────── sharps / people ─────────────
_TOPIC_LABEL = {"economy": "Macro", "crypto": "Crypto", "sports": "Sports", "politics": "Politics",
                "culture": "Culture", "weather": "Weather", "local": "Local", "crew": "Crew"}


MIN_SETTLED_FOR_RATE = 10  # below this a win rate says nothing: the app shows "New"


def win_rate(wins: int, losses: int) -> int | None:
    total = wins + losses
    return mapping.div_round(wins * 100, total) if total >= MIN_SETTLED_FOR_RATE else None


def blurb(kind: str, top_category: str | None, wins: int, losses: int) -> str:
    pct = win_rate(wins, losses)
    rate = f"{pct}% wins" if pct is not None else "New"
    if kind == "tracked":
        return f"Tracked wallet · {rate}"
    return f"{_TOPIC_LABEL.get((top_category or '').lower(), 'All-round')} · {rate}"


def _sharp(r: Any) -> s.SharpPick:
    return s.SharpPick(**dict(mapping.user_lite(r)),
                       blurb=blurb(r["kind"], r["top_category"], int(r["wins"] or 0), int(r["losses"] or 0)),
                       following=bool(r["is_following"]))


_PEOPLE_SQL = f"""
select {mapping.user_cols('u')}, st.wins, st.losses, st.top_category, st.pnl_micros,
       exists (select 1 from follows f where f.follower_id = $1::uuid and f.followee_id = u.id) as is_following
from users u left join user_stats st on st.user_id = u.id and st.period = 'all'
"""


async def sharps(db: Pool, viewer_id: str, limit: int = 20) -> list[s.SharpPick]:
    rows = await db.fetch(
        _PEOPLE_SQL + """ where st.user_id is not null and st.wins + st.losses > 0 and u.id <> $1::uuid
                         order by st.pnl_micros desc, st.wins desc, u.id limit $2""",
        viewer_id, limit,
    )
    return [_sharp(r) for r in rows]


async def search_people(db: Pool, viewer_id: str | None, q: str, limit: int = 10) -> list[s.SharpPick]:
    rows = await db.fetch(
        _PEOPLE_SQL + """ where u.handle ilike '%' || $2 || '%'
                         order by (u.handle = $3) desc, st.pnl_micros desc nulls last, u.handle limit $4""",
        viewer_id, markets.like_escape(q.lstrip("@")), q.lstrip("@").lower(), limit,
    )
    return [_sharp(r) for r in rows]


# ───────────── follow ─────────────
async def follow(db: Pool, viewer_id: str, target_id: str) -> None:
    if target_id == viewer_id:
        raise invalid("You can't follow yourself.")
    done = await db.fetchval(
        """insert into follows (follower_id, followee_id)
           select $1::uuid, u.id from users u where u.id = $2::uuid
           on conflict do nothing returning 1""",
        viewer_id, target_id,
    )
    if done is None and not await db.fetchval("select 1 from users where id = $1::uuid", target_id):
        raise not_found("That person")


async def unfollow(db: Pool, viewer_id: str, target_id: str) -> None:
    await db.execute("delete from follows where follower_id = $1::uuid and followee_id = $2::uuid",
                     viewer_id, target_id)


# ───────────── copy rules ─────────────
def _copy_rule(r: Any) -> s.CopyRule:
    per_trade = int(r["per_trade_micros"])
    return s.CopyRule(
        target_id=str(r["target_id"]),
        per_trade="same_pct" if per_trade == SAME_PCT else per_trade,
        per_day=int(r["per_day_micros"]),
        stop_loss=int(r.get("stop_loss_micros", 0) or 0),
        copy_sells=bool(r.get("copy_sells", False)),
        active=r["active"],
    )


async def get_copy_rule(db: Pool, viewer_id: str, target_id: str) -> s.CopyRule | None:
    row = await db.fetchrow(
        "select * from copy_rules where user_id = $1::uuid and target_id = $2::uuid", viewer_id, target_id)
    return _copy_rule(row) if row else None


async def put_copy_rule(ctx: Ctx, viewer_id: str, target_id: str, rule: s.CopyRule) -> s.CopyRule:
    if target_id == viewer_id:
        raise invalid("You can't copy yourself.")
    if not await ctx.db.fetchval("select 1 from users where id = $1::uuid", target_id):
        raise not_found("That person")
    per_trade = SAME_PCT if rule.per_trade == "same_pct" else int(rule.per_trade)
    if rule.per_trade != "same_pct" and per_trade < 1_000_000:
        raise invalid("Copy at least $1 per trade.")
    if rule.per_day < max(per_trade, 1_000_000):
        raise invalid("The daily limit can't be lower than one trade.")
    if rule.stop_loss < 0:
        raise invalid("The loss limit can't be negative.")
    await ctx.db.execute(
        """insert into copy_rules (user_id, target_id, per_trade_micros, per_day_micros, active)
           values ($1::uuid, $2::uuid, $3, $4, $5)
           on conflict (user_id, target_id) do update
             set per_trade_micros = excluded.per_trade_micros, per_day_micros = excluded.per_day_micros,
                 active = excluded.active""",
        viewer_id, target_id, per_trade, rule.per_day, rule.active,
    )
    if ctx.caps.copy_opts:
        await ctx.db.execute(
            "update copy_rules set stop_loss_micros = $3, copy_sells = $4 "
            "where user_id = $1::uuid and target_id = $2::uuid",
            viewer_id, target_id, rule.stop_loss, rule.copy_sells,
        )
    saved = await get_copy_rule(ctx.db, viewer_id, target_id)
    assert saved is not None
    return saved


async def delete_copy_rule(db: Pool, viewer_id: str, target_id: str) -> None:
    await db.execute("delete from copy_rules where user_id = $1::uuid and target_id = $2::uuid", viewer_id, target_id)


# ───────────── leaderboard ─────────────
Period = Literal["day", "week", "season"]


async def _rank(db: Pool, period: str, user_id: str) -> tuple[int, int] | None:
    row = await db.fetchrow(
        """select st.pnl_micros,
                  (select count(*) + 1 from user_stats o
                   where o.period = $1 and (o.pnl_micros > st.pnl_micros
                     or (o.pnl_micros = st.pnl_micros and o.user_id < st.user_id))) as rk
           from user_stats st where st.period = $1 and st.user_id = $2::uuid""",
        period, user_id,
    )
    return (int(row["rk"]), int(row["pnl_micros"])) if row else None


async def leaderboard(db: Pool, viewer_id: str, period: Period) -> s.Leaderboard:
    rows = await db.fetch(
        f"""select {mapping.user_cols('u')}, st.pnl_micros,
                   row_number() over (order by st.pnl_micros desc, st.user_id) as rk
            from user_stats st join users u on u.id = st.user_id
            where st.period = $1 order by rk limit 50""",
        period,
    )
    top = [s.LeaderRow(rank=int(r["rk"]), user=mapping.user_lite(r), pnl=int(r["pnl_micros"]),
                       is_me=str(r["id"]) == viewer_id) for r in rows]
    me: s.LeaderRow | None = None
    mine = await _rank(db, period, viewer_id)
    if mine is not None:
        urow = await db.fetchrow(f"select {mapping.user_cols('u')} from users u where u.id = $1::uuid", viewer_id)
        me = s.LeaderRow(rank=mine[0], user=mapping.user_lite(urow), pnl=mine[1], is_me=True)
    return s.Leaderboard(period=period, top=top, me=me)


# ───────────── profile ─────────────
async def _copying(db: Pool, user_id: str) -> list[s.UserLite]:
    rows = await db.fetch(
        f"""select {mapping.user_cols('u')} from copy_rules r join users u on u.id = r.target_id
            where r.user_id = $1::uuid and r.active order by r.created_at desc""",
        user_id,
    )
    return [mapping.user_lite(r) for r in rows]


async def profile(ctx: Ctx, viewer_id: str, id_or_handle: str) -> s.Profile:
    from . import users

    db = ctx.db
    user_id = await users.resolve_user_id(db, id_or_handle)
    row = await db.fetchrow(
        f"""select {mapping.user_cols('u')}, u.positions_public,
                   (select count(*) from follows f where f.followee_id = u.id) as followers,
                   (select count(*) from follows f where f.follower_id = u.id) as following,
                   exists (select 1 from follows f where f.follower_id = $2::uuid and f.followee_id = u.id)
                     as is_following,
                   (select pnl_micros from user_stats st where st.user_id = u.id and st.period = 'season') as pnl,
                   (select wins from user_stats st where st.user_id = u.id and st.period = 'all') as wins,
                   (select losses from user_stats st where st.user_id = u.id and st.period = 'all') as losses,
                   (select count(*) filter (where se.won) from settlements se where se.user_id = u.id) as s_wins,
                   (select count(*) filter (where not se.won) from settlements se where se.user_id = u.id)
                     as s_losses
            from users u where u.id = $1::uuid""",
        user_id, viewer_id,
    )
    is_me = user_id == viewer_id
    visible = is_me or row["positions_public"]
    # user_stats (indexer) when it has the person, else their own settled bets here.
    if row["wins"] is not None or row["losses"] is not None:
        wins, losses = int(row["wins"] or 0), int(row["losses"] or 0)
    else:
        wins, losses = int(row["s_wins"] or 0), int(row["s_losses"] or 0)
    rank = await _rank(db, "season", user_id)
    return s.Profile(
        **dict(mapping.user_lite(row)),
        pnl30d=int(row["pnl"] or 0),
        win_rate_pct=win_rate(wins, losses),
        settled_count=wins + losses,
        followers=row["followers"],
        following=row["following"],
        is_following=row["is_following"],
        is_me=is_me,
        rank=rank[0] if rank else None,
        auto_copy=None if is_me else await get_copy_rule(db, viewer_id, user_id),
        positions=await portfolio.open_positions(db, user_id) if visible else None,
        made=await markets.made_rows(db, user_id, viewer_id),
        creator_earnings=await crew.creator_earnings(db, user_id),
        creator_available=await crew.creator_available(db, user_id) if is_me else None,
        activity=await portfolio.activity(db, user_id, trades=visible, money=False, opened=True, limit=30),
        copying=await _copying(db, user_id) if is_me else None,
    )
