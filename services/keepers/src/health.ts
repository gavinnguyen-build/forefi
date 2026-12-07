/**
 * Tiny HTTP health server for the container healthcheck (docs/DEPLOY.md).
 * GET /health → 200 when the DB answers, Redis answers (if configured) and some
 * loop finished within `staleMs`; otherwise 503. Loops call `beat(name)` after each pass.
 */
import { createServer, type Server } from "node:http";

const beats = new Map<string, number>();
const startedAt = Date.now();

/** Records that loop `name` just finished a pass (success or logged failure). */
export function beat(name: string): void {
  beats.set(name, Date.now());
}

export interface HealthDeps {
  service: string;
  port: number;
  db: { query(sql: string): Promise<unknown> };
  redis?: { ping(): Promise<unknown> } | null;
  /** Unhealthy when no loop finished for this long (after a start-up grace of the same length). */
  staleMs: number;
}

async function within<T>(p: Promise<T>, ms: number): Promise<boolean> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.then(() => true), new Promise<boolean>((res) => (t = setTimeout(() => res(false), ms)))]);
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

export async function healthReport(d: Omit<HealthDeps, "port">, now = Date.now()): Promise<{ ok: boolean; [k: string]: unknown }> {
  const [db, redis] = await Promise.all([within(d.db.query("select 1"), 2_000), d.redis ? within(d.redis.ping(), 2_000) : Promise.resolve(null)]);
  const last = Math.max(0, ...beats.values());
  const fresh = last > 0 ? now - last <= d.staleMs : now - startedAt <= d.staleMs;
  return {
    ok: db && redis !== false && fresh,
    service: d.service,
    db,
    redis: redis === null ? "not configured" : redis,
    lastLoopAt: last > 0 ? new Date(last).toISOString() : null,
    loops: Object.fromEntries([...beats].map(([k, v]) => [k, new Date(v).toISOString()])),
  };
}

export function startHealthServer(d: HealthDeps): Server {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/health") {
      res.writeHead(404).end();
      return;
    }
    healthReport(d).then(
      (r) => res.writeHead(r.ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(r)),
      () => res.writeHead(503).end(),
    );
  });
  server.listen(d.port);
  server.unref();
  return server;
}
