import { type Adapters, loadAdapters } from "./adapters.js";
import { createPool } from "./db.js";
import { loadRootEnv, readConfig } from "./env.js";
import { createLogger, errMsg } from "./log.js";
import { reconcileWallet, walletsWithRecentActivity } from "./reconcile.js";
import { createPositionsServer, ReconcileQueue } from "./server.js";

async function main(): Promise<void> {
  loadRootEnv();
  const log = createLogger("positions");
  const cfg = readConfig();
  const db = createPool(cfg.databaseUrl);

  const all = await loadAdapters();
  const enabled = new Set((await db.query<{ id: string }>("select id from venues where enabled")).rows.map((r) => r.id));
  const adapters: Adapters = Object.fromEntries(Object.entries(all).filter(([id, a]) => a && enabled.has(id)));

  const graceMs = cfg.graceSeconds * 1000;
  const queue = new ReconcileQueue(db, adapters, { delayMs: cfg.webhookDelayMs, throttleMs: cfg.throttleMs, graceMs, log });
  const server = createPositionsServer({ db, queue, secret: cfg.webhookSecret, log });
  server.listen(cfg.port, () => log.info("positions listening", { port: cfg.port, venues: Object.keys(adapters), webhook: Boolean(cfg.webhookSecret) }));
  if (!cfg.webhookSecret) log.warn("HELIUS_WEBHOOK_SECRET is not set: POST /webhook/helius answers 503");

  let stopped = false;
  const stop = (): void => {
    stopped = true;
    server.close();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  while (!stopped) {
    try {
      const wallets = await walletsWithRecentActivity(db, new Date(), cfg.activityHours * 3_600_000, cfg.maxWalletsPerPass);
      let repairs = 0;
      for (const w of wallets) {
        if (stopped) break;
        repairs += (await reconcileWallet(db, adapters, w, { graceMs, log })).length;
        await pause(cfg.throttleMs);
      }
      log.info("reconcile pass", { wallets: wallets.length, repairs });
    } catch (e) {
      log.error("reconcile pass failed", { error: errMsg(e) });
    }
    for (let i = 0; i < cfg.intervalSeconds && !stopped; i++) await pause(1000);
  }
  await db.end();
}

main().catch((e) => {
  createLogger("positions").error("fatal", { error: errMsg(e) });
  process.exit(1);
});
