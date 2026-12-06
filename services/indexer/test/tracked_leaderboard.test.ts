import type { PublicTrade, TopWallet } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertEvents } from "../src/sync.js";
import { ensureTrackedUser, TrackedWallets } from "../src/tracked.js";
import { at, createTestDb, event, market, MockAdapter, type TestDb } from "./helpers.js";

const W1 = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsf3";
const W2 = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const W3 = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const W4 = "HVxUwxuEfCwh8G1qxFCVBE6pjua9f4vsvGrzETE6PqBo";
const USD = 1_000_000n;

const top = (wallet: string, rank: number, over: Partial<TopWallet> = {}): TopWallet => ({ wallet, rank, pnl: 0n, volume: 0n, wins: 0, losses: 0, ...over });

describe("tracked wallets from the venue leaderboard", () => {
  let t: TestDb;
  let clock: Date;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    clock = at("2026-12-07T10:00:00Z");
    await t.db.query("truncate events, users cascade");
    await upsertEvents(t.db, "jupiter", [
      event("e1", [market("m1")], { category: "crypto" }),
      event("e2", [market("m2", { status: "resolved", result: "yes" })], { category: "sports", status: "resolved" }),
    ], at("2026-12-07T00:00:00Z"));
  });

  const trade = (ref: string, wallet: string, over: Partial<PublicTrade> = {}): PublicTrade => ({
    venue: "jupiter", venueMarketId: "m1", wallet, outcome: "yes", side: "buy", usd: 600n * USD, price: 600_000n,
    ts: Date.parse("2026-12-07T09:00:00Z"), ref, ...over,
  });
  const opts = (over: Partial<ConstructorParameters<typeof TrackedWallets>[2]> = {}) => ({
    maxWallets: 3, minVolumeMicros: 500n * USD, walletsPerCycle: 10, throttleMs: 2500, now: () => clock, sleep: async () => {}, ...over,
  });
  const boards = () => ({
    week: [top(W1, 1, { pnl: 100n * USD, volume: 400n * USD, wins: 3, losses: 1 }), top(W2, 2, { pnl: -50n * USD, volume: 200n * USD, wins: 0, losses: 2 })],
    season: [top(W2, 1, { pnl: 70n * USD, volume: 900n * USD, wins: 4, losses: 2 }), top(W3, 2, { pnl: 10n * USD, volume: 30n * USD, wins: 1, losses: 0 })],
    all: [top(W3, 1, { pnl: 5_000n * USD, volume: 20_000n * USD, wins: 40, losses: 10 }), top(W4, 2), top(W1, 3, { pnl: 1_000n * USD, volume: 0n, wins: 9, losses: 0 })],
  });
  const tracked = async () =>
    (await t.db.query("select w.address, u.id, u.handle, u.kind, w.kind as wallet_kind from wallets w join users u on u.id = w.user_id where w.kind = 'tracked' order by w.address")).rows;
  const statsOf = async (address: string) =>
    Object.fromEntries(
      (await t.db.query("select s.* from user_stats s join wallets w on w.user_id = s.user_id where w.address = $1", [address])).rows.map((s) => [s.period, s]),
    );
  const count = async (sql: string) => Number((await t.db.query(`select count(*) n from ${sql}`)).rows[0].n);

  it("fills the set from the boards up to the cap, round-robin by rank, and keeps handles stable", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    // W2 is already tracked (found earlier through the trade feed).
    const before = await ensureTrackedUser(t.db, W2);
    const tw = new TrackedWallets(t.db, a, opts());

    const r1 = await tw.pass();
    expect(r1).toMatchObject({ source: "leaderboard", discovered: 4, promoted: 2, stats: 3 });
    expect(a.topCalls.map((c) => c.period).sort()).toEqual(["all", "day", "season", "week"]);
    const first = await tracked();
    // order of entry: W1 (week #1), W2 (season #1), W3 (all #1); W4 (all #2) is over the cap of 3
    expect(first.map((x) => x.address).sort()).toEqual([W1, W2, W3].sort());
    expect(first.every((x) => x.kind === "tracked" && x.wallet_kind === "tracked")).toBe(true);
    expect(first.find((x) => x.address === W1)!.handle).toBe("whale 7xK…f3");
    expect(first.find((x) => x.address === W2)!.id).toBe(before.userId);

    // within the refresh window the boards are not read again
    await tw.pass();
    expect(a.topCalls).toHaveLength(4);

    // boards change completely; an operator renamed a whale meanwhile
    await t.db.query("update users set handle = 'whale renamed' where id = $1", [before.userId]);
    a.boards = { week: [top(W4, 1), top(W2, 2, { pnl: 1n * USD, volume: 2n * USD })], all: [top(W3, 1)] };
    clock = at("2026-12-07T10:31:00Z");
    const r3 = await tw.pass();
    expect(a.topCalls).toHaveLength(8);
    expect(r3.promoted).toBe(0); // full: nobody is added, nobody is dropped
    const again = await tracked();
    expect(again.map((x) => [x.address, x.id])).toEqual(first.map((x) => [x.address, x.id]));
    expect(again.find((x) => x.address === W2)!.handle).toBe("whale renamed");
    expect(again.find((x) => x.address === W1)!.handle).toBe("whale 7xK…f3");
    expect(await count("users where kind = 'tracked'")).toBe(3);
  });

  it("writes user_stats from the venue's numbers and falls back to trade posts where the venue has none", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    a.trades = [
      trade("t1", W1),
      trade("t2", W1, { venueMarketId: "m2", usd: 50n * USD, price: 500_000n, ts: Date.parse("2026-12-05T00:00:00Z") }),
      trade("t3", W1, { venueMarketId: "not-indexed" }),
    ];
    const tw = new TrackedWallets(t.db, a, opts());
    const r = await tw.pass();
    expect(r).toMatchObject({ refreshed: 3, posts: 2 });

    const s1 = await statsOf(W1);
    // week: on the weekly board → venue numbers; roi = 100 / 400; category from its posts ($600 crypto vs $50 sports)
    expect(s1.week).toMatchObject({ pnl_micros: 100n * USD, volume_micros: 400n * USD, wins: 3, losses: 1, roi_bps: 2500, top_category: "crypto" });
    // all: venue reports PnL without volume → roi 0, never a division by zero
    expect(s1.all).toMatchObject({ pnl_micros: 1_000n * USD, volume_micros: 0n, wins: 9, losses: 0, roi_bps: 0, top_category: "crypto" });
    // season: not on that board → replayed from posts ($50 at 50¢ in a market that resolved YES → +$50)
    expect(s1.season).toMatchObject({ pnl_micros: 50n * USD, volume_micros: 650n * USD, wins: 1, losses: 0, top_category: "crypto" });
    // day: the venue has no daily board → posts of the last 24 h
    expect(s1.day).toMatchObject({ pnl_micros: 0n, volume_micros: 600n * USD, wins: 0, losses: 0 });

    const s2 = await statsOf(W2);
    expect(s2.week).toMatchObject({ pnl_micros: -50n * USD, volume_micros: 200n * USD, wins: 0, losses: 2, roi_bps: -2500, top_category: null });
    expect(s2.season).toMatchObject({ pnl_micros: 70n * USD, volume_micros: 900n * USD, wins: 4, losses: 2, roi_bps: 777 });
    expect(s2.all).toMatchObject({ pnl_micros: 0n, volume_micros: 0n });
    expect(await count("user_stats")).toBe(12); // 3 wallets × 4 periods
  });

  it("dedupes posts across passes, skips markets we have not indexed and caps posts per wallet", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    const h = (n: number) => Date.parse(`2026-12-07T0${n}:00:00Z`);
    a.trades = [
      trade("a1", W1, { ts: h(1) }), trade("a2", W1, { ts: h(2) }), trade("a3", W1, { ts: h(3) }), trade("a4", W1, { ts: h(4) }),
      trade("b1", W2, { ts: h(5) }), trade("b2", W2, { venueMarketId: "not-indexed" }),
      trade("x1", "someoneelse11111111111111111111111111111111"),
    ];
    const tw = new TrackedWallets(t.db, a, opts({ postsPerWallet: 2 }));

    expect((await tw.pass()).posts).toBe(3);
    const refs = async () => (await t.db.query("select source_ref from posts order by created_at desc")).rows.map((x) => x.source_ref);
    // W1: only its two newest trades; W2: the one in an indexed market
    expect(await refs()).toEqual(["b1", "a4", "a3"]);
    const first = a.tradeCalls.find((c) => c.wallet === W1)!;
    expect(first.limit).toBe(2);
    expect(first.since).toBe(clock.getTime() - 7 * 86_400_000);

    const r2 = await tw.pass();
    expect(r2).toMatchObject({ posts: 0, refreshed: 3 });
    expect(await refs()).toEqual(["b1", "a4", "a3"]);
    // the second read starts at the newest trade already stored
    expect(a.tradeCalls.filter((c) => c.wallet === W1).at(-1)!.since).toBe(h(4));
    expect((await t.db.query("select kind, market_id is not null as has_market from posts limit 1")).rows[0]).toEqual({ kind: "trade", has_market: true });
  });

  it("stops pulling trades when the time budget is spent and resumes with the stalest wallet", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    a.trades = [trade("a1", W1), trade("b1", W2), trade("c1", W3)];
    // every throttle pause costs 10 s of a 15 s budget
    const tw = new TrackedWallets(t.db, a, opts({ sleep: async () => void (clock = new Date(clock.getTime() + 10_000)) }));
    const r1 = await tw.pass({ budgetMs: 15_000 });
    expect(r1).toMatchObject({ promoted: 3, stats: 3, refreshed: 1, posts: 1 });
    expect(a.tradeCalls.map((c) => c.wallet)).toEqual([W1]); // best weekly rank goes first
    const r2 = await tw.pass({ budgetMs: 15_000 });
    expect(r2.refreshed).toBe(1);
    expect(a.tradeCalls.map((c) => c.wallet)).toEqual([W1, W2]);
    // a wallets-per-pass cap works the same way
    const capped = new TrackedWallets(t.db, a, opts({ walletsPerCycle: 2 }));
    expect((await capped.pass()).refreshed).toBe(2);
  });

  it("survives a failing board and a failing wallet", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    const real = a.listTopWallets!;
    a.listTopWallets = async (o) => {
      if (o.period === "season") throw new Error("429");
      return real(o);
    };
    a.listPublicTrades = async (o) => {
      a.tradeCalls.push(o);
      if (o.wallet === W1) throw new Error("boom");
      return [trade("c1", W3)].filter((x) => x.wallet === o.wallet);
    };
    const tw = new TrackedWallets(t.db, a, opts());
    const r = await tw.pass();
    // without the season board: W1 (week #1), W3 (all #1), W2 (week #2)
    expect(r).toMatchObject({ discovered: 4, promoted: 3, refreshed: 2, posts: 1 });
    expect((await statsOf(W1)).week).toMatchObject({ pnl_micros: 100n * USD });
  });

  it("keeps the stored venue numbers when a fresh process cannot read any board", async () => {
    const a = new MockAdapter().useLeaderboard(boards());
    a.trades = [trade("a1", W1)];
    await new TrackedWallets(t.db, a, opts()).pass();
    const before = await statsOf(W1);

    a.listTopWallets = async () => {
      throw new Error("venue down");
    };
    const fresh = new TrackedWallets(t.db, a, opts());
    expect(await fresh.pass()).toMatchObject({ discovered: 0, promoted: 0, refreshed: 3 });
    await fresh.cycle(); // the feed loop must not clobber them either
    expect((await statsOf(W1)).week).toMatchObject({ pnl_micros: before.week.pnl_micros, volume_micros: before.week.volume_micros, wins: 3 });
  });

  it("falls back to the trade-feed ranking when the adapter has no leaderboard", async () => {
    const a = new MockAdapter();
    expect(a.listTopWallets).toBeUndefined();
    a.trades = [trade("t1", W1, { usd: 900n * USD }), trade("t2", W2, { usd: 700n * USD }), trade("t3", W3, { usd: 5n * USD })];
    const tw = new TrackedWallets(t.db, a, opts());
    expect(tw.usesLeaderboard).toBe(false);
    const r = await tw.pass();
    expect(r).toMatchObject({ source: "feed", discovered: 3, promoted: 2, posts: 2, refreshed: 2 });
    expect((await tracked()).map((x) => x.address).sort()).toEqual([W1, W2].sort());
    // stats replayed from posts, as before
    expect((await statsOf(W1)).all).toMatchObject({ volume_micros: 900n * USD, pnl_micros: 0n });
  });
});
