/** Typed client for apps/api. Shapes come from @forefi/shared-types (api.ts). */
import type {
  AdvancedInfo,
  ApiErrorBody,
  Balance,
  Category,
  Chart,
  ChartRange,
  Comment,
  CopyRule,
  CoverageView,
  CreateCheck,
  CreateMarketReq,
  CreatorPayout,
  CrewInfo,
  CrewSettledBy,
  DataPreview,
  EconChoice,
  FixtureChoice,
  PriceChoice,
  WeatherPlace,
  DepositIntent,
  DepositMethod,
  EventCard,
  EventDetail,
  FeedItem,
  FeedTab,
  Leaderboard,
  LiquidityQuote,
  Me,
  Notification,
  Order,
  Portfolio,
  Profile,
  Quote,
  QuoteReq,
  SettledRow,
  SharpPick,
  UnderlyingChart,
  WalletView,
  WithdrawIntent,
} from "@forefi/shared-types";

export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:8787").replace(/\/$/, "");
const BASE = `${API_URL}/v1`;

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: ApiErrorBody,
  ) {
    super(body.message || body.code);
  }
  get code() {
    return this.body.code;
  }
}

let tokenGetter: () => Promise<string | null> = async () => null;
/** The auth provider registers how to fetch a fresh access token. */
export function setTokenGetter(fn: () => Promise<string | null>) {
  tokenGetter = fn;
}
export const getToken = () => tokenGetter();

async function call<T>(method: string, path: string, body?: unknown, opts: { auth?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (opts.auth !== false) {
    const t = await tokenGetter();
    if (t) headers.authorization = `Bearer ${t}`;
  }
  let res: Response;
  try {
    res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: opts.signal });
  } catch {
    throw new ApiError(0, { code: "unavailable", message: "Can't reach Forefi. Check your connection." });
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  if (!res.ok) {
    const b = (json && typeof json === "object" ? ((json as { detail?: unknown }).detail ?? json) : null) as Partial<ApiErrorBody> | null;
    throw new ApiError(res.status, {
      ...(b ?? {}),
      code: b?.code ?? (res.status === 401 ? "unauthorized" : res.status === 404 ? "not_found" : "unavailable"),
      message: b?.message ?? "Something went wrong. Try again.",
    } as ApiErrorBody);
  }
  return json as T;
}

/** IANA zone of the device ("Asia/Ho_Chi_Minh"), when the platform knows it. */
export function deviceZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "");
  return p.length ? "?" + p.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&") : "";
};

/** Unique per user action; reused on retry so an order is never placed twice. */
export function newIdempotencyKey(): string {
  const r = () => Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${r()}${r()}`;
}

export const api = {
  // auth / me
  session: () => call<Me>("POST", "/auth/session"),
  me: () => call<Me>("GET", "/me"),
  patchMe: (p: Partial<{ handle: string; slippageBps: number; positionsPublic: boolean; notifications: Me["notifications"]; region: string; topics: string[] }>) => call<Me>("PATCH", "/me", p),
  grantOneTap: (p: { signerId: string; perTrade: string; perDay: string }) => call<Me>("POST", "/me/one-tap", p),
  revokeOneTap: () => call<Me>("DELETE", "/me/one-tap"),
  onboarded: () => call<Me>("POST", "/me/onboarded"),
  balance: () => call<Balance>("GET", "/me/balance"),
  portfolio: () => call<Portfolio>("GET", "/me/portfolio"),
  wallet: () => call<WalletView>("GET", "/me/wallet"),
  advanced: () => call<AdvancedInfo>("GET", "/me/advanced"),
  notifications: () => call<Notification[]>("GET", "/me/notifications"),
  readNotifications: () => call<void>("POST", "/me/notifications/read"),
  pushToken: (token: string, platform: string) => call<void>("POST", "/me/push-token", { token, platform }),

  // markets
  events: (p: { category?: Category; sort?: string; q?: string; cursor?: string; limit?: number }) => call<{ items: EventCard[]; next?: string | null; total: number }>("GET", "/events" + qs(p)),
  event: (id: string) => call<EventDetail>("GET", `/events/${id}`),
  chart: (id: string, range: ChartRange) => call<Chart>("GET", `/events/${id}/chart${qs({ range })}`),
  /** Crew price markets: the asset's recorded price around the level (null for any other market). */
  underlying: (id: string, range: ChartRange) => call<UnderlyingChart | null>("GET", `/events/${id}/underlying${qs({ range })}`),
  comments: (id: string) => call<Comment[]>("GET", `/events/${id}/comments`),
  comment: (id: string, body: string) => call<Comment>("POST", `/events/${id}/comments`, { body }),
  watch: (id: string, on: boolean) => call<void>(on ? "POST" : "DELETE", `/events/${id}/watch`),
  rounds: (p: { asset?: string; duration?: number } = {}) => call<{ items: EventCard[] }>("GET", "/rounds" + qs(p)),
  search: (q: string) => call<{ markets: EventCard[]; marketsTotal: number; people: SharpPick[] }>("GET", "/search" + qs({ q })),

  // trading
  quote: (q: QuoteReq, signal?: AbortSignal) => call<Quote>("POST", "/quote", q, { signal }),
  placeOrder: (p: { quoteId: string; idempotencyKey: string; acceptPrice?: boolean; copiedFrom?: string }) => call<Order>("POST", "/orders", p),
  order: (id: string) => call<Order>("GET", `/orders/${id}`),
  orderSigned: (id: string, signed: string[]) => call<Order>("POST", `/orders/${id}/signed`, { signed }),

  // social
  feed: (tab: FeedTab, cursor?: string) => call<{ items: FeedItem[]; next?: string | null }>("GET", "/feed" + qs({ tab, cursor })),
  sharps: () => call<SharpPick[]>("GET", "/sharps"),
  follow: (userId: string, on: boolean) => (on ? call<void>("POST", "/follow", { userId }) : call<void>("DELETE", `/follow/${userId}`)),
  user: (idOrHandle: string) => call<Profile>("GET", `/users/${encodeURIComponent(idOrHandle)}`),
  setCopyRule: (targetId: string, rule: CopyRule) => call<CopyRule>("PUT", `/copy-rules/${targetId}`, rule),
  deleteCopyRule: (targetId: string) => call<void>("DELETE", `/copy-rules/${targetId}`),
  leaderboard: (period: Leaderboard["period"]) => call<Leaderboard>("GET", "/leaderboard" + qs({ period })),
  settlement: (id: string) => call<SettledRow>("GET", `/settlements/${id}`),
  settlementSeen: (id: string) => call<void>("POST", `/settlements/${id}/seen`),

  // crew markets
  crewCheck: (req: CreateMarketReq) => call<CreateCheck>("POST", "/crew/check", req),
  // what settles a crew market (docs/DECISIONS.md D6)
  crewPrices: (q: string) => call<{ items: PriceChoice[]; minLeadMinutes?: number }>("GET", `/crew/data/prices${qs({ q })}`),
  crewCities: (q: string) => call<{ items: WeatherPlace[] }>("GET", `/crew/data/weather/cities${qs({ q })}`),
  crewEcon: () => call<{ items: EconChoice[] }>("GET", "/crew/data/econ/series"),
  crewFixtures: (q: string) => call<{ items: FixtureChoice[] }>("GET", `/crew/data/sports/fixtures${qs({ q })}`),
  /** `tz` (the device's zone) dates the suggested question in the creator's own calendar ("on Dec 8?"). */
  crewPreview: (settledBy: CrewSettledBy, tz: string | undefined = deviceZone()) => call<DataPreview>("POST", "/crew/data/preview", { settledBy, tz }),
  crewCreate: (req: CreateMarketReq, idempotencyKey: string) => call<{ eventId: string; order?: Order | null }>("POST", "/crew/markets", { ...req, idempotencyKey }),
  crewResolve: (marketId: string, outcome: "yes" | "no", proofUrl: string) => call<CrewInfo>("POST", `/crew/markets/${marketId}/resolve`, { outcome, proofUrl }),
  crewDispute: (marketId: string, why: string, proofUrl?: string) => call<CrewInfo>("POST", `/crew/markets/${marketId}/dispute`, { why, proofUrl }),
  liquidityQuote: (marketId: string, usd: string) => call<LiquidityQuote>("GET", `/crew/markets/${marketId}/liquidity${qs({ usd })}`),
  addLiquidity: (marketId: string, usd: string, idempotencyKey: string) => call<Order>("POST", `/crew/markets/${marketId}/liquidity`, { usd, idempotencyKey }),
  creatorWithdraw: (idempotencyKey: string) => call<CreatorPayout>("POST", "/me/creator-earnings/withdraw", { idempotencyKey }),

  // money
  depositIntent: (method: DepositMethod, amount: string) => call<DepositIntent>("POST", "/deposit/intent", { method, amount }),
  deposit: (id: string) => call<DepositIntent>("GET", `/deposit/${id}`),
  withdraw: (amount: string, toAddress: string) => call<WithdrawIntent>("POST", "/withdraw", { amount, toAddress }),
  withdrawSigned: (id: string, signed: string) => call<{ status: string }>("POST", `/withdraw/${id}/signed`, { signed }),
  coverage: () => call<CoverageView>("GET", "/coverage", undefined, { auth: false }),
};

export const WS_URL = BASE.replace(/^http/, "ws") + "/ws";
