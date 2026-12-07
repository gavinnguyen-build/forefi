/**
 * Demo mode (scripts/demo). Development only: refused when ENV/NODE_ENV is production.
 *
 * What it does, and nothing more:
 *  - Markets whose event is labelled `events.meta.demo = true` (World served by the local mock, demo crew
 *    markets loaded by `pnpm demo:seed`) are quoted from the price stored in the DB and filled in the DB.
 *    No transaction is built, signed or sent, and no signature is written: the order's only leg is
 *    `{step: "demo_fill", demo: true}`.
 *  - Paper trades: the demo user buying or selling a REAL market other than pm-AMM (Polymarket / Forecast
 *    via Jupiter) is priced at the venue's real live quote (asked without a wallet, so the venue estimates
 *    its fee) and filled in the DB at exactly that quote. No transaction. The leg is
 *    `{step: "paper_fill", demo: true, paper: true}`; Settings → Advanced shows it as a demo trade. When the
 *    real market resolves, the redeem keeper settles the position like any other and the payout lands in
 *    the paper ledger (nothing to collect on chain).
 *  - The demo user (`DEMO_USER_HANDLE`, default `tun`) has one balance = paper ledger + the demo wallet's
 *    on-chain devnet test USDC (pm-AMM crew markets run for real on devnet and spend that). The paper ledger
 *    is `DEMO_START_BALANCE_MICROS` + demo deposits − demo withdrawals + paper/demo sells − buys + paper/demo
 *    winnings. Paper money never pays a real venue.
 *  - Auto-copy (idempotency key `copy:…`) of a paper trade needs the demo user's 1-tap grant and stays
 *    inside its per-bet and per-day limits, like a real one-tap order.
 *  - pm-AMM crew markets (on chain, devnet) never take this path.
 */
import { formatUsd, type Outcome, type Side, SHARE_UNIT } from "@forefi/shared-types";
import { envFlag } from "./config.js";
import {
  applyFillToPosition,
  getOrderByKey,
  getPosition,
  insertOrder,
  insertQuote,
  type Leg,
  type MarketRow,
  type OrderRow,
  type Pool,
  type Queryable,
  type QuoteRow,
  getActiveGrant,
  oneTapSpent24h,
  updateOrder,
  withTx,
} from "./db.js";
import { ApiError, invalid } from "./errors.js";
import { checkOneTapLimits } from "./limits.js";

export interface DemoConfig {
  /** Accelerates demo crew markets (keepers) and World mock rounds (world-mock). Informational here. */
  timeScale: number;
  /** users.handle of the one demo user (dev auth `Bearer dev:<handle>`). */
  userHandle: string;
  /** Starting demo balance in USDC micros. */
  startMicros: bigint;
  /** A developer's own wallet signs crew trades on devnet (`FOREFI_DEV_SIGNER_KEYPAIR`). Informational. */
  realBalance: boolean;
}

const DEFAULT_START_MICROS = 250_000_000n; // $250
const QUOTE_TTL_MS = 30_000;

/** null unless DEMO_MODE is on. Throws when DEMO_MODE is on in production: the process must not start. */
export function demoConfigFromEnv(env: NodeJS.ProcessEnv, production: boolean): DemoConfig | null {
  if (!envFlag(env.DEMO_MODE)) return null;
  if (production) throw new Error("DEMO_MODE is refused when ENV/NODE_ENV is production");
  const scale = Number(env.DEMO_TIME_SCALE ?? "1");
  const start = env.DEMO_START_BALANCE_MICROS?.trim();
  return {
    timeScale: Number.isFinite(scale) && scale >= 1 ? Math.floor(scale) : 1,
    userHandle: (env.DEMO_USER_HANDLE?.trim() || "tun").toLowerCase(),
    startMicros: start && /^\d+$/.test(start) ? BigInt(start) : DEFAULT_START_MICROS,
    realBalance: !!env.FOREFI_DEV_SIGNER_KEYPAIR?.trim(),
  };
}

/** The one leg a demo order carries. No transaction, no signature. */
export function demoLeg(at = new Date().toISOString()): Leg {
  return { step: "demo_fill", label: "Demo fill (no transaction)", tx: "", submitVia: "rpc", demo: true, at };
}

/** The one leg a paper order carries: priced at the venue's live quote, filled in the DB. No transaction. */
export function paperLeg(at = new Date().toISOString()): Leg {
  return { step: "paper_fill", label: "Demo trade at the live price (no transaction)", tx: "", submitVia: "rpc", demo: true, paper: true, at };
}

/** Auto-copy orders carry this idempotency key prefix (apps/api copy_engine). */
export const AUTO_COPY_KEY = "copy:";

/** Buy: whole shares at the stored ask, rounded down. Sell: proceeds at the stored bid, rounded down. Integers only. */
export function demoFillAmounts(side: Side, price: bigint, amount: bigint): { usd: bigint; shares: bigint } {
  if (price <= 0n || price >= SHARE_UNIT) throw new ApiError("unavailable", "No price available right now");
  if (side === "buy") return { usd: amount, shares: (amount * SHARE_UNIT) / price };
  return { usd: (amount * price) / SHARE_UNIT, shares: amount };
}

export class DemoBook {
  private readonly demoUsers = new Map<string, boolean>();
  constructor(
    private readonly pool: Pool,
    readonly cfg: DemoConfig,
  ) {}

  async isDemoUser(userId: string, db: Queryable = this.pool): Promise<boolean> {
    const hit = this.demoUsers.get(userId);
    if (hit !== undefined) return hit;
    const r = await db.query<{ handle: string }>("select handle from users where id = $1", [userId]);
    const yes = r.rows[0]?.handle === this.cfg.userHandle;
    this.demoUsers.set(userId, yes);
    return yes;
  }

  /**
   * A paper trade: the demo user on a real market that is not pm-AMM (Polymarket / Forecast). pm-AMM crew
   * markets run on chain (devnet) and demo-labelled markets have their own DB price, so neither is paper.
   */
  async isPaperTrade(userId: string, market: Pick<MarketRow, "id" | "venue_id">, db: Queryable = this.pool): Promise<boolean> {
    if (market.venue_id === "pm_amm") return false;
    if (await this.isDemoMarket(market.id, db)) return false;
    return this.isDemoUser(userId, db);
  }

  /** The user's orders on this market were demo / paper fills (so there is nothing on chain to collect). */
  async hasDemoOrders(userId: string, marketId: string, db: Queryable = this.pool): Promise<boolean> {
    const r = await db.query("select 1 from orders where user_id = $1 and market_id = $2 and legs @> '[{\"demo\":true}]'::jsonb limit 1", [userId, marketId]);
    return (r.rowCount ?? 0) > 0;
  }

  async isDemoMarket(marketId: string, db: Queryable = this.pool): Promise<boolean> {
    const r = await db.query<{ demo: boolean }>(
      "select coalesce(e.meta->>'demo', '') = 'true' as demo from markets m join events e on e.id = m.event_id where m.id = $1",
      [marketId],
    );
    return r.rows[0]?.demo === true;
  }

  /**
   * The paper ledger: start + demo deposits − demo withdrawals + demo/paper sells − buys + winnings on
   * markets the user traded on paper (or demo markets). Never below zero.
   */
  async ledger(userId: string, db: Queryable = this.pool): Promise<bigint> {
    const r = await db.query<{ net: string }>(
      `select (
         coalesce((select sum(case when o.side = 'sell' then o.usd_filled_micros else -o.usd_filled_micros end)
                     from orders o
                    where o.user_id = $1 and o.state in ('FILLED','PARTIAL','RECONCILED')
                      and o.legs @> '[{"demo":true}]'::jsonb), 0)
       + coalesce((select sum(st.payout_micros)
                     from settlements st join markets m on m.id = st.market_id join events e on e.id = m.event_id
                    where st.user_id = $1 and st.won
                      and (coalesce(e.meta->>'demo', '') = 'true'
                           or exists (select 1 from orders o where o.user_id = st.user_id and o.market_id = st.market_id
                                         and o.legs @> '[{"demo":true}]'::jsonb))), 0)
       + coalesce((select sum(d.amount_micros) from deposits d
                    where d.user_id = $1 and d.provider = 'demo' and d.status = 'done'), 0)
       - coalesce((select sum(wd.amount_micros) from withdrawals wd
                    where wd.user_id = $1 and wd.tx like 'demo-%' and wd.status in ('sent','done')), 0)
       )::text as net`,
      [userId],
    );
    const total = this.cfg.startMicros + BigInt(r.rows[0]?.net ?? "0");
    return total > 0n ? total : 0n;
  }

  private async price(marketId: string, outcome: Outcome, side: Side): Promise<bigint> {
    const r = await this.pool.query<{ yes: string | null; no: string | null; yes_bid: string | null; no_bid: string | null }>(
      "select yes_price_micros as yes, no_price_micros as no, yes_bid_micros as yes_bid, no_bid_micros as no_bid from markets where id = $1",
      [marketId],
    );
    const row = r.rows[0];
    if (!row) throw new ApiError("unavailable", "No price available right now");
    const ask = outcome === "yes" ? row.yes : row.no;
    const askOther = outcome === "yes" ? row.no : row.yes;
    const bid = outcome === "yes" ? row.yes_bid : row.no_bid;
    let p: bigint | null = null;
    if (side === "buy") p = ask ? BigInt(ask) : askOther ? SHARE_UNIT - BigInt(askOther) : null;
    else p = bid ? BigInt(bid) : ask ? BigInt(ask) : null;
    if (p === null || p <= 0n || p >= SHARE_UNIT) throw new ApiError("unavailable", "No price available right now");
    return p;
  }

  /** A quotes row for a demo market, priced from the DB. Only the demo user can trade demo markets. */
  async quote(input: { userId: string; market: MarketRow; outcome: Outcome; side: Side; usd?: bigint; shares?: bigint; slippageBps: number }): Promise<QuoteRow> {
    if (!(await this.isDemoUser(input.userId))) throw new ApiError("unavailable", "This demo market is only open to the demo account");
    const price = await this.price(input.market.id, input.outcome, input.side);
    const amount = input.side === "buy" ? input.usd! : input.shares!;
    const { usd, shares } = demoFillAmounts(input.side, price, amount);
    if (usd <= 0n || shares <= 0n) throw invalid("That amount is too small");
    const avgPrice = (usd * SHARE_UNIT) / shares;
    return insertQuote(this.pool, {
      userId: input.userId,
      marketId: input.market.id,
      outcome: input.outcome,
      side: input.side,
      usd,
      shares,
      avgPrice,
      fee: 0n,
      venueId: input.market.venue_id,
      candidates: [{ venue: input.market.venue_id, marketId: input.market.id, ok: true, demo: true, chosen: true }],
      payload: { venueMarketDbId: input.market.id, slippageBps: input.slippageBps, limit: input.side === "buy" ? shares : usd, demo: true, venueQuote: { demo: true, price: price.toString() } },
      expiresAt: new Date(Date.now() + QUOTE_TTL_MS),
    });
  }

  /**
   * Demo withdrawal: debits the paper ledger, nothing is sent anywhere. The row is written `done` with a
   * `demo-…` id in place of a transaction signature (never a fabricated on-chain signature).
   */
  async withdraw(input: { userId: string; amount: bigint; toAddress: string }): Promise<{ id: string; toSign: { base64: string; label: string }; demo: true }> {
    return withTx(this.pool, async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [input.userId]);
      const available = await this.ledger(input.userId, db);
      if (available < input.amount) {
        const need = input.amount - available;
        throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: input.amount.toString() });
      }
      const r = await db.query<{ id: string }>(
        `insert into withdrawals (user_id, to_address, amount_micros, status, tx) values ($1, $2, $3, 'done', 'demo-' || gen_random_uuid()::text) returning id`,
        [input.userId, input.toAddress, input.amount.toString()],
      );
      const id = r.rows[0]!.id;
      await db.query("insert into audit_log (user_id, actor, action, detail) values ($1, 'executor:demo', 'demo_withdraw', $2::jsonb)", [
        input.userId,
        JSON.stringify({ withdrawalId: id, amount: input.amount.toString(), demo: true, tx: null }),
      ]);
      return { id, toSign: { base64: "", label: "Demo withdrawal (nothing is sent)" }, demo: true as const };
    });
  }

  /** Fills a demo quote in the DB, every state written in order (ACCEPTED → PLACING → FILLED → RECONCILED). */
  async fill(quote: QuoteRow, input: { idempotencyKey: string; copiedFromUserId?: string | null }): Promise<OrderRow> {
    return withTx(this.pool, async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [quote.user_id]);
      const again = await getOrderByKey(db, quote.user_id, input.idempotencyKey);
      if (again) return again;
      const paper = quote.payload.paper === true;
      if (!(await this.isDemoUser(quote.user_id, db))) throw new ApiError("unavailable", "This demo market is only open to the demo account");
      const market = await db.query<{ id: string; venue_id: string }>("select id, venue_id from markets where id = $1", [quote.market_id]);
      const m = market.rows[0];
      if (!m || (paper ? !(await this.isPaperTrade(quote.user_id, m as Pick<MarketRow, "id" | "venue_id">, db)) : !(await this.isDemoMarket(quote.market_id, db)))) {
        throw new ApiError("unavailable", "This demo market is only open to the demo account");
      }
      // Auto-copy runs without a tap: it needs the 1-tap grant and stays inside its limits.
      const auto = input.idempotencyKey.startsWith(AUTO_COPY_KEY);
      if (auto && quote.side === "buy") {
        const grant = await getActiveGrant(db, quote.user_id);
        if (!grant) throw new ApiError("limit_exceeded", "Turn on 1-tap to copy automatically");
        const spent = await oneTapSpent24h(db, quote.user_id, "00000000-0000-0000-0000-000000000000");
        const check = checkOneTapLimits(quote.usd_micros, spent, { perTradeMicros: grant.per_trade_micros, perDayMicros: grant.per_day_micros });
        if (!check.ok) throw new ApiError("limit_exceeded", check.reason === "per_trade" ? "Over your 1-tap limit per bet" : "Over your 1-tap limit for today");
      }
      if (quote.side === "buy") {
        const available = await this.ledger(quote.user_id, db);
        if (available < quote.usd_micros) {
          const need = quote.usd_micros - available;
          throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: quote.usd_micros.toString() });
        }
      } else {
        const pos = await getPosition(db, quote.user_id, quote.market_id, quote.outcome);
        if (!pos || pos.shares < quote.shares) throw invalid("You don't have that many shares");
      }
      const created = await insertOrder(db, {
        userId: quote.user_id,
        marketId: quote.market_id,
        quoteId: quote.id,
        idempotencyKey: input.idempotencyKey,
        outcome: quote.outcome,
        side: quote.side,
        usd: quote.usd_micros,
        sharesEst: quote.shares,
        venueId: quote.venue_id,
        meta: { kind: "trade", venueMarketDbId: quote.payload.venueMarketDbId ?? quote.market_id, slippageBps: quote.payload.slippageBps, limit: quote.payload.limit, demo: true, ...(paper ? { paper: true } : {}), signedBy: auto ? "session" : "device" },
        copiedFromUserId: input.copiedFromUserId ?? null,
      });
      if (!created) return (await getOrderByKey(db, quote.user_id, input.idempotencyKey))!;
      const placing = await updateOrder(db, created, { state: "PLACING", legs: [paper ? paperLeg() : demoLeg()] }, { step: paper ? "paper_fill" : "demo_fill", demo: true, ...(paper ? { paper: true } : {}) });
      const filled = await updateOrder(
        db,
        placing,
        { state: "FILLED", sharesFilled: quote.shares, usdFilled: quote.usd_micros, avgPrice: quote.avg_price_micros },
        { demo: true, shares: quote.shares.toString(), usd: quote.usd_micros.toString() },
      );
      await applyFillToPosition(db, { userId: quote.user_id, marketId: quote.market_id, outcome: quote.outcome, venueId: quote.venue_id, side: quote.side, shares: quote.shares, usd: quote.usd_micros });
      return updateOrder(db, filled, { state: "RECONCILED" }, { demo: true });
    });
  }
}
