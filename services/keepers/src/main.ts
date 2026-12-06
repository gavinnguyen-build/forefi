import { Redis } from "ioredis";
import { isPmAmm, loadFeePayer, runAccrue, type FeePayer } from "./accrue.js";
import { loadAdapters } from "./adapters.js";
import { notifyClosingSoon, notifyPriceMoves } from "./alerts.js";
import { createPool } from "./db.js";
import { loadRootEnv, readConfig } from "./env.js";
import { Backoff, createExecutorClient } from "./executor.js";
import { createLogger, errMsg, type Logger } from "./log.js";
import { runRedeemKeeper } from "./redeem.js";
import { runResolver } from "./resolver.js";
import { runSweeper } from "./sweeper.js";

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

/** Independent loop: a failure is logged and the next tick runs anyway. */
async function loop(name: string, seconds: number, signal: AbortSignal, log: Logger, fn: () => Promise<Record<string, unknown>>): Promise<void> {
  while (!signal.aborted) {
    try {
      const r = await fn();
      if (Object.values(r).some((v) => typeof v === "number" && v > 0)) log.info(name, r);
    } catch (e) {
      log.error(`${name} failed`, { error: errMsg(e) });
    }
    await sleep(Math.max(1, seconds) * 1000, signal);
  }
}

async function main(): Promise<void> {
  loadRootEnv();
  const log = createLogger("keepers");
  const cfg = readConfig();
  const db = createPool(cfg.databaseUrl);
  const redis = cfg.redisUrl ? new Redis(cfg.redisUrl, { maxRetriesPerRequest: 2 }) : null;
  redis?.on("error", (e: Error) => log.warn("redis error", { error: e.message }));
  const executor = createExecutorClient({ url: cfg.executorUrl, internalKey: cfg.internalKey });

  const stop = new AbortController();
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());

  const redeemBackoff = new Backoff();
  const sweepBackoff = new Backoff();
  const resolveBackoff = new Backoff();
  const loops: Promise<void>[] = [
    loop("redeem", cfg.redeemSeconds, stop.signal, log, () => runRedeemKeeper({ db, executor, pub: redis, log, backoff: redeemBackoff })),
    loop("sweep", cfg.sweepSeconds, stop.signal, log, () => runSweeper({ db, executor, log, backoff: sweepBackoff })),
    loop("resolver", cfg.resolverSeconds, stop.signal, log, () => runResolver({ db, executor, pub: redis, log, backoff: resolveBackoff })),
    loop("alerts", cfg.alertsSeconds, stop.signal, log, async () => {
      const closing = await notifyClosingSoon({ db, pub: redis });
      const moves = await notifyPriceMoves({ db, pub: redis });
      return { closing: closing.notified, priceMoves: moves.notified };
    }),
  ];

  // pm-AMM accrue needs the adapter and a keeper-owned fee payer.
  let pmAmm: Awaited<ReturnType<typeof loadAdapters>>["pm_amm"];
  try {
    pmAmm = (await loadAdapters()).pm_amm;
  } catch (e) {
    log.warn("venue adapters unavailable: accrue keeper is off", { error: errMsg(e) });
  }
  if (isPmAmm(pmAmm)) {
    const adapter = pmAmm;
    let payer: FeePayer | null = null;
    const rpc = adapter.cluster === "devnet" ? cfg.solanaDevnetRpcUrl : cfg.solanaRpcUrl;
    if (cfg.keeperKeypairPath && rpc) {
      try {
        payer = await loadFeePayer(cfg.keeperKeypairPath, rpc);
        log.info("accrue keeper fee payer loaded", { payer: payer.publicKey, cluster: adapter.cluster });
      } catch (e) {
        log.error("could not load KEEPER_KEYPAIR: accrue keeper is off", { error: errMsg(e) });
      }
    }
    loops.push(
      loop("accrue", cfg.accrueSeconds, stop.signal, log, () =>
        runAccrue({ db, adapter, payer, log, intervalMs: cfg.accrueIntervalMinutes * 60_000 }),
      ),
    );
  }

  log.info("keepers running", { loops: loops.length, executor: cfg.executorUrl });
  await Promise.all(loops);
  redis?.disconnect();
  await db.end();
}

main().catch((e) => {
  createLogger("keepers").error("fatal", { error: errMsg(e) });
  process.exit(1);
});
