import type { Queryable } from "./db";

export interface Health {
  dbOk: boolean;
  dbError: string | null;
  lastSnapshotAt: Date | null;
  stuckPlacing: number | null;
  pendingMatches: number | null;
  openDisputes: number | null;
  now: Date;
}

export const SNAPSHOT_STALE_MS = 30 * 60_000;

export async function loadHealth(db: Queryable): Promise<Health> {
  const now = new Date();
  try {
    const r = await db.query<{ last: Date | null; stuck: number; pending: number; disputes: number }>(
      `select (select max(ts) from coverage_snapshots) as last,
              (select count(*)::int from orders where state = 'PLACING' and updated_at < now() - interval '5 minutes') as stuck,
              (select count(*)::int from market_group_members where verified_by is null) as pending,
              (select count(*)::int from disputes where status = 'open') as disputes`,
    );
    const x = r.rows[0]!;
    return { dbOk: true, dbError: null, lastSnapshotAt: x.last, stuckPlacing: x.stuck, pendingMatches: x.pending, openDisputes: x.disputes, now };
  } catch (e) {
    return { dbOk: false, dbError: e instanceof Error ? e.message : String(e), lastSnapshotAt: null, stuckPlacing: null, pendingMatches: null, openDisputes: null, now };
  }
}
