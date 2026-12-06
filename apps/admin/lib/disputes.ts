import { ActionError, writeAudit, withTx, type Queryable } from "./db";
import { actorFor } from "./auth";

export type Outcome = "yes" | "no";

export interface DisputeRow {
  id: string;
  market_id: string;
  event_id: string;
  market_title: string;
  event_title: string;
  market_status: string;
  claim: Outcome;
  evidence: string | null;
  bond_micros: string;
  created_at: Date;
  reporter_id: string;
  reporter_handle: string;
  creator_id: string;
  creator_handle: string;
  creator_bond_micros: string;
  proposed_outcome: Outcome | null;
  proposed_evidence: string | null;
  proposed_at: Date | null;
  dispute_deadline: Date | null;
  final_outcome: Outcome | null;
  resolution_mode: string;
  open_on_market: string;
}

export interface DisputeView {
  id: string;
  marketId: string;
  title: string;
  marketStatus: string;
  resolutionMode: string;
  creator: { id: string; handle: string; proposed: Outcome | null; evidence: string | null; proposedAt: Date | null; bondMicros: string };
  reporter: { id: string; handle: string; claim: Outcome; evidence: string | null; bondMicros: string; filedAt: Date };
  deadline: Date | null;
  /** The claim equals what is currently proposed (e.g. an earlier dispute was upheld). */
  agreesWithProposal: boolean;
  alreadyResolved: boolean;
  openOnMarket: number;
}

export function toDisputeView(r: DisputeRow): DisputeView {
  const title = r.event_title === r.market_title ? r.market_title : `${r.event_title} — ${r.market_title}`;
  return {
    id: r.id,
    marketId: r.market_id,
    title,
    marketStatus: r.market_status,
    resolutionMode: r.resolution_mode,
    creator: {
      id: r.creator_id,
      handle: r.creator_handle,
      proposed: r.proposed_outcome,
      evidence: r.proposed_evidence?.trim() || null,
      proposedAt: r.proposed_at,
      bondMicros: r.creator_bond_micros,
    },
    reporter: { id: r.reporter_id, handle: r.reporter_handle, claim: r.claim, evidence: r.evidence?.trim() || null, bondMicros: r.bond_micros, filedAt: r.created_at },
    deadline: r.dispute_deadline,
    agreesWithProposal: r.proposed_outcome === r.claim,
    alreadyResolved: r.final_outcome !== null,
    openOnMarket: Number(r.open_on_market),
  };
}

export type Decision = { ok: true } | { ok: false; code: string; message: string };

export function canDecide(d: { status: string; finalOutcome: Outcome | null }, decision: "uphold" | "reject"): Decision {
  if (d.status !== "open") return { ok: false, code: "already_decided", message: `This dispute is already ${d.status}.` };
  if (decision === "uphold" && d.finalOutcome !== null) {
    return { ok: false, code: "already_resolved", message: "The market is already resolved; the proposed result can no longer change." };
  }
  return { ok: true };
}

const SELECT = `
  select d.id, d.market_id, m.event_id, m.title as market_title, e.title as event_title, m.status as market_status,
         d.claim, d.evidence, d.bond_micros::text as bond_micros, d.created_at,
         d.reporter_id, ru.handle as reporter_handle,
         p.creator_id, cu.handle as creator_handle, p.bond_micros::text as creator_bond_micros,
         p.proposed_outcome, p.proposed_evidence, p.proposed_at, p.dispute_deadline, p.outcome as final_outcome, p.resolution_mode,
         (select count(*) from disputes o where o.market_id = d.market_id and o.status = 'open')::text as open_on_market
    from disputes d
    join markets m on m.id = d.market_id
    join events e on e.id = m.event_id
    join pm_amm_markets p on p.market_id = d.market_id
    join users ru on ru.id = d.reporter_id
    join users cu on cu.id = p.creator_id`;

export async function loadOpenDisputes(db: Queryable): Promise<DisputeView[]> {
  const r = await db.query<DisputeRow>(`${SELECT} where d.status = 'open' order by p.dispute_deadline asc nulls last, d.created_at asc limit 200`);
  return r.rows.map(toDisputeView);
}

export interface DecisionResult {
  disputeId: string;
  marketId: string;
  status: "upheld" | "rejected";
  proposedOutcome: Outcome | null;
  notified: string[];
}

/**
 * Uphold: the reporter is right → the proposal becomes the reporter's claim.
 * Reject: the creator's proposal stands. Neither restarts the dispute window
 * nor resolves anything; the keeper resolves once no open dispute remains.
 */
export async function decideDispute(input: { disputeId: string; decision: "uphold" | "reject"; admin: string }): Promise<DecisionResult> {
  const actor = actorFor(input.admin);
  return withTx(async (tx) => {
    const locked = await tx.query<{ status: string; market_id: string }>("select status, market_id from disputes where id = $1 for update", [input.disputeId]);
    const d0 = locked.rows[0];
    if (!d0) throw new ActionError("not_found", "That dispute does not exist.");
    await tx.query("select 1 from pm_amm_markets where market_id = $1 for update", [d0.market_id]);
    const r = await tx.query<DisputeRow>(`${SELECT} where d.id = $1`, [input.disputeId]);
    const row = r.rows[0];
    if (!row) throw new ActionError("not_crew_market", "This dispute is not on a crew market.");

    const check = canDecide({ status: d0.status, finalOutcome: row.final_outcome }, input.decision);
    if (!check.ok) throw new ActionError(check.code, check.message);

    const status = input.decision === "uphold" ? "upheld" : "rejected";
    await tx.query("update disputes set status = $2, decided_by = $3 where id = $1", [row.id, status, actor]);
    let proposed = row.proposed_outcome;
    if (input.decision === "uphold") {
      await tx.query("update pm_amm_markets set proposed_outcome = $2 where market_id = $1", [row.market_id, row.claim]);
      proposed = row.claim;
    }

    await writeAudit(tx, {
      actor,
      action: input.decision === "uphold" ? "dispute.uphold" : "dispute.reject",
      detail: {
        disputeId: row.id,
        marketId: row.market_id,
        reporterId: row.reporter_id,
        creatorId: row.creator_id,
        claim: row.claim,
        previousProposedOutcome: row.proposed_outcome,
        proposedOutcome: proposed,
        reporterBondMicros: row.bond_micros,
        creatorBondMicros: row.creator_bond_micros,
      },
    });

    const view = toDisputeView(row);
    const result = proposed ? proposed.toUpperCase() : "unchanged";
    const title = input.decision === "uphold" ? "Dispute upheld" : "Dispute rejected";
    const body =
      input.decision === "uphold"
        ? `A moderator reviewed “${view.title}” and agreed with the report. The result is now ${result}.`
        : `A moderator reviewed “${view.title}” and kept the proposed result (${result}).`;
    const recipients = [...new Set([row.creator_id, row.reporter_id])];
    const data = { marketId: row.market_id, eventId: row.event_id, disputeId: row.id, status, proposedOutcome: proposed };
    for (const userId of recipients) {
      await tx.query("insert into notifications (user_id, kind, title, body, data) values ($1, 'dispute', $2, $3, $4::jsonb)", [
        userId,
        title,
        body,
        JSON.stringify({ ...data, role: userId === row.creator_id ? "creator" : "reporter" }),
      ]);
    }
    return { disputeId: row.id, marketId: row.market_id, status, proposedOutcome: proposed, notified: recipients };
  });
}
