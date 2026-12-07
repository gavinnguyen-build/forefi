/**
 * Sign → record → send → confirm, inline, for the small flows that are not
 * orders (redeem, resolve, sweep). Uses the same guarded signers as orders.
 */
import type { BuildResult, VenueAdapter } from "@forefi/shared-types";
import type { Chain } from "./chain.js";
import { PreflightError } from "./chain.js";
import type { Timing } from "./config.js";
import { insertAudit, type Pool } from "./db.js";
import { ApiError } from "./errors.js";
import type { SpendRule } from "./signer/guard.js";
import { SignerRefused, type SignerSet, SignerUnavailable } from "./signer/types.js";
import { SignedTxMismatch, signatureOrNull, verifySigned } from "./tx.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DirectDeps {
  pool: Pool;
  signers: SignerSet;
  timing: Timing;
}

export class DirectExec {
  constructor(private readonly d: DirectDeps) {}

  /** Signs with the user's one-tap signer; an on-device-only user gets a clear error. */
  async sign(userId: string, wallet: string, txBase64: string, allowlist: readonly string[], chain: Chain, rule: SpendRule, allowPartial = false): Promise<string> {
    const picked = await this.d.signers.pick(userId);
    if (!picked.signer) throw new ApiError("unavailable", "One-tap trading is off for this account");
    try {
      const signed = await picked.signer.sign({ userId, wallet, txBase64, allowlist, chain, rule });
      verifySigned(txBase64, signed, wallet, allowPartial);
      return signed;
    } catch (err) {
      if (err instanceof SignerRefused || err instanceof SignerUnavailable || err instanceof SignedTxMismatch) {
        // The guard's reason names programs/rules only (never key material); without it a refusal is undebuggable.
        console.warn(`[executor] ${picked.signer.name} refused a direct transaction for user ${userId}: ${err.message}`);
        throw new ApiError("unavailable", "This couldn't be done automatically");
      }
      throw err;
    }
  }

  async confirm(chain: Chain, signature: string): Promise<void> {
    const deadline = Date.now() + this.d.timing.confirmTimeoutMs;
    for (;;) {
      const st = await chain.getSignatureStatus(signature);
      if (st.state === "confirmed") return;
      if (st.state === "failed") throw new ApiError("unavailable", "The transaction didn't go through");
      if (Date.now() > deadline) throw new ApiError("unavailable", "Still processing — try again shortly");
      await sleep(Math.max(this.d.timing.pollMs, 50));
    }
  }

  /** @returns the signature of the last transaction */
  async run(p: { userId: string; wallet: string; built: BuildResult; adapter: VenueAdapter; chain: Chain; rule: SpendRule; action: string; detail?: Record<string, unknown> }): Promise<string> {
    let last = "";
    for (const tx of p.built.txs) {
      const viaVenue = tx.submitVia === "venue" && !!p.adapter.submit;
      const signed = await this.sign(p.userId, p.wallet, tx.base64, p.adapter.programIds, p.chain, p.rule, viaVenue);
      let signature = signatureOrNull(signed);
      // Recorded before the broadcast (CLAUDE.md #6).
      await insertAudit(this.d.pool, p.userId, p.action, { ...p.detail, signature, label: tx.label });
      try {
        if (viaVenue) signature = (await p.adapter.submit!(signed, p.built)).signature ?? signature;
        else await p.chain.sendRaw(signed);
      } catch (err) {
        if (err instanceof PreflightError) throw new ApiError("unavailable", "The transaction didn't go through");
        throw err;
      }
      if (!signature) throw new ApiError("unavailable", "Still processing — try again shortly");
      await this.confirm(p.chain, signature);
      last = signature;
    }
    return last;
  }
}
