"""Pure DB-row → client-shape mapping. Integer math only; no I/O."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any, cast, get_args

from . import schemas as s

Row = Mapping[str, Any]

SHARE_UNIT = 1_000_000
MICROS = 1_000_000

AVATAR_PALETTE = ("#5CE1FF", "#FF8CB8", "#14F195", "#B98AFF", "#9FE7FF")
SERIES_PALETTE = ("#14F195", "#B98AFF", "#5CE1FF", "#FF8CB8")

CATEGORIES: frozenset[str] = frozenset(get_args(s.Category))
CREW_VENUE = "pm_amm"
NORMALISE_MIN, NORMALISE_MAX = 670_000, 1_500_000


# ───────────── small helpers ─────────────
def div_round(n: int, d: int) -> int:
    """Integer division rounded half away from zero (no floats)."""
    if d == 0:
        return 0
    q, r = divmod(abs(n), abs(d))
    if 2 * r >= abs(d):
        q += 1
    return q if (n >= 0) == (d > 0) else -q


def cents(price_micros: int) -> int:
    return div_round(price_micros, 10_000)


def fmt_usd(micros: int) -> str:
    """12_500_000 → "$12.50"; 5_000_000 → "$5"."""
    neg = micros < 0
    c = div_round(abs(micros), 10_000)
    whole, frac = divmod(c, 100)
    body = f"{whole:,}" if frac == 0 else f"{whole:,}.{frac:02d}"
    return f"{'-' if neg else ''}${body}"


def usd_decimal(micros: int) -> str:
    """Plain decimal dollars for SDK calls: 25_000_000 → "25", 12_500_000 → "12.5"."""
    whole, frac = divmod(micros, MICROS)
    if frac == 0:
        return str(whole)
    return f"{whole}.{frac:06d}".rstrip("0")


def fmt_shares(shares_micros: int) -> str:
    """43_100_000 → "43"; 500_000 → "0.5"."""
    if shares_micros >= SHARE_UNIT or shares_micros == 0:
        return f"{shares_micros // SHARE_UNIT:,}"
    hundredths = max(1, shares_micros // 10_000)
    return f"0.{hundredths:02d}".rstrip("0")


def category(value: Any) -> s.Category:
    v = str(value or "other").lower()
    return cast(s.Category, v if v in CATEGORIES and v not in ("trending", "crew") else "other")


def avatar_color_for(seed: str) -> str:
    return AVATAR_PALETTE[sum(seed.encode()) % len(AVATAR_PALETTE)]


# ───────────── users ─────────────
def user_cols(alias: str = "u", prefix: str = "") -> str:
    """SQL column list for a UserLite. `alias`/`prefix` are code constants, never user input."""
    sharp = (
        f"({alias}.kind = 'tracked' or exists (select 1 from user_stats us_ where us_.user_id = {alias}.id "
        "and us_.period = 'all' and us_.wins + us_.losses >= 5 "
        "and us_.wins * 100 >= 60 * (us_.wins + us_.losses)))"
    )
    return (
        f"{alias}.id as {prefix}id, {alias}.handle as {prefix}handle, {alias}.avatar_color as {prefix}avatar_color, "
        f"{alias}.avatar_url as {prefix}avatar_url, {alias}.kind as {prefix}kind, {sharp} as {prefix}sharp"
    )


def user_lite(row: Row, prefix: str = "") -> s.UserLite:
    return s.UserLite(
        id=str(row[f"{prefix}id"]),
        handle=row[f"{prefix}handle"],
        avatar_color=row[f"{prefix}avatar_color"],
        avatar_url=row[f"{prefix}avatar_url"],
        tracked=row[f"{prefix}kind"] == "tracked",
        sharp=bool(row[f"{prefix}sharp"]),
    )


# ───────────── markets ─────────────
def raw_chance(m: Row) -> int:
    """Chance of YES 0–100 for one market on its own."""
    if m["status"] == "resolved" and m["result"] in ("yes", "no"):
        return 100 if m["result"] == "yes" else 0
    price = m["yes_price_micros"]
    if price is None:
        price = m["yes_bid_micros"]
    if price is None:
        return 0
    return max(0, min(100, div_round(int(price), 10_000)))


def chances(markets: Sequence[Row], is_multi: bool) -> dict[str, int]:
    """Display chances. Many-answer events are normalised so the answers add up to ~100 (SPEC §11).

    Only when the answers look like one-winner choices (raw prices add up to 67–150¢). Date ladders
    ("by June", "by December") or spread lines are separate Yes/No questions: rescaling those would
    show odds nobody can trade at, so they keep their own numbers.
    """
    out = {str(m["id"]): raw_chance(m) for m in markets}
    if not is_multi or len(markets) < 2:
        return out
    live = [m for m in markets if m["status"] != "resolved" and m["yes_price_micros"] is not None]
    if any(m["status"] == "resolved" and m["result"] == "yes" for m in markets):
        return out  # decided: the winner shows 100, the rest keep their own number
    total = sum(int(m["yes_price_micros"]) for m in live)
    if not NORMALISE_MIN <= total <= NORMALISE_MAX:
        return out
    for m in live:
        out[str(m["id"])] = max(0, min(100, div_round(100 * int(m["yes_price_micros"]), total)))
    return out


def min_usd(meta: Any) -> int | None:
    """`markets.meta.minUsdMicros` (Jupiter: 5 USDC) → micros, else None."""
    raw = meta.get("minUsdMicros") if isinstance(meta, Mapping) else None
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int) or (isinstance(raw, str) and raw.isdigit()):
        v = int(raw)
        return v if v > 0 else None
    return None


def market_lite(m: Row, chance: int, color: str | None = None) -> s.MarketLite:
    yes, prev = m["yes_price_micros"], m["prev_yes_price_micros"]
    meta = m.get("meta")
    return s.MarketLite(
        id=str(m["id"]),
        title=m["title"],
        chance=chance,
        yes_price=yes,
        no_price=m["no_price_micros"],
        change24h=(int(yes) - int(prev)) if yes is not None and prev is not None else 0,
        status=m["status"],
        result=m["result"],
        color=color,
        min_usd=min_usd(meta),
    )


# ───────────── sources & Quick rounds ─────────────
# `events.provider` → the client's MarketSource, and the name people see (CLAUDE.md #10: never internal ids).
PROVIDER_SOURCE: dict[str, s.MarketSource] = {
    "polymarket": "polymarket", "bisonfi": "forecast", "crew": "crew", "world": "world"}
VENUE_SOURCE: dict[str, s.MarketSource] = {"jupiter": "polymarket", "pm_amm": "crew", "world": "world"}
SOURCE_LABEL: dict[str, str] = {"polymarket": "Polymarket", "forecast": "Forecast", "crew": "Crew",
                                "world": "World"}
# SQL for the same mapping, on `events e` (a code constant).
SOURCE_SQL = (
    "coalesce(nullif(e.provider, ''), case e.venue_id when 'pm_amm' then 'crew' when 'world' then 'world' "
    "when 'jupiter' then 'polymarket' end)"
)


# Demo data (World served by the local mock, `events.meta.demo`): tagged in the app, never counted as coverage.
DEMO_SQL = "(coalesce(e.meta->>'demo', '') = 'true')"


def is_demo(row: Any) -> bool:
    """True for an event row selected with `DEMO_SQL as demo` whose event is demo data."""
    try:
        return bool(row["demo"])
    except (KeyError, IndexError):
        return False


def event_source(provider: Any, venue_id: Any) -> s.MarketSource | None:
    if provider:
        return PROVIDER_SOURCE.get(str(provider))
    return VENUE_SOURCE.get(str(venue_id or ""))


def _round_side(raw: Any, by_venue_id: Mapping[str, Row]) -> s.RoundSide | None:
    if not isinstance(raw, Mapping):
        return None
    outcome = raw.get("outcome")
    m = by_venue_id.get(str(raw.get("venueMarketId") or ""))
    if outcome not in ("yes", "no") or m is None:
        return None
    price = m["yes_price_micros"] if outcome == "yes" else m["no_price_micros"]
    return s.RoundSide(market_id=str(m["id"]), outcome=outcome, price=int(price) if price is not None else None)


def round_info(raw: Any, markets: Sequence[Row]) -> s.RoundInfo | None:
    """`events.round` jsonb → RoundInfo, with venue market ids swapped for ours. None when anything is off."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    if not isinstance(raw, Mapping):
        return None
    by_venue_id = {str(m["venue_market_id"]): m for m in markets if m["venue_market_id"] is not None}
    up, down = _round_side(raw.get("up"), by_venue_id), _round_side(raw.get("down"), by_venue_id)
    try:
        duration = int(raw.get("durationMin") or 0)
    except (TypeError, ValueError):
        return None
    asset = str(raw.get("asset") or "").strip()
    opens, closes = _iso(raw.get("opensAt")), _iso(raw.get("closesAt"))
    if up is None or down is None or not asset or duration <= 0 or opens is None or closes is None:
        return None
    return s.RoundInfo(asset=asset, duration_min=duration, opens_at=opens, closes_at=closes, up=up, down=down)


def _iso(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


def sell_price(m: Row, outcome: str) -> int | None:
    """What one share sells for now: the bid, else 100¢ minus the other side's ask, else the ask."""
    bid = m["yes_bid_micros"] if outcome == "yes" else m["no_bid_micros"]
    if bid is not None:
        return int(bid)
    other = m["no_price_micros"] if outcome == "yes" else m["yes_price_micros"]
    if other is not None:
        return max(0, MICROS - int(other))
    own = m["yes_price_micros"] if outcome == "yes" else m["no_price_micros"]
    return int(own) if own is not None else None


def position_value(shares: int, price: int | None) -> int:
    return shares * price // SHARE_UNIT if price is not None else 0


def position_row(r: Row) -> s.PositionRow:
    """`r` = positions ⋈ markets ⋈ events (see services.portfolio.POSITION_SQL)."""
    shares, cost = int(r["shares"]), int(r["cost_micros"])
    price = sell_price(r, r["outcome"])
    value = position_value(shares, price)
    return s.PositionRow(
        market_id=str(r["market_id"]),
        event_id=str(r["event_id"]),
        event_title=r["event_title"],
        market_title=r["market_title"],
        is_multi=r["is_multi"],
        image_url=r["image_url"],
        category=category(r["category"]),
        outcome=r["outcome"],
        shares=shares,
        avg_price=cost * SHARE_UNIT // shares if shares > 0 else 0,
        value=value,
        cost=cost,
        pnl_pct=div_round((value - cost) * 100, cost) if cost > 0 else 0,
        sell_price=price,
    )


def settled_row(r: Row) -> s.SettledRow:
    paid, got = int(r["cost_micros"]), int(r["payout_micros"])
    outcome = r["outcome"]
    result = r["result"] or (outcome if r["won"] else ("no" if outcome == "yes" else "yes"))
    return s.SettledRow(
        id=str(r["id"]),
        market_id=str(r["market_id"]),
        event_id=str(r["event_id"]),
        event_title=r["event_title"],
        market_title=r["market_title"],
        image_url=r["image_url"],
        category=category(r["category"]),
        outcome=outcome,
        result=result,
        won=r["won"],
        shares=int(r["shares"]),
        paid=paid,
        got=got,
        pnl=got - paid,
        roi_pct=div_round((got - paid) * 100, paid) if paid > 0 else 0,
        seen=r["seen_at"] is not None,
        settled_at=r["created_at"],
    )


# ───────────── crew ─────────────
def crew_phase(*, market_status: str, pm_outcome: str | None, proposed: str | None, open_disputes: int,
               trading_stops: datetime | None, now: datetime) -> s.Phase:
    if pm_outcome is not None or market_status == "resolved":
        return "resolved"
    if open_disputes > 0:
        return "disputed"
    if proposed is not None:
        return "proposed"
    if market_status == "closed" or (trading_stops is not None and now >= trading_stops):
        return "awaiting_result"
    return "trading"


def settled_by_label(mode: str, detail: Mapping[str, Any]) -> str:
    sb = detail.get("settledBy") if isinstance(detail.get("settledBy"), Mapping) else None
    if sb and sb.get("kind") == "price_feed":
        return f"{sb.get('symbol', '')} {sb.get('op', '')} {sb.get('value', '')}".strip()
    if sb and sb.get("kind") == "weather":
        place = sb.get("place") if isinstance(sb.get("place"), Mapping) else {}
        return f"Open-Meteo · {place.get('name', '')}".strip(" ·")
    if sb and sb.get("kind") == "econ":
        return f"FRED · {sb.get('seriesId', '')}".strip(" ·")
    if sb and sb.get("kind") == "sports":
        return f"{sb.get('home', '')} v {sb.get('away', '')}"
    if sb and sb.get("kind") == "source" and sb.get("url"):
        url = str(sb["url"])
        host = url.split("//", 1)[-1].split("/", 1)[0]
        return host.removeprefix("www.") or url
    return "Price feed" if mode == "oracle" else "The creator"


# ───────────── orders ─────────────
_STATE: dict[str, s.OrderState] = {
    "QUOTED": "placing",
    "ACCEPTED": "placing",
    "PLACING": "placing",
    "NEEDS_SIGNATURE": "needs_signature",
    "FILLED": "filled",
    "RECONCILED": "filled",
    "PARTIAL": "partial",
    "FAILED": "failed",
    "REFUNDING": "failed",
    "REFUNDED": "refunded",
}
PENDING_STATES = ("ACCEPTED", "NEEDS_SIGNATURE", "PLACING")
DONE_STATES = ("FILLED", "PARTIAL", "RECONCILED")
DEAD_STATES = ("FAILED", "REFUNDING", "REFUNDED")

GENERIC_ORDER_ERROR = "That didn't go through. Your money is back in your balance."


def order_state(db_state: str) -> s.OrderState:
    return _STATE.get(db_state, "placing")


def order_error(raw: Any) -> s.ApiErrorBody | None:
    """`orders.error` is text: an ApiErrorBody as JSON when the executor knows the cause, else free text.

    Free text may name internals, so it is never forwarded to the main UI.
    """
    if raw is None or raw == "":
        return None
    body: Any = raw
    if isinstance(raw, str):
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
    if isinstance(body, dict) and isinstance(body.get("code"), str):
        from .errors import STATUS_BY_CODE

        if body["code"] in STATUS_BY_CODE:
            try:
                return s.ApiErrorBody.model_validate({**body, "message": str(body.get("message") or "")
                                                      or GENERIC_ORDER_ERROR})
            except ValueError:
                pass
    return s.ApiErrorBody(code="unavailable", message=GENERIC_ORDER_ERROR)


def order_steps(*, side: str, state: s.OrderState, usd: int, shares_est: int, shares_filled: int,
                usd_filled: int, avg_price: int | None) -> list[s.Step]:
    """The three steps of screen 13."""
    price = avg_price
    if price is None and shares_est > 0:
        price = usd * SHARE_UNIT // shares_est
    first = "Best price found" + (f" · {cents(price)}¢" if price is not None else "")
    done = state in ("filled", "partial")
    running = state in ("placing", "needs_signature")
    if side == "sell":
        proceeds = usd_filled if done and usd_filled > 0 else usd
        second, third = "Selling your shares", f"{fmt_usd(proceeds)} added to your balance"
    else:
        shares = shares_filled if done and shares_filled > 0 else shares_est
        n = fmt_shares(shares)
        second, third = "Placing your bet", f"{n} {'share' if n == '1' else 'shares'} in your portfolio"
    return [
        s.Step(label=first, state="done"),
        s.Step(label=second, state="done" if done else "active" if running else "todo"),
        s.Step(label=third, state="done" if done else "todo"),
    ]


def order(r: Row, to_sign: Any = None) -> s.Order:
    """`r` = orders ⋈ markets ⋈ events ⟕ users (see services.orders.ORDER_SQL)."""
    state = order_state(r["state"])
    usd, est, filled = int(r["usd_micros"]), int(r["shares_est"]), int(r["shares_filled"])
    avg = int(r["avg_price_micros"]) if r["avg_price_micros"] is not None else None
    signs: list[s.ToSign] | None = None
    if state == "needs_signature" and isinstance(to_sign, list):
        signs = [s.ToSign(base64=str(t["base64"]), label=str(t.get("label") or "Confirm")) for t in to_sign
                 if isinstance(t, Mapping) and t.get("base64")]
    return s.Order(
        id=str(r["id"]),
        market_id=str(r["market_id"]),
        event_id=str(r["event_id"]),
        event_title=r["event_title"],
        market_title=r["market_title"],
        image_url=r["image_url"],
        category=category(r["category"]),
        outcome=r["outcome"],
        side=r["side"],
        usd=usd,
        shares_est=est,
        shares_filled=filled,
        avg_price=avg,
        state=state,
        steps=order_steps(side=r["side"], state=state, usd=usd, shares_est=est, shares_filled=filled,
                          usd_filled=int(r["usd_filled_micros"]), avg_price=avg),
        to_sign=signs,
        error=order_error(r["error"]) if state in ("failed", "refunded") else None,
        copied_from=user_lite(r, "cu_") if r["cu_id"] is not None else None,
        created_at=r["created_at"],
    )


def quote_from_executor(d: Mapping[str, Any]) -> s.Quote:
    """Executor returns the `quotes` row in camelCase plus payout/profit/etaSeconds/breakdown."""

    def pick(*keys: str) -> Any:
        for k in keys:
            if d.get(k) is not None:
                return d[k]
        return None

    return s.Quote(
        quote_id=str(pick("id", "quoteId")),
        market_id=str(d["marketId"]),
        outcome=d["outcome"],
        side=d["side"],
        usd=pick("usdMicros", "usd"),
        shares=d["shares"],
        avg_price=pick("avgPriceMicros", "avgPrice"),
        payout=pick("payout") if pick("payout") is not None else 0,
        profit=pick("profit"),
        expires_at=d["expiresAt"],
        eta_seconds=int(pick("etaSeconds") or 0),
        breakdown=[s.BreakdownLine(label=str(b["label"]), amount=b["amount"]) for b in (d.get("breakdown") or [])],
        demo=True if d.get("demo") is True else None,
    )


# ───────────── notifications ─────────────
_NOTIFICATION_KINDS: frozenset[str] = frozenset(get_args(s.NotificationKind))


def notification(r: Row, user: s.UserLite | None = None) -> s.Notification:
    data: Mapping[str, Any] = r["data"] if isinstance(r["data"], Mapping) else {}
    kind = r["kind"] if r["kind"] in _NOTIFICATION_KINDS else ("challenge" if r["kind"] == "market" else "order")

    def opt(key: str) -> Any:
        v = data.get(key)
        return v if v not in (None, "") else None

    def money(key: str) -> int | None:
        v = opt(key)
        try:
            return int(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    return s.Notification(
        id=str(r["id"]),
        kind=cast(s.NotificationKind, kind),
        user=user,
        title=r["title"],
        body=r["body"],
        delta=money("delta"),
        outcome=opt("outcome") if opt("outcome") in ("yes", "no") else None,
        usd=money("usd"),
        action=opt("action") if opt("action") in ("copy", "view") else None,
        event_id=opt("eventId"),
        market_id=opt("marketId"),
        settlement_id=opt("settlementId"),
        order_id=opt("orderId"),
        read=r["read_at"] is not None,
        at=r["created_at"],
    )
