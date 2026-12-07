import type { Queryable } from "../db.js";
import { createDevSigner } from "./dev.js";
import type { LookupResolver } from "./inspect.js";
import { createPrivySigning, PrivySigner, type PrivySigning } from "./privy.js";
import type { Signer } from "./types.js";

export interface SignerConfig {
  production: boolean;
  devSignerKeypairPath?: string;
  privy?: { appId: string; appSecret: string; authorizationPrivateKey: string };
  oneTapRealMoney: boolean;
}

/**
 * The backend signers, in order (dev keypair before Privy). The Privy session signer is
 * only added when ONE_TAP_REAL_MONEY is on; with it off every user order goes to the device.
 */
export function backendSigners(
  cfg: SignerConfig,
  db: Queryable,
  lookup: LookupResolver,
  makePrivy: (c: NonNullable<SignerConfig["privy"]>) => PrivySigning = createPrivySigning,
): { signers: Signer[]; notes: string[] } {
  const signers: Signer[] = [];
  const notes: string[] = [];
  const dev = createDevSigner(db, lookup, cfg);
  if (dev) {
    signers.push(dev);
    notes.push(`DEV signer enabled for wallet ${dev.publicKey} (never in production)`);
  }
  if (cfg.privy && cfg.oneTapRealMoney) {
    signers.push(new PrivySigner(db, makePrivy(cfg.privy), lookup, { realMoney: true }));
    notes.push("one-tap with real money is ON: the Privy session signer signs inside each user's limits");
  } else if (cfg.privy) {
    notes.push("ONE_TAP_REAL_MONEY is off: the Privy session signer is not used; every order is confirmed on the device");
  }
  return { signers, notes };
}
