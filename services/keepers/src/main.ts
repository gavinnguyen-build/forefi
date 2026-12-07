import { Redis } from "ioredis";
import { isPmAmm, loadFeePayer, runAccrue, type FeePayer } from "./accrue.js";
import { loadAdapters } from "./adapters.js";
import { notifyClosingSoon, notifyPriceMoves } from "./alerts.js";
import { syncCreatorFees } from "./creator-fees.js";
import { createHermes } from "./pyth.js";
import { createOnchainPyth } from "./pyth-onchain.js";
import { createFred } from "./data/fred.js";
import { createApiSports } from "./data/sports.js";
import { createOpenMeteo } from "./data/weather.js";
import { createPool } from "./db.js";
import { demoSettings, resolveDemoDue } from "./demo.js";
import { loadRootEnv, readConfig } from "./env.js";
import { Backoff, createExecutorClient } from "./executor.js";
import { beat, startHealthServer } from "./health.js";
import { createLogger, errMsg, type Logger } from "./log.js";
import { runRedeemKeeper } from "./redeem.js";
import { sampleOraclePoints } from "./oracle-points.js";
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
    beat(name);
    await sleep(Math.max(1, seconds) * 1000, signal);
  }
}

async function main(): Promise<void> {
  loadRootEnv();
  const log = createLogger("keepers");
  const cfg = readConfig();
  // Throws (process exits) when DEMO_MODE is set in production.
  const demo = demoSettings();
  if (demo) log.warn("DEMO MODE: demo crew markets settle in the DB on an accelerated clock (no transactions). Never in production.", { timeScale: demo.timeScale });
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
  // Hermes needs a key; without one, read Pyth's price feed accounts on the pm-AMM cluster (docs/venues/pyth.md).
  const pmAmmDevnet = (process.env.PM_AMM_CLUSTER ?? "").trim() !== "mainnet" && (process.env.PM_AMM_CLUSTER ?? "").trim() !== "mainnet-beta";
  const onchainRpc = (pmAmmDevnet ? cfg.solanaDevnetRpcUrl : cfg.solanaRpcUrl) ?? (pmAmmDevnet ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
  const prices = cfg.pythApiKey ? createHermes({ url: cfg.pythHermesUrl, apiKey: cfg.pythApiKey }) : createOnchainPyth({ rpcUrl: onchainRpc });
  if (!cfg.pythApiKey) log.warn("PYTH_API_KEY is not set: price-feed crew markets settle from Pyth's on-chain price feed accounts", { cluster: pmAmmDevnet ? "devnet" : "mainnet" });
  const graceMs = cfg.crewGraceHours * 3_600_000;
  const weather = createOpenMeteo({ url: cfg.openMeteoArchiveUrl, apiKey: cfg.openMeteoApiKey });
  if (!cfg.openMeteoApiKey) log.warn("OPEN_METEO_API_KEY is not set: using Open-Meteo's free host, which is for non-commercial use only");
  const econ = createFred({ url: cfg.fredApiUrl, apiKey: cfg.fredApiKey });
  if (!cfg.fredApiKey) log.warn("FRED_API_KEY is not set: economy crew markets will wait and then expire (NO)");
  const sports = createApiSports({ apiKey: cfg.sportsApiKey });
  if (!cfg.sportsApiKey) log.warn("SPORTS_API_KEY is not set: sports crew markets will wait and then expire (NO / cancel)");
  const loops: Promise<void>[] = [
    loop("redeem", cfg.redeemSeconds, stop.signal, log, () => runRedeemKeeper({ db, executor, pub: redis, log, backoff: redeemBackoff })),
    loop("sweep", cfg.sweepSeconds, stop.signal, log, () => runSweeper({ db, executor, log, backoff: sweepBackoff })),
    loop("resolver", cfg.resolverSeconds, stop.signal, log, () => runResolver({ db, executor, pub: redis, log, backoff: resolveBackoff, prices, graceMs, weather, econ, sports })),
    loop("oraclePoints", cfg.oraclePointsSeconds, stop.signal, log, async () => {
      const r = await sampleOraclePoints({ db, prices });
      return { stored: r.stored, pruned: r.pruned };
    }),
    loop("alerts", cfg.alertsSeconds, stop.signal, log, async () => {
      const closing = await notifyClosingSoon({ db, pub: redis });
      const moves = await notifyPriceMoves({ db, pub: redis });
      return { closing: closing.notified, priceMoves: moves.notified };
    }),
  ];
  if (demo) {
    const startedAt = new Date();
    loops.push(loop("demo", Math.min(cfg.resolverSeconds, 5), stop.signal, log, () => resolveDemoDue({ db, settings: demo, startedAt })));
  }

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
    loops.push(loop("creatorFees", cfg.creatorFeesSeconds, stop.signal, log, () => syncCreatorFees({ db, adapter, log })));
    loops.push(
      loop("accrue", cfg.accrueSeconds, stop.signal, log, () =>
        runAccrue({ db, adapter, payer, log, intervalMs: cfg.accrueIntervalMinutes * 60_000 }),
      ),
    );
  }

  // Container healthcheck (docs/DEPLOY.md): DB, Redis, last loop pass (the fastest loops run every few seconds).
  startHealthServer({ service: "keepers", port: Number(process.env.KEEPERS_HEALTH_PORT ?? 8794), db, redis, staleMs: 10 * 60_000 });
  log.info("keepers running", { loops: loops.length, executor: cfg.executorUrl });
  await Promise.all(loops);
  redis?.disconnect();
  await db.end();
}

main().catch((e) => {
  createLogger("keepers").error("fatal", { error: errMsg(e) });
  process.exit(1);
});
