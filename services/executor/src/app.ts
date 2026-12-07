/** Wires the services together. Everything external is injected so tests can replace it. */
import type { Adapters } from "./adapters.js";
import { BalanceService, payoutTokensOf } from "./balance.js";
import type { Chains } from "./chain.js";
import { ChartService } from "./chart.js";
import type { Timing } from "./config.js";
import { CreatorPayoutService } from "./creator-payouts.js";
import { CrewService } from "./crew.js";
import type { Pool } from "./db.js";
import { DemoBook, type DemoConfig } from "./demo.js";
import { DirectExec } from "./direct.js";
import { OrderMachine } from "./orders.js";
import { QuoteService } from "./quote.js";
import type { Cache, Publisher } from "./realtime.js";
import { RedeemService } from "./redeem.js";
import type { Picker } from "./router-client.js";
import type { AuthoritySigner } from "./signer/authority.js";
import type { SignerSet } from "./signer/types.js";
import { type SwapProvider, SweepService } from "./sweep.js";
import { WithdrawService } from "./withdraw.js";

export interface ServiceDeps {
  pool: Pool;
  adapters: Adapters;
  signers: SignerSet;
  chains: Chains;
  picker: Picker;
  publisher: Publisher;
  cache: Cache;
  swap: SwapProvider;
  pmAmmCluster: "devnet" | "mainnet";
  defaultSlippageBps: number;
  forefiFeeBps: number;
  defaultPerTradeMicros: bigint;
  defaultPerDayMicros: bigint;
  timing: Timing;
  /** Forefi's pm-AMM market authority (env PM_AMM_RESOLVER_KEY); null = not configured. */
  authority?: AuthoritySigner | null;
  /** Creator earnings payouts on/off (Config.creatorPayouts). Default: pm-AMM on mainnet. */
  creatorPayouts?: boolean;
  /** Demo mode (demo.ts): null/undefined = off, which is always the case in production. */
  demo?: DemoConfig | null;
}

export interface Services {
  balance: BalanceService;
  quotes: QuoteService;
  machine: OrderMachine;
  direct: DirectExec;
  withdraw: WithdrawService;
  crew: CrewService;
  redeem: RedeemService;
  sweep: SweepService;
  chart: ChartService;
  creatorPayouts: CreatorPayoutService;
  demo: DemoBook | null;
}

export function createServices(d: ServiceDeps): Services {
  const payoutTokens = payoutTokensOf(d.adapters);
  const demo = d.demo ? new DemoBook(d.pool, d.demo) : null;
  const balance = new BalanceService({ payoutTokens, db: d.pool, chains: d.chains, cache: d.cache, pmAmmCluster: d.pmAmmCluster, cacheSec: d.timing.balanceCacheSec, demo });
  const quotes = new QuoteService({ db: d.pool, adapters: d.adapters, picker: d.picker, defaultSlippageBps: d.defaultSlippageBps, forefiFeeBps: d.forefiFeeBps, quoteTimeoutMs: d.timing.quoteTimeoutMs, demo });
  const machine = new OrderMachine({
    pool: d.pool,
    adapters: d.adapters,
    signers: d.signers,
    chains: d.chains,
    balance,
    publisher: d.publisher,
    quotes,
    pmAmmCluster: d.pmAmmCluster,
    defaultPerTradeMicros: d.defaultPerTradeMicros,
    defaultPerDayMicros: d.defaultPerDayMicros,
    timing: d.timing,
    authority: d.authority ?? null,
    demo,
  });
  const direct = new DirectExec({ pool: d.pool, signers: d.signers, timing: d.timing });
  const withdraw = new WithdrawService({ pool: d.pool, chain: d.chains.mainnet, balance, publisher: d.publisher, pollMs: d.timing.pollMs, confirmWaitMs: Math.min(d.timing.confirmTimeoutMs, 20_000), demo });
  const crew = new CrewService({ pool: d.pool, adapters: d.adapters, balance, machine, direct, chains: d.chains, pmAmmCluster: d.pmAmmCluster, authority: d.authority ?? null });
  const redeem = new RedeemService({ pool: d.pool, adapters: d.adapters, direct, chains: d.chains, balance, publisher: d.publisher, pmAmmCluster: d.pmAmmCluster, demo });
  const sweep = new SweepService({ payoutTokens, pool: d.pool, balance, direct, swap: d.swap, chain: d.chains.mainnet, publisher: d.publisher });
  const chart = new ChartService(d.pool, d.adapters);
  const creatorPayouts = new CreatorPayoutService({
    pool: d.pool,
    chain: d.chains.mainnet,
    authority: d.authority ?? null,
    balance,
    publisher: d.publisher,
    pollMs: d.timing.pollMs,
    confirmWaitMs: Math.min(d.timing.confirmTimeoutMs, 20_000),
    enabled: d.creatorPayouts ?? d.pmAmmCluster === "mainnet",
  });
  return { balance, quotes, machine, direct, withdraw, crew, redeem, sweep, chart, creatorPayouts, demo };
}
