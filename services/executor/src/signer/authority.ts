/**
 * Forefi's pm-AMM market authority ("resolver key", docs/DECISIONS.md D1).
 *
 * Every Forefi crew market is created with this key as `market.authority` / `group.authority`
 * so that the resolver keeper can always resolve or cancel it, while the user who opens the
 * market funds the seed from their own wallet. This module is the ONLY place that holds the
 * key (env `PM_AMM_RESOLVER_KEY`, loaded by the executor; never logged, never stored in the DB).
 *
 * For pm-AMM ("create" / "settle") the key never signs anything that moves money. Before every
 * such signature `checkAuthorityTx` requires, independent of who built the transaction:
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
 *
 * The one money-moving kind is "creator_payout" (docs/DECISIONS.md D5): paying a creator the
 * earnings the ledger says they are owed, from Forefi's own USDC account to the creator's own
 * wallet. `checkCreatorPayoutTx` allows exactly, and nothing else:
 *  - no lookup tables; the authority is the fee payer and the ONLY signer;
 *  - ComputeBudget SetComputeUnitLimit / SetComputeUnitPrice (priority fee ≤ 0.001 SOL);
 *  - at most one ATA CreateIdempotent: payer = authority, account = the USDC ATA of the expected
 *    recipient, owner = the expected recipient, mint = USDC, System + Token programs;
 *  - exactly one Token-program transferChecked: source = the authority's USDC ATA, mint = USDC,
 *    destination = the expected recipient's USDC ATA, owner = authority (no multisig signers),
 *    amount = exactly the ledger amount, decimals = 6.
 * The caller passes the recipient from the `wallets` table and the amount from the ledger row;
 * nothing in the transaction itself can choose them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { decodeTx } from "../tx.js";
import { ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM } from "./inspect.js";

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

/** What a creator payout must be — from the ledger row and the `wallets` table, never from the tx. */
export interface CreatorPayoutExpect {
  /** The creator's registered wallet (owner of the destination token account). */
  recipient: string;
  /** Exact amount, USDC base units. */
  amount: bigint;
  /** USDC mint. */
  mint: string;
  decimals: number;
}

const TRANSFER_CHECKED = 12;
const ATA_CREATE_IDEMPOTENT = 1;

export function checkCreatorPayoutTx(txBase64: string, authority: string, expect: CreatorPayoutExpect): AuthorityCheck {
  const names: string[] = [];
  const no = (reason: string): AuthorityCheck => ({ ok: false, reason, instructions: names });
  let tx: VersionedTransaction;
  try {
    tx = decodeTx(txBase64);
  } catch {
    return no("not a transaction");
  }
  if (expect.amount <= 0n) return no("amount must be positive");
  let recipientKey: PublicKey;
  let mintKey: PublicKey;
  try {
    recipientKey = new PublicKey(expect.recipient);
    mintKey = new PublicKey(expect.mint);
  } catch {
    return no("bad recipient or mint");
  }
  if (expect.recipient === authority) return no("the authority cannot pay itself");
  const msg = tx.message;
  if (msg.addressTableLookups.length > 0) return no("address lookup tables are not allowed");
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  if (keys[0] !== authority) return no("the authority must pay the fee of a creator payout");
  if (msg.header.numRequiredSignatures !== 1) return no("the authority must be the only signer");
  const sourceAta = getAssociatedTokenAddressSync(mintKey, new PublicKey(authority), true).toBase58();
  const destAta = getAssociatedTokenAddressSync(mintKey, recipientKey, true).toBase58();

  let unitLimit = 200_000n;
  let unitPrice = 0n;
  let transfers = 0;
  let creates = 0;
  for (const ix of msg.compiledInstructions) {
    const program = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const acc = ix.accountKeyIndexes.map((i) => keys[i]);
    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (acc.length) return no("compute budget instruction with accounts");
      if (data[0] === 2 && data.length === 5) unitLimit = BigInt(data.readUInt32LE(1));
      else if (data[0] === 3 && data.length === 9) unitPrice = data.readBigUInt64LE(1);
      else return no("unsupported compute budget instruction");
      continue;
    }
    if (program === ATA_PROGRAM) {
      if (++creates > 1) return no("more than one associated token instruction");
      if (!(data.length === 1 && data[0] === ATA_CREATE_IDEMPOTENT)) return no("only CreateIdempotent is allowed");
      // payer, associated account, wallet (owner), mint, system program, token program
      if (acc.length !== 6) return no("associated token instruction has the wrong accounts");
      if (acc[0] !== authority) return no("associated token payer must be the authority");
      if (acc[1] !== destAta) return no("associated token account is not the recipient's");
      if (acc[2] !== expect.recipient) return no("associated token owner is not the recipient");
      if (acc[3] !== expect.mint) return no("wrong mint");
      if (acc[4] !== SYSTEM_PROGRAM || acc[5] !== TOKEN_PROGRAM) return no("associated token instruction has the wrong programs");
      names.push("ata_create_idempotent");
      continue;
    }
    if (program === TOKEN_PROGRAM) {
      if (++transfers > 1) return no("more than one token instruction");
      if (data.length !== 10 || data[0] !== TRANSFER_CHECKED) return no("only transferChecked is allowed");
      // source, mint, destination, owner — no multisig signers
      if (acc.length !== 4) return no("transferChecked has the wrong accounts");
      if (acc[0] !== sourceAta) return no("source is not the authority's USDC account");
      if (acc[1] !== expect.mint) return no("wrong mint");
      if (acc[2] !== destAta) return no("destination is not the recipient's USDC account");
      if (acc[3] !== authority) return no("transfer owner must be the authority");
      if (data.readBigUInt64LE(1) !== expect.amount) return no("amount differs from the ledger");
      if (data[9] !== expect.decimals) return no("wrong decimals");
      names.push("transfer_checked");
      continue;
    }
    return no(`program ${program ?? "?"} is not allowed for a creator payout`);
  }
  if (transfers !== 1) return no("no transfer");
  if ((unitPrice * unitLimit) / 1_000_000n > MAX_PRIORITY_FEE_LAMPORTS) return no("priority fee too high");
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

  /** Adds the authority's signature to a creator payout after `checkCreatorPayoutTx` (docs/DECISIONS.md D5). */
  signCreatorPayout(txBase64: string, expect: CreatorPayoutExpect): string {
    const check = checkCreatorPayoutTx(txBase64, this.publicKey, expect);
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
