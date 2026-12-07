/**
 * Simulated wallets, order fills and auto-redemption. Nothing here is a chain:
 * balances are numbers in memory keyed by an address string, fills happen when
 * the mock Lander receives a mock transaction, and every id is an obvious
 * `mock-…` string that can never be mistaken for a Solana signature.
 */
import { CASH_MINT, HALF_SPREAD, ONE, USDC_MINT, type MockEvent, type MockMarket, type WorldSim } from "./world.js";

/** Marker of the only "transactions" the mock accepts. Never a Solana wire format. */
export const MOCK_TX_PREFIX = "FOREFI-MOCK-UNSIGNED-TX:";
const USDC_SWAP_BPS = 1n; // simulated USDC↔CASH conversion cost

export class OrderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    msg: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(msg);
  }
}

export interface Position {
  shares: bigint;
  cost: bigint;
}

interface Wallet {
  cash: bigint;
  /** outcome mint → position */
  positions: Map<string, Position>;
}

export interface Fill {
  id: string;
  signature: string;
  wallet: string;
  marketTicker: string;
  eventTicker: string;
  outcome: "yes" | "no";
  side: "buy" | "sell";
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  fee: bigint;
  feeAccount: string | null;
  simTs: number;
  /** wallet balances before/after, by mint (for the mock RPC getTransaction). */
  pre: Record<string, bigint>;
  post: Record<string, bigint>;
}

export interface Activity {
  kind: "swap" | "redeem" | "burn";
  side: "buy" | "sell" | null;
  marketTicker: string;
  eventTicker: string;
  outcome: "yes" | "no";
  outcomeAmount: bigint;
  totalUsd: bigint;
  price: bigint;
  realizedPnlUsd: bigint;
  signature: string;
  simTs: number;
  isAutoRedeem: boolean;
}

export interface OrderQuote {
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  minOutAmount: bigint;
  slippageBps: number;
  priceImpactPct: string;
  fee: bigint;
  feeBps: number;
  feeMode: "inputMint" | "outputMint";
  market: MockMarket;
  event: MockEvent;
  outcome: "yes" | "no";
  side: "buy" | "sell";
  routePlan: Record<string, unknown>[];
}

interface Pending extends OrderQuote {
  id: string;
  wallet: string;
  feeAccount: string | null;
  lastValidBlockHeight: number;
}

export interface LedgerOptions {
  /** Demo credit each new wallet starts with, micros. */
  startBalance: bigint;
  now: () => number;
}

const isMoney = (mint: string) => mint === CASH_MINT || mint === USDC_MINT;

/** Mock block height: one per 400 ms of real time (a Solana-like cadence, but obviously simulated values). */
export function blockHeight(realMs: number): number {
  return Math.floor(realMs / 400);
}

function pct(num: bigint, den: bigint): string {
  if (den <= 0n) return "0";
  const v = (num * 1_000_000n) / den; // 6 dp fraction
  const frac = (v % 1_000_000n).toString().padStart(6, "0");
  return `${v / 1_000_000n}.${frac}`;
}

export class Ledger {
  private readonly wallets = new Map<string, Wallet>();
  private readonly pending = new Map<string, Pending>();
  private readonly fills = new Map<string, Fill>();
  private readonly activity = new Map<string, Activity[]>();
  readonly feesCollected = new Map<string, bigint>();
  private seq = 0;
  private settledThrough = new Set<string>();

  constructor(
    private readonly sim: WorldSim,
    private readonly opts: LedgerOptions,
  ) {}

  wallet(addr: string): Wallet {
    let w = this.wallets.get(addr);
    if (!w) {
      w = { cash: this.opts.startBalance, positions: new Map() };
      this.wallets.set(addr, w);
    }
    return w;
  }

  balance(addr: string): bigint {
    this.settle();
    return this.wallet(addr).cash;
  }

  positionsOf(addr: string): { mint: string; pos: Position }[] {
    this.settle();
    return [...this.wallet(addr).positions.entries()].filter(([, p]) => p.shares > 0n).map(([mint, pos]) => ({ mint, pos }));
  }

  activityOf(addr: string): Activity[] {
    this.settle();
    return [...(this.activity.get(addr) ?? [])];
  }

  allFills(): Fill[] {
    return [...this.fills.values()];
  }

  fillBySignature(sig: string): Fill | undefined {
    return this.fills.get(sig);
  }

  // ── /order ──

  /**
   * Exact-in quote per docs: `amount` is in the INPUT token's base units.
   * Buy: money → outcome. Sell: outcome → money. USDC is converted to CASH at a
   * simulated 1 bp; the builder fee is k·p·(1−p)·c, collected in CASH.
   */
  quote(q: { inputMint: string; outputMint: string; amount: bigint; slippageBps: number; platformFeeScale: number; feeAccount: string | null }): OrderQuote {
    if (q.amount <= 0n) throw new OrderError(400, "requested_input_amount_is_zero", "Input amount must be positive");
    if (q.platformFeeScale < 0 || q.platformFeeScale > 999) throw new OrderError(400, "invalid_platform_fee_scale", "platformFeeScale must be in [0, 999]");
    if (q.platformFeeScale > 0 && !q.feeAccount) {
      throw new OrderError(400, "platform_fee_account_not_specified_for_platform_fee_scale", "feeAccount is required when platformFeeScale is non-zero");
    }
    const buy = isMoney(q.inputMint);
    const outMint = buy ? q.outputMint : q.inputMint;
    if (buy === isMoney(q.outputMint)) throw new OrderError(400, "route_not_found", "No route between these mints");
    const found = this.sim.byMint(outMint);
    if (!found) throw new OrderError(400, "route_not_found", "Unknown outcome mint");
    const { event, market, outcome } = found;
    const st = this.sim.state(event, market);
    if (st.status !== "active" || st.mid === null) throw new OrderError(400, "route_not_found", "Market is not active");
    const yesMid = st.mid;
    const mid = outcome === "yes" ? yesMid : ONE - yesMid;
    const ask = mid + HALF_SPREAD > 990_000n ? 990_000n : mid + HALF_SPREAD;
    const bid = mid - HALF_SPREAD < 10_000n ? 10_000n : mid - HALF_SPREAD;
    const depth = this.sim.depth(event);
    const k = BigInt(q.platformFeeScale);
    const feePer = (p: bigint) => (k * p * (ONE - p)) / (1000n * ONE); // micros per share
    const route: Record<string, unknown>[] = [];
    const money = buy ? q.inputMint : q.outputMint;

    let inAmount = q.amount;
    let outAmount: bigint;
    let fee: bigint;
    let impact: string;
    if (buy) {
      let cash = q.amount;
      if (money === USDC_MINT) {
        cash = (cash * (10_000n - USDC_SWAP_BPS)) / 10_000n;
        route.push(leg("mock-swap", USDC_MINT, CASH_MINT, q.amount, cash));
      }
      const avg = ask + (ask * (ONE - ask) * cash) / (ONE * 2n * depth);
      if (avg >= 990_000n) throw new OrderError(400, "leg_price_at_limit", "Leg price at limit", { limit: "0.99", base: outMint, quote: CASH_MINT });
      const per = feePer(avg);
      const shares = (cash * ONE) / (avg + per);
      fee = (shares * per) / ONE;
      if (shares <= 0n) throw new OrderError(400, "zero_out_amount", "Output amount would be zero");
      outAmount = shares;
      impact = pct(avg - ask, ask);
      route.push(leg("mock-world", CASH_MINT, outMint, cash, shares));
    } else {
      const shares = q.amount;
      if (bid <= 20_000n) throw new OrderError(400, "route_not_found", "No bid for this outcome");
      let avg = bid - (bid * (ONE - bid) * ((shares * bid) / ONE)) / (ONE * 2n * depth);
      if (avg < 10_000n) avg = 10_000n;
      const gross = (shares * avg) / ONE;
      fee = (shares * feePer(avg)) / ONE;
      let net = gross - fee;
      if (net <= 0n) throw new OrderError(400, "zero_out_amount", "Output amount would be zero");
      route.push(leg("mock-world", outMint, CASH_MINT, shares, net));
      if (money === USDC_MINT) {
        const before = net;
        net = (net * (10_000n - USDC_SWAP_BPS)) / 10_000n;
        route.push(leg("mock-swap", CASH_MINT, USDC_MINT, before, net));
      }
      outAmount = net;
      impact = pct(bid - avg, bid);
    }
    const slip = BigInt(Math.max(0, Math.min(10_000, q.slippageBps)));
    const notional = buy ? inAmount : outAmount + fee;
    return {
      inputMint: q.inputMint,
      outputMint: q.outputMint,
      inAmount,
      outAmount,
      minOutAmount: (outAmount * (10_000n - slip)) / 10_000n,
      slippageBps: Number(slip),
      priceImpactPct: impact,
      fee,
      feeBps: notional > 0n ? Number((fee * 10_000n) / notional) : 0,
      feeMode: buy ? "inputMint" : "outputMint",
      market,
      event,
      outcome,
      side: buy ? "buy" : "sell",
      routePlan: route,
    };
  }

  /** Same quote, plus a pending order the mock Lander can fill. The "transaction" is a marked JSON envelope. */
  build(q: OrderQuote, wallet: string, feeAccount: string | null): { transaction: string; lastValidBlockHeight: number; id: string } {
    const id = `mock-ord-${String(++this.seq).padStart(6, "0")}`;
    const lastValidBlockHeight = blockHeight(this.opts.now()) + 150;
    this.pending.set(id, { ...q, id, wallet, feeAccount, lastValidBlockHeight });
    const transaction = Buffer.from(`${MOCK_TX_PREFIX}${JSON.stringify({ id, wallet })}`, "utf8").toString("base64");
    return { transaction, lastValidBlockHeight, id };
  }

  // ── Lander ──

  /**
   * `sendTransaction`: fills a pending mock order once (re-sending the same
   * bytes returns the same id). Anything that is not a mock envelope is refused —
   * the mock never accepts, forwards or inspects a real signed transaction.
   */
  land(base64: string): string {
    const text = Buffer.from(base64, "base64").toString("utf8");
    if (!text.startsWith(MOCK_TX_PREFIX)) throw new OrderError(400, "not_a_mock_transaction", "The mock Lander only accepts transactions built by the mock /order");
    let id: string;
    try {
      id = String((JSON.parse(text.slice(MOCK_TX_PREFIX.length)) as { id?: unknown }).id ?? "");
    } catch {
      throw new OrderError(400, "not_a_mock_transaction", "Malformed mock transaction");
    }
    const signature = `mock-tx-${id.replace(/^mock-ord-/, "")}`;
    if (this.fills.has(signature)) return signature;
    const p = this.pending.get(id);
    if (!p) throw new OrderError(400, "unknown_order", "Unknown mock order");
    if (blockHeight(this.opts.now()) > p.lastValidBlockHeight) throw new OrderError(400, "blockhash_expired", "Mock order expired");
    const st = this.sim.state(p.event, p.market);
    if (st.status !== "active") throw new OrderError(400, "market_not_active", "Market is no longer active");

    const w = this.wallet(p.wallet);
    const outcomeMint = p.outcome === "yes" ? p.market.yesMint : p.market.noMint;
    const pos = w.positions.get(outcomeMint) ?? { shares: 0n, cost: 0n };
    const money = p.side === "buy" ? p.inputMint : p.outputMint;
    const pre = { [money]: w.cash, [outcomeMint]: pos.shares };
    const simTs = this.sim.clock.sim();
    let realized = 0n;
    if (p.side === "buy") {
      if (w.cash < p.inAmount) throw new OrderError(400, "insufficient_funds", "Insufficient demo balance");
      w.cash -= p.inAmount;
      pos.shares += p.outAmount;
      pos.cost += p.inAmount;
    } else {
      if (pos.shares < p.inAmount) throw new OrderError(400, "insufficient_funds", "Not enough outcome tokens");
      const costOut = pos.shares > 0n ? (pos.cost * p.inAmount) / pos.shares : 0n;
      realized = p.outAmount - costOut;
      pos.shares -= p.inAmount;
      pos.cost -= costOut;
      w.cash += p.outAmount;
    }
    w.positions.set(outcomeMint, pos);
    if (p.fee > 0n && p.feeAccount) this.feesCollected.set(p.feeAccount, (this.feesCollected.get(p.feeAccount) ?? 0n) + p.fee);
    const notional = p.side === "buy" ? p.inAmount : p.outAmount;
    this.sim.addVolume(p.event.ticker, notional);
    const shares = p.side === "buy" ? p.outAmount : p.inAmount;
    this.fills.set(signature, {
      id,
      signature,
      wallet: p.wallet,
      marketTicker: p.market.ticker,
      eventTicker: p.event.ticker,
      outcome: p.outcome,
      side: p.side,
      inputMint: p.inputMint,
      outputMint: p.outputMint,
      inAmount: p.inAmount,
      outAmount: p.outAmount,
      fee: p.fee,
      feeAccount: p.feeAccount,
      simTs,
      pre,
      post: { [money]: w.cash, [outcomeMint]: pos.shares },
    });
    this.addActivity(p.wallet, {
      kind: "swap",
      side: p.side,
      marketTicker: p.market.ticker,
      eventTicker: p.event.ticker,
      outcome: p.outcome,
      outcomeAmount: shares,
      totalUsd: notional,
      price: shares > 0n ? (notional * ONE) / shares : 0n,
      realizedPnlUsd: realized,
      signature,
      simTs,
      isAutoRedeem: false,
    });
    this.pending.delete(id);
    return signature;
  }

  private addActivity(addr: string, a: Activity): void {
    const list = this.activity.get(addr) ?? [];
    list.unshift(a);
    this.activity.set(addr, list);
  }

  // ── auto-redemption ──

  /**
   * Auto-redeem crank: once a market is `finalized`, winning outcome tokens pay
   * $1 each into the wallet's balance and losers are burned. No claim step.
   */
  settle(): number {
    let n = 0;
    const t = this.sim.clock.sim();
    for (const [addr, w] of this.wallets) {
      for (const [mint, pos] of w.positions) {
        if (pos.shares <= 0n) {
          w.positions.delete(mint);
          continue;
        }
        const found = this.sim.byMint(mint, t);
        if (!found || this.sim.status(found.event, t) !== "finalized") continue;
        const key = `${addr}|${mint}`;
        if (this.settledThrough.has(key)) continue;
        this.settledThrough.add(key);
        const won = this.sim.resultOf(found.event, found.market) === found.outcome;
        const payout = won ? pos.shares : 0n; // 6-dp shares → 6-dp dollars, 1:1
        w.cash += payout;
        this.addActivity(addr, {
          kind: won ? "redeem" : "burn",
          side: null,
          marketTicker: found.market.ticker,
          eventTicker: found.event.ticker,
          outcome: found.outcome,
          outcomeAmount: pos.shares,
          totalUsd: payout,
          price: won ? ONE : 0n,
          realizedPnlUsd: payout - pos.cost,
          signature: `mock-redeem-${found.market.ticker}-${found.outcome}`,
          simTs: t,
          isAutoRedeem: true,
        });
        w.positions.delete(mint);
        n++;
      }
    }
    return n;
  }
}

function leg(venue: string, inputMint: string, outputMint: string, inAmount: bigint, outAmount: bigint): Record<string, unknown> {
  return { venue, marketKey: "mock", inputMint, outputMint, inAmount: inAmount.toString(), outAmount: outAmount.toString(), inputMintDecimals: 6, outputMintDecimals: 6 };
}
