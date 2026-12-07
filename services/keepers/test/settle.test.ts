import type { PmAmmAdapter } from "@forefi/shared-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncCreatorFees } from "../src/creator-fees.js";
import { FEATURED, featuredIds, onchainName, planFeatured } from "../src/featured.js";
import { baseSymbol, comparePrice, createHermes, decideThreshold, formatPythPrice, parseDecimal, PYTH_FEEDS, type PriceSource, type PythPrice } from "../src/pyth.js";
import { type CrewState, decideCrew, expireDue, resolveOracleDue, runResolver } from "../src/resolver.js";
import { addCrewMarket, addUser, at, createTestDb, FakeExecutor, reset, type TestDb } from "./helpers.js";

// ───────────────────────── pure ─────────────────────────

describe("Pyth integer math", () => {
  it("parses decimals exactly", () => {
    expect(parseDecimal("68000")).toEqual({ int: 68000n, scale: 0 });
    expect(parseDecimal("0.00001234")).toEqual({ int: 1234n, scale: 8 });
    expect(parseDecimal("1500.50")).toEqual({ int: 150050n, scale: 2 });
    for (const bad of ["-1", "1e5", "", "1.", ".5", "12,000"]) expect(() => parseDecimal(bad)).toThrow();
  });

  it("compares price × 10^expo with the threshold, for every exponent sign", () => {
    // BTC: price 4_500_000_000_000 expo -8 = 45,000.00000000
    expect(comparePrice(4_500_000_000_000n, -8, "45000")).toBe(0);
    expect(comparePrice(4_500_000_000_001n, -8, "45000")).toBe(1);
    expect(comparePrice(4_499_999_999_999n, -8, "45000")).toBe(-1);
    // threshold with more decimals than the feed
    expect(comparePrice(150_050n, -2, "1500.505")).toBe(-1);
    expect(comparePrice(150_051n, -2, "1500.505")).toBe(1);
    // positive and zero exponents
    expect(comparePrice(45n, 3, "45000")).toBe(0);
    expect(comparePrice(46n, 3, "45000.1")).toBe(1);
    expect(comparePrice(60n, 0, "60")).toBe(0);
    // tiny prices (memecoins: expo -10)
    expect(comparePrice(123_456n, -10, "0.0000123456")).toBe(0);
    // no float rounding: 0.1 + 0.2 style traps
    expect(comparePrice(30_000_000_000_000_000_001n, -18, "30")).toBe(1);
  });

  it("decides YES only when strictly beyond the level", () => {
    const at45k = { price: 4_500_000_000_000n, expo: -8 };
    expect(decideThreshold(at45k, ">", "45000")).toBe("no"); // equal → NO
    expect(decideThreshold(at45k, "<", "45000")).toBe("no");
    expect(decideThreshold({ price: 4_500_000_000_001n, expo: -8 }, ">", "45000")).toBe("yes");
    expect(decideThreshold({ price: 4_499_999_999_999n, expo: -8 }, "<", "45000")).toBe("yes");
  });

  it("formats and normalises symbols", () => {
    expect(formatPythPrice(4_501_234_000_000n, -8)).toBe("45012.34");
    expect(formatPythPrice(5n, -3)).toBe("0.005");
    expect(formatPythPrice(45n, 3)).toBe("45000");
    expect(baseSymbol("btc")).toBe("BTC");
    expect(baseSymbol("Crypto.SOL/USD")).toBe("SOL");
    expect(baseSymbol("ETH/BTC")).toBeNull();
    expect(baseSymbol("../x")).toBeNull();
  });
});

describe("Hermes client", () => {
  it("sends the API key as a Bearer header and parses the timestamp endpoint", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const body = { binary: { encoding: "hex", data: ["00"] }, parsed: [{ id: PYTH_FEEDS.BTC, price: { price: "4501234000000", conf: "1500000", expo: -8, publish_time: 1_765_483_200 }, ema_price: { price: "1", conf: "1", expo: -8, publish_time: 1 }, metadata: {} }] };
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, auth: init.headers.authorization ?? null });
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const h = createHermes({ apiKey: "k-123", fetchImpl });
    expect(await h.feedId("btc")).toBe(PYTH_FEEDS.BTC); // known id: no network
    const p = await h.priceAt(PYTH_FEEDS.BTC!, 1_765_483_200);
    expect(p).toEqual({ feedId: PYTH_FEEDS.BTC, price: 4_501_234_000_000n, conf: 1_500_000n, expo: -8, publishTime: 1_765_483_200 });
    expect(seen).toEqual([{ url: `https://hermes.pyth.network/v2/updates/price/1765483200?ids%5B%5D=${PYTH_FEEDS.BTC}&parsed=true`, auth: "Bearer k-123" }]);
  });

  it("401 without a key is an error that does not echo the request; 404 → null", async () => {
    const h401 = createHermes({ fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch });
    await expect(h401.priceAt(PYTH_FEEDS.ETH!, 1)).rejects.toThrow(/401 unauthorized/);
    const h404 = createHermes({ apiKey: "secret-key", fetchImpl: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
    expect(await h404.priceAt(PYTH_FEEDS.ETH!, 1)).toBeNull();
  });
});

describe("decideCrew", () => {
  const close = at("2026-12-10T00:00:00Z");
  const base: CrewState = { mode: "source", closeTime: close, resultBy: at("2026-12-11T00:00:00Z"), proposed: null, disputeDeadline: null, openDisputes: 0, outcome: null };
  const H = 3_600_000;
  it("waits while trading, and once settled", () => {
    expect(decideCrew(base, at("2026-12-09T23:59:59Z"))).toEqual({ kind: "wait", why: "trading" });
    expect(decideCrew({ ...base, outcome: "yes" }, at("2027-01-01T00:00:00Z"))).toEqual({ kind: "wait", why: "settled" });
  });
  it("dispute window: waits until the deadline, an open dispute blocks (and never expires)", () => {
    const proposed = { ...base, proposed: "yes" as const, disputeDeadline: at("2026-12-11T12:00:00Z") };
    expect(decideCrew(proposed, at("2026-12-11T11:59:59Z"))).toEqual({ kind: "wait", why: "dispute_window" });
    expect(decideCrew(proposed, at("2026-12-11T12:00:00Z"))).toEqual({ kind: "resolve", outcome: "yes" });
    expect(decideCrew({ ...proposed, openDisputes: 1 }, at("2027-06-01T00:00:00Z"))).toEqual({ kind: "wait", why: "disputed" });
  });
  it("expiry: resultBy + grace → cancel; source waits before it, oracle reads Pyth before it", () => {
    expect(decideCrew(base, at("2026-12-11T23:59:59Z"), 24 * H)).toEqual({ kind: "wait", why: "awaiting_result" });
    expect(decideCrew(base, at("2026-12-12T00:00:00Z"), 24 * H)).toEqual({ kind: "cancel" });
    expect(decideCrew({ ...base, mode: "oracle" }, at("2026-12-10T00:00:01Z"), 24 * H)).toEqual({ kind: "oracle" });
    expect(decideCrew({ ...base, mode: "oracle" }, at("2026-12-12T00:00:00Z"), 24 * H)).toEqual({ kind: "cancel" });
    // resultBy missing or before close: counted from close
    expect(decideCrew({ ...base, resultBy: null }, at("2026-12-11T00:00:00Z"), 24 * H)).toEqual({ kind: "cancel" });
  });
});

describe("featured planning", () => {
  const now = at("2026-12-07T12:00:00Z");
  it("plans every featured market with valid names, ids, odds and seed split", () => {
    const plan = planFeatured(FEATURED, { now, seedMicros: 5_000_000n, existing: new Map() });
    expect(plan.length).toBeGreaterThanOrEqual(5);
    expect(plan.length).toBeLessThanOrEqual(10);
    expect(plan.every((p) => p.action === "create")).toBe(true);
    for (const p of plan) {
      expect(onchainName(p.spec.question)).toBe(p.spec.question);
      expect(Date.parse(p.spec.resultBy)).toBeGreaterThanOrEqual(Date.parse(p.spec.tradingStops));
      expect(p.spec.rules.length).toBeGreaterThan(40);
      if (p.spec.settledBy.kind === "price_feed") expect(PYTH_FEEDS[p.spec.settledBy.symbol]).toBeDefined();
    }
    // D6: everything settles from data — no "source" markets left.
    expect(plan.every((p) => ["price_feed", "weather", "econ", "sports"].includes(p.spec.settledBy.kind))).toBe(true);
    const match = plan.find((p) => p.spec.key === "ucl-ars-rma-2026-12-09")!;
    expect(match).toMatchObject({ legs: 3, seedPerLeg: 1_666_666n, seedTotal: 4_999_998n, initialPriceBps: 3333 });
    expect(match.ids.groupId).not.toBeNull();
    expect(match.spec.settledBy).toMatchObject({ kind: "sports", pick: "match" });
    expect(match.spec.tradingStops).toBe((match.spec.settledBy as { kickoff: string }).kickoff);
    const fed = plan.find((p) => p.spec.key === "fed-cut-2026-12-09")!;
    expect(fed.spec.settledBy).toEqual({ kind: "econ", seriesId: "DFEDTARU", period: "2026-12-10", op: "<", value: "4" });
    expect(fed.spec.rules).toContain("strictly below 4%");
    expect(Date.parse(fed.spec.tradingStops)).toBeLessThan(Date.parse("2026-12-09T19:00:00Z")); // before the 14:00 ET statement
    const rain = plan.find((p) => p.spec.key === "rain-hcmc-2026-12-31")!;
    // Same formula as apps/api crew_data/weather.py: stops at local 00:00, read from 3 local days after the day ends.
    expect(rain.spec.tradingStops).toBe("2026-12-30T17:00:00Z");
    expect(Date.parse(rain.spec.resultBy) - Date.parse(rain.spec.tradingStops)).toBe(4 * 86_400_000);
    expect(rain.spec.rules).toContain("read from January 3, 2027 at 17:00 UTC");
    expect(new Set(plan.flatMap((p) => p.ids.marketIds.map(String))).size).toBe(plan.reduce((n, p) => n + p.legs, 0));
  });

  it("is idempotent and deterministic: same key → same ids; seeded markets are skipped; pending ones resume", () => {
    expect(featuredIds("x", 3)).toEqual(featuredIds("x", 3));
    expect(featuredIds("x", 1).marketIds[0]).not.toBe(featuredIds("y", 1).marketIds[0]);
    expect(featuredIds("x", 1).marketIds[0]! < 2n ** 48n).toBe(true);
    const existing = new Map([["btc-above-50k-2026-close", "open" as const], ["sol-above-70-2026-close", "pending" as const]]);
    const plan = planFeatured(FEATURED, { now, seedMicros: 5_000_000n, existing });
    expect(plan.find((p) => p.spec.key === "btc-above-50k-2026-close")).toMatchObject({ action: "skip", reason: "already seeded (open)" });
    expect(plan.find((p) => p.spec.key === "sol-above-70-2026-close")!.action).toBe("resume");
  });

  it("skips what can no longer be opened or is under-seeded", () => {
    const late = planFeatured(FEATURED, { now: at("2026-12-11T19:50:00Z"), seedMicros: 5_000_000n, existing: new Map() });
    expect(late.find((p) => p.spec.key === "btc-above-45k-2026-12-11")).toMatchObject({ action: "skip", reason: "trading would stop too soon" });
    const poor = planFeatured(FEATURED, { now, seedMicros: 2_000_000n, existing: new Map() });
    expect(poor.find((p) => p.spec.key === "ucl-ars-rma-2026-12-09")!.action).toBe("skip"); // 0.67 USDC per answer, below the 1 USDC floor
    expect(poor.find((p) => p.spec.key === "btc-above-50k-2026-close")!.action).toBe("create");
    const long = planFeatured([{ ...FEATURED[0]!, key: "long", question: "x".repeat(65) }], { now, seedMicros: 5_000_000n, existing: new Map() });
    expect(long[0]!.reason).toBe("question longer than 64 bytes");
  });
});

// ───────────────────────── with Postgres ─────────────────────────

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
const AUTH = "AuthForefi1111111111111111111111111111111111";

async function forefiMarket(creator: string, o: Parameters<typeof addCrewMarket>[2] & { mode?: "oracle" | "source"; detail?: Record<string, unknown>; group?: string } = {}) {
  const m = await addCrewMarket(t.db, creator, o);
  await t.db.query("update pm_amm_markets set authority = $2, resolution_mode = $3, resolution_detail = $4::jsonb where market_id = $1", [m.marketId, AUTH, o.mode ?? "source", JSON.stringify(o.detail ?? {})]);
  if (o.group) await t.db.query("update markets set meta = meta || jsonb_build_object('groupAddress', $2::text) where id = $1", [m.marketId, o.group]);
  return m;
}

class FakePrices implements PriceSource {
  calls: { feedId: string; t: number }[] = [];
  constructor(private readonly prices: Record<string, PythPrice | null>, private readonly error: Error | null = null) {}
  async feedId(symbol: string) {
    return PYTH_FEEDS[symbol.toUpperCase()] ?? null;
  }
  async priceAt(feedId: string, t: number) {
    this.calls.push({ feedId, t });
    if (this.error) throw this.error;
    return this.prices[feedId] ?? null;
  }
}

describe("resolver: price feed (Pyth)", () => {
  const CLOSE = "2026-12-11T20:00:00Z";
  const T = Date.parse(CLOSE) / 1000;
  const btc = (price: bigint, publishTime = T): PythPrice => ({ feedId: PYTH_FEEDS.BTC!, price, conf: 1_000_000n, expo: -8, publishTime });
  const detail = { settledBy: { kind: "price_feed", symbol: "BTC", op: ">", value: "45000" }, resultBy: "2026-12-11T20:05:00Z" };

  it("reads the price at close time and resolves by integer comparison; records the evidence", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId, eventId } = await forefiMarket(creator, { closeTime: CLOSE, mode: "oracle", detail });
    const executor = new FakeExecutor();
    const prices = new FakePrices({ [PYTH_FEEDS.BTC!]: btc(4_500_000_000_001n) });
    expect(await resolveOracleDue({ db: t.db, executor, prices, now: () => at("2026-12-11T19:59:59Z") })).toEqual({ resolved: 0, failed: 0, waiting: 0 });
    expect(await resolveOracleDue({ db: t.db, executor, prices, now: () => at("2026-12-11T20:00:30Z") })).toEqual({ resolved: 1, failed: 0, waiting: 0 });
    expect(prices.calls).toEqual([{ feedId: PYTH_FEEDS.BTC, t: T }]);
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "yes" }]);
    const pm = (await rows("select outcome, settle_kind, settle_detail from pm_amm_markets where market_id = $1", [marketId]))[0];
    expect(pm).toMatchObject({ outcome: "yes", settle_kind: "resolved" });
    expect(pm.settle_detail).toMatchObject({ source: "pyth", price: "4500000000001", expo: -8, priceText: "45000.00000001", publishTime: T, threshold: "45000", op: ">" });
    expect(await rows("select status, result from markets where id = $1", [marketId])).toEqual([{ status: "resolved", result: "yes" }]);
    expect(await rows("select status from events where id = $1", [eventId])).toEqual([{ status: "resolved" }]);
  });

  it("exactly at the level → NO; a price too far from the declared time is not used; Pyth errors retry", async () => {
    const creator = await addUser(t.db, "maker");
    const a = await forefiMarket(creator, { closeTime: CLOSE, mode: "oracle", detail });
    const executor = new FakeExecutor();
    const stale = new FakePrices({ [PYTH_FEEDS.BTC!]: btc(9_900_000_000_000n, T + 61) });
    expect((await resolveOracleDue({ db: t.db, executor, prices: stale, now: () => at("2026-12-11T20:01:00Z") })).waiting).toBe(1);
    const broken = new FakePrices({}, new Error("hermes → 401 unauthorized"));
    expect((await resolveOracleDue({ db: t.db, executor, prices: broken, now: () => at("2026-12-11T21:00:00Z") })).failed).toBe(1);
    expect(executor.calls).toEqual([]);
    const equal = new FakePrices({ [PYTH_FEEDS.BTC!]: btc(4_500_000_000_000n, T - 3) });
    await resolveOracleDue({ db: t.db, executor, prices: equal, now: () => at("2026-12-11T23:00:00Z") });
    expect(executor.calls).toEqual([{ op: "resolve", marketId: a.marketId, outcome: "no" }]);
  });

  it("D6 specs: reads at the declared `at` with the declared feed id", async () => {
    const creator = await addUser(t.db, "maker");
    const AT = "2026-12-11T19:00:00Z";
    const sb = { kind: "price_feed", symbol: "BTC", feedId: `0x${PYTH_FEEDS.BTC}`, op: "<", value: "45000", at: AT };
    await forefiMarket(creator, { closeTime: CLOSE, mode: "oracle", detail: { settledBy: sb, resultBy: "2026-12-11T20:05:00Z" } });
    const executor = new FakeExecutor();
    const prices = new FakePrices({ [PYTH_FEEDS.BTC!]: btc(4_400_000_000_000n, Date.parse(AT) / 1000) });
    await resolveOracleDue({ db: t.db, executor, prices, now: () => at("2026-12-11T20:00:30Z") });
    expect(prices.calls).toEqual([{ feedId: PYTH_FEEDS.BTC, t: Date.parse(AT) / 1000 }]);
    expect(executor.calls[0]?.outcome).toBe("yes");
  });

  it("no Pyth answer until resultBy + grace → expiry cancels (Yes/No resolves NO)", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await forefiMarket(creator, { closeTime: CLOSE, mode: "oracle", detail });
    const executor = new FakeExecutor();
    const none = new FakePrices({});
    const r = await runResolver({ db: t.db, executor, prices: none, now: () => at("2026-12-12T20:05:00Z") });
    expect(r.cancelled).toBe(1);
    expect(executor.calls).toEqual([{ op: "resolve", marketId, outcome: "cancel" }]);
    expect(await rows("select outcome, settle_kind from pm_amm_markets where market_id = $1", [marketId])).toEqual([{ outcome: "no", settle_kind: "expired" }]);
  });
});

describe("resolver: expiry → cancel", () => {
  it("cancels a source market nobody settled by resultBy + grace; never one with a proposal; never a creator-authority one", async () => {
    const creator = await addUser(t.db, "maker");
    const detail = { resultBy: "2026-12-11T00:00:00Z" };
    const lapsed = await forefiMarket(creator, { closeTime: "2026-12-10T00:00:00Z", detail });
    await forefiMarket(creator, { closeTime: "2026-12-10T00:00:00Z", detail, proposed: "yes", deadline: "2026-12-30T00:00:00Z" });
    const legacy = await addCrewMarket(t.db, creator, { closeTime: "2026-12-10T00:00:00Z" }); // authority null (pre-0004)
    const executor = new FakeExecutor();
    expect(await expireDue({ db: t.db, executor, now: () => at("2026-12-11T23:59:00Z") })).toEqual({ cancelled: 0, failed: 0 });
    expect(await expireDue({ db: t.db, executor, now: () => at("2026-12-12T00:00:00Z") })).toEqual({ cancelled: 1, failed: 0 });
    expect(executor.calls).toEqual([{ op: "resolve", marketId: lapsed.marketId, outcome: "cancel" }]);
    expect(await rows("select status, result from markets where id = $1", [legacy.marketId])).toEqual([{ status: "open", result: null }]);
    expect(await expireDue({ db: t.db, executor, now: () => at("2026-12-13T00:00:00Z") })).toEqual({ cancelled: 0, failed: 0 }); // only once
  });

  it("a group is cancelled with one call and every answer becomes NO", async () => {
    const creator = await addUser(t.db, "maker");
    const G = "Group111111111111111111111111111111111111111";
    const a = await forefiMarket(creator, { isMulti: true, answer: "Red", closeTime: "2026-12-10T00:00:00Z", group: G });
    const b = await forefiMarket(creator, { eventId: a.eventId, answer: "Blue", closeTime: "2026-12-10T00:00:00Z", group: G });
    const executor = new FakeExecutor();
    expect(await expireDue({ db: t.db, executor, now: () => at("2026-12-20T00:00:00Z") })).toEqual({ cancelled: 1, failed: 0 });
    expect(executor.calls).toHaveLength(1);
    expect(await rows("select id, status, result from markets where event_id = $1 order by sort_order, title", [a.eventId])).toEqual(
      expect.arrayContaining([{ id: a.marketId, status: "resolved", result: "no" }, { id: b.marketId, status: "resolved", result: "no" }]),
    );
    expect(await rows("select settle_kind from pm_amm_markets where market_id = any($1::uuid[])", [[a.marketId, b.marketId]])).toEqual([{ settle_kind: "cancelled" }, { settle_kind: "cancelled" }]);
    expect(await rows("select status from events where id = $1", [a.eventId])).toEqual([{ status: "resolved" }]);
  });

  it("a group winner from a proposal resolves every answer (winner YES, others NO)", async () => {
    const creator = await addUser(t.db, "maker");
    const G = "Group222222222222222222222222222222222222222";
    const a = await forefiMarket(creator, { isMulti: true, answer: "Cut", closeTime: "2026-12-09T18:00:00Z", group: G });
    const b = await forefiMarket(creator, { eventId: a.eventId, answer: "Hold", closeTime: "2026-12-09T18:00:00Z", group: G, proposed: "yes", deadline: "2026-12-10T20:00:00Z" });
    const executor = new FakeExecutor();
    const r = await runResolver({ db: t.db, executor, now: () => at("2026-12-10T20:00:00Z") });
    expect(r.resolved).toBe(1);
    expect(executor.calls).toEqual([{ op: "resolve", marketId: b.marketId, outcome: "yes" }]);
    expect((await rows("select id, result from markets where event_id = $1", [a.eventId])).sort((x, y) => (x.id < y.id ? -1 : 1))).toEqual(
      [{ id: a.marketId, result: "no" }, { id: b.marketId, result: "yes" }].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
  });
});

describe("creator fees", () => {
  it("adds the on-chain creator fees per market, moves the cursor atomically, stops after close", async () => {
    const creator = await addUser(t.db, "maker");
    const { marketId } = await forefiMarket(creator, { closeTime: "2026-12-20T00:00:00Z" });
    await t.db.query("update pm_amm_markets set create_tx = 'sigC' where market_id = $1", [marketId]);
    const calls: { until?: string }[] = [];
    const answers = [
      { fees: 1_234_567n, swaps: 3, newest: "s3" },
      { fees: 10n, swaps: 1, newest: "s4" },
    ];
    const adapter = { id: "pm_amm", crew: { readCreatorFees: async (_m: unknown, o: { until?: string }) => (calls.push(o), answers.shift()!) } } as unknown as PmAmmAdapter;
    expect(await syncCreatorFees({ db: t.db, adapter, now: () => at("2026-12-10T00:00:00Z") })).toEqual({ markets: 1, added: "1234567", failed: 0 });
    // within the interval: nothing re-read
    expect((await syncCreatorFees({ db: t.db, adapter, now: () => at("2026-12-10T00:05:00Z") })).markets).toBe(0);
    expect((await syncCreatorFees({ db: t.db, adapter, now: () => at("2026-12-10T00:11:00Z") })).added).toBe("10");
    expect(calls).toEqual([{}, { until: "s3" }]);
    expect(await rows("select creator_fees_micros, fees_cursor from pm_amm_markets where market_id = $1", [marketId])).toEqual([{ creator_fees_micros: 1_234_577n, fees_cursor: "s4" }]);
    // The API's creatorEarnings is the sum over the creator's markets.
    expect(await rows("select coalesce(sum(creator_fees_micros), 0)::bigint as total from pm_amm_markets where creator_id = $1", [creator])).toEqual([{ total: 1_234_577n }]);
    await t.db.query("update pm_amm_markets set fees_synced_at = '2026-12-20T02:00:00Z' where market_id = $1", [marketId]);
    expect((await syncCreatorFees({ db: t.db, adapter, now: () => at("2026-12-21T00:00:00Z") })).markets).toBe(0);
  });
});
