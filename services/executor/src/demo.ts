/**
 * Demo mode (docs/DEMO_SCRIPT.md). Development only: refused when ENV/NODE_ENV is production.
 *
 * What it does, and nothing more:
 *  - Markets whose event is labelled `events.meta.demo = true` (World served by the local mock, demo crew
 *    markets loaded by `pnpm demo:seed`) are quoted from the price stored in the DB and filled in the DB.
 *    No transaction is built, signed or sent, and no signature is written: the order's only leg is
 *    `{step: "demo_fill", demo: true}`.
 *  - The demo user (`DEMO_USER_HANDLE`, default `tun`) gets a demo balance: `DEMO_START_BALANCE_MICROS`
 *    plus what their demo orders and demo settlements moved. When a developer's own funded wallet is set
 *    (`FOREFI_DEV_SIGNER_KEYPAIR`), the balance shown is that wallet's real balance instead, and demo trades
 *    only check against the demo ledger.
 *  - Real markets (Polymarket via Jupiter, pm-AMM on chain) never take this path, demo or not.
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
  updateOrder,
  withTx,
} from "./db.js";
import { ApiError, invalid } from "./errors.js";

export interface DemoConfig {
  /** Accelerates demo crew markets (keepers) and World mock rounds (world-mock). Informational here. */
  timeScale: number;
  /** users.handle of the one demo user (dev auth `Bearer dev:<handle>`). */
  userHandle: string;
  /** Starting demo balance in USDC micros. */
  startMicros: bigint;
  /** A developer's own funded wallet is configured: show its real balance, not the demo ledger. */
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

  /** The demo user's balance comes from the demo ledger (no dev wallet configured). */
  async usesLedger(userId: string, db: Queryable = this.pool): Promise<boolean> {
    return !this.cfg.realBalance && (await this.isDemoUser(userId, db));
  }

  async isDemoMarket(marketId: string, db: Queryable = this.pool): Promise<boolean> {
    const r = await db.query<{ demo: boolean }>(
      "select coalesce(e.meta->>'demo', '') = 'true' as demo from markets m join events e on e.id = m.event_id where m.id = $1",
      [marketId],
    );
    return r.rows[0]?.demo === true;
  }

  /** Start + demo sells − demo buys + demo winnings. Never below zero. */
  async ledger(userId: string, db: Queryable = this.pool): Promise<bigint> {
    const r = await db.query<{ net: string }>(
      `select (
         coalesce((select sum(case when o.side = 'sell' then o.usd_filled_micros else -o.usd_filled_micros end)
                     from orders o
                    where o.user_id = $1 and o.state in ('FILLED','PARTIAL','RECONCILED')
                      and o.legs @> '[{"demo":true}]'::jsonb), 0)
       + coalesce((select sum(st.payout_micros)
                     from settlements st join markets m on m.id = st.market_id join events e on e.id = m.event_id
                    where st.user_id = $1 and st.won and coalesce(e.meta->>'demo', '') = 'true'), 0)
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

  /** Fills a demo quote in the DB, every state written in order (ACCEPTED → PLACING → FILLED → RECONCILED). */
  async fill(quote: QuoteRow, input: { idempotencyKey: string; copiedFromUserId?: string | null }): Promise<OrderRow> {
    return withTx(this.pool, async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [quote.user_id]);
      const again = await getOrderByKey(db, quote.user_id, input.idempotencyKey);
      if (again) return again;
      if (!(await this.isDemoUser(quote.user_id, db)) || !(await this.isDemoMarket(quote.market_id, db))) {
        throw new ApiError("unavailable", "This demo market is only open to the demo account");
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
        meta: { kind: "trade", venueMarketDbId: quote.market_id, slippageBps: quote.payload.slippageBps, limit: quote.payload.limit, demo: true },
        copiedFromUserId: input.copiedFromUserId ?? null,
      });
      if (!created) return (await getOrderByKey(db, quote.user_id, input.idempotencyKey))!;
      const placing = await updateOrder(db, created, { state: "PLACING", legs: [demoLeg()] }, { step: "demo_fill", demo: true });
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
