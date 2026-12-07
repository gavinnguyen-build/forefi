/**
 * Devnet helpers for the hackathon demo (pm-AMM on Solana devnet, test money only).
 *
 * The two keypairs live in `infra/secrets/` (gitignored). They are DEVELOPER TEST WALLETS, never user keys:
 *  - dev-user.json   the demo user's wallet (executor DevKeypairSigner, FOREFI_DEV_SIGNER_KEYPAIR)
 *  - authority.json  Forefi's pm-AMM market authority on devnet (PM_AMM_RESOLVER_KEY)
 * Secret contents are never printed; only public keys.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SECRETS_DIR = resolve(ROOT, "infra/secrets");
export const ENV_FILE = resolve(ROOT, ".env");

/** PREDICT's devnet faucet (docs/venues/pm_amm.md): 1,000 mUSDC + 0.02 SOL per wallet per hour with role "player". */
export const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
/** Devnet mock USDC used by pm-AMM (docs/venues/pm_amm.md). */
export const DEVNET_USDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const DEFAULT_DEVNET_RPC = "https://api.devnet.solana.com";

export const WALLETS = {
  devUser: { file: "dev-user.json", label: "dev user" },
  authority: { file: "authority.json", label: "pm-AMM authority" },
} as const;
export type WalletName = keyof typeof WALLETS;

export function walletPath(name: WalletName): string {
  return resolve(SECRETS_DIR, WALLETS[name].file);
}

/** Reads a solana-keygen JSON file → 64 secret bytes. Never echoes the file (parser messages quote it). */
export function readKeypairBytes(path: string): Uint8Array {
  let raw: unknown = null;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  if (!Array.isArray(raw) || raw.length !== 64 || raw.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
    throw new Error(`${path} is not a solana-keygen file`);
  }
  return Uint8Array.from(raw as number[]);
}

/** Writes a keygen file with owner-only permissions. Refuses to overwrite. */
export function writeKeypairFile(path: string, secret: Uint8Array): void {
  if (existsSync(path)) throw new Error(`${path} already exists; refusing to overwrite`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(Array.from(secret)), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Sets `key=value` lines in a dotenv text: replaces the first active line of each key (and drops later duplicates),
 * appends the missing ones. Comments and every other line are kept as they are.
 */
export function setEnvLines(text: string, values: Record<string, string>): string {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = m?.[1];
    if (key && key in values) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`${key}=${values[key]}`);
    } else out.push(line);
  }
  const missing = Object.keys(values).filter((k) => !seen.has(k));
  if (missing.length) {
    while (out.length && out[out.length - 1] === "") out.pop();
    out.push("", "# Devnet demo wallets (scripts/devnet) — developer test wallets only, never user keys");
    for (const k of missing) out.push(`${k}=${values[k]}`);
    out.push("");
  }
  return out.join("\n");
}

export interface FaucetResult {
  ok: boolean;
  status: number;
  signature?: string;
  amount?: number;
  sol?: number;
  retryAfterSecs?: number;
  error?: string;
}

/** One faucet call. 429 carries Retry-After; nothing is retried here. */
export async function requestFaucet(wallet: string, fetchImpl: typeof fetch = fetch): Promise<FaucetResult> {
  const res = await fetchImpl(FAUCET_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet, role: "player" }),
    signal: AbortSignal.timeout(30_000),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const retry = Number(res.headers.get("retry-after"));
  return {
    ok: res.ok && body.ok === true,
    status: res.status,
    signature: typeof body.signature === "string" ? body.signature : undefined,
    amount: typeof body.amount === "number" ? body.amount : undefined,
    sol: typeof body.sol === "number" ? body.sol : undefined,
    retryAfterSecs: Number.isFinite(retry) && retry > 0 ? retry : undefined,
    error: typeof body.error === "string" ? body.error.slice(0, 200) : res.ok ? undefined : `HTTP ${res.status}`,
  };
}

export function explorerTx(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}
export function explorerAddress(addr: string): string {
  return `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}

/** Lamports → "0.0200" SOL, integer math. */
export function fmtSol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, "0").slice(0, 4);
  return `${whole}.${frac}`;
}
/** USDC micros → "1000.00". */
export function fmtUsdc(micros: bigint): string {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  return `${whole}.${frac}`;
}

/**
 * `pnpm devnet:test-mint` may run only against devnet outside production: the test mint is Forefi-controlled fake
 * money, and the executor counts it as dollars only on devnet. Returns the reason to refuse, or null.
 */
export function testMintRefusal(env: NodeJS.ProcessEnv): string | null {
  const envName = (env.ENV?.trim() || "development").toLowerCase();
  if (envName === "production" || envName === "prod" || env.NODE_ENV?.trim().toLowerCase() === "production") return "refused in production";
  if ((env.PM_AMM_CLUSTER ?? "").trim() !== "devnet") return "PM_AMM_CLUSTER must be devnet";
  const rpc = env.SOLANA_DEVNET_RPC_URL?.trim();
  if (rpc && /mainnet/i.test(rpc)) return "SOLANA_DEVNET_RPC_URL points at mainnet";
  return null;
}
