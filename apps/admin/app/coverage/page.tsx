import { SOURCES, coverageTotal, loadCoverageHistory, loadOpenCounts, loadSourceCoverage, type OpenCount } from "@/lib/coverage";
import { getPool } from "@/lib/db";
import { age, formatTs } from "@/lib/format";
import { Pill } from "../ui";

export const dynamic = "force-dynamic";

const n = (v: number) => v.toLocaleString("en-US");

function Counts({ title, rows }: { title: string; rows: OpenCount[] }) {
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr><th>{title}</th><th className="num">Open events</th><th className="num">Open markets</th></tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <tr><td className="empty" colSpan={3}>Nothing open.</td></tr> : null}
          {rows.map((r) => (
            <tr key={r.key}><td>{r.key}</td><td className="num">{n(r.events)}</td><td className="num">{n(r.markets)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function CoveragePage() {
  const db = getPool();
  const [lines, history, counts] = await Promise.all([loadSourceCoverage(db), loadCoverageHistory(db, 24), loadOpenCounts(db)]);
  const now = new Date();
  const total = coverageTotal(lines);
  const live = lines.filter((l) => l.markets > 0);

  return (
    <>
      <h1>Coverage</h1>
      <p className="muted">Markets people can trade in Forefi, per source, counted from our own index. The indexer&apos;s latest snapshot is used when it has one; otherwise a live count of open markets.</p>

      <div className="tiles">
        <div className="tile">
          <div className="label">Tradable markets</div>
          <div className="value">{n(total)}</div>
          <div className="sub">what the app shows on Coverage</div>
        </div>
        <div className="tile">
          <div className="label">Sources live</div>
          <div className="value">{live.length} / {SOURCES.length}</div>
          <div className="sub">{live.map((l) => l.label).join(" · ") || "none yet"}</div>
        </div>
      </div>

      <h2>Per source</h2>
      <div className="tablewrap">
        <table>
          <thead>
            <tr><th>Source</th><th className="num">Tradable</th><th>From</th><th className="num">Open in index now</th><th>Updated</th></tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.source}>
                <td>{l.label}</td>
                <td className="num">{n(l.markets)}</td>
                <td>{l.from === "snapshot" ? <Pill tone="good">snapshot</Pill> : l.from === "index" ? <Pill>live count</Pill> : <Pill>no data</Pill>}</td>
                <td className="num">{n(l.indexed)}</td>
                <td className="nowrap">{l.updatedAt ? `${age(l.updatedAt, now)} ago` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Open now</h2>
      <div className="grid">
        <Counts title="Source" rows={counts.bySource} />
        <Counts title="Category" rows={counts.byCategory} />
      </div>

      <h2>Snapshots (latest 24)</h2>
      {history.length === 0 ? (
        <div className="card muted">No per-source snapshots yet — the indexer has not written any.</div>
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              <tr><th>Time</th><th>Written by</th>{SOURCES.map((s) => <th key={s.source} className="num">{s.label}</th>)}</tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={`${h.venueId}-${h.ts.toISOString()}`}>
                  <td className="nowrap">{formatTs(h.ts)}</td>
                  <td>{h.venueId}</td>
                  {SOURCES.map((s) => <td key={s.source} className="num">{h.counts[s.source] === undefined ? "—" : n(h.counts[s.source]!)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
