import { describe, expect, it } from "vitest";
import { checkBasicAuth } from "@/lib/auth";
import { coverageTotal, latestBySource, snapshotCount, sourceLines } from "@/lib/coverage";
import { canDecide, toDisputeView, type DisputeRow } from "@/lib/disputes";
import { canApprove, canReject, formatScore, toMatchGroups, type MatchRow, type MemberState } from "@/lib/matches";
import { errorSummary, isStuck, mapLegs, stateTone } from "@/lib/orders";

const basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;

describe("auth", () => {
  it("refuses to serve when ADMIN_PASSWORD is unset", () => {
    expect(checkBasicAuth(basic("thuy:x"), undefined)).toMatchObject({ ok: false, status: 503 });
    expect(checkBasicAuth(basic("thuy:"), "")).toMatchObject({ ok: false, status: 503 });
  });
  it("accepts the shared password and takes the username as admin name", () => {
    expect(checkBasicAuth(basic("thuy:s3cret:with:colons"), "s3cret:with:colons")).toEqual({ ok: true, name: "thuy" });
  });
  it("rejects wrong password, missing header and unusable names", () => {
    expect(checkBasicAuth(basic("thuy:nope"), "s3cret")).toMatchObject({ ok: false, status: 401 });
    expect(checkBasicAuth(null, "s3cret")).toMatchObject({ ok: false, status: 401 });
    expect(checkBasicAuth("Bearer abc", "s3cret")).toMatchObject({ ok: false, status: 401 });
    expect(checkBasicAuth(basic(":s3cret"), "s3cret")).toMatchObject({ ok: false, status: 401 });
    expect(checkBasicAuth(basic("a b<script>:s3cret"), "s3cret")).toMatchObject({ ok: false, status: 401 });
  });
});

const row = (o: Partial<MatchRow>): MatchRow => ({
  group_id: "g1",
  canonical_title: "BTC above 100k",
  group_category: "crypto",
  group_created_at: new Date("2026-12-01T00:00:00Z"),
  market_id: "m1",
  match_score: "0.82",
  verdict: "unsure",
  reason: " close but sources differ ",
  verified_by: null,
  market_title: "BTC > 100k",
  event_title: "BTC > 100k",
  venue_id: "jupiter",
  venue_name: "Jupiter Prediction",
  venue_market_id: "POLY-1",
  close_time: new Date("2026-12-31T23:59:00Z"),
  market_status: "open",
  resolution_rules: "Rules A",
  resolution_source: null,
  event_rules: "Event rules",
  event_resolution_source: "binance.com",
  ...o,
});

describe("match rows → groups", () => {
  it("groups members, keeps full rules and marks pending ones", () => {
    const long = "x".repeat(20_000);
    const groups = toMatchGroups([
      row({}),
      row({ market_id: "m2", venue_id: "world", venue_name: "World", verified_by: "auto", verdict: "same", resolution_rules: long, close_time: new Date("2027-01-01T01:59:00Z") }),
      row({ group_id: "g2", market_id: "m3", resolution_rules: "  ", event_rules: null, close_time: null }),
    ]);
    expect(groups).toHaveLength(2);
    const g = groups[0]!;
    expect(g.members.map((m) => m.marketId)).toEqual(["m1", "m2"]);
    expect(g.pendingIds).toEqual(["m1"]);
    expect(g.members[0]).toMatchObject({ rules: "Rules A", rulesFrom: "market", resolutionSource: "binance.com", reason: "close but sources differ", pending: true });
    expect(g.members[1]!.rules).toHaveLength(20_000);
    expect(g.closeSpreadMs).toBe(2 * 3_600_000);
    expect(groups[1]!.members[0]).toMatchObject({ rules: null, rulesFrom: null });
    expect(groups[1]!.closeSpreadMs).toBeNull();
  });
  it("falls back to event rules", () => {
    expect(toMatchGroups([row({ resolution_rules: null })])[0]!.members[0]).toMatchObject({ rules: "Event rules", rulesFrom: "event" });
  });
  it("formats numeric scores as strings", () => {
    expect(formatScore("0.8")).toBe("0.80");
    expect(formatScore("0.91234")).toBe("0.91");
    expect(formatScore(null)).toBe("—");
  });
});

describe("approve / reject rules", () => {
  const m = (o: Partial<MemberState> & { marketId: string }): MemberState => ({ verdict: "unsure", verifiedBy: null, hasRules: true, ...o });
  const pair = [m({ marketId: "a" }), m({ marketId: "b", verdict: "same", verifiedBy: "auto" })];

  it("approves a pending member with rules after confirmation", () => {
    expect(canApprove(pair, ["a"], true)).toEqual({ ok: true });
    expect(canApprove([m({ marketId: "a" }), m({ marketId: "b" })], ["a", "b"], true)).toEqual({ ok: true });
  });
  it("needs the rule-7 confirmation", () => {
    expect(canApprove(pair, ["a"], false)).toMatchObject({ ok: false, code: "not_confirmed" });
  });
  it("never approves when either side has no rules", () => {
    expect(canApprove([m({ marketId: "a", hasRules: false }), pair[1]!], ["a"], true)).toMatchObject({ ok: false, code: "no_rules" });
    expect(canApprove([m({ marketId: "a" }), m({ marketId: "b", hasRules: false })], ["a"], true)).toMatchObject({ ok: false, code: "counterpart_no_rules" });
  });
  it("does not re-review, and needs a counterpart", () => {
    expect(canApprove(pair, ["b"], true)).toMatchObject({ ok: false, code: "already_reviewed" });
    expect(canApprove(pair, ["zzz"], true)).toMatchObject({ ok: false, code: "not_found" });
    expect(canApprove(pair, [], true)).toMatchObject({ ok: false, code: "nothing_selected" });
    expect(canApprove([m({ marketId: "a" }), m({ marketId: "b", verdict: "different", verifiedBy: "admin:x" })], ["a"], true)).toMatchObject({ ok: false, code: "no_counterpart" });
  });
  it("rejects only pending members", () => {
    expect(canReject(pair, "a")).toEqual({ ok: true });
    expect(canReject(pair, "b")).toMatchObject({ ok: false, code: "already_reviewed" });
    expect(canReject(pair, "zzz")).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("disputes", () => {
  const d: DisputeRow = {
    id: "d1", market_id: "m1", event_id: "e1", market_title: "Yes", event_title: "Will Minh finish?", market_status: "closed",
    claim: "no", evidence: "  photo  ", bond_micros: "5000000", created_at: new Date(), reporter_id: "r", reporter_handle: "rep",
    creator_id: "c", creator_handle: "cre", creator_bond_micros: "10000000", proposed_outcome: "yes", proposed_evidence: "", proposed_at: null,
    dispute_deadline: null, final_outcome: null, resolution_mode: "manual", open_on_market: "2",
  };
  it("maps a row", () => {
    const v = toDisputeView(d);
    expect(v.title).toBe("Will Minh finish? — Yes");
    expect(v.reporter).toMatchObject({ claim: "no", evidence: "photo", bondMicros: "5000000" });
    expect(v.creator).toMatchObject({ proposed: "yes", evidence: null, bondMicros: "10000000" });
    expect(v).toMatchObject({ agreesWithProposal: false, alreadyResolved: false, openOnMarket: 2 });
  });
  it("decides only open disputes, and never upholds on a resolved market", () => {
    expect(canDecide({ status: "open", finalOutcome: null }, "uphold")).toEqual({ ok: true });
    expect(canDecide({ status: "upheld", finalOutcome: null }, "reject")).toMatchObject({ ok: false, code: "already_decided" });
    expect(canDecide({ status: "open", finalOutcome: "yes" }, "uphold")).toMatchObject({ ok: false, code: "already_resolved" });
    expect(canDecide({ status: "open", finalOutcome: "yes" }, "reject")).toEqual({ ok: true });
  });
});

describe("coverage", () => {
  it("reads by_source counts in either shape", () => {
    expect([snapshotCount(12), snapshotCount("40"), snapshotCount({ markets: 7 }), snapshotCount(-1), snapshotCount("x"), snapshotCount(null)]).toEqual([12, 40, 7, null, null, null]);
  });
  it("takes the newest snapshot per source, and the live count where there is none", () => {
    const old = new Date("2026-12-07T00:00:00Z");
    const fresh = new Date("2026-12-07T01:00:00Z");
    const snaps = latestBySource([
      { venue_id: "jupiter", by_source: { polymarket: 10, bisonfi: { markets: 24 }, junk: 3 }, ts: old },
      { venue_id: "jupiter2", by_source: { polymarket: 12000 }, ts: fresh },
    ]);
    const lines = sourceLines(snaps, new Map([["crew", { markets: 1279, ts: fresh }], ["polymarket", { markets: 11990, ts: fresh }]]));
    expect(lines.map((l) => [l.label, l.markets, l.from])).toEqual([
      ["Polymarket", 12000, "snapshot"],
      ["Forecast", 24, "snapshot"],
      ["Crew", 1279, "index"],
      ["World", 0, "none"],
    ]);
    expect(lines[0]).toMatchObject({ indexed: 11990, updatedAt: fresh });
    expect(coverageTotal(lines)).toBe(13303);
  });
});

describe("orders", () => {
  it("maps legs defensively", () => {
    expect(mapLegs([{ step: "swap", tx: "AQAB", signature: "5sig", venue_order_id: "v1", at: "2026-12-07T00:00:00Z" }, { tx: "AQ" }, "junk", null])).toEqual([
      { step: "swap", signature: "5sig", venueOrderId: "v1", at: "2026-12-07T00:00:00Z", hasTx: true },
      { step: "#2", signature: null, venueOrderId: null, at: null, hasTx: true },
    ]);
    expect(mapLegs('[{"step":"buy","venueOrderId":"x"}]')).toEqual([{ step: "buy", signature: null, venueOrderId: "x", at: null, hasTx: false }]);
    expect(mapLegs("not json")).toEqual([]);
    expect(mapLegs({})).toEqual([]);
  });
  it("summarises errors and flags stuck orders", () => {
    expect(errorSummary('{"code":"price_moved","message":"Price moved to 66¢"}')).toBe("price_moved: Price moved to 66¢");
    expect(errorSummary("rpc timeout")).toBe("rpc timeout");
    expect(errorSummary("  ")).toBeNull();
    const now = new Date("2026-12-07T00:10:00Z");
    expect(isStuck({ state: "PLACING", updated_at: new Date("2026-12-07T00:04:00Z") }, now)).toBe(true);
    expect(isStuck({ state: "PLACING", updated_at: new Date("2026-12-07T00:06:00Z") }, now)).toBe(false);
    expect(isStuck({ state: "FILLED", updated_at: new Date("2026-12-06T00:00:00Z") }, now)).toBe(false);
    expect(stateTone("RECONCILED")).toBe("good");
    expect(stateTone("FAILED")).toBe("bad");
    expect(stateTone("PLACING")).toBe("busy");
  });
});
