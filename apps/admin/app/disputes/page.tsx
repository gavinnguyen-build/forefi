import { getPool } from "@/lib/db";
import { loadOpenDisputes } from "@/lib/disputes";
import { formatTs, formatUsd, timeLeft } from "@/lib/format";
import { Flash, Pill, one, type Search } from "../ui";
import { rejectDisputeAction, upholdDisputeAction } from "./actions";

export const dynamic = "force-dynamic";

function Outcome({ v }: { v: "yes" | "no" | null }) {
  if (!v) return <Pill>none</Pill>;
  return <Pill tone={v === "yes" ? "good" : "bad"}>{v.toUpperCase()}</Pill>;
}

export default async function DisputesPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const disputes = await loadOpenDisputes(getPool());
  const now = new Date();

  return (
    <>
      <h1>Disputes</h1>
      <p className="muted">
        {disputes.length} open. Upholding sets the market&apos;s proposed result to the reporter&apos;s claim; the keeper resolves once no open dispute remains.
      </p>
      <Flash ok={one(sp.ok)} error={one(sp.error)} />
      {disputes.length === 0 ? <div className="card muted">No open disputes.</div> : null}

      {disputes.map((d) => (
        <section className="card" key={d.id}>
          <h3>{d.title}</h3>
          <p className="muted">
            Dispute window: <strong className={d.deadline && d.deadline < now ? "bad" : ""}>{timeLeft(d.deadline, now)}</strong>
            {d.deadline ? ` (${formatTs(d.deadline)})` : ""} · market {d.marketStatus} · resolution {d.resolutionMode}
            {d.openOnMarket > 1 ? ` · ${d.openOnMarket} open disputes on this market` : ""}
          </p>
          {d.agreesWithProposal ? <p className="muted">The claim already equals the proposed result.</p> : null}
          {d.alreadyResolved ? <p className="bad">This market is already resolved — the dispute can only be rejected.</p> : null}

          <div className="grid">
            <div className="side">
              <div className="muted">Creator · @{d.creator.handle}</div>
              <div>Proposed <Outcome v={d.creator.proposed} /> {d.creator.proposedAt ? <span className="muted">at {formatTs(d.creator.proposedAt)}</span> : null}</div>
              <div>Bond {formatUsd(d.creator.bondMicros)}</div>
              <div className="muted">Evidence</div>
              <pre className={`rules ${d.creator.evidence ? "" : "none"}`}>{d.creator.evidence ?? "No evidence given."}</pre>
            </div>
            <div className="side">
              <div className="muted">Reporter · @{d.reporter.handle}</div>
              <div>Claims <Outcome v={d.reporter.claim} /> <span className="muted">filed {formatTs(d.reporter.filedAt)}</span></div>
              <div>Bond {formatUsd(d.reporter.bondMicros)}</div>
              <div className="muted">Evidence</div>
              <pre className={`rules ${d.reporter.evidence ? "" : "none"}`}>{d.reporter.evidence ?? "No evidence given."}</pre>
            </div>
          </div>

          <div className="actions" style={{ marginTop: 12 }}>
            {d.alreadyResolved ? null : (
              <form className="inline" action={upholdDisputeAction}>
                <input type="hidden" name="dispute_id" value={d.id} />
                <button className="btn-approve" type="submit">Uphold dispute → {d.reporter.claim.toUpperCase()}</button>
              </form>
            )}
            <form className="inline" action={rejectDisputeAction}>
              <input type="hidden" name="dispute_id" value={d.id} />
              <button className="btn-reject" type="submit">Reject dispute</button>
            </form>
          </div>
        </section>
      ))}
    </>
  );
}
