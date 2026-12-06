/**
 * pm_amm pricing — a bit-exact bigint port of the PREDICT pm-AMM program's swap math
 * (sparkfun-labs/pm-amm @ d5b407b6: `pm_math.rs`, `accrual.rs`, `lut.rs`, `swap.rs`).
 *
 * Boundary (CLAUDE.md #5): raw on-chain integers in (I80F48 bit patterns exactly as
 * stored in the Market account, unix seconds, u64 token amounts) → bigint token
 * amounts out. No float ever represents money. The only f64 arithmetic is the
 * program's own Φ/φ lookup-table interpolation, which the program also does in
 * IEEE-754 doubles; JS reproduces it bit for bit.
 *
 * Because this mirrors the program's integer arithmetic (including its rounding),
 * `simulateSwap(state, dir, amountIn, t)` equals what the program pays out when the
 * transaction executes at cluster time `t` on that state. Time only ever hurts the
 * trader (liquidity decays as √(T−t)), so quoting slightly in the future and then
 * applying slippage keeps `min_output` ≤ the real output.
 *
 * The upstream SDK (`@pm-amm/sdk/math`) and the docs' `quoteSwap` helper are float64
 * estimates; `math.test.ts` checks this module against both and against vectors
 * produced by compiling the Rust source.
 */
import { CDF_LUT, LUT_INV_STEP, LUT_N, LUT_STEP, LUT_Z_MIN, PHI_LUT } from "./lut.js";

// ───────────────────────── I80F48 primitives ─────────────────────────

const FRAC = 48n;
const ONE = 1n << FRAC;
const TWO = 2n << FRAC;
const HALF = ONE >> 1n;
const TWO_POW_48 = 2 ** 48;
const I128_MAX = (1n << 127n) - 1n;
const I128_MIN = -(1n << 127n);

export type PmMathErrorCode =
  | "MathOverflow"
  | "InvalidPrice"
  | "InvalidDuration"
  | "InvalidBudget"
  | "MarketExpired"
  | "MarketAlreadyResolved"
  | "InsufficientLiquidity"
  | "InsufficientOutput";

export class PmMathError extends Error {
  constructor(readonly programError: PmMathErrorCode) {
    super(`pm_amm: ${programError}`);
    this.name = "PmMathError";
  }
}

function chk(v: bigint): bigint {
  if (v > I128_MAX || v < I128_MIN) throw new PmMathError("MathOverflow");
  return v;
}
/** `fixed` crate Mul: floor((a·b) / 2^48). */
function mul(a: bigint, b: bigint): bigint {
  return chk((a * b) >> FRAC);
}
/** `fixed` crate Div: (a·2^48) / b truncated toward zero. */
function div(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new PmMathError("MathOverflow");
  return chk((a << FRAC) / b);
}
const fromInt = (n: bigint | number): bigint => BigInt(n) << FRAC;
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** `I80F48::lit("…")`: nearest representable value (ties to even). */
function lit(s: string): bigint {
  const neg = s.startsWith("-");
  const [whole = "0", frac = ""] = (neg ? s.slice(1) : s).split(".");
  const num = BigInt(whole + frac) << FRAC;
  const den = 10n ** BigInt(frac.length);
  let q = num / den;
  const r2 = (num % den) * 2n;
  if (r2 > den || (r2 === den && (q & 1n) === 1n)) q += 1n;
  return neg ? -q : q;
}

/** `to_num::<f64>()` — round to nearest, ties to even (what Number(bigint) does). */
function toF64(bits: bigint): number {
  return Number(bits) / TWO_POW_48;
}
/** `I80F48::from_num(f64)` — round to nearest, ties to even. Only used for values in [0, 1]. */
function fromF64(v: number): bigint {
  const s = v * TWO_POW_48;
  const f = Math.floor(s);
  const d = s - f;
  const r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
  return BigInt(r);
}

// ───────────────────────── constants (pm_math.rs) ─────────────────────────

const INV_SQRT_2PI = lit("0.398942280401432677");
const SQRT_2 = lit("1.414213562373095048");
const EXP_LOWER_BOUND = lit("-20");
const EXP_UPPER_BOUND = lit("20");
const MAX_RANGE_REDUCTIONS = 30;
const NEWTON_EPSILON = lit("0.0000000000001");
const TAIL_CUTOFF = lit("8");
const Z_SEARCH_MIN = lit("-6");
const Z_SEARCH_MAX = lit("6");
const Z_CLAMP_LO = lit("-5.9");
const Z_CLAMP_HI = lit("5.9");
const NEWTON_SAFE_BOUND = lit("3.0");
export const PRICE_LOWER_BOUND = lit("0.0001");
export const PRICE_UPPER_BOUND = lit("0.9999");
const LN2 = lit("0.693147180559945309");
const PHI_MIN_NEWTON = lit("0.000001");
const P_LOW = lit("0.02425");

const ERF_P = lit("0.3275911");
const ERF_A = ["0.254829592", "-0.284496736", "1.421413741", "-1.453152027", "1.061405429"].map(lit) as [
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
];
const ACK_A = [
  "-39.69683028665376",
  "220.9460984245205",
  "-275.9285104469687",
  "138.357751867269",
  "-30.66479806614716",
  "2.506628277459239",
].map(lit) as [bigint, bigint, bigint, bigint, bigint, bigint];
const ACK_B = [
  "-54.47609879822406",
  "161.5858368580409",
  "-155.6989798598866",
  "66.80131188771972",
  "-13.28068155288572",
].map(lit) as [bigint, bigint, bigint, bigint, bigint];
const ACK_C = [
  "-0.007784894002430293",
  "-0.3223964580411365",
  "-2.400758277161838",
  "-2.549732539343734",
  "4.374664141464968",
  "2.938163982698783",
].map(lit) as [bigint, bigint, bigint, bigint, bigint, bigint];
const ACK_D = ["0.007784695709041462", "0.3224671290700398", "2.445134137142996", "3.754408661907416"].map(lit) as [
  bigint,
  bigint,
  bigint,
  bigint,
];

// ───────────────────────── primitives (pm_math.rs §1–2) ─────────────────────────

export function expFixed(x: bigint): bigint {
  if (x < EXP_LOWER_BOUND) return 0n;
  if (x > EXP_UPPER_BOUND) throw new PmMathError("MathOverflow");
  let k = 0;
  let r = x;
  while (r > ONE || r < -ONE) {
    r = div(r, TWO);
    k += 1;
    if (k > MAX_RANGE_REDUCTIONS) throw new PmMathError("MathOverflow");
  }
  let term = ONE;
  let sum = ONE;
  for (let n = 1; n <= 12; n++) {
    term = div(mul(term, r), fromInt(n));
    sum += term;
    if (term > -NEWTON_EPSILON && term < NEWTON_EPSILON) break;
  }
  for (let i = 0; i < k; i++) sum = mul(sum, sum);
  return sum;
}

export function sqrtFixed(x: bigint): bigint {
  if (x < 0n) throw new PmMathError("MathOverflow");
  if (x === 0n) return 0n;
  let guess = (x >> 1n) + (1n << 47n);
  if (guess <= 0n) guess = ONE;
  for (let i = 0; i < 20; i++) {
    const next = div(guess + div(x, guess), TWO);
    const diff = next > guess ? next - guess : guess - next;
    if (diff < NEWTON_EPSILON) return next;
    guess = next;
  }
  return guess;
}

export function lnFixed(x: bigint): bigint {
  if (x <= 0n) throw new PmMathError("MathOverflow");
  let val = x;
  let k = 0;
  for (let i = 0; i < 50; i++) {
    if (val <= TWO) break;
    val = div(val, TWO);
    k += 1;
  }
  for (let i = 0; i < 50; i++) {
    if (val >= HALF) break;
    val = mul(val, TWO);
    k -= 1;
  }
  const t = div(val - ONE, val + ONE);
  const t2 = mul(t, t);
  let sum = t;
  let power = t;
  for (let n = 3; n <= 21; n += 2) {
    power = mul(power, t2);
    sum += div(power, fromInt(n));
  }
  sum = mul(sum, TWO);
  return sum + mul(LN2, fromInt(k));
}

function erfFixed(x: bigint): bigint {
  const neg = x < 0n;
  const ax = neg ? -x : x;
  const t = div(ONE, ONE + mul(ERF_P, ax));
  const t2 = mul(t, t);
  const t3 = mul(t2, t);
  const t4 = mul(t3, t);
  const t5 = mul(t4, t);
  const poly = mul(ERF_A[0], t) + mul(ERF_A[1], t2) + mul(ERF_A[2], t3) + mul(ERF_A[3], t4) + mul(ERF_A[4], t5);
  const result = ONE - mul(poly, expFixed(-mul(ax, ax)));
  return neg ? -result : result;
}

/** Standard normal pdf, exact program arithmetic. */
export function phiFixed(z: bigint): bigint {
  if (z > TAIL_CUTOFF || z < -TAIL_CUTOFF) return 0n;
  return mul(INV_SQRT_2PI, expFixed(-div(mul(z, z), TWO)));
}

/** Standard normal cdf (A&S erf), exact program arithmetic. */
export function capitalPhiFixed(z: bigint): bigint {
  if (z < -TAIL_CUTOFF) return 0n;
  if (z > TAIL_CUTOFF) return ONE;
  return mul(HALF, ONE + erfFixed(div(z, SQRT_2)));
}

function acklamCentral(q: bigint, r: bigint): bigint {
  const [a1, a2, a3, a4, a5, a6] = ACK_A;
  const [b1, b2, b3, b4, b5] = ACK_B;
  const num = mul(mul(mul(mul(mul(mul(a1, r) + a2, r) + a3, r) + a4, r) + a5, r) + a6, q);
  const den = mul(mul(mul(mul(mul(b1, r) + b2, r) + b3, r) + b4, r) + b5, r) + ONE;
  return div(num, den);
}
function acklamTail(q: bigint): bigint {
  const [c1, c2, c3, c4, c5, c6] = ACK_C;
  const [d1, d2, d3, d4] = ACK_D;
  const num = mul(mul(mul(mul(mul(c1, q) + c2, q) + c3, q) + c4, q) + c5, q) + c6;
  const den = mul(mul(mul(mul(d1, q) + d2, q) + d3, q) + d4, q) + ONE;
  return div(num, den);
}

/** Inverse normal cdf (Acklam + 2 Newton steps), p in [0.0001, 0.9999]. */
export function capitalPhiInvFixed(p: bigint): bigint {
  if (p < PRICE_LOWER_BOUND || p > PRICE_UPPER_BOUND) throw new PmMathError("InvalidPrice");
  const pHigh = ONE - P_LOW;
  let result: bigint;
  if (p < P_LOW) {
    result = acklamTail(sqrtFixed(-mul(TWO, lnFixed(p))));
  } else if (p > pHigh) {
    result = -acklamTail(sqrtFixed(-mul(TWO, lnFixed(ONE - p))));
  } else {
    const q = p - HALF;
    result = acklamCentral(q, mul(q, q));
  }
  for (let i = 0; i < 2; i++) {
    const phiR = phiFixed(result);
    if (phiR < PHI_MIN_NEWTON) break;
    result = result - div(capitalPhiFixed(result) - p, phiR);
  }
  return result;
}

// ───────────────────────── lookup tables (lut.rs) ─────────────────────────

function hermite(f0: number, f1: number, d0: number, d1: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * f0 + (t3 - 2.0 * t2 + t) * d0 + (-2.0 * t3 + 3.0 * t2) * f1 + (t3 - t2) * d1;
}

export function phiLut(z: bigint): bigint {
  const zf = toF64(z);
  const zc = Math.min(Math.max(zf, LUT_Z_MIN), -LUT_Z_MIN);
  const idxF = (zc - LUT_Z_MIN) * LUT_INV_STEP;
  const i = Math.min(Math.trunc(idxF), LUT_N - 1);
  const t = idxF - i;
  const z0 = LUT_Z_MIN + i * LUT_STEP;
  const z1 = z0 + LUT_STEP;
  const f0 = PHI_LUT[i]!;
  const f1 = PHI_LUT[i + 1]!;
  const d0 = -z0 * f0 * LUT_STEP;
  const d1 = -z1 * f1 * LUT_STEP;
  return fromF64(Math.max(hermite(f0, f1, d0, d1, t), 0.0));
}

export function cdfLut(z: bigint): bigint {
  const zf = toF64(z);
  if (zf <= LUT_Z_MIN) return 0n;
  if (zf >= -LUT_Z_MIN) return ONE;
  const idxF = (zf - LUT_Z_MIN) * LUT_INV_STEP;
  const i = Math.min(Math.trunc(idxF), LUT_N - 1);
  const t = idxF - i;
  const f0 = CDF_LUT[i]!;
  const f1 = CDF_LUT[i + 1]!;
  const d0 = PHI_LUT[i]! * LUT_STEP;
  const d1 = PHI_LUT[i + 1]! * LUT_STEP;
  return fromF64(hermite(f0, f1, d0, d1, t));
}

// ───────────────────────── pool functions (pm_math.rs §3) ─────────────────────────

/** L_eff = L_0 · sqrt(T − t), I80F48 bits. */
export function lEffective(lZero: bigint, timeRemainingSecs: number): bigint {
  if (timeRemainingSecs <= 0) throw new PmMathError("InvalidDuration");
  return mul(lZero, sqrtFixed(fromInt(timeRemainingSecs)));
}

export function reservesFromPrice(price: bigint, lEff: bigint): { x: bigint; y: bigint } {
  const u = capitalPhiInvFixed(price);
  const phiU = phiFixed(u);
  const x = mul(lEff, mul(u, price) + phiU - u);
  const y = mul(lEff, mul(u, price) + phiU);
  return { x, y };
}

export function priceFromReserves(x: bigint, y: bigint, lEff: bigint): bigint {
  return capitalPhiFixed(div(y - x, lEff));
}

/** L_0 so that max(x, y) at `targetPrice` equals `budget` (deposit calibration). */
export function suggestLZeroForMaxReserve(budget: bigint, durationSecs: number, targetPrice: bigint): bigint {
  if (budget <= 0n) throw new PmMathError("InvalidBudget");
  if (durationSecs <= 0) throw new PmMathError("InvalidDuration");
  if (targetPrice < PRICE_LOWER_BOUND || targetPrice > PRICE_UPPER_BOUND) throw new PmMathError("InvalidPrice");
  const sqrtT = sqrtFixed(fromInt(durationSecs));
  const u = capitalPhiInvFixed(targetPrice);
  const cY = mul(u, targetPrice) + phiFixed(u);
  const cX = cY - u;
  const cMax = cX > cY ? cX : cY;
  if (cMax <= 0n) throw new PmMathError("MathOverflow");
  return div(fromInt(budget), mul(cMax, sqrtT));
}

// ───────────────────────── swap (pm_math.rs §4) ─────────────────────────

function xyFromU(u: bigint, lEff: bigint): { x: bigint; y: bigint } {
  const base = mul(u, cdfLut(u)) + phiLut(u);
  return { x: mul(lEff, base - u), y: mul(lEff, base) };
}
const clampSearch = (u: bigint): bigint => min(max(u, Z_SEARCH_MIN), Z_SEARCH_MAX);

function findXFromY(yTarget: bigint, lEff: bigint): bigint {
  let lo = Z_SEARCH_MIN;
  let hi = Z_SEARCH_MAX;
  for (let i = 0; i < 6; i++) {
    const mid = div(lo + hi, TWO);
    if (xyFromU(mid, lEff).y < yTarget) lo = mid;
    else hi = mid;
  }
  let u = div(lo + hi, TWO);
  if (u > -NEWTON_SAFE_BOUND && u < NEWTON_SAFE_BOUND) {
    for (let i = 0; i < 3; i++) {
      const yU = xyFromU(u, lEff).y;
      const fPrime = mul(lEff, cdfLut(u));
      u = clampSearch(u - div(yU - yTarget, fPrime));
    }
  } else {
    for (let i = 0; i < 14; i++) {
      const mid = div(lo + hi, TWO);
      if (xyFromU(mid, lEff).y < yTarget) lo = mid;
      else hi = mid;
    }
    u = div(lo + hi, TWO);
  }
  return xyFromU(u, lEff).x;
}

function findYFromX(xTarget: bigint, lEff: bigint): bigint {
  let lo = Z_SEARCH_MIN;
  let hi = Z_SEARCH_MAX;
  for (let i = 0; i < 6; i++) {
    const mid = div(lo + hi, TWO);
    if (xyFromU(mid, lEff).x > xTarget) lo = mid;
    else hi = mid;
  }
  let u = div(lo + hi, TWO);
  if (u > -NEWTON_SAFE_BOUND && u < NEWTON_SAFE_BOUND) {
    for (let i = 0; i < 3; i++) {
      const xU = xyFromU(u, lEff).x;
      const fPrime = mul(lEff, cdfLut(u) - ONE);
      u = clampSearch(u - div(xU - xTarget, fPrime));
    }
  } else {
    for (let i = 0; i < 14; i++) {
      const mid = div(lo + hi, TWO);
      if (xyFromU(mid, lEff).x > xTarget) lo = mid;
      else hi = mid;
    }
    u = div(lo + hi, TWO);
  }
  return xyFromU(u, lEff).y;
}

export type SwapDirection = "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes";

/** `compute_swap_output`: all values I80F48 bits. */
export function computeSwapOutput(
  x: bigint,
  y: bigint,
  lEff: bigint,
  deltaIn: bigint,
  dir: SwapDirection,
): { output: bigint; xNew: bigint; yNew: bigint; priceNew: bigint } {
  let output: bigint;
  let xNew: bigint;
  let yNew: bigint;
  switch (dir) {
    case "usdcToYes":
      yNew = y + deltaIn;
      xNew = findXFromY(yNew, lEff);
      output = deltaIn + (x - xNew);
      break;
    case "usdcToNo":
      xNew = x + deltaIn;
      yNew = findYFromX(xNew, lEff);
      output = deltaIn + (y - yNew);
      break;
    case "yesToUsdc": {
      const z = min(max(div(y - x - deltaIn, lEff), Z_CLAMP_LO), Z_CLAMP_HI);
      ({ x: xNew, y: yNew } = xyFromU(z, lEff));
      output = y - yNew;
      break;
    }
    case "noToUsdc": {
      const z = min(max(div(y - x + deltaIn, lEff), Z_CLAMP_LO), Z_CLAMP_HI);
      ({ x: xNew, y: yNew } = xyFromU(z, lEff));
      output = x - xNew;
      break;
    }
    case "yesToNo":
      xNew = x + deltaIn;
      yNew = findYFromX(xNew, lEff);
      output = y - yNew;
      break;
    case "noToYes":
      yNew = y + deltaIn;
      xNew = findXFromY(yNew, lEff);
      output = x - xNew;
      break;
  }
  return { output, xNew, yNew, priceNew: cdfLut(div(yNew - xNew, lEff)) };
}

// ───────────────────────── market-level API ─────────────────────────

/** The fields of the on-chain `Market` account the math needs — raw, as stored. */
export interface PoolState {
  /** unix seconds */
  endTs: number;
  lastAccrualTs: number;
  /** I80F48 bit patterns exactly as stored on chain (u128). */
  lZero: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  totalLpShares: bigint;
  resolved: boolean;
}

export const SWAP_FEE_BPS = 200n;
/** Program's `fee_of`: floor(amount · 200 / 10_000). */
export const feeOf = (amount: bigint): bigint => (amount * SWAP_FEE_BPS) / 10_000n;

/**
 * `accrual::compute_accrual` (reserve part): reserves as the program will see them
 * at `now`, plus the L_eff it will trade against. Price is preserved, depth shrinks.
 */
export function accrue(s: PoolState, now: number): { x: bigint; y: bigint; lastAccrualTs: number } {
  const same = { x: s.reserveYes, y: s.reserveNo, lastAccrualTs: s.lastAccrualTs };
  if (s.resolved || s.totalLpShares === 0n || s.lZero === 0n) return same;
  const clamped = Math.min(now, s.endTs);
  if (clamped - s.lastAccrualTs <= 0) return same;
  const tOld = s.endTs - s.lastAccrualTs;
  const tNew = s.endTs - clamped;
  if (tNew <= 0) return { x: 0n, y: 0n, lastAccrualTs: clamped };
  const lOld = lEffective(s.lZero, tOld);
  const lNew = lEffective(s.lZero, tNew);
  const raw = priceFromReserves(s.reserveYes, s.reserveNo, lOld);
  const price = min(max(raw, PRICE_LOWER_BOUND), PRICE_UPPER_BOUND);
  const { x, y } = reservesFromPrice(price, lNew);
  return { x, y, lastAccrualTs: clamped };
}

export interface SwapSim {
  /** What the signer receives (net of the output fee) — compared against `min_output` on chain. */
  out: bigint;
  /** Curve output before the output fee. */
  gross: bigint;
  /** Fee on the USDC leg (input fee for buys, output fee for sells). */
  fee: bigint;
  /** Post-trade state, I80F48 bits. */
  reserveYes: bigint;
  reserveNo: bigint;
  /** YES price after the trade, I80F48 bits in [0, 1]. */
  priceAfter: bigint;
}

/**
 * Exactly what `swap(direction, amount_in, _)` does to the market at cluster time
 * `now`. Throws `PmMathError` with the program's error name where the program reverts
 * for a math/state reason (vault solvency and token balances are not modelled).
 */
export function simulateSwap(s: PoolState, dir: SwapDirection, amountIn: bigint, now: number): SwapSim {
  if (amountIn <= 0n) throw new PmMathError("InvalidBudget");
  const usdcIn = dir === "usdcToYes" || dir === "usdcToNo";
  const usdcOut = dir === "yesToUsdc" || dir === "noToUsdc";
  const feeIn = usdcIn ? feeOf(amountIn) : 0n;
  const swapIn = amountIn - feeIn;
  if (swapIn <= 0n) throw new PmMathError("InvalidBudget");
  if (s.resolved) throw new PmMathError("MarketAlreadyResolved");
  if (s.lZero <= 0n) throw new PmMathError("InsufficientLiquidity");
  const { x, y } = accrue(s, now);
  if (s.endTs - now <= 0) throw new PmMathError("MarketExpired");
  const lEff = lEffective(s.lZero, s.endTs - now);
  const r = computeSwapOutput(x, y, lEff, fromInt(swapIn), dir);
  const gross = max(r.output, 0n) >> FRAC;
  if (gross <= 0n) throw new PmMathError("InsufficientOutput");
  const feeOut = usdcOut ? feeOf(gross) : 0n;
  return { out: gross - feeOut, gross, fee: feeIn + feeOut, reserveYes: r.xNew, reserveNo: r.yNew, priceAfter: r.priceNew };
}

/** Token-side numbers the program's solvency guard reads (u64 each). */
export interface VaultState {
  vault: bigint;
  yesSupply: bigint;
  noSupply: bigint;
  unclaimedExcessYes: bigint;
  unclaimedExcessNo: bigint;
}

/**
 * The swap handler's vault checks (`InsufficientVault`): USDC-out needs the vault to
 * hold the gross output, and after any trade the vault must cover
 * max(YES supply + YES reserve + excess, NO …). Returns false where the program reverts.
 */
export function passesSolvencyGuard(v: VaultState, dir: SwapDirection, amountIn: bigint, sim: SwapSim): boolean {
  const usdcIn = dir === "usdcToYes" || dir === "usdcToNo";
  const swapIn = usdcIn ? amountIn - feeOf(amountIn) : amountIn;
  const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  if ((dir === "yesToUsdc" || dir === "noToUsdc") && v.vault < sim.gross) return false;
  let ys = v.yesSupply;
  let ns = v.noSupply;
  let vault = v.vault;
  switch (dir) {
    case "usdcToYes":
      ys += sim.gross;
      vault += swapIn;
      break;
    case "usdcToNo":
      ns += sim.gross;
      vault += swapIn;
      break;
    case "yesToUsdc":
      ys = sub(ys, amountIn);
      vault = sub(vault, sim.gross);
      break;
    case "noToUsdc":
      ns = sub(ns, amountIn);
      vault = sub(vault, sim.gross);
      break;
    case "yesToNo":
      ys = sub(ys, amountIn);
      ns += sim.gross;
      break;
    case "noToYes":
      ys += sim.gross;
      ns = sub(ns, amountIn);
      break;
  }
  const rx = max(sim.reserveYes, 0n) >> FRAC;
  const ry = max(sim.reserveNo, 0n) >> FRAC;
  return vault >= max(ys + rx + v.unclaimedExcessYes, ns + ry + v.unclaimedExcessNo);
}

/**
 * `min_output` for a quote: floor(out · (1 − slippage)) minus a numeric guard.
 *
 * The guard (0.001% + 2 units) covers the program's own noise: accrual recomputes the
 * reserves through Φ⁻¹ every second, which moves the output of an otherwise identical
 * swap by up to ~1e-6 relative in either direction (measured in math.test.ts). Without
 * it a 0-slippage order priced a few seconds ahead could miss by one unit.
 */
export function minOutput(out: bigint, slippageBps: number): bigint {
  const b = BigInt(Math.max(0, Math.min(10_000, Math.trunc(slippageBps))));
  const m = (out * (10_000n - b)) / 10_000n - out / 100_000n - 2n;
  return m > 0n ? m : 0n;
}

/** I80F48 probability bits → price micros (floor). */
export const priceBitsToMicros = (bits: bigint): bigint => (max(min(bits, ONE), 0n) * 1_000_000n) >> FRAC;

/** YES price (I80F48 bits) of the pool; time-invariant between trades, so no `now`. */
export function yesPriceBits(s: PoolState): bigint {
  if (s.lZero <= 0n || s.totalLpShares === 0n) return HALF;
  const t = s.endTs - s.lastAccrualTs;
  if (t <= 0) return HALF;
  return priceFromReserves(s.reserveYes, s.reserveNo, lEffective(s.lZero, t));
}

export interface TopOfBook {
  /** Marginal price to buy one share, fee included (ceil). */
  yesAsk: bigint;
  noAsk: bigint;
  /** Marginal price received selling one share, fee deducted (floor). */
  yesBid: bigint;
  noBid: bigint;
  /** Fee-free mid. */
  yesMid: bigint;
}

/** Marginal prices in micros per share with the 2% USDC-leg fee folded in. */
export function topOfBook(s: PoolState): TopOfBook {
  const yesMid = priceBitsToMicros(yesPriceBits(s));
  const noMid = 1_000_000n - yesMid;
  const ask = (p: bigint) => min((p * 10_000n + (10_000n - SWAP_FEE_BPS) - 1n) / (10_000n - SWAP_FEE_BPS), 1_000_000n);
  const bid = (p: bigint) => (p * (10_000n - SWAP_FEE_BPS)) / 10_000n;
  return { yesAsk: ask(yesMid), noAsk: ask(noMid), yesBid: bid(yesMid), noBid: bid(noMid), yesMid };
}

/**
 * `deposit_liquidity` share accounting: basis points of the pool's LP shares that a
 * deposit of `amount` made at `now` would own (10_000 for the first deposit).
 */
export function depositShareBps(s: PoolState, amount: bigint, now: number, initialPriceBps = 5000): number {
  if (amount <= 0n) throw new PmMathError("InvalidBudget");
  if (s.resolved) throw new PmMathError("MarketAlreadyResolved");
  const left = s.endTs - now;
  if (left <= 0) throw new PmMathError("MarketExpired");
  if (s.totalLpShares === 0n) {
    // First deposit: validates the calibration the program would run.
    const target = div(fromInt(initialPriceBps === 0 ? 5000 : initialPriceBps), fromInt(10_000));
    suggestLZeroForMaxReserve(amount, left, target);
    return 10_000;
  }
  const { x, y } = accrue(s, now);
  const price = priceFromReserves(x, y, lEffective(s.lZero, left));
  const inc = suggestLZeroForMaxReserve(amount, left, price);
  if (s.lZero <= 0n) throw new PmMathError("InsufficientLiquidity");
  // `shares_for_l_zero_increment`: multiply first, ratio-first if that overflows i128.
  const wide = (s.totalLpShares * inc) >> FRAC;
  const newShares = wide <= I128_MAX ? div(wide, s.lZero) : mul(s.totalLpShares, div(inc, s.lZero));
  if (newShares <= 0n) throw new PmMathError("InvalidBudget");
  return Number((newShares * 10_000n) / (s.totalLpShares + newShares));
}

/** Test/debug helpers. */
export const fixed = { ONE, FRAC, mul, div, lit, fromInt, toF64, fromF64 };
