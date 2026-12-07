/**
 * WORLD_MODE=mock only. Wraps the (unchanged) World adapter that talks to
 * services/world-mock so that everything downstream can tell demo data apart:
 *
 *  - every event carries `meta.demo = true` → the indexer stores it in
 *    `events.meta`, the API sets `EventCard.demo`, the app shows a "Demo" tag,
 *    and coverage/traction never count it;
 *  - built "transactions" are marked `submitVia: "simulated"`: they are mock
 *    envelopes, not Solana transactions, and the executor never signs or
 *    broadcasts them (demo orders are filled by the executor's demo book);
 *  - `countActive` is dropped so no venue-reported total reaches coverage.
 *
 * The inner adapter does not know about any of this: only its URLs point at the mock.
 */
import type { BuildResult, NormalizedEvent } from "@forefi/shared-types";
import type { WorldAdapter } from "./index.js";

export type DemoWorldAdapter = WorldAdapter & { readonly demo: true };

const mark = (e: NormalizedEvent): NormalizedEvent => ({ ...e, meta: { ...e.meta, demo: true } });
const simulated = (b: BuildResult): BuildResult => ({ ...b, txs: b.txs.map((t) => ({ ...t, submitVia: "simulated" as const, programs: [] })) });

export function asDemoWorld(inner: WorldAdapter): DemoWorldAdapter {
  const { countActive: _drop, ...rest } = inner;
  return {
    ...rest,
    demo: true,
    async *listEvents(opts) {
      for await (const e of inner.listEvents(opts)) yield mark(e);
    },
    async getEvent(id) {
      const e = await inner.getEvent(id);
      return e ? mark(e) : null;
    },
    async buildBuy(q, wallet) {
      return simulated(await inner.buildBuy(q, wallet));
    },
    async buildSell(q, wallet) {
      return simulated(await inner.buildSell(q, wallet));
    },
  };
}

/** True for an adapter wrapped by asDemoWorld (demo data, never real money). */
export function isDemoAdapter(a: unknown): boolean {
  return !!a && typeof a === "object" && (a as { demo?: unknown }).demo === true;
}
