import type { Queryable } from "./db";

export interface OrderRow {
  id: string;
  user_id: string;
  user_handle: string;
  market_id: string;
  market_title: string;
  event_title: string;
  venue_id: string;
  outcome: string;
  side: string;
  usd_micros: string;
  shares_est: string;
  shares_filled: string;
  usd_filled_micros: string;
  avg_price_micros: string | null;
  state: string;
  error: string | null;
  attempts: number;
  legs: unknown;
  idempotency_key: string;
  copied_from_user_id: string | null;
  locked_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface Leg {
  step: string;
  signature: string | null;
  venueOrderId: string | null;
  at: string | null;
  hasTx: boolean;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null;
}

/** orders.legs is `[{step, tx, signature, venue_order_id, at}]`; tolerate camelCase and junk. */
export function mapLegs(raw: unknown): Leg[] {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x))
    .map((x, i) => ({
      step: str(x.step) ?? `#${i + 1}`,
      signature: str(x.signature),
      venueOrderId: str(x.venue_order_id) ?? str(x.venueOrderId),
      at: str(x.at),
      hasTx: x.tx !== undefined && x.tx !== null && x.tx !== "",
    }));
}

/** The executor stores either a plain message or JSON like {"code":"price_moved",…}. */
export function errorSummary(error: string | null): string | null {
  const e = error?.trim();
  if (!e) return null;
  if (e.startsWith("{")) {
    try {
      const j = JSON.parse(e) as { code?: unknown; message?: unknown };
      const code = typeof j.code === "string" ? j.code : null;
      const msg = typeof j.message === "string" ? j.message : null;
      if (code || msg) return [code, msg].filter(Boolean).join(": ");
    } catch {
      /* fall through */
    }
  }
  return e;
}

export const STUCK_PLACING_MS = 5 * 60_000;

export function isStuck(o: { state: string; updated_at: Date }, now: Date): boolean {
  return o.state === "PLACING" && now.getTime() - o.updated_at.getTime() > STUCK_PLACING_MS;
}

export type StateTone = "good" | "bad" | "busy" | "idle";

export function stateTone(state: string): StateTone {
  if (state === "FILLED" || state === "RECONCILED") return "good";
  if (state === "FAILED" || state === "REFUNDING" || state === "REFUNDED") return "bad";
  if (state === "PLACING" || state === "PARTIAL" || state === "NEEDS_SIGNATURE" || state === "ACCEPTED") return "busy";
  return "idle";
}

const SELECT = `
  select o.id, o.user_id, u.handle as user_handle, o.market_id, m.title as market_title, e.title as event_title, o.venue_id,
         o.outcome, o.side, o.usd_micros::text as usd_micros, o.shares_est::text as shares_est, o.shares_filled::text as shares_filled,
         o.usd_filled_micros::text as usd_filled_micros, o.avg_price_micros::text as avg_price_micros,
         o.state, o.error, o.attempts, o.legs, o.idempotency_key, o.copied_from_user_id, o.locked_until, o.created_at, o.updated_at
    from orders o
    join users u on u.id = o.user_id
    join markets m on m.id = o.market_id
    join events e on e.id = m.event_id`;

export async function loadLatestOrders(db: Queryable, limit = 100): Promise<OrderRow[]> {
  return (await db.query<OrderRow>(`${SELECT} order by o.created_at desc limit $1`, [limit])).rows;
}

export async function loadOrder(db: Queryable, id: string): Promise<OrderRow | null> {
  return (await db.query<OrderRow>(`${SELECT} where o.id = $1`, [id])).rows[0] ?? null;
}

export interface OrderEventRow {
  id: string;
  state: string;
  detail: unknown;
  ts: Date;
}

export async function loadOrderEvents(db: Queryable, orderId: string): Promise<OrderEventRow[]> {
  return (await db.query<OrderEventRow>("select id::text as id, state, detail, ts from order_events where order_id = $1 order by id", [orderId])).rows;
}

export async function loadStateCounts24h(db: Queryable): Promise<{ state: string; n: number }[]> {
  return (
    await db.query<{ state: string; n: number }>(
      "select state, count(*)::int as n from orders where created_at > now() - interval '24 hours' group by state order by n desc, state",
    )
  ).rows;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
