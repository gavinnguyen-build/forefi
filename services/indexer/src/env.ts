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

export interface IndexerConfig {
  databaseUrl: string;
  redisUrl?: string;
  /** Full market sync period. */
  fullSyncMinutes: number;
  /** Markets with the highest 24h volume that get the fast price refresh. */
  priceTopN: number;
  /** How often the fast-refresh set is recomputed (the stream restarts). */
  priceSetRefreshSeconds: number;
  /** Lower bound between two stream starts when the adapter's stream ends by itself. */
  priceMinPollSeconds: number;
  /** A price point is written at most this often per market. */
  pricePointMinutes: number;
  /** Disappeared / closed-with-holders events re-read through getEvent per sync. */
  recheckLimit: number;
  trackedMaxWallets: number;
  /** Observed volume a wallet needs before it is promoted to "tracked". */
  trackedMinVolumeMicros: bigint;
  trackedCycleSeconds: number;
  /** Per-wallet refreshes in one cycle (trade-feed fallback loop). */
  trackedWalletsPerCycle: number;
  /** Per-wallet refreshes in one after-sync pass (leaderboard adapters). */
  trackedWalletsPerPass: number;
  /** Wall-clock budget of one after-sync tracked pass; the next market sync never waits longer. */
  trackedBudgetSeconds: number;
  /** Newest trades kept per wallet per pass. */
  trackedPostsPerWallet: number;
  /** First read of a wallet goes this far back. */
  trackedLookbackDays: number;
  /** Venue leaderboards are re-read at most this often. */
  trackedLeaderboardMinutes: number;
  /** Pause between two public-trade calls (Jupiter keyless = 0.5 RPS for the whole org). */
  trackedThrottleMs: number;
  matcherMinutes: number;
  /** Live short rounds (Jupiter Forecast) are re-listed this often. */
  roundsSeconds: number;
  /** Held rounds without a result re-read per rounds cycle (one request each). */
  roundsRecheckLimit: number;
  /** Hot (24h volume) and new listings are re-read this often, between full syncs. */
  lanesSeconds: number;
  /** Per-source coverage is written at most this often while a sync runs. */
  coverageSeconds: number;
  litellmUrl?: string;
  litellmKey?: string;
  litellmModel: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): IndexerConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  return {
    databaseUrl,
    redisUrl: env.REDIS_URL || undefined,
    fullSyncMinutes: int(env.INDEXER_FULL_SYNC_MINUTES, 10),
    priceTopN: int(env.INDEXER_PRICE_TOP_N, 50),
    priceSetRefreshSeconds: int(env.INDEXER_PRICE_SET_REFRESH_SECONDS, 120),
    priceMinPollSeconds: int(env.INDEXER_PRICE_MIN_POLL_SECONDS, 15),
    pricePointMinutes: int(env.INDEXER_PRICE_POINT_MINUTES, 5),
    recheckLimit: int(env.INDEXER_RECHECK_LIMIT, 20),
    trackedMaxWallets: int(env.TRACKED_WALLETS_MAX ?? env.INDEXER_TRACKED_MAX_WALLETS, 30),
    trackedMinVolumeMicros: BigInt(int(env.INDEXER_TRACKED_MIN_USD, 500)) * 1_000_000n,
    trackedCycleSeconds: int(env.INDEXER_TRACKED_CYCLE_SECONDS, 90),
    trackedWalletsPerCycle: int(env.INDEXER_TRACKED_WALLETS_PER_CYCLE, 5),
    trackedWalletsPerPass: int(env.INDEXER_TRACKED_WALLETS_PER_PASS, 10),
    trackedBudgetSeconds: int(env.INDEXER_TRACKED_BUDGET_SECONDS, 60),
    trackedPostsPerWallet: int(env.INDEXER_TRACKED_POSTS_PER_WALLET, 20),
    trackedLookbackDays: int(env.INDEXER_TRACKED_LOOKBACK_DAYS, 7),
    trackedLeaderboardMinutes: int(env.INDEXER_TRACKED_LEADERBOARD_MINUTES, 30),
    trackedThrottleMs: int(env.INDEXER_TRACKED_THROTTLE_MS, 2500),
    matcherMinutes: int(env.INDEXER_MATCHER_MINUTES, 15),
    roundsSeconds: int(env.INDEXER_ROUNDS_SECONDS, 15),
    roundsRecheckLimit: int(env.INDEXER_ROUNDS_RECHECK_LIMIT, 3),
    lanesSeconds: int(env.INDEXER_LANES_SECONDS, 60),
    coverageSeconds: int(env.INDEXER_COVERAGE_SECONDS, 30),
    litellmUrl: env.LITELLM_URL || undefined,
    litellmKey: env.LITELLM_KEY || undefined,
    litellmModel: env.LITELLM_MODEL || "forefi-matcher",
  };
}
