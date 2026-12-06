/**
 * Read-only inspection of a serialized Solana transaction, dependency-free.
 * Used to fill `UnsignedTx.programs` (session-signer allowlist check) from
 * the bytes the venue actually returned instead of trusting a static list.
 * Nothing here signs or modifies a transaction.
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)]! + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

export interface TxSummary {
  version: "legacy" | 0;
  numRequiredSignatures: number;
  /** First `numRequiredSignatures` static keys. */
  signers: string[];
  /** Which signature slots are already filled (non-zero). */
  signed: boolean[];
  /** Unique program ids of the top-level instructions, in order of first use. */
  programs: string[];
  recentBlockhash: string;
}

/**
 * Parses legacy and v0 transactions. Returns undefined for anything else
 * (e.g. the "v1" format World can return) or malformed input.
 * Top-level program ids are always static keys — the runtime forbids loading
 * a program id from an address lookup table — so no RPC call is needed.
 */
export function inspectTransaction(base64: string): TxSummary | undefined {
  try {
    const buf = Uint8Array.from(Buffer.from(base64, "base64"));
    let o = 0;
    const u8 = (): number => {
      const b = buf[o++];
      if (b === undefined) throw new Error("eof");
      return b;
    };
    const compact = (): number => {
      let v = 0;
      for (let shift = 0; shift < 21; shift += 7) {
        const b = u8();
        v |= (b & 0x7f) << shift;
        if (!(b & 0x80)) return v;
      }
      throw new Error("bad compact-u16");
    };
    const take = (n: number): Uint8Array => {
      if (o + n > buf.length) throw new Error("eof");
      const s = buf.subarray(o, o + n);
      o += n;
      return s;
    };

    const nSigs = compact();
    const signed: boolean[] = [];
    for (let i = 0; i < nSigs; i++) signed.push(take(64).some((b) => b !== 0));

    let version: "legacy" | 0 = "legacy";
    const first = buf[o];
    if (first === undefined) return undefined;
    if (first & 0x80) {
      if ((first & 0x7f) !== 0) return undefined;
      version = 0;
      o++;
    }
    const numRequiredSignatures = u8();
    u8();
    u8();
    const nKeys = compact();
    const keys: string[] = [];
    for (let i = 0; i < nKeys; i++) keys.push(base58Encode(take(32)));
    const recentBlockhash = base58Encode(take(32));
    const nIx = compact();
    const programs: string[] = [];
    for (let i = 0; i < nIx; i++) {
      const pid = keys[u8()];
      if (pid === undefined) return undefined;
      if (!programs.includes(pid)) programs.push(pid);
      take(compact());
      take(compact());
    }
    if (numRequiredSignatures !== nSigs || numRequiredSignatures > keys.length) return undefined;
    return { version, numRequiredSignatures, signers: keys.slice(0, numRequiredSignatures), signed, programs, recentBlockhash };
  } catch {
    return undefined;
  }
}
