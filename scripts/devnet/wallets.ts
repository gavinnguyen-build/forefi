/**
 * pnpm devnet:wallets — creates the two devnet test keypairs (if missing) in infra/secrets/ and writes the
 * matching lines into the root .env. Prints public keys only.
 *
 *   FOREFI_DEV_SIGNER_KEYPAIR / FOREFI_DEV_WALLET   the demo user's wallet (dev signer, dev auth)
 *   PM_AMM_RESOLVER_KEY / PM_AMM_AUTHORITY_PUBKEY    Forefi's pm-AMM market authority on devnet
 *   PM_AMM_CLUSTER=devnet, CREATOR_PAYOUTS=false
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { createPool } from "../../services/keepers/src/db.js";
import { ENV_FILE, readKeypairBytes, setEnvLines, WALLETS, type WalletName, walletPath, writeKeypairFile } from "./lib.js";

function ensure(name: WalletName): { pubkey: string; path: string; created: boolean } {
  const path = walletPath(name);
  if (existsSync(path)) return { pubkey: Keypair.fromSecretKey(readKeypairBytes(path)).publicKey.toBase58(), path, created: false };
  const kp = Keypair.generate();
  writeKeypairFile(path, kp.secretKey);
  return { pubkey: kp.publicKey.toBase58(), path, created: true };
}

const dev = ensure("devUser");
const auth = ensure("authority");
for (const [n, w] of [["devUser", dev], ["authority", auth]] as const) {
  console.log(`${WALLETS[n].label.padEnd(18)} ${w.pubkey}${w.created ? "  (new)" : ""}`);
}

const before = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
const after = setEnvLines(before, {
  PM_AMM_CLUSTER: "devnet",
  FOREFI_DEV_SIGNER_KEYPAIR: dev.path,
  FOREFI_DEV_WALLET: dev.pubkey,
  PM_AMM_RESOLVER_KEY: auth.path,
  PM_AMM_AUTHORITY_PUBKEY: auth.pubkey,
  CREATOR_PAYOUTS: "false",
});
if (after !== before) {
  writeFileSync(ENV_FILE, after, { mode: 0o600 });
  console.log(".env updated (PM_AMM_CLUSTER, FOREFI_DEV_*, PM_AMM_RESOLVER_KEY path, PM_AMM_AUTHORITY_PUBKEY, CREATOR_PAYOUTS)");
} else console.log(".env already up to date");

// --attach=<handle>: give an existing dev-auth user (no wallet yet) the dev wallet. The API only does this for
// the first dev user it creates, so a database that already has the user needs this once.
const attach = process.argv.find((a) => a.startsWith("--attach="))?.slice("--attach=".length).trim();
async function attachWallet(handle: string): Promise<void> {
  process.loadEnvFile(ENV_FILE);
  const client = createPool(process.env.DATABASE_URL ?? "");
  try {
    const u = await client.query<{ id: string; privy_id: string | null }>("select id, privy_id from users where lower(handle) = lower($1) limit 1", [handle]);
    const user = u.rows[0];
    if (!user) throw new Error(`no user with handle ${handle}`);
    if (!String(user.privy_id ?? "").startsWith("dev:")) throw new Error(`${handle} is not a dev-auth user; refusing`);
    const r = await client.query(
      `insert into wallets (user_id, chain, address, kind) values ($1, 'solana', $2, 'embedded')
       on conflict (user_id, chain) do update set address = excluded.address where wallets.kind = 'embedded'`,
      [user.id, dev.pubkey],
    );
    console.log(r.rowCount ? `wallet ${dev.pubkey} attached to @${handle}` : `@${handle} already has a wallet`);
  } finally {
    await client.end();
  }
}
if (attach) {
  attachWallet(attach).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
