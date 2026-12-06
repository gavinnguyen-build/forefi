import { createHash, createPublicKey, verify } from "node:crypto";
import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Decodes a base64 wire transaction (legacy or v0). */
export function decodeTx(base64: string): VersionedTransaction {
  return VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
}

/** null when the first signer (fee payer) has not signed yet — e.g. a venue co-signs at submission. */
export function signatureOrNull(signedBase64: string): string | null {
  const sig = decodeTx(signedBase64).signatures[0];
  return !sig || sig.every((b) => b === 0) ? null : bs58.encode(sig);
}

export function blockhashOf(base64: string): string {
  return decodeTx(base64).message.recentBlockhash;
}

/** A transaction's id is its first signature — known before it is sent. */
export function signatureOf(signedBase64: string): string {
  const sig = decodeTx(signedBase64).signatures[0];
  if (!sig || sig.every((b) => b === 0)) throw new Error("transaction is not signed");
  return bs58.encode(sig);
}

function ed25519Verify(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean {
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]), format: "der", type: "spki" });
  return verify(null, message, key, signature);
}

export class SignedTxMismatch extends Error {}

/**
 * Checks a signed transaction: every required signature present and a valid
 * signature from `wallet`. `allowPartial` skips the "fully signed" part for
 * flows where a third party co-signs after us.
 * @returns the serialized message that was signed
 */
export function verifyWalletSignature(signedBase64: string, wallet: string, allowPartial = false): Buffer {
  let signed: VersionedTransaction;
  try {
    signed = decodeTx(signedBase64);
  } catch {
    throw new SignedTxMismatch("not a transaction");
  }
  const msg = signed.message.serialize();
  const required = signed.message.header.numRequiredSignatures;
  const keys = signed.message.staticAccountKeys;
  const idx = keys.findIndex((k) => k.toBase58() === wallet);
  if (idx < 0 || idx >= required) throw new SignedTxMismatch("wallet is not a signer of this transaction");
  if (!allowPartial) {
    for (let i = 0; i < required; i++) {
      const sig = signed.signatures[i];
      if (!sig || sig.every((b) => b === 0)) throw new SignedTxMismatch("transaction is not fully signed");
    }
  }
  const walletKey = keys[idx];
  const walletSig = signed.signatures[idx];
  if (!walletKey || !walletSig || !ed25519Verify(msg, walletSig, walletKey.toBytes())) {
    throw new SignedTxMismatch("wallet signature is not valid");
  }
  return Buffer.from(msg);
}

/**
 * Checks that `signedBase64` is exactly the transaction we built (same message
 * bytes), fully signed, with a valid signature from `wallet`. The executor
 * never broadcasts bytes it did not build itself.
 */
export function verifySigned(unsignedBase64: string, signedBase64: string, wallet: string, allowPartial = false): void {
  let unsigned: VersionedTransaction;
  try {
    unsigned = decodeTx(unsignedBase64);
  } catch {
    throw new SignedTxMismatch("not a transaction");
  }
  const msg = verifyWalletSignature(signedBase64, wallet, allowPartial);
  if (Buffer.compare(msg, Buffer.from(unsigned.message.serialize())) !== 0) {
    throw new SignedTxMismatch("signed transaction differs from the one that was built");
  }
}

export function messageHash(base64: string): string {
  return createHash("sha256").update(decodeTx(base64).message.serialize()).digest("hex");
}
