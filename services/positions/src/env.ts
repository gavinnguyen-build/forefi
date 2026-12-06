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

export interface PositionsConfig {
  databaseUrl: string;
  port: number;
  /** Shared secret Helius sends back in the `Authorization` header. Unset → the webhook answers 503. */
  webhookSecret?: string;
  /** Periodic reconciliation. */
  intervalSeconds: number;
  /** "Recent activity" window for the periodic pass. */
  activityHours: number;
  maxWalletsPerPass: number;
  /** Positions/orders touched more recently than this are left alone (fills still settling). */
  graceSeconds: number;
  /** Pause between wallets, to stay inside venue rate limits. */
  throttleMs: number;
  /** Wait after a webhook before reading the venue (its API lags the chain). */
  webhookDelayMs: number;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): PositionsConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  return {
    databaseUrl,
    port: int(env.POSITIONS_PORT, 8792),
    webhookSecret: env.HELIUS_WEBHOOK_SECRET || undefined,
    intervalSeconds: int(env.POSITIONS_INTERVAL_SECONDS, 300),
    activityHours: int(env.POSITIONS_ACTIVITY_HOURS, 24),
    maxWalletsPerPass: int(env.POSITIONS_MAX_WALLETS, 50),
    graceSeconds: int(env.POSITIONS_GRACE_SECONDS, 120),
    throttleMs: int(env.POSITIONS_THROTTLE_MS, 2500),
    webhookDelayMs: int(env.POSITIONS_WEBHOOK_DELAY_MS, 5000),
  };
}
