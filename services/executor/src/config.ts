import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";

const here = dirname(fileURLToPath(import.meta.url));
/** Repo root (services/executor/src → ../../..). */
export const REPO_ROOT = resolve(here, "../../..");

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUPUSD_MINT = "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD";
/** Mock USDC used by the pm-AMM reference app on devnet (docs/venues/pm_amm.md). */
export const DEVNET_USDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
/**
 * The dollar token pm-AMM crew markets use on devnet: PREDICT's mUSDC, or Forefi's own TEST mint when
 * PM_AMM_DEVNET_COLLATERAL_MINT is set (same variable as the pm_amm adapter). Read lazily: .env loads after imports.
 * The test mint counts only when PM_AMM_CLUSTER=devnet outside production: Forefi holds its mint authority, so it
 * must never be treated as dollars next to real USDC (configFromEnv refuses to start with it in production).
 */
export function devnetUsdcMint(env: NodeJS.ProcessEnv = process.env): string {
  const test = env.PM_AMM_DEVNET_COLLATERAL_MINT?.trim();
  if (!test || isProductionEnv(env) || clusterOf(env) !== "devnet") return DEVNET_USDC_MINT;
  return test;
}

function clusterOf(env: NodeJS.ProcessEnv): "devnet" | "mainnet" {
  const c = env.PM_AMM_CLUSTER?.trim();
  return c === "mainnet" || c === "mainnet-beta" ? "mainnet" : "devnet";
}

/** Same spelling rules as apps/api (settings.is_production): the two must never disagree. */
export function isProductionEnv(env: NodeJS.ProcessEnv): boolean {
  const envName = (env.ENV?.trim() || "development").toLowerCase();
  return envName === "production" || envName === "prod" || env.NODE_ENV?.trim().toLowerCase() === "production";
}
export const USDC_DECIMALS = 6;
/** The value in .env.example; refused when ENV=production. */
export const DEV_INTERNAL_KEY = "dev-internal-key";

/** Every wait/timeout of the state machine in one place so tests can shrink them. */
export interface Timing {
  /** Worker loop interval. */
  tickMs: number;
  /** Wait between on-chain lookups of a sent transaction. */
  pollMs: number;
  /** Wait between adapter.getFill polls. */
  fillPollMs: number;
  /** A landed order nobody filled is treated as failed after this. */
  fillTimeoutMs: number;
  /** How long a partial fill may keep filling before the rest is released. */
  partialGraceMs: number;
  /** Base of the exponential backoff after an unexpected error. */
  retryBackoffMs: number;
  /** Row lock while a worker owns an order. */
  lockMs: number;
  maxAttempts: number;
  /** A signed tx is re-broadcast (same bytes) when not seen after this long. */
  resendMs: number;
  quoteTimeoutMs: number;
  /** How long POST /internal/orders waits for the first steps before answering. */
  inlineAdvanceMs: number;
  /** An order waiting for an on-device signature fails after this. */
  needsSignatureTtlMs: number;
  /** Max wait for redeem/resolve/sweep confirmations done inline. */
  confirmTimeoutMs: number;
  balanceCacheSec: number;
}

export const DEFAULT_TIMING: Timing = {
  tickMs: 500,
  pollMs: 1_000,
  fillPollMs: 1_500,
  fillTimeoutMs: 5 * 60_000,
  partialGraceMs: 60_000,
  retryBackoffMs: 1_000,
  lockMs: 60_000,
  maxAttempts: 8,
  resendMs: 8_000,
  quoteTimeoutMs: 4_000,
  inlineAdvanceMs: 6_000,
  needsSignatureTtlMs: 3 * 60_000,
  confirmTimeoutMs: 45_000,
  balanceCacheSec: 5,
};

export interface Config {
  env: string;
  production: boolean;
  port: number;
  internalKey: string;
  databaseUrl: string;
  redisUrl?: string;
  routerUrl?: string;
  solanaRpcUrl: string;
  solanaDevnetRpcUrl: string;
  pmAmmCluster: "devnet" | "mainnet";
  privy?: { appId: string; appSecret: string; authorizationPrivateKey: string };
  /**
   * ONE_TAP_REAL_MONEY (default off): only when on may the Privy session signer sign for users.
   * Off → every user order goes to NEEDS_SIGNATURE (on-device). The dev keypair signer is unaffected.
   * Stays off until every scripts/smoke step has passed (scripts/smoke/README.md).
   */
  oneTapRealMoney: boolean;
  /**
   * CREATOR_PAYOUTS: whether "Withdraw earnings" pays creators from Forefi's wallet (docs/DECISIONS.md D5).
   * Default: on only when pm-AMM is on mainnet — devnet creator fees are test money.
   */
  creatorPayouts: boolean;
  devSignerKeypairPath?: string;
  jupiterApiKey?: string;
  defaultSlippageBps: number;
  /** App fee shown in the breakdown. Nothing collects it on chain yet, so it stays 0. */
  forefiFeeBps: number;
  defaultPerTradeMicros: bigint;
  defaultPerDayMicros: bigint;
  timing: Timing;
}

/** Same truthy spellings as pydantic's bool (apps/api settings): 1, true, yes, on, t, y. Anything else is off. */
export function envFlag(v: string | undefined): boolean {
  return ["1", "true", "yes", "on", "t", "y"].includes((v ?? "").trim().toLowerCase());
}

function opt(v: string | undefined): string | undefined {
  const s = v?.trim();
  return s ? s : undefined;
}

export function loadEnvFile(): void {
  loadDotenv({ path: resolve(REPO_ROOT, ".env"), quiet: true });
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const envName = (opt(env.ENV) ?? "development").toLowerCase();
  const production = isProductionEnv(env);
  if (production && opt(env.PM_AMM_DEVNET_COLLATERAL_MINT)) {
    throw new Error("PM_AMM_DEVNET_COLLATERAL_MINT (a devnet test mint) is refused in production");
  }
  const internalKey = opt(env.INTERNAL_KEY);
  if (!internalKey) throw new Error("INTERNAL_KEY is required");
  if (production && (internalKey === DEV_INTERNAL_KEY || internalKey.length < 32)) {
    throw new Error("INTERNAL_KEY must be a random secret of at least 32 characters in production (the dev default is refused)");
  }
  const databaseUrl = opt(env.DATABASE_URL);
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const appId = opt(env.PRIVY_APP_ID);
  const appSecret = opt(env.PRIVY_APP_SECRET);
  const authKey = opt(env.PRIVY_AUTHORIZATION_PRIVATE_KEY);
  const pmAmmCluster = opt(env.PM_AMM_CLUSTER) === "mainnet" || opt(env.PM_AMM_CLUSTER) === "mainnet-beta" ? "mainnet" : "devnet";
  return {
    env: envName,
    production,
    port: Number(opt(env.EXECUTOR_PORT) ?? 8790),
    internalKey,
    databaseUrl,
    redisUrl: opt(env.REDIS_URL),
    routerUrl: opt(env.ROUTER_URL),
    solanaRpcUrl: opt(env.SOLANA_RPC_URL) ?? "https://api.mainnet-beta.solana.com",
    solanaDevnetRpcUrl: opt(env.SOLANA_DEVNET_RPC_URL) ?? "https://api.devnet.solana.com",
    pmAmmCluster,
    privy: appId && appSecret && authKey ? { appId, appSecret, authorizationPrivateKey: authKey } : undefined,
    oneTapRealMoney: envFlag(env.ONE_TAP_REAL_MONEY),
    creatorPayouts: opt(env.CREATOR_PAYOUTS) === undefined ? pmAmmCluster === "mainnet" : envFlag(env.CREATOR_PAYOUTS),
    devSignerKeypairPath: opt(env.FOREFI_DEV_SIGNER_KEYPAIR),
    jupiterApiKey: opt(env.JUP_API_KEY) ?? opt(env.JUPITER_API_KEY),
    defaultSlippageBps: Number(opt(env.DEFAULT_SLIPPAGE_BPS) ?? 200),
    forefiFeeBps: 0,
    defaultPerTradeMicros: 250_000_000n,
    defaultPerDayMicros: 1_000_000_000n,
    timing: DEFAULT_TIMING,
  };
}
