/** pm-AMM crew-market pieces the order machine needs (no dependency on the machine itself). */
import type { BuildResult, PmAmmCrew } from "@forefi/shared-types";
import { type Adapters, crewOf } from "./adapters.js";
import { type CrewParams, type Leg, type OrderRow, type Pool, type Queryable, withTx } from "./db.js";

/** Crew-create legs built with Forefi's market authority need its co-signature (docs/DECISIONS.md D1). */
export function crewLegs(legs: Leg[], authority: string | undefined): Leg[] {
  return authority ? legs.map((l) => ({ ...l, cosigner: "pm_amm_authority" as const })) : legs;
}

export interface CrewBuild {
  built: BuildResult;
  /** On-chain address standing for the event (market, or the group for multiple choice). */
  eventAddress: string;
  marketAddresses: string[];
}

/**
 * `authority` = Forefi's pm-AMM market authority (docs/DECISIONS.md D1): it becomes
 * market/group authority so the resolver keeper can settle every Forefi market; the creator
 * still funds the seed. Unset = legacy behaviour (the creator is the authority).
 */
export async function buildCrew(crew: PmAmmCrew, creator: string, p: Pick<CrewParams, "name" | "answers" | "endTs" | "initialPriceBps" | "seed">, authority?: string): Promise<CrewBuild> {
  const auth = authority ? { authority } : {};
  if (p.answers) {
    const g = await crew.buildCreateGroup({ creator, ...auth, name: p.name, answers: p.answers, endTs: p.endTs, seed: p.seed });
    if (g.marketAddresses.length !== p.answers.length) throw new Error("venue returned a different number of answers");
    return { built: g, eventAddress: g.groupAddress, marketAddresses: g.marketAddresses };
  }
  const m = await crew.buildCreateMarket({ creator, ...auth, name: p.name, endTs: p.endTs, initialPriceBps: p.initialPriceBps, seed: p.seed });
  return { built: m, eventAddress: m.marketAddress, marketAddresses: [m.marketAddress] };
}

/**
 * The create transaction expired before it was signed/landed: build a new one
 * and point the rows at its addresses (they may differ from the first build).
 */
export async function rebuildCrewCreate(pool: Pool, adapters: Adapters, order: OrderRow, wallet: string, authority?: string): Promise<BuildResult> {
  const crew = crewOf(adapters);
  const p = order.quote.crew;
  if (!crew || !p) throw new Error("crew markets are not available");
  const b = await buildCrew(crew.crew, wallet, p, authority);
  await withTx(pool, async (db) => {
    for (const [i, marketId] of p.marketIds.entries()) {
      const addr = b.marketAddresses[i]!;
      await db.query(`update markets set venue_market_id = $2, meta = meta || jsonb_build_object('marketAddress', $2::text), updated_at = now() where id = $1`, [marketId, addr]);
      await db.query("update pm_amm_markets set onchain_address = $2, authority = $3 where market_id = $1", [marketId, addr, authority ?? wallet]);
    }
    await db.query("update events set venue_event_id = $2, updated_at = now() where id = (select event_id from markets where id = $1)", [p.marketIds[0], b.eventAddress]);
  });
  return b.built;
}

/** The create transaction is on chain: the market opens and the seed counts as the creator's liquidity. */
export async function crewOrderFilled(db: Queryable, order: OrderRow, signature: string | undefined): Promise<void> {
  const ids = order.quote.crew?.marketIds ?? [];
  await db.query(`update markets set status = 'open', meta = meta - 'pending', updated_at = now() where id = any($1::uuid[])`, [ids]);
  await db.query(`update events set status = 'open', meta = meta - 'pending', updated_at = now() where id = (select event_id from markets where id = $1)`, [ids[0]]);
  await db.query("update pm_amm_markets set create_tx = $2 where market_id = any($1::uuid[])", [ids, signature ?? null]);
  await db.query(
    `insert into liquidity_positions (user_id, market_id, amount_micros)
     select creator_id, market_id, seed_micros from pm_amm_markets where market_id = any($1::uuid[])
     on conflict (user_id, market_id) do update set amount_micros = liquidity_positions.amount_micros + excluded.amount_micros, updated_at = now()`,
    [ids],
  );
}

/** The create transaction never landed: the placeholder rows are cancelled. */
export async function crewOrderFailed(db: Queryable, order: OrderRow): Promise<void> {
  const ids = order.quote.crew?.marketIds ?? [];
  if (ids.length === 0) return;
  await db.query(`update markets set status = 'cancelled', updated_at = now() where id = any($1::uuid[])`, [ids]);
  await db.query(`update events set status = 'cancelled', updated_at = now() where id = (select event_id from markets where id = $1)`, [ids[0]]);
}

export async function liquidityOrderFilled(db: Queryable, order: OrderRow): Promise<void> {
  await db.query(
    `insert into liquidity_positions (user_id, market_id, amount_micros) values ($1, $2, $3)
     on conflict (user_id, market_id) do update set amount_micros = liquidity_positions.amount_micros + excluded.amount_micros, updated_at = now()`,
    [order.user_id, order.market_id, order.usd_micros.toString()],
  );
}
