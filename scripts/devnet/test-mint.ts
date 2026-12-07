/**
 * pnpm devnet:test-mint [--dollars=1000] — Forefi's own devnet TEST dollar mint, for when PREDICT's mUSDC faucet is dry.
 *
 * pm-AMM's `initialize_market` takes any SPL mint as collateral (IDL: `collateral_mint` has no constraint;
 * docs/venues/pm_amm.md), so crew markets can run on a test mint we control. This is TEST MONEY on devnet only:
 *  - first run: creates a 6-decimal mint whose mint authority is the devnet pm-AMM authority keypair (it pays),
 *    and writes PM_AMM_DEVNET_COLLATERAL_MINT=<mint> into .env (adapter + executor read it; unset = mUSDC again);
 *  - every run: mints `--dollars` (default 1000) to the dev user's token account.
 * Prints public keys and signatures only.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { splToken, web3 } from "../../packages/venues/src/pm_amm/deps.js";
import { DEFAULT_DEVNET_RPC, ENV_FILE, explorerAddress, explorerTx, readKeypairBytes, setEnvLines, testMintRefusal, walletPath } from "./lib.js";

async function main(): Promise<void> {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const refusal = testMintRefusal(process.env);
  if (refusal) throw new Error(`devnet:test-mint ${refusal}`);
  const dollars = BigInt(process.argv.find((a) => a.startsWith("--dollars="))?.slice(10) || "1000");
  if (dollars <= 0n || dollars > 1_000_000n) throw new Error("--dollars must be 1..1000000");
  const conn = new web3.Connection(process.env.SOLANA_DEVNET_RPC_URL?.trim() || DEFAULT_DEVNET_RPC, "confirmed");
  const authority = web3.Keypair.fromSecretKey(readKeypairBytes(walletPath("authority")));
  const devUser = web3.Keypair.fromSecretKey(readKeypairBytes(walletPath("devUser"))).publicKey;

  let mintStr = process.env.PM_AMM_DEVNET_COLLATERAL_MINT?.trim();
  if (mintStr) {
    const info = await splToken.getMint(conn, new web3.PublicKey(mintStr));
    if (!info.mintAuthority?.equals(authority.publicKey)) throw new Error("PM_AMM_DEVNET_COLLATERAL_MINT is not a mint this authority controls");
  } else {
    const mintKp = web3.Keypair.generate();
    const mint = await splToken.createMint(conn, authority, authority.publicKey, null, 6, mintKp, { commitment: "confirmed" });
    mintStr = mint.toBase58();
    const sigs = await conn.getSignaturesForAddress(mint, { limit: 1 });
    console.log(`created TEST mint ${mintStr}  ${sigs[0] ? explorerTx(sigs[0].signature) : explorerAddress(mintStr)}`);
    writeFileSync(ENV_FILE, setEnvLines(readFileSync(ENV_FILE, "utf8"), { PM_AMM_DEVNET_COLLATERAL_MINT: mintStr }));
    console.log(".env: PM_AMM_DEVNET_COLLATERAL_MINT set (remove it to go back to mUSDC)");
  }
  const mint = new web3.PublicKey(mintStr);
  const ata = await splToken.getOrCreateAssociatedTokenAccount(conn, authority, mint, devUser, false, "confirmed");
  const sig = await splToken.mintTo(conn, authority, mint, ata.address, authority, dollars * 1_000_000n, [], { commitment: "confirmed" });
  const bal = await conn.getTokenAccountBalance(ata.address, "confirmed");
  console.log(`minted ${dollars} test dollars to dev user ${devUser.toBase58()}  ${explorerTx(sig)}`);
  console.log(`dev user test-dollar balance: ${bal.value.uiAmountString}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
