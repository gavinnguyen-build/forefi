import { ActionError, writeAudit, withTx, type Queryable } from "./db";
import { actorFor } from "./auth";

export type Verdict = "same" | "different" | "unsure";

export interface MatchRow {
  group_id: string;
  canonical_title: string;
  group_category: string | null;
  group_created_at: Date;
  market_id: string;
  match_score: string | null;
  verdict: Verdict;
  reason: string | null;
  verified_by: string | null;
  market_title: string;
  event_title: string;
  venue_id: string;
  venue_name: string;
  venue_market_id: string;
  close_time: Date | null;
  market_status: string;
  resolution_rules: string | null;
  resolution_source: string | null;
  event_rules: string | null;
  event_resolution_source: string | null;
}

export interface MatchMember {
  marketId: string;
  title: string;
  eventTitle: string;
  venueId: string;
  venueName: string;
  venueMarketId: string;
  closeTime: Date | null;
  marketStatus: string;
  /** Full resolution rules: the market's own, else the event's. Never truncated. */
  rules: string | null;
  rulesFrom: "market" | "event" | null;
  resolutionSource: string | null;
  score: string | null;
  verdict: Verdict;
  reason: string | null;
  verifiedBy: string | null;
  pending: boolean;
}

export interface MatchGroup {
  groupId: string;
  canonicalTitle: string;
  category: string | null;
  members: MatchMember[];
  pendingIds: string[];
  /** Largest close-time gap between members, in ms (null if any is unknown). */
  closeSpreadMs: number | null;
}

function clean(s: string | null): string | null {
  const t = s?.trim();
  return t ? t : null;
}

export function formatScore(score: string | null): string {
  if (score === null) return "—";
  const m = /^(\d+)(?:\.(\d+))?$/.exec(score.trim());
  if (!m) return score;
  return `${m[1]}.${(m[2] ?? "").padEnd(2, "0").slice(0, 2)}`;
}

export function toMatchGroups(rows: MatchRow[]): MatchGroup[] {
  const byId = new Map<string, MatchGroup>();
  for (const r of rows) {
    let g = byId.get(r.group_id);
    if (!g) {
      g = { groupId: r.group_id, canonicalTitle: r.canonical_title, category: r.group_category, members: [], pendingIds: [], closeSpreadMs: null };
      byId.set(r.group_id, g);
    }
    const own = clean(r.resolution_rules);
    const ev = clean(r.event_rules);
    const pending = r.verified_by === null;
    g.members.push({
      marketId: r.market_id,
      title: r.market_title,
      eventTitle: r.event_title,
      venueId: r.venue_id,
      venueName: r.venue_name,
      venueMarketId: r.venue_market_id,
      closeTime: r.close_time,
      marketStatus: r.market_status,
      rules: own ?? ev,
      rulesFrom: own ? "market" : ev ? "event" : null,
      resolutionSource: clean(r.resolution_source) ?? clean(r.event_resolution_source),
      score: r.match_score,
      verdict: r.verdict,
      reason: clean(r.reason),
      verifiedBy: r.verified_by,
      pending,
    });
    if (pending) g.pendingIds.push(r.market_id);
  }
  for (const g of byId.values()) {
    const times = g.members.map((m) => m.closeTime?.getTime() ?? null);
    g.closeSpreadMs = times.some((t) => t === null) ? null : Math.max(...(times as number[])) - Math.min(...(times as number[]));
  }
  return [...byId.values()];
}

// ── state rules ──────────────────────────────────────────────────────────

export interface MemberState {
  marketId: string;
  verdict: Verdict;
  verifiedBy: string | null;
  hasRules: boolean;
}

export type Decision = { ok: true } | { ok: false; code: string; message: string };

export const RULE_7 =
  "Only merge when the resolution rules are equivalent. Two markets may share a group for routing only if they resolve the same way in every case (CLAUDE.md #7).";

/**
 * Approve = "these markets resolve identically, route between them".
 * Allowed only for pending members that have rules to compare, in a group that
 * keeps at least two non-rejected members with rules, and only with the
 * explicit rule-7 confirmation.
 */
export function canApprove(group: MemberState[], marketIds: string[], confirmed: boolean): Decision {
  if (marketIds.length === 0) return { ok: false, code: "nothing_selected", message: "Nothing to approve." };
  if (!confirmed) return { ok: false, code: "not_confirmed", message: "Approval needs the confirmation that the resolution rules are equivalent." };
  for (const id of marketIds) {
    const m = group.find((x) => x.marketId === id);
    if (!m) return { ok: false, code: "not_found", message: "That market is not in this group." };
    if (m.verifiedBy !== null) return { ok: false, code: "already_reviewed", message: `Already reviewed by ${m.verifiedBy}.` };
    if (!m.hasRules) return { ok: false, code: "no_rules", message: "A market without resolution rules cannot be approved — there is nothing to compare." };
  }
  // Counterparts: everything in the group that is not rejected, after this approval.
  const live = group.filter((m) => m.verdict !== "different" || marketIds.includes(m.marketId));
  if (live.length < 2) return { ok: false, code: "no_counterpart", message: "No other market is left in this group to match against. Reject instead." };
  const others = live.filter((m) => !marketIds.includes(m.marketId));
  if (others.some((m) => !m.hasRules)) {
    return { ok: false, code: "counterpart_no_rules", message: "Another market in this group has no resolution rules, so equivalence cannot be verified." };
  }
  return { ok: true };
}

export function canReject(group: MemberState[], marketId: string): Decision {
  const m = group.find((x) => x.marketId === marketId);
  if (!m) return { ok: false, code: "not_found", message: "That market is not in this group." };
  if (m.verifiedBy !== null) return { ok: false, code: "already_reviewed", message: `Already reviewed by ${m.verifiedBy}.` };
  return { ok: true };
}

// ── queries ──────────────────────────────────────────────────────────────

export async function loadMatchQueue(db: Queryable): Promise<MatchGroup[]> {
  const r = await db.query<MatchRow>(
    `select g.id as group_id, g.canonical_title, g.category as group_category, g.created_at as group_created_at,
            mgm.market_id, mgm.match_score::text as match_score, mgm.verdict, mgm.reason, mgm.verified_by,
            m.title as market_title, e.title as event_title, m.venue_id, v.name as venue_name, m.venue_market_id,
            coalesce(m.close_time, e.close_time) as close_time, m.status as market_status,
            m.resolution_rules, m.resolution_source, e.rules as event_rules, e.resolution_source as event_resolution_source
       from market_group_members mgm
       join market_groups g on g.id = mgm.group_id
       join markets m on m.id = mgm.market_id
       join events e on e.id = m.event_id
       join venues v on v.id = m.venue_id
      where mgm.group_id in (select group_id from market_group_members where verified_by is null)
      order by g.created_at desc, g.id, mgm.created_at, m.venue_id, m.id
      limit 600`,
  );
  return toMatchGroups(r.rows);
}

async function lockGroup(tx: Queryable, groupId: string): Promise<MemberState[]> {
  const r = await tx.query<{ market_id: string; verdict: Verdict; verified_by: string | null; has_rules: boolean }>(
    `select mgm.market_id, mgm.verdict, mgm.verified_by,
            (nullif(btrim(coalesce(m.resolution_rules, '')), '') is not null
             or nullif(btrim(coalesce(e.rules, '')), '') is not null) as has_rules
       from market_group_members mgm
       join markets m on m.id = mgm.market_id
       join events e on e.id = m.event_id
      where mgm.group_id = $1
      order by mgm.market_id
        for update of mgm`,
    [groupId],
  );
  if (r.rows.length === 0) throw new ActionError("not_found", "That group no longer exists.");
  return r.rows.map((x) => ({ marketId: x.market_id, verdict: x.verdict, verifiedBy: x.verified_by, hasRules: x.has_rules }));
}

function refuse(d: Decision): void {
  if (!d.ok) throw new ActionError(d.code, d.message);
}

export async function approveMembers(input: { groupId: string; marketIds: string[]; confirmed: boolean; admin: string }): Promise<void> {
  const actor = actorFor(input.admin);
  const ids = [...new Set(input.marketIds)];
  await withTx(async (tx) => {
    const group = await lockGroup(tx, input.groupId);
    refuse(canApprove(group, ids, input.confirmed));
    for (const id of ids) {
      const before = group.find((m) => m.marketId === id)!;
      await tx.query(
        "update market_group_members set verdict = 'same', verified_by = $3 where group_id = $1 and market_id = $2 and verified_by is null",
        [input.groupId, id, actor],
      );
      await writeAudit(tx, {
        actor,
        action: "match.approve",
        detail: { groupId: input.groupId, marketId: id, previousVerdict: before.verdict, verdict: "same", rulesConfirmedEquivalent: true },
      });
    }
  });
}

export async function rejectMember(input: { groupId: string; marketId: string; admin: string }): Promise<void> {
  const actor = actorFor(input.admin);
  await withTx(async (tx) => {
    const group = await lockGroup(tx, input.groupId);
    refuse(canReject(group, input.marketId));
    const before = group.find((m) => m.marketId === input.marketId)!;
    await tx.query(
      "update market_group_members set verdict = 'different', verified_by = $3 where group_id = $1 and market_id = $2 and verified_by is null",
      [input.groupId, input.marketId, actor],
    );
    await writeAudit(tx, {
      actor,
      action: "match.reject",
      detail: { groupId: input.groupId, marketId: input.marketId, previousVerdict: before.verdict, verdict: "different" },
    });
  });
}
