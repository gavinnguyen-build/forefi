/**
 * Withdraw USDC to an outside address. The transaction is ALWAYS returned for
 * on-device signing (CLAUDE.md #2): no backend signer is ever asked, and the
 * signers' own allowlist check would refuse this transfer anyway.
 */
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { formatUsd } from "@forefi/shared-types";
import type { BalanceService } from "./balance.js";
import type { DemoBook } from "./demo.js";
import { type Chain, PreflightError } from "./chain.js";
import { USDC_DECIMALS, USDC_MINT } from "./config.js";
import { findAudit, getWallet, getWithdrawal, insertAudit, insertWithdrawal, type Pool, sentWithdrawals, setWithdrawalStatus } from "./db.js";
import { ApiError, invalid, notFound } from "./errors.js";
import type { Publisher } from "./realtime.js";
import { messageHash, SignedTxMismatch, signatureOf, verifyWalletSignature } from "./tx.js";
import { createHash } from "node:crypto";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface WithdrawDeps {
  pool: Pool;
  /** Mainnet: withdrawals are real USDC. */
  chain: Chain;
  balance: BalanceService;
  publisher: Publisher;
  pollMs: number;
  /** How long POST …/signed waits for confirmation before answering "sent". */
  confirmWaitMs: number;
  /** Demo mode only (demo.ts): the demo user's withdrawals debit the paper ledger; nothing is sent. */
  demo?: DemoBook | null;
}

/** USDC transferChecked wallet → recipient, creating the recipient's token account if missing. */
export function buildWithdrawTx(wallet: string, toAddress: string, amount: bigint, blockhash: string): string {
  const owner = new PublicKey(wallet);
  const to = new PublicKey(toAddress);
  const mint = new PublicKey(USDC_MINT);
  const source = getAssociatedTokenAddressSync(mint, owner, true);
  const dest = getAssociatedTokenAddressSync(mint, to, true);
  const message = new TransactionMessage({
    payerKey: owner,
    recentBlockhash: blockhash,
    instructions: [createAssociatedTokenAccountIdempotentInstruction(owner, dest, to, mint), createTransferCheckedInstruction(source, mint, dest, owner, amount, USDC_DECIMALS)],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

export class WithdrawService {
  constructor(private readonly d: WithdrawDeps) {}

  /** POST /internal/withdraw */
  async create(input: { userId: string; amount: bigint; toAddress: string }): Promise<{ id: string; toSign: { base64: string; label: string }; demo?: true }> {
    const { pool } = this.d;
    if (input.amount <= 0n) throw invalid("Enter an amount");
    let to: PublicKey;
    try {
      to = new PublicKey(input.toAddress);
    } catch {
      throw invalid("That address doesn't look right");
    }
    if (this.d.demo && (await this.d.demo.isDemoUser(input.userId))) {
      const res = await this.d.demo.withdraw({ userId: input.userId, amount: input.amount, toAddress: to.toBase58() });
      await this.d.publisher.publish(input.userId, { type: "balance" });
      return res;
    }
    const wallet = await getWallet(pool, input.userId);
    if (!wallet) throw notFound("Wallet");
    if (to.toBase58() === wallet.address) throw invalid("That's your own address");
    await this.d.balance.invalidate(input.userId);
    const available = await this.d.balance.withdrawable(input.userId);
    if (available < input.amount) {
      const need = input.amount - available;
      throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: input.amount.toString() });
    }
    const blockhash = await this.d.chain.getLatestBlockhash();
    const base64 = buildWithdrawTx(wallet.address, to.toBase58(), input.amount, blockhash);
    const row = await insertWithdrawal(pool, input.userId, to.toBase58(), input.amount);
    // The withdrawals table has no column for the built transaction; its hash goes to the audit log.
    await insertAudit(pool, input.userId, "withdraw_built", { withdrawalId: row.id, toAddress: row.to_address, amount: input.amount.toString(), messageHash: messageHash(base64) });
    return { id: row.id, toSign: { base64, label: "Withdraw" } };
  }

  /** POST /internal/withdraw/:id/signed — broadcasts exactly the transaction that was built. */
  async signed(id: string, signedBase64: string, userId?: string): Promise<{ status: string; tx: string | null }> {
    const { pool, chain } = this.d;
    const row = await getWithdrawal(pool, id);
    if (!row || (userId !== undefined && row.user_id !== userId)) throw notFound("Withdrawal");
    if (row.status !== "awaiting_signature") return { status: row.status, tx: row.tx };
    const wallet = await getWallet(pool, row.user_id);
    if (!wallet) throw notFound("Wallet");
    const built = await findAudit(pool, "withdraw_built", "withdrawalId", id);
    let hash: string;
    try {
      hash = createHash("sha256").update(verifyWalletSignature(signedBase64, wallet.address)).digest("hex");
    } catch (err) {
      throw invalid(err instanceof SignedTxMismatch ? err.message : "Signed transaction is not valid");
    }
    if (!built || built.messageHash !== hash) throw invalid("signed transaction differs from the one that was built");

    const signature = signatureOf(signedBase64);
    // Status + signature are stored before the broadcast; the compare-and-set stops a double send.
    const sent = await setWithdrawalStatus(pool, id, "awaiting_signature", "sent", signature);
    if (!sent) {
      const cur = await getWithdrawal(pool, id);
      return { status: cur?.status ?? "sent", tx: cur?.tx ?? signature };
    }
    await insertAudit(pool, row.user_id, "withdraw_sent", { withdrawalId: id, signature, toAddress: row.to_address, amount: row.amount_micros.toString() });
    try {
      await chain.sendRaw(signedBase64);
    } catch (err) {
      if (err instanceof PreflightError) {
        await setWithdrawalStatus(pool, id, "sent", "failed");
        throw new ApiError("unavailable", "Withdrawal didn't go through. Nothing was sent.");
      }
      // Unknown outcome: stays 'sent'; reconcile() settles it from the chain.
      return { status: "sent", tx: signature };
    }
    const deadline = Date.now() + this.d.confirmWaitMs;
    while (Date.now() < deadline) {
      const status = await this.settle(id, row.user_id, signature);
      if (status !== "sent") return { status, tx: signature };
      await sleep(Math.max(this.d.pollMs, 50));
    }
    return { status: "sent", tx: signature };
  }

  private async settle(id: string, userId: string, signature: string): Promise<string> {
    const st = await this.d.chain.getSignatureStatus(signature).catch(() => null);
    if (!st || st.state === "pending" || st.state === "not_found") return "sent";
    const to = st.state === "confirmed" ? "done" : "failed";
    await setWithdrawalStatus(this.d.pool, id, "sent", to);
    await this.d.balance.invalidate(userId);
    await this.d.publisher.publish(userId, { type: "balance" });
    return to;
  }

  /** Worker hook: settle withdrawals that were sent but not yet confirmed. */
  async reconcile(): Promise<void> {
    for (const w of await sentWithdrawals(this.d.pool)) {
      if (!w.tx) continue;
      const status = await this.settle(w.id, w.user_id, w.tx);
      // A blockhash lives ~90 s; a tx unseen after 5 minutes can no longer land.
      if (status === "sent" && Date.now() - w.created_at.getTime() > 5 * 60_000) {
        const st = await this.d.chain.getSignatureStatus(w.tx).catch(() => null);
        if (st?.state === "not_found") await setWithdrawalStatus(this.d.pool, w.id, "sent", "failed");
      }
    }
  }
}
