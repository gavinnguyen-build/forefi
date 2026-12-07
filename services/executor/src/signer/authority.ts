/**
 * Forefi's pm-AMM market authority ("resolver key", docs/DECISIONS.md D1).
 *
 * Every Forefi crew market is created with this key as `market.authority` / `group.authority`
 * so that the resolver keeper can always resolve or cancel it, while the user who opens the
 * market funds the seed from their own wallet. This module is the ONLY place that holds the
 * key (env `PM_AMM_RESOLVER_KEY`, loaded by the executor; never logged, never stored in the DB).
 *
 * The key never signs anything that moves money. Before every signature `checkAuthorityTx`
 * requires, independent of who built the transaction:
 *  - no address lookup tables (every account is visible), legacy or v0;
 *  - programs: ComputeBudget, pm-AMM, and (create only) the Associated Token program;
 *  - pm-AMM instructions only from the purpose's list:
 *      create: initialize_market, initialize_group_market, attach_leg_to_group, deposit_liquidity
 *      settle: resolve_market, resolve_group, resolve_group_leg, cancel_group_market
 *  - the authority appears ONLY as account #0 of initialize_market / initialize_group_market /
 *    attach_leg_to_group / resolve_market / resolve_group / cancel_group_market (and as fee payer
 *    for settle). In particular it is never the depositor of deposit_liquidity, never an ATA
 *    payer or owner, and no System / Token instruction can be present at all;
 *  - create: the user pays the network fee (fee payer ≠ authority). The authority only pays the
 *    rent of the accounts `initialize_*` creates (that is how the program is written).
 *  - ComputeBudget: only SetComputeUnitLimit / SetComputeUnitPrice, priority fee ≤ 0.001 SOL.
 * The co-signature for "create" is added only AFTER the user's own valid signature (orders.ts).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Keypair, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { decodeTx } from "../tx.js";
import { ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM } from "./inspect.js";

export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";

const disc = (name: string): string => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const IX = {
  initialize_market: disc("initialize_market"),
  initialize_group_market: disc("initialize_group_market"),
  attach_leg_to_group: disc("attach_leg_to_group"),
  deposit_liquidity: disc("deposit_liquidity"),
  resolve_market: disc("resolve_market"),
  resolve_group: disc("resolve_group"),
  resolve_group_leg: disc("resolve_group_leg"),
  cancel_group_market: disc("cancel_group_market"),
} as const;
type IxName = keyof typeof IX;
const NAME_OF = new Map<string, IxName>(Object.entries(IX).map(([k, v]) => [v, k as IxName]));

export type AuthorityPurpose = "create" | "settle";
const ALLOWED: Record<AuthorityPurpose, readonly IxName[]> = {
  create: ["initialize_market", "initialize_group_market", "attach_leg_to_group", "deposit_liquidity"],
  settle: ["resolve_market", "resolve_group", "resolve_group_leg", "cancel_group_market"],
};
/** Instructions in which the authority may appear — as account #0 only. */
const AUTHORITY_SLOT0: ReadonlySet<IxName> = new Set(["initialize_market", "initialize_group_market", "attach_leg_to_group", "resolve_market", "resolve_group", "cancel_group_market"]);
/** 0.001 SOL. */
export const MAX_PRIORITY_FEE_LAMPORTS = 1_000_000n;

export interface AuthorityCheck {
  ok: boolean;
  reason?: string;
  /** pm-AMM instruction names, in order (for the audit log). */
  instructions: string[];
}

export function checkAuthorityTx(txBase64: string, authority: string, purpose: AuthorityPurpose, programId = PM_AMM_PROGRAM_ID): AuthorityCheck {
  const names: string[] = [];
  const no = (reason: string): AuthorityCheck => ({ ok: false, reason, instructions: names });
  let tx: VersionedTransaction;
  try {
    tx = decodeTx(txBase64);
  } catch {
    return no("not a transaction");
  }
  const msg = tx.message;
  if (msg.addressTableLookups.length > 0) return no("address lookup tables are not allowed");
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  const required = msg.header.numRequiredSignatures;
  const authIdx = keys.indexOf(authority);
  if (authIdx < 0 || authIdx >= required) return no("authority is not a signer of this transaction");
  if (purpose === "create" && authIdx === 0) return no("the user pays the network fee of a create transaction");

  let unitLimit = 200_000n;
  let unitPrice = 0n;
  let pmIxs = 0;
  for (const ix of msg.compiledInstructions) {
    const program = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const accounts = ix.accountKeyIndexes;
    const authorityAt = accounts.flatMap((a, pos) => (a === authIdx ? [pos] : []));
    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (authorityAt.length) return no("compute budget instruction references the authority");
      if (data[0] === 2 && data.length === 5) unitLimit = BigInt(data.readUInt32LE(1));
      else if (data[0] === 3 && data.length === 9) unitPrice = data.readBigUInt64LE(1);
      else return no("unsupported compute budget instruction");
      continue;
    }
    if (program === ATA_PROGRAM && purpose === "create") {
      if (authorityAt.length) return no("associated token instruction references the authority");
      // CreateIdempotent (1) / Create (0) only — the payer is the user (checked: not the authority).
      if (!(data.length === 0 || data[0] === 0 || data[0] === 1)) return no("unsupported associated token instruction");
      continue;
    }
    if (program !== programId) return no(`program ${program ?? "?"} is not allowed for the market authority`);
    const name = NAME_OF.get(data.subarray(0, 8).toString("hex"));
    if (!name || !ALLOWED[purpose].includes(name)) return no(`pm-AMM instruction not allowed for ${purpose}`);
    names.push(name);
    pmIxs++;
    if (authorityAt.length) {
      if (!AUTHORITY_SLOT0.has(name)) return no(`authority may not appear in ${name}`);
      if (authorityAt.some((p) => p !== 0)) return no(`authority may only be account #0 of ${name}`);
    }
  }
  if (pmIxs === 0) return no("no pm-AMM instruction");
  if (authIdx === 0 && (unitPrice * unitLimit) / 1_000_000n > MAX_PRIORITY_FEE_LAMPORTS) return no("priority fee too high");
  return { ok: true, instructions: names };
}

export class AuthorityRefused extends Error {
  constructor(readonly reason: string) {
    super(`market authority refused to sign: ${reason}`);
    this.name = "AuthorityRefused";
  }
}

/**
 * Accepts the secret as a JSON array of 64 numbers (solana-keygen file content), a base58
 * 64-byte secret, or a path to a solana-keygen file. Errors never quote the input.
 */
export function loadAuthorityKeypair(value: string): Keypair {
  const v = value.trim();
  try {
    let raw = v;
    if (!v.startsWith("[") && existsSync(v)) raw = readFileSync(v, "utf8").trim();
    const bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw) as number[]) : bs58.decode(raw);
    if (bytes.length !== 64) throw new Error("length");
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error("PM_AMM_RESOLVER_KEY is not a valid Solana secret key (JSON array, base58, or keygen file path)");
  }
}

export class AuthoritySigner {
  readonly publicKey: string;
  readonly #keypair: Keypair;
  constructor(
    keypair: Keypair,
    private readonly programId = PM_AMM_PROGRAM_ID,
  ) {
    this.#keypair = keypair;
    this.publicKey = keypair.publicKey.toBase58();
  }

  /** Adds the authority's signature to `txBase64` (other signatures are kept) after `checkAuthorityTx`. */
  sign(txBase64: string, purpose: AuthorityPurpose): string {
    const check = checkAuthorityTx(txBase64, this.publicKey, purpose, this.programId);
    if (!check.ok) throw new AuthorityRefused(check.reason ?? "not allowed");
    const tx = decodeTx(txBase64);
    tx.sign([this.#keypair]);
    return Buffer.from(tx.serialize()).toString("base64");
  }

  /** Never print the key. */
  toJSON(): { publicKey: string } {
    return { publicKey: this.publicKey };
  }
}

export function signatureOfSigner(signedBase64: string, signer: string): string | null {
  const tx = decodeTx(signedBase64);
  const idx = tx.message.staticAccountKeys.findIndex((k) => k.equals(new PublicKey(signer)));
  const sig = idx >= 0 ? tx.signatures[idx] : undefined;
  return !sig || sig.every((b) => b === 0) ? null : bs58.encode(sig);
}
