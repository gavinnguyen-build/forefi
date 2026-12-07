"""Pydantic mirrors of `packages/shared-types/src/api.ts` (camelCase JSON).

Money / shares / prices are Python `int` base units in memory and decimal
STRINGS on the wire — never floats (CLAUDE.md #5).

Null handling follows the TypeScript types: a field declared `x?: T` is left out
when empty; a field declared `x: T | null` is always present (see `KEEP_NULL`).
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated, Any, ClassVar, Literal

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    PlainSerializer,
    SerializerFunctionWrapHandler,
    model_serializer,
)
from pydantic.alias_generators import to_camel

_INT_RE = re.compile(r"-?\d{1,30}")


def _money_in(v: Any) -> int:
    if isinstance(v, bool):
        raise ValueError("must be a decimal string of integer base units")
    if isinstance(v, int):
        return v
    if isinstance(v, str) and _INT_RE.fullmatch(v):
        return int(v)
    raise ValueError("must be a decimal string of integer base units")


Money = Annotated[int, BeforeValidator(_money_in), PlainSerializer(str, return_type=str)]
Shares = Money
Price = Money

Outcome = Literal["yes", "no"]
Side = Literal["buy", "sell"]
Category = Literal[
    "trending", "sports", "crypto", "politics", "economy", "culture", "weather", "local", "crew", "other"
]
Status = Literal["open", "closed", "resolved", "cancelled"]
Phase = Literal["trading", "awaiting_result", "proposed", "disputed", "resolved"]
NotificationsPref = Literal["all", "important", "off"]


class CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")

    # camelCase names of `T | null` fields that must be emitted even when null.
    KEEP_NULL: ClassVar[frozenset[str]] = frozenset()

    @model_serializer(mode="wrap")
    def _omit_empty_optionals(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data: dict[str, Any] = handler(self)
        keep = type(self).KEEP_NULL
        return {k: v for k, v in data.items() if v is not None or k in keep or to_camel(k) in keep}


# ───────────── users ─────────────
class UserLite(CamelModel):
    id: str
    handle: str
    avatar_color: str
    avatar_url: str | None = None
    tracked: bool = False
    sharp: bool | None = None


class OneTap(CamelModel):
    enabled: bool
    # False while the server flag ONE_TAP_REAL_MONEY is off: every trade is signed on the device.
    available: bool = False
    per_trade: Money
    per_day: Money
    expires_at: datetime | None = None


class Me(UserLite):
    onboarded: bool
    one_tap: OneTap
    slippage_bps: int
    positions_public: bool
    notifications: NotificationsPref
    region: str | None = None
    followers: int
    following: int
    unread_notifications: int


class InProgress(CamelModel):
    count: int
    amount: Money
    order_id: str | None = None


class Balance(CamelModel):
    available: Money
    in_bets: Money
    in_progress: InProgress


# ───────────── markets ─────────────
class MarketLite(CamelModel):
    KEEP_NULL = frozenset({"yesPrice", "noPrice"})

    id: str
    title: str
    chance: int
    yes_price: Price | None = None
    no_price: Price | None = None
    change24h: Price = Field(alias="change24h")
    status: Status
    result: Outcome | None = None
    color: str | None = None
    # Smallest buy the market accepts (Jupiter: $5). Left out when there is none.
    min_usd: Money | None = None


class FriendsIn(CamelModel):
    count: int
    avatars: list[UserLite]
    outcome: Outcome | None = None
    answer: str | None = None


MarketSource = Literal["polymarket", "forecast", "crew", "world"]


class RoundSide(CamelModel):
    """One side of a Quick round: what to buy when the user taps UP / DOWN."""

    KEEP_NULL = frozenset({"price"})

    market_id: str
    outcome: Outcome
    price: Price | None = None


class RoundInfo(CamelModel):
    """5- or 15-minute up/down round (Jupiter Forecast)."""

    asset: str
    duration_min: int
    opens_at: datetime
    closes_at: datetime
    up: RoundSide
    down: RoundSide


class EventCard(CamelModel):
    id: str
    title: str
    category: Category
    image_url: str | None = None
    close_time: datetime | None = None
    status: Status
    is_multi: bool
    crew: bool
    creator: UserLite | None = None
    markets: list[MarketLite]
    answer_count: int
    volume24h: Money = Field(alias="volume24h")
    volume: Money
    sparkline: list[int] | None = None
    friends_in: FriendsIn | None = None
    source: MarketSource | None = None
    round: RoundInfo | None = None
    # World markets served by the local mock (WORLD_MODE=mock): the app shows a small "Demo" tag. Omitted otherwise.
    demo: bool | None = None


class RoundsPage(CamelModel):
    items: list[EventCard]


class CrewInfo(CamelModel):
    market_id: str
    creator: UserLite
    pool: Money
    trading_stops: datetime
    result_by: datetime | None = None
    settled_by: str
    phase: Phase
    proposed_outcome: Outcome | None = None
    dispute_deadline: datetime | None = None
    bond: Money
    can_resolve: bool
    can_dispute: bool
    # The structured data spec (D6) for the app's rules table; None for legacy link markets.
    settled_by_data: CrewSettledBy | None = None


class Stake(CamelModel):
    outcome: Outcome
    usd: Money


class Comment(CamelModel):
    id: str
    user: UserLite
    body: str
    stake: Stake | None = None
    mine: bool
    at: datetime


class PositionRow(CamelModel):
    KEEP_NULL = frozenset({"sellPrice"})

    market_id: str
    event_id: str
    event_title: str
    market_title: str
    is_multi: bool
    image_url: str | None = None
    category: Category
    outcome: Outcome
    shares: Shares
    avg_price: Price
    value: Money
    cost: Money
    pnl_pct: int
    sell_price: Price | None = None


class EventDetail(EventCard):
    rules: str | None = None
    resolution_source: str | None = None
    sources: int
    comment_count: int
    top_comment: Comment | None = None
    watching: bool
    crew_info: CrewInfo | None = None
    my_positions: list[PositionRow]


class ChartPoint(CamelModel):
    t: int
    c: float  # yes chance 0–100 — a probability, not money


class ChartSeries(CamelModel):
    market_id: str
    label: str
    color: str
    points: list[ChartPoint]


ChartRange = Literal["1H", "1D", "1W", "1M", "ALL"]


class UnderlyingPoint(CamelModel):
    t: int
    p: str  # decimal string (price × 10^expo, exact)


class UnderlyingChart(CamelModel):
    symbol: str
    name: str
    unit: str
    op: DataOp
    level: str
    at: datetime
    points: list[UnderlyingPoint]


class Chart(CamelModel):
    range: ChartRange
    series: list[ChartSeries]
    change_pct: int


# ───────────── trading ─────────────
class QuoteReq(CamelModel):
    market_id: str
    outcome: Outcome
    side: Side
    usd: Money | None = None
    shares: Shares | None = None


class BreakdownLine(CamelModel):
    label: str
    amount: Money


class Quote(CamelModel):
    quote_id: str
    market_id: str
    outcome: Outcome
    side: Side
    usd: Money
    shares: Shares
    avg_price: Price
    payout: Money
    profit: Money | None = None
    expires_at: datetime
    eta_seconds: int
    breakdown: list[BreakdownLine]
    demo: bool | None = None  # demo mode: a demo market or a paper trade (no transaction)


class ApiErrorBody(CamelModel):
    code: str
    message: str
    need: Money | None = None
    balance: Money | None = None
    bet: Money | None = None
    new_price: Price | None = None
    new_shares: Shares | None = None
    old_shares: Shares | None = None
    new_quote_id: str | None = None


OrderState = Literal["placing", "needs_signature", "filled", "partial", "failed", "refunded"]


class Step(CamelModel):
    label: str
    state: Literal["done", "active", "todo"]


class ToSign(CamelModel):
    base64: str
    label: str


class Order(CamelModel):
    KEEP_NULL = frozenset({"avgPrice"})

    id: str
    market_id: str
    event_id: str
    event_title: str
    market_title: str
    image_url: str | None = None
    category: Category
    outcome: Outcome
    side: Side
    usd: Money
    shares_est: Shares
    shares_filled: Shares
    avg_price: Price | None = None
    state: OrderState
    steps: list[Step]
    to_sign: list[ToSign] | None = None
    error: ApiErrorBody | None = None
    copied_from: UserLite | None = None
    created_at: datetime


class OrderCreateReq(CamelModel):
    quote_id: str
    idempotency_key: str = Field(min_length=1, max_length=200)
    accept_price: bool | None = None
    copied_from: str | None = None


class SignedReq(CamelModel):
    signed: list[str]


class SettledRow(CamelModel):
    id: str
    market_id: str
    event_id: str
    event_title: str
    market_title: str
    image_url: str | None = None
    category: Category
    outcome: Outcome
    result: Outcome
    won: bool
    shares: Shares
    paid: Money
    got: Money
    pnl: Money
    roi_pct: int
    seen: bool
    settled_at: datetime


class MadeRow(CamelModel):
    event_id: str
    market_id: str
    title: str
    image_url: str | None = None
    chance: int
    traded: Money
    fees_earned: Money
    phase: Phase
    close_time: datetime


class Portfolio(CamelModel):
    value: Money
    pnl: Money
    win_banner: SettledRow | None = None
    open: list[PositionRow]
    pending: list[Order]
    settled: list[SettledRow]
    made: list[MadeRow]


# ───────────── social ─────────────
class FeedTrade(CamelModel):
    kind: Literal["trade"] = "trade"
    id: str
    user: UserLite
    outcome: Outcome
    side: Side
    usd: Money
    price: Price
    event: EventCard
    market: MarketLite
    comments: int
    at: datetime


class FeedCreated(CamelModel):
    kind: Literal["market_created"] = "market_created"
    id: str
    user: UserLite
    event: EventCard
    market: MarketLite
    at: datetime


class FeedHot(CamelModel):
    kind: Literal["hot"] = "hot"
    id: str
    event: EventCard
    market: MarketLite
    at: datetime


class FeedRound(CamelModel):
    kind: Literal["round"] = "round"
    id: str
    event: EventCard
    at: datetime


FeedItem = FeedTrade | FeedCreated | FeedHot | FeedRound


class FeedPage(CamelModel):
    items: list[FeedItem]
    next: str | None = None


class EventsPage(CamelModel):
    items: list[EventCard]
    next: str | None = None
    total: int


class SharpPick(UserLite):
    blurb: str
    following: bool


class SearchResult(CamelModel):
    markets: list[EventCard]
    markets_total: int
    people: list[SharpPick]


class CopyRule(CamelModel):
    target_id: str | None = None
    per_trade: Money | Literal["same_pct"]
    per_day: Money
    stop_loss: Money = 0
    copy_sells: bool = False
    active: bool = True


class ActivityRow(CamelModel):
    KEEP_NULL = frozenset({"amount"})

    id: str
    kind: Literal["won", "lost", "bought", "sold", "opened", "added", "withdrew", "fees"]
    title: str
    category: Category | None = None
    image_url: str | None = None
    sub: str
    amount: Money | None = None
    outcome: Outcome | None = None
    event_id: str | None = None
    at: datetime


class Profile(UserLite):
    KEEP_NULL = frozenset({"positions", "winRatePct"})

    pnl30d: Money = Field(alias="pnl30d")
    # None until the user has 10 settled bets: the app shows "New".
    win_rate_pct: int | None = None
    settled_count: int = 0
    followers: int
    following: int
    is_following: bool
    is_me: bool
    rank: int | None = None
    auto_copy: CopyRule | None = None
    positions: list[PositionRow] | None = None
    made: list[MadeRow]
    creator_earnings: Money
    # Own profile only: earned creator fees not yet paid out (docs/DECISIONS.md D5).
    creator_available: Money | None = None
    activity: list[ActivityRow]
    copying: list[UserLite] | None = None


class LeaderRow(CamelModel):
    rank: int
    user: UserLite
    pnl: Money
    is_me: bool


class Leaderboard(CamelModel):
    period: Literal["day", "week", "season"]
    top: list[LeaderRow]
    me: LeaderRow | None = None


NotificationKind = Literal[
    "won", "lost", "follow_trade", "resolve_needed", "price_move", "copied", "challenge", "order", "closing", "dispute"
]


class Notification(CamelModel):
    id: str
    kind: NotificationKind
    user: UserLite | None = None
    title: str
    body: str | None = None
    delta: Price | None = None
    outcome: Outcome | None = None
    usd: Money | None = None
    action: Literal["copy", "view"] | None = None
    event_id: str | None = None
    market_id: str | None = None
    settlement_id: str | None = None
    order_id: str | None = None
    read: bool
    at: datetime


# ───────────── create (crew markets) ─────────────
class SettledBySource(CamelModel):
    kind: Literal["source"]
    url: str


DataOp = Literal[">", "<"]


class SettledByFeed(CamelModel):
    kind: Literal["price_feed"]
    symbol: str
    feed_id: str | None = None
    op: DataOp
    value: str
    at: datetime | None = None


class WeatherPlace(CamelModel):
    id: str
    name: str
    admin1: str | None = None
    country: str
    lat: str
    lon: str
    timezone: str


class SettledByWeather(CamelModel):
    kind: Literal["weather"]
    place: WeatherPlace
    metric: Literal["temp_max", "precip", "rain"]
    op: DataOp | None = None
    value: str | None = None
    date: str


class SettledByEcon(CamelModel):
    kind: Literal["econ"]
    series_id: str
    period: str
    op: DataOp
    value: str


SportKind = Literal["football", "basketball", "american_football"]


class SettledBySports(CamelModel):
    kind: Literal["sports"]
    sport: SportKind
    fixture_id: str
    league: str
    home: str
    away: str
    kickoff: datetime
    pick: Literal["home", "away", "draw", "match"]


CrewSettledBy = Annotated[SettledByFeed | SettledByWeather | SettledByEcon | SettledBySports,
                          Field(discriminator="kind")]


class PriceChoice(CamelModel):
    symbol: str
    feed_id: str
    name: str
    group: Literal["crypto", "stocks", "metals", "fx"]
    unit: str
    hours: str


class EconPeriod(CamelModel):
    period: str
    label: str
    trading_stops: datetime
    result_by: datetime


class EconLatest(CamelModel):
    period: str
    value: str


class EconChoice(CamelModel):
    series_id: str
    name: str
    unit: str
    decimals: int
    periods: list[EconPeriod]
    latest: EconLatest | None = None


class FixtureChoice(CamelModel):
    sport: SportKind
    fixture_id: str
    league: str
    home: str
    away: str
    kickoff: datetime
    can_draw: bool


class PriceChoices(CamelModel):
    items: list[PriceChoice]
    # How soon the price may be read (minutes from now). Short only in demo mode.
    min_lead_minutes: int = 60


class WeatherPlaces(CamelModel):
    items: list[WeatherPlace]


class EconChoices(CamelModel):
    items: list[EconChoice]


class FixtureChoices(CamelModel):
    items: list[FixtureChoice]


class DataPreviewReq(CamelModel):
    settled_by: CrewSettledBy
    # IANA zone of the device: the suggested question names the day in the user's local calendar.
    tz: str | None = Field(default=None, max_length=64)


class DataPreview(CamelModel):
    ok: bool
    reason: str | None = None
    question: str
    yes_if: str
    answers: Literal["yes_no"] | list[str]
    category: Category
    trading_stops: datetime
    result_by: datetime
    label: str


class CreateMarketReq(CamelModel):
    question: str
    cover_url: str | None = None
    answers: Literal["yes_no"] | list[str]
    category: Category
    yes_if: str
    # Data only (docs/DECISIONS.md D6): a "source" link is no longer accepted. Legacy rows keep theirs in the DB.
    settled_by: CrewSettledBy
    trading_stops: datetime
    result_by: datetime
    starting_odds_pct: int
    seed: Money
    # No honesty bond: data markets settle themselves (docs/DECISIONS.md D6). A `bond` an older client still
    # sends is ignored (extra="ignore"); legacy rows keep theirs in pm_amm_markets.bond_micros.
    visibility: Literal["everyone", "crew", "tagged"] = "everyone"
    tagged: list[str] = []
    idempotency_key: str | None = None


class CreateCheck(CamelModel):
    ok: bool
    reason: str | None = None
    similar: EventCard | None = None
    total: Money  # = seed (no bond since D6)
    creator_fee_pct: int
    creator_earnings: Money = 0


class CreateMarketRes(CamelModel):
    event_id: str
    order: Order | None = None


class ResolveReq(CamelModel):
    outcome: Outcome
    proof_url: str | None = None


class DisputeReq(CamelModel):
    why: str = Field(min_length=1, max_length=1000)
    proof_url: str | None = None


class LiquidityQuote(CamelModel):
    pool: Money
    pool_after: Money
    fee_share_pct: float
    paid_back_until: datetime


class LiquidityAddReq(CamelModel):
    usd: Money
    idempotency_key: str = Field(min_length=1, max_length=200)


# ───────────── money ─────────────
class WalletView(CamelModel):
    balance: Balance
    history: list[ActivityRow]
    # The user's wallet on Solana Explorer ("See all activity"); the cluster follows PM_AMM_CLUSTER.
    explorer_url: str | None = None


DepositMethod = Literal["apple_pay", "card", "crypto"]


class DepositReq(CamelModel):
    method: DepositMethod
    amount: Money
    # crypto only; optional. The API picks a sensible default when absent.
    network: str | None = None


class Funding(CamelModel):
    """What the app passes to the card / Apple Pay sheet (additive to api.ts)."""

    handler: Literal["privy_fund_solana_wallet"] = "privy_fund_solana_wallet"
    address: str
    asset: str
    amount: str  # whole-dollar decimal string the sheet expects, e.g. "25" or "12.50"
    payment_method: Literal["card", "apple_pay"]


class DepositIntent(CamelModel):
    id: str
    method: DepositMethod
    amount: Money
    url: str | None = None
    address: str | None = None
    network: str | None = None
    expires_at: datetime | None = None
    status: Literal["pending", "processing", "done", "failed", "expired"]
    funding: Funding | None = None
    # DEMO_MODE only: a simulated deposit that credits the demo balance; no money moves (additive to api.ts).
    demo: bool | None = None


class WithdrawReq(CamelModel):
    amount: Money
    to_address: str


class WithdrawIntent(CamelModel):
    id: str
    to_sign: ToSign
    # DEMO_MODE only: a simulated withdrawal that already debited the demo balance; nothing to sign.
    demo: bool | None = None


class CreatorWithdrawReq(CamelModel):
    idempotency_key: str = Field(min_length=1, max_length=200)


class CreatorPayout(CamelModel):
    id: str
    amount: Money
    state: Literal["requested", "sending", "sent", "failed"]


class WithdrawSignedReq(CamelModel):
    signed: str


class CoverageSource(CamelModel):
    KEEP_NULL = frozenset({"updatedAt"})

    source: MarketSource
    label: str
    markets: int
    updated_at: datetime | None = None
    note: str | None = None


class CoverageView(CamelModel):
    """Tradable markets per source, counted from our own index. No industry-wide %."""

    total: int
    sources: list[CoverageSource]
    updated_at: datetime


class AdvancedLeg(CamelModel):
    step: str
    signature: str | None = None
    # Solana Explorer link for the signature, on the cluster the venue runs on (devnet for pm-AMM in the demo).
    explorer_url: str | None = None


class AdvancedOrder(CamelModel):
    id: str
    venue: str
    legs: list[AdvancedLeg]
    title: str | None = None
    action: str | None = None  # "Buy YES", "Sell NO", "Settle", "Collect"
    usd: Money | None = None
    at: datetime | None = None
    demo: bool | None = None  # every leg is paper / simulated: nothing on chain


class AdvancedInfo(CamelModel):
    address: str
    one_tap_signer_id: str | None = None
    orders: list[AdvancedOrder]


# ───────────── request bodies for small routes ─────────────
class MePatch(CamelModel):
    handle: str | None = None
    slippage_bps: int | None = None
    positions_public: bool | None = None
    notifications: NotificationsPref | None = None
    region: str | None = None
    topics: list[str] | None = None


class OneTapReq(CamelModel):
    signer_id: str = Field(min_length=1, max_length=200)
    per_trade: Money
    per_day: Money


class PushTokenReq(CamelModel):
    token: str = Field(min_length=1, max_length=400)
    platform: str | None = None


class CommentReq(CamelModel):
    body: str


class FollowReq(CamelModel):
    user_id: str


class ReadReq(CamelModel):
    ids: list[str] | None = None


class Ok(CamelModel):
    ok: bool = True
