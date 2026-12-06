import { readFileSync } from "node:fs";
import type { BuildResult, MarketRef, PmAmmAdapter, VenueAdapter } from "@forefi/shared-types";
import type { Db } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";

/**
 * Signs with the keeper's own fee-payer wallet and broadcasts. This is never a
 * user key: `accrue` is a permissionless crank whose only signer is the payer.
 */
export interface FeePayer {
  readonly publicKey: string;
  signAndSend(tx: { base64: string }): Promise<string>;
}

export function isPmAmm(a: VenueAdapter | undefined): a is PmAmmAdapter {
  return !!a && a.id === "pm_amm" && typeof (a as Partial<PmAmmAdapter>).crew?.buildAccrue === "function";
}

export interface AccrueDeps {
  db: Db;
  adapter: PmAmmAdapter;
  /** null → the loop is off (KEEPER_KEYPAIR unset). */
  payer: FeePayer | null;
  now?: () => Date;
  log?: Logger;
  /** A market is cranked at most this often. */
  intervalMs?: number;
  limit?: number;
}

let warnedNoPayer = false;

/**
 * pm-AMM `accrue` for open crew markets with liquidity. The market is claimed
 * by moving `last_accrue_at` forward *before* the transaction is sent, so two
 * keepers never crank the same market in one interval; a failed send is simply
 * retried next interval (every swap accrues anyway).
 */
export async function runAccrue(deps: AccrueDeps): Promise<{ cranked: number; idle: number; failed: number; skipped: boolean }> {
  const log = deps.log ?? silentLogger;
  const out = { cranked: 0, idle: 0, failed: 0, skipped: false };
  if (!deps.payer) {
    if (!warnedNoPayer) {
      warnedNoPayer = true;
      log.warn("KEEPER_KEYPAIR is not set: pm-AMM accrue keeper is off");
    }
    return { ...out, skipped: true };
  }
  const now = (deps.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - (deps.intervalMs ?? 3_600_000));

  const due = await deps.db.query<{ market_id: string; venue_market_id: string; venue_event_id: string; meta: Record<string, unknown> }>(
    `select pm.market_id, m.venue_market_id, e.venue_event_id, m.meta
       from pm_amm_markets pm
       join markets m on m.id = pm.market_id
       join events e on e.id = m.event_id
      where m.venue_id = 'pm_amm' and m.status = 'open' and pm.onchain_address is not null
        and (coalesce(m.liquidity_micros, 0) > 0 or pm.seed_micros > 0
             or exists (select 1 from liquidity_positions lp where lp.market_id = m.id and lp.amount_micros > 0))
        and (pm.last_accrue_at is null or pm.last_accrue_at < $1)
      order by pm.last_accrue_at asc nulls first
      limit $2`,
    [cutoff, deps.limit ?? 50],
  );

  for (const row of due.rows) {
    const claimed = await deps.db.query(
      `update pm_amm_markets set last_accrue_at = $2 where market_id = $1 and (last_accrue_at is null or last_accrue_at < $3) returning market_id`,
      [row.market_id, now, cutoff],
    );
    if (!claimed.rowCount) continue;
    const ref: MarketRef = { venueMarketId: row.venue_market_id, venueEventId: row.venue_event_id, meta: row.meta ?? {} };
    try {
      const built: BuildResult | null = await deps.adapter.crew.buildAccrue(ref, deps.payer.publicKey);
      if (!built || built.txs.length === 0) {
        out.idle++;
        continue;
      }
      const signatures: string[] = [];
      for (const tx of built.txs) signatures.push(await deps.payer.signAndSend(tx));
      await deps.db.query(`insert into audit_log (actor, action, detail, ts) values ('keeper', 'pm_amm_accrue', $1::jsonb, $2)`, [
        JSON.stringify({ marketId: row.market_id, signatures }), now,
      ]);
      out.cranked++;
    } catch (e) {
      out.failed++;
      log.warn("accrue failed", { marketId: row.market_id, error: errMsg(e) });
    }
  }
  return out;
}

/**
 * Loads the keeper wallet from a solana-keygen JSON file (an array of 64
 * bytes). The secret stays inside this closure and is never logged.
 */
export async function loadFeePayer(path: string, rpcUrl: string): Promise<FeePayer> {
  const web3 = await import("@solana/web3.js");
  const bytes = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error("KEEPER_KEYPAIR is not a solana-keygen JSON file");
  }
  const keypair = web3.Keypair.fromSecretKey(Uint8Array.from(bytes as number[]));
  const connection = new web3.Connection(rpcUrl, "confirmed");
  const me = keypair.publicKey.toBase58();

  return {
    publicKey: me,
    async signAndSend(tx) {
      const raw = Buffer.from(tx.base64, "base64");
      let wire: Uint8Array;
      try {
        const v = web3.VersionedTransaction.deserialize(raw);
        const signers = v.message.staticAccountKeys.slice(0, v.message.header.numRequiredSignatures).map((k) => k.toBase58());
        // The keeper pays fees and nothing else: refuse anything that wants another signature.
        if (signers.length !== 1 || signers[0] !== me) throw new Error("accrue tx must be signed by the keeper fee payer only");
        v.sign([keypair]);
        wire = v.serialize();
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("accrue tx")) throw e;
        const legacy = web3.Transaction.from(raw);
        if (legacy.feePayer?.toBase58() !== me || legacy.signatures.length !== 1) {
          throw new Error("accrue tx must be signed by the keeper fee payer only");
        }
        legacy.partialSign(keypair);
        wire = legacy.serialize();
      }
      const signature = await connection.sendRawTransaction(wire, { skipPreflight: false, maxRetries: 3 });
      const latest = await connection.getLatestBlockhash("confirmed");
      const conf = await connection.confirmTransaction({ signature, ...latest }, "confirmed");
      if (conf.value.err) throw new Error(`accrue tx failed: ${JSON.stringify(conf.value.err)}`);
      return signature;
    },
  };
}
