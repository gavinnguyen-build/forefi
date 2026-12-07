import { PrivyClient } from "@privy-io/node";
import type { Queryable } from "../db.js";
import { getActiveGrant, getWallet } from "../db.js";
import type { LookupResolver } from "./inspect.js";
import { type CanSign, guardTransaction, type Signer, SignerUnavailable } from "./types.js";

/** The one Privy call we need; tests replace it. */
export interface PrivySigning {
  signTransaction(walletId: string, txBase64: string): Promise<string>;
}

/**
 * docs/venues/privy.md "Server signing": signTransaction only — we broadcast
 * ourselves so the signature is in the DB before anything is sent.
 */
export function createPrivySigning(cfg: { appId: string; appSecret: string; authorizationPrivateKey: string }): PrivySigning {
  const client = new PrivyClient({ appId: cfg.appId, appSecret: cfg.appSecret });
  return {
    async signTransaction(walletId, txBase64) {
      const res = (await client
        .wallets()
        .solana()
        .signTransaction(walletId, {
          transaction: txBase64,
          authorization_context: { authorization_private_keys: [cfg.authorizationPrivateKey] },
        })) as unknown as { signed_transaction?: string; signedTransaction?: string };
      const signed = res.signed_transaction ?? res.signedTransaction;
      if (!signed) throw new Error("Privy returned no signed transaction");
      return signed;
    },
  };
}

export const ONE_TAP_OFF = "one-tap with real money is off (ONE_TAP_REAL_MONEY)";

/**
 * Signs through the signer the user added to their embedded wallet (one-tap trading).
 * Does nothing unless `realMoney` is on (config ONE_TAP_REAL_MONEY, default off).
 */
export class PrivySigner implements Signer {
  readonly name = "privy";
  private readonly realMoney: boolean;
  constructor(
    private readonly db: Queryable,
    private readonly privy: PrivySigning,
    private readonly lookup: LookupResolver,
    opts: { realMoney: boolean } = { realMoney: false },
  ) {
    this.realMoney = opts.realMoney === true;
  }

  async canSign(userId: string): Promise<CanSign> {
    if (!this.realMoney) return { ok: false, reason: ONE_TAP_OFF };
    const grant = await getActiveGrant(this.db, userId);
    if (!grant) return { ok: false, reason: "no active one-tap grant" };
    const wallet = await getWallet(this.db, userId);
    if (!wallet?.privy_wallet_id) return { ok: false, reason: "wallet has no signer id" };
    return { ok: true };
  }

  async sign(userId: string, wallet: string, txBase64: string, allowlist: readonly string[]): Promise<string> {
    if (!this.realMoney) throw new SignerUnavailable(ONE_TAP_OFF);
    await guardTransaction(this.db, this.lookup, this.name, userId, wallet, txBase64, allowlist);
    // Checked again here, at signing time: a revoked or expired grant must never sign.
    if (!(await getActiveGrant(this.db, userId))) throw new SignerUnavailable("no active one-tap grant");
    const row = await getWallet(this.db, userId);
    if (!row || row.address !== wallet || !row.privy_wallet_id) throw new SignerUnavailable("wallet is not delegated");
    try {
      return await this.privy.signTransaction(row.privy_wallet_id, txBase64);
    } catch (err) {
      // Policy denials and provider errors both mean: ask the device instead.
      // Message only (never the error object, which can carry request headers), and bounded.
      throw new SignerUnavailable(`privy: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
    }
  }
}
