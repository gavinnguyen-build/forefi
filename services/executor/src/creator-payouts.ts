/**
 * Creator earnings payouts (docs/DECISIONS.md D5). Creator fees of Forefi crew markets sit in
 * Forefi's authority wallet (D1); the API keeps the ledger and inserts a `creator_payouts` row when
 * a creator taps "Withdraw earnings". This service pays it: USDC transferChecked from the
 * authority's USDC account to the creator's own wallet (`wallets` table only), creating the
 * creator's token account if needed (Forefi pays). Forefi's money moving out → no user signature.
 *
 * Crash safety (CLAUDE.md #6):
 *  - requested → sending is a compare-and-set under a row lock that stores the signature AND the
 *    signed bytes BEFORE the broadcast. Only the caller that won it broadcasts.
 *  - a `sending` row is never rebuilt: its signature is looked up on chain; if the chain has not
 *    seen it and its blockhash is still valid, the SAME bytes are re-broadcast (same signature, so
 *    it can land at most once); once the blockhash expired and the chain still has not seen it, it
 *    can never land → failed (the amount goes back to "available").
 *  - before signing, the ledger is re-checked: earned ≥ everything paid or in flight.
 */
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { BalanceService } from "./balance.js";
import { type Chain, PreflightError } from "./chain.js";
import { USDC_DECIMALS, USDC_MINT } from "./config.js";
import { getWallet, insertAudit, type Pool, type Queryable, withTx } from "./db.js";
import { ApiError, notFound } from "./errors.js";
import type { Publisher } from "./realtime.js";
import { type AuthoritySigner, AuthorityRefused } from "./signer/authority.js";
import { blockhashOf, signatureOf } from "./tx.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type PayoutState = "requested" | "sending" | "sent" | "failed";
export interface PayoutRow {
  id: string;
  user_id: string;
  amount_micros: string;
  state: PayoutState;
  signature: string | null;
  signed_tx: string | null;
  error: string | null;
  created_at: Date;
}
export interface PayoutView {
  id: string;
  amount: string;
  state: PayoutState;
  signature: string | null;
}

export interface CreatorPayoutDeps {
  pool: Pool;
  /** Mainnet: payouts are real USDC into the creator's balance. */
  chain: Chain;
  authority: AuthoritySigner | null;
  balance: BalanceService;
  publisher: Publisher;
  pollMs: number;
  /** How long POST …/send waits for confirmation before answering "sending". */
  confirmWaitMs: number;
  /**
   * Off → every payout request fails (nothing is sent) and the amount stays available.
   * Default: on only when pm-AMM runs on mainnet — devnet creator fees are test money and must
   * never be paid out in real USDC (env CREATOR_PAYOUTS).
   */
  enabled: boolean;
  /** reconcile(): a `requested` row is picked up once it is this old (the API normally sends it at once). */
  staleRequestedMs?: number;
}

/** USDC transferChecked authority → recipient, creating the recipient's token account if missing (authority pays). */
export function buildCreatorPayoutTx(authority: string, recipient: string, amount: bigint, blockhash: string, mint = USDC_MINT): string {
  const auth = new PublicKey(authority);
  const to = new PublicKey(recipient);
  const m = new PublicKey(mint);
  const source = getAssociatedTokenAddressSync(m, auth, true);
  const dest = getAssociatedTokenAddressSync(m, to, true);
  const message = new TransactionMessage({
    payerKey: auth,
    recentBlockhash: blockhash,
    instructions: [createAssociatedTokenAccountIdempotentInstruction(auth, dest, to, m), createTransferCheckedInstruction(source, m, dest, auth, amount, USDC_DECIMALS)],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

const COLS = "id, user_id, amount_micros::text as amount_micros, state, signature, signed_tx, error, created_at";

export class CreatorPayoutService {
  #lastReconcile = 0;
  constructor(private readonly d: CreatorPayoutDeps) {}

  private async get(id: string): Promise<PayoutRow | null> {
    const r = await this.d.pool.query<PayoutRow>(`select ${COLS} from creator_payouts where id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  /** POST /internal/creator-payouts/:id/send — safe to call any number of times, concurrently. */
  async send(id: string): Promise<PayoutView> {
    let row = await this.get(id);
    if (!row) throw notFound("Payout");
    if (row.state === "requested") row = await this.start(row);
    if (row.state === "sending") row = await this.progress(row, true);
    return view(row);
  }

  /** requested → sending (signed, recorded) → broadcast. Returns the row as it stands afterwards. */
  private async start(row: PayoutRow): Promise<PayoutRow> {
    const { pool } = this.d;
    if (!this.d.enabled) return this.fail(row.id, "requested", "creator payouts are off on this deployment");
    const authority = this.d.authority;
    if (!authority) return this.fail(row.id, "requested", "market authority key not configured");

    const claimed = await withTx(pool, async (db) => {
      const r = await db.query<PayoutRow>(`select ${COLS} from creator_payouts where id = $1 for update`, [row.id]);
      const cur = r.rows[0];
      if (!cur || cur.state !== "requested") return { row: cur ?? row, signed: null as string | null };
      const amount = BigInt(cur.amount_micros);
      // The ledger, re-checked: everything paid or in flight (this row included) must be earned.
      const l = await db.query<{ earned: string; paid: string }>("select earned_micros::text as earned, paid_micros::text as paid from creator_ledger where user_id = $1", [cur.user_id]);
      const earned = BigInt(l.rows[0]?.earned ?? "0");
      const paid = BigInt(l.rows[0]?.paid ?? "0");
      if (paid > earned) return { row: await failIn(db, cur.id, "more paid out than earned"), signed: null };
      const wallet = await getWallet(db, cur.user_id);
      if (!wallet) return { row: await failIn(db, cur.id, "no wallet"), signed: null };
      const tx = buildCreatorPayoutTx(authority.publicKey, wallet.address, amount, await this.d.chain.getLatestBlockhash());
      let signed: string;
      try {
        signed = authority.signCreatorPayout(tx, { recipient: wallet.address, amount, mint: USDC_MINT, decimals: USDC_DECIMALS });
      } catch (e) {
        if (!(e instanceof AuthorityRefused)) throw e;
        await insertAudit(db, cur.user_id, "authority_refused", { payoutId: cur.id, reason: e.reason });
        return { row: await failIn(db, cur.id, `refused: ${e.reason}`), signed: null };
      }
      const signature = signatureOf(signed);
      // Recorded before the broadcast (CLAUDE.md #6).
      const u = await db.query<PayoutRow>(`update creator_payouts set state = 'sending', signature = $2, signed_tx = $3, updated_at = now() where id = $1 and state = 'requested' returning ${COLS}`, [cur.id, signature, signed]);
      await insertAudit(db, cur.user_id, "creator_payout_sent", { payoutId: cur.id, signature, amount: amount.toString(), to: wallet.address, authority: authority.publicKey });
      return { row: u.rows[0]!, signed };
    });
    if (!claimed.signed) return claimed.row;
    try {
      await this.d.chain.sendRaw(claimed.signed);
    } catch (e) {
      if (e instanceof PreflightError) return this.fail(claimed.row.id, "sending", `not sent: ${e.message.slice(0, 300)}`);
      // Unknown outcome: stays 'sending'; progress() settles it from the chain.
    }
    return claimed.row;
  }

  /** Looks the signature up on chain; never builds or signs anything new. */
  private async progress(row: PayoutRow, wait: boolean): Promise<PayoutRow> {
    const sig = row.signature;
    if (!sig || !row.signed_tx) return this.fail(row.id, "sending", "no signature recorded");
    const deadline = Date.now() + (wait ? this.d.confirmWaitMs : 0);
    for (;;) {
      const st = await this.d.chain.getSignatureStatus(sig).catch(() => null);
      if (st?.state === "confirmed") return this.markSent(row);
      if (st?.state === "failed") return this.fail(row.id, "sending", `failed on chain: ${st.error.slice(0, 300)}`);
      if (st?.state === "not_found") {
        const valid = await this.d.chain.isBlockhashValid(blockhashOf(row.signed_tx)).catch(() => true);
        if (!valid) {
          // Expired: it can no longer land. Look once more in case the status lagged.
          const again = await this.d.chain.getSignatureStatus(sig).catch(() => null);
          if (again?.state === "confirmed") return this.markSent(row);
          if (again?.state === "not_found") return this.fail(row.id, "sending", "expired before it landed");
        } else {
          // Same bytes, same signature: lands at most once.
          await this.d.chain.sendRaw(row.signed_tx).catch(() => undefined);
        }
      }
      if (Date.now() >= deadline) return (await this.get(row.id)) ?? row;
      await sleep(Math.max(this.d.pollMs, 50));
    }
  }

  private async markSent(row: PayoutRow): Promise<PayoutRow> {
    const r = await this.d.pool.query<PayoutRow>(`update creator_payouts set state = 'sent', sent_at = now(), updated_at = now() where id = $1 and state = 'sending' returning ${COLS}`, [row.id]);
    await this.d.balance.invalidate(row.user_id);
    await this.d.publisher.publish(row.user_id, { type: "balance" });
    return r.rows[0] ?? (await this.get(row.id)) ?? row;
  }

  private async fail(id: string, from: PayoutState, error: string): Promise<PayoutRow> {
    const r = await this.d.pool.query<PayoutRow>(`update creator_payouts set state = 'failed', error = $3, updated_at = now() where id = $1 and state = $2 returning ${COLS}`, [id, from, error]);
    const row = r.rows[0] ?? (await this.get(id));
    if (!row) throw new ApiError("not_found", "Payout not found");
    return row;
  }

  /** Worker hook: finish payouts a crash (or a lost API call) left behind. Throttled. */
  async reconcile(): Promise<void> {
    if (Date.now() - this.#lastReconcile < 3_000) return;
    this.#lastReconcile = Date.now();
    const r = await this.d.pool.query<{ id: string; state: PayoutState }>(
      "select id, state from creator_payouts where state = 'sending' or (state = 'requested' and created_at < now() - make_interval(secs => $1)) order by created_at limit 20",
      [(this.d.staleRequestedMs ?? 15_000) / 1000],
    );
    for (const p of r.rows) {
      try {
        let row = await this.get(p.id);
        if (row?.state === "requested") row = await this.start(row);
        if (row?.state === "sending") await this.progress(row, false);
      } catch (e) {
        console.warn("[executor] creator payout reconcile:", e instanceof Error ? e.message : String(e));
      }
    }
  }
}

async function failIn(db: Queryable, id: string, error: string): Promise<PayoutRow> {
  const r = await db.query<PayoutRow>(`update creator_payouts set state = 'failed', error = $2, updated_at = now() where id = $1 returning ${COLS}`, [id, error]);
  return r.rows[0]!;
}

function view(row: PayoutRow): PayoutView {
  return { id: row.id, amount: row.amount_micros, state: row.state, signature: row.signature };
}
