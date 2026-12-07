import Link from "next/link";
import { getPool } from "@/lib/db";
import { age } from "@/lib/format";
import { loadHealth, SNAPSHOT_STALE_MS, type Health } from "@/lib/health";

export const dynamic = "force-dynamic";

async function health(): Promise<Health> {
  try {
    return await loadHealth(getPool());
  } catch (e) {
    return { dbOk: false, dbError: e instanceof Error ? e.message : String(e), lastSnapshotAt: null, stuckPlacing: null, pendingMatches: null, openDisputes: null, now: new Date() };
  }
}

export default async function Home() {
  const h = await health();
  const snapStale = h.lastSnapshotAt ? h.now.getTime() - h.lastSnapshotAt.getTime() > SNAPSHOT_STALE_MS : true;
  return (
    <>
      <h1>Overview</h1>
      <p className="muted">Match review, disputes and coverage. Everything here is internal.</p>

      <h2>Health</h2>
      <div className="tiles">
        <div className="tile">
          <div className="label">Database</div>
          <div className={`value ${h.dbOk ? "good" : "bad"}`}>{h.dbOk ? "Reachable" : "Down"}</div>
          {h.dbError ? <div className="sub">{h.dbError}</div> : null}
        </div>
        <div className="tile">
          <div className="label">Last indexer snapshot</div>
          <div className={`value ${!h.dbOk ? "" : snapStale ? "bad" : "good"}`}>
            {!h.dbOk ? "—" : h.lastSnapshotAt ? `${age(h.lastSnapshotAt, h.now)} ago` : "Never"}
          </div>
          <div className="sub">stale after 30m</div>
        </div>
        <div className="tile">
          <div className="label">Orders stuck in PLACING &gt; 5 min</div>
          <div className={`value ${h.stuckPlacing === null ? "" : h.stuckPlacing > 0 ? "bad" : "good"}`}>{h.stuckPlacing ?? "—"}</div>
        </div>
      </div>

      <h2>Work</h2>
      <div className="tiles">
        <Link className="tile" href="/matches">
          <div className="label">Matches</div>
          <div className="value">{h.pendingMatches ?? "—"}</div>
          <div className="sub">markets waiting for review</div>
        </Link>
        <Link className="tile" href="/disputes">
          <div className="label">Disputes</div>
          <div className="value">{h.openDisputes ?? "—"}</div>
          <div className="sub">open</div>
        </Link>
        <Link className="tile" href="/coverage">
          <div className="label">Coverage</div>
          <div className="value">Per source</div>
          <div className="sub">tradable markets in our index</div>
        </Link>
        <Link className="tile" href="/orders">
          <div className="label">Orders</div>
          <div className="value">Latest 100</div>
          <div className="sub">read-only</div>
        </Link>
      </div>
    </>
  );
}
