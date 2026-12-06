import type { VenueAdapter } from "@forefi/shared-types";
import type { Db } from "./db.js";
import type { IndexerConfig } from "./env.js";
import { errMsg, type Logger } from "./log.js";
import { type Publisher, runPriceLoop } from "./prices.js";
import { syncVenue } from "./sync.js";
import { TrackedWallets } from "./tracked.js";

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      res();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Repeats `fn` every `periodMs` (measured start to start) until aborted; a failure never kills the loop. */
export async function every(name: string, periodMs: number, signal: AbortSignal, log: Logger, fn: () => Promise<unknown>): Promise<void> {
  while (!signal.aborted) {
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      log.error(`${name} failed`, { error: errMsg(e) });
    }
    await sleep(Math.max(1000, periodMs - (Date.now() - t0)), signal);
  }
}

export function createTracked(db: Db, adapter: VenueAdapter, cfg: IndexerConfig, log: Logger): TrackedWallets {
  const leaderboard = typeof adapter.listTopWallets === "function";
  return new TrackedWallets(db, adapter, {
    maxWallets: cfg.trackedMaxWallets,
    minVolumeMicros: cfg.trackedMinVolumeMicros,
    walletsPerCycle: leaderboard ? cfg.trackedWalletsPerPass : cfg.trackedWalletsPerCycle,
    throttleMs: cfg.trackedThrottleMs,
    postsPerWallet: cfg.trackedPostsPerWallet,
    lookbackMs: cfg.trackedLookbackDays * 86_400_000,
    leaderboardRefreshMs: cfg.trackedLeaderboardMinutes * 60_000,
    log,
  });
}

/**
 * One worker per venue: full sync loop, fast price loop, tracked wallets.
 * Leaderboard adapters do their tracked-wallet pass inside the sync loop, right
 * after a market sync and inside a time budget, so it can never starve the sync
 * of the shared rate limit. Adapters with only a trade feed keep a small
 * polling loop (the feed holds just the latest fills).
 */
export function runVenueWorker(db: Db, pub: Publisher | null, adapter: VenueAdapter, cfg: IndexerConfig, signal: AbortSignal, log: Logger): Promise<void> {
  const loops: Promise<void>[] = [];
  const pricePointMinMs = cfg.pricePointMinutes * 60_000;

  const tracked = createTracked(db, adapter, cfg, log);
  const trackedOn = tracked.supported && cfg.trackedMaxWallets > 0;

  loops.push(
    every(`sync:${adapter.id}`, cfg.fullSyncMinutes * 60_000, signal, log, async () => {
      await syncVenue(db, adapter, { signal, log, recheckLimit: cfg.recheckLimit, pricePointMinMs });
      if (trackedOn && tracked.usesLeaderboard && !signal.aborted) {
        try {
          await tracked.pass({ budgetMs: cfg.trackedBudgetSeconds * 1000 });
        } catch (e) {
          log.error(`tracked:${adapter.id} failed`, { error: errMsg(e) });
        }
      }
    }),
  );

  loops.push(
    // Let the first listing land before prices are streamed.
    sleep(5_000, signal).then(() =>
      runPriceLoop(db, pub, adapter, signal, {
        topN: cfg.priceTopN,
        setRefreshMs: cfg.priceSetRefreshSeconds * 1000,
        minPollMs: cfg.priceMinPollSeconds * 1000,
        pricePointMinMs,
        log,
      }),
    ),
  );

  if (trackedOn && !tracked.usesLeaderboard) {
    loops.push(every(`tracked:${adapter.id}`, cfg.trackedCycleSeconds * 1000, signal, log, () => tracked.cycle()));
  }
  return Promise.all(loops).then(() => undefined);
}
