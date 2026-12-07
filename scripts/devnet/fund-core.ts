/** The funding logic of `pnpm devnet:fund`, without chain dependencies (tested in services/keepers/test/devnet-fund.test.ts). */
import { explorerTx, type FaucetResult, fmtSol, fmtUsdc, type WalletName } from "./lib.js";

const LAMPORTS_PER_SOL = 1_000_000_000;

export interface Balances {
  lamports: bigint;
  usdcMicros: bigint;
}

export interface FundDeps {
  wallets: { name: WalletName; label: string; pubkey: string }[];
  balances: (pubkey: string) => Promise<Balances>;
  faucet: (pubkey: string) => Promise<FaucetResult>;
  airdrop?: (pubkey: string, lamports: number) => Promise<string>;
  dryRun: boolean;
  log: (line: string) => void;
}

/** Below this the authority can open only a handful of markets. */
export const AUTHORITY_LOW_LAMPORTS = 50_000_000n;
export const RENT_PER_MARKET_LAMPORTS = 14_500_000n;

export interface FundReport {
  faucetCalls: number;
  results: { name: WalletName; pubkey: string; faucet?: FaucetResult; airdrop?: string; balances: Balances }[];
  authorityLow: boolean;
}

export async function fundAll(d: FundDeps): Promise<FundReport> {
  const out: FundReport = { faucetCalls: 0, results: [], authorityLow: false };
  for (const w of d.wallets) {
    let faucet: FaucetResult | undefined;
    let airdrop: string | undefined;
    if (d.dryRun) d.log(`[dry-run] would ask the faucet for ${w.label} ${w.pubkey}`);
    else {
      faucet = await d.faucet(w.pubkey);
      out.faucetCalls++;
      if (faucet.ok) d.log(`faucet → ${w.label}: +${faucet.amount ?? "?"} mUSDC, +${faucet.sol ?? 0} SOL  ${faucet.signature ? explorerTx(faucet.signature) : ""}`);
      else d.log(`faucet → ${w.label}: refused (${faucet.status}${faucet.retryAfterSecs ? `, retry in ${Math.ceil(faucet.retryAfterSecs / 60)} min` : ""}) ${faucet.error ?? ""}`);
    }
    let balances = await d.balances(w.pubkey);
    if (w.name === "authority" && balances.lamports < AUTHORITY_LOW_LAMPORTS && d.airdrop && !d.dryRun) {
      try {
        airdrop = await d.airdrop(w.pubkey, LAMPORTS_PER_SOL);
        d.log(`devnet airdrop → ${w.label}: +1 SOL  ${explorerTx(airdrop)}`);
        balances = await d.balances(w.pubkey);
      } catch (e) {
        d.log(`devnet airdrop → ${w.label}: refused (${e instanceof Error ? e.message.slice(0, 120) : "error"})`);
      }
    }
    d.log(`${w.label.padEnd(18)} ${w.pubkey}  ${fmtSol(balances.lamports)} SOL  ${fmtUsdc(balances.usdcMicros)} mUSDC`);
    if (w.name === "authority") {
      out.authorityLow = balances.lamports < AUTHORITY_LOW_LAMPORTS;
      const markets = balances.lamports / RENT_PER_MARKET_LAMPORTS;
      d.log(`  → enough SOL for about ${markets} market(s)${out.authorityLow ? `. Top it up at https://faucet.solana.com (address ${w.pubkey}, network devnet)` : ""}`);
    }
    out.results.push({ name: w.name, pubkey: w.pubkey, faucet, airdrop, balances });
  }
  return out;
}

/**
 * `--wait`: how long to wait before asking the faucet again (its Retry-After), or null when no wallet was
 * rate-limited or the wait is longer than `maxSecs`. Only wallets that were refused with 429 are retried.
 */
export function retryPlan(report: FundReport, maxSecs: number): { waitSecs: number; wallets: WalletName[] } | null {
  const limited = report.results.filter((r) => r.faucet && !r.faucet.ok && r.faucet.status === 429);
  if (!limited.length) return null;
  const waitSecs = Math.max(60, ...limited.map((r) => r.faucet!.retryAfterSecs ?? 3600));
  return waitSecs <= maxSecs ? { waitSecs: waitSecs + 30, wallets: limited.map((r) => r.name) } : null;
}
