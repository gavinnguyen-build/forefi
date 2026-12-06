import Link from "next/link";
import { getPool } from "@/lib/db";
import { formatDuration, formatTs } from "@/lib/format";
import { formatScore, loadMatchQueue, RULE_7, type MatchGroup, type MatchMember } from "@/lib/matches";
import { Flash, Pill, many, one, type Search } from "../ui";
import { approveMatchAction, rejectMatchAction } from "./actions";

export const dynamic = "force-dynamic";

function confirmHref(groupId: string, ids: string[]): string {
  const q = new URLSearchParams({ confirm: groupId });
  for (const id of ids) q.append("m", id);
  return `/matches?${q.toString()}#g-${groupId}`;
}

function Side({ g, m }: { g: MatchGroup; m: MatchMember }) {
  return (
    <div className="side">
      <div>
        <Pill tone="busy">{m.venueName}</Pill>{" "}
        {m.pending ? <Pill>pending · LLM said {m.verdict}</Pill> : <Pill tone={m.verdict === "same" ? "good" : "bad"}>{m.verdict} · {m.verifiedBy}</Pill>}
      </div>
      <h3>{m.eventTitle === m.title ? m.title : `${m.eventTitle} — ${m.title}`}</h3>
      <dl>
        <dt>Venue id</dt>
        <dd className="mono">{m.venueMarketId}</dd>
        <dt>Closes</dt>
        <dd>{formatTs(m.closeTime)}</dd>
        <dt>Status</dt>
        <dd>{m.marketStatus}</dd>
        <dt>Source</dt>
        <dd>{m.resolutionSource ?? "—"}</dd>
        <dt>Match score</dt>
        <dd>{formatScore(m.score)}</dd>
        <dt>LLM reason</dt>
        <dd>{m.reason ?? "—"}</dd>
      </dl>
      <div className="muted">Resolution rules{m.rulesFrom === "event" ? " (from the event)" : ""}</div>
      {m.rules ? <pre className="rules">{m.rules}</pre> : <pre className="rules none">No resolution rules on file — cannot be approved.</pre>}
      {m.pending ? (
        <div className="actions">
          <Link className="btn btn-approve" href={confirmHref(g.groupId, [m.marketId])} scroll={false}>
            Approve…
          </Link>
          <form className="inline" action={rejectMatchAction}>
            <input type="hidden" name="group_id" value={g.groupId} />
            <input type="hidden" name="market_id" value={m.marketId} />
            <button className="btn-reject" type="submit">Reject</button>
          </form>
        </div>
      ) : null}
    </div>
  );
}

export default async function MatchesPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const groups = await loadMatchQueue(getPool());
  const confirmGroup = one(sp.confirm);
  const confirmIds = many(sp.m);
  const pending = groups.reduce((n, g) => n + g.pendingIds.length, 0);

  return (
    <>
      <h1>Matches</h1>
      <p className="muted">
        {pending} market{pending === 1 ? "" : "s"} in {groups.length} group{groups.length === 1 ? "" : "s"} waiting for review. Read both sets of rules before deciding.
      </p>
      <Flash ok={one(sp.ok)} error={one(sp.error)} />

      {groups.length === 0 ? <div className="card muted">Queue is empty.</div> : null}

      {groups.map((g) => {
        const ids = confirmGroup === g.groupId ? confirmIds.filter((id) => g.pendingIds.includes(id)) : [];
        return (
          <section className="card" key={g.groupId} id={`g-${g.groupId}`}>
            <h3>{g.canonicalTitle}</h3>
            <p className="muted">
              {g.category ?? "uncategorised"} · {g.members.length} markets · close times {g.closeSpreadMs === null ? "unknown" : g.closeSpreadMs === 0 ? "identical" : `${formatDuration(g.closeSpreadMs)} apart`}
              {g.pendingIds.length > 1 ? (
                <>
                  {" · "}
                  <Link href={confirmHref(g.groupId, g.pendingIds)} scroll={false}>Approve all {g.pendingIds.length} pending…</Link>
                </>
              ) : null}
            </p>

            {ids.length > 0 ? (
              <form className="confirm" action={approveMatchAction}>
                <strong>Approve {ids.length === 1 ? "this market" : `${ids.length} markets`} as the same market?</strong>
                <p>{RULE_7}</p>
                <ul>
                  {g.members.filter((m) => ids.includes(m.marketId)).map((m) => (
                    <li key={m.marketId}>{m.venueName}: {m.title}</li>
                  ))}
                </ul>
                <input type="hidden" name="group_id" value={g.groupId} />
                {ids.map((id) => <input key={id} type="hidden" name="market_id" value={id} />)}
                <label>
                  <input type="checkbox" name="confirm_rules" value="equivalent" required />
                  <span>I read the full resolution rules of every market in this group and they are equivalent.</span>
                </label>
                <div className="actions">
                  <button className="btn-approve" type="submit">Confirm approve</button>
                  <Link className="btn" href={`/matches#g-${g.groupId}`} scroll={false}>Cancel</Link>
                </div>
              </form>
            ) : null}

            <div className="grid">
              {g.members.map((m) => <Side key={m.marketId} g={g} m={m} />)}
            </div>
          </section>
        );
      })}
    </>
  );
}
