import { describe, expect, it } from "vitest";
import { regionBlocked } from "../src/adapters.js";
import { downsample, toChance } from "../src/chart.js";
import { onchainName } from "../src/crew.js";
import { encodeJson, parseMicros, reviveJson, rowToWire } from "../src/json.js";
import { checkOneTapLimits, marketOrderBounds, orderSizeProblem } from "../src/limits.js";
import { applyBuy, applySell, avgPrice, costBasisOf, EMPTY_POSITION } from "../src/positions.js";
import { quoteExpiry } from "../src/quote.js";
import { configFromEnv, DEVNET_USDC_MINT, devnetUsdcMint } from "../src/config.js";
import { pickLocal, type PickCandidate } from "../src/router-client.js";
import { canTransition, type DbOrderState, TRANSITIONS } from "../src/states.js";

const USD = 1_000_000n;

describe("one-tap limits", () => {
  const limits = { perTradeMicros: 250n * USD, perDayMicros: 1_000n * USD };
  it("allows up to the per-trade limit, inclusive", () => {
    expect(checkOneTapLimits(250n * USD, 0n, limits)).toEqual({ ok: true });
    expect(checkOneTapLimits(250n * USD + 1n, 0n, limits)).toEqual({ ok: false, reason: "per_trade" });
  });
  it("counts the rolling 24h spend", () => {
    expect(checkOneTapLimits(100n * USD, 900n * USD, limits)).toEqual({ ok: true });
    expect(checkOneTapLimits(100n * USD, 900n * USD + 1n, limits)).toEqual({ ok: false, reason: "per_day" });
  });
  it("reports the per-trade limit first", () => {
    expect(checkOneTapLimits(300n * USD, 990n * USD, limits)).toEqual({ ok: false, reason: "per_trade" });
  });
});

describe("position accounting (bigint)", () => {
  it("weights the average cost across buys", () => {
    let p = applyBuy(EMPTY_POSITION, 10n * USD, 5n * USD); // 10 shares @ 50¢
    p = applyBuy(p, 10n * USD, 7n * USD); // 10 shares @ 70¢
    expect(p).toEqual({ shares: 20n * USD, cost: 12n * USD, realized: 0n });
    expect(avgPrice(p)).toBe(600_000n);
  });
  it("books realized PnL on a partial sell and keeps the average", () => {
    const p = applyBuy(EMPTY_POSITION, 20n * USD, 12n * USD);
    const s = applySell(p, 5n * USD, 4n * USD); // sell 5 @ 80¢, basis 5 × 60¢ = $3
    expect(s).toEqual({ shares: 15n * USD, cost: 9n * USD, realized: 1n * USD });
    expect(avgPrice(s)).toBe(600_000n);
  });
  it("books a loss and clears the basis exactly when everything is sold", () => {
    let p = applyBuy(EMPTY_POSITION, 3n, 10n); // awkward numbers: 10 micros for 3 share-micros
    p = applySell(p, 1n, 2n); // basis floor(10/3) = 3 → realized −1
    expect(p).toEqual({ shares: 2n, cost: 7n, realized: -1n });
    p = applySell(p, 2n, 9n); // the rest of the basis (7) leaves, no dust
    expect(p).toEqual({ shares: 0n, cost: 0n, realized: 1n });
    expect(avgPrice(p)).toBe(0n);
  });
  it("never sells more than is held", () => {
    const p = applySell(applyBuy(EMPTY_POSITION, 4n, 4n), 10n, 6n);
    expect(p.shares).toBe(0n);
    expect(p.cost).toBe(0n);
  });
  it("cost basis of a slice", () => {
    expect(costBasisOf({ shares: 20n * USD, cost: 12n * USD }, 5n * USD)).toBe(3n * USD);
    expect(costBasisOf({ shares: 0n, cost: 0n }, 5n)).toBe(0n);
  });
  it("stays exact far beyond float precision", () => {
    const big = 9_007_199_254_740_993n; // 2^53 + 1
    const p = applyBuy(EMPTY_POSITION, big, big);
    expect(p.cost).toBe(big);
    expect(applySell(p, big, big + 1n).realized).toBe(1n);
  });
});

describe("state-transition table", () => {
  const all = Object.keys(TRANSITIONS) as DbOrderState[];
  const allowed: [DbOrderState, DbOrderState][] = [
    ["ACCEPTED", "PLACING"],
    ["ACCEPTED", "NEEDS_SIGNATURE"],
    ["ACCEPTED", "FAILED"],
    ["NEEDS_SIGNATURE", "PLACING"],
    ["NEEDS_SIGNATURE", "FAILED"],
    ["PLACING", "NEEDS_SIGNATURE"],
    ["PLACING", "FILLED"],
    ["PLACING", "PARTIAL"],
    ["PLACING", "FAILED"],
    ["PARTIAL", "FILLED"],
    ["PARTIAL", "RECONCILED"],
    ["FILLED", "RECONCILED"],
    ["FAILED", "REFUNDING"],
    ["REFUNDING", "REFUNDED"],
    ["REFUNDING", "RECONCILED"],
  ];
  it("allows exactly the documented moves", () => {
    for (const [a, b] of allowed) expect(canTransition(a, b), `${a}→${b}`).toBe(true);
  });
  it("forbids everything out of a final state and skipping steps", () => {
    for (const to of all) {
      expect(canTransition("RECONCILED", to)).toBe(false);
      expect(canTransition("REFUNDED", to)).toBe(false);
    }
    expect(canTransition("ACCEPTED", "FILLED")).toBe(false);
    expect(canTransition("ACCEPTED", "RECONCILED")).toBe(false);
    expect(canTransition("FILLED", "FAILED")).toBe(false);
    expect(canTransition("FAILED", "PLACING")).toBe(false);
    expect(canTransition("FAILED", "REFUNDED")).toBe(false);
    expect(canTransition("NEEDS_SIGNATURE", "FILLED")).toBe(false);
  });
  it("every state has an entry", () => {
    expect(all.sort()).toEqual(["ACCEPTED", "FAILED", "FILLED", "NEEDS_SIGNATURE", "PARTIAL", "PLACING", "QUOTED", "RECONCILED", "REFUNDED", "REFUNDING"]);
  });
});

describe("local venue choice (router fallback)", () => {
  const now = 1_000_000;
  const c = (venue: string, usd: bigint, shares: bigint, expiresAtMs = now + 10_000): PickCandidate => ({ venue, usd, shares, fee: 0n, etaMs: 1000, expiresAtMs });
  it("buy: most shares for the money", () => {
    expect(pickLocal("buy", [c("jupiter", 10n * USD, 19n * USD), c("world", 10n * USD, 20n * USD)], now).venue).toBe("world");
  });
  it("tie → smallest venue id, whatever the order", () => {
    expect(pickLocal("buy", [c("world", 10n, 20n), c("jupiter", 10n, 20n)], now).venue).toBe("jupiter");
    expect(pickLocal("buy", [c("jupiter", 10n, 20n), c("world", 10n, 20n)], now).venue).toBe("jupiter");
  });
  it("skips expired and empty quotes", () => {
    expect(pickLocal("buy", [c("world", 10n, 99n, now - 1), c("jupiter", 10n, 20n)], now).venue).toBe("jupiter");
    expect(pickLocal("buy", [c("world", 10n, 0n)], now).index).toBe(-1);
  });
  it("sell: only the venue that holds the position, even if another pays more", () => {
    const r = pickLocal("sell", [c("jupiter", 12n * USD, 20n * USD), c("world", 10n * USD, 20n * USD)], now, "world");
    expect(r.venue).toBe("world");
    expect(pickLocal("sell", [c("jupiter", 12n, 20n)], now, "world").index).toBe(-1);
  });
});

describe("helpers", () => {
  it("jsonb round trip keeps bigint anywhere", () => {
    const v = { a: 1n, nested: [{ b: 2n ** 70n }], s: "x", n: 5 };
    expect(reviveJson(JSON.parse(encodeJson(v)))).toEqual(v);
  });
  it("wire rows are camelCase with string money", () => {
    expect(rowToWire({ usd_micros: 5n, created_at: new Date(0), venue_id: "jupiter", secret: 1 }, ["secret"])).toEqual({ usdMicros: "5", createdAt: "1970-01-01T00:00:00.000Z", venueId: "jupiter" });
  });
  it("parseMicros rejects floats and negatives", () => {
    expect(parseMicros("12500000", "usd")).toBe(12_500_000n);
    expect(() => parseMicros("12.5", "usd")).toThrow();
    expect(() => parseMicros(-1, "usd")).toThrow();
    expect(() => parseMicros(1.5, "usd")).toThrow();
  });
  it("region rules match country and subdivision", () => {
    const rules = [{ blocked: ["US", "CA-ON"], reason: "x" }];
    expect(regionBlocked(rules, "US")).not.toBeNull();
    expect(regionBlocked(rules, "us-ny")).not.toBeNull();
    expect(regionBlocked(rules, "CA")).toBeNull();
    expect(regionBlocked(rules, "CA-ON")).not.toBeNull();
    expect(regionBlocked(rules, null)).toBeNull();
  });
  it("chart helpers", () => {
    expect(toChance(640_000n)).toBe(64);
    expect(toChance(645_500n)).toBe(64.6);
    expect(downsample([...Array(1000).keys()], 10)).toHaveLength(10);
    expect(downsample([1, 2, 3], 10)).toEqual([1, 2, 3]);
  });
  it("on-chain names fit 64 bytes without cutting a character", () => {
    const name = onchainName("Sẽ có mưa ở Hà Nội vào ngày mai không? ".repeat(4));
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(64);
    expect(name).not.toContain("�");
  });
  it("quote expiry is clamped to 5–60 s and accepts seconds", () => {
    const now = 1_800_000_000_000;
    expect(quoteExpiry(now + 1, now).getTime()).toBe(now + 5_000);
    expect(quoteExpiry(now + 600_000, now).getTime()).toBe(now + 60_000);
    expect(quoteExpiry(now / 1000 + 30, now).getTime()).toBe(now + 30_000);
  });
});

describe("market size bounds (markets.meta)", () => {
  it("reads integer micros only", () => {
    expect(marketOrderBounds({ minUsdMicros: "5000000", maxUsdMicros: "1000000000" })).toEqual({ min: 5n * USD, max: 1000n * USD });
    expect(marketOrderBounds({ minUsdMicros: "5.5" })).toEqual({});
    expect(marketOrderBounds(null)).toEqual({});
  });
  it("says what is wrong in plain words", () => {
    const meta = { minUsdMicros: "5000000", maxUsdMicros: "1000000000" };
    expect(orderSizeProblem(5n * USD, meta)).toBeNull();
    expect(orderSizeProblem(1000n * USD, meta)).toBeNull();
    expect(orderSizeProblem(5n * USD - 1n, meta)).toBe("Minimum is $5 for this market.");
    expect(orderSizeProblem(1000n * USD + 1n, meta)).toBe("Maximum is $1000 for this market.");
    expect(orderSizeProblem(2_500_000n, { minUsdMicros: "2510000" })).toBe("Minimum is $2.51 for this market.");
    expect(orderSizeProblem(1n, {})).toBeNull();
  });
});

describe("devnet test collateral mint (PM_AMM_DEVNET_COLLATERAL_MINT)", () => {
  const TEST_MINT = "7XtT1AzQCUsAQLftxHWBTSv3ePZHUSrGRbvK1q9D64QK";
  const base = { INTERNAL_KEY: "dev-internal-key", DATABASE_URL: "postgres://x" };
  it("counts as the devnet dollar token only on devnet outside production", () => {
    expect(devnetUsdcMint({ PM_AMM_CLUSTER: "devnet" })).toBe(DEVNET_USDC_MINT);
    expect(devnetUsdcMint({ PM_AMM_CLUSTER: "devnet", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).toBe(TEST_MINT);
    expect(devnetUsdcMint({ PM_AMM_CLUSTER: "mainnet", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).toBe(DEVNET_USDC_MINT);
    expect(devnetUsdcMint({ PM_AMM_CLUSTER: "devnet", ENV: "production", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).toBe(DEVNET_USDC_MINT);
    expect(devnetUsdcMint({ PM_AMM_CLUSTER: "devnet", NODE_ENV: "production", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).toBe(DEVNET_USDC_MINT);
  });
  it("the executor refuses to start with a test mint in production", () => {
    expect(() => configFromEnv({ ...base, PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).not.toThrow();
    expect(() => configFromEnv({ ...base, ENV: "production", INTERNAL_KEY: "x".repeat(40), PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT })).toThrow(/refused in production/);
  });
});
