/**
 * pnpm --filter @forefi/world-mock start
 *
 * Env (names in .env.example):
 *   WORLD_MOCK_PORT            default 8797
 *   WORLD_MOCK_HOST            default 127.0.0.1
 *   WORLD_MOCK_SEED            default "forefi-demo"
 *   WORLD_MOCK_EPOCH           unix seconds where simulated = real time (default: start, rounded to the minute)
 *   WORLD_MOCK_START_BALANCE   demo dollars each new wallet starts with (default 1000)
 *   WORLD_MOCK_WS_MS           WebSocket push interval (default 2000)
 *   DEMO_TIME_SCALE            simulated seconds per real second (default 1)
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockServer } from "./server.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
if (existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const port = num(process.env.WORLD_MOCK_PORT, 8797);
const host = process.env.WORLD_MOCK_HOST || "127.0.0.1";

const { app, sim, clock } = createMockServer({
  seed: process.env.WORLD_MOCK_SEED || "forefi-demo",
  epoch: process.env.WORLD_MOCK_EPOCH ? num(process.env.WORLD_MOCK_EPOCH, 0) : undefined,
  scale: num(process.env.DEMO_TIME_SCALE, 1),
  startBalanceUsd: num(process.env.WORLD_MOCK_START_BALANCE, 1000),
  wsIntervalMs: num(process.env.WORLD_MOCK_WS_MS, 2000),
});

app.listen({ port, host }).then(
  () => {
    console.log(`[world-mock] DEMO data on http://${host}:${port} — seed=${sim.seed} epoch=${clock.epoch} scale=${clock.scale} events=${sim.events().length}`);
    console.log("[world-mock] simulated only: no chain, no wallets, no money; ids are mock-…");
  },
  (e: unknown) => {
    console.error("[world-mock] failed to start:", e instanceof Error ? e.message : e);
    process.exit(1);
  },
);

const stop = () => void app.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
