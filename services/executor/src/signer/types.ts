import type { Queryable } from "../db.js";
import { insertAudit } from "../db.js";
import { inspectTransaction, type LookupResolver } from "./inspect.js";

export interface CanSign {
  ok: boolean;
  /** Why not, for the order event log. */
  reason?: string;
}

/**
 * Backend signing. Implementations must run `guardTransaction` first and must
 * never hold, log or persist a user's key (CLAUDE.md #1).
 */
export interface Signer {
  readonly name: string;
  canSign(userId: string): Promise<CanSign>;
  /** @returns the signed transaction, base64 */
  sign(userId: string, wallet: string, txBase64: string, allowlist: readonly string[]): Promise<string>;
}

/** The transaction is outside what a backend signer may sign → on-device signature needed. */
export class SignerRefused extends Error {
  constructor(readonly reason: string) {
    super(`signer refused: ${reason}`);
    this.name = "SignerRefused";
  }
}

/** The signer could not produce a signature right now (provider error, policy denial). */
export class SignerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignerUnavailable";
  }
}

/** Allowlist check shared by every backend signer; a refusal is written to audit_log. */
export async function guardTransaction(
  db: Queryable,
  lookup: LookupResolver,
  signerName: string,
  userId: string,
  wallet: string,
  txBase64: string,
  allowlist: readonly string[],
): Promise<void> {
  const res = await inspectTransaction(txBase64, { wallet, allowlist, lookup });
  if (res.ok) return;
  await insertAudit(db, userId, "sign_refused", { signer: signerName, reason: res.reason, programs: res.programs, wallet });
  throw new SignerRefused(res.reason ?? "not allowed");
}

/** First signer that can act for the user wins (dev keypair before Privy). */
export class SignerSet {
  constructor(private readonly signers: Signer[]) {}
  get names(): string[] {
    return this.signers.map((s) => s.name);
  }
  async pick(userId: string): Promise<{ signer: Signer } | { signer: null; reason: string }> {
    const reasons: string[] = [];
    for (const s of this.signers) {
      const can = await s.canSign(userId);
      if (can.ok) return { signer: s };
      reasons.push(`${s.name}: ${can.reason ?? "no"}`);
    }
    return { signer: null, reason: reasons.join("; ") || "no signer configured" };
  }
}
