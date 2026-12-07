import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { demoDueAt, demoSettings, resolveDemoDue } from "../src/demo.js";
import { settleResolved } from "../src/redeem.js";
import { runResolver } from "../src/resolver.js";
import { addMarket, addPosition, addUser, at, createTestDb, FakeExecutor, reset, type TestDb } from "./helpers.js";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await reset(t.db);
});
const rows = async (sql: string, params: unknown[] = []): Promise<any[]> => (await t.db.query(sql, params)).rows;

/** A demo crew market as `pnpm demo:seed` writes it. */
async function demoCrew(creatorId: string, o: { created: string; close: string; outcome: "yes" | "no"; demo?: boolean }): Promise<string> {
  const { marketId, eventId } = await addMarket(t.db, { venue: "pm_amm", closeTime: o.close, title: "Will Mai finish under 2 hours?" });
  if (o.demo !== false) await t.db.query(`update events set meta = '{"demo":true,"crew":true}'::jsonb, provider = 'crew' where id = $1`, [eventId]);
  await t.db.query(
    `insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, resolution_detail, created_at)
     values ($1, $2, 50000000, 4200, 'oracle', $3::jsonb, $4)`,
    [marketId, creatorId, JSON.stringify({ settledBy: { kind: "demo", outcome: o.outcome } }), o.created],
  );
  return marketId;
}

describe("demo settings", () => {
  it("is off by default and refused in production", () => {
    expect(demoSettings({})).toBeNull();
    expect(demoSettings({ DEMO_MODE: "1", DEMO_TIME_SCALE: "60" })).toEqual({ timeScale: 60 });
    expect(() => demoSettings({ DEMO_MODE: "1", ENV: "production" })).toThrow(/production/);
    expect(() => demoSettings({ DEMO_MODE: "1", NODE_ENV: "production" })).toThrow(/production/);
  });
  it("accelerates from creation or keeper start, whichever is later", () => {
    const created = at("2026-12-07T10:00:00Z");
    const close = at("2026-12-07T13:00:00Z"); // 3h
    expect(demoDueAt(created, close, 60, at("2026-12-07T09:00:00Z")).toISOString()).toBe("2026-12-07T10:03:00.000Z");
    expect(demoDueAt(created, close, 60, at("2026-12-07T11:00:00Z")).toISOString()).toBe("2026-12-07T11:03:00.000Z");
  });
});

describe("demo crew resolver", () => {
  it("settles in the DB only when its accelerated clock ends, with no transaction", async () => {
    const tun = await addUser(t.db, "tun");
    const marketId = await demoCrew(tun, { created: "2026-12-07T10:00:00Z", close: "2026-12-07T13:00:00Z", outcome: "yes" });
    await addPosition(t.db, tun, marketId, "yes", 25_000_000n, 10_000_000n, "pm_amm");
    const deps = { db: t.db, settings: { timeScale: 60 }, startedAt: at("2026-12-07T10:00:00Z") };

    expect(await resolveDemoDue({ ...deps, now: () => at("2026-12-07T10:02:59Z") })).toEqual({ resolved: 0 });
    expect(await resolveDemoDue({ ...deps, now: () => at("2026-12-07T10:03:00Z") })).toEqual({ resolved: 1 });
    expect(await resolveDemoDue({ ...deps, now: () => at("2026-12-07T10:04:00Z") })).toEqual({ resolved: 0 });

    const [pm] = await rows("select outcome, resolved_tx, settle_kind, settle_detail->>'source' as source from pm_amm_markets where market_id = $1", [marketId]);
    expect(pm).toEqual({ outcome: "yes", resolved_tx: null, settle_kind: "resolved", source: "demo" });
    expect(await rows("select status, result from markets where id = $1", [marketId])).toEqual([{ status: "resolved", result: "yes" }]);
    expect(await rows("select actor, action from audit_log")).toEqual([{ actor: "keeper:demo", action: "demo_crew_resolve" }]);

    // The redeem keeper takes it from here like any resolved market.
    expect(await settleResolved({ db: t.db, executor: new FakeExecutor() })).toEqual({ settled: 1, won: 1, lost: 0 });
  });

  it("ignores markets that are not labelled demo", async () => {
    const tun = await addUser(t.db, "tun");
    await demoCrew(tun, { created: "2026-12-07T10:00:00Z", close: "2026-12-07T10:01:00Z", outcome: "yes", demo: false });
    expect(await resolveDemoDue({ db: t.db, settings: { timeScale: 60 }, startedAt: at("2026-12-07T10:00:00Z"), now: () => at("2026-12-08T00:00:00Z") })).toEqual({ resolved: 0 });
  });

  it("the real resolver never calls the executor for a demo market", async () => {
    const tun = await addUser(t.db, "tun");
    await demoCrew(tun, { created: "2026-12-07T10:00:00Z", close: "2026-12-07T10:01:00Z", outcome: "yes" });
    const executor = new FakeExecutor();
    await runResolver({ db: t.db, executor, now: () => at("2026-12-20T00:00:00Z"), graceMs: 0 });
    expect(executor.calls).toEqual([]);
    expect(await rows("select count(*)::int as n from notifications")).toEqual([{ n: 0 }]);
  });
});
