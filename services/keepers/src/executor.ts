import type { Outcome } from "@forefi/shared-types";

/**
 * The executor is the only service that builds and signs user transactions.
 * Keepers ask it over its internal HTTP API (docs/ARCHITECTURE.md).
 */
export interface ExecutorClient {
  /** Claims a winning position through the user's signer. null = nothing to claim. */
  redeem(userId: string, marketId: string, outcome: Outcome): Promise<{ tx: string | null }>;
  /** JupUSD → USDC. null = nothing to sweep. */
  sweep(userId: string): Promise<{ tx: string | null }>;
  /**
   * Settles a crew market on chain: "yes"/"no", or "cancel" (group → every answer NO;
   * Yes/No → NO). Signed by Forefi's market authority inside the executor (docs/DECISIONS.md D1).
   */
  resolveCrewMarket(marketId: string, action: SettleAction): Promise<{ tx: string | null }>;
}

export type SettleAction = Outcome | "cancel";

export class ExecutorError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createExecutorClient(cfg: { url: string; internalKey: string; timeoutMs?: number; fetchImpl?: typeof fetch }): ExecutorClient {
  const f = cfg.fetchImpl ?? fetch;
  const base = cfg.url.replace(/\/+$/, "");
  async function post(path: string, body: unknown): Promise<{ tx: string | null }> {
    const res = await f(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-key": cfg.internalKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ExecutorError(res.status, `executor ${path} → ${res.status} ${text.slice(0, 300)}`);
    let json: { tx?: unknown } = {};
    try {
      json = text ? (JSON.parse(text) as { tx?: unknown }) : {};
    } catch {
      throw new ExecutorError(res.status, `executor ${path} → non-JSON answer`);
    }
    return { tx: typeof json.tx === "string" ? json.tx : null };
  }
  return {
    redeem: (userId, marketId, outcome) => post("/internal/redeem", { userId, marketId, outcome }),
    sweep: (userId) => post("/internal/sweep", { userId }),
    resolveCrewMarket: (marketId, action) => post(`/internal/crew/markets/${encodeURIComponent(marketId)}/resolve`, { outcome: action }),
  };
}

/** In-process retry schedule: 30s, 1m, 2m … capped at 30m. Survives nothing — a restart retries at once. */
export class Backoff {
  private readonly state = new Map<string, { attempts: number; next: number }>();
  constructor(
    private readonly baseMs = 30_000,
    private readonly maxMs = 30 * 60_000,
  ) {}
  ready(key: string, nowMs: number): boolean {
    const s = this.state.get(key);
    return !s || nowMs >= s.next;
  }
  /** Records a failure; returns how many there have been. */
  fail(key: string, nowMs: number): number {
    const attempts = (this.state.get(key)?.attempts ?? 0) + 1;
    this.state.set(key, { attempts, next: nowMs + Math.min(this.maxMs, this.baseMs * 2 ** (attempts - 1)) });
    return attempts;
  }
  clear(key: string): void {
    this.state.delete(key);
  }
}
