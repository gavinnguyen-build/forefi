/** @forefi/executor — the only service that builds, signs and sends transactions. */
import { loadAdapters } from "./adapters.js";
import { createServices } from "./app.js";
import { dollarTokensOf } from "./balance.js";
import { type Chains, lookupResolver, RpcChain } from "./chain.js";
import { configFromEnv, loadEnvFile } from "./config.js";
import { createPool } from "./db.js";
import { startWorker } from "./orders.js";
import { connectRedis, MemoryBus, RedisBus } from "./realtime.js";
import { RouterClient } from "./router-client.js";
import { createApp } from "./server.js";
import { createDevSigner } from "./signer/dev.js";
import { createPrivySigning, PrivySigner } from "./signer/privy.js";
import type { Signer } from "./signer/types.js";
import { SignerSet } from "./signer/types.js";
import { JupiterSwap } from "./sweep.js";

async function main(): Promise<void> {
  loadEnvFile();
  const config = configFromEnv();
  const pool = createPool(config.databaseUrl);

  const chains: Chains = { mainnet: new RpcChain("mainnet", config.solanaRpcUrl) };
  if (config.pmAmmCluster === "devnet") chains.devnet = new RpcChain("devnet", config.solanaDevnetRpcUrl);
  const lookup = lookupResolver(chains);

  const { adapters, error: adapterError } = await loadAdapters();
  if (adapterError) console.warn(`[executor] venue adapters failed to load — trading routes will answer "unavailable": ${adapterError}`);

  const signers: Signer[] = [];
  const dev = createDevSigner(pool, lookup, config);
  if (dev) {
    signers.push(dev);
    console.warn(`[executor] DEV signer enabled for wallet ${dev.publicKey} (never in production)`);
  }
  if (config.privy) signers.push(new PrivySigner(pool, createPrivySigning(config.privy), lookup));
  const signerSet = new SignerSet(signers, { db: pool, lookup, dollarTokens: dollarTokensOf(adapters) });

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
      return {
        ok: db,
        service: "executor",
        env: config.env,
        db,
        redis: redisOk,
        router: routerOk ? "up" : "local-fallback",
        adapters: Object.keys(adapters),
        signers: signerSet.names,
        pmAmmCluster: config.pmAmmCluster,
      };
    },
  });

  const worker = startWorker(services.machine, config.timing.tickMs, [() => services.withdraw.reconcile()]);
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
