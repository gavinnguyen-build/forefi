import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forefiAuthorities, forefiOnly } from "../src/forefi.js";
import { syncVenue } from "../src/sync.js";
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

const FOREFI = "AuthForefi1111111111111111111111111111111111";
const pm = (id: string, authority: string) => event(id, [market(`${id}-m`)], { venue: "pm_amm", category: "crew", meta: { kind: "market", authority } });

describe("crew = Forefi markets only", () => {
  it("reads the authority list from env", () => {
    expect([...forefiAuthorities({ PM_AMM_AUTHORITY_PUBKEY: "A", PM_AMM_FOREFI_AUTHORITIES: " B, ,C" })]).toEqual(["A", "B", "C"]);
    expect(forefiAuthorities({}).size).toBe(0);
  });

  it("writes only events with Forefi's authority or already registered; drops strangers", async () => {
    // A crew market a user made before D1 (creator = authority): registered in pm_amm_markets.
    const u = await t.db.query<{ id: string }>("insert into users (handle) values ('maker') returning id");
    const ev = await t.db.query<{ id: string }>(
      "insert into events (venue_id, venue_event_id, title, status, creator_user_id) values ('pm_amm', 'legacy', 'Legacy', 'open', $1) returning id",
      [u.rows[0]!.id],
    );
    const m = await t.db.query<{ id: string }>("insert into markets (event_id, venue_id, venue_market_id, title, status) values ($1, 'pm_amm', 'legacy-m', 'Legacy', 'open') returning id", [ev.rows[0]!.id]);
    await t.db.query("insert into pm_amm_markets (market_id, creator_id, onchain_address, seed_micros, initial_price_bps, resolution_mode) values ($1, $2, 'legacy-m', 1000000, 5000, 'source')", [m.rows[0]!.id, u.rows[0]!.id]);

    const a = new MockAdapter("pm_amm");
    a.events = [pm("ours", FOREFI), pm("legacy", "CreatorWallet1111111111111111111111111111111"), pm("stranger", "Someone11111111111111111111111111111111111111")];
    a.byId.set("stranger", pm("stranger", "Someone11111111111111111111111111111111111111"));
    a.byId.set("ours", pm("ours", FOREFI));
    a.active = { markets: 99 };
    a.trades = [
      { venue: "pm_amm", venueMarketId: "ours-m", wallet: "W", outcome: "yes", side: "buy", usd: 1n, price: 500_000n, ts: 1 } as never,
      { venue: "pm_amm", venueMarketId: "stranger-m", wallet: "W", outcome: "yes", side: "buy", usd: 1n, price: 500_000n, ts: 1 } as never,
    ];
    const f = forefiOnly(a, t.db, new Set([FOREFI]));
    expect(f.countActive).toBeUndefined();
    await syncVenue(t.db, f, { now: () => at("2026-12-07T10:00:00Z") });
    const ids = (await t.db.query("select venue_event_id from events where venue_id = 'pm_amm' order by 1")).rows.map((r) => r.venue_event_id);
    expect(ids).toEqual(["legacy", "ours"]);
    expect(await f.getEvent("stranger")).toBeNull();
    expect((await f.getEvent("ours"))?.venueEventId).toBe("ours");
    expect((await f.listPublicTrades!({})).map((x) => x.venueMarketId)).toEqual(["ours-m"]);
  });

  it("passes other venues through untouched", () => {
    const j = new MockAdapter("jupiter");
    expect(forefiOnly(j, t.db, new Set())).toBe(j);
  });
});
