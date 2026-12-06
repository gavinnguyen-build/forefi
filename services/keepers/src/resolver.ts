import type { Outcome } from "@forefi/shared-types";
import { type Db, withTx } from "./db.js";
import { Backoff, type ExecutorClient } from "./executor.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { notifyOnce, publishNotification, type Publisher, withAdvisoryLock } from "./notify.js";

export interface ResolverDeps {
  db: Db;
  executor: ExecutorClient;
  pub?: Publisher | null;
  now?: () => Date;
  log?: Logger;
  backoff?: Backoff;
}

/**
 * Crew markets (SPEC §11, §19.8). The creator proposes an answer; the app runs
 * a 24h dispute window off chain. Only when the deadline has passed and no
 * dispute is open does the keeper ask the executor to send the creator's
 * `resolve`. Then the market is marked resolved, which hands it to the redeem
 * keeper.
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
      try {
        const r = await deps.executor.resolveCrewMarket(row.market_id, outcome);
        await withTx(deps.db, async (tx) => {
          await tx.query(`update pm_amm_markets set outcome = $2, resolved_tx = coalesce(resolved_tx, $3) where market_id = $1`, [
            row.market_id, outcome, r.tx,
          ]);
          const m = await tx.query<{ event_id: string }>(
            `update markets set status = 'resolved', result = $2, updated_at = $3 where id = $1 returning event_id`,
            [row.market_id, outcome, now],
          );
          const eventId = m.rows[0]?.event_id;
          if (eventId) {
            // The event is resolved once all of its answers are.
            await tx.query(
              `update events set status = 'resolved', updated_at = $2
                where id = $1 and not exists (select 1 from markets where event_id = $1 and status <> 'resolved')`,
              [eventId, now],
            );
          }
          await tx.query(`insert into audit_log (actor, action, detail, ts) values ('keeper', 'crew_resolve', $1::jsonb, $2)`, [
            JSON.stringify({ marketId: row.market_id, outcome, tx: r.tx }), now,
          ]);
        });
        backoff.clear(row.market_id);
        out.resolved++;
      } catch (e) {
        backoff.fail(row.market_id, now.getTime());
        out.failed++;
        log.warn("crew resolve failed; will retry", { marketId: row.market_id, error: errMsg(e) });
      }
    });
  }
  return out;
}

/** Trading stopped and the creator has not picked an answer → one nudge per event. */
export async function nudgeCreators(deps: Pick<ResolverDeps, "db" | "pub" | "now">): Promise<{ notified: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const r = await deps.db.query<{ creator_id: string; event_id: string; market_id: string; title: string }>(
    `select distinct on (m.event_id) pm.creator_id, m.event_id, m.id as market_id, e.title
       from pm_amm_markets pm
       join markets m on m.id = pm.market_id
       join events e on e.id = m.event_id
      where pm.proposed_outcome is null and pm.outcome is null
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

export async function runResolver(deps: ResolverDeps): Promise<{ resolved: number; failed: number; notified: number }> {
  const a = await resolveDue(deps);
  const b = await nudgeCreators(deps);
  return { ...a, ...b };
}
