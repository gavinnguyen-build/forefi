/** @forefi/executor — the only service that builds, signs and sends transactions. */
import { loadAdapters } from "./adapters.js";
import { createServices } from "./app.js";
import { dollarTokensOf } from "./balance.js";
import { type Chains, lookupResolver, RpcChain } from "./chain.js";
import { configFromEnv, loadEnvFile } from "./config.js";
import { demoConfigFromEnv } from "./demo.js";
import { createPool } from "./db.js";
import { startWorker } from "./orders.js";
import { connectRedis, MemoryBus, RedisBus } from "./realtime.js";
import { RouterClient } from "./router-client.js";
import { createApp } from "./server.js";
import { AuthoritySigner, loadAuthorityKeypair } from "./signer/authority.js";
import { backendSigners } from "./signer/select.js";
import { SignerSet } from "./signer/types.js";
import { JupiterSwap } from "./sweep.js";

async function main(): Promise<void> {
  loadEnvFile();
  const config = configFromEnv();
  // Throws (process exits) when DEMO_MODE is set in production.
  const demo = demoConfigFromEnv(process.env, config.production);
  if (demo) console.warn(`[executor] DEMO MODE: demo markets and the demo user "${demo.userHandle}"'s Polymarket/Forecast paper trades fill in the DB at the live quote (no transactions); balance = paper ledger + devnet test USDC. Never in production.`);
  const pool = createPool(config.databaseUrl);

  const chains: Chains = { mainnet: new RpcChain("mainnet", config.solanaRpcUrl) };
  if (config.pmAmmCluster === "devnet") chains.devnet = new RpcChain("devnet", config.solanaDevnetRpcUrl);
  const lookup = lookupResolver(chains);

  const { adapters, error: adapterError } = await loadAdapters();
  if (adapterError) console.warn(`[executor] venue adapters failed to load — trading routes will answer "unavailable": ${adapterError}`);

  const { signers, notes } = backendSigners(config, pool, lookup);
  for (const n of notes) console.warn(`[executor] ${n}`);
  const signerSet = new SignerSet(signers, { db: pool, lookup, dollarTokens: dollarTokensOf(adapters) });

  // Forefi's pm-AMM market authority (docs/DECISIONS.md D1). Read once, then removed from the
  // environment so nothing later (child processes, error dumps) can see it. Never logged.
  let authority: AuthoritySigner | null = null;
  if (process.env.PM_AMM_RESOLVER_KEY?.trim()) {
    authority = new AuthoritySigner(loadAuthorityKeypair(process.env.PM_AMM_RESOLVER_KEY));
    delete process.env.PM_AMM_RESOLVER_KEY;
    console.log(`[executor] pm-AMM market authority ${authority.publicKey} (${config.pmAmmCluster})`);
  } else {
    console.warn("[executor] PM_AMM_RESOLVER_KEY not set: new crew markets use the creator as authority (no keeper resolution)");
  }

  const redis = config.redisUrl ? connectRedis(config.redisUrl) : null;
  const bus = redis ? new RedisBus(redis) : new MemoryBus();
  const router = new RouterClient(config.routerUrl);

  const services = createServices({
    pool,
    adapters,
    signers: signerSet,
    chains,
    picker: router,
    publisher: bus,
    cache: bus,
    swap: new JupiterSwap(config.jupiterApiKey),
    pmAmmCluster: config.pmAmmCluster,
    defaultSlippageBps: config.defaultSlippageBps,
    forefiFeeBps: config.forefiFeeBps,
    defaultPerTradeMicros: config.defaultPerTradeMicros,
    defaultPerDayMicros: config.defaultPerDayMicros,
    timing: config.timing,
    authority,
    creatorPayouts: config.creatorPayouts,
    demo,
  });

  const app = createApp({
    internalKey: config.internalKey,
    ...services,
    health: async () => {
      const [db, redisOk, routerOk] = await Promise.all([
        pool.query("select 1").then(
          () => true,
          () => false,
        ),
        bus instanceof RedisBus ? bus.ping() : Promise.resolve(false),
        router.health(),
      ]);
      // The worker ticks every few hundred ms; a pass older than a minute means it is stuck.
      const last = worker.lastLoopAt();
      const loopFresh = last === null ? process.uptime() < 60 : Date.now() - last.getTime() < 60_000;
      return {
        ok: db && loopFresh,
        service: "executor",
        lastLoopAt: last?.toISOString() ?? null,
        env: config.env,
        db,
        redis: redisOk,
        router: routerOk ? "up" : "local-fallback",
        adapters: Object.keys(adapters),
        signers: signerSet.names,
        oneTapRealMoney: config.oneTapRealMoney,
        pmAmmCluster: config.pmAmmCluster,
        pmAmmAuthority: authority?.publicKey ?? null,
        creatorPayouts: config.creatorPayouts,
        demoMode: !!demo,
      };
    },
  });

  const worker = startWorker(services.machine, config.timing.tickMs, [() => services.withdraw.reconcile(), () => services.creatorPayouts.reconcile()]);
  app.listen(config.port, () => console.log(`[executor] listening on :${config.port} (adapters: ${Object.keys(adapters).join(", ") || "none"}; signers: ${signerSet.names.join(", ") || "none — device signing only"})`));

  const shutdown = async () => {
    app.close();
    await worker.stop();
    router.close();
    redis?.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[executor] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
