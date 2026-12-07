import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedEvent, RoundRef } from "@forefi/shared-types";
import { CoverageWriter, dropForbidden, EventCache, refreshRounds, syncLane, syncVenue } from "../src/sync.js";
import { at, createTestDb, event, market, MockAdapter, type TestDb } from "./helpers.js";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await t.db.query("truncate events, users, coverage_snapshots cascade");
});

/** A Forecast round as the Jupiter adapter normalises it (shape of migration 0003). */
function round(id: string, closesAt: string, over: Partial<NormalizedEvent> = {}, status: "open" | "closed" | "resolved" = "open"): NormalizedEvent {
  const opens = new Date(Date.parse(closesAt) - 5 * 60_000).toISOString();
  const r: RoundRef = {
    asset: "BTC",
    durationMin: 5,
    opensAt: opens,
    closesAt,
    up: { venueMarketId: `${id}-UP`, outcome: "yes" },
    down: { venueMarketId: `${id}-DOWN`, outcome: "yes" },
  };
  const meta = { provider: "bisonfi", minUsdMicros: "5000000", maxUsdMicros: "1000000000" };
  return event(
    id,
    [market(`${id}-UP`, { title: "Up", status, closeTime: closesAt, meta }), market(`${id}-DOWN`, { title: "Down", status, closeTime: closesAt, meta })],
    { title: "Bitcoin Up/Down (5m)", closeTime: closesAt, provider: "bisonfi", round: r, status, isMulti: true, meta: { provider: "bisonfi" }, ...over },
  );
}

const row = async (venueEventId: string) => (await t.db.query("select * from events where venue_event_id = $1", [venueEventId])).rows[0];

describe("events.provider and events.round", () => {
  it("writes the provider (adapter, else meta, else per venue) and the round jsonb as given", async () => {
    const a = new MockAdapter();
    const now = at("2026-12-07T10:00:00Z");
    a.events = [round("BISON-r1", "2026-12-07T10:05:00.000Z"), event("POLY-1", [market("POLY-m1", { meta: { provider: "polymarket" } })], { meta: { provider: "polymarket" } }), event("POLY-2", [market("POLY-m2")])];
    await syncVenue(t.db, a, { now: () => now });
    const r1 = await row("BISON-r1");
    expect(r1.provider).toBe("bisonfi");
    expect(r1.category).toBe("crypto");
    expect(r1.round).toEqual({
      asset: "BTC",
      durationMin: 5,
      opensAt: "2026-12-07T10:00:00.000Z",
      closesAt: "2026-12-07T10:05:00.000Z",
      up: { venueMarketId: "BISON-r1-UP", outcome: "yes" },
      down: { venueMarketId: "BISON-r1-DOWN", outcome: "yes" },
    });
    expect((await row("POLY-1")).provider).toBe("polymarket");
    expect((await row("POLY-2")).provider).toBe("polymarket"); // jupiter default
    expect((await row("POLY-2")).round).toBeNull();
    const m = (await t.db.query("select meta from markets where venue_market_id = 'BISON-r1-UP'")).rows[0];
    expect(m.meta).toMatchObject({ minUsdMicros: "5000000", maxUsdMicros: "1000000000" });

    const crew = new MockAdapter("pm_amm");
    crew.events = [event("crew-1", [market("crew-m1")], { venue: "pm_amm" })];
    await syncVenue(t.db, crew, { now: () => now });
    expect((await row("crew-1")).provider).toBe("crew");
  });

  it("never stores Kalshi, whatever an adapter yields", async () => {
    const a = new MockAdapter();
    a.events = [
      event("K-1", [market("K-m1")], { provider: "kalshi" }),
      event("MIX", [market("MIX-a", { meta: { provider: "polymarket" } }), market("MIX-b", { meta: { provider: "kalshi" } })]),
    ];
    await syncVenue(t.db, a);
    expect(await row("K-1")).toBeUndefined();
    const mk = (await t.db.query("select venue_market_id from markets order by 1")).rows.map((r) => r.venue_market_id);
    expect(mk).toEqual(["MIX-a"]);
    expect(dropForbidden("jupiter", event("x", [market("y", { meta: { provider: "KALSHI" } })]))).toBeNull();
  });
});

describe("unchanged events are touched, not rewritten", () => {
  it("skips rewriting, still counts them as listed, and rewrites an event closed behind the cache", async () => {
    const a = new MockAdapter();
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2")])];
    const cache = new EventCache();
    const t1 = at("2026-12-07T10:00:00Z");
    expect(await syncVenue(t.db, a, { now: () => t1, cache })).toMatchObject({ events: 2, unchanged: 0 });
    const m1 = (await t.db.query("select updated_at from markets where venue_market_id = 'm1'")).rows[0].updated_at;

    const t2 = at("2026-12-07T10:10:00Z");
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2", { yesPrice: 610_000n })])];
    const r2 = await syncVenue(t.db, a, { now: () => t2, cache });
    expect(r2).toMatchObject({ events: 1, unchanged: 1, closed: 0, complete: true });
    expect((await t.db.query("select updated_at from markets where venue_market_id = 'm1'")).rows[0].updated_at).toEqual(m1);
    expect((await row("e1")).updated_at).toEqual(t2); // touched → not "disappeared"
    expect((await t.db.query("select yes_price_micros from markets where venue_market_id = 'm2'")).rows[0].yes_price_micros).toBe(610_000n);

    // e1 disappears → closed by the sync; when it comes back unchanged it must be written again.
    a.events = [event("e2", [market("m2", { yesPrice: 610_000n })])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:20:00Z"), cache });
    expect((await row("e1")).status).toBe("closed");
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2", { yesPrice: 610_000n })])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:30:00Z"), cache });
    expect((await row("e1")).status).toBe("open");
  });

  it("lanes upsert what changed and never close anything", async () => {
    const a = new MockAdapter();
    a.lanes = ["hot", "new"];
    a.events = [event("old", [market("o1")])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:00:00Z") });
    a.laneEvents.hot = [event("hot1", [market("h1")]), event("hot2", [market("h2")])];
    const cache = new EventCache();
    expect(await syncLane(t.db, a, "hot", { cache })).toMatchObject({ lane: "hot", listed: 2, events: 2, unchanged: 0 });
    expect(await syncLane(t.db, a, "hot", { cache })).toMatchObject({ listed: 2, events: 0, unchanged: 2 });
    expect((await row("old")).status).toBe("open");
    expect(a.laneCalls).toEqual(["hot", "hot"]);
  });
});

describe("rounds loop", () => {
  it("lists live rounds, closes expired ones without a request, and re-reads held ones until resolved", async () => {
    const a = new MockAdapter();
    a.lanes = ["rounds"];
    const now = at("2026-12-07T10:07:00Z");
    a.laneEvents.rounds = [round("BISON-live", "2026-12-07T10:10:00.000Z"), round("BISON-old", "2026-12-07T10:05:00.000Z")];
    const r1 = await refreshRounds(t.db, a, { now: () => now });
    expect(r1).toMatchObject({ listed: 2, events: 2, expired: 1, rechecked: 0 });
    expect((await row("BISON-live")).status).toBe("open");
    expect((await row("BISON-old")).status).toBe("closed");
    expect((await t.db.query("select status from markets where venue_market_id = 'BISON-old-UP'")).rows[0].status).toBe("closed");

    // Somebody holds UP of the closed round → it is re-read; the venue now has the result.
    const user = (await t.db.query("insert into users (privy_id, handle) values ('p1', 'sam') returning id")).rows[0].id;
    const mUp = (await t.db.query("select id from markets where venue_market_id = 'BISON-old-UP'")).rows[0].id;
    await t.db.query("insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros) values ($1, $2, 'yes', 'jupiter', 9410000, 5000000)", [user, mUp]);
    const resolved = round("BISON-old", "2026-12-07T10:05:00.000Z", { status: "resolved" }, "resolved");
    resolved.markets[0]!.result = "yes";
    resolved.markets[1]!.result = "no";
    a.byId.set("BISON-old", resolved);
    a.laneEvents.rounds = [round("BISON-live", "2026-12-07T10:10:00.000Z")];
    const r2 = await refreshRounds(t.db, a, { now: () => at("2026-12-07T10:07:15Z") });
    expect(r2).toMatchObject({ expired: 0, rechecked: 1 });
    expect((await row("BISON-old")).status).toBe("resolved");
    const sides = (await t.db.query("select venue_market_id, status, result from markets where event_id = (select id from events where venue_event_id = 'BISON-old') order by 1")).rows;
    expect(sides).toEqual([
      { venue_market_id: "BISON-old-DOWN", status: "resolved", result: "no" },
      { venue_market_id: "BISON-old-UP", status: "resolved", result: "yes" },
    ]);
    // Resolved → no longer re-read.
    expect(await refreshRounds(t.db, a, { now: () => at("2026-12-07T10:07:30Z") })).toMatchObject({ rechecked: 0 });
  });

  it("a full sync never closes rounds (it does not list them)", async () => {
    const a = new MockAdapter();
    a.lanes = ["rounds"];
    a.laneEvents.rounds = [round("BISON-r", "2026-12-07T10:10:00.000Z")];
    await refreshRounds(t.db, a, { now: () => at("2026-12-07T10:06:00Z") });
    a.events = [event("POLY-1", [market("p1")])];
    const r = await syncVenue(t.db, a, { now: () => at("2026-12-07T10:07:00Z") });
    expect(r.closed).toBe(0);
    expect((await row("BISON-r")).status).toBe("open");
  });
});

describe("per-source coverage, progressively", () => {
  it("writes by_source after each chunk (throttled) and at the end of a pass", async () => {
    const a = new MockAdapter();
    a.events = [
      event("p1", [market("p1m")]),
      event("p2", [market("p2m"), market("p2n")]),
      event("p3", [market("p3m")]),
      round("BISON-c", "2027-01-01T00:05:00.000Z"),
    ];
    let clock = 0;
    const coverage = new CoverageWriter(1_000, () => (clock += 600));
    await syncVenue(t.db, a, { batchSize: 1, coverage, now: () => at("2026-12-07T10:00:00Z") });
    const rows = (await t.db.query("select indexed, by_source from coverage_snapshots order by id")).rows;
    // 4 chunks at 600 ms apart with a 1 s floor → chunks 1 and 3 write, plus the end-of-pass snapshot.
    expect(rows.length).toBe(3);
    expect(rows[0].by_source).toEqual({ polymarket: { markets: 1, updatedAt: "2026-12-07T10:00:00.000Z" } });
    expect(rows[2].by_source).toEqual({
      polymarket: { markets: 4, updatedAt: "2026-12-07T10:00:00.000Z" },
      forecast: { markets: 2, updatedAt: "2026-12-07T10:00:00.000Z" },
    });
    expect(rows[2].indexed).toBe(6);
  });
});
