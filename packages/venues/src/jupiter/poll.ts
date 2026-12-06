/**
 * Polling price stream for venues without a usable websocket (shared with
 * the World adapter). One request per group per cycle; the caller's rate
 * limiter does the pacing, this loop only guarantees a minimum cycle time
 * and emits a market only when its prices changed.
 */
import type { PriceUpdate } from "@forefi/shared-types";
import { sleep as defaultSleep } from "../http.js";

export interface PollOptions<G> {
  groups: G[];
  /** Fetch current prices for one group. Throwing skips the group for this cycle. */
  fetchGroup: (group: G, signal?: AbortSignal) => Promise<PriceUpdate[]>;
  minCycleMs: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onError?: (e: unknown, group: G) => void;
}

const fingerprint = (u: PriceUpdate): string => `${u.yesPrice ?? ""}|${u.noPrice ?? ""}|${u.yesBid ?? ""}|${u.noBid ?? ""}`;

export async function* pollPrices<G>(o: PollOptions<G>): AsyncGenerator<PriceUpdate> {
  const sleep = o.sleep ?? defaultSleep;
  const now = o.now ?? Date.now;
  const last = new Map<string, string>();
  let failures = 0;
  while (!o.signal?.aborted && o.groups.length > 0) {
    const started = now();
    let ok = 0;
    for (const g of o.groups) {
      if (o.signal?.aborted) return;
      let updates: PriceUpdate[];
      try {
        updates = await o.fetchGroup(g, o.signal);
        ok++;
      } catch (e) {
        if (o.signal?.aborted) return;
        o.onError?.(e, g);
        continue;
      }
      for (const u of updates) {
        const fp = fingerprint(u);
        if (last.get(u.venueMarketId) === fp) continue;
        last.set(u.venueMarketId, fp);
        yield u;
      }
    }
    // Whole cycle failed (venue down / rate limited): back off up to 8× the cycle time.
    failures = ok === 0 ? Math.min(failures + 1, 3) : 0;
    const wait = o.minCycleMs * 2 ** failures - (now() - started);
    if (wait > 0) await sleep(wait, o.signal);
  }
}
