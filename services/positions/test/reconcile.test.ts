import type { AddressInfo } from "node:net";
import type { VenueAdapter, VenuePosition } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reconcileWallet, reconcileWalletOnVenue, walletsWithRecentActivity } from "../src/reconcile.js";
import { createPositionsServer, extractAddresses, ReconcileQueue } from "../src/server.js";
import { addMarket, addPosition, addUser, addWallet, at, createTestDb, reset, type TestDb } from "./helpers.js";

const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const OTHER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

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

/** Only getPositions exists: reconciliation must not need anything else from a venue. */
function venue(id: "jupiter" | "pm_amm", positions: VenuePosition[] | Error, calls: string[] = []): VenueAdapter {
  return {
    id,
    async getPositions(wallet: string) {
      calls.push(wallet);
      if (positions instanceof Error) throw positions;
      return positions;
    },
  } as unknown as VenueAdapter;
}
const vm = async (marketId: string): Promise<string> => (await rows("select venue_market_id v from markets where id = $1", [marketId]))[0].v;
const OLD = "2026-12-07T10:00:00Z";
const now = () => at("2026-12-07T12:00:00Z");
const age = (): Promise<unknown> => t.db.query("update positions set updated_at = $1", [OLD]);

describe("positions reconciliation", () => {
  it("repairs share drift without touching cost, and logs it", async () => {
    const u = await addUser(t.db, "ann");
    await addWallet(t.db, u, WALLET);
    const m = await addMarket(t.db);
    await addPosition(t.db, u, m.marketId, "yes", 10_000_000n, 6_400_000n);
    await age();
    const calls: string[] = [];
    const a = venue("jupiter", [{ venueMarketId: await vm(m.marketId), outcome: "yes", shares: 9_410_000n, avgPrice: 100_000n }], calls);

    const repairs = await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now });
    expect(repairs).toEqual([{ userId: u, venue: "jupiter", marketId: m.marketId, outcome: "yes", from: 10_000_000n, to: 9_410_000n, reason: "drift" }]);
    expect(calls).toEqual([WALLET]);
    expect(await rows("select shares, cost_micros from positions")).toEqual([{ shares: 9_410_000n, cost_micros: 6_400_000n }]);
    const [log] = await rows("select user_id, actor, action, detail from audit_log");
    expect(log).toMatchObject({ user_id: u, actor: "positions", action: "position_repair" });
    expect(log.detail).toEqual({ venue: "jupiter", marketId: m.marketId, outcome: "yes", from: "10000000", to: "9410000", reason: "drift", wallet: WALLET });

    // in sync now → nothing to do, nothing logged
    expect(await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now })).toEqual([]);
    expect(await rows("select count(*)::int n from audit_log")).toEqual([{ n: 1 }]);
  });

  it("zeroes cost only when shares hit zero", async () => {
    const u = await addUser(t.db, "bob");
    const m = await addMarket(t.db);
    await addPosition(t.db, u, m.marketId, "no", 5_000_000n, 2_000_000n);
    await age();
    const repairs = await reconcileWalletOnVenue(t.db, venue("jupiter", []), { userId: u, address: WALLET }, { now });
    expect(repairs).toMatchObject([{ from: 5_000_000n, to: 0n, reason: "missing_on_chain" }]);
    expect(await rows("select shares, cost_micros, realized_pnl_micros from positions")).toEqual([{ shares: 0n, cost_micros: 0n, realized_pnl_micros: 0n }]);
  });

  it("never zeroes a position in a market of another collateral than the adapter's (stale devnet test-mint config)", async () => {
    const u = await addUser(t.db, "tess");
    const m = await addMarket(t.db, { venue: "pm_amm" });
    await t.db.query(`update markets set meta = meta || '{"collateralMint": "TestMint111"}'::jsonb where id = $1`, [m.marketId]);
    await addPosition(t.db, u, m.marketId, "no", 21_526_671n, 10_000_000n, "pm_amm");
    await age();
    const onMusdc = { ...venue("pm_amm", []), collateral: { symbol: "USDC", mint: "MusdcMint111", decimals: 6 } } as VenueAdapter;
    expect(await reconcileWalletOnVenue(t.db, onMusdc, { userId: u, address: WALLET }, { now })).toEqual([]);
    expect(await rows("select shares, cost_micros from positions")).toEqual([{ shares: 21_526_671n, cost_micros: 10_000_000n }]);
    // the same adapter on the market's own collateral still repairs it
    const onTest = { ...venue("pm_amm", []), collateral: { symbol: "USDC", mint: "TestMint111", decimals: 6 } } as VenueAdapter;
    expect(await reconcileWalletOnVenue(t.db, onTest, { userId: u, address: WALLET }, { now })).toMatchObject([{ to: 0n, reason: "missing_on_chain" }]);
  });

  it("adds a position that exists on chain but not in the table", async () => {
    const u = await addUser(t.db, "cy");
    const m = await addMarket(t.db);
    const a = venue("jupiter", [
      { venueMarketId: await vm(m.marketId), outcome: "yes", shares: 9_410_000n, avgPrice: 517_000n },
      { venueMarketId: "not-indexed", outcome: "yes", shares: 1_000_000n },
    ]);
    const repairs = await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now });
    expect(repairs).toMatchObject([{ marketId: m.marketId, from: 0n, to: 9_410_000n, reason: "missing_in_db" }]);
    // cost = ceil(9.41 × 51.7¢)
    expect(await rows("select venue_id, shares, cost_micros from positions")).toEqual([{ venue_id: "jupiter", shares: 9_410_000n, cost_micros: 4_864_970n }]);
    expect(await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now })).toEqual([]);
  });

  it("leaves fresh rows, orders in flight and resolved markets alone", async () => {
    const u = await addUser(t.db, "dee");
    const fresh = await addMarket(t.db);
    const busy = await addMarket(t.db);
    const resolved = await addMarket(t.db, { status: "resolved", result: "yes" });
    const incoming = await addMarket(t.db);
    for (const m of [fresh, busy, resolved]) await addPosition(t.db, u, m.marketId, "yes", 5_000_000n, 2_000_000n);
    await age();
    await t.db.query("update positions set updated_at = '2026-12-07T11:59:30Z' where market_id = $1", [fresh.marketId]);
    const order = (marketId: string, key: string): Promise<unknown> =>
      t.db.query(
        `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, venue_id, state, updated_at)
         values ($1, $2, $3, 'yes', 'buy', 5000000, 9000000, 'jupiter', 'PLACING', $4)`,
        [u, marketId, key, OLD],
      );
    await order(busy.marketId, "k1");
    await order(incoming.marketId, "k2"); // buy still placing: the chain may already show shares

    const a = venue("jupiter", [{ venueMarketId: await vm(incoming.marketId), outcome: "yes", shares: 9_000_000n }]);
    expect(await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now })).toEqual([]);
    expect(await rows("select count(*)::int n from positions where shares = 5000000")).toEqual([{ n: 3 }]);
    expect(await rows("select count(*)::int n from audit_log")).toEqual([{ n: 0 }]);

    // once the orders are reconciled and the grace period is over, the same state is repaired
    await t.db.query("update orders set state = 'RECONCILED'");
    await age();
    const repairs = await reconcileWalletOnVenue(t.db, a, { userId: u, address: WALLET }, { now });
    expect(repairs.map((r) => r.reason).sort()).toEqual(["missing_in_db", "missing_on_chain", "missing_on_chain"]);
    expect(await rows("select shares from positions where market_id = $1", [resolved.marketId])).toEqual([{ shares: 5_000_000n }]);
  });

  it("never reads a venue error as 'no positions', and keeps venues apart", async () => {
    const u = await addUser(t.db, "eve");
    const jup = await addMarket(t.db);
    const crew = await addMarket(t.db, { venue: "pm_amm" });
    await addPosition(t.db, u, jup.marketId, "yes", 5_000_000n, 2_000_000n, "jupiter");
    await addPosition(t.db, u, crew.marketId, "yes", 8_000_000n, 3_000_000n, "pm_amm");
    await age();
    const adapters = {
      jupiter: venue("jupiter", new Error("429")),
      pm_amm: venue("pm_amm", [{ venueMarketId: await vm(crew.marketId), outcome: "yes", shares: 7_000_000n }]),
    };
    const repairs = await reconcileWallet(t.db, adapters, { userId: u, address: WALLET }, { now });
    expect(repairs).toMatchObject([{ venue: "pm_amm", from: 8_000_000n, to: 7_000_000n }]);
    expect(await rows("select venue_id, shares, cost_micros from positions order by venue_id")).toEqual([
      { venue_id: "jupiter", shares: 5_000_000n, cost_micros: 2_000_000n },
      { venue_id: "pm_amm", shares: 7_000_000n, cost_micros: 3_000_000n },
    ]);
  });

  it("never repairs demo positions, and skips a demo venue", async () => {
    const u = await addUser(t.db, "demo");
    const m = await addMarket(t.db);
    await t.db.query(`update events set meta = meta || '{"demo": true}'::jsonb where id = $1`, [m.eventId]);
    await addPosition(t.db, u, m.marketId, "yes", 5_000_000n, 2_000_000n);
    await age();
    expect(await reconcileWalletOnVenue(t.db, venue("jupiter", []), { userId: u, address: WALLET }, { now })).toEqual([]);
    const calls: string[] = [];
    const demo = { ...venue("pm_amm", [], calls), demo: true } as VenueAdapter;
    expect(await reconcileWallet(t.db, { pm_amm: demo }, { userId: u, address: WALLET }, { now })).toEqual([]);
    expect(calls).toEqual([]);
    expect(await rows("select shares from positions")).toEqual([{ shares: 5_000_000n }]);
  });

  it("never zeroes a paper position (DEMO_MODE paper trade on a real market: no on-chain truth)", async () => {
    const u = await addUser(t.db, "tun");
    const m = await addMarket(t.db);
    await addPosition(t.db, u, m.marketId, "yes", 5_000_000n, 2_000_000n);
    await t.db.query(
      `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, shares_filled, usd_filled_micros, venue_id, state, legs, updated_at, created_at)
       values ($1, $2, 'paper-1', 'yes', 'buy', 2000000, 5000000, 5000000, 2000000, 'jupiter', 'RECONCILED', '[{"step":"paper_fill","demo":true,"paper":true}]', $3, $3)`,
      [u, m.marketId, OLD],
    );
    await age();
    expect(await reconcileWalletOnVenue(t.db, venue("jupiter", []), { userId: u, address: WALLET }, { now })).toEqual([]);
    expect(await rows("select shares from positions")).toEqual([{ shares: 5_000_000n }]);
  });

  it("picks embedded wallets with recent orders or open positions", async () => {
    const trader = await addUser(t.db, "trader");
    const holder = await addUser(t.db, "holder");
    const idle = await addUser(t.db, "idle");
    const whale = await addUser(t.db, "whale");
    await addWallet(t.db, trader, WALLET);
    await addWallet(t.db, holder, OTHER);
    await addWallet(t.db, idle, "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T");
    await addWallet(t.db, whale, "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", "tracked");
    const m = await addMarket(t.db);
    await addPosition(t.db, holder, m.marketId, "yes", 1n, 1n);
    await addPosition(t.db, whale, m.marketId, "yes", 1n, 1n);
    await t.db.query(
      `insert into orders (user_id, market_id, idempotency_key, outcome, side, usd_micros, shares_est, venue_id, state, updated_at)
       values ($1, $2, 'k', 'yes', 'buy', 5000000, 9000000, 'jupiter', 'RECONCILED', '2026-12-07T09:00:00Z')`,
      [trader, m.marketId],
    );
    const got = await walletsWithRecentActivity(t.db, now(), 24 * 3_600_000, 10);
    expect(got).toEqual([{ userId: trader, address: WALLET }, { userId: holder, address: OTHER }]);
  });
});

describe("POST /webhook/helius", () => {
  it("pulls account addresses out of raw and enhanced payloads", () => {
    const got = extractAddresses([
      { feePayer: WALLET, signature: "5".repeat(88), tokenTransfers: [{ toUserAccount: OTHER, tokenAmount: 5 }] },
      { transaction: { message: { accountKeys: ["11111111111111111111111111111111"] } } },
    ]);
    expect([...got].sort()).toEqual(["11111111111111111111111111111111", WALLET, OTHER].sort());
  });

  it("checks the shared secret, queues known wallets, and repairs them", async () => {
    const u = await addUser(t.db, "ann");
    await addWallet(t.db, u, WALLET);
    const m = await addMarket(t.db);
    await addPosition(t.db, u, m.marketId, "yes", 10_000_000n, 6_400_000n);
    await age();
    const calls: string[] = [];
    const adapters = { jupiter: venue("jupiter", [{ venueMarketId: await vm(m.marketId), outcome: "yes", shares: 4_000_000n }], calls) };
    const queue = new ReconcileQueue(t.db, adapters, { delayMs: 300, now }); // wide enough that both webhooks land in one batch on a slow CI runner
    const server = createPositionsServer({ db: t.db, queue, secret: "s3cret" });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (headers: Record<string, string>, body: unknown = [{ feePayer: WALLET, accountData: [{ account: OTHER }] }]): Promise<Response> =>
      fetch(`${base}/webhook/helius`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

    try {
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await post({})).status).toBe(401);
      expect((await post({ authorization: "wrong!" })).status).toBe(401);
      expect((await post({ authorization: "s3cret" }, "{not json")).status).toBe(400);
      expect(calls).toEqual([]);

      const ok = await post({ authorization: "s3cret" });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, queued: 1 });
      const again = await post({ "x-webhook-secret": "s3cret" }); // burst → one reconciliation
      expect(again.status).toBe(200);
      await queue.idle();
      expect(calls).toEqual([WALLET]);
      expect(await rows("select shares, cost_micros from positions")).toEqual([{ shares: 4_000_000n, cost_micros: 6_400_000n }]);
      expect(await rows("select count(*)::int n from audit_log where action = 'position_repair'")).toEqual([{ n: 1 }]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("refuses to run without a configured secret", async () => {
    const queue = new ReconcileQueue(t.db, {}, { delayMs: 10 });
    const server = createPositionsServer({ db: t.db, queue });
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/helius`, { method: "POST", body: "[]" });
      expect(res.status).toBe(503);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
