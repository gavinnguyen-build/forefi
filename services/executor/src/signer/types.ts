import type { Chain } from "../chain.js";
import type { Queryable } from "../db.js";
import { insertAudit } from "../db.js";
import { checkSimulation, type DollarToken, type SpendRule } from "./guard.js";
import { inspectTransaction, type LookupResolver } from "./inspect.js";

export interface CanSign {
  ok: boolean;
  /** Why not, for the order event log. */
  reason?: string;
}

/**
 * A backend signer. The executor never calls `sign` directly: it goes through
 * `SignerSet.pick()` → `GuardedSigner`, which inspects and simulates first.
 * (The real signers also run `guardTransaction` themselves, as a second layer.)
 * Implementations must never hold, log or persist a user's key (CLAUDE.md #1).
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

/** The simulation shows the transaction taking more from the user than the action allows. Never offer it to the device. */
export class SpendViolation extends SignerRefused {
  constructor(reason: string) {
    super(reason);
    this.name = "SpendViolation";
  }
}

export interface GuardDeps {
  db: Queryable;
  lookup: LookupResolver;
  /** USDC + every venue payout token: what counts as the user's dollars. */
  dollarTokens: readonly DollarToken[];
}

export interface SignRequest {
  userId: string;
  wallet: string;
  txBase64: string;
  /** Venue program ids (adapter.programIds). */
  allowlist: readonly string[];
  /** The cluster the transaction is for; it is simulated there. */
  chain: Chain;
  rule: SpendRule;
}

/**
 * The only way the executor reaches a backend signer. Every signature goes
 * through (1) the instruction inspection and (2) the simulation guard, whatever
 * the signer implementation does itself.
 */
export class GuardedSigner {
  constructor(
    private readonly inner: Signer,
    private readonly g: GuardDeps,
  ) {}
  get name(): string {
    return this.inner.name;
  }

  async sign(req: SignRequest): Promise<string> {
    const refuse = async (reason: string, programs: string[], violation: boolean): Promise<never> => {
      await insertAudit(this.g.db, req.userId, "sign_refused", { signer: this.inner.name, reason, programs, wallet: req.wallet, action: req.rule.label });
      throw violation ? new SpendViolation(reason) : new SignerRefused(reason);
    };
    const res = await inspectTransaction(req.txBase64, { wallet: req.wallet, allowlist: req.allowlist, lookup: this.g.lookup });
    if (!res.ok || !res.accounts) return refuse(res.reason ?? "not allowed", res.programs, false);
    const sim = await checkSimulation({ chain: req.chain, wallet: req.wallet, txBase64: req.txBase64, accounts: res.accounts, signatures: res.signatures ?? 1, priorityFeeLamports: res.priorityFeeLamports ?? 0n, rule: req.rule, dollarTokens: this.g.dollarTokens });
    if (!sim.ok) return refuse(sim.reason, res.programs, sim.violation);
    return this.inner.sign(req.userId, req.wallet, req.txBase64, req.allowlist);
  }
}

/** First signer that can act for the user wins (dev keypair before Privy). Hands out guarded signers only. */
export class SignerSet {
  constructor(
    private readonly signers: Signer[],
    private readonly guard: GuardDeps,
  ) {}
  get names(): string[] {
    return this.signers.map((s) => s.name);
  }
  async pick(userId: string): Promise<{ signer: GuardedSigner } | { signer: null; reason: string }> {
    const reasons: string[] = [];
    for (const s of this.signers) {
      const can = await s.canSign(userId);
      if (can.ok) return { signer: new GuardedSigner(s, this.guard) };
      reasons.push(`${s.name}: ${can.reason ?? "no"}`);
    }
    return { signer: null, reason: reasons.join("; ") || "no signer configured" };
  }
}
