import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool } from "@/lib/db";
import { mockNext, nextMocks, q, runAction, seedDispute, seedGroup, seedMarket } from "./helpers";

mockNext();

const { approveMatchAction, rejectMatchAction } = await import("@/app/matches/actions");
const { upholdDisputeAction, rejectDisputeAction } = await import("@/app/disputes/actions");
const { loadMatchQueue } = await import("@/lib/matches");
const { loadOpenDisputes } = await import("@/lib/disputes");
const { loadCoverageHistory, loadOpenCounts, loadSourceCoverage } = await import("@/lib/coverage");
const { loadLatestOrders, loadOrder, loadOrderEvents, loadStateCounts24h } = await import("@/lib/orders");
const { loadHealth } = await import("@/lib/health");
const { getPool } = await import("@/lib/db");

const AUTH = `Basic ${Buffer.from("thuy:test-password").toString("base64")}`;

beforeEach(() => {
  nextMocks.authorization = AUTH;
  nextMocks.revalidated.length = 0;
});
afterAll(async () => {
  await closePool();
});

const members = (groupId: string) =>
  q<{ market_id: string; verdict: string; verified_by: string | null }>("select market_id, verdict, verified_by from market_group_members where group_id = $1", [groupId]);
const audit = (action: string, key: string, value: string) =>
  q<{ actor: string; detail: Record<string, unknown> }>(`select actor, detail from audit_log where action = $1 and detail->>'${key}' = $2 order by id`, [action, value]);

describe("the test database", () => {
  it("is the throwaway one", async () => {
    const r = await q<{ db: string }>("select current_database() as db");
    expect(r[0]!.db).toMatch(/^forefi_admin_test_/);
  });
});

describe("approveMatchAction", () => {
  it("verifies the member as `same` and writes audit_log", async () => {
    const a = await seedMarket({ venue: "jupiter" });
    const b = await seedMarket({ venue: "world" });
    const groupId = await seedGroup([{ marketId: a }, { marketId: b, verdict: "same", verifiedBy: "auto" }]);
    expect((await loadMatchQueue(getPool())).find((g) => g.groupId === groupId)?.pendingIds).toEqual([a]);

    const to = await runAction(approveMatchAction, { group_id: groupId, market_id: a, confirm_rules: "equivalent" });
    expect(to.pathname).toBe("/matches");
    expect(to.searchParams.get("ok")).toBe("Approved.");
    expect(nextMocks.revalidated).toEqual(["/matches"]);

    const m = (await members(groupId)).find((x) => x.market_id === a)!;
    expect(m).toMatchObject({ verdict: "same", verified_by: "admin:thuy" });
    const log = await audit("match.approve", "marketId", a);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: "admin:thuy", detail: { groupId, previousVerdict: "unsure", verdict: "same", rulesConfirmedEquivalent: true } });
    expect((await loadMatchQueue(getPool())).some((g) => g.groupId === groupId)).toBe(false);
  });

  it("approves every pending member of a group in one go", async () => {
    const a = await seedMarket();
    const b = await seedMarket({ venue: "world" });
    const groupId = await seedGroup([{ marketId: a }, { marketId: b, verdict: "same" }]);
    const to = await runAction(approveMatchAction, { group_id: groupId, market_id: [a, b], confirm_rules: "equivalent" });
    expect(to.searchParams.get("ok")).toBe("Approved 2 markets.");
    expect((await members(groupId)).every((m) => m.verdict === "same" && m.verified_by === "admin:thuy")).toBe(true);
  });

  it("changes nothing without the confirmation, without rules, or twice", async () => {
    const a = await seedMarket();
    const b = await seedMarket({ venue: "world", rules: null });
    const groupId = await seedGroup([{ marketId: a }, { marketId: b }]);

    let to = await runAction(approveMatchAction, { group_id: groupId, market_id: a });
    expect(to.searchParams.get("error")).toMatch(/equivalent/);
    to = await runAction(approveMatchAction, { group_id: groupId, market_id: a, confirm_rules: "equivalent" });
    expect(to.searchParams.get("error")).toMatch(/no resolution rules/);
    to = await runAction(approveMatchAction, { group_id: groupId, market_id: b, confirm_rules: "equivalent" });
    expect(to.searchParams.get("error")).toMatch(/without resolution rules/);
    expect((await members(groupId)).every((m) => m.verified_by === null)).toBe(true);
    expect(await audit("match.approve", "groupId", groupId)).toHaveLength(0);

    await q("update markets set resolution_rules = 'Resolves YES if …' where id = $1", [b]);
    await runAction(approveMatchAction, { group_id: groupId, market_id: a, confirm_rules: "equivalent" });
    to = await runAction(approveMatchAction, { group_id: groupId, market_id: a, confirm_rules: "equivalent" });
    expect(to.searchParams.get("error")).toMatch(/Already reviewed by admin:thuy/);
    expect(await audit("match.approve", "marketId", a)).toHaveLength(1);
  });

  it("refuses without admin credentials", async () => {
    const a = await seedMarket();
    const b = await seedMarket({ venue: "world" });
    const groupId = await seedGroup([{ marketId: a }, { marketId: b }]);
    nextMocks.authorization = null;
    await expect(runAction(approveMatchAction, { group_id: groupId, market_id: a, confirm_rules: "equivalent" })).rejects.toThrow(/unauthorized/);
    nextMocks.authorization = `Basic ${Buffer.from("thuy:wrong").toString("base64")}`;
    await expect(runAction(rejectMatchAction, { group_id: groupId, market_id: a })).rejects.toThrow(/unauthorized/);
    expect((await members(groupId)).every((m) => m.verified_by === null)).toBe(true);
  });
});

describe("rejectMatchAction", () => {
  it("verifies the member as `different` and writes audit_log", async () => {
    const a = await seedMarket();
    const b = await seedMarket({ venue: "world" });
    const groupId = await seedGroup([{ marketId: a, verdict: "same" }, { marketId: b, verdict: "same", verifiedBy: "auto" }]);

    const to = await runAction(rejectMatchAction, { group_id: groupId, market_id: a });
    expect(to.searchParams.get("ok")).toBe("Rejected.");
    const ms = await members(groupId);
    expect(ms.find((x) => x.market_id === a)).toMatchObject({ verdict: "different", verified_by: "admin:thuy" });
    expect(ms.find((x) => x.market_id === b)).toMatchObject({ verdict: "same", verified_by: "auto" });
    expect(await audit("match.reject", "marketId", a)).toMatchObject([{ actor: "admin:thuy", detail: { previousVerdict: "same", verdict: "different" } }]);

    const again = await runAction(rejectMatchAction, { group_id: groupId, market_id: a });
    expect(again.searchParams.get("error")).toMatch(/Already reviewed/);
    const bad = await runAction(rejectMatchAction, { group_id: "nope", market_id: a });
    expect(bad.searchParams.get("error")).toBe("Missing group.");
  });
});

describe("upholdDisputeAction", () => {
  it("marks the dispute upheld, flips the proposal to the claim, audits and notifies both sides", async () => {
    const s = await seedDispute({ proposed: "yes", claim: "no" });
    const before = await q<{ dispute_deadline: Date; proposed_at: Date }>("select dispute_deadline, proposed_at from pm_amm_markets where market_id = $1", [s.marketId]);
    const view = (await loadOpenDisputes(getPool())).find((d) => d.id === s.disputeId)!;
    expect(view).toMatchObject({ creator: { proposed: "yes", bondMicros: "5000000" }, reporter: { claim: "no", bondMicros: "5000000" } });

    const to = await runAction(upholdDisputeAction, { dispute_id: s.disputeId });
    expect(to.pathname).toBe("/disputes");
    expect(to.searchParams.get("ok")).toMatch(/now NO/);

    expect(await q("select status, decided_by from disputes where id = $1", [s.disputeId])).toEqual([{ status: "upheld", decided_by: "admin:thuy" }]);
    const pm = await q<{ proposed_outcome: string; outcome: string | null; dispute_deadline: Date; proposed_at: Date }>(
      "select proposed_outcome, outcome, dispute_deadline, proposed_at from pm_amm_markets where market_id = $1",
      [s.marketId],
    );
    expect(pm[0]).toMatchObject({ proposed_outcome: "no", outcome: null });
    expect(pm[0]!.dispute_deadline).toEqual(before[0]!.dispute_deadline); // nothing restarted
    expect(pm[0]!.proposed_at).toEqual(before[0]!.proposed_at);

    expect(await audit("dispute.uphold", "disputeId", s.disputeId)).toMatchObject([
      { actor: "admin:thuy", detail: { marketId: s.marketId, claim: "no", previousProposedOutcome: "yes", proposedOutcome: "no", reporterBondMicros: "5000000" } },
    ]);
    const notes = await q<{ user_id: string; kind: string; title: string; data: Record<string, unknown> }>(
      "select user_id, kind, title, data from notifications where data->>'disputeId' = $1",
      [s.disputeId],
    );
    expect(notes.map((n) => n.user_id).sort()).toEqual([s.creatorId, s.reporterId].sort());
    expect(notes.every((n) => n.kind === "dispute" && n.title === "Dispute upheld" && n.data.status === "upheld")).toBe(true);
    expect((await loadOpenDisputes(getPool())).some((d) => d.id === s.disputeId)).toBe(false);

    const again = await runAction(upholdDisputeAction, { dispute_id: s.disputeId });
    expect(again.searchParams.get("error")).toMatch(/already upheld/);
    expect(await q("select 1 from notifications where data->>'disputeId' = $1", [s.disputeId])).toHaveLength(2);
  });

  it("refuses when the market is already resolved", async () => {
    const s = await seedDispute({ proposed: "yes", claim: "no", resolved: "yes" });
    const to = await runAction(upholdDisputeAction, { dispute_id: s.disputeId });
    expect(to.searchParams.get("error")).toMatch(/already resolved/);
    expect(await q("select status from disputes where id = $1", [s.disputeId])).toEqual([{ status: "open" }]);
    expect(await q("select proposed_outcome from pm_amm_markets where market_id = $1", [s.marketId])).toEqual([{ proposed_outcome: "yes" }]);
    expect(await q("select 1 from notifications where data->>'disputeId' = $1", [s.disputeId])).toHaveLength(0);
  });
});

describe("rejectDisputeAction", () => {
  it("marks the dispute rejected, leaves the proposal alone, audits and notifies both sides", async () => {
    const s = await seedDispute({ proposed: "yes", claim: "no" });
    const to = await runAction(rejectDisputeAction, { dispute_id: s.disputeId });
    expect(to.searchParams.get("ok")).toMatch(/stands/);

    expect(await q("select status, decided_by from disputes where id = $1", [s.disputeId])).toEqual([{ status: "rejected", decided_by: "admin:thuy" }]);
    expect(await q("select proposed_outcome from pm_amm_markets where market_id = $1", [s.marketId])).toEqual([{ proposed_outcome: "yes" }]);
    expect(await audit("dispute.reject", "disputeId", s.disputeId)).toMatchObject([{ actor: "admin:thuy", detail: { proposedOutcome: "yes", previousProposedOutcome: "yes" } }]);
    const notes = await q<{ user_id: string; title: string; data: { role: string } }>("select user_id, title, data from notifications where data->>'disputeId' = $1", [s.disputeId]);
    expect(notes).toHaveLength(2);
    expect(notes.find((n) => n.user_id === s.creatorId)).toMatchObject({ title: "Dispute rejected", data: { role: "creator" } });
    expect(notes.find((n) => n.user_id === s.reporterId)).toMatchObject({ data: { role: "reporter" } });

    const missing = await runAction(rejectDisputeAction, { dispute_id: "00000000-0000-4000-8000-000000000000" });
    expect(missing.searchParams.get("error")).toMatch(/does not exist/);
  });
});

describe("read queries run against the real schema", () => {
  it("coverage, orders and health", async () => {
    const db = getPool();
    await q(`insert into coverage_snapshots (venue_id, total_active, indexed, by_source, ts)
             select 'jupiter', 0, 0, jsonb_build_object('polymarket', 100 + i, 'bisonfi', 4), now() - (i || ' hours')::interval
             from generate_series(0, 29) i`);
    const lines = await loadSourceCoverage(db);
    expect(lines.map((l) => l.source)).toEqual(["polymarket", "forecast", "crew", "world"]);
    expect(lines.slice(0, 2).map((l) => [l.markets, l.from])).toEqual([[100, "snapshot"], [4, "snapshot"]]);
    expect(lines[0]!.indexed).toBeGreaterThan(0); // live count of open markets, for comparison
    const history = await loadCoverageHistory(db, 24);
    expect(history).toHaveLength(24);
    expect(history[0]!.counts).toEqual({ polymarket: 100, forecast: 4 });
    const counts = await loadOpenCounts(db);
    expect(counts.bySource.map((c) => c.key).sort()).toEqual(["Crew", "Forecast", "Polymarket", "World"]);
    expect(counts.bySource.find((c) => c.key === "Polymarket")!.markets).toBeGreaterThan(0);
    expect(counts.byCategory.find((c) => c.key === "crypto")!.events).toBeGreaterThan(0);

    const user = (await q<{ id: string }>("insert into users (handle) values ('trader') returning id"))[0]!.id;
    const market = await seedMarket();
    const o = (
      await q<{ id: string }>(
        `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, venue_id, state, legs, updated_at)
         values ($1, $2, 'k1', 'yes', 'buy', 9007199254740993, 15625000, 'jupiter', 'PLACING', '[{"step":"buy","signature":"5sig"}]', now() - interval '10 minutes') returning id`,
        [user, market],
      )
    )[0]!.id;
    await q("insert into order_events (order_id, state, detail) values ($1, 'ACCEPTED', '{}'), ($1, 'PLACING', '{\"leg\":0}')", [o]);

    const orders = await loadLatestOrders(db);
    expect(orders[0]).toMatchObject({ id: o, user_handle: "trader", state: "PLACING", usd_micros: "9007199254740993" });
    expect((await loadOrder(db, o))!.legs).toEqual([{ step: "buy", signature: "5sig" }]);
    expect((await loadOrderEvents(db, o)).map((e) => e.state)).toEqual(["ACCEPTED", "PLACING"]);
    expect(await loadStateCounts24h(db)).toEqual([{ state: "PLACING", n: 1 }]);

    const h = await loadHealth(db);
    expect(h).toMatchObject({ dbOk: true, stuckPlacing: 1 });
    expect(h.lastSnapshotAt).toBeInstanceOf(Date);
    expect(h.pendingMatches).toBeGreaterThan(0);
  });
});
