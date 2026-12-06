import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { capitalPhi, i80f48ToNumber, priceFromReserves as sdkPriceFromReserves } from "@pm-amm/sdk/math";
import type { MarketAccount as SdkMarketAccount } from "@pm-amm/sdk";
import { quoteSwap as upstreamQuoteSwap } from "./fixtures/pm-amm-helpers.reference.js";
import {
  PmMathError,
  accrue,
  capitalPhiFixed,
  capitalPhiInvFixed,
  cdfLut,
  depositShareBps,
  expFixed,
  feeOf,
  fixed,
  lEffective,
  lnFixed,
  minOutput,
  passesSolvencyGuard,
  phiFixed,
  phiLut,
  simulateSwap,
  sqrtFixed,
  topOfBook,
  yesPriceBits,
  type PoolState,
  type SwapDirection,
} from "./math.js";

const { BN } = createRequire(import.meta.url)("@anchor-lang/core") as typeof import("@anchor-lang/core");

type Row = Record<string, string | number | boolean>;
const lines = (f: string): Row[] =>
  readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row);

const DIRS: SwapDirection[] = ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"];
const stateOf = (v: Row): PoolState => ({
  endTs: v.endTs as number,
  lastAccrualTs: v.lastAccrualTs as number,
  lZero: BigInt(v.lZero as string),
  reserveYes: BigInt(v.reserveYes as string),
  reserveNo: BigInt(v.reserveNo as string),
  totalLpShares: BigInt(v.totalLpShares as string),
  resolved: false,
});
const sdkMarketOf = (v: Row): SdkMarketAccount =>
  ({
    endTs: new BN(v.endTs as number),
    lastAccrualTs: new BN(v.lastAccrualTs as number),
    lZero: new BN(v.lZero as string),
    reserveYes: new BN(v.reserveYes as string),
    reserveNo: new BN(v.reserveNo as string),
    resolved: false,
    winningSide: 0,
  }) as unknown as SdkMarketAccount;

/**
 * Fixtures `program-*.jsonl` were produced by compiling the program's own Rust
 * (`pm_math.rs` + `lut.rs` + the accrual and swap handler arithmetic, `fixed` crate)
 * natively and printing I80F48 bit patterns / u64 results. They are the ground truth.
 */
describe("pm_amm math — bit-exact against the program's Rust arithmetic", () => {
  it("fixed-point primitives (exp, sqrt, ln, φ, Φ, Φ⁻¹, LUT φ/Φ) match on 400 random inputs", () => {
    const bad: string[] = [];
    const rows = lines("program-primitives.jsonl");
    for (const v of rows) {
      const z = BigInt(v.z as string);
      const p = BigInt(v.p as string);
      const s = BigInt(v.s as string);
      const got: Record<string, bigint> = {
        exp: expFixed(z),
        phi: phiFixed(z),
        cdf: capitalPhiFixed(z),
        phiLut: phiLut(z),
        cdfLut: cdfLut(z),
        inv: capitalPhiInvFixed(p),
        sqrt: sqrtFixed(s),
        ln: lnFixed(s > 0n ? s : 1n),
      };
      for (const [k, g] of Object.entries(got)) if (g.toString() !== v[k]) bad.push(`${k}(z=${z},p=${p},s=${s}) got ${g} want ${v[k]}`);
    }
    expect(rows.length).toBe(400);
    expect(bad).toEqual([]);
  });

  for (const file of ["program-swaps.jsonl", "program-swaps-realistic.jsonl"]) {
    it(`swap handler (accrue → fee → curve → fee) matches every vector in ${file}`, () => {
      const rows = lines(file);
      const bad: string[] = [];
      let ok = 0;
      for (const v of rows) {
        let got: string;
        try {
          const r = simulateSwap(stateOf(v), DIRS[v.dir as number]!, BigInt(v.amountIn as string), v.now as number);
          got = `ok ${r.out} ${r.fee} ${r.gross} ${r.reserveYes} ${r.reserveNo}`;
          ok++;
        } catch (e) {
          got = `err ${e instanceof PmMathError ? e.programError : String(e)}`;
        }
        const want = v.ok ? `ok ${v.receives} ${v.fee} ${v.gross} ${v.xNew} ${v.yNew}` : `err ${v.err}`;
        if (got !== want) bad.push(`${JSON.stringify(v)} → ${got}`);
      }
      expect(rows.length).toBeGreaterThanOrEqual(600);
      expect(ok).toBeGreaterThan(500);
      expect(bad).toEqual([]);
    });
  }
});

describe("pm_amm math — against the upstream float64 reference (docs `quoteSwap`, @pm-amm/sdk/math)", () => {
  const rows = lines("program-swaps-realistic.jsonl").filter((v) => v.ok);

  it("agrees with quoteSwap within 0.02% on realistic trades with ≥1h left (worst observed: 0.011%)", () => {
    let n = 0;
    let refOverPromises = 0;
    let worst = 0;
    for (const v of rows) {
      if ((v.endTs as number) - (v.now as number) < 3600) continue;
      const dir = DIRS[v.dir as number]!;
      const ours = simulateSwap(stateOf(v), dir, BigInt(v.amountIn as string), v.now as number);
      const ref = upstreamQuoteSwap(sdkMarketOf(v), dir, Number(v.amountIn), v.now as number);
      const o = Number(ours.out);
      const rel = Math.abs(ref.out - o) / o;
      worst = Math.max(worst, rel);
      if (ref.out > o) refOverPromises++;
      // fee is integer math on both sides; buys are identical, sells differ only through `gross`
      if (dir === "usdcToYes" || dir === "usdcToNo") expect(BigInt(ref.fee)).toBe(ours.fee);
      n++;
    }
    expect(n).toBeGreaterThan(400);
    expect(worst).toBeLessThan(2e-4);
    // The float helper is NOT a safe min-out: it promises more than the program pays in a
    // large share of cases (which is why this module ports the integer math instead).
    expect(refOverPromises).toBeGreaterThan(0);
  });

  it("price matches the SDK's priceFromReserves", () => {
    for (const v of rows.slice(0, 200)) {
      const s = stateOf(v);
      const lEff = i80f48ToNumber(lEffective(s.lZero, s.endTs - s.lastAccrualTs));
      const ref = sdkPriceFromReserves(i80f48ToNumber(s.reserveYes), i80f48ToNumber(s.reserveNo), lEff);
      expect(Math.abs(fixed.toF64(yesPriceBits(s)) - ref)).toBeLessThan(5e-7);
    }
    expect(fixed.toF64(capitalPhiFixed(0n))).toBeCloseTo(capitalPhi(0), 6);
  });
});

describe("pm_amm math — min-out safety (SlippageExceeded 6007 must never come from our quote)", () => {
  const rows = lines("program-swaps-realistic.jsonl").filter((v) => v.ok);

  it("min-out priced `lead` seconds ahead never exceeds what the program pays when the tx lands earlier", () => {
    let checked = 0;
    for (const v of rows) {
      const s = stateOf(v);
      const dir = DIRS[v.dir as number]!;
      const amountIn = BigInt(v.amountIn as string);
      const paid = BigInt(v.receives as string); // program output at v.now (Rust)
      for (const lead of [0, 1, 3, 10, 30]) {
        if (s.endTs - ((v.now as number) + lead) <= 0) continue;
        const quoted = simulateSwap(s, dir, amountIn, (v.now as number) + lead).out;
        for (const slippageBps of [0, 1, 50, 100]) {
          expect(minOutput(quoted, slippageBps) <= paid, `lead=${lead} bps=${slippageBps} ${JSON.stringify(v)}`).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(10_000);
  });

  it("waiting never pays meaningfully more (depth decays with time)", () => {
    for (const v of rows) {
      const s = stateOf(v);
      if (s.endTs - (v.now as number) < 600) continue;
      const dir = DIRS[v.dir as number]!;
      const amountIn = BigInt(v.amountIn as string);
      const now = simulateSwap(s, dir, amountIn, v.now as number).out;
      const later = simulateSwap(s, dir, amountIn, (v.now as number) + 300).out;
      // allow the documented ~1e-6 accrual noise
      expect(later <= now + now / 100_000n + 2n).toBe(true);
    }
  });

  it("minOutput floors, applies the guard and never goes negative", () => {
    expect(minOutput(1_000_000n, 100)).toBe(990_000n - 10n - 2n);
    expect(minOutput(1_000_000n, 0)).toBe(1_000_000n - 10n - 2n);
    expect(minOutput(1n, 0)).toBe(0n);
    expect(minOutput(999n, 9_999)).toBe(0n);
  });
});

describe("pm_amm math — market-level behaviour", () => {
  // $1,000 seeded 50/50, 7 days: values printed by the Rust harness' first_deposit.
  const base = stateOf(lines("program-swaps-realistic.jsonl")[0]!);

  it("fee is 2% of the USDC leg, floored, and matches the program's fee_of", () => {
    expect(feeOf(10_000_000n)).toBe(200_000n);
    expect(feeOf(49n)).toBe(0n);
    expect(feeOf(50n)).toBe(1n);
    const buy = simulateSwap(base, "usdcToYes", 10_000_000n, base.lastAccrualTs + 5);
    expect(buy.fee).toBe(200_000n);
    expect(buy.out).toBe(buy.gross);
    const sell = simulateSwap(base, "yesToUsdc", 10_000_000n, base.lastAccrualTs + 5);
    expect(sell.fee).toBe(feeOf(sell.gross));
    expect(sell.out).toBe(sell.gross - sell.fee);
    const flip = simulateSwap(base, "yesToNo", 10_000_000n, base.lastAccrualTs + 5);
    expect(flip.fee).toBe(0n);
  });

  it("a buy then selling the shares back loses about two fees + impact, never profits", () => {
    const t = base.lastAccrualTs + 5;
    const buy = simulateSwap(base, "usdcToNo", 25_000_000n, t);
    const after: PoolState = { ...base, reserveYes: buy.reserveYes, reserveNo: buy.reserveNo, lastAccrualTs: t };
    const sell = simulateSwap(after, "noToUsdc", buy.out, t);
    expect(sell.out).toBeLessThan(25_000_000n);
    expect(sell.out).toBeGreaterThan(23_500_000n);
  });

  it("price moves the right way and stays in (0, 1)", () => {
    const t = base.lastAccrualTs + 5;
    const p0 = yesPriceBits(base);
    expect(simulateSwap(base, "usdcToYes", 50_000_000n, t).priceAfter).toBeGreaterThan(p0);
    expect(simulateSwap(base, "usdcToNo", 50_000_000n, t).priceAfter).toBeLessThan(p0);
    const tob = topOfBook(base);
    expect(tob.yesAsk).toBeGreaterThan(tob.yesMid);
    expect(tob.yesBid).toBeLessThan(tob.yesMid);
    expect(tob.yesAsk).toBe((tob.yesMid * 10_000n + 9_799n) / 9_800n);
    expect(tob.noBid).toBe(((1_000_000n - tob.yesMid) * 9_800n) / 10_000n);
  });

  it("accrual keeps the price and shrinks both reserves", () => {
    const later = accrue(base, base.lastAccrualTs + 3600);
    expect(later.x).toBeLessThan(base.reserveYes);
    expect(later.y).toBeLessThan(base.reserveNo);
    const p0 = fixed.toF64(yesPriceBits(base));
    const p1 = fixed.toF64(yesPriceBits({ ...base, reserveYes: later.x, reserveNo: later.y, lastAccrualTs: later.lastAccrualTs }));
    expect(Math.abs(p1 - p0)).toBeLessThan(1e-6);
    expect(accrue(base, base.lastAccrualTs)).toEqual({ x: base.reserveYes, y: base.reserveNo, lastAccrualTs: base.lastAccrualTs });
    expect(accrue(base, base.endTs + 10)).toEqual({ x: 0n, y: 0n, lastAccrualTs: base.endTs });
  });

  it("reverts where the program reverts", () => {
    const t = base.lastAccrualTs + 5;
    const code = (fn: () => unknown) => {
      try {
        fn();
        return "ok";
      } catch (e) {
        return e instanceof PmMathError ? e.programError : String(e);
      }
    };
    expect(code(() => simulateSwap(base, "usdcToYes", 0n, t))).toBe("InvalidBudget");
    expect(code(() => simulateSwap({ ...base, resolved: true }, "usdcToYes", 1_000_000n, t))).toBe("MarketAlreadyResolved");
    expect(code(() => simulateSwap({ ...base, lZero: 0n }, "usdcToYes", 1_000_000n, t))).toBe("InsufficientLiquidity");
    expect(code(() => simulateSwap(base, "usdcToYes", 1_000_000n, base.endTs))).toBe("MarketExpired");
    expect(code(() => simulateSwap(base, "usdcToYes", 1_000_000n, base.endTs + 99))).toBe("MarketExpired");
  });

  it("solvency guard mirrors the handler's InsufficientVault checks", () => {
    const t = base.lastAccrualTs + 5;
    const seed = base.totalLpShares >> 48n;
    const healthy = { vault: seed, yesSupply: 0n, noSupply: 0n, unclaimedExcessYes: 0n, unclaimedExcessNo: 0n };
    const buy = simulateSwap(base, "usdcToYes", 10_000_000n, t);
    expect(passesSolvencyGuard(healthy, "usdcToYes", 10_000_000n, buy)).toBe(true);
    expect(passesSolvencyGuard({ ...healthy, vault: 0n }, "usdcToYes", 10_000_000n, buy)).toBe(false);
    const sell = simulateSwap(base, "yesToUsdc", 10_000_000n, t);
    expect(passesSolvencyGuard({ ...healthy, yesSupply: 10_000_000n, vault: sell.gross - 1n }, "yesToUsdc", 10_000_000n, sell)).toBe(false);
  });

  it("deposit share: first deposit owns the pool, a follow-up owns its L_0 share", () => {
    const t = base.lastAccrualTs + 5;
    const seed = base.totalLpShares >> 48n;
    expect(depositShareBps({ ...base, totalLpShares: 0n, lZero: 0n, reserveYes: 0n, reserveNo: 0n }, 5_000_000n, t, 5000)).toBe(10_000);
    const bps = depositShareBps(base, seed, t);
    // same size as the seed, a moment later → half the pool (floored)
    expect(bps).toBeGreaterThanOrEqual(4_990);
    expect(bps).toBeLessThanOrEqual(5_010);
    expect(depositShareBps(base, seed / 9n, t)).toBeGreaterThan(900);
    expect(() => depositShareBps(base, 1_000_000n, base.endTs)).toThrow(PmMathError);
  });
});
