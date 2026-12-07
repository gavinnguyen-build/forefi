/**
 * Demo mode (docs/DEMO_SCRIPT.md). Development only: refused when ENV/NODE_ENV is production.
 *
 * Settles demo crew markets — rows `pnpm demo:seed` loads with `events.meta.demo = true` and
 * `pm_amm_markets.resolution_detail.settledBy = {kind: "demo", outcome}` — on an accelerated clock.
 * They are not on chain, so settling them is a DB update only: no executor call, no transaction,
 * `resolved_tx` stays null and `settle_detail.source = "demo"`. The redeem keeper then turns positions
 * into settlements as for any resolved market (the executor's demo mode answers `{tx: null}` for them).
 *
 * The real resolver never touches these rows: their settledBy kind is "demo" (not price_feed / weather /
 * econ / sports), resolution_mode is "oracle" (no proposal, no nudge) and authority is null (no expiry).
 */
import { type Db, toJson, withTx } from "./db.js";
import { withAdvisoryLock } from "./notify.js";

export interface DemoSettings {
  timeScale: number;
}

function flag(v: string | undefined): boolean {
  return ["1", "true", "yes", "on", "t", "y"].includes((v ?? "").trim().toLowerCase());
}

export function isProduction(env: NodeJS.ProcessEnv): boolean {
  const e = (env.ENV ?? "").trim().toLowerCase();
  return e === "production" || e === "prod" || (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

/** null unless DEMO_MODE is on. Throws when DEMO_MODE is on in production: the process must not start. */
export function demoSettings(env: NodeJS.ProcessEnv = process.env): DemoSettings | null {
  if (!flag(env.DEMO_MODE)) return null;
  if (isProduction(env)) throw new Error("DEMO_MODE is refused when ENV/NODE_ENV is production");
  const scale = Number(env.DEMO_TIME_SCALE ?? "1");
  return { timeScale: Number.isFinite(scale) && scale >= 1 ? Math.floor(scale) : 1 };
}

/**
 * When a demo market is due on the accelerated clock: its real duration (close − created) divided by
 * the scale, counted from when it was created or when this keeper started, whichever is later — so a
 * fresh `pnpm demo:run` always gives the full (accelerated) window again.
 */
export function demoDueAt(createdAt: Date, closeTime: Date, scale: number, startedAt: Date): Date {
  const anchor = Math.max(createdAt.getTime(), startedAt.getTime());
  const span = Math.max(0, closeTime.getTime() - createdAt.getTime());
  return new Date(anchor + Math.floor(span / Math.max(1, scale)));
}

export interface DemoResolverDeps {
  db: Db;
  settings: DemoSettings;
  startedAt: Date;
  now?: () => Date;
}

export async function resolveDemoDue(deps: DemoResolverDeps): Promise<{ resolved: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const r = await deps.db.query<{ market_id: string; created_at: Date; close_time: Date; outcome: string | null }>(
    `select pm.market_id, pm.created_at, m.close_time, pm.resolution_detail->'settledBy'->>'outcome' as outcome
       from pm_amm_markets pm join markets m on m.id = pm.market_id join events e on e.id = m.event_id
      where pm.outcome is null and coalesce(e.meta->>'demo', '') = 'true'
        and pm.resolution_detail->'settledBy'->>'kind' = 'demo'
        and m.status in ('open','closed') and m.close_time is not null
      order by m.close_time limit 100`,
  );
  let resolved = 0;
  for (const row of r.rows) {
    if (row.outcome !== "yes" && row.outcome !== "no") continue;
    if (demoDueAt(row.created_at, row.close_time, deps.settings.timeScale, deps.startedAt).getTime() > now.getTime()) continue;
    const outcome = row.outcome;
    await withAdvisoryLock(deps.db, `resolve:${row.market_id}`, async () => {
      await withTx(deps.db, async (tx) => {
        const u = await tx.query(
          `update pm_amm_markets set outcome = $2, settle_kind = 'resolved', settle_detail = settle_detail || $3::jsonb
            where market_id = $1 and outcome is null returning market_id`,
          [row.market_id, outcome, toJson({ source: "demo", note: "Demo market: settled in the database by the demo keeper, not on chain", timeScale: deps.settings.timeScale, at: now.toISOString() })],
        );
        if (!u.rowCount) return;
        const m = await tx.query<{ event_id: string }>(
          `update markets set status = 'resolved', result = $2, close_time = least(close_time, $3), updated_at = $3 where id = $1 returning event_id`,
          [row.market_id, outcome, now],
        );
        const eventId = m.rows[0]?.event_id;
        if (eventId) {
          await tx.query(
            `update events set status = 'resolved', close_time = least(close_time, $2), updated_at = $2
              where id = $1 and not exists (select 1 from markets where event_id = $1 and status <> 'resolved')`,
            [eventId, now],
          );
        }
        await tx.query(`insert into audit_log (actor, action, detail, ts) values ('keeper:demo', 'demo_crew_resolve', $1::jsonb, $2)`, [
          toJson({ marketId: row.market_id, outcome, demo: true, tx: null }),
          now,
        ]);
        resolved++;
      });
    });
  }
  return { resolved };
}
