import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Backoff, createExecutorClient } from "../src/executor.js";
import { usdLabel } from "../src/notify.js";
import { redeemWinners, runRedeemKeeper, settleResolved } from "../src/redeem.js";
import { runSweeper } from "../src/sweeper.js";
import { addMarket, addPosition, addUser, at, createTestDb, FakeExecutor, FakePublisher, reset, type TestDb } from "./helpers.js";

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

const now = () => at("2026-12-07T12:00:00Z");
const rows = async (sql: string, params: unknown[] = []): Promise<any[]> => (await t.db.query(sql, params)).rows;

describe("redeem keeper", () => {
  it("settles a win: $1 a share, position zeroed, executor redeem, 'You won $128'", async () => {
    const u = await addUser(t.db, "ann");
    const { marketId, eventId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 128_000_000n, 81_920_000n);
    const executor = new FakeExecutor();
    const pub = new FakePublisher();

    const r = await runRedeemKeeper({ db: t.db, executor, pub, now });
    expect(r).toMatchObject({ settled: 1, won: 1, lost: 0, done: 1, failed: 0 });

    const [s] = await rows("select * from settlements");
    expect(s).toMatchObject({
      user_id: u, market_id: marketId, outcome: "yes", shares: 128_000_000n, cost_micros: 81_920_000n,
      payout_micros: 128_000_000n, won: true, redeem_state: "done", redeem_tx: "sig111",
    });
    const [p] = await rows("select shares, cost_micros, realized_pnl_micros from positions");
    expect(p).toEqual({ shares: 0n, cost_micros: 0n, realized_pnl_micros: 46_080_000n });
    expect(executor.calls).toEqual([{ op: "redeem", userId: u, marketId, outcome: "yes" }]);

    const [n] = await rows("select kind, title, body, data from notifications");
    expect(n).toMatchObject({ kind: "won", title: "You won $128", body: "on BTC above $120k" });
    expect(n.data).toMatchObject({ eventId, marketId, settlementId: s.id, usd: "128000000", outcome: "yes" });
    expect(pub.sent[0]).toMatchObject({
      channel: `forefi:user:${u}`,
      message: { type: "notification", notification: { kind: "won", title: "You won $128", marketId, read: false } },
    });
    expect(pub.sent[1]).toEqual({ channel: `forefi:user:${u}`, message: { type: "balance" } });
  });

  it("settles a paper position (DEMO_MODE) like any other, labelled Demo", async () => {
    const u = await addUser(t.db, "tun");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 10_000_000n, 4_000_000n);
    await t.db.query(
      `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, shares_filled, usd_filled_micros, venue_id, state, legs)
       values ($1, $2, 'paper-1', 'yes', 'buy', 4000000, 10000000, 10000000, 4000000, 'jupiter', 'RECONCILED', '[{"step":"paper_fill","demo":true,"paper":true}]')`,
      [u, marketId],
    );
    const executor = new FakeExecutor();
    const r = await runRedeemKeeper({ db: t.db, executor, now });
    expect(r).toMatchObject({ settled: 1, won: 1, done: 1 });
    // The executor's demo book answers {tx: null} for it and counts the payout in the paper ledger.
    expect(executor.calls).toEqual([{ op: "redeem", userId: u, marketId, outcome: "yes" }]);
    const [s] = await rows("select payout_micros, won from settlements");
    expect(s).toEqual({ payout_micros: 10_000_000n, won: true });
    const [n] = await rows("select title, data from notifications");
    expect(n.title).toBe("You won $10 · Demo");
    expect(n.data).toMatchObject({ demo: true });
  });

  it("settles a loss without any transaction", async () => {
    const u = await addUser(t.db, "bob");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "no" });
    await addPosition(t.db, u, marketId, "yes", 40_000_000n, 20_500_000n);
    const executor = new FakeExecutor();

    const r = await runRedeemKeeper({ db: t.db, executor, now });
    expect(r).toMatchObject({ settled: 1, won: 0, lost: 1, done: 0 });
    expect(executor.calls).toEqual([]);
    const [s] = await rows("select payout_micros, won, redeem_state, cost_micros from settlements");
    expect(s).toEqual({ payout_micros: 0n, won: false, redeem_state: "done", cost_micros: 20_500_000n });
    const [p] = await rows("select shares, cost_micros, realized_pnl_micros from positions");
    expect(p).toEqual({ shares: 0n, cost_micros: 0n, realized_pnl_micros: -20_500_000n });
    const [n] = await rows("select kind, title from notifications");
    expect(n).toEqual({ kind: "lost", title: "You lost $20.50" });
  });

  it("ignores open markets, resolved markets without a result, and empty positions", async () => {
    const u = await addUser(t.db, "cy");
    const open = await addMarket(t.db, { status: "open" });
    const noResult = await addMarket(t.db, { status: "resolved", result: null });
    const empty = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, open.marketId, "yes", 5_000_000n, 1n);
    await addPosition(t.db, u, noResult.marketId, "yes", 5_000_000n, 1n);
    await addPosition(t.db, u, empty.marketId, "yes", 0n, 0n);
    expect(await runRedeemKeeper({ db: t.db, executor: new FakeExecutor(), now })).toMatchObject({ settled: 0, done: 0 });
    expect(await rows("select 1 from settlements")).toEqual([]);
  });

  it("is safe to run twice — in sequence and at the same time", async () => {
    const users = await Promise.all(["a", "b", "c", "d"].map((h) => addUser(t.db, h)));
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    for (const [i, u] of users.entries()) await addPosition(t.db, u, marketId, i % 2 ? "no" : "yes", 10_000_000n, 4_000_000n);
    const executor = new FakeExecutor();
    executor.delayMs = 30;
    const pub = new FakePublisher();
    const deps = { db: t.db, executor, pub, now };

    await Promise.all([runRedeemKeeper(deps), runRedeemKeeper(deps), runRedeemKeeper(deps)]);
    await runRedeemKeeper(deps);
    await runRedeemKeeper(deps);

    expect(await rows("select count(*)::int n from settlements")).toEqual([{ n: 4 }]);
    expect(await rows("select count(*)::int n from notifications")).toEqual([{ n: 4 }]);
    expect(await rows("select count(*)::int n from settlements where won and redeem_state = 'done'")).toEqual([{ n: 2 }]);
    expect(executor.calls.filter((c) => c.op === "redeem")).toHaveLength(2); // one call per winner, ever
    expect(await rows("select sum(realized_pnl_micros)::bigint s from positions")).toEqual([{ s: 2n * 6_000_000n - 2n * 4_000_000n }]);
    expect(pub.sent.filter((m) => m.message.type === "notification")).toHaveLength(4);
  });

  it("a settlement that already exists is never paid twice", async () => {
    const u = await addUser(t.db, "dee");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 10_000_000n, 4_000_000n);
    await runRedeemKeeper({ db: t.db, executor: new FakeExecutor(), now });
    // shares re-appear (e.g. a wrong repair) — no second settlement, no second notification
    await t.db.query("update positions set shares = 10000000");
    const executor = new FakeExecutor();
    expect(await runRedeemKeeper({ db: t.db, executor, now })).toMatchObject({ settled: 0, done: 0 });
    expect(executor.calls).toEqual([]);
    expect(await rows("select count(*)::int n from settlements")).toEqual([{ n: 1 }]);
    expect(await rows("select shares, realized_pnl_micros from positions")).toEqual([{ shares: 0n, realized_pnl_micros: 6_000_000n }]);
  });

  it("retries the executor with backoff, then parks the settlement as failed", async () => {
    const u = await addUser(t.db, "eve");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 10_000_000n, 4_000_000n);
    const executor = new FakeExecutor();
    executor.failures = 2;
    const backoff = new Backoff(30_000);
    let clock = Date.parse("2026-12-07T12:00:00Z");
    const deps = { db: t.db, executor, backoff, now: () => new Date(clock) };

    expect(await runRedeemKeeper(deps)).toMatchObject({ settled: 1, done: 0, retry: 1 });
    expect(await rows("select redeem_state from settlements")).toEqual([{ redeem_state: "sent" }]);
    clock += 10_000; // inside the backoff window → no call
    expect(await redeemWinners(deps)).toEqual({ done: 0, failed: 0, retry: 0 });
    expect(executor.calls).toHaveLength(1);
    clock += 25_000; // 35s after the first failure
    expect(await redeemWinners(deps)).toMatchObject({ retry: 1 });
    clock += 61_000; // second wait is 60s
    expect(await redeemWinners(deps)).toMatchObject({ done: 1 });
    expect(executor.calls).toHaveLength(3);
    expect(await rows("select redeem_state, redeem_tx from settlements")).toEqual([{ redeem_state: "done", redeem_tx: "sig111" }]);

    // a different settlement that keeps failing ends as `failed` with an audit row
    const v = await addUser(t.db, "fay");
    const m2 = await addMarket(t.db, { status: "resolved", result: "no" });
    await addPosition(t.db, v, m2.marketId, "no", 3_000_000n, 1_000_000n);
    const down = new FakeExecutor();
    down.failures = 99;
    const d2 = { db: t.db, executor: down, backoff: new Backoff(1), maxAttempts: 3, now: () => new Date((clock += 60_000)) };
    await runRedeemKeeper(d2);
    await redeemWinners(d2);
    expect(await redeemWinners(d2)).toMatchObject({ failed: 1 });
    expect(await rows("select redeem_state from settlements where user_id = $1", [v])).toEqual([{ redeem_state: "failed" }]);
    expect(await rows("select count(*)::int n from audit_log where action = 'redeem_failed'")).toEqual([{ n: 1 }]);
    await redeemWinners(d2);
    expect(down.calls).toHaveLength(3);
  });

  it("formats dollars without floats", () => {
    expect(usdLabel(128_000_000n)).toBe("$128");
    expect(usdLabel(20_500_000n)).toBe("$20.50");
    expect(usdLabel(1_234_567_890_000n)).toBe("$1,234,567.89");
    expect(usdLabel(4_999n)).toBe("$0");
  });
});

describe("sweeper", () => {
  it("sweeps once after a redeem, again only after a new signal", async () => {
    const u = await addUser(t.db, "ann");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 10_000_000n, 4_000_000n);
    const executor = new FakeExecutor();
    await runRedeemKeeper({ db: t.db, executor, now: () => at("2026-12-07T12:00:00Z") });

    const sweeps = (): number => executor.calls.filter((c) => c.op === "sweep").length;
    // too early: the payout has to land first
    expect(await runSweeper({ db: t.db, executor, now: () => at("2026-12-07T12:00:05Z") })).toEqual({ swept: 0, failed: 0 });
    expect(await runSweeper({ db: t.db, executor, now: () => at("2026-12-07T12:01:00Z") })).toEqual({ swept: 1, failed: 0 });
    expect(await runSweeper({ db: t.db, executor, now: () => at("2026-12-07T12:02:00Z") })).toEqual({ swept: 0, failed: 0 });
    expect(sweeps()).toBe(1);
    expect(executor.calls.at(-1)).toEqual({ op: "sweep", userId: u });

    // a sell fills on Jupiter later → one more sweep; a pm_amm sell is not a JupUSD signal
    const open = await addMarket(t.db);
    const crew = await addMarket(t.db, { venue: "pm_amm" });
    const order = (market: string, venue: string, key: string): Promise<unknown> =>
      t.db.query(
        `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, venue_id, state, updated_at)
         values ($1, $2, $3, 'yes', 'sell', 5000000, 9000000, $4, 'RECONCILED', '2026-12-07T13:00:00Z')`,
        [u, market, key, venue],
      );
    await order(crew.marketId, "pm_amm", "k1");
    expect(await runSweeper({ db: t.db, executor, now: () => at("2026-12-07T13:05:00Z") })).toEqual({ swept: 0, failed: 0 });
    await order(open.marketId, "jupiter", "k2");
    const [a, b] = await Promise.all([
      runSweeper({ db: t.db, executor, now: () => at("2026-12-07T13:05:00Z") }),
      runSweeper({ db: t.db, executor, now: () => at("2026-12-07T13:05:00Z") }),
    ]);
    expect(a.swept + b.swept).toBe(1);
    expect(sweeps()).toBe(2);
  });

  it("keeps the signal when the executor fails", async () => {
    const u = await addUser(t.db, "bob");
    const { marketId } = await addMarket(t.db, { status: "resolved", result: "yes" });
    await addPosition(t.db, u, marketId, "yes", 10_000_000n, 4_000_000n);
    const executor = new FakeExecutor();
    await runRedeemKeeper({ db: t.db, executor, now: () => at("2026-12-07T12:00:00Z") });
    executor.failures = 1;
    const backoff = new Backoff(30_000);
    expect(await runSweeper({ db: t.db, executor, backoff, now: () => at("2026-12-07T12:01:00Z") })).toEqual({ swept: 0, failed: 1 });
    expect(await runSweeper({ db: t.db, executor, backoff, now: () => at("2026-12-07T12:01:10Z") })).toEqual({ swept: 0, failed: 0 }); // backing off
    expect(await runSweeper({ db: t.db, executor, backoff, now: () => at("2026-12-07T12:02:00Z") })).toEqual({ swept: 1, failed: 0 });
  });
});

describe("executor client", () => {
  it("speaks the internal API: paths, key header, JSON bodies, errors", async () => {
    const seen: { url: string; key: string | null; body: unknown }[] = [];
    let status = 200;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), key: new Headers(init?.headers).get("x-internal-key"), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(status === 200 ? { tx: seen.length === 2 ? null : "sigA" } : { error: { code: "boom" } }), { status });
    }) as typeof fetch;
    const c = createExecutorClient({ url: "http://localhost:8790/", internalKey: "dev-key", fetchImpl });
    expect(await c.redeem("u1", "m1", "yes")).toEqual({ tx: "sigA" });
    expect(await c.sweep("u1")).toEqual({ tx: null });
    expect(await c.resolveCrewMarket("m1", "no")).toEqual({ tx: "sigA" });
    expect(seen).toEqual([
      { url: "http://localhost:8790/internal/redeem", key: "dev-key", body: { userId: "u1", marketId: "m1", outcome: "yes" } },
      { url: "http://localhost:8790/internal/sweep", key: "dev-key", body: { userId: "u1" } },
      { url: "http://localhost:8790/internal/crew/markets/m1/resolve", key: "dev-key", body: { outcome: "no" } },
    ]);
    status = 503;
    await expect(c.sweep("u1")).rejects.toThrow(/503/);
  });
});
