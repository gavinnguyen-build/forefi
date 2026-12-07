/**
 * pnpm demo:run — start the whole stack in demo mode (scripts/demo).
 *
 *   pnpm demo:run                 start everything; refuses if a port is busy
 *   pnpm demo:run --replace       first stop this repo's processes that hold the demo ports
 *   pnpm demo:run --no-web        everything except Expo web
 *   DEMO_TIME_SCALE=120 pnpm demo:run
 *
 * Every child gets DEMO_MODE=1, DEMO_TIME_SCALE (default 60), WORLD_MODE=mock and FOREFI_DEV_AUTH=1.
 * Expo web gets EXPO_PUBLIC_PRIVY_APP_ID="" so the app uses the dev sign-in as the demo user (the Privy
 * code path is untouched; a normal `pnpm dev:mobile` still uses Privy).
 *
 * In this mode (development only): crew markets (pm-AMM) are real on devnet; Polymarket/Forecast trades of
 * the demo user are paper trades at the real live quote; World runs on the local mock; deposits,
 * withdrawals and 1-tap are simulated. Everything simulated is labelled Demo.
 * Executor, API and keepers refuse to start with DEMO_MODE in production, and so does this script.
 * Ctrl-C stops everything it started.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fail, httpOk, loadRootEnv, refuseProduction, ROOT, sleep } from "./lib.js";

loadRootEnv();
refuseProduction();
const args = new Set(process.argv.slice(2));
const scale = process.env.DEMO_TIME_SCALE?.trim() || "60";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  DEMO_MODE: "1",
  DEMO_TIME_SCALE: scale,
  WORLD_MODE: "mock",
  FOREFI_DEV_AUTH: "1",
  // The app's dev sign-in button logs in as the demo user (apps/mobile/src/lib/auth/dev.tsx).
  EXPO_PUBLIC_DEV_HANDLE: process.env.DEMO_USER_HANDLE?.trim() || "tun",
  // Defined-but-empty wins over apps/mobile/.env (Expo never overrides a set variable): dev sign-in.
  EXPO_PUBLIC_PRIVY_APP_ID: "",
  FORCE_COLOR: "1",
};

interface Svc {
  name: string;
  port: number;
  cmd: string;
  args: string[];
  cwd?: string;
  /** Answers once the service is up (any HTTP status below 500, or just the port for gRPC). */
  health?: string;
  optional?: boolean;
  env?: Record<string, string>;
  restarts?: number;
}

const routerBin = ["release", "debug"].map((p) => resolve(ROOT, `services/router/target/${p}/forefi-router`)).find((p) => existsSync(p));
const services: Svc[] = [
  routerBin
    ? { name: "router", port: 8791, cmd: routerBin, args: [], cwd: resolve(ROOT, "services/router") }
    : { name: "router", port: 8791, cmd: "cargo", args: ["run", "--release", "--quiet"], cwd: resolve(ROOT, "services/router") },
  { name: "world-mock", port: 8797, cmd: "pnpm", args: ["--filter", "@forefi/world-mock", "start"], health: "http://localhost:8797/", optional: true },
  { name: "executor", port: 8790, cmd: "pnpm", args: ["--filter", "@forefi/executor", "start"], health: "http://localhost:8790/internal/health" },
  { name: "api", port: 8787, cmd: "uv", args: ["run", "uvicorn", "forefi_api.main:app", "--port", "8787"], cwd: resolve(ROOT, "apps/api"), health: "http://localhost:8787/health" },
  // Own health port, so a developer's `pnpm dev:indexer` (:8793) doesn't stop the demo indexer.
  { name: "indexer", port: 8796, cmd: "pnpm", args: ["--filter", "@forefi/indexer", "start"], env: { INDEXER_HEALTH_PORT: "8796" } },
  { name: "keepers", port: 8794, cmd: "pnpm", args: ["--filter", "@forefi/keepers", "start"] },
  { name: "positions", port: 8792, cmd: "pnpm", args: ["--filter", "@forefi/positions", "start"] },
  ...(args.has("--no-web") ? [] : [{ name: "web", port: 8095, cmd: "pnpm", args: ["--filter", "@forefi/mobile", "exec", "expo", "start", "--web", "--port", "8095", "--clear"], health: "http://localhost:8095/" }]),
];
if (!existsSync(resolve(ROOT, "services/world-mock/package.json"))) {
  console.log("World mock (services/world-mock) is not there yet: World markets are skipped.");
  services.splice(services.findIndex((s) => s.name === "world-mock"), 1);
}

/** PIDs listening on a TCP port (macOS/Linux lsof). */
function listeners(port: number): number[] {
  try {
    return execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

async function freePorts(): Promise<void> {
  const busy = services.flatMap((s) => listeners(s.port).map((pid) => ({ s, pid, cmd: commandOf(pid) })));
  if (busy.length === 0) return;
  if (!args.has("--replace")) {
    for (const b of busy) console.error(`  :${b.s.port} (${b.s.name}) is taken by pid ${b.pid}: ${b.cmd.slice(0, 120)}`);
    fail("ports are busy. Stop those processes, or run `pnpm demo:run --replace` to stop this repo's own processes first.");
  }
  for (const b of busy) {
    // Only this repo's processes (path in the command line) or the router binary; never anything else.
    if (!b.cmd.includes(ROOT) && !b.cmd.includes("forefi-router") && !b.cmd.includes("forefi_api.main")) fail(`:${b.s.port} is held by a process outside this repo (pid ${b.pid}); stop it yourself`);
    console.log(`  stopping pid ${b.pid} on :${b.s.port} (${b.s.name})`);
    try {
      process.kill(b.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 20 && services.some((s) => listeners(s.port).length > 0); i++) await sleep(500);
}

const children: { name: string; child: ChildProcess }[] = [];
let stopping = false;

function start(s: Svc): void {
  const child = spawn(s.cmd, s.args, { cwd: s.cwd ?? ROOT, env: { ...env, ...s.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const tag = `[${s.name}]`.padEnd(13);
  const pipe = (stream: NodeJS.ReadableStream | null) => {
    let buf = "";
    stream?.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) console.log(`${tag} ${l}`);
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);
  child.on("exit", (code) => {
    if (stopping) return;
    const i = children.findIndex((c) => c.child === child);
    if (i >= 0) children.splice(i, 1);
    // Restart crashed services (e.g. after `pnpm demo:seed` dropped their DB connections), unless the port is
    // held by someone else (then starting again would only fail again).
    const restarts = (s.restarts = (s.restarts ?? 0) + 1);
    if (restarts <= 5 && listeners(s.port).length === 0) {
      console.log(`${tag} exited (${code}); restarting (${restarts}/5)`);
      setTimeout(() => !stopping && start(s), 2_000);
    } else console.log(`${tag} exited (${code})${s.optional ? "" : " — the demo may not work without it"}`);
  });
  children.push({ name: s.name, child });
}

function stopAll(): void {
  if (stopping) return;
  stopping = true;
  console.log("\nstopping the demo stack …");
  for (const { child } of children) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM"); // the whole process group (pnpm → tsx → node)
    } catch {
      /* gone */
    }
  }
  setTimeout(() => process.exit(0), 1_500);
}

async function main(): Promise<void> {
  console.log(`Forefi demo stack — DEMO_MODE=1, DEMO_TIME_SCALE=${scale}, WORLD_MODE=mock (development only)`);
  await freePorts();
  process.on("SIGINT", stopAll);
  process.on("SIGTERM", stopAll);
  for (const s of services) start(s);
  // Wait for the HTTP services, then print where to go.
  const waitFor = services.filter((s) => s.health);
  for (let i = 0; i < 180; i++) {
    const up = await Promise.all(waitFor.map((s) => httpOk(s.health!)));
    if (up.every(Boolean)) break;
    await sleep(1_000);
  }
  const status = await Promise.all(waitFor.map(async (s) => `${s.name} ${(await httpOk(s.health!)) ? "up" : "not answering"}`));
  console.log(`\n✓ demo stack: ${status.join(" · ")}`);
  console.log("  App: http://localhost:8095  — sign in as Tun (dev handle \"tun\"). Script: scripts/demo. Record: pnpm demo:record");
}

main().catch((e) => {
  console.error(`demo run failed: ${e instanceof Error ? e.message : String(e)}`);
  stopAll();
});
