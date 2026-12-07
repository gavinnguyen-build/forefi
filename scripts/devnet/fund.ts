/**
 * pnpm devnet:fund [--dry-run] [--airdrop] — asks PREDICT's devnet faucet for test money for both demo wallets
 * (1,000 mUSDC + 0.02 SOL each, one claim per wallet per hour) and prints the balances.
 *
 *   --dry-run   no faucet call: prints the plan and the current balances
 *   --airdrop   also asks the devnet RPC for a 1 SOL airdrop to the authority when it is below 0.05 SOL
 *               (often rate-limited; https://faucet.solana.com is the manual fallback)
 *
 * The authority pays rent for every market it opens (about 0.0145 SOL each, docs/DECISIONS.md D1).
 */
import { existsSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { type Balances, fundAll } from "./fund-core.js";
import { DEFAULT_DEVNET_RPC, DEVNET_USDC_MINT, ENV_FILE, readKeypairBytes, requestFaucet, WALLETS, type WalletName, walletPath } from "./lib.js";

export function rpcBalances(conn: Connection, mint = DEVNET_USDC_MINT): (pubkey: string) => Promise<Balances> {
  return async (pubkey) => {
    const owner = new PublicKey(pubkey);
    const [lamports, tokens] = await Promise.all([conn.getBalance(owner, "confirmed"), conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) }, "confirmed")]);
    let usdc = 0n;
    for (const t of tokens.value) {
      const amt = (t.account.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } }).parsed?.info?.tokenAmount?.amount;
      if (amt) usdc += BigInt(amt);
    }
    return { lamports: BigInt(lamports), usdcMicros: usdc };
  };
}

async function main(): Promise<void> {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const args = new Set(process.argv.slice(2));
  const wallets = (Object.keys(WALLETS) as WalletName[]).map((name) => {
    const path = walletPath(name);
    if (!existsSync(path)) throw new Error(`${path} is missing: run pnpm devnet:wallets first`);
    return { name, label: WALLETS[name].label, pubkey: Keypair.fromSecretKey(readKeypairBytes(path)).publicKey.toBase58() };
  });
  const conn = new Connection(process.env.SOLANA_DEVNET_RPC_URL?.trim() || DEFAULT_DEVNET_RPC, "confirmed");
  const report = await fundAll({
    wallets,
    balances: rpcBalances(conn),
    faucet: (pk) => requestFaucet(pk),
    airdrop: args.has("--airdrop")
      ? async (pk, lamports) => {
          const sig = await conn.requestAirdrop(new PublicKey(pk), lamports);
          await conn.confirmTransaction(sig, "confirmed");
          return sig;
        }
      : undefined,
    dryRun: args.has("--dry-run"),
    log: (l) => console.log(l),
  });
  if (report.authorityLow) console.log("authority is low on SOL: new markets will fail until it is topped up");
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
