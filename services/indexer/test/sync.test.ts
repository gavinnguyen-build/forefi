import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyPriceUpdate, selectRefreshMarkets, streamOnce } from "../src/prices.js";
import { syncVenue, upsertEvents } from "../src/sync.js";
import { at, createTestDb, event, FakePublisher, market, MockAdapter, type TestDb } from "./helpers.js";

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

const count = async (table: string): Promise<number> => Number((await t.db.query(`select count(*) n from ${table}`)).rows[0].n);

describe("market sync", () => {
  it("upserts are idempotent and keep row ids", async () => {
    const a = new MockAdapter();
    a.events = [
      event("e1", [market("m1", { yesPrice: 640_000n, noPrice: 370_000n, volume: 5_000_000n, volume24h: 1_000_000n })], { volume: 5_000_000n }),
      event("e2", [market("m2")]),
      event("e1", [market("m1")]), // the venue repeats an event across pages
    ];
    const now = at("2026-12-07T10:00:00Z");
    const r1 = await syncVenue(t.db, a, { now: () => now });
    expect(r1).toMatchObject({ events: 2, markets: 2, complete: true, closed: 0 });
    const ids1 = (await t.db.query("select id from markets order by venue_market_id")).rows.map((r) => r.id);

    const r2 = await syncVenue(t.db, a, { now: () => now });
    expect(r2).toMatchObject({ events: 2, markets: 2, pricePoints: 0 });
    const ids2 = (await t.db.query("select id from markets order by venue_market_id")).rows.map((r) => r.id);
    expect(ids2).toEqual(ids1);
    expect(await count("events")).toBe(2);
    expect(await count("markets")).toBe(2);
    expect(await count("price_points")).toBe(2);

    const m1 = (await t.db.query("select * from markets where venue_market_id = 'm1'")).rows[0];
    expect(m1.yes_price_micros).toBe(640_000n);
    expect(m1.no_price_micros).toBe(370_000n);
    expect(m1.volume_micros).toBe(5_000_000n);
    expect(m1.close_time.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("syncs a multi-outcome event and orders answers by chance", async () => {
    const a = new MockAdapter();
    a.events = [
      event("epl", [
        market("ars", { title: "Arsenal", yesPrice: 310_000n }),
        market("mci", { title: "Man City", yesPrice: 450_000n }),
        market("liv", { title: "Liverpool", yesPrice: 120_000n }),
        market("che", { title: "Chelsea", yesPrice: undefined, noPrice: undefined }),
      ], { title: "Who wins the league?", category: "Sports" }),
    ];
    await syncVenue(t.db, a);
    const ev = (await t.db.query("select * from events")).rows[0];
    expect(ev).toMatchObject({ is_multi: true, category: "sports", title: "Who wins the league?" });
    const order = async (): Promise<string[]> =>
      (await t.db.query("select title from markets order by sort_order")).rows.map((r) => r.title);
    expect(await order()).toEqual(["Man City", "Arsenal", "Liverpool", "Chelsea"]);

    // chances move → order follows; the answer set is still one event
    a.events[0]!.markets[0]!.yesPrice = 520_000n;
    await syncVenue(t.db, a);
    expect(await order()).toEqual(["Arsenal", "Man City", "Liverpool", "Chelsea"]);
    expect(await count("events")).toBe(1);
    expect(await count("markets")).toBe(4);
  });

  it("writes a price point at most every 5 minutes and only when the price changed", async () => {
    const a = new MockAdapter();
    const m = market("m1", { yesPrice: 500_000n });
    a.events = [event("e1", [m])];
    const run = (iso: string): Promise<unknown> => syncVenue(t.db, a, { now: () => at(iso) });

    await run("2026-12-07T10:00:00Z"); // first point
    m.yesPrice = 510_000n;
    await run("2026-12-07T10:02:00Z"); // changed but < 5 min → no point
    expect(await count("price_points")).toBe(1);
    await run("2026-12-07T10:05:00Z"); // changed and 5 min old → point
    expect(await count("price_points")).toBe(2);
    await run("2026-12-07T10:30:00Z"); // unchanged → no point
    expect(await count("price_points")).toBe(2);
    m.yesPrice = 530_000n;
    await run("2026-12-07T10:40:00Z");
    const pts = (await t.db.query("select yes_price_micros p from price_points order by ts")).rows.map((r) => r.p);
    expect(pts).toEqual([500_000n, 510_000n, 530_000n]);
  });

  it("keeps prev_yes_price as the price about 24h ago", async () => {
    const a = new MockAdapter();
    const m = market("m1", { yesPrice: 400_000n });
    a.events = [event("e1", [m])];
    const prev = async (): Promise<bigint | null> => (await t.db.query("select prev_yes_price_micros p from markets")).rows[0].p;

    await syncVenue(t.db, a, { now: () => at("2026-12-01T00:00:00Z") });
    expect(await prev()).toBe(400_000n); // only one point so far
    m.yesPrice = 450_000n;
    await syncVenue(t.db, a, { now: () => at("2026-12-01T12:00:00Z") });
    m.yesPrice = 700_000n;
    await syncVenue(t.db, a, { now: () => at("2026-12-02T06:00:00Z") });
    expect(await prev()).toBe(400_000n); // 24h before 12-02 06:00 the price was still 40¢
    await syncVenue(t.db, a, { now: () => at("2026-12-02T13:00:00Z") });
    expect(await prev()).toBe(450_000n);
  });

  it("closes events that disappeared, picks up resolutions, and never closes on a partial listing", async () => {
    const a = new MockAdapter();
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2")]), event("e3", [market("m3")])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:00:00Z") });

    // partial listing: the venue fails after the first event
    a.failAfter = 1;
    const partial = await syncVenue(t.db, a, { now: () => at("2026-12-07T10:10:00Z") });
    expect(partial.complete).toBe(false);
    expect((await t.db.query("select count(*) n from events where status = 'open'")).rows[0].n).toBe(3n);

    // empty listing is not trusted either
    a.failAfter = undefined;
    a.events = [];
    expect((await syncVenue(t.db, a, { now: () => at("2026-12-07T10:15:00Z") })).complete).toBe(false);
    expect((await t.db.query("select count(*) n from events where status = 'open'")).rows[0].n).toBe(3n);

    // e2 resolved (visible through getEvent), e3 is simply gone
    a.events = [event("e1", [market("m1")])];
    a.byId.set("e2", event("e2", [market("m2", { status: "resolved", result: "yes" })], { status: "resolved" }));
    const r = await syncVenue(t.db, a, { now: () => at("2026-12-07T10:20:00Z") });
    expect(r).toMatchObject({ complete: true, rechecked: 2, closed: 1 });
    const st = Object.fromEntries((await t.db.query("select venue_market_id k, status, result from markets")).rows.map((x) => [x.k, [x.status, x.result]]));
    expect(st).toEqual({ m1: ["open", null], m2: ["resolved", "yes"], m3: ["closed", null] });

    // a resolution is final even if the venue lists the market as open again
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2")])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:30:00Z") });
    const m2 = (await t.db.query("select status, result from markets where venue_market_id = 'm2'")).rows[0];
    expect(m2).toEqual({ status: "resolved", result: "yes" });
  });

  it("re-reads closed events that somebody still holds", async () => {
    const a = new MockAdapter();
    a.events = [event("e1", [market("m1")]), event("e2", [market("m2")])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:00:00Z") });
    const u = (await t.db.query("insert into users (handle) values ('ann') returning id")).rows[0].id;
    const m2 = (await t.db.query("select id from markets where venue_market_id = 'm2'")).rows[0].id;
    await t.db.query("insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros) values ($1,$2,'yes','jupiter',1000000,500000)", [u, m2]);

    a.events = [event("e1", [market("m1")])];
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:10:00Z") }); // e2 gone, venue knows nothing yet
    expect((await t.db.query("select status from markets where id = $1", [m2])).rows[0].status).toBe("closed");

    a.byId.set("e2", event("e2", [market("m2", { status: "resolved", result: "no" })], { status: "resolved" }));
    await syncVenue(t.db, a, { now: () => at("2026-12-07T10:20:00Z") });
    expect((await t.db.query("select status, result from markets where id = $1", [m2])).rows[0]).toEqual({ status: "resolved", result: "no" });
  });

  it("does not overwrite a creator's wording on crew markets", async () => {
    const u = (await t.db.query("insert into users (handle) values ('maker') returning id")).rows[0].id;
    await t.db.query(
      `insert into events (venue_id, venue_event_id, title, category, creator_user_id, meta)
       values ('pm_amm', 'pda1', 'Will Sam finish the marathon under 4 hours?', 'community', $1, '{"a":1}')`,
      [u],
    );
    const a = new MockAdapter("pm_amm");
    a.events = [event("pda1", [market("pda1")], { venue: "pm_amm", title: "Will Sam finish the marath", category: "other", meta: { b: 2 } })];
    await syncVenue(t.db, a);
    const ev = (await t.db.query("select title, category, meta from events")).rows[0];
    expect(ev).toEqual({ title: "Will Sam finish the marathon under 4 hours?", category: "community", meta: { a: 1, b: 2 } });
  });
});

describe("coverage", () => {
  it("snapshots venue totals against what is indexed", async () => {
    const a = new MockAdapter();
    a.events = [
      event("e1", [market("m1", { volume: 7_000_000n }), market("m2", { volume: 3_000_000n })]),
      event("e2", [market("m3", { status: "closed", volume: 9_000_000n })], { status: "closed" }),
    ];
    a.active = { markets: 4, volume: 20_000_000n };
    const r = await syncVenue(t.db, a);
    expect(r.coverage).toEqual({ totalActive: 4, indexed: 2, volumeTotal: 20_000_000n, volumeIndexed: 10_000_000n });
    const row = (await t.db.query("select * from coverage_snapshots")).rows[0];
    expect(row).toMatchObject({ venue_id: "jupiter", total_active: 4, indexed: 2, volume_total_micros: 20_000_000n, volume_indexed_micros: 10_000_000n });

    // venue cannot count → falls back to what we hold
    a.active = undefined;
    const r2 = await syncVenue(t.db, a);
    expect(r2.coverage).toMatchObject({ totalActive: 2, indexed: 2, volumeTotal: 10_000_000n });
    expect(await count("coverage_snapshots")).toBe(2);
  });

  it("never counts demo events (World mock, meta.demo) as coverage, but still indexes them", async () => {
    const a = new MockAdapter();
    a.events = [
      event("real", [market("r1", { volume: 5_000_000n })]),
      event("demo", [market("d1", { volume: 9_000_000n }), market("d2")], { meta: { demo: true } }),
    ];
    const r = await syncVenue(t.db, a);
    expect(r.coverage).toMatchObject({ totalActive: 1, indexed: 1, volumeIndexed: 5_000_000n });
    const row = (await t.db.query("select by_source from coverage_snapshots order by ts desc limit 1")).rows[0] as { by_source: Record<string, { markets: number }> };
    expect(Object.values(row.by_source).reduce((n, x) => n + x.markets, 0)).toBe(1);
    const demo = (await t.db.query("select meta->>'demo' as demo from events where venue_event_id = 'demo'")).rows[0] as { demo: string };
    expect(demo.demo).toBe("true");
  });
});

describe("fast price refresh", () => {
  it("watches top-volume, held and watched markets, publishes only real changes", async () => {
    const a = new MockAdapter();
    a.events = [
      event("e1", [market("big", { volume24h: 9_000_000n })]),
      event("e2", [market("held", { volume24h: 1n })]),
      event("e3", [market("watched", { volume24h: 2n })]),
      event("e4", [market("ignored", { volume24h: 3n })]),
    ];
    const t0 = at("2026-12-07T10:00:00Z");
    await upsertEvents(t.db, "jupiter", a.events, t0);
    const u = (await t.db.query("insert into users (handle) values ('ann') returning id")).rows[0].id;
    const id = async (k: string): Promise<string> => (await t.db.query("select id from markets where venue_market_id = $1", [k])).rows[0].id;
    await t.db.query("insert into positions (user_id, market_id, outcome, venue_id, shares) values ($1,$2,'yes','jupiter',5)", [u, await id("held")]);
    await t.db.query("insert into watchlist (user_id, event_id) select $1, event_id from markets where venue_market_id = 'watched'", [u]);

    const set = await selectRefreshMarkets(t.db, "jupiter", 1);
    expect(set.map((m) => m.ref.venueMarketId).sort()).toEqual(["big", "held", "watched"]);
    expect(set[0]!.ref.venueEventId).toBeDefined();

    const pub = new FakePublisher();
    a.updates = [
      { venue: "jupiter", venueMarketId: "big", yesPrice: 560_000n, noPrice: 450_000n, ts: 1 },
      { venue: "jupiter", venueMarketId: "big", yesPrice: 560_000n, noPrice: 450_000n, ts: 2 }, // no change
      { venue: "jupiter", venueMarketId: "held", yesPrice: 500_000n, ts: 3 }, // same as stored
      { venue: "jupiter", venueMarketId: "ignored", yesPrice: 1n, ts: 4 },
    ];
    const r = await streamOnce(t.db, pub, a, set, new AbortController().signal, { now: () => at("2026-12-07T10:06:00Z") });
    expect(r).toEqual({ updates: 3, changed: 1 });
    expect(pub.sent).toEqual([
      { channel: "forefi:prices", message: { type: "price", marketId: await id("big"), yesPrice: "560000", noPrice: "450000" } },
    ]);
    expect((await t.db.query("select count(*) n from price_points where market_id = $1", [await id("big")])).rows[0].n).toBe(2n);

    // a second change inside 5 minutes updates the market but adds no point
    const changed = await applyPriceUpdate(t.db, pub, await id("big"), { venue: "jupiter", venueMarketId: "big", yesPrice: 570_000n, ts: 5 }, at("2026-12-07T10:07:00Z"));
    expect(changed).toBe(true);
    expect(pub.sent).toHaveLength(2);
    expect((await t.db.query("select count(*) n from price_points where market_id = $1", [await id("big")])).rows[0].n).toBe(2n);
  });
});

describe("events whose composition changes (sports events split by market type)", () => {
  const rows = async () =>
    (await t.db.query(
      `select m.venue_market_id as m, m.id, m.status, e.venue_event_id as e from markets m join events e on e.id = m.event_id order by m.venue_market_id`,
    )).rows;
  const ev = async (id: string) => (await t.db.query("select status, is_multi from events where venue_event_id = $1", [id])).rows[0];

  it("moves markets to their new event, keeps their ids, and closes an event left without markets", async () => {
    const a = new MockAdapter();
    let now = at("2026-12-07T10:00:00Z");
    // before: one event bundles the winner and the totals lines
    a.events = [event("G1", [market("G1-ml-0"), market("G1-ml-1"), market("G1-tot-0"), market("G1-tot-1")])];
    await syncVenue(t.db, a, { now: () => now });
    const before = await rows();
    expect(before.every((r) => r.e === "G1")).toBe(true);

    // after: the adapter splits it; the same venue market ids arrive under a new event
    now = at("2026-12-07T10:10:00Z");
    a.events = [
      event("G1", [market("G1-ml-0"), market("G1-ml-1")]),
      event("G1:totals", [market("G1-tot-0"), market("G1-tot-1", { status: "resolved", result: "no" })], { isMulti: false }),
    ];
    const r2 = await syncVenue(t.db, a, { now: () => now });
    expect(r2).toMatchObject({ events: 2, markets: 4, closed: 0 });
    const after = await rows();
    expect(after.map((r) => [r.m, r.e])).toEqual([["G1-ml-0", "G1"], ["G1-ml-1", "G1"], ["G1-tot-0", "G1:totals"], ["G1-tot-1", "G1:totals"]]);
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id)); // positions and posts keep pointing at the same rows
    expect(await count("markets")).toBe(4);
    expect(await ev("G1")).toEqual({ status: "open", is_multi: true });
    // one open market left → Yes/No; the resolved one is still stored for settlement
    expect(await ev("G1:totals")).toEqual({ status: "open", is_multi: false });
    expect(after.find((r) => r.m === "G1-tot-1")!.status).toBe("resolved");

    // later the main event has no market of its own any more: it is not listed and getEvent() answers null
    now = at("2026-12-07T10:20:00Z");
    a.events = [
      event("G1:winner", [market("G1-ml-0"), market("G1-ml-1")]),
      event("G1:totals", [market("G1-tot-0"), market("G1-tot-1", { status: "resolved", result: "no" })], { isMulti: false }),
    ];
    const r3 = await syncVenue(t.db, a, { now: () => now });
    expect(r3).toMatchObject({ rechecked: 1, closed: 1 });
    expect(await ev("G1")).toMatchObject({ status: "closed" });
    expect(Number((await t.db.query("select count(*) n from markets m join events e on e.id = m.event_id where e.venue_event_id = 'G1'")).rows[0].n)).toBe(0);
    // closing the empty event must not close the markets that moved out of it
    const end = await rows();
    expect(end.filter((r) => r.status === "open").map((r) => r.m)).toEqual(["G1-ml-0", "G1-ml-1", "G1-tot-0"]);
    expect(end.map((r) => r.id)).toEqual(before.map((r) => r.id));
  });
});
