import type { Db } from "./db.js";
import { Backoff, type ExecutorClient } from "./executor.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { withAdvisoryLock } from "./notify.js";

export interface SweepDeps {
  db: Db;
  executor: ExecutorClient;
  now?: () => Date;
  log?: Logger;
  backoff?: Backoff;
  /** A signal must be this old before we sweep (the payout has to land first). */
  settleDelayMs?: number;
  /** Signals older than this are forgotten. */
  lookbackMs?: number;
  /** Venues that pay out in JupUSD (SPEC §19.3). */
  venues?: string[];
}

/**
 * JupUSD → USDC (SPEC §19.3). A user is due when a redeem finished
 * (`audit_log.redeem_done`, written by the redeem keeper) or a sell filled on a
 * JupUSD venue after that user's last sweep. The sweep itself is the
 * executor's job; a `sweep` audit row is the watermark, so a second run in the
 * same state calls nobody.
 */
export async function runSweeper(deps: SweepDeps): Promise<{ swept: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? silentLogger;
  const backoff = deps.backoff ?? new Backoff();
  const delay = deps.settleDelayMs ?? 20_000;
  const lookback = deps.lookbackMs ?? 24 * 3_600_000;
  const venues = deps.venues ?? ["jupiter"];
  const out = { swept: 0, failed: 0 };

  const due = await deps.db.query<{ user_id: string; sig: Date }>(
    `with signals as (
       select a.user_id, a.ts
         from audit_log a
         join markets m on m.id = (a.detail->>'marketId')::uuid
        where a.actor = 'keeper' and a.action = 'redeem_done' and a.user_id is not null and m.venue_id = any($4::text[])
       union all
       select o.user_id, o.updated_at
         from orders o
        where o.side = 'sell' and o.venue_id = any($4::text[]) and o.state in ('FILLED','PARTIAL','RECONCILED')
     ), last_sweep as (
       select user_id, max(ts) as ts from audit_log where actor = 'keeper' and action = 'sweep' group by user_id
     )
     select s.user_id, max(s.ts) as sig
       from signals s left join last_sweep l on l.user_id = s.user_id
      where s.ts <= $1::timestamptz - ($2::bigint * interval '1 millisecond')
        and s.ts >  $1::timestamptz - ($3::bigint * interval '1 millisecond')
        and (l.ts is null or s.ts > l.ts)
      group by s.user_id
      order by min(s.ts)
      limit 200`,
    [now, String(delay), String(lookback), venues],
  );

  for (const { user_id, sig } of due.rows) {
    if (!backoff.ready(user_id, now.getTime())) continue;
    await withAdvisoryLock(deps.db, `sweep:${user_id}`, async () => {
      // Re-check under the lock: another keeper may have swept since we read the signals.
      const again = await deps.db.query(`select 1 from audit_log where actor = 'keeper' and action = 'sweep' and user_id = $1 and ts >= $2 limit 1`, [
        user_id, sig,
      ]);
      if (again.rowCount) return;
      try {
        const r = await deps.executor.sweep(user_id);
        await deps.db.query(`insert into audit_log (user_id, actor, action, detail, ts) values ($1, 'keeper', 'sweep', $2::jsonb, $3)`, [
          user_id, JSON.stringify({ tx: r.tx }), now,
        ]);
        backoff.clear(user_id);
        out.swept++;
      } catch (e) {
        backoff.fail(user_id, now.getTime());
        out.failed++;
        log.warn("sweep failed; will retry", { userId: user_id, error: errMsg(e) });
      }
    });
  }
  return out;
}
