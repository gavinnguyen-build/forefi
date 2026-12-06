import type { BuildResult, MarketRef, PmAmmAdapter } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FeePayer, isPmAmm, runAccrue } from "../src/accrue.js";
import { centsDelta, notifyClosingSoon, notifyPriceMoves } from "../src/alerts.js";
import { nudgeCreators, resolveDue, runResolver } from "../src/resolver.js";
import { addCrewMarket, addMarket, addPosition, addUser, at, createTestDb, FakeExecutor, FakePublisher, reset, type TestDb } from "./helpers.js";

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

describe("resolver", () => {
  const DEADLINE = "2026-12-08T12:00:00Z";

  it("does nothing before the dispute deadline", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: DEADLINE });
    const executor = new FakeExecutor();
    for (const iso of ["2026-12-07T13:00:00Z", "2026-12-08T11:59:59Z"]) {
      expect(await resolveDue({ db: t.db, executor, now: () => at(iso) })).toEqual({ resolved: 0, failed: 0 });
    }
    expect(executor.calls).toEqual([]);
    expect(await rows("select status, result from markets where id = $1", [marketId])).toEqual([{ status: "open", result: null }]);
  });

  it("does nothing while a dispute is open, resolves once it is decided", async () => {
    const creator = await addUser(t.db, "maker");
    const rival = await addUser(t.db, "rival");
    const { marketId } = await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: DEADLINE });
    await t.db.query("insert into disputes (market_id, reporter_id, bond_micros, claim) values ($1, $2, 5000000, 'no')", [marketId, rival]);
    const executor = new FakeExecutor();
    const after = () => at("2026-12-08T12:00:01Z");

    expect(await resolveDue({ db: t.db, executor, now: after })).toEqual({ resolved: 0, failed: 0 });
    expect(executor.calls).toEqual([]);

    await t.db.query("update disputes set status = 'rejected', decided_by = 'admin:1'");
    expect(await resolveDue({ db: t.db, executor, now: after })).toEqual({ resolved: 1, failed: 0 });
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "yes" }]);
  });

  it("resolves after the deadline, marks market + event resolved, and only once", async () => {
    const creator = await addUser(t.db, "maker");
    const holder = await addUser(t.db, "holder");
    const { marketId, eventId } = await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "no", deadline: DEADLINE });
    await addPosition(t.db, holder, marketId, "no", 7_000_000n, 3_000_000n, "pm_amm");
    const executor = new FakeExecutor();
    executor.delayMs = 30;
    const deps = { db: t.db, executor, now: () => at(DEADLINE) }; // exactly at the deadline counts as passed

    const runs = await Promise.all([resolveDue(deps), resolveDue(deps)]);
    await resolveDue(deps);
    expect(runs.reduce((n, r) => n + r.resolved, 0)).toBe(1);
    expect(executor.calls).toHaveLength(1);
    expect(await rows("select status, result from markets where id = $1", [marketId])).toEqual([{ status: "resolved", result: "no" }]);
    expect(await rows("select status from events where id = $1", [eventId])).toEqual([{ status: "resolved" }]);
    expect(await rows("select outcome, resolved_tx from pm_amm_markets")).toEqual([{ outcome: "no", resolved_tx: "sig111" }]);
    expect(await rows("select count(*)::int n from audit_log where action = 'crew_resolve'")).toEqual([{ n: 1 }]);
  });

  it("leaves the market untouched when the executor fails, and skips proposals without a deadline", async () => {
    const creator = await addUser(t.db, "maker");
    const a = await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: DEADLINE });
    await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: null });
    const executor = new FakeExecutor();
    executor.failures = 1;
    expect(await resolveDue({ db: t.db, executor, now: () => at("2026-12-09T00:00:00Z") })).toEqual({ resolved: 0, failed: 1 });
    expect(await rows("select status from markets where id = $1", [a.marketId])).toEqual([{ status: "open" }]);
    expect(await rows("select count(*)::int n from pm_amm_markets where outcome is not null")).toEqual([{ n: 0 }]);
    expect(executor.calls).toHaveLength(1);
  });

  it("keeps a multi-answer event open until every answer is resolved", async () => {
    const creator = await addUser(t.db, "maker");
    const a = await addCrewMarket(t.db, creator, { isMulti: true, answer: "Ann", closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: DEADLINE });
    await addCrewMarket(t.db, creator, { eventId: a.eventId, answer: "Bob", closeTime: "2026-12-07T12:00:00Z" });
    await resolveDue({ db: t.db, executor: new FakeExecutor(), now: () => at("2026-12-09T00:00:00Z") });
    expect(await rows("select status from events where id = $1", [a.eventId])).toEqual([{ status: "open" }]);
  });

  it("nudges the creator once when trading stopped without a proposal", async () => {
    const creator = await addUser(t.db, "maker");
    const ended = await addCrewMarket(t.db, creator, { title: "Will Sam run a sub-4h marathon?", closeTime: "2026-12-07T12:00:00Z" });
    await addCrewMarket(t.db, creator, { closeTime: "2026-12-20T12:00:00Z" }); // still trading
    await addCrewMarket(t.db, creator, { closeTime: "2026-12-07T12:00:00Z", proposed: "yes", deadline: DEADLINE }); // already proposed
    const pub = new FakePublisher();

    expect(await nudgeCreators({ db: t.db, pub, now: () => at("2026-12-07T11:59:00Z") })).toEqual({ notified: 0 });
    const deps = { db: t.db, pub, executor: new FakeExecutor(), now: () => at("2026-12-07T12:30:00Z") };
    const both = await Promise.all([runResolver(deps), runResolver(deps)]);
    expect(both.reduce((n, r) => n + r.notified, 0)).toBe(1);
    expect(await nudgeCreators({ db: t.db, pub, now: () => at("2026-12-08T12:30:00Z") })).toEqual({ notified: 0 });

    const ns = await rows("select user_id, kind, title, body, data from notifications");
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ user_id: creator, kind: "resolve_needed", title: "Your market ended.", body: "Pick the answer." });
    expect(ns[0].data).toMatchObject({ eventId: ended.eventId, marketId: ended.marketId });
    expect(pub.sent).toHaveLength(1);
    expect(pub.sent[0]!.message.notification).toMatchObject({ kind: "resolve_needed", eventId: ended.eventId });
    expect(pub.sent[0]!.message.notification.dedupe).toBeUndefined();
  });
});

describe("pm-AMM accrue", () => {
  class Crew {
    calls: { market: MarketRef; payer: string }[] = [];
    nothingToDo = false;
    async buildAccrue(market: MarketRef, payer: string): Promise<BuildResult | null> {
      this.calls.push({ market, payer });
      return this.nothingToDo ? null : { txs: [{ base64: "AQID", label: "accrue" }] };
    }
  }
  const adapterWith = (crew: Crew): PmAmmAdapter => ({ id: "pm_amm", cluster: "devnet", crew } as unknown as PmAmmAdapter);
  const payer = (sent: string[]): FeePayer => ({
    publicKey: "KeeperFeePayer1111111111111111111111111111",
    signAndSend: async (tx) => {
      sent.push(tx.base64);
      return `sig-${sent.length}`;
    },
  });

  it("is off without a keeper keypair", async () => {
    const creator = await addUser(t.db, "maker");
    await addCrewMarket(t.db, creator);
    const crew = new Crew();
    expect(await runAccrue({ db: t.db, adapter: adapterWith(crew), payer: null })).toMatchObject({ skipped: true, cranked: 0 });
    expect(crew.calls).toEqual([]);
    expect(await rows("select last_accrue_at from pm_amm_markets")).toEqual([{ last_accrue_at: null }]);
  });

  it("cranks open markets with liquidity once per interval, with the keeper as payer", async () => {
    const creator = await addUser(t.db, "maker");
    const due = await addCrewMarket(t.db, creator);
    await addCrewMarket(t.db, creator, { lastAccrue: "2026-12-07T11:30:00Z" }); // cranked 30 min ago
    await addCrewMarket(t.db, creator, { status: "resolved", result: "yes" });
    await addCrewMarket(t.db, creator, { onchain: null }); // not on chain yet
    await addCrewMarket(t.db, creator, { seed: 0n }); // no liquidity
    const crew = new Crew();
    const sent: string[] = [];
    const deps = { db: t.db, adapter: adapterWith(crew), payer: payer(sent), now: () => at("2026-12-07T12:00:00Z") };

    const [a, b] = await Promise.all([runAccrue(deps), runAccrue(deps)]);
    expect(a.cranked + b.cranked).toBe(1);
    expect(await runAccrue(deps)).toMatchObject({ cranked: 0, idle: 0 });
    expect(sent).toEqual(["AQID"]);
    expect(crew.calls).toHaveLength(1);
    expect(crew.calls[0]).toMatchObject({ payer: "KeeperFeePayer1111111111111111111111111111", market: { venueMarketId: expect.stringMatching(/^mk-/) } });
    const [row] = await rows("select last_accrue_at from pm_amm_markets where market_id = $1", [due.marketId]);
    expect(row.last_accrue_at.toISOString()).toBe("2026-12-07T12:00:00.000Z");
    expect(await rows("select detail from audit_log where action = 'pm_amm_accrue'")).toEqual([{ detail: { marketId: due.marketId, signatures: ["sig-1"] } }]);

    // an hour later both live markets are due; "nothing to do" still moves the clock
    crew.nothingToDo = true;
    expect(await runAccrue({ ...deps, now: () => at("2026-12-07T13:00:01Z") })).toMatchObject({ cranked: 0, idle: 2 });
    expect(sent).toHaveLength(1);
  });

  it("recognises the pm_amm adapter by id and crew", () => {
    expect(isPmAmm(adapterWith(new Crew()))).toBe(true);
    expect(isPmAmm({ id: "jupiter" } as never)).toBe(false);
    expect(isPmAmm(undefined)).toBe(false);
  });
});

describe("closing-soon and price-move notifications", () => {
  it("tells holders once when their market closes within 24h", async () => {
    const u = await addUser(t.db, "ann");
    const soon = await addMarket(t.db, { title: "Fed cuts in January", closeTime: "2026-12-08T06:00:00Z" });
    const later = await addMarket(t.db, { closeTime: "2026-12-12T00:00:00Z" });
    const past = await addMarket(t.db, { closeTime: "2026-12-07T00:00:00Z" });
    const notMine = await addMarket(t.db, { closeTime: "2026-12-08T06:00:00Z" });
    for (const m of [soon, later, past]) await addPosition(t.db, u, m.marketId, "yes", 1_000_000n, 500_000n);
    await addPosition(t.db, u, soon.marketId, "no", 1_000_000n, 500_000n); // two sides, still one notification
    void notMine;
    const pub = new FakePublisher();
    const deps = { db: t.db, pub, now: () => at("2026-12-07T12:00:00Z") };

    const [a, b] = await Promise.all([notifyClosingSoon(deps), notifyClosingSoon(deps)]);
    expect(a.notified + b.notified).toBe(1);
    expect(await notifyClosingSoon({ ...deps, now: () => at("2026-12-07T18:00:00Z") })).toEqual({ notified: 0 });
    const ns = await rows("select kind, title, body, data from notifications");
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ kind: "closing", title: "Closing soon", body: "Fed cuts in January" });
    expect(ns[0].data).toMatchObject({ marketId: soon.marketId, eventId: soon.eventId });
    expect(pub.sent).toHaveLength(1);
  });

  it("notifies holders and watchers of a ≥ 5¢ move in an hour, rate-limited per user and market", async () => {
    const holder = await addUser(t.db, "holder");
    const watcher = await addUser(t.db, "watcher");
    const bystander = await addUser(t.db, "bystander");
    const moved = await addMarket(t.db, { title: "Fed cuts in January", yesPrice: 590_000n });
    const calm = await addMarket(t.db, { yesPrice: 540_000n });
    const point = (m: string, iso: string, price: bigint): Promise<unknown> =>
      t.db.query("insert into price_points (market_id, ts, yes_price_micros) values ($1, $2, $3)", [m, iso, price.toString()]);
    await point(moved.marketId, "2026-12-07T10:50:00Z", 500_000n); // an hour ago: 50¢ → now 59¢
    await point(moved.marketId, "2026-12-07T11:30:00Z", 580_000n); // inside the hour: ignored
    await point(calm.marketId, "2026-12-07T10:50:00Z", 500_000n); // +4¢ only
    await addPosition(t.db, holder, moved.marketId, "yes", 1_000_000n, 500_000n);
    await addPosition(t.db, holder, calm.marketId, "yes", 1_000_000n, 500_000n);
    await t.db.query("insert into watchlist (user_id, event_id) values ($1, $2)", [watcher, moved.eventId]);
    await t.db.query("insert into watchlist (user_id, event_id) values ($1, $2)", [holder, moved.eventId]); // holds and watches → one
    void bystander;
    const pub = new FakePublisher();
    const deps = { db: t.db, pub, now: () => at("2026-12-07T12:00:00Z") };

    const [a, b] = await Promise.all([notifyPriceMoves(deps), notifyPriceMoves(deps)]);
    expect(a.notified + b.notified).toBe(2);
    const ns = await rows("select user_id, kind, title, data from notifications order by user_id");
    expect(ns.map((n) => n.user_id).sort()).toEqual([holder, watcher].sort());
    expect(ns[0]).toMatchObject({ kind: "price_move", title: "Fed cuts in January" });
    expect(ns[0].data).toMatchObject({ delta: "+9¢", marketId: moved.marketId, yesPrice: "590000" });

    // still moved 30 minutes later, but inside the cooldown
    expect(await notifyPriceMoves({ ...deps, now: () => at("2026-12-07T12:30:00Z") })).toEqual({ notified: 0 });
    // after the cooldown a fresh move notifies again
    await point(moved.marketId, "2026-12-07T17:30:00Z", 590_000n);
    await t.db.query("update markets set yes_price_micros = 520000 where id = $1", [moved.marketId]);
    expect(await notifyPriceMoves({ ...deps, now: () => at("2026-12-07T18:40:00Z") })).toEqual({ notified: 2 });
    const last = await rows("select data from notifications order by created_at desc limit 1");
    expect(last[0].data.delta).toBe("-7¢");
  });

  it("formats cent deltas with integers", () => {
    expect(centsDelta(90_000n)).toBe("+9¢");
    expect(centsDelta(-65_000n)).toBe("-7¢");
    expect(centsDelta(50_000n)).toBe("+5¢");
  });
});
