import type { NormalizedEvent, VenueAdapter } from "@forefi/shared-types";
import type { Queryable } from "./db.js";

/**
 * Crew = Forefi markets only (docs/DECISIONS.md D4). The pm-AMM program is open: anyone can
 * create markets on it, and its listing returns all of them. The indexer keeps a pm_amm event
 * only when it is Forefi's:
 *  - its on-chain authority is one of Forefi's market authorities (PM_AMM_AUTHORITY_PUBKEY,
 *    PM_AMM_FOREFI_AUTHORITIES) — markets created through the app since D1, featured markets; or
 *  - it is already registered in our DB (a crew market a user made: events.creator_user_id, or
 *    a pm_amm_markets row — this keeps older markets created with the creator as authority).
 * Everything else (other apps' and test markets on the same program) is never written.
 */
export function forefiAuthorities(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    [env.PM_AMM_AUTHORITY_PUBKEY, ...(env.PM_AMM_FOREFI_AUTHORITIES ?? "").split(",")]
      .map((s) => s?.trim())
      .filter((s): s is string => !!s),
  );
}

async function registered(db: Queryable): Promise<{ events: Set<string>; markets: Set<string> }> {
  const r = await db.query<{ ev: string | null; mk: string | null }>(
    `select e.venue_event_id as ev, null as mk from events e where e.venue_id = 'pm_amm' and e.creator_user_id is not null
     union all
     select null, coalesce(pm.onchain_address, m.venue_market_id) from pm_amm_markets pm join markets m on m.id = pm.market_id`,
  );
  const out = { events: new Set<string>(), markets: new Set<string>() };
  for (const x of r.rows) {
    if (x.ev) out.events.add(x.ev);
    if (x.mk) out.markets.add(x.mk);
  }
  return out;
}

export function isForefiEvent(e: NormalizedEvent, authorities: ReadonlySet<string>, reg: { events: ReadonlySet<string>; markets: ReadonlySet<string> }): boolean {
  const auth = typeof e.meta?.authority === "string" ? e.meta.authority : null;
  if (auth && authorities.has(auth)) return true;
  if (reg.events.has(e.venueEventId)) return true;
  return e.markets.some((m) => reg.markets.has(m.venueMarketId));
}

/** Wraps the pm_amm adapter so listings and trades only cover Forefi markets. Other adapters pass through. */
export function forefiOnly(adapter: VenueAdapter, db: Queryable, authorities: ReadonlySet<string>): VenueAdapter {
  if (adapter.id !== "pm_amm") return adapter;
  const wrapped: VenueAdapter = Object.assign(Object.create(Object.getPrototypeOf(adapter) as object) as VenueAdapter, adapter, {
    async *listEvents(opts?: Parameters<VenueAdapter["listEvents"]>[0]) {
      const reg = await registered(db);
      for await (const e of adapter.listEvents(opts)) if (isForefiEvent(e, authorities, reg)) yield e;
    },
    async getEvent(id: string) {
      const e = await adapter.getEvent(id);
      return e && isForefiEvent(e, authorities, await registered(db)) ? e : null;
    },
  });
  // A program-wide count would report other apps' markets as our coverage.
  delete (wrapped as Partial<VenueAdapter>).countActive;
  if (adapter.listPublicTrades) {
    const list = adapter.listPublicTrades.bind(adapter);
    wrapped.listPublicTrades = async (opts) => {
      const known = new Set(
        (await db.query<{ v: string }>("select m.venue_market_id as v from markets m join events e on e.id = m.event_id where m.venue_id = 'pm_amm'")).rows.map((r) => r.v),
      );
      return (await list(opts)).filter((t) => known.has(t.venueMarketId));
    };
  }
  return wrapped;
}
