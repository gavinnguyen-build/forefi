import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Loads the repo-root `.env` (never committed). Variables already set win. */
export function loadRootEnv(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const file = resolve(root, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

function int(v: string | undefined, dflt: number): number {
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

export interface KeepersConfig {
  databaseUrl: string;
  redisUrl?: string;
  executorUrl: string;
  internalKey: string;
  redeemSeconds: number;
  sweepSeconds: number;
  accrueSeconds: number;
  /** A market is cranked at most this often. */
  accrueIntervalMinutes: number;
  resolverSeconds: number;
  alertsSeconds: number;
  /** Path to a solana-keygen JSON of a keeper-owned wallet that only pays fees. */
  keeperKeypairPath?: string;
  solanaRpcUrl?: string;
  solanaDevnetRpcUrl?: string;
  /** Pyth Hermes (docs/venues/pyth.md). The key is required by Hermes since 2026-08-26; never logged. */
  pythHermesUrl?: string;
  pythApiKey?: string;
  /** After resultBy (else close), how long before an unsettled crew market is cancelled. */
  crewGraceHours: number;
  creatorFeesSeconds: number;
  /** Underlying-price samples for crew price markets (oracle-points.ts). */
  oraclePointsSeconds: number;
  /** Data sources of D6 crew markets (docs/venues/{weather,fred,sports}.md). Keys are never logged. */
  openMeteoArchiveUrl?: string;
  openMeteoApiKey?: string;
  fredApiUrl?: string;
  fredApiKey?: string;
  sportsApiKey?: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): KeepersConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  return {
    databaseUrl,
    redisUrl: env.REDIS_URL || undefined,
    executorUrl: env.EXECUTOR_URL || "http://localhost:8790",
    internalKey: env.INTERNAL_KEY || "",
    redeemSeconds: int(env.KEEPER_REDEEM_SECONDS, 30),
    sweepSeconds: int(env.KEEPER_SWEEP_SECONDS, 60),
    accrueSeconds: int(env.KEEPER_ACCRUE_SECONDS, 300),
    accrueIntervalMinutes: int(env.KEEPER_ACCRUE_INTERVAL_MINUTES, 60),
    resolverSeconds: int(env.KEEPER_RESOLVER_SECONDS, 60),
    alertsSeconds: int(env.KEEPER_ALERTS_SECONDS, 120),
    keeperKeypairPath: env.KEEPER_KEYPAIR || undefined,
    solanaRpcUrl: env.SOLANA_RPC_URL || undefined,
    solanaDevnetRpcUrl: env.SOLANA_DEVNET_RPC_URL || undefined,
    pythHermesUrl: env.PYTH_HERMES_URL || undefined,
    pythApiKey: env.PYTH_API_KEY || undefined,
    crewGraceHours: int(env.CREW_RESULT_GRACE_HOURS, 24),
    creatorFeesSeconds: int(env.KEEPER_CREATOR_FEES_SECONDS, 300),
    oraclePointsSeconds: int(env.KEEPER_ORACLE_POINTS_SECONDS, 30),
    openMeteoArchiveUrl: env.OPEN_METEO_ARCHIVE_URL || undefined,
    openMeteoApiKey: env.OPEN_METEO_API_KEY || undefined,
    fredApiUrl: env.FRED_API_URL || undefined,
    fredApiKey: env.FRED_API_KEY || undefined,
    sportsApiKey: env.SPORTS_API_KEY || undefined,
  };
}
