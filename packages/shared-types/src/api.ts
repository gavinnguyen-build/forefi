/**
 * Client ⇄ API contract (apps/mobile ⇄ apps/api). FastAPI mirrors these shapes
 * 1:1 with camelCase JSON. Every money / share / price field is a decimal
 * STRING of integer base units (see money.ts) — never a JSON number.
 *
 * Nothing here names a venue, chain, token or tx: the main UI must not be able
 * to show them (CLAUDE.md #10). The only exception is `AdvancedInfo`.
 */
import type { Outcome, Side } from "./venue.js";

export type MoneyStr = string; // USDC micros
export type SharesStr = string; // share micros
export type PriceStr = string; // micros per share
export type ISODate = string;

export type Category = "trending" | "sports" | "crypto" | "politics" | "economy" | "culture" | "weather" | "local" | "crew" | "other";

// ───────────── users ─────────────
export interface UserLite {
  id: string;
  handle: string;
  avatarColor: string;
  avatarUrl?: string | null;
  /** "Tracked wallet" badge (SPEC §0.8). */
  tracked: boolean;
  sharp?: boolean;
}

export interface Me extends UserLite {
  onboarded: boolean;
  /** `available` is false while the server flag ONE_TAP_REAL_MONEY is off: every trade is signed on the device. */
  oneTap: { enabled: boolean; available: boolean; perTrade: MoneyStr; perDay: MoneyStr; expiresAt?: ISODate | null };
  slippageBps: number;
  positionsPublic: boolean;
  notifications: "all" | "important" | "off";
  region?: string | null;
  followers: number;
  following: number;
  unreadNotifications: number;
}

export interface Balance {
  /** Spendable now. */
  available: MoneyStr;
  /** Value of open positions at the price they could be sold for. */
  inBets: MoneyStr;
  /** Orders still running. */
  inProgress: { count: number; amount: MoneyStr; orderId?: string };
}

// ───────────── markets ─────────────
export interface MarketLite {
  id: string;
  /** Answer label for many-answer events; question for Yes/No. */
  title: string;
  /** Chance of YES, 0–100, already normalised across answers for display. */
  chance: number;
  yesPrice: PriceStr | null;
  noPrice: PriceStr | null;
  /** Change of yes price over 24h, in micros (signed). */
  change24h: PriceStr;
  status: "open" | "closed" | "resolved" | "cancelled";
  result?: Outcome | null;
  /** Series colour for multi charts. */
  color?: string;
  /** Smallest buy this market accepts (Jupiter: $5). The Buy sheet greys out below it. */
  minUsd?: MoneyStr | null;
}

export interface EventCard {
  id: string;
  title: string;
  category: Category;
  imageUrl?: string | null;
  closeTime?: ISODate | null;
  status: "open" | "closed" | "resolved" | "cancelled";
  isMulti: boolean;
  /** Crew market (opened by a user). */
  crew: boolean;
  creator?: UserLite | null;
  /** For Yes/No: the single market. For multi: leading answers (max 4), sorted by chance. */
  markets: MarketLite[];
  answerCount: number;
  volume24h: MoneyStr;
  /** All-time traded. */
  volume: MoneyStr;
  sparkline?: number[]; // yes chance 0–100, oldest → newest
  friendsIn?: { count: number; avatars: UserLite[]; outcome?: Outcome; answer?: string };
  /** Where the market trades. "crew" = opened through Forefi on pm-AMM. */
  source?: MarketSource;
  /** Present only for Quick rounds (Jupiter Forecast). */
  round?: RoundInfo | null;
  /** True for World markets served by the local mock (WORLD_MODE=mock): the app shows a small "Demo" tag. */
  demo?: boolean;
}

export type MarketSource = "polymarket" | "forecast" | "crew" | "world";

/** One side of a Quick round: what to buy when the user taps UP / DOWN. */
export interface RoundSide {
  marketId: string;
  outcome: Outcome;
  price: PriceStr | null;
}
/** 5- or 15-minute up/down round (Jupiter Forecast). Sells only while open; pays out on its own. */
export interface RoundInfo {
  /** "BTC" | "SPCX" */
  asset: string;
  durationMin: number;
  opensAt: ISODate;
  closesAt: ISODate;
  up: RoundSide;
  down: RoundSide;
}

/** Unlike EventCard, `markets` here holds EVERY answer of the event (sorted by chance), not just the top 4. */
export interface EventDetail extends EventCard {
  rules?: string | null;
  resolutionSource?: string | null;
  /** How many places we compared to get this price. Shown as "Best price · N markets". */
  sources: number;
  commentCount: number;
  topComment?: Comment | null;
  watching: boolean;
  /** Present for crew markets. */
  crewInfo?: CrewInfo | null;
  /** The viewer's open positions in this event. */
  myPositions: PositionRow[];
}

export interface CrewInfo {
  marketId: string;
  creator: UserLite;
  pool: MoneyStr;
  tradingStops: ISODate;
  resultBy?: ISODate | null;
  settledBy: string;
  /** awaiting_result → creator must pick; proposed → dispute window open. */
  phase: "trading" | "awaiting_result" | "proposed" | "disputed" | "resolved";
  proposedOutcome?: Outcome | null;
  disputeDeadline?: ISODate | null;
  bond: MoneyStr;
  canResolve: boolean;
  canDispute: boolean;
  /** The structured data spec (D6) behind the rules table; null for legacy link markets. */
  settledByData?: CrewSettledBy | null;
}

export type ChartRange = "1H" | "1D" | "1W" | "1M" | "ALL";
export interface Chart {
  range: ChartRange;
  series: { marketId: string; label: string; color: string; points: { t: number; c: number }[] }[];
  /** e.g. +6 → "▲ 6% this week" */
  changePct: number;
}

/** Crew price markets: the price they settle on, as sampled from the Pyth feed, and the market's level. */
export interface UnderlyingChart {
  /** "SOL" */
  symbol: string;
  /** "Solana" */
  name: string;
  /** "$" (or e.g. "¥") */
  unit: string;
  op: DataOp;
  /** The level, e.g. "59.54". */
  level: DecimalStr;
  /** When the price is read (= trading stops). */
  at: ISODate;
  /** t = unix ms, p = price as a decimal string; oldest → newest. */
  points: { t: number; p: DecimalStr }[];
}

// ───────────── trading ─────────────
export interface QuoteReq {
  marketId: string;
  outcome: Outcome;
  side: Side;
  /** buy */
  usd?: MoneyStr;
  /** sell */
  shares?: SharesStr;
}
export interface Quote {
  quoteId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  usd: MoneyStr;
  shares: SharesStr;
  avgPrice: PriceStr;
  /** buy: paid out if it wins ($1 per share). */
  payout: MoneyStr;
  /** sell: proceeds − cost basis. */
  profit?: MoneyStr;
  expiresAt: ISODate;
  etaSeconds: number;
  /** Hidden by default ("Advanced"). */
  breakdown: { label: string; amount: MoneyStr }[];
  /** DEMO_MODE only: a demo market or a paper trade (no transaction) — the app shows its small "Demo" tag. */
  demo?: boolean | null;
}

export type OrderState = "placing" | "needs_signature" | "filled" | "partial" | "failed" | "refunded";
export interface Order {
  id: string;
  marketId: string;
  eventId: string;
  eventTitle: string;
  marketTitle: string;
  imageUrl?: string | null;
  category: Category;
  outcome: Outcome;
  side: Side;
  usd: MoneyStr;
  sharesEst: SharesStr;
  sharesFilled: SharesStr;
  avgPrice: PriceStr | null;
  state: OrderState;
  /** Three steps of screen 13. */
  steps: { label: string; state: "done" | "active" | "todo" }[];
  /** Set when state = needs_signature: sign on device, then POST /orders/{id}/signed. */
  toSign?: { base64: string; label: string }[];
  error?: ApiErrorBody | null;
  copiedFrom?: UserLite | null;
  createdAt: ISODate;
}

export interface PositionRow {
  marketId: string;
  eventId: string;
  eventTitle: string;
  marketTitle: string;
  isMulti: boolean;
  imageUrl?: string | null;
  category: Category;
  outcome: Outcome;
  shares: SharesStr;
  avgPrice: PriceStr;
  /** What selling everything now would return. */
  value: MoneyStr;
  cost: MoneyStr;
  pnlPct: number;
  sellPrice: PriceStr | null;
}

export interface SettledRow {
  id: string;
  marketId: string;
  eventId: string;
  eventTitle: string;
  marketTitle: string;
  imageUrl?: string | null;
  category: Category;
  outcome: Outcome;
  result: Outcome;
  won: boolean;
  shares: SharesStr;
  paid: MoneyStr;
  got: MoneyStr;
  pnl: MoneyStr;
  roiPct: number;
  seen: boolean;
  settledAt: ISODate;
}

export interface Portfolio {
  value: MoneyStr;
  pnl: MoneyStr;
  /** Newest unseen win → the green banner. */
  winBanner?: SettledRow | null;
  open: PositionRow[];
  pending: Order[];
  settled: SettledRow[];
  made: MadeRow[];
}

export interface MadeRow {
  eventId: string;
  marketId: string;
  title: string;
  imageUrl?: string | null;
  chance: number;
  traded: MoneyStr;
  feesEarned: MoneyStr;
  phase: CrewInfo["phase"];
  closeTime: ISODate;
}

// ───────────── social ─────────────
export type FeedTab = "following" | "foryou" | "live";
export type FeedItem =
  | { kind: "trade"; id: string; user: UserLite; outcome: Outcome; side: Side; usd: MoneyStr; price: PriceStr; event: EventCard; market: MarketLite; comments: number; at: ISODate }
  | { kind: "market_created"; id: string; user: UserLite; event: EventCard; market: MarketLite; at: ISODate }
  | { kind: "hot"; id: string; event: EventCard; market: MarketLite; at: ISODate }
  /** Live tab: a Quick round (event.round is set). */
  | { kind: "round"; id: string; event: EventCard; at: ISODate };

export interface Comment {
  id: string;
  user: UserLite;
  body: string;
  /** The author's stake in this event, shown as a chip ("YES $50"). */
  stake?: { outcome: Outcome; usd: MoneyStr } | null;
  mine: boolean;
  at: ISODate;
}

export interface SharpPick extends UserLite {
  /** "Macro · 71% wins" | "Tracked wallet · 62% wins" */
  blurb: string;
  following: boolean;
}

export interface Profile extends UserLite {
  pnl30d: MoneyStr;
  /** null = fewer than 10 settled bets → the app shows "New". */
  winRatePct: number | null;
  settledCount: number;
  followers: number;
  following: number;
  isFollowing: boolean;
  isMe: boolean;
  rank?: number | null;
  autoCopy?: CopyRule | null;
  positions: PositionRow[] | null; // null = hidden by the owner
  made: MadeRow[];
  creatorEarnings: MoneyStr;
  /**
   * Only on the viewer's own profile: earned creator fees Forefi holds and has not paid out yet
   * ("Withdraw earnings", POST /me/creator-earnings/withdraw). Absent on other people's profiles.
   */
  creatorAvailable?: MoneyStr;
  activity: ActivityRow[];
  /** Only on the viewer's own profile: people they auto-copy. */
  copying?: UserLite[];
}

export interface ActivityRow {
  id: string;
  kind: "won" | "lost" | "bought" | "sold" | "opened" | "added" | "withdrew" | "fees";
  /** The market name only ("BTC above $120k") or the money source ("Apple Pay"); the app adds "Won · " / "Bought YES · " itself. */
  title: string;
  category?: Category | null;
  imageUrl?: string | null;
  sub: string;
  amount: MoneyStr | null; // signed
  outcome?: Outcome;
  eventId?: string;
  at: ISODate;
}

export interface CopyRule {
  targetId: string;
  /** "same_pct" copies the same share of balance. */
  perTrade: MoneyStr | "same_pct";
  perDay: MoneyStr;
  stopLoss: MoneyStr;
  copySells: boolean;
  active: boolean;
}

export interface LeaderRow {
  rank: number;
  user: UserLite;
  pnl: MoneyStr;
  isMe: boolean;
}
export interface Leaderboard {
  period: "day" | "week" | "season";
  top: LeaderRow[];
  me?: LeaderRow | null;
}

export interface Notification {
  id: string;
  kind: "won" | "lost" | "follow_trade" | "resolve_needed" | "price_move" | "copied" | "challenge" | "order" | "closing" | "dispute";
  user?: UserLite | null;
  title: string;
  body?: string | null;
  /** "+9¢" style delta for price_move. */
  delta?: PriceStr | null;
  outcome?: Outcome | null;
  usd?: MoneyStr | null;
  action?: "copy" | "view" | null;
  eventId?: string | null;
  marketId?: string | null;
  settlementId?: string | null;
  orderId?: string | null;
  read: boolean;
  at: ISODate;
}

// ───────────── crew data: what settles a crew market (docs/DECISIONS.md D6) ─────────────
/** Strictly above / strictly below. Equal is NO. */
export type DataOp = ">" | "<";
/** Decimal string, e.g. "68000", "4.25", "-3.5" (weather only may be negative). Never a JSON number. */
export type DecimalStr = string;
/** "YYYY-MM-DD". */
export type DateStr = string;

/** Pyth price at `at` (= trading stops). `feedId` is filled by the server from the curated list. */
export interface SettledByPrice {
  kind: "price_feed";
  symbol: string;
  feedId?: string | null;
  op: DataOp;
  value: DecimalStr;
  /** The instant the price is read. Required for new markets; legacy rows used trading stops. */
  at?: ISODate | null;
}
export interface WeatherPlace {
  id: string;
  name: string;
  admin1?: string | null;
  country: string;
  /** Decimal strings from the geocoder. */
  lat: DecimalStr;
  lon: DecimalStr;
  /** IANA zone of the place: the day is the place's local calendar day. */
  timezone: string;
}
/** temp_max: daily max °C · precip: daily total mm · rain: YES if the daily total is 0.1 mm or more (no op/value). */
export type WeatherMetric = "temp_max" | "precip" | "rain";
export interface SettledByWeather {
  kind: "weather";
  place: WeatherPlace;
  metric: WeatherMetric;
  op?: DataOp | null;
  value?: DecimalStr | null;
  date: DateStr;
}
/** A FRED series from the curated list (`EconChoice`), the value for one observation period. */
export interface SettledByEcon {
  kind: "econ";
  seriesId: string;
  /** The observation date as FRED dates it (daily: the day; monthly: the 1st of the month). From `EconChoice.periods`. */
  period: DateStr;
  op: DataOp;
  value: DecimalStr;
}
export type SportKind = "football" | "basketball" | "american_football";
/** home / away / draw → a Yes/No market on that result · match → one answer per result (group market). */
export type SportsPick = "home" | "away" | "draw" | "match";
export interface SettledBySports {
  kind: "sports";
  sport: SportKind;
  fixtureId: string;
  league: string;
  home: string;
  away: string;
  kickoff: ISODate;
  pick: SportsPick;
}
export type CrewSettledBy = SettledByPrice | SettledByWeather | SettledByEcon | SettledBySports;
/** Read-only: markets made before D6. Never accepted on create. */
export interface SettledBySourceLegacy {
  kind: "source";
  url: string;
}

export interface PriceChoice {
  symbol: string;
  feedId: string;
  name: string;
  group: "crypto" | "stocks" | "metals" | "fx";
  /** What the number is in: "$" or e.g. "¥" for USD/JPY. */
  unit: string;
  /** "Any time" or e.g. "Mon–Fri 9:30–16:00 New York". */
  hours: string;
}
export interface EconPeriod {
  period: DateStr;
  /** "After the Dec 9 Fed meeting", "November 2026". */
  label: string;
  tradingStops: ISODate;
  resultBy: ISODate;
}
export interface EconChoice {
  seriesId: string;
  name: string;
  /** "%" etc. */
  unit: string;
  decimals: number;
  periods: EconPeriod[];
  /** Latest published value, when the server could read it. */
  latest?: { period: DateStr; value: DecimalStr } | null;
}
export interface FixtureChoice {
  sport: SportKind;
  fixtureId: string;
  league: string;
  home: string;
  away: string;
  kickoff: ISODate;
  /** Whether "draw" is a possible result (football; NFL ties). */
  canDraw: boolean;
}
/** What the server makes of a data choice. The rule text is fixed; the question is a suggestion the creator may reword. */
export interface DataPreview {
  ok: boolean;
  reason?: string | null;
  question: string;
  yesIf: string;
  answers: "yes_no" | string[];
  category: Category;
  tradingStops: ISODate;
  resultBy: ISODate;
  /** Short line for "Settled by": "Pyth · BTC", "Open-Meteo · Hanoi", "FRED · DFEDTARU", "Arsenal v Chelsea". */
  label: string;
}

// ───────────── create (crew markets on pm-AMM) ─────────────
export interface CreateMarketReq {
  question: string;
  coverUrl?: string | null;
  answers: "yes_no" | string[]; // 2–32 labels for multiple choice
  category: Category;
  yesIf: string;
  /** What settles it. Only machine-readable data (docs/DECISIONS.md D6); a public link is no longer accepted. */
  settledBy: CrewSettledBy;
  /** For data markets the server derives `yesIf`, `answers`, `tradingStops` and `resultBy` from `settledBy`
   *  (see `DataPreview`) and stores its own values — what the client sends here is ignored. */
  tradingStops: ISODate;
  resultBy: ISODate;
  startingOddsPct: number; // 1–99
  seed: MoneyStr;
  /** No honesty bond: data markets settle themselves (docs/DECISIONS.md D6). Legacy rows keep theirs (`CrewInfo.bond`). */
  visibility: "everyone" | "crew" | "tagged";
  tagged: string[]; // user ids
}
export interface CreateCheck {
  ok: boolean;
  reason?: string | null;
  similar?: EventCard | null;
  total: MoneyStr; // = seed (no bond since D6)
  creatorFeePct: number;
  /** What the creator has earned in fees across all their markets so far. */
  creatorEarnings: MoneyStr;
}
export interface LiquidityQuote {
  pool: MoneyStr;
  poolAfter: MoneyStr;
  feeSharePct: number;
  paidBackUntil: ISODate;
}

// ───────────── money ─────────────
export interface WalletHistoryRow extends ActivityRow {}
export interface WalletView {
  balance: Balance;
  history: WalletHistoryRow[];
  /** The user's wallet on Solana Explorer ("See all activity"), on the cluster crew markets run on; null without a wallet. */
  explorerUrl?: string | null;
}
export type DepositMethod = "apple_pay" | "card" | "crypto";
export interface DepositIntent {
  id: string;
  method: DepositMethod;
  amount: MoneyStr;
  /** apple_pay / card: open this URL. */
  url?: string | null;
  /** crypto: send any token to this address. */
  address?: string | null;
  network?: string | null;
  expiresAt?: ISODate | null;
  status: "pending" | "processing" | "done" | "failed" | "expired";
  /** DEMO_MODE only: simulated — nothing to pay or send; it credits the demo balance after a moment. */
  demo?: boolean | null;
}
export interface WithdrawIntent {
  id: string;
  /** Sign on device (Face ID), then POST /withdraw/{id}/signed. */
  toSign: { base64: string; label: string };
  /** DEMO_MODE only: simulated — the demo balance is already debited; nothing to sign or send. */
  demo?: boolean | null;
}

/**
 * A creator earnings payout (docs/DECISIONS.md D5): Forefi sends the creator's earned fees from its
 * own wallet into the creator's balance. No signature from the user.
 * requested → sending → sent; failed = nothing was sent, the amount is available again.
 */
export interface CreatorPayout {
  id: string;
  amount: MoneyStr;
  state: "requested" | "sending" | "sent" | "failed";
}

/** Tradable markets per source, counted from our own index. No industry-wide %. */
export interface CoverageView {
  /** Sum of `sources[].markets`. */
  total: number;
  sources: { source: MarketSource; label: string; markets: number; updatedAt: ISODate | null; note?: string | null }[];
  updatedAt: ISODate;
}

/** Only ever rendered inside Settings → Advanced. */
export interface AdvancedInfo {
  address: string;
  oneTapSignerId?: string | null;
  /** Orders and settlements, newest first; `explorerUrl` is on the cluster the venue runs on (devnet for pm-AMM in the demo). */
  orders: {
    id: string;
    venue: string;
    title?: string | null;
    /** "Buy YES", "Sell NO", "Open market", "Settle", "Collect". */
    action?: string | null;
    /** Order amount; null for settle / collect rows. */
    usd?: MoneyStr | null;
    at?: ISODate | null;
    /** Every leg is a paper / demo fill: no transaction to open. */
    demo?: boolean | null;
    legs: { step: string; signature?: string | null; explorerUrl?: string | null }[];
  }[];
}

// ───────────── errors (screen 35) ─────────────
export type ApiErrorCode =
  | "insufficient_balance" // "Need $12 more"
  | "price_moved" //          "Price moved to 66¢"
  | "region_blocked" //       "Not open in your region"
  | "market_closed"
  | "limit_exceeded" //       over 1-tap limit → falls back to on-device signing
  | "quote_expired"
  | "not_found"
  | "unauthorized"
  | "invalid"
  | "unavailable";
export interface ApiErrorBody {
  code: ApiErrorCode;
  message: string;
  need?: MoneyStr;
  balance?: MoneyStr;
  bet?: MoneyStr;
  newPrice?: PriceStr;
  newShares?: SharesStr;
  oldShares?: SharesStr;
  newQuoteId?: string;
}

/**
 * Routes (all under /v1, Bearer = Privy access token):
 *
 *  POST /auth/session                         → Me            (upsert user + wallet from the Privy token)
 *  GET  /me                                   → Me
 *  PATCH /me {handle?, slippageBps?, positionsPublic?, notifications?, region?, topics?}
 *  POST /me/one-tap {signerId, perTrade, perDay} → Me        DELETE /me/one-tap → Me
 *  POST /me/onboarded                         → Me
 *  GET  /me/balance                           → Balance
 *  GET  /me/portfolio                         → Portfolio
 *  GET  /me/wallet                            → WalletView
 *  GET  /me/advanced                          → AdvancedInfo
 *  POST /me/creator-earnings/withdraw {idempotencyKey} → CreatorPayout   (all of Profile.creatorAvailable;
 *                                               `invalid` "Nothing to withdraw yet" under $1)
 *  GET  /me/notifications                     → Notification[]   POST /me/notifications/read
 *  POST /me/push-token {token, platform}
 *
 *  GET  /events?category&sort&q&cursor&limit  → {items: EventCard[], next?: string, total: number}
 *  GET  /events/{id}                          → EventDetail
 *  GET  /events/{id}/chart?range              → Chart
 *  GET  /events/{id}/underlying?range         → UnderlyingChart | null   (crew price markets; null otherwise)
 *  GET  /events/{id}/comments                 → Comment[]        POST {body} → Comment
 *  POST /events/{id}/watch   DELETE /events/{id}/watch
 *  GET  /rounds?asset&duration              → {items: EventCard[]}   live Quick rounds, soonest close first
 *  GET  /search?q                             → {markets: EventCard[], marketsTotal: number, people: SharpPick[]}
 *
 *  POST /quote QuoteReq                       → Quote | ApiErrorBody
 *  POST /orders {quoteId, idempotencyKey, acceptPrice?: boolean, copiedFrom?: userId} → Order | ApiErrorBody
 *  GET  /orders/{id}                          → Order
 *  POST /orders/{id}/signed {signed: string[]} → Order
 *  WS   /ws?token=…  server → {type:"order", order} | {type:"price", marketId, yesPrice, noPrice}
 *                             | {type:"balance", balance} | {type:"notification", notification}
 *
 *  GET  /feed?tab&cursor                      → {items: FeedItem[], next?: string}
 *  GET  /sharps                               → SharpPick[]
 *  POST /follow {userId}   DELETE /follow/{userId}
 *  GET  /users/{idOrHandle}                   → Profile
 *  PUT  /copy-rules/{targetId} CopyRule       DELETE /copy-rules/{targetId}
 *  GET  /leaderboard?period                   → Leaderboard
 *  GET  /settlements/{id}                     → SettledRow      POST /settlements/{id}/seen
 *
 *  GET  /crew/data/prices?q                   → {items: PriceChoice[], minLeadMinutes}  curated Pyth feeds (minLeadMinutes < 60 only in demo mode)
 *  GET  /crew/data/weather/cities?q           → {items: WeatherPlace[]}    geocoding (Open-Meteo)
 *  GET  /crew/data/econ/series                → {items: EconChoice[]}      curated FRED series
 *  GET  /crew/data/sports/fixtures?q          → {items: FixtureChoice[]}   upcoming fixtures
 *  POST /crew/data/preview {settledBy, tz?}   → DataPreview                question suggestion (day in `tz`, the device's IANA zone) + fixed rules + times
 *  POST /crew/check   CreateMarketReq         → CreateCheck
 *  POST /crew/markets CreateMarketReq + {idempotencyKey} → {eventId, order?: Order}
 *  POST /crew/markets/{marketId}/resolve {outcome, proofUrl} → CrewInfo
 *  POST /crew/markets/{marketId}/dispute {why, proofUrl?}    → CrewInfo
 *  GET  /crew/markets/{marketId}/liquidity?usd → LiquidityQuote
 *  POST /crew/markets/{marketId}/liquidity {usd, idempotencyKey} → Order
 *
 *  POST /deposit/intent {method, amount}      → DepositIntent   GET /deposit/{id} → DepositIntent
 *  POST /withdraw {amount, toAddress}         → WithdrawIntent  POST /withdraw/{id}/signed {signed}
 *  GET  /coverage                             → CoverageView    (public)
 */
export const API_VERSION = "v1";
