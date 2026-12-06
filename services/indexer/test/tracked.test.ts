import type { PublicTrade } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { computeStats, type StatMarket, type StatTrade } from "../src/stats.js";
import { upsertEvents } from "../src/sync.js";
import { ensureTrackedUser, ingestTrades, recomputeStats, TrackedWallets, whaleHandle } from "../src/tracked.js";
import { at, createTestDb, event, market, MockAdapter, type TestDb } from "./helpers.js";

const W1 = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsf3";
const W2 = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const W3 = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

describe("stats math (bigint)", () => {
  const markets = new Map<string, StatMarket>([
    ["won", { status: "resolved", result: "yes", category: "crypto" }],
    ["lost", { status: "resolved", result: "no", category: "sports" }],
    ["open", { status: "open", result: null, category: "sports" }],
  ]);
  const tr = (marketId: string, side: "buy" | "sell", usd: bigint, price: bigint, ts: number): StatTrade => ({ marketId, outcome: "yes", side, usd, price, ts });

  it("pays $1 a share on a win and zero on a loss", () => {
    const s = computeStats(
      [tr("won", "buy", 64_000_000n, 640_000n, 1), tr("lost", "buy", 30_000_000n, 300_000n, 2)],
      markets,
      null,
    );
    // won: 100 shares → $100 − $64 = +$36; lost: −$30
    expect(s).toEqual({ pnl: 6_000_000n, volume: 94_000_000n, wins: 1, losses: 1, roiBps: 638, topCategory: "crypto" });
  });

  it("realizes sells at average cost and leaves open positions out of wins/losses", () => {
    const s = computeStats(
      [
        tr("open", "buy", 50_000_000n, 500_000n, 1), // 100 shares @ 50¢
        tr("open", "buy", 70_000_000n, 700_000n, 2), // 100 shares @ 70¢ → avg 60¢
        tr("open", "sell", 80_000_000n, 800_000n, 3), // sells 100 shares for $80, cost $60
      ],
      markets,
      null,
    );
    expect(s).toMatchObject({ pnl: 20_000_000n, volume: 200_000_000n, wins: 0, losses: 0, roiBps: 3333, topCategory: "sports" });
  });

  it("counts a sold-out position, respects the window and ignores sells without a basis", () => {
    const all = [
      tr("open", "buy", 10_000_000n, 500_000n, 1_000), // 20 shares
      tr("open", "sell", 8_000_000n, 400_000n, 2_000), // sells all 20 for $8 → −$2
    ];
    expect(computeStats(all, markets, null)).toMatchObject({ pnl: -2_000_000n, wins: 0, losses: 1, roiBps: -2000 });
    // window starts after the buy: the sell has no basis → volume only
    expect(computeStats(all, markets, 1_500)).toEqual({ pnl: 0n, volume: 8_000_000n, wins: 0, losses: 0, roiBps: 0, topCategory: "sports" });
  });

  it("stays exact beyond 2^53", () => {
    const big = 9_007_199_254_740_993_000_000n; // > Number.MAX_SAFE_INTEGER micros
    const s = computeStats([tr("won", "buy", big, 500_000n, 1)], markets, null);
    expect(s.pnl).toBe(big);
    expect(s.volume).toBe(big);
    expect(s.roiBps).toBe(10_000);
  });
});

describe("tracked wallets", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    await t.db.query("truncate events, users cascade");
    await upsertEvents(t.db, "jupiter", [
      event("e1", [market("m1")], { category: "crypto" }),
      event("e2", [market("m2", { status: "resolved", result: "yes" })], { category: "sports", status: "resolved" }),
    ], at("2026-12-07T00:00:00Z"));
  });

  const trade = (ref: string, wallet: string, over: Partial<PublicTrade> = {}): PublicTrade => ({
    venue: "jupiter", venueMarketId: "m1", wallet, outcome: "yes", side: "buy", usd: 600_000_000n, price: 600_000n,
    ts: Date.parse("2026-12-07T09:00:00Z") / 1000, ref, ...over,
  });
  const opts = { maxWallets: 2, minVolumeMicros: 500_000_000n, walletsPerCycle: 5, throttleMs: 2500, now: () => at("2026-12-07T10:00:00Z") };

  it("names a tracked wallet like a whale and reuses it", async () => {
    expect(whaleHandle(W1)).toBe("whale 7xK…f3");
    const a = await ensureTrackedUser(t.db, W1);
    const b = await ensureTrackedUser(t.db, W1);
    expect(a.created).toBe(true);
    expect(b).toEqual({ userId: a.userId, created: false });
    const u = (await t.db.query("select handle, kind, privy_id from users where id = $1", [a.userId])).rows[0];
    expect(u).toEqual({ handle: "whale 7xK…f3", kind: "tracked", privy_id: null });
    expect((await t.db.query("select kind, chain from wallets where address = $1", [W1])).rows[0]).toEqual({ kind: "tracked", chain: "solana" });

    // same short form, different wallet → longer handle, no failure
    const twin = "7xKzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzf3";
    const c = await ensureTrackedUser(t.db, twin);
    expect((await t.db.query("select handle from users where id = $1", [c.userId])).rows[0].handle).toBe("whale 7xKz…zf3");
  });

  it("dedupes trade posts on the venue ref", async () => {
    const { userId } = await ensureTrackedUser(t.db, W1);
    const trades = [trade("order-1", W1), trade("order-2", W1, { side: "sell", usd: 100_000_000n }), trade("order-1", W1), trade("order-9", W2), trade("order-10", W1, { venueMarketId: "unknown" })];
    expect(await ingestTrades(t.db, trades)).toBe(2);
    expect(await ingestTrades(t.db, trades)).toBe(0);
    const posts = (await t.db.query("select user_id, kind, side, usd_micros, price_micros, source_ref, created_at from posts order by source_ref")).rows;
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({ user_id: userId, kind: "trade", side: "buy", usd_micros: 600_000_000n, price_micros: 600_000n, source_ref: "order-1" });
    expect(posts[0].created_at.toISOString()).toBe("2026-12-07T09:00:00.000Z");
  });

  it("promotes the biggest wallets up to the cap, throttles, and writes stats per period", async () => {
    const a = new MockAdapter();
    a.trades = [
      trade("t1", W1, { usd: 900_000_000n }),
      trade("t2", W2, { usd: 700_000_000n }),
      trade("t3", W3, { usd: 650_000_000n }), // over the threshold but the cap is 2
      trade("t4", "smallfish1111111111111111111111111111111111", { usd: 5_000_000n }),
      trade("t5", W1, { venueMarketId: "m2", usd: 50_000_000n, price: 500_000n, ts: Date.parse("2026-11-01T00:00:00Z") / 1000 }),
    ];
    const sleeps: number[] = [];
    const tw = new TrackedWallets(t.db, a, { ...opts, sleep: async (ms) => void sleeps.push(ms) });

    const r1 = await tw.cycle();
    expect(r1).toMatchObject({ discovered: 5, promoted: 2, refreshed: 2 });
    expect(sleeps).toEqual([2500, 2500]);
    const tracked = (await t.db.query("select address from wallets where kind = 'tracked' order by address")).rows.map((x) => x.address);
    expect(tracked).toEqual([W1, W2].sort());
    expect(Number((await t.db.query("select count(*) n from posts")).rows[0].n)).toBe(3);

    const r2 = await tw.cycle(); // same feed again: nothing new, nobody else promoted
    expect(r2).toMatchObject({ promoted: 0, posts: 0 });
    expect(Number((await t.db.query("select count(*) n from posts")).rows[0].n)).toBe(3);
    expect(Number((await t.db.query("select count(*) n from users where kind = 'tracked'")).rows[0].n)).toBe(2);
    // per-wallet calls carry the wallet; the feed call does not
    expect(a.tradeCalls.filter((c) => c.wallet === W1).length).toBe(2);

    const u1 = (await t.db.query("select user_id from wallets where address = $1", [W1])).rows[0].user_id;
    const stats = Object.fromEntries((await t.db.query("select * from user_stats where user_id = $1", [u1])).rows.map((s) => [s.period, s]));
    // all time: $900 open buy + $50 buy in a market that resolved YES at 50¢ → 100 shares → +$50
    expect(stats.all).toMatchObject({ pnl_micros: 50_000_000n, volume_micros: 950_000_000n, wins: 1, losses: 0, roi_bps: 10_000, top_category: "crypto" });
    // the winning trade is older than a week
    expect(stats.week).toMatchObject({ pnl_micros: 0n, volume_micros: 900_000_000n, wins: 0, losses: 0, roi_bps: 0 });
    expect(stats.day).toMatchObject({ volume_micros: 900_000_000n });
    expect(stats.season).toMatchObject({ pnl_micros: 50_000_000n, wins: 1 });
  });

  it("recomputing stats twice gives the same rows", async () => {
    const { userId } = await ensureTrackedUser(t.db, W1);
    await ingestTrades(t.db, [trade("a", W1, { venueMarketId: "m2", usd: 25_000_000n, price: 250_000n })]);
    await recomputeStats(t.db, userId, at("2026-12-07T10:00:00Z"));
    await recomputeStats(t.db, userId, at("2026-12-07T10:00:00Z"));
    const rows = (await t.db.query("select period, pnl_micros from user_stats where user_id = $1 order by period", [userId])).rows;
    expect(rows).toEqual([
      { period: "all", pnl_micros: 75_000_000n },
      { period: "day", pnl_micros: 75_000_000n },
      { period: "season", pnl_micros: 75_000_000n },
      { period: "week", pnl_micros: 75_000_000n },
    ]);
  });
});
