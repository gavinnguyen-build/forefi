"""Events, markets, cards, detail, crew info, comments, search."""

from __future__ import annotations

import base64
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from pydantic import TypeAdapter, ValidationError

from .. import mapping
from .. import schemas as s
from ..context import Ctx
from ..db import Pool
from ..errors import ApiError, invalid, not_found
from ..settings import BASE58_KEY, get_settings
from .crew_data import prices as crew_prices

EVENT_COLS = (
    "e.id, e.venue_id, e.title, e.category, e.image_url, e.rules, e.resolution_source, e.close_time, e.status, "
    "e.is_multi, e.volume_24h_micros, e.volume_micros, e.creator_user_id, e.created_at, e.updated_at, "
    "e.provider, e.round, " + mapping.DEMO_SQL + " as demo"
)
MARKET_COLS = (
    "m.id, m.event_id, m.venue_id, m.title, m.status, m.result, m.close_time, m.yes_price_micros, "
    "m.no_price_micros, m.yes_bid_micros, m.no_bid_micros, m.prev_yes_price_micros, m.volume_micros, "
    "m.liquidity_micros, m.sort_order, m.updated_at, m.created_at, m.meta, m.venue_market_id"
)

SORTS = {
    "volume": "e.volume_24h_micros desc, e.id",
    "trending": "e.volume_24h_micros desc, e.id",
    "closing": "e.close_time asc nulls last, e.id",
    "closing_soon": "e.close_time asc nulls last, e.id",
    "movers": (
        "(select max(abs(mm.yes_price_micros - mm.prev_yes_price_micros)) from markets mm "
        "where mm.event_id = e.id) desc nulls last, e.volume_24h_micros desc, e.id"
    ),
    "new": "e.created_at desc, e.id",
}
SORTS["change"] = SORTS["movers"]
SORTS["newest"] = SORTS["new"]


def visible_sql(viewer: str) -> str:
    """Crew markets can be limited to the creator's crew or to tagged people.

    Crew shows Forefi markets only (docs/DECISIONS.md D4): a pm_amm event must be
    registered here (made through the app, or a featured market) — other apps'
    markets on the same open program are never shown.

    `viewer` is a placeholder such as "$1" (uuid or null) — a code constant.
    Crew markets in another collateral than the current one are hidden too (`collateral_event_sql`).
    """
    return f"""({collateral_event_sql('e')} and (e.venue_id <> 'pm_amm'
      or e.creator_user_id = {viewer}::uuid
      or ((e.creator_user_id is not null
           or exists (select 1 from pm_amm_markets pr join markets mr on mr.id = pr.market_id
                      where mr.event_id = e.id))
          and (not exists (select 1 from pm_amm_markets pv join markets mv on mv.id = pv.market_id
                           where mv.event_id = e.id
                             and coalesce(pv.resolution_detail->>'visibility', 'everyone') <> 'everyone')
               or exists (select 1 from pm_amm_markets pv join markets mv on mv.id = pv.market_id
                          where mv.event_id = e.id
                            and ({viewer}::uuid = any(pv.invited)
                              or (pv.resolution_detail->>'visibility' = 'crew'
                                  and exists (select 1 from follows fv
                                              where fv.follower_id = {viewer}::uuid
                                                and fv.followee_id = pv.creator_id))))))))"""


def _collateral_literal() -> str:
    """The current crew-market collateral mint as a SQL literal (a validated base58 key, never user input)."""
    mint = get_settings().pm_amm_collateral_mint
    if not BASE58_KEY.fullmatch(mint):
        raise RuntimeError("pm-AMM collateral mint is not a base58 key")
    return f"'{mint}'"


def collateral_market_sql(m: str = "m") -> str:
    """A pm_amm market is shown only in the collateral crew markets use now (e.g. devnet mUSDC): markets made on
    an earlier devnet TEST mint (PM_AMM_DEVNET_COLLATERAL_MINT) stay in the DB but leave the app, because their
    money is not part of the balance. Markets with no recorded collateral are kept. `m` is a code constant."""
    return (f"({m}.venue_id <> 'pm_amm' or coalesce({m}.meta->>'collateralMint', {_collateral_literal()})"
            f" = {_collateral_literal()})")


def collateral_event_sql(e: str = "e") -> str:
    """`collateral_market_sql` for an event: none of its pm_amm markets is in another collateral."""
    return (f"not exists (select 1 from markets mcol where mcol.event_id = {e}.id and mcol.venue_id = 'pm_amm' "
            f"and mcol.meta->>'collateralMint' <> {_collateral_literal()})")


def like_escape(q: str) -> str:
    return q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def encode_offset(offset: int) -> str:
    return base64.urlsafe_b64encode(f"o:{offset}".encode()).decode().rstrip("=")


def decode_offset(cursor: str | None) -> int:
    if not cursor:
        return 0
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        if not raw.startswith("o:"):
            raise ValueError
        return max(0, int(raw[2:]))
    except (ValueError, UnicodeDecodeError) as exc:
        raise invalid("That page link is no longer valid.") from exc


@dataclass
class Bundle:
    """An event card plus every market of the event (the card itself carries at most 4)."""

    card: s.EventCard
    markets: dict[str, s.MarketLite] = field(default_factory=dict)
    ordered: list[s.MarketLite] = field(default_factory=list)

    @property
    def leading(self) -> s.MarketLite | None:
        return self.ordered[0] if self.ordered else None


async def build_bundles(db: Pool, events: Sequence[Any], viewer_id: str | None) -> list[Bundle]:
    if not events:
        return []
    event_ids = [e["id"] for e in events]
    market_rows = await db.fetch(
        f"select {MARKET_COLS} from markets m where m.event_id = any($1::uuid[]) order by m.sort_order, m.created_at",
        event_ids,
    )
    by_event: dict[Any, list[Any]] = {}
    for m in market_rows:
        by_event.setdefault(m["event_id"], []).append(m)

    creator_ids = list({e["creator_user_id"] for e in events if e["creator_user_id"] is not None})
    creators: dict[Any, s.UserLite] = {}
    if creator_ids:
        for u in await db.fetch(
            f"select {mapping.user_cols('u')} from users u where u.id = any($1::uuid[])", creator_ids
        ):
            creators[u["id"]] = mapping.user_lite(u)

    bundles: list[Bundle] = []
    leading_ids: list[Any] = []
    for e in events:
        rows = by_event.get(e["id"], [])
        ch = mapping.chances(rows, e["is_multi"])
        # Answers that are already all but decided (≥ 99¢, e.g. passed rungs of a price ladder) go last,
        # so the "leading" answer shown on cards is one that is still in play.
        ranked = (
            sorted(rows, key=lambda m: ((m["yes_price_micros"] or 0) >= 990_000, -ch[str(m["id"])], m["sort_order"]))
            if e["is_multi"] else rows
        )
        lites = [
            mapping.market_lite(m, ch[str(m["id"])],
                                mapping.SERIES_PALETTE[i % len(mapping.SERIES_PALETTE)] if e["is_multi"] else None)
            for i, m in enumerate(ranked)
        ]
        card = s.EventCard(
            id=str(e["id"]),
            title=e["title"],
            category=mapping.category(e["category"]),
            image_url=e["image_url"],
            close_time=e["close_time"],
            status=e["status"],
            is_multi=e["is_multi"],
            crew=e["venue_id"] == mapping.CREW_VENUE,
            creator=creators.get(e["creator_user_id"]),
            markets=lites[:4] if e["is_multi"] else lites[:1],
            answer_count=len(lites),
            volume24h=int(e["volume_24h_micros"]),
            volume=int(e["volume_micros"]),
            source=mapping.event_source(e["provider"], e["venue_id"]),
            round=mapping.round_info(e["round"], rows) if e["round"] is not None else None,
            demo=True if mapping.is_demo(e) else None,
        )
        bundles.append(Bundle(card=card, markets={m.id: m for m in lites}, ordered=lites))
        if lites:
            leading_ids.append(ranked[0]["id"])

    if leading_ids:
        pts = await db.fetch(
            """select market_id, yes_price_micros from (
                 select market_id, ts, yes_price_micros,
                        row_number() over (partition by market_id order by ts desc) as rn
                 from price_points where market_id = any($1::uuid[])) t
               where rn <= 8 order by market_id, ts""",
            leading_ids,
        )
        spark: dict[str, list[int]] = {}
        for p in pts:
            spark.setdefault(str(p["market_id"]), []).append(
                max(0, min(100, mapping.div_round(int(p["yes_price_micros"]), 10_000))))
        for b in bundles:
            if b.leading and len(spark.get(b.leading.id, [])) >= 2:
                b.card.sparkline = spark[b.leading.id]

    if viewer_id:
        friends = await db.fetch(
            f"""select m.event_id, m.title as market_title, p.outcome, {mapping.user_cols('u')}
                from positions p
                join markets m on m.id = p.market_id
                join follows f on f.followee_id = p.user_id and f.follower_id = $2::uuid
                join users u on u.id = p.user_id
                where m.event_id = any($1::uuid[]) and p.shares > 0 and u.positions_public
                order by p.cost_micros desc""",
            event_ids, viewer_id,
        )
        grouped: dict[str, list[Any]] = {}
        for fr in friends:
            grouped.setdefault(str(fr["event_id"]), []).append(fr)
        for b in bundles:
            frows = grouped.get(b.card.id)
            if not frows:
                continue
            people: dict[str, s.UserLite] = {}
            sides: dict[tuple[str, str], set[str]] = {}
            for fr in frows:
                people.setdefault(str(fr["id"]), mapping.user_lite(fr))
                sides.setdefault((fr["market_title"], fr["outcome"]), set()).add(str(fr["id"]))
            (answer, outcome), _ = max(sides.items(), key=lambda kv: len(kv[1]))
            b.card.friends_in = s.FriendsIn(
                count=len(people),
                avatars=list(people.values())[:3],
                outcome=outcome,
                answer=answer if b.card.is_multi else None,
            )
    return bundles


async def list_events(db: Pool, viewer_id: str | None, *, category: str | None, sort: str | None, q: str | None,
                      offset: int, limit: int) -> tuple[list[Any], int]:
    # Quick rounds live in their own section (Feed → Live, Explore → Quick rounds), not in the lists.
    where = ["e.status = 'open'", "e.round is null", visible_sql("$1")]
    args: list[Any] = [viewer_id]
    cat = (category or "trending").lower()
    if cat == "crew":
        where.append("e.venue_id = 'pm_amm'")
    elif cat != "trending":
        if cat not in mapping.CATEGORIES:
            raise invalid("Pick a category from the list.")
        args.append(cat)
        where.append(f"e.category = ${len(args)}")
    if q and q.strip():
        args.append(q.strip())
        fts = f"e.search @@ websearch_to_tsquery('english', ${len(args)})"
        args.append(like_escape(q.strip()))
        where.append(f"({fts} or e.title ilike '%' || ${len(args)} || '%')")
    sort_key = (sort or "volume").lower()
    if sort_key not in SORTS:
        raise invalid("Pick a sort from the list.")
    if sort_key in ("closing", "closing_soon"):
        where.append("e.close_time > now()")
    cond = " and ".join(where)
    total = await db.fetchval(f"select count(*) from events e where {cond}", *args)
    rows = await db.fetch(
        f"select {EVENT_COLS} from events e where {cond} order by {SORTS[sort_key]} "
        f"limit ${len(args) + 1} offset ${len(args) + 2}",
        *args, limit, offset,
    )
    return list(rows), int(total)


async def list_rounds(db: Pool, viewer_id: str | None, *, asset: str | None = None, duration: int | None = None,
                      limit: int = 30) -> list[s.EventCard]:
    """Live Quick rounds (Jupiter Forecast), soonest close first. Only rounds whose UP / DOWN map to our markets."""
    where = ["e.round is not null", "e.status = 'open'", "e.close_time > now()", visible_sql("$1")]
    args: list[Any] = [viewer_id]
    if asset and asset.strip():
        args.append(asset.strip().upper())
        where.append(f"upper(e.round->>'asset') = ${len(args)}")
    if duration is not None:
        args.append(str(duration))
        where.append(f"e.round->>'durationMin' = ${len(args)}")
    args.append(limit)
    rows = await db.fetch(
        f"select {EVENT_COLS} from events e where {' and '.join(where)} "
        f"order by e.close_time asc, e.id limit ${len(args)}",
        *args,
    )
    now = datetime.now(UTC)
    return [b.card for b in await build_bundles(db, rows, viewer_id)
            if b.card.round is not None and b.card.round.closes_at > now]


async def search_events(db: Pool, viewer_id: str | None, q: str, limit: int = 20) -> tuple[list[Any], int]:
    """Full-text first; plain substring match when that finds nothing (typos, partial words)."""
    vis = visible_sql("$1")
    conds = (
        "e.search @@ websearch_to_tsquery('english', $2)",
        "e.title ilike '%' || $2 || '%'",
    )
    for cond, arg in zip(conds, (q, like_escape(q)), strict=True):
        total = await db.fetchval(f"select count(*) from events e where {vis} and {cond}", viewer_id, arg)
        if total:
            rows = await db.fetch(
                f"select {EVENT_COLS} from events e where {vis} and {cond} "
                "order by (e.status = 'open') desc, e.volume_24h_micros desc, e.id limit $3",
                viewer_id, arg, limit,
            )
            return list(rows), int(total)
    return [], 0


async def get_event_row(db: Pool, event_id: str, viewer_id: str | None) -> Any:
    row = await db.fetchrow(
        f"select {EVENT_COLS} from events e where e.id = $2::uuid and {visible_sql('$1')}", viewer_id, event_id)
    if row is None:
        raise not_found("That market")
    return row


# ───────────── crew info ─────────────
_CREW_SQL = f"""
select pm.market_id, pm.creator_id, pm.seed_micros, pm.resolution_mode, pm.resolution_detail, pm.bond_micros,
       pm.proposed_outcome, pm.dispute_deadline, pm.outcome as pm_outcome, pm.creator_fees_micros,
       pm.created_at as pm_created_at,
       m.status as market_status, m.close_time as market_close, m.liquidity_micros, m.event_id,
       e.close_time as event_close,
       (select count(*) from disputes d where d.market_id = pm.market_id and d.status = 'open') as open_disputes,
       {mapping.user_cols('u', 'u_')}
from pm_amm_markets pm
join markets m on m.id = pm.market_id
join events e on e.id = m.event_id
join users u on u.id = pm.creator_id
"""


def _parse_dt(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return dt if dt.tzinfo else dt.replace(tzinfo=UTC)
    return None


def crew_info_from_row(r: Any, viewer_id: str | None, now: datetime | None = None) -> s.CrewInfo:
    now = now or datetime.now(UTC)
    stops = r["market_close"] or r["event_close"] or r["pm_created_at"]
    phase = mapping.crew_phase(
        market_status=r["market_status"], pm_outcome=r["pm_outcome"], proposed=r["proposed_outcome"],
        open_disputes=int(r["open_disputes"]), trading_stops=stops, now=now)
    is_creator = viewer_id is not None and str(r["creator_id"]) == viewer_id
    deadline = r["dispute_deadline"]
    detail = r["resolution_detail"] if isinstance(r["resolution_detail"], dict) else {}
    return s.CrewInfo(
        market_id=str(r["market_id"]),
        creator=mapping.user_lite(r, "u_"),
        pool=int(r["liquidity_micros"]) if r["liquidity_micros"] is not None else int(r["seed_micros"]),
        trading_stops=stops,
        result_by=_parse_dt(detail.get("resultBy")),
        settled_by=mapping.settled_by_label(r["resolution_mode"], detail),
        phase=phase,
        proposed_outcome=r["proposed_outcome"] if phase in ("proposed", "disputed") else None,
        dispute_deadline=deadline if phase in ("proposed", "disputed") else None,
        bond=int(r["bond_micros"]),
        # Data markets (D6) settle themselves: nobody proposes a result, so there is nothing to resolve or dispute.
        can_resolve=is_creator and phase == "awaiting_result" and r["resolution_mode"] != "oracle",
        can_dispute=(viewer_id is not None and not is_creator and phase == "proposed"
                     and deadline is not None and now < deadline),
        settled_by_data=_settled_by_data(detail),
    )


_SETTLED_BY = TypeAdapter(s.CrewSettledBy)


def _settled_by_data(detail: dict[str, Any]) -> Any:
    """The stored data spec (D6) as the API type; None for legacy link markets or a row that doesn't parse."""
    raw = detail.get("settledBy")
    if not isinstance(raw, dict) or raw.get("kind") not in ("price_feed", "weather", "econ", "sports"):
        return None
    try:
        return _SETTLED_BY.validate_python(raw)
    except ValidationError:
        return None


async def crew_row_for_market(db: Pool, market_id: str) -> Any:
    row = await db.fetchrow(_CREW_SQL + " where pm.market_id = $1::uuid", market_id)
    if row is None:
        raise not_found("That market")
    return row


async def crew_info_for_event(db: Pool, event_id: str, viewer_id: str | None) -> s.CrewInfo | None:
    row = await db.fetchrow(
        _CREW_SQL + " where m.event_id = $1::uuid order by m.sort_order, m.created_at limit 1", event_id)
    return crew_info_from_row(row, viewer_id) if row else None


async def made_rows(db: Pool, creator_id: str, viewer_id: str | None) -> list[s.MadeRow]:
    rows = await db.fetch(
        f"""select pm.market_id, pm.outcome as pm_outcome, pm.proposed_outcome, pm.creator_fees_micros,
                   pm.created_at as pm_created_at, {MARKET_COLS},
                   e.title as event_title, e.image_url, e.is_multi, e.close_time as event_close,
                   (select count(*) from disputes d where d.market_id = pm.market_id and d.status = 'open')
                     as open_disputes
            from pm_amm_markets pm
            join markets m on m.id = pm.market_id
            join events e on e.id = m.event_id
            where pm.creator_id = $2::uuid and {visible_sql('$1')}
            order by pm.created_at desc limit 50""",
        viewer_id, creator_id,
    )
    now = datetime.now(UTC)
    out: list[s.MadeRow] = []
    for r in rows:
        stops = r["close_time"] or r["event_close"] or r["pm_created_at"]
        out.append(s.MadeRow(
            event_id=str(r["event_id"]),
            market_id=str(r["market_id"]),
            title=f"{r['event_title']} · {r['title']}" if r["is_multi"] else r["event_title"],
            image_url=r["image_url"],
            chance=mapping.raw_chance(r),
            traded=int(r["volume_micros"]),
            fees_earned=int(r["creator_fees_micros"]),
            phase=mapping.crew_phase(
                market_status=r["status"], pm_outcome=r["pm_outcome"], proposed=r["proposed_outcome"],
                open_disputes=int(r["open_disputes"]), trading_stops=stops, now=now),
            close_time=stops,
        ))
    return out


# ───────────── comments ─────────────
_COMMENT_SQL = f"""
select c.id, c.body, c.created_at, c.user_id, {mapping.user_cols('u', 'u_')},
       st.outcome as stake_outcome, st.cost_micros as stake_usd
from comments c
join users u on u.id = c.user_id
left join lateral (
  select p.outcome, p.cost_micros from positions p join markets m on m.id = p.market_id
  where p.user_id = c.user_id and m.event_id = c.event_id and p.shares > 0
    and (u.positions_public or c.user_id = $2::uuid)
  order by p.cost_micros desc limit 1
) st on true
where c.event_id = $1::uuid
"""


def _comment(r: Any, viewer_id: str | None) -> s.Comment:
    stake = None
    if r["stake_outcome"] is not None:
        stake = s.Stake(outcome=r["stake_outcome"], usd=int(r["stake_usd"]))
    return s.Comment(
        id=str(r["id"]), user=mapping.user_lite(r, "u_"), body=r["body"], stake=stake,
        mine=viewer_id is not None and str(r["user_id"]) == viewer_id, at=r["created_at"])


async def list_comments(db: Pool, event_id: str, viewer_id: str | None, limit: int = 200) -> list[s.Comment]:
    rows = await db.fetch(_COMMENT_SQL + " order by c.created_at desc limit $3", event_id, viewer_id, limit)
    return [_comment(r, viewer_id) for r in rows]


async def add_comment(db: Pool, event_id: str, user_id: str, body: str) -> s.Comment:
    text = body.strip()
    if not 1 <= len(text) <= 500:
        raise invalid("Comments are 1–500 characters.")
    new_id = await db.fetchval(
        "insert into comments (event_id, user_id, body) values ($1::uuid, $2::uuid, $3) returning id",
        event_id, user_id, text,
    )
    row = await db.fetchrow(_COMMENT_SQL + " and c.id = $3::uuid", event_id, user_id, new_id)
    return _comment(row, user_id)


# ───────────── detail ─────────────
async def event_detail(ctx: Ctx, event_id: str, viewer_id: str | None) -> s.EventDetail:
    from . import portfolio  # local import: portfolio imports this module

    db = ctx.db
    e = await get_event_row(db, event_id, viewer_id)
    bundle = (await build_bundles(db, [e], viewer_id))[0]
    card = bundle.card
    card.markets = list(bundle.ordered)  # the detail screen needs every answer, sorted by chance

    sources = 1
    if bundle.leading:
        n = await db.fetchval(
            """select count(*) from market_group_members g
               where g.verdict = 'same' and g.verified_by is not null
                 and g.group_id = (select group_id from market_group_members
                                   where market_id = $1::uuid and verdict = 'same' and verified_by is not null)""",
            bundle.leading.id,
        )
        sources = max(1, int(n or 0))

    comment_count = await db.fetchval("select count(*) from comments where event_id = $1::uuid", event_id)
    top = await list_comments(db, event_id, viewer_id, limit=1)
    watching = False
    positions: list[s.PositionRow] = []
    if viewer_id:
        watching = bool(await db.fetchval(
            "select 1 from watchlist where user_id = $1::uuid and event_id = $2::uuid", viewer_id, event_id))
        positions = await portfolio.open_positions(db, viewer_id, event_id=event_id)
    crew = await crew_info_for_event(db, event_id, viewer_id) if card.crew else None
    return s.EventDetail(
        **dict(card),
        rules=e["rules"],
        resolution_source=e["resolution_source"],
        sources=sources,
        comment_count=int(comment_count),
        top_comment=top[0] if top else None,
        watching=watching,
        crew_info=crew,
        my_positions=positions,
    )


# ───────────── chart ─────────────
_RANGE_DELTA = {"1H": timedelta(hours=1), "1D": timedelta(days=1), "1W": timedelta(days=7), "1M": timedelta(days=30)}


async def _points_from_db(db: Pool, market_id: str, range_: str) -> list[s.ChartPoint]:
    since = datetime.now(UTC) - _RANGE_DELTA[range_] if range_ in _RANGE_DELTA else datetime(1970, 1, 1, tzinfo=UTC)
    rows = await db.fetch(
        """select ts, yes_price_micros from (
             select ts, yes_price_micros from price_points
             where market_id = $1::uuid and ts >= $2 order by ts desc limit 500) t order by ts""",
        market_id, since,
    )
    return [s.ChartPoint(t=int(r["ts"].timestamp() * 1000), c=mapping.div_round(int(r["yes_price_micros"]), 100) / 100)
            for r in rows]


async def event_chart(ctx: Ctx, event_id: str, viewer_id: str | None, range_: s.ChartRange) -> s.Chart:
    e = await get_event_row(ctx.db, event_id, viewer_id)
    bundle = (await build_bundles(ctx.db, [e], viewer_id))[0]
    picked = bundle.ordered[:4] if e["is_multi"] else bundle.ordered[:1]
    series: list[s.ChartSeries] = []
    for i, m in enumerate(picked):
        try:
            raw = await ctx.executor.chart(m.id, range_)
            points = [s.ChartPoint(t=int(p["t"]), c=float(p["c"])) for p in raw if "t" in p and "c" in p]
        except (ApiError, TypeError, ValueError):
            points = await _points_from_db(ctx.db, m.id, range_)  # executor down: show what the index has
        series.append(s.ChartSeries(
            market_id=m.id,
            label=m.title if e["is_multi"] else "Yes",
            color=mapping.SERIES_PALETTE[i % len(mapping.SERIES_PALETTE)],
            points=points,
        ))
    change = 0
    if series and len(series[0].points) >= 2:
        change = round(series[0].points[-1].c - series[0].points[0].c)
    return s.Chart(range=range_, series=series, change_pct=change)


# ───────────── underlying price (crew price markets) ─────────────
UNDERLYING_MAX_POINTS = 500
# Pyth answers "price at t" with an update within 60 s of t (docs/venues/pyth.md): nothing later belongs to the market.
UNDERLYING_READ_WINDOW = timedelta(seconds=60)


def oracle_price_str(price: int, expo: int) -> str:
    """Pyth integer price × 10^expo as an exact decimal string ('5954000000', -8 → '59.54'). No floats."""
    t = format(Decimal(price).scaleb(expo), "f")
    if "." in t:
        t = t.rstrip("0").rstrip(".")
    return "0" if t in ("", "-0") else t


def _downsample(rows: list[Any], cap: int) -> list[Any]:
    if len(rows) <= cap:
        return rows
    step = (len(rows) - 1) / (cap - 1)
    return [rows[round(i * step)] for i in range(cap)]


async def event_underlying(ctx: Ctx, event_id: str, viewer_id: str | None,
                           range_: s.ChartRange) -> s.UnderlyingChart | None:
    """The price a crew price market settles on, as the keepers sampled it (oracle_points); None for other markets."""
    await get_event_row(ctx.db, event_id, viewer_id)  # visibility
    row = await ctx.db.fetchrow(
        """select pm.resolution_detail->'settledBy' as sb, m.close_time
             from pm_amm_markets pm join markets m on m.id = pm.market_id
            where m.event_id = $1::uuid order by m.sort_order, m.created_at limit 1""", event_id)
    if row is None:
        return None
    sb = _settled_by_data({"settledBy": row["sb"]})
    if not isinstance(sb, s.SettledByFeed):
        return None
    feed = crew_prices.find(sb.symbol)
    feed_id = (sb.feed_id or (feed.feed_id if feed else "")).removeprefix("0x").lower()
    at = sb.at or row["close_time"]
    if not feed_id or at is None:
        return None
    since = datetime.now(UTC) - _RANGE_DELTA[range_] if range_ in _RANGE_DELTA else datetime(1970, 1, 1, tzinfo=UTC)
    # Only what led up to the read: the feed keeps being sampled for other markets after this one's time.
    until = at + UNDERLYING_READ_WINDOW
    rows = await ctx.db.fetch(
        """select ts, price, expo from (
             select ts, price, expo from oracle_points where feed_id = $1 and ts >= $2 and ts <= $3
             order by ts desc limit 5000) t order by ts""", feed_id, since, until)
    points = [s.UnderlyingPoint(t=int(r["ts"].timestamp() * 1000), p=oracle_price_str(int(r["price"]), int(r["expo"])))
              for r in _downsample(list(rows), UNDERLYING_MAX_POINTS)]
    return s.UnderlyingChart(symbol=feed.symbol if feed else sb.symbol, name=feed.name if feed else sb.symbol,
                             unit=feed.unit if feed else "$", op=sb.op, level=sb.value, at=at, points=points)
