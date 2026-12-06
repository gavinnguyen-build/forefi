/**
 * Venue choice: one order → one venue (SPEC §0.7). The Rust router decides;
 * when it is unreachable the same rule is applied here (docs/ARCHITECTURE.md
 * "Routing"): most shares for the money on a buy, most money for the shares on
 * a sell (only the venue holding the position), ties broken by venue id.
 */
import { resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { Side } from "@forefi/shared-types";
import { REPO_ROOT } from "./config.js";

export interface PickCandidate {
  venue: string;
  /** buy: all-in spend; sell: all-in proceeds */
  usd: bigint;
  shares: bigint;
  fee: bigint;
  etaMs: number;
  expiresAtMs: number;
}

export interface PickResult {
  /** -1 when nothing is acceptable. */
  index: number;
  venue: string;
  reason: string;
  via: "router" | "local";
}

/** The documented fallback rule. Pure and deterministic. */
export function pickLocal(side: Side, candidates: readonly PickCandidate[], nowMs: number, heldVenue?: string): Omit<PickResult, "via"> {
  let best = -1;
  for (const [i, c] of candidates.entries()) {
    if (c.expiresAtMs <= nowMs) continue;
    if (c.shares <= 0n || c.usd <= 0n) continue;
    if (side === "sell" && heldVenue && c.venue !== heldVenue) continue;
    const b = best >= 0 ? candidates[best] : undefined;
    if (!b) {
      best = i;
      continue;
    }
    // buy: shares per $ (c.shares/c.usd > b.shares/b.usd); sell: $ per share.
    const lhs = side === "buy" ? c.shares * b.usd : c.usd * b.shares;
    const rhs = side === "buy" ? b.shares * c.usd : b.usd * c.shares;
    if (lhs > rhs || (lhs === rhs && c.venue < b.venue)) best = i;
  }
  const chosen = best >= 0 ? candidates[best] : undefined;
  if (!chosen) return { index: -1, venue: "", reason: "no acceptable candidate" };
  return { index: best, venue: chosen.venue, reason: side === "buy" ? "most shares" : "most proceeds" };
}

export interface Picker {
  pick(side: Side, candidates: readonly PickCandidate[], maxSlippageBps: number, heldVenue?: string): Promise<PickResult>;
  health(): Promise<boolean>;
}

interface RouterStub {
  PickVenue(req: unknown, meta: grpc.Metadata, opts: grpc.CallOptions, cb: (err: grpc.ServiceError | null, res?: { index: number; venue: string; reason: string }) => void): void;
  Health(req: unknown, meta: grpc.Metadata, opts: grpc.CallOptions, cb: (err: grpc.ServiceError | null, res?: { status: string }) => void): void;
  close(): void;
}

export class RouterClient implements Picker {
  private stub: RouterStub | null = null;
  private lastWarn = 0;

  constructor(
    private readonly url: string | undefined,
    private readonly timeoutMs = 400,
    private readonly protoPath = resolve(REPO_ROOT, "packages/proto/router.proto"),
  ) {}

  private client(): RouterStub | null {
    if (!this.url) return null;
    if (this.stub) return this.stub;
    const def = protoLoader.loadSync(this.protoPath, { keepCase: true, longs: String, enums: String, defaults: true });
    const pkg = grpc.loadPackageDefinition(def) as unknown as {
      forefi: { router: { v1: { Router: new (addr: string, creds: grpc.ChannelCredentials) => RouterStub } } };
    };
    const target = this.url.replace(/^[a-z]+:\/\//i, "").replace(/\/$/, "");
    this.stub = new pkg.forefi.router.v1.Router(target, grpc.credentials.createInsecure());
    return this.stub;
  }

  private warn(msg: string): void {
    const now = Date.now();
    if (now - this.lastWarn > 30_000) {
      this.lastWarn = now;
      console.warn(`[executor] router unreachable (${msg}); choosing the venue locally with the same rule`);
    }
  }

  async pick(side: Side, candidates: readonly PickCandidate[], maxSlippageBps: number, heldVenue?: string): Promise<PickResult> {
    const nowMs = Date.now();
    const local = (): PickResult => ({ ...pickLocal(side, candidates, nowMs, heldVenue), via: "local" });
    let stub: RouterStub | null;
    try {
      stub = this.client();
    } catch (err) {
      this.warn(err instanceof Error ? err.message : "proto");
      return local();
    }
    if (!stub) return local();
    const req = {
      side: side === "buy" ? "BUY" : "SELL",
      candidates: candidates.map((c) => ({
        venue: c.venue,
        usd_micros: c.usd.toString(),
        shares: c.shares.toString(),
        fee_micros: c.fee.toString(),
        eta_ms: c.etaMs,
        expires_at_ms: String(c.expiresAtMs),
      })),
      max_slippage_bps: maxSlippageBps,
      now_ms: String(nowMs),
      held_venue: heldVenue ?? "",
    };
    try {
      const res = await new Promise<{ index: number; venue: string; reason: string }>((ok, fail) => {
        stub.PickVenue(req, new grpc.Metadata(), { deadline: Date.now() + this.timeoutMs }, (err, out) => (err || !out ? fail(err ?? new Error("empty")) : ok(out)));
      });
      const idx = Number(res.index);
      if (!Number.isInteger(idx) || idx >= candidates.length) throw new Error("router returned an invalid index");
      // Never let a sell leave the venue that holds the position, whatever the router says.
      if (idx >= 0 && side === "sell" && heldVenue && candidates[idx]?.venue !== heldVenue) throw new Error("router picked a venue that does not hold the position");
      return { index: idx, venue: idx >= 0 ? (candidates[idx]?.venue ?? "") : "", reason: res.reason, via: "router" };
    } catch (err) {
      this.warn(err instanceof Error ? err.message : "error");
      return local();
    }
  }

  async health(): Promise<boolean> {
    try {
      const stub = this.client();
      if (!stub) return false;
      await new Promise<void>((ok, fail) => stub.Health({}, new grpc.Metadata(), { deadline: Date.now() + this.timeoutMs }, (err) => (err ? fail(err) : ok())));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.stub?.close();
    this.stub = null;
  }
}

/** Local rule only — used by tests. */
export class LocalPicker implements Picker {
  async pick(side: Side, candidates: readonly PickCandidate[], _maxSlippageBps: number, heldVenue?: string): Promise<PickResult> {
    return { ...pickLocal(side, candidates, Date.now(), heldVenue), via: "local" };
  }
  async health(): Promise<boolean> {
    return false;
  }
}
