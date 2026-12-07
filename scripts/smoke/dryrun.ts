/**
 * --dry-run: everything up to signing, through the same code the executor runs.
 * The venue builds the real transaction (VenueAdapter), then the executor's own
 * inspection + pre-sign simulation guard (with the per-venue fee tolerance) checks
 * it against the cluster. Nothing is signed, nothing is sent, no order row is made.
 */
import type { BuildResult, Outcome, VenueAdapter, VenueId } from "@forefi/shared-types";
import type pg from "pg";
import { type Adapters, loadAdapters } from "../../services/executor/src/adapters.js";
import { dollarTokensOf } from "../../services/executor/src/balance.js";
import { lookupResolver, RpcChain } from "../../services/executor/src/chain.js";
import { getMarket, marketRef } from "../../services/executor/src/db.js";
import { type PolicyKind, spendRuleFor } from "../../services/executor/src/signer/fees.js";
import { checkSimulation } from "../../services/executor/src/signer/guard.js";
import { inspectTransaction } from "../../services/executor/src/signer/inspect.js";
import { env, fmtUsd, type StepRecord } from "./lib.js";

let cached: Adapters | null = null;
export async function adapters(): Promise<Adapters> {
  if (cached) return cached;
  const { adapters: a, error } = await loadAdapters();
  if (error) throw new Error(`venue adapters failed to load: ${error}`);
  cached = a;
  return a;
}

export function chainFor(venue: VenueId): RpcChain {
  const devnet = venue === "pm_amm" && env("PM_AMM_CLUSTER") !== "mainnet";
  return devnet ? new RpcChain("devnet", env("SOLANA_DEVNET_RPC_URL") ?? "https://api.devnet.solana.com") : new RpcChain("mainnet", env("SOLANA_RPC_URL") ?? "https://api.mainnet-beta.solana.com");
}

/** Runs the executor's inspection + simulation guard on every transaction of `built`. Throws on a refusal. */
export async function guardBuilt(rec: StepRecord, adapter: VenueAdapter, built: BuildResult, wallet: string, kind: PolicyKind, amounts: { spendMicros: bigint; baseMicros?: bigint; sharesOut?: bigint }): Promise<void> {
  const chain = chainFor(adapter.id);
  const lookup = lookupResolver(chain.cluster === "devnet" ? { mainnet: chain, devnet: chain } : { mainnet: chain });
  const rule = spendRuleFor(adapter.id, kind, amounts);
  const verdicts: Record<string, unknown>[] = [];
  for (const tx of built.txs) {
    const ins = await inspectTransaction(tx.base64, { wallet, allowlist: adapter.programIds, lookup });
    if (!ins.ok || !ins.accounts) throw new Error(`inspection refuses "${tx.label}": ${ins.reason} (programs: ${ins.programs.join(", ")})`);
    const sim = await checkSimulation({ chain, wallet, txBase64: tx.base64, accounts: ins.accounts, signatures: ins.signatures ?? 1, priorityFeeLamports: ins.priorityFeeLamports ?? 0n, rule, dollarTokens: dollarTokensOf(await adapters()) });
    verdicts.push({ label: tx.label, programs: ins.programs, signatures: ins.signatures, priorityFeeLamports: ins.priorityFeeLamports, guard: sim });
    console.log(`  guard "${tx.label}": ${sim.ok ? "would sign" : `REFUSED — ${sim.reason}`} (rule: ${rule.label}, max ${fmtUsd(rule.maxDollarOut)} out, ≤${rule.maxNewAccounts} new accounts)`);
    if (!sim.ok) throw new Error(`guard refuses "${tx.label}": ${sim.reason}`);
  }
  rec.detail.dryRun = { rule, verdicts };
}

/** Quote + build a trade through the VenueAdapter for a DB market, then guard it. */
export async function dryTrade(rec: StepRecord, pool: pg.Pool, wallet: string, p: { marketId: string; outcome: Outcome; side: "buy" | "sell"; usd?: bigint; shares?: bigint }): Promise<void> {
  const market = await getMarket(pool, p.marketId);
  if (!market) throw new Error(`market ${p.marketId} not found`);
  const adapter = (await adapters())[market.venue_id];
  if (!adapter) throw new Error(`no adapter for ${market.venue_id}`);
  const q = await adapter.quote({ market: marketRef(market), outcome: p.outcome, side: p.side, usd: p.usd, shares: p.shares, slippageBps: 200, wallet });
  console.log(`  venue quote: ${q.shares} share units for ${fmtUsd(q.usd)} (avg ${q.avgPrice})`);
  const built = p.side === "buy" ? await adapter.buildBuy(q, wallet) : await adapter.buildSell(q, wallet);
  await guardBuilt(rec, adapter, built, wallet, p.side, p.side === "buy" ? { spendMicros: q.usd } : { spendMicros: 0n, baseMicros: q.usd, sharesOut: q.shares });
}
