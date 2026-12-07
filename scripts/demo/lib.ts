/** Shared helpers for the demo scripts (docs/DEMO_SCRIPT.md). Development only. */
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const PG_CONTAINER = "forefi-postgres-1";
export const PG_PORT = 5442;

/** Repo-root `.env` (never committed); variables already set win. */
export function loadRootEnv(): void {
  const f = resolve(ROOT, ".env");
  if (existsSync(f)) process.loadEnvFile(f);
}

export function fail(msg: string): never {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  const e = (env.ENV ?? "").trim().toLowerCase();
  return e === "production" || e === "prod" || (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

/** Demo scripts never run against production: refuse on ENV/NODE_ENV=production. */
export function refuseProduction(env: NodeJS.ProcessEnv = process.env): void {
  if (isProduction(env)) fail("demo scripts are refused when ENV/NODE_ENV is production");
}

/**
 * The seed wipes the database it points at, so it only accepts the local docker dev DB:
 * host localhost/127.0.0.1/::1, port 5442, and the `forefi-postgres-1` container running.
 */
export function localDevDbUrl(raw: string | undefined): URL {
  if (!raw) fail("DATABASE_URL is not set (expected postgresql://forefi:forefi@localhost:5442/forefi)");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail("DATABASE_URL is not a URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) fail(`refusing: DATABASE_URL host is "${host}", not localhost — the demo seed only resets the local docker DB`);
  if (Number(url.port || 5432) !== PG_PORT) fail(`refusing: DATABASE_URL port is ${url.port || 5432}, not ${PG_PORT} (the ${PG_CONTAINER} container)`);
  const db = url.pathname.replace(/^\//, "");
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) fail(`refusing: unexpected database name "${db}"`);
  let ports = "";
  try {
    ports = execFileSync("docker", ["ps", "--filter", `name=^${PG_CONTAINER}$`, "--format", "{{.Ports}}"], { encoding: "utf8" });
  } catch {
    fail(`docker is not available; start the dev DB with \`pnpm dev:infra\``);
  }
  if (!ports.includes(`:${PG_PORT}->5432`)) fail(`refusing: container ${PG_CONTAINER} is not running on :${PG_PORT} (\`pnpm dev:infra\`)`);
  return url;
}

/** Stable uuid from a name (same seed → same ids). */
export function demoUuid(name: string): string {
  const h = createHash("sha1").update(`forefi-demo:${name}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Runs a command to completion with inherited output; resolves with the exit code. */
export function run(cmd: string, args: string[], opts: SpawnOptions & { timeoutMs?: number } = {}): Promise<number> {
  return new Promise((ok) => {
    const child = spawn(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
    const t = opts.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs) : null;
    child.on("exit", (code) => {
      if (t) clearTimeout(t);
      ok(code ?? 1);
    });
    child.on("error", () => ok(127));
  });
}

export async function httpOk(url: string, timeoutMs = 2_000): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.status < 500;
  } catch {
    return false;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
