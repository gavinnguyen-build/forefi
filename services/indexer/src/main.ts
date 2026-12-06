import type { VenueAdapter, VenueId } from "@forefi/shared-types";
import { Redis } from "ioredis";
import { loadAdapters } from "./adapters.js";
import { createPool } from "./db.js";
import { loadRootEnv, readConfig } from "./env.js";
import { createLogger, errMsg } from "./log.js";
import { createLiteLlm, Matcher } from "./matcher.js";
import type { Publisher } from "./prices.js";
import { syncVenue } from "./sync.js";
import { createTracked, every, runVenueWorker } from "./worker.js";

/**
 * tsx src/main.ts [--once] [--tracked] [--venue=jupiter] [--duration=120] [--budget=60]
 *   --once      one full sync per venue, then exit
 *   --tracked   one tracked-wallet pass per venue (no market sync), then exit; --budget = seconds
 *   --venue     only this venue
 *   --duration  stop after N seconds
 */
async function main(): Promise<void> {
  loadRootEnv();
  const log = createLogger("indexer");
  const cfg = readConfig();
  const args = new Map(process.argv.slice(2).map((a) => {
    const [k = "", v = "true"] = a.replace(/^--/, "").split("=");
    return [k, v] as const;
  }));

  const db = createPool(cfg.databaseUrl);
  const redis = cfg.redisUrl && !args.has("once") && !args.has("tracked") ? new Redis(cfg.redisUrl, { maxRetriesPerRequest: 2 }) : null;
  redis?.on("error", (e: Error) => log.warn("redis error", { error: e.message }));
  const pub: Publisher | null = redis;

  const all = await loadAdapters();
  const enabled = await db.query<{ id: string }>("select id from venues where enabled");
  const on = new Set(enabled.rows.map((r) => r.id));
  const only = args.get("venue");
  const adapters = (Object.entries(all) as [VenueId, VenueAdapter][])
    .filter(([id, a]) => a && on.has(id) && (!only || only === id))
    .map(([, a]) => a);
  log.info("indexer starting", { venues: adapters.map((a) => a.id), fullSyncMinutes: cfg.fullSyncMinutes });

  const stop = new AbortController();
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());
  const duration = Number(args.get("duration") ?? 0);
  if (duration > 0) setTimeout(() => stop.abort(), duration * 1000).unref();

  try {
    if (args.has("tracked")) {
      const budgetMs = Number(args.get("budget") ?? cfg.trackedBudgetSeconds) * 1000;
      for (const a of adapters) {
        const tracked = createTracked(db, a, cfg, log);
        if (tracked.supported && cfg.trackedMaxWallets > 0) await tracked.pass({ budgetMs });
      }
    } else if (args.has("once")) {
      for (const a of adapters) {
        await syncVenue(db, a, { signal: stop.signal, log, recheckLimit: cfg.recheckLimit, pricePointMinMs: cfg.pricePointMinutes * 60_000 });
      }
    } else {
      const llm = createLiteLlm({ url: cfg.litellmUrl, key: cfg.litellmKey, model: cfg.litellmModel });
      if (!llm) log.info("LITELLM_URL not set: matcher is off, no markets will be grouped");
      const matcher = new Matcher(db, llm, { log });
      await Promise.all([
        ...adapters.map((a) => runVenueWorker(db, pub, a, cfg, stop.signal, log)),
        ...(llm ? [every("matcher", cfg.matcherMinutes * 60_000, stop.signal, log, () => matcher.run())] : []),
      ]);
    }
  } finally {
    redis?.disconnect();
    await db.end();
  }
}

main().catch((e) => {
  createLogger("indexer").error("fatal", { error: errMsg(e) });
  process.exit(1);
});
