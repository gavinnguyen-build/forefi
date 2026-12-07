import type { TokenRef, VenueId } from "@forefi/shared-types";
import type { Adapters } from "./adapters.js";
import type { Chains } from "./chain.js";
import { DEVNET_USDC_MINT, JUPUSD_MINT, USDC_MINT } from "./config.js";
import type { DemoBook } from "./demo.js";
import { getWallet, pendingWithdrawals, type Queryable, reservedByVenue } from "./db.js";
import { ApiError } from "./errors.js";
import type { Cache } from "./realtime.js";

/** A dollar token other than USDC that venues pay out in (JupUSD, CASH…). */
export interface PayoutToken {
  mint: string;
  decimals: number;
}

/** Payout tokens to count: JupUSD always (SPEC §19.3) + whatever the loaded adapters declare as `payoutToken`. */
export function payoutTokensOf(adapters: Adapters): PayoutToken[] {
  const out = new Map<string, PayoutToken>([[JUPUSD_MINT, { mint: JUPUSD_MINT, decimals: 6 }]]);
  for (const a of Object.values(adapters)) {
    const t = (a as { payoutToken?: TokenRef } | undefined)?.payoutToken;
    if (t && typeof t.mint === "string" && t.mint !== USDC_MINT && Number.isInteger(t.decimals)) out.set(t.mint, { mint: t.mint, decimals: t.decimals });
  }
  return [...out.values()];
}

/** Everything that counts as the user's dollars on chain: USDC (mainnet + devnet test USDC) and the payout tokens. */
export function dollarTokensOf(adapters: Adapters): PayoutToken[] {
  return [{ mint: USDC_MINT, decimals: 6 }, { mint: DEVNET_USDC_MINT, decimals: 6 }, ...payoutTokensOf(adapters)];
}

/** Base units of a token → USDC micros (6 decimals), rounding down. */
export function toMicros(amount: bigint, decimals: number): bigint {
  if (decimals === 6) return amount;
  return decimals > 6 ? amount / 10n ** BigInt(decimals - 6) : amount * 10n ** BigInt(6 - decimals);
}

export interface OnChainBalance {
  usdc: bigint;
  /** Payout tokens, in micros, summed. */
  other: bigint;
  /** Payout tokens in their own base units, by mint (what the sweep swaps). */
  byMint: Record<string, bigint>;
  /** Test USDC on devnet; only read when pm-AMM runs there. */
  devnetUsdc: bigint;
}

export interface BalanceDeps {
  db: Queryable;
  chains: Chains;
  cache: Cache;
  pmAmmCluster: "devnet" | "mainnet";
  cacheSec: number;
  payoutTokens: PayoutToken[];
  /** Demo mode only (demo.ts): the demo user's balance is the paper ledger + the demo wallet's devnet test USDC. */
  demo?: DemoBook | null;
}

/**
 * The user's one `$` balance: USDC + the venues' payout tokens (JupUSD, CASH — SPEC §19.3), plus devnet
 * test USDC when pm-AMM runs on devnet, minus what running orders hold.
 */
export class BalanceService {
  constructor(private readonly d: BalanceDeps) {}

  private get devnetSplit(): boolean {
    return this.d.pmAmmCluster === "devnet" && !!this.d.chains.devnet;
  }

  async onChain(userId: string): Promise<OnChainBalance> {
    const key = `forefi:bal:${userId}`;
    const hit = await this.d.cache.get(key);
    if (hit) {
      try {
        const c = JSON.parse(hit) as { usdc: string; devnetUsdc: string; byMint: Record<string, string> };
        return this.shape(BigInt(c.usdc), Object.fromEntries(Object.entries(c.byMint).map(([m, v]) => [m, BigInt(v)])), BigInt(c.devnetUsdc));
      } catch {
        /* stale cache format → read the chain */
      }
    }
    const wallet = await getWallet(this.d.db, userId);
    if (!wallet) return { usdc: 0n, other: 0n, byMint: {}, devnetUsdc: 0n };
    try {
      const devnet = this.devnetSplit ? this.d.chains.devnet : undefined;
      const [usdc, devnetUsdc, ...payouts] = await Promise.all([
        this.d.chains.mainnet.getTokenBalance(wallet.address, USDC_MINT),
        devnet ? devnet.getTokenBalance(wallet.address, DEVNET_USDC_MINT) : Promise.resolve(0n),
        ...this.d.payoutTokens.map((t) => this.d.chains.mainnet.getTokenBalance(wallet.address, t.mint)),
      ]);
      const byMint: Record<string, bigint> = {};
      for (const [i, t] of this.d.payoutTokens.entries()) byMint[t.mint] = payouts[i] ?? 0n;
      await this.d.cache.set(key, JSON.stringify({ usdc: usdc.toString(), devnetUsdc: devnetUsdc.toString(), byMint: Object.fromEntries(Object.entries(byMint).map(([m, v]) => [m, v.toString()])) }), this.d.cacheSec);
      return this.shape(usdc, byMint, devnetUsdc);
    } catch (err) {
      throw new ApiError("unavailable", `Balance is unavailable right now (${err instanceof Error ? err.message : "rpc"})`);
    }
  }

  private shape(usdc: bigint, byMint: Record<string, bigint>, devnetUsdc: bigint): OnChainBalance {
    let other = 0n;
    for (const t of this.d.payoutTokens) other += toMicros(byMint[t.mint] ?? 0n, t.decimals);
    return { usdc, other, byMint, devnetUsdc };
  }

  private isDevnetVenue(venue: string): boolean {
    return venue === "pm_amm" && this.devnetSplit;
  }

  /** `GET /internal/balance`: everything spendable, minus funds reserved by running orders. */
  async getAvailable(userId: string, db: Queryable = this.d.db): Promise<bigint> {
    if (this.d.demo && (await this.d.demo.isDemoUser(userId, db))) {
      // One $ balance: paper ledger (paper/demo trades, demo deposits) + what crew trades can spend on devnet.
      const [paper, crew] = await Promise.all([this.d.demo.ledger(userId, db), this.devnetSplit ? this.availableFor(userId, "pm_amm", db).catch(() => 0n) : Promise.resolve(0n)]);
      return paper + crew;
    }
    const [chain, reserved] = await Promise.all([this.onChain(userId), reservedByVenue(db, userId)]);
    let held = 0n;
    for (const v of reserved.values()) held += v;
    const total = chain.usdc + chain.other + chain.devnetUsdc - held;
    return total > 0n ? total : 0n;
  }

  /** What one venue can actually spend (devnet pm-AMM only sees devnet test USDC). */
  async availableFor(userId: string, venue: VenueId, db: Queryable = this.d.db): Promise<bigint> {
    // Paper money never pays a real venue; the demo user's crew trades (pm-AMM on devnet) spend on-chain test USDC.
    if (this.d.demo && venue !== "pm_amm" && (await this.d.demo.isDemoUser(userId, db))) return 0n;
    const [chain, reserved] = await Promise.all([this.onChain(userId), reservedByVenue(db, userId)]);
    const devnet = this.isDevnetVenue(venue);
    let held = 0n;
    for (const [v, amount] of reserved) if (this.isDevnetVenue(v) === devnet) held += amount;
    const total = (devnet ? chain.devnetUsdc : chain.usdc + chain.other) - held;
    return total > 0n ? total : 0n;
  }

  /** USDC that can be withdrawn: on-chain USDC minus running orders and in-flight withdrawals. */
  async withdrawable(userId: string, db: Queryable = this.d.db): Promise<bigint> {
    const [chain, reserved, pending] = await Promise.all([this.onChain(userId), reservedByVenue(db, userId), pendingWithdrawals(db, userId)]);
    let held = pending;
    for (const [v, amount] of reserved) if (!this.isDevnetVenue(v)) held += amount;
    // Orders may spend payout tokens first; only what exceeds them eats into USDC.
    const fromUsdc = held > chain.other ? held - chain.other : 0n;
    const total = chain.usdc - fromUsdc;
    return total > 0n ? total : 0n;
  }

  async invalidate(userId: string): Promise<void> {
    await this.d.cache.del(`forefi:bal:${userId}`);
  }
}
