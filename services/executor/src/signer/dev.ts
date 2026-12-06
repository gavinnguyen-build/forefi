import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import type { Queryable } from "../db.js";
import { getWallet } from "../db.js";
import { decodeTx } from "../tx.js";
import type { LookupResolver } from "./inspect.js";
import { type CanSign, guardTransaction, type Signer, SignerUnavailable } from "./types.js";

/**
 * Development only: signs with a developer's own solana-keygen keypair, and
 * only for the one user whose wallet IS that keypair. Never a user key.
 */
export class DevKeypairSigner implements Signer {
  readonly name = "dev-keypair";
  private readonly address: string;
  constructor(
    private readonly db: Queryable,
    private readonly keypair: Keypair,
    private readonly lookup: LookupResolver,
  ) {
    this.address = keypair.publicKey.toBase58();
  }

  get publicKey(): string {
    return this.address;
  }

  async canSign(userId: string): Promise<CanSign> {
    const wallet = await getWallet(this.db, userId);
    return wallet?.address === this.address ? { ok: true } : { ok: false, reason: "not the dev wallet" };
  }

  async sign(userId: string, wallet: string, txBase64: string, allowlist: readonly string[]): Promise<string> {
    if (wallet !== this.address) throw new SignerUnavailable("not the dev wallet");
    await guardTransaction(this.db, this.lookup, this.name, userId, wallet, txBase64, allowlist);
    const tx = decodeTx(txBase64);
    tx.sign([this.keypair]);
    return Buffer.from(tx.serialize()).toString("base64");
  }
}

/** null unless FOREFI_DEV_SIGNER_KEYPAIR is set and we are not in production. */
export function createDevSigner(
  db: Queryable,
  lookup: LookupResolver,
  cfg: { production: boolean; devSignerKeypairPath?: string },
): DevKeypairSigner | null {
  if (cfg.production || !cfg.devSignerKeypairPath) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(cfg.devSignerKeypairPath, "utf8"));
  } catch {
    // Never surface the parser's message: it quotes the start of the file (key material).
    raw = null;
  }
  if (!Array.isArray(raw) || raw.length !== 64) throw new Error("FOREFI_DEV_SIGNER_KEYPAIR is not a solana-keygen file");
  return new DevKeypairSigner(db, Keypair.fromSecretKey(Uint8Array.from(raw as number[])), lookup);
}
