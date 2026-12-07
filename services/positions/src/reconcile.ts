import { costOf, type Outcome, type VenueAdapter, type VenueId } from "@forefi/shared-types";
import type { Adapters } from "./adapters.js";
import { type Db, withTx } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";

export interface ReconcileOptions {
  now?: () => Date;
  /** Rows (and orders) touched more recently than this are skipped: a fill may still be settling. */
  graceMs?: number;
  log?: Logger;
}

export interface Repair {
  userId: string;
  venue: VenueId;
  marketId: string;
  outcome: Outcome;
  from: bigint;
  to: bigint;
  reason: "drift" | "missing_on_chain" | "missing_in_db";
}

export interface WalletRef {
  userId: string;
  address: string;
}

const TERMINAL = ["RECONCILED", "REFUNDED", "FAILED"];

/**
 * On-chain truth vs the `positions` table for one wallet on one venue.
 *
 *  - shares differ            → set `shares` to the venue's number
 *  - held in DB, gone on chain → `shares = 0` (and only then `cost_micros = 0`)
 *  - held on chain, no DB row  → insert it (cost from the venue's average price when it gives one)
 *
 * `cost_micros` is never changed otherwise. Markets that are resolved belong
 * to the redeem keeper and are left alone, as is anything with an order in
 * flight or touched inside the grace period. If the venue call fails nothing
 * is repaired — an error is never read as "no positions".
 * Every repair is one transaction with its `audit_log` row.
 */
export async function reconcileWalletOnVenue(db: Db, adapter: VenueAdapter, w: WalletRef, opts: ReconcileOptions = {}): Promise<Repair[]> {
  const now = (opts.now ?? (() => new Date()))();
  const graceMs = opts.graceMs ?? 120_000;
  const cutoff = new Date(now.getTime() - graceMs);

  const chain = await adapter.getPositions(w.address); // throws → caller skips the venue
  const onChain = new Map<string, bigint>(); // `${venueMarketId}:${outcome}` → shares
  const avgPrice = new Map<string, bigint>();
  for (const p of chain) {
    const k = `${p.venueMarketId}:${p.outcome}`;
    onChain.set(k, (onChain.get(k) ?? 0n) + p.shares);
    if (p.avgPrice !== undefined) avgPrice.set(k, p.avgPrice);
  }

  const venueMarketIds = [...new Set(chain.map((p) => p.venueMarketId))];
  const repairs: Repair[] = [];

  await withTx(db, async (tx) => {
    // One reconciliation per user at a time.
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`positions:${w.userId}`]);

    const dbRows = await tx.query<{ market_id: string; venue_market_id: string; outcome: Outcome; shares: bigint; status: string; fresh: boolean; busy: boolean; collateral: string | null }>(
      `select p.market_id, m.venue_market_id, p.outcome, p.shares, m.status, m.meta->>'collateralMint' as collateral,
              p.updated_at > $3 as fresh,
              exists (select 1 from orders o
                       where o.user_id = p.user_id and o.market_id = p.market_id
                         and (o.state <> all($4::text[]) or o.updated_at > $3)) as busy
         from positions p join markets m on m.id = p.market_id join events e on e.id = m.event_id
        where p.user_id = $1 and p.venue_id = $2
          -- demo positions (World mock, filled in the DB) have no on-chain truth to compare with
          and coalesce(e.meta->>'demo', '') <> 'true'
          -- nor do paper trades on real markets (DEMO_MODE, executor demo.ts): their orders carry a demo leg
          and not exists (select 1 from orders po where po.user_id = p.user_id and po.market_id = p.market_id
                             and po.legs @> '[{"demo":true}]'::jsonb)
        for update of p`,
      [w.userId, adapter.id, cutoff, TERMINAL],
    );

    const audit = (r: Repair): Promise<unknown> =>
      tx.query(`insert into audit_log (user_id, actor, action, detail, ts) values ($1, 'positions', 'position_repair', $2::jsonb, $3)`, [
        r.userId,
        JSON.stringify({ venue: r.venue, marketId: r.marketId, outcome: r.outcome, from: r.from.toString(), to: r.to.toString(), reason: r.reason, wallet: w.address }),
        now,
      ]);

    const inDb = new Set<string>();
    for (const row of dbRows.rows) {
      const k = `${row.venue_market_id}:${row.outcome}`;
      inDb.add(k);
      if (row.status === "resolved" || row.fresh || row.busy) continue;
      // A market in another collateral than this adapter's (e.g. a devnet test-mint market read by a process still on
      // mUSDC) is invisible to its getPositions: "not listed" would wrongly read as "sold". Leave it alone.
      if (row.collateral && adapter.collateral?.mint && row.collateral !== adapter.collateral.mint) continue;
      const truth = onChain.get(k) ?? 0n;
      if (truth === row.shares) continue;
      const r: Repair = {
        userId: w.userId, venue: adapter.id, marketId: row.market_id, outcome: row.outcome, from: row.shares, to: truth,
        reason: truth === 0n ? "missing_on_chain" : "drift",
      };
      await tx.query(
        `update positions set shares = $4::bigint,
                cost_micros = case when $4::bigint = 0 then 0 else cost_micros end,
                updated_at = $5
          where user_id = $1 and market_id = $2 and outcome = $3`,
        [w.userId, row.market_id, row.outcome, truth.toString(), now],
      );
      await audit(r);
      repairs.push(r);
    }

    // On chain but unknown to us.
    const missing = [...onChain.entries()].filter(([k, shares]) => shares > 0n && !inDb.has(k));
    if (missing.length > 0 && venueMarketIds.length > 0) {
      const mk = await tx.query<{ id: string; venue_market_id: string; status: string; busy: boolean }>(
        `select m.id, m.venue_market_id, m.status,
                exists (select 1 from orders o
                         where o.user_id = $3 and o.market_id = m.id
                           and (o.state <> all($4::text[]) or o.updated_at > $5)) as busy
           from markets m where m.venue_id = $1 and m.venue_market_id = any($2::text[])`,
        [adapter.id, venueMarketIds, w.userId, TERMINAL, cutoff],
      );
      const byVenueId = new Map(mk.rows.map((m) => [m.venue_market_id, m]));
      for (const [k, shares] of missing) {
        const sep = k.lastIndexOf(":");
        const m = byVenueId.get(k.slice(0, sep));
        const outcome = k.slice(sep + 1) as Outcome;
        if (!m || m.status === "resolved" || m.busy) continue; // not indexed yet, or not ours to touch
        const avg = avgPrice.get(k);
        const cost = avg !== undefined ? costOf(shares, avg) : 0n;
        const ins = await tx.query(
          `insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7) on conflict (user_id, market_id, outcome) do nothing`,
          [w.userId, m.id, outcome, adapter.id, shares.toString(), cost.toString(), now],
        );
        if (!ins.rowCount) continue;
        const r: Repair = { userId: w.userId, venue: adapter.id, marketId: m.id, outcome, from: 0n, to: shares, reason: "missing_in_db" };
        await audit(r);
        repairs.push(r);
      }
    }
  });
  return repairs;
}

/** All venues for one wallet. A venue that errors is skipped, never treated as empty. */
export async function reconcileWallet(db: Db, adapters: Adapters, w: WalletRef, opts: ReconcileOptions = {}): Promise<Repair[]> {
  const log = opts.log ?? silentLogger;
  const out: Repair[] = [];
  for (const adapter of Object.values(adapters)) {
    if (!adapter) continue;
    // A demo venue (WORLD_MODE=mock) is not a chain: its answers must never repair real rows.
    if ((adapter as { demo?: unknown }).demo === true) continue;
    try {
      const r = await reconcileWalletOnVenue(db, adapter, w, opts);
      out.push(...r);
      for (const x of r) log.warn("position repaired", { ...x });
    } catch (e) {
      log.warn("getPositions failed; venue skipped", { venue: adapter.id, error: errMsg(e) });
    }
  }
  return out;
}

/** Embedded wallets with an order in the window, or holding anything. Least recently active last. */
export async function walletsWithRecentActivity(db: Db, now: Date, windowMs: number, limit: number): Promise<WalletRef[]> {
  const r = await db.query<{ user_id: string; address: string }>(
    `select w.user_id, w.address
       from wallets w
       left join lateral (select max(o.updated_at) as ts from orders o where o.user_id = w.user_id) o on true
      where w.kind = 'embedded'
        and (o.ts > $1 or exists (select 1 from positions p where p.user_id = w.user_id and p.shares > 0))
      order by o.ts desc nulls last, w.address
      limit $2`,
    [new Date(now.getTime() - windowMs), limit],
  );
  return r.rows.map((x) => ({ userId: x.user_id, address: x.address }));
}

export async function walletsByAddress(db: Db, addresses: string[]): Promise<WalletRef[]> {
  if (addresses.length === 0) return [];
  const r = await db.query<{ user_id: string; address: string }>(
    "select user_id, address from wallets where kind = 'embedded' and address = any($1::text[])",
    [addresses],
  );
  return r.rows.map((x) => ({ userId: x.user_id, address: x.address }));
}
