import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Adapters } from "./adapters.js";
import type { Db } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { reconcileWallet, type ReconcileOptions, walletsByAddress, type WalletRef } from "./reconcile.js";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_BODY = 2 * 1024 * 1024;

/** Every base58 account-looking string in a Helius payload (raw or enhanced). */
export function extractAddresses(payload: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 12 || out.size > 5000) return out;
  if (typeof payload === "string") {
    if (BASE58.test(payload)) out.add(payload);
  } else if (Array.isArray(payload)) {
    for (const x of payload) extractAddresses(x, out, depth + 1);
  } else if (payload && typeof payload === "object") {
    for (const x of Object.values(payload)) extractAddresses(x, out, depth + 1);
  }
  return out;
}

function sameSecret(given: string | undefined, secret: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given.replace(/^Bearer\s+/i, ""));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Debounced, de-duplicated queue of wallets to reconcile after webhooks. */
export class ReconcileQueue {
  private readonly pending = new Map<string, WalletRef>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly adapters: Adapters,
    private readonly opts: ReconcileOptions & { delayMs: number; throttleMs?: number },
  ) {}

  push(wallets: WalletRef[]): void {
    for (const w of wallets) this.pending.set(w.address, w);
    if (this.pending.size > 0 && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.running = this.running.then(() => this.drain());
      }, this.opts.delayMs);
    }
  }

  /** Resolves when everything queued so far has been reconciled. */
  async idle(): Promise<void> {
    while (this.timer || this.pending.size > 0) await new Promise((r) => setTimeout(r, 5));
    await this.running;
  }

  private async drain(): Promise<void> {
    const batch = [...this.pending.values()];
    this.pending.clear();
    const log = this.opts.log ?? silentLogger;
    for (const [i, w] of batch.entries()) {
      if (i > 0 && this.opts.throttleMs) await new Promise((r) => setTimeout(r, this.opts.throttleMs));
      try {
        await reconcileWallet(this.db, this.adapters, w, this.opts);
      } catch (e) {
        log.error("reconcile failed", { userId: w.userId, error: errMsg(e) });
      }
    }
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * GET  /health
 * POST /webhook/helius   Authorization: <HELIUS_WEBHOOK_SECRET>   (Helius "authHeader"; `x-webhook-secret` also accepted)
 *   Body: Helius raw or enhanced transactions. Known wallets mentioned in it
 *   are queued for reconciliation; the answer is immediate.
 */
export function createPositionsServer(deps: { db: Db; queue: ReconcileQueue; secret?: string; log?: Logger }): Server {
  const log = deps.log ?? silentLogger;
  return createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
      if (req.method !== "POST" || path !== "/webhook/helius") return send(res, 404, { error: "not_found" });
      if (!deps.secret) return send(res, 503, { error: "webhook_not_configured" });
      const given = req.headers.authorization ?? (req.headers["x-webhook-secret"] as string | undefined);
      if (!sameSecret(given, deps.secret)) return send(res, 401, { error: "unauthorized" });

      let payload: unknown;
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: "bad_json" });
      }
      const wallets = await walletsByAddress(deps.db, [...extractAddresses(payload)]);
      deps.queue.push(wallets);
      send(res, 200, { ok: true, queued: wallets.length });
    })().catch((e) => {
      log.error("webhook failed", { error: errMsg(e) });
      if (!res.headersSent) send(res, 500, { error: "internal" });
    });
  });
}
