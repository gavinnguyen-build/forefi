/**
 * Postgres access (pg, no ORM). bigint columns map to JS bigint; jsonb written
 * by the executor goes through encodeJson/reviveJson so bigint survives.
 */
import type { MarketRef, Outcome, Side, VenueId } from "@forefi/shared-types";
import pg from "pg";
import { encodeJson, reviveJson } from "./json.js";
import { applyBuy, applySell, EMPTY_POSITION, type PositionState } from "./positions.js";
import { assertTransition, type DbOrderState } from "./states.js";

// int8 → bigint (money, shares, prices). Set once per process.
pg.types.setTypeParser(20, (v: string) => BigInt(v));

export type Pool = pg.Pool;
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export function createPool(databaseUrl: string, max = 10): Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max });
  pool.on("error", (err) => console.warn("[executor] pg pool:", err.message));
  return pool;
}

export async function withTx<T>(pool: Pool, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ───────────── rows ─────────────
export interface UserRow {
  id: string;
  handle: string;
  region: string | null;
}
export interface WalletRow {
  user_id: string;
  address: string;
  privy_wallet_id: string | null;
}
export interface SessionGrantRow {
  id: string;
  user_id: string;
  signer_id: string;
  per_trade_micros: bigint;
  per_day_micros: bigint;
  expires_at: Date;
}
export interface MarketRow {
  id: string;
  event_id: string;
  venue_id: VenueId;
  venue_market_id: string;
  venue_event_id: string;
  title: string;
  status: string;
  close_time: Date | null;
  meta: Record<string, unknown>;
  venue_enabled: boolean;
}
export interface QuoteRow {
  id: string;
  user_id: string;
  market_id: string;
  outcome: Outcome;
  side: Side;
  usd_micros: bigint;
  shares: bigint;
  avg_price_micros: bigint;
  fee_micros: bigint;
  venue_id: VenueId;
  candidates: unknown[];
  payload: QuotePayload;
  expires_at: Date;
  created_at: Date;
}
/** quotes.payload */
export interface QuotePayload {
  /** markets.id of the venue market actually quoted (may be a verified sibling of quotes.market_id). */
  venueMarketDbId: string;
  slippageBps: number;
  /** Worst acceptable result: min shares (buy) / min USDC (sell). */
  limit: bigint;
  /** The adapter's VenueQuote. */
  venueQuote: Record<string, unknown>;
  /** Demo mode only (demo.ts): priced from the DB for a demo market; filled by DemoBook, never by a venue. */
  demo?: boolean;
  /** Demo mode only (demo.ts): a paper trade — the demo user on a real market, priced at the venue's live quote, filled in the DB. */
  paper?: boolean;
}

export type OrderKind = "trade" | "crew_create" | "liquidity";
/** orders.quote — snapshot of the quote plus the executor's own bookkeeping. */
export interface OrderMeta {
  kind: OrderKind;
  venueMarketDbId: string;
  slippageBps: number;
  limit?: bigint;
  acceptPrice?: boolean;
  /** Who signs: the one-tap signer ("session") or the phone ("device"). */
  signedBy?: "session" | "device";
  /** BuildResult minus the transactions; passed back to adapter.getFill / submit. */
  built?: { venueOrderId?: string; payload?: Record<string, unknown> };
  rebuilds?: number;
  landedAt?: number;
  partialSince?: number;
  /** crew_create: what to rebuild with if the transaction expires. */
  crew?: CrewParams;
  needsSignatureReason?: string;
  /** Demo mode only (demo.ts): a demo market filled in the DB, never on chain. */
  demo?: boolean;
  /** Demo mode only (demo.ts): a paper trade on a real market (live price, no transaction). */
  paper?: boolean;
}
export interface CrewParams {
  name: string;
  answers: string[] | null;
  endTs: number;
  initialPriceBps: number;
  seed: bigint;
  marketIds: string[];
}
/** orders.legs[] */
export interface Leg {
  step: string;
  label: string;
  /** Unsigned transaction, base64. */
  tx: string;
  submitVia: "rpc" | "venue" | "simulated";
  signedTx?: string;
  signature?: string;
  signedAt?: string;
  /** Written BEFORE the broadcast (CLAUDE.md #6). */
  sentAt?: string;
  sends?: number;
  confirmed?: boolean;
  /** The transaction is on chain: funds may have left the wallet. */
  landed?: boolean;
  venue_order_id?: string;
  /**
   * A second required signer the executor adds AFTER the user signed (never before):
   * "pm_amm_authority" = Forefi's pm-AMM market authority (signer/authority.ts, docs/DECISIONS.md D1).
   */
  cosigner?: "pm_amm_authority";
  /** Demo mode only (demo.ts): filled in the DB, no transaction was built, signed or sent. */
  demo?: boolean;
  /** Demo mode only (demo.ts): a paper trade on a real market. */
  paper?: boolean;
  at: string;
}
export interface OrderRow {
  id: string;
  user_id: string;
  market_id: string;
  quote_id: string | null;
  idempotency_key: string;
  outcome: Outcome;
  side: Side;
  usd_micros: bigint;
  shares_est: bigint;
  shares_filled: bigint;
  usd_filled_micros: bigint;
  avg_price_micros: bigint | null;
  venue_id: VenueId;
  state: DbOrderState;
  quote: OrderMeta;
  legs: Leg[];
  error: string | null;
  copied_from_user_id: string | null;
  attempts: number;
  locked_until: Date | null;
  created_at: Date;
  updated_at: Date;
}
export interface PositionRow {
  user_id: string;
  market_id: string;
  outcome: Outcome;
  venue_id: VenueId;
  shares: bigint;
  cost_micros: bigint;
  realized_pnl_micros: bigint;
}
export interface WithdrawalRow {
  id: string;
  user_id: string;
  to_address: string;
  amount_micros: bigint;
  status: "awaiting_signature" | "sent" | "done" | "failed";
  tx: string | null;
  created_at: Date;
}
export interface PmAmmMarketRow {
  market_id: string;
  creator_id: string;
  onchain_address: string | null;
  seed_micros: bigint;
  outcome: Outcome | null;
  resolved_tx: string | null;
  create_tx: string | null;
  /** On-chain market authority (migration 0004); null on rows written before it. */
  authority: string | null;
}

function reviveOrder(row: OrderRow): OrderRow {
  return { ...row, quote: reviveJson<OrderMeta>(row.quote), legs: row.legs ?? [] };
}
function reviveQuote(row: QuoteRow): QuoteRow {
  return { ...row, payload: reviveJson<QuotePayload>(row.payload) };
}

// ───────────── users / wallets / grants ─────────────
export async function getUser(db: Queryable, userId: string): Promise<UserRow | null> {
  const r = await db.query<UserRow>("select id, handle, region from users where id = $1", [userId]);
  return r.rows[0] ?? null;
}

export async function getWallet(db: Queryable, userId: string): Promise<WalletRow | null> {
  const r = await db.query<WalletRow>("select user_id, address, privy_wallet_id from wallets where user_id = $1 and chain = 'solana'", [userId]);
  return r.rows[0] ?? null;
}

export async function getActiveGrant(db: Queryable, userId: string): Promise<SessionGrantRow | null> {
  const r = await db.query<SessionGrantRow>(
    `select id, user_id, signer_id, per_trade_micros, per_day_micros, expires_at
       from session_grants
      where user_id = $1 and revoked_at is null and expires_at > now()
      order by created_at desc limit 1`,
    [userId],
  );
  return r.rows[0] ?? null;
}

// ───────────── markets ─────────────
const MARKET_COLS = `m.id, m.event_id, m.venue_id, m.venue_market_id, e.venue_event_id, m.title, m.status, m.close_time, m.meta, v.enabled as venue_enabled`;
const MARKET_FROM = `markets m join events e on e.id = m.event_id join venues v on v.id = m.venue_id`;

export async function getMarket(db: Queryable, marketId: string): Promise<MarketRow | null> {
  const r = await db.query<MarketRow>(`select ${MARKET_COLS} from ${MARKET_FROM} where m.id = $1`, [marketId]);
  return r.rows[0] ?? null;
}

/**
 * Other markets that may be routed to instead of `marketId`: same group, and
 * BOTH memberships have verdict 'same' and a verifier (CLAUDE.md #7). Nothing else.
 */
export async function getVerifiedSiblings(db: Queryable, marketId: string): Promise<MarketRow[]> {
  const r = await db.query<MarketRow>(
    `select ${MARKET_COLS}
       from market_group_members a
       join market_group_members b on b.group_id = a.group_id and b.market_id <> a.market_id
       join ${MARKET_FROM} on m.id = b.market_id
      where a.market_id = $1
        and a.verdict = 'same' and a.verified_by is not null
        and b.verdict = 'same' and b.verified_by is not null`,
    [marketId],
  );
  return r.rows;
}

export function marketRef(m: MarketRow): MarketRef {
  return { venueMarketId: m.venue_market_id, venueEventId: m.venue_event_id, meta: m.meta ?? {} };
}

// ───────────── quotes ─────────────
export interface NewQuote {
  userId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  usd: bigint;
  shares: bigint;
  avgPrice: bigint;
  fee: bigint;
  venueId: VenueId;
  candidates: unknown[];
  payload: QuotePayload;
  expiresAt: Date;
}

export async function insertQuote(db: Queryable, q: NewQuote): Promise<QuoteRow> {
  const r = await db.query<QuoteRow>(
    `insert into quotes (user_id, market_id, outcome, side, usd_micros, shares, avg_price_micros, fee_micros, venue_id, candidates, payload, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12) returning *`,
    [q.userId, q.marketId, q.outcome, q.side, q.usd.toString(), q.shares.toString(), q.avgPrice.toString(), q.fee.toString(), q.venueId, encodeJson(q.candidates), encodeJson(q.payload), q.expiresAt],
  );
  return reviveQuote(r.rows[0]!);
}

export async function getQuote(db: Queryable, id: string): Promise<QuoteRow | null> {
  const r = await db.query<QuoteRow>("select * from quotes where id = $1", [id]);
  return r.rows[0] ? reviveQuote(r.rows[0]) : null;
}

// ───────────── orders ─────────────
export interface NewOrder {
  userId: string;
  marketId: string;
  quoteId: string | null;
  idempotencyKey: string;
  outcome: Outcome;
  side: Side;
  usd: bigint;
  sharesEst: bigint;
  venueId: VenueId;
  meta: OrderMeta;
  legs?: Leg[];
  copiedFromUserId?: string | null;
}

/** Inserts in ACCEPTED; returns null when (user, idempotency key) already exists. */
export async function insertOrder(db: Queryable, o: NewOrder): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>(
    `insert into orders (user_id, market_id, quote_id, idempotency_key, outcome, side, usd_micros, shares_est, venue_id, state, quote, legs, copied_from_user_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACCEPTED',$10::jsonb,$11::jsonb,$12)
     on conflict (user_id, idempotency_key) do nothing returning *`,
    [o.userId, o.marketId, o.quoteId, o.idempotencyKey, o.outcome, o.side, o.usd.toString(), o.sharesEst.toString(), o.venueId, encodeJson(o.meta), encodeJson(o.legs ?? []), o.copiedFromUserId ?? null],
  );
  const row = r.rows[0];
  if (!row) return null;
  await insertOrderEvent(db, row.id, "ACCEPTED", { kind: o.meta.kind });
  return reviveOrder(row);
}

export async function getOrder(db: Queryable, id: string): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>("select * from orders where id = $1", [id]);
  return r.rows[0] ? reviveOrder(r.rows[0]) : null;
}

export async function getOrderByKey(db: Queryable, userId: string, idempotencyKey: string): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>("select * from orders where user_id = $1 and idempotency_key = $2", [userId, idempotencyKey]);
  return r.rows[0] ? reviveOrder(r.rows[0]) : null;
}

export async function insertOrderEvent(db: Queryable, orderId: string, state: string, detail: Record<string, unknown> = {}): Promise<void> {
  await db.query("insert into order_events (order_id, state, detail) values ($1, $2, $3::jsonb)", [orderId, state, encodeJson(detail)]);
}

const WORKABLE = `(state in ('ACCEPTED','PLACING','PARTIAL','FILLED','REFUNDING') or (state = 'FAILED' and legs @> '[{"landed":true}]'::jsonb))`;

/** Claims one order for this worker; null when it is not workable or someone else holds it. */
export async function claimOrder(db: Queryable, id: string, lockMs: number): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>(
    `update orders set locked_until = now() + ($2::int * interval '1 millisecond')
      where id = (select id from orders where id = $1 and ${WORKABLE} and (locked_until is null or locked_until < now()) for update skip locked)
      returning *`,
    [id, lockMs],
  );
  return r.rows[0] ? reviveOrder(r.rows[0]) : null;
}

/** Claims up to `limit` workable orders (FOR UPDATE SKIP LOCKED + locked_until). */
export async function claimWork(db: Queryable, limit: number, lockMs: number): Promise<OrderRow[]> {
  const r = await db.query<OrderRow>(
    `update orders set locked_until = now() + ($2::int * interval '1 millisecond')
      where id in (select id from orders where ${WORKABLE} and (locked_until is null or locked_until < now())
                    order by updated_at limit $1 for update skip locked)
      returning *`,
    [limit, lockMs],
  );
  return r.rows.map(reviveOrder);
}

/** Releases the worker lock; `delayMs` keeps the order parked until the next poll. */
export async function releaseOrder(db: Queryable, id: string, delayMs: number | null): Promise<void> {
  if (delayMs && delayMs > 0) {
    await db.query("update orders set locked_until = now() + ($2::int * interval '1 millisecond') where id = $1", [id, Math.ceil(delayMs)]);
  } else {
    await db.query("update orders set locked_until = null where id = $1", [id]);
  }
}

/** Another writer changed the order since we read it. */
export class StaleOrder extends Error {
  constructor(id: string) {
    super(`order ${id} changed underneath this worker`);
    this.name = "StaleOrder";
  }
}

export interface OrderPatch {
  state?: DbOrderState;
  legs?: Leg[];
  meta?: OrderMeta;
  error?: string | null;
  sharesFilled?: bigint;
  usdFilled?: bigint;
  avgPrice?: bigint | null;
  attempts?: number;
}

/**
 * The single write path for order changes: compare-and-set on the current
 * state, plus an order_events row. Call it BEFORE the side effect it describes.
 */
export async function updateOrder(db: Queryable, cur: OrderRow, patch: OrderPatch, event?: Record<string, unknown>): Promise<OrderRow> {
  const next = patch.state ?? cur.state;
  if (next !== cur.state) assertTransition(cur.state, next);
  const sets: string[] = ["updated_at = now()"];
  const vals: unknown[] = [cur.id, cur.state];
  const add = (col: string, v: unknown, cast = "") => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}${cast}`);
  };
  if (patch.state !== undefined) add("state", patch.state);
  if (patch.legs !== undefined) add("legs", encodeJson(patch.legs), "::jsonb");
  if (patch.meta !== undefined) add("quote", encodeJson(patch.meta), "::jsonb");
  if (patch.error !== undefined) add("error", patch.error);
  if (patch.sharesFilled !== undefined) add("shares_filled", patch.sharesFilled.toString());
  if (patch.usdFilled !== undefined) add("usd_filled_micros", patch.usdFilled.toString());
  if (patch.avgPrice !== undefined) add("avg_price_micros", patch.avgPrice === null ? null : patch.avgPrice.toString());
  if (patch.attempts !== undefined) add("attempts", patch.attempts);
  const r = await db.query<OrderRow>(`update orders set ${sets.join(", ")} where id = $1 and state = $2 returning *`, vals);
  const row = r.rows[0];
  if (!row) throw new StaleOrder(cur.id);
  if (event || patch.state !== undefined) await insertOrderEvent(db, cur.id, next, event ?? {});
  return reviveOrder(row);
}

/** Buy-side spend still held by running orders, per venue. */
export async function reservedByVenue(db: Queryable, userId: string): Promise<Map<string, bigint>> {
  const r = await db.query<{ venue_id: string; total: string }>(
    `select venue_id, coalesce(sum(usd_micros), 0)::text as total from orders
      where user_id = $1 and side = 'buy' and state in ('ACCEPTED','PLACING')
        and not (legs @> '[{"landed":true}]'::jsonb)
      group by venue_id`,
    [userId],
  );
  return new Map(r.rows.map((x) => [x.venue_id, BigInt(x.total)]));
}

/** Shares already committed to running sell orders of one position. */
export async function reservedShares(db: Queryable, userId: string, marketId: string, outcome: Outcome): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `select coalesce(sum(shares_est - shares_filled), 0)::text as total from orders
      where user_id = $1 and market_id = $2 and outcome = $3 and side = 'sell'
        and state in ('ACCEPTED','NEEDS_SIGNATURE','PLACING','PARTIAL')`,
    [userId, marketId, outcome],
  );
  return BigInt(r.rows[0]?.total ?? "0");
}

/** Rolling 24h spend that went (or is going) through the one-tap signer. */
export async function oneTapSpent24h(db: Queryable, userId: string, excludeOrderId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `select coalesce(sum(usd_micros), 0)::text as total from orders
      where user_id = $1 and side = 'buy' and id <> $2
        and created_at > now() - interval '24 hours'
        and state not in ('FAILED','REFUNDED','NEEDS_SIGNATURE')
        and coalesce(quote->>'signedBy', 'session') <> 'device'`,
    [userId, excludeOrderId],
  );
  return BigInt(r.rows[0]?.total ?? "0");
}

/** Orders left waiting for a device signature for too long. */
export async function staleNeedsSignature(db: Queryable, ttlMs: number): Promise<OrderRow[]> {
  const r = await db.query<OrderRow>(
    `select * from orders where state = 'NEEDS_SIGNATURE' and updated_at < now() - ($1::int * interval '1 millisecond') limit 20`,
    [ttlMs],
  );
  return r.rows.map(reviveOrder);
}

// ───────────── positions ─────────────
export async function getPosition(db: Queryable, userId: string, marketId: string, outcome: Outcome): Promise<PositionRow | null> {
  const r = await db.query<PositionRow>("select * from positions where user_id = $1 and market_id = $2 and outcome = $3", [userId, marketId, outcome]);
  return r.rows[0] ?? null;
}

/** Applies one fill delta to the position row. Must run inside the order's transaction. */
export async function applyFillToPosition(
  db: Queryable,
  p: { userId: string; marketId: string; outcome: Outcome; venueId: VenueId; side: Side; shares: bigint; usd: bigint },
): Promise<PositionState> {
  // `for update` locks nothing while the row does not exist yet: two first fills would both start
  // from an empty position and the second upsert would overwrite the first. Serialize per position.
  await db.query("select pg_advisory_xact_lock(hashtext($1))", [`position:${p.userId}:${p.marketId}:${p.outcome}`]);
  const r = await db.query<PositionRow>("select * from positions where user_id = $1 and market_id = $2 and outcome = $3 for update", [p.userId, p.marketId, p.outcome]);
  const row = r.rows[0];
  const cur: PositionState = row ? { shares: row.shares, cost: row.cost_micros, realized: row.realized_pnl_micros } : EMPTY_POSITION;
  const next = p.side === "buy" ? applyBuy(cur, p.shares, p.usd) : applySell(cur, p.shares, p.usd);
  // The venue is remembered while shares are held; a flat position may move.
  const venue = row && row.shares > 0n ? row.venue_id : p.venueId;
  await db.query(
    `insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros, realized_pnl_micros, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7, now())
     on conflict (user_id, market_id, outcome) do update
       set venue_id = excluded.venue_id, shares = excluded.shares, cost_micros = excluded.cost_micros,
           realized_pnl_micros = excluded.realized_pnl_micros, updated_at = now()`,
    [p.userId, p.marketId, p.outcome, venue, next.shares.toString(), next.cost.toString(), next.realized.toString()],
  );
  return next;
}

// ───────────── withdrawals ─────────────
export async function insertWithdrawal(db: Queryable, userId: string, toAddress: string, amount: bigint): Promise<WithdrawalRow> {
  const r = await db.query<WithdrawalRow>("insert into withdrawals (user_id, to_address, amount_micros) values ($1,$2,$3) returning *", [userId, toAddress, amount.toString()]);
  return r.rows[0]!;
}
export async function getWithdrawal(db: Queryable, id: string): Promise<WithdrawalRow | null> {
  const r = await db.query<WithdrawalRow>("select * from withdrawals where id = $1", [id]);
  return r.rows[0] ?? null;
}
/** Compare-and-set on status so a double POST cannot broadcast twice. */
export async function setWithdrawalStatus(db: Queryable, id: string, from: WithdrawalRow["status"], to: WithdrawalRow["status"], tx?: string): Promise<WithdrawalRow | null> {
  const r = await db.query<WithdrawalRow>("update withdrawals set status = $3, tx = coalesce($4, tx) where id = $1 and status = $2 returning *", [id, from, to, tx ?? null]);
  return r.rows[0] ?? null;
}
export async function sentWithdrawals(db: Queryable): Promise<WithdrawalRow[]> {
  const r = await db.query<WithdrawalRow>("select * from withdrawals where status = 'sent' and tx is not null order by created_at limit 20");
  return r.rows;
}
/** USDC promised to withdrawals that are signed or waiting for a signature (last 5 minutes). */
export async function pendingWithdrawals(db: Queryable, userId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `select coalesce(sum(amount_micros), 0)::text as total from withdrawals
      where user_id = $1 and status = 'sent' and created_at > now() - interval '5 minutes'`,
    [userId],
  );
  return BigInt(r.rows[0]?.total ?? "0");
}

// ───────────── pm-AMM ─────────────
export async function getPmAmmMarket(db: Queryable, marketId: string): Promise<PmAmmMarketRow | null> {
  const r = await db.query<PmAmmMarketRow>("select market_id, creator_id, onchain_address, seed_micros, outcome, resolved_tx, create_tx, authority from pm_amm_markets where market_id = $1", [marketId]);
  return r.rows[0] ?? null;
}

// ───────────── audit ─────────────
export async function insertAudit(db: Queryable, userId: string | null, action: string, detail: Record<string, unknown>): Promise<void> {
  await db.query("insert into audit_log (user_id, actor, action, detail) values ($1, 'executor', $2, $3::jsonb)", [userId, action, encodeJson(detail)]);
}

export async function findAudit(db: Queryable, action: string, key: string, value: string): Promise<Record<string, unknown> | null> {
  const r = await db.query<{ detail: Record<string, unknown> }>("select detail from audit_log where actor = 'executor' and action = $1 and detail->>$2 = $3 order by id desc limit 1", [action, key, value]);
  return r.rows[0]?.detail ?? null;
}
