import type { Outcome } from "@forefi/shared-types";
import { type Db, type Tx, toJson, withTx } from "./db.js";
import { Backoff, type ExecutorClient, type SettleAction } from "./executor.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { notifyOnce, publishNotification, type Publisher, withAdvisoryLock } from "./notify.js";
import { decideThreshold, formatPythPrice, MAX_PRICE_SKEW_SECS, type PriceSource } from "./pyth.js";

/** Default time after `resultBy` (else trading close) before a market nobody settled is cancelled. */
export const DEFAULT_GRACE_MS = 24 * 3_600_000;

export interface ResolverDeps {
  db: Db;
  executor: ExecutorClient;
  pub?: Publisher | null;
  now?: () => Date;
  log?: Logger;
  backoff?: Backoff;
  /** Pyth (Hermes). null/undefined = price markets wait (and expire after the grace). */
  prices?: PriceSource | null;
  /** Grace after resultBy before expiry → cancel. */
  graceMs?: number;
}

// ───────────────────────── decision (pure) ─────────────────────────

export interface CrewState {
  mode: "oracle" | "source" | "manual";
  closeTime: Date | null;
  /** When the creator said the result would be known (CreateMarketReq.resultBy). */
  resultBy: Date | null;
  proposed: Outcome | null;
  disputeDeadline: Date | null;
  openDisputes: number;
  outcome: Outcome | null;
}
export type CrewAction =
  | { kind: "wait"; why: "settled" | "trading" | "dispute_window" | "disputed" | "awaiting_result" | "no_deadline" }
  | { kind: "oracle" }
  | { kind: "resolve"; outcome: Outcome }
  | { kind: "cancel" };

/**
 * What the resolver keeper does with one crew market now (docs/DECISIONS.md D2):
 *  - a proposal (creator, or an upheld dispute) stands once its 24h dispute window passed with
 *    no open dispute → resolve; while a dispute is open the admin decides — never expires;
 *  - a price-feed market settles from Pyth as soon as trading stops;
 *  - nothing settled by `resultBy` (else close) + grace → cancel (group: every answer NO;
 *    Yes/No: NO, as the market rules say).
 */
export function decideCrew(s: CrewState, now: Date, graceMs = DEFAULT_GRACE_MS): CrewAction {
  if (s.outcome) return { kind: "wait", why: "settled" };
  if (!s.closeTime || s.closeTime.getTime() > now.getTime()) return { kind: "wait", why: "trading" };
  if (s.proposed) {
    if (s.openDisputes > 0) return { kind: "wait", why: "disputed" };
    if (!s.disputeDeadline) return { kind: "wait", why: "no_deadline" };
    return s.disputeDeadline.getTime() <= now.getTime() ? { kind: "resolve", outcome: s.proposed } : { kind: "wait", why: "dispute_window" };
  }
  const base = s.resultBy && s.resultBy.getTime() > s.closeTime.getTime() ? s.resultBy : s.closeTime;
  if (now.getTime() >= base.getTime() + graceMs) return { kind: "cancel" };
  return s.mode === "oracle" ? { kind: "oracle" } : { kind: "wait", why: "awaiting_result" };
}

// ───────────────────────── bookkeeping ─────────────────────────

/**
 * Writes the settlement after the executor confirmed it on chain. On-chain groups
 * (markets.meta.groupAddress) settle as a whole: the winning answer YES, every other answer NO;
 * a cancel makes every answer NO.
 */
async function markSettled(
  tx: Tx,
  p: { marketId: string; action: SettleAction; kind: "resolved" | "cancelled" | "expired"; detail: Record<string, unknown>; sig: string | null; now: Date },
): Promise<void> {
  const m = await tx.query<{ event_id: string; group: string | null }>("select event_id, meta->>'groupAddress' as group from markets where id = $1", [p.marketId]);
  const eventId = m.rows[0]?.event_id;
  const isGroup = !!m.rows[0]?.group;
  const legs = isGroup
    ? (await tx.query<{ id: string }>("select id from markets where event_id = $1 and meta->>'groupAddress' = $2", [eventId, m.rows[0]!.group])).rows.map((r) => r.id)
    : [p.marketId];
  for (const id of legs) {
    const result: Outcome = p.action === "cancel" ? "no" : id === p.marketId ? p.action : "no";
    await tx.query(
      `update pm_amm_markets set outcome = coalesce(outcome, $2), resolved_tx = coalesce(resolved_tx, $3), settle_kind = coalesce(settle_kind, $4),
              settle_detail = settle_detail || $5::jsonb
        where market_id = $1`,
      [id, result, p.sig, p.kind, toJson(p.detail)],
    );
    await tx.query(`update markets set status = 'resolved', result = $2, updated_at = $3 where id = $1`, [id, result, p.now]);
  }
  if (eventId) {
    // The event is resolved once all of its answers are.
    await tx.query(
      `update events set status = 'resolved', updated_at = $2
        where id = $1 and not exists (select 1 from markets where event_id = $1 and status <> 'resolved')`,
      [eventId, p.now],
    );
  }
  await tx.query(`insert into audit_log (actor, action, detail, ts) values ('keeper', 'crew_resolve', $1::jsonb, $2)`, [
    toJson({ marketId: p.marketId, action: p.action, kind: p.kind, tx: p.sig, legs, ...p.detail }),
    p.now,
  ]);
}

async function settle(
  deps: ResolverDeps,
  backoff: Backoff,
  log: Logger,
  now: Date,
  marketId: string,
  action: SettleAction,
  kind: "resolved" | "cancelled" | "expired",
  detail: Record<string, unknown>,
): Promise<boolean> {
  try {
    const r = await deps.executor.resolveCrewMarket(marketId, action);
    await withTx(deps.db, (tx) => markSettled(tx, { marketId, action, kind, detail, sig: r.tx, now }));
    backoff.clear(marketId);
    return true;
  } catch (e) {
    backoff.fail(marketId, now.getTime());
    log.warn("crew settle failed; will retry", { marketId, action, error: errMsg(e) });
    return false;
  }
}

// ───────────────────────── source: proposal + dispute window ─────────────────────────

/**
 * Crew markets (SPEC §11, §19.8). The creator proposes an answer; the app runs
 * a 24h dispute window off chain. Only when the deadline has passed and no
 * dispute is open does the keeper ask the executor to send `resolve` (signed by
 * Forefi's market authority, docs/DECISIONS.md D1). Then the market is marked
 * resolved, which hands it to the redeem keeper. An admin decision on a dispute
 * (apps/admin) rewrites `proposed_outcome` and closes the dispute; this picks it up.
 */
export async function resolveDue(deps: ResolverDeps): Promise<{ resolved: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? silentLogger;
  const backoff = deps.backoff ?? new Backoff();
  const out = { resolved: 0, failed: 0 };

  const dueSql = `
    select pm.market_id, pm.proposed_outcome
      from pm_amm_markets pm join markets m on m.id = pm.market_id
     where pm.proposed_outcome is not null and pm.outcome is null
       and pm.dispute_deadline is not null and pm.dispute_deadline <= $1
       and m.status in ('open','closed')
       and not exists (select 1 from disputes d where d.market_id = pm.market_id and d.status = 'open')`;
  const due = await deps.db.query<{ market_id: string; proposed_outcome: Outcome }>(`${dueSql} order by pm.dispute_deadline limit 100`, [now]);

  for (const row of due.rows) {
    if (!backoff.ready(row.market_id, now.getTime())) continue;
    await withAdvisoryLock(deps.db, `resolve:${row.market_id}`, async () => {
      // Re-read under the lock: a dispute may have been filed, or another keeper finished.
      const still = await deps.db.query<{ proposed_outcome: Outcome }>(`${dueSql} and pm.market_id = $2`, [now, row.market_id]);
      const outcome = still.rows[0]?.proposed_outcome;
      if (!outcome) return;
      const ok = await settle(deps, backoff, log, now, row.market_id, outcome, "resolved", { source: "proposal" });
      if (ok) out.resolved++;
      else out.failed++;
    });
  }
  return out;
}

// ───────────────────────── price feed: Pyth ─────────────────────────

interface SettledByFeed {
  kind: "price_feed";
  symbol: string;
  op: ">" | "<";
  value: string;
}

/**
 * Price-feed markets: once trading stopped, read the Pyth price for the declared symbol at the
 * market's close time (the declared observation time; trading is closed by then so nobody trades
 * on the answer) and resolve YES/NO by integer comparison with the declared level.
 */
export async function resolveOracleDue(deps: ResolverDeps): Promise<{ resolved: number; failed: number; waiting: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? silentLogger;
  const backoff = deps.backoff ?? new Backoff();
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const out = { resolved: 0, failed: 0, waiting: 0 };
  if (!deps.prices) return out;

  const r = await deps.db.query<{ market_id: string; close_time: Date; detail: { settledBy?: SettledByFeed; resultBy?: string | null } }>(
    `select pm.market_id, m.close_time, pm.resolution_detail as detail
       from pm_amm_markets pm join markets m on m.id = pm.market_id
      where pm.resolution_mode = 'oracle' and pm.outcome is null and pm.proposed_outcome is null
        and m.status in ('open','closed') and m.close_time is not null and m.close_time <= $1
      order by m.close_time limit 100`,
    [now],
  );
  for (const row of r.rows) {
    if (!backoff.ready(row.market_id, now.getTime())) continue;
    const sb = row.detail?.settledBy;
    const action = decideCrew(
      { mode: "oracle", closeTime: row.close_time, resultBy: row.detail?.resultBy ? new Date(row.detail.resultBy) : null, proposed: null, disputeDeadline: null, openDisputes: 0, outcome: null },
      now,
      graceMs,
    );
    if (action.kind !== "oracle" || !sb || sb.kind !== "price_feed") continue; // expiry is handled by expireDue
    await withAdvisoryLock(deps.db, `resolve:${row.market_id}`, async () => {
      const t = Math.floor(row.close_time.getTime() / 1000);
      let feedId: string | null;
      let price;
      try {
        feedId = await deps.prices!.feedId(sb.symbol);
        price = feedId ? await deps.prices!.priceAt(feedId, t) : null;
      } catch (e) {
        backoff.fail(row.market_id, now.getTime());
        out.failed++;
        log.warn("pyth read failed; will retry", { marketId: row.market_id, error: errMsg(e) });
        return;
      }
      if (!feedId || !price || Math.abs(price.publishTime - t) > MAX_PRICE_SKEW_SECS) {
        out.waiting++;
        backoff.fail(row.market_id, now.getTime());
        if (!feedId) log.warn("no Pyth feed for symbol; market will expire", { marketId: row.market_id, symbol: sb.symbol });
        return;
      }
      const outcome = decideThreshold(price, sb.op, sb.value);
      const detail = {
        source: "pyth",
        feedId,
        symbol: sb.symbol,
        op: sb.op,
        threshold: sb.value,
        price: price.price.toString(),
        expo: price.expo,
        conf: price.conf.toString(),
        priceText: formatPythPrice(price.price, price.expo),
        publishTime: price.publishTime,
        observedFor: t,
      };
      const ok = await settle(deps, backoff, log, now, row.market_id, outcome, "resolved", detail);
      if (ok) out.resolved++;
      else out.failed++;
    });
  }
  return out;
}

// ───────────────────────── expiry → cancel ─────────────────────────

/**
 * Nobody settled by `resultBy` (else close) + grace, and no proposal is pending: cancel.
 * Only markets whose on-chain authority is Forefi's (not the creator) — older markets cannot be
 * settled by the keeper. One executor call per on-chain group.
 */
export async function expireDue(deps: ResolverDeps): Promise<{ cancelled: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? silentLogger;
  const backoff = deps.backoff ?? new Backoff();
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const out = { cancelled: 0, failed: 0 };
  const r = await deps.db.query<{ market_id: string; event_id: string; mode: CrewState["mode"]; close_time: Date; result_by: string | null; grp: string | null }>(
    `select pm.market_id, m.event_id, pm.resolution_mode as mode, m.close_time, pm.resolution_detail->>'resultBy' as result_by, m.meta->>'groupAddress' as grp
       from pm_amm_markets pm join markets m on m.id = pm.market_id
      where pm.outcome is null and pm.proposed_outcome is null
        and m.status in ('open','closed') and m.close_time is not null and m.close_time <= $1
        and pm.authority is not null
        and pm.authority is distinct from (select w.address from wallets w where w.user_id = pm.creator_id limit 1)
      order by m.close_time, m.sort_order limit 200`,
    [now],
  );
  const doneGroups = new Set<string>();
  for (const row of r.rows) {
    if (row.grp && doneGroups.has(row.grp)) continue;
    const action = decideCrew(
      { mode: row.mode, closeTime: row.close_time, resultBy: row.result_by ? new Date(row.result_by) : null, proposed: null, disputeDeadline: null, openDisputes: 0, outcome: null },
      now,
      graceMs,
    );
    if (action.kind !== "cancel" || !backoff.ready(row.market_id, now.getTime())) continue;
    if (row.grp) {
      // A proposal on any answer of the group means someone is settling it: leave it to resolveDue.
      const proposed = await deps.db.query("select 1 from pm_amm_markets pm join markets m on m.id = pm.market_id where m.event_id = $1 and pm.proposed_outcome is not null limit 1", [row.event_id]);
      if (proposed.rowCount) continue;
      doneGroups.add(row.grp);
    }
    await withAdvisoryLock(deps.db, `resolve:${row.market_id}`, async () => {
      const still = await deps.db.query("select 1 from pm_amm_markets where market_id = $1 and outcome is null and proposed_outcome is null", [row.market_id]);
      if (!still.rowCount) return;
      const ok = await settle(deps, backoff, log, now, row.market_id, "cancel", row.grp ? "cancelled" : "expired", { source: "expiry", graceMs });
      if (ok) out.cancelled++;
      else out.failed++;
    });
  }
  return out;
}

// ───────────────────────── nudges ─────────────────────────

/** Trading stopped and the creator has not picked an answer → one nudge per event (source markets). */
export async function nudgeCreators(deps: Pick<ResolverDeps, "db" | "pub" | "now">): Promise<{ notified: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const r = await deps.db.query<{ creator_id: string; event_id: string; market_id: string; title: string }>(
    `select distinct on (m.event_id) pm.creator_id, m.event_id, m.id as market_id, e.title
       from pm_amm_markets pm
       join markets m on m.id = pm.market_id
       join events e on e.id = m.event_id
      where pm.proposed_outcome is null and pm.outcome is null
        and pm.resolution_mode <> 'oracle'
        and m.status in ('open','closed')
        and coalesce(m.close_time, e.close_time) <= $1
        and not exists (select 1 from notifications n
                         where n.user_id = pm.creator_id and n.kind = 'resolve_needed' and n.data->>'dedupe' = m.event_id::text)
      order by m.event_id, m.sort_order
      limit 200`,
    [now],
  );
  let notified = 0;
  for (const x of r.rows) {
    const n = await notifyOnce(
      deps.db,
      {
        userId: x.creator_id,
        kind: "resolve_needed",
        title: "Your market ended.",
        body: "Pick the answer.",
        data: { eventId: x.event_id, marketId: x.market_id, question: x.title, action: "view" },
      },
      x.event_id,
      now,
    );
    if (n) {
      notified++;
      await publishNotification(deps.pub ?? null, n);
    }
  }
  return { notified };
}

export async function runResolver(deps: ResolverDeps): Promise<{ resolved: number; failed: number; notified: number; oracle: number; cancelled: number }> {
  const a = await resolveDue(deps);
  const o = await resolveOracleDue(deps);
  const x = await expireDue(deps);
  const b = await nudgeCreators(deps);
  return { resolved: a.resolved, failed: a.failed + o.failed + x.failed, notified: b.notified, oracle: o.resolved, cancelled: x.cancelled };
}
