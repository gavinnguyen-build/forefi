/**
 * Transaction inspection before any backend signature (CLAUDE.md #2).
 *
 * Rules:
 *  1. every top-level instruction's program id must be on the allowlist
 *     (the venue's `programIds` + ComputeBudget / ATA / Token / Token-2022 / System);
 *  2. a System or SPL instruction that moves value (transfer, delegate approval,
 *     account close, account funding) may only target the user's own accounts or
 *     an account that a venue program's instruction in the same transaction uses;
 *  3. instructions that hand over control (System Assign, SPL SetAuthority, …) and
 *     anything we cannot classify are refused;
 *  4. the transaction must contain at least one venue-program instruction (a
 *     compute-budget-only or transfer-only transaction is never signed), must not
 *     use a durable nonce (it would never expire, so a rebuild could double-spend),
 *     and its priority fee is capped when the user pays the network fee;
 *  5. the Associated Token program may only create accounts for the user or for
 *     an account a venue instruction uses (no rent paid for a stranger).
 * Address-lookup-table accounts are resolved first, so nothing can hide in one.
 * Bytes that do not re-serialize to themselves are refused, so the signer
 * cannot be shown something this inspection read differently.
 *
 * NOT covered (docs/SECURITY_REVIEW.md): what an allowlisted venue program does
 * with the accounts it is given. A venue instruction is trusted as built.
 */
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { type AddressLookupTableAccount, type MessageAccountKeys, PublicKey } from "@solana/web3.js";
import { decodeTx } from "../tx.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export const BASE_PROGRAMS: readonly string[] = [SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, ATA_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM];

/** Loads lookup tables; a table that cannot be loaded must be left out of the result. */
export type LookupResolver = (tables: PublicKey[]) => Promise<AddressLookupTableAccount[]>;

export interface InspectOptions {
  /** The user's wallet (must be a signer of the transaction). */
  wallet: string;
  /** Venue program ids (adapter.programIds). The base programs are always added. */
  allowlist: readonly string[];
  lookup: LookupResolver;
}

export interface Inspection {
  ok: boolean;
  reason?: string;
  /** Distinct top-level program ids, in order of first use. */
  programs: string[];
  /** When ok: every account of the transaction, lookup tables resolved. */
  accounts?: string[];
  /** When ok: how many signatures the transaction needs. */
  signatures?: number;
  /** When ok: priority fee (lamports) the user pays as fee payer; 0 when someone else pays the network fee. */
  priorityFeeLamports?: bigint;
}

interface Ix {
  program: string;
  accounts: string[];
  data: Uint8Array;
}

// SPL Token / Token-2022 instruction tags.
const T_TRANSFER = 3;
const T_APPROVE = 4;
const T_CLOSE_ACCOUNT = 9;
const T_TRANSFER_CHECKED = 12;
const T_APPROVE_CHECKED = 13;
const T_TRANSFER_FEE_EXT = 26;
/** Token instructions that cannot move the user's funds to someone else. */
const TOKEN_HARMLESS = new Set([
  0, // InitializeMint
  1, // InitializeAccount
  5, // Revoke
  7, // MintTo
  8, // Burn
  10, // FreezeAccount
  11, // ThawAccount
  14, // MintToChecked
  15, // BurnChecked
  16, // InitializeAccount2
  17, // SyncNative
  18, // InitializeAccount3
  20, // InitializeMint2
  21, // GetAccountDataSize
  22, // InitializeImmutableOwner
  23, // AmountToUiAmount
  24, // UiAmountToAmount
]);

// System program instruction tags (u32 LE).
const S_CREATE_ACCOUNT = 0;
const S_TRANSFER = 2;
const S_CREATE_ACCOUNT_WITH_SEED = 3;
const S_TRANSFER_WITH_SEED = 11;

// ComputeBudget instruction tags (u8).
const CB_REQUEST_HEAP_FRAME = 1;
const CB_SET_UNIT_LIMIT = 2;
const CB_SET_UNIT_PRICE = 3;
const CB_SET_LOADED_DATA_LIMIT = 4;
/** The runtime's ceiling; assumed when the transaction sets no limit itself. */
const MAX_COMPUTE_UNITS = 1_400_000n;
/** Most a backend-signed transaction may tip validators out of the user's SOL (0.01 SOL). */
export const MAX_PRIORITY_FEE_LAMPORTS = 10_000_000n;

function refuse(reason: string, programs: string[]): Inspection {
  return { ok: false, reason, programs };
}

export async function inspectTransaction(txBase64: string, opts: InspectOptions): Promise<Inspection> {
  const programs: string[] = [];
  let message;
  try {
    // Unknown message versions (anything but legacy / v0) throw here → refused.
    const raw = Buffer.from(txBase64, "base64");
    const tx = decodeTx(txBase64);
    if (Buffer.compare(Buffer.from(tx.serialize()), raw) !== 0) return refuse("transaction is not canonically encoded", programs);
    message = tx.message;
  } catch {
    return refuse("not a decodable transaction", programs);
  }

  // Resolve address lookup tables before looking at anything.
  let keys: MessageAccountKeys;
  const lookups = message.addressTableLookups;
  if (lookups.length > 0) {
    let tables: AddressLookupTableAccount[];
    try {
      tables = await opts.lookup(lookups.map((l) => l.accountKey));
    } catch {
      return refuse("address lookup tables could not be loaded", programs);
    }
    const have = new Set(tables.map((t) => t.key.toBase58()));
    if (lookups.some((l) => !have.has(l.accountKey.toBase58()))) return refuse("address lookup table not found", programs);
    try {
      keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
    } catch {
      return refuse("address lookup table does not contain the referenced index", programs);
    }
  } else {
    keys = message.getAccountKeys();
  }

  const signerCount = message.header.numRequiredSignatures;
  const signerIdx = message.staticAccountKeys.findIndex((k) => k.toBase58() === opts.wallet);
  if (signerIdx < 0 || signerIdx >= signerCount) return refuse("wallet is not a signer of this transaction", programs);

  const ixs: Ix[] = [];
  for (const ci of message.compiledInstructions) {
    const program = keys.get(ci.programIdIndex)?.toBase58();
    if (!program) return refuse("instruction references an unknown program index", programs);
    const accounts: string[] = [];
    for (const idx of ci.accountKeyIndexes) {
      const k = keys.get(idx)?.toBase58();
      if (!k) return refuse("instruction references an unknown account index", programs);
      accounts.push(k);
    }
    if (!programs.includes(program)) programs.push(program);
    ixs.push({ program, accounts, data: ci.data });
  }
  if (ixs.length === 0) return refuse("transaction has no instructions", programs);

  const base = new Set(BASE_PROGRAMS);
  const venuePrograms = new Set(opts.allowlist.filter((p) => !base.has(p)));
  for (const p of programs) {
    if (!base.has(p) && !venuePrograms.has(p)) return refuse(`program ${p} is not on the allowlist`, programs);
  }

  // Nothing but base-program instructions (fees, transfers, account creation) is never a trade.
  if (!ixs.some((ix) => venuePrograms.has(ix.program))) return refuse("transaction has no venue instruction", programs);

  /** Accounts a venue program's instruction touches (vaults, escrows, order accounts…). */
  const venueAccounts = new Set<string>();
  for (const ix of ixs) if (venuePrograms.has(ix.program)) for (const a of ix.accounts) venueAccounts.add(a);

  const userPaysFee = message.staticAccountKeys[0]?.toBase58() === opts.wallet;
  let unitLimit: bigint | null = null;
  let unitPrice = 0n;

  const allKeys: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys.get(i);
    if (k) allKeys.push(k.toBase58());
  }
  const walletKey = new PublicKey(opts.wallet);
  let ownAtas: Set<string> | null = null;
  const ataFor = (mint: string, tokenProgram: string): string | null => {
    try {
      return getAssociatedTokenAddressSync(new PublicKey(mint), walletKey, true, new PublicKey(tokenProgram)).toBase58();
    } catch {
      return null;
    }
  };
  /** The user's associated token accounts for every key in the tx that could be a mint. */
  const ownTokenAccounts = (): Set<string> => {
    if (ownAtas) return ownAtas;
    ownAtas = new Set<string>();
    for (const k of allKeys) {
      for (const tp of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
        const ata = ataFor(k, tp);
        if (ata) ownAtas.add(ata);
      }
    }
    return ownAtas;
  };
  const destinationOk = (dest: string | undefined): boolean =>
    dest !== undefined && (dest === opts.wallet || venueAccounts.has(dest) || ownTokenAccounts().has(dest));

  for (const [n, ix] of ixs.entries()) {
    const at = `instruction ${n}`;
    if (ix.program === SYSTEM_PROGRAM) {
      if (ix.data.length < 4) return refuse(`${at}: malformed System instruction`, programs);
      const tag = Buffer.from(ix.data).readUInt32LE(0);
      switch (tag) {
        case S_TRANSFER:
        case S_CREATE_ACCOUNT:
        case S_CREATE_ACCOUNT_WITH_SEED:
          if (!destinationOk(ix.accounts[1])) return refuse(`${at}: System transfer to an address that is not the user's or a venue account`, programs);
          break;
        case S_TRANSFER_WITH_SEED:
          if (!destinationOk(ix.accounts[2])) return refuse(`${at}: System transfer to an address that is not the user's or a venue account`, programs);
          break;
        // AdvanceNonceAccount (durable nonce → never expires), Allocate (would put data on the
        // wallet account and brick it), Assign and everything else: refused.
        default:
          return refuse(`${at}: System instruction ${tag} is not allowed`, programs);
      }
    } else if (ix.program === TOKEN_PROGRAM || ix.program === TOKEN_2022_PROGRAM) {
      const tag = ix.data[0];
      if (tag === undefined) return refuse(`${at}: malformed token instruction`, programs);
      if (tag === T_TRANSFER || tag === T_APPROVE || tag === T_CLOSE_ACCOUNT) {
        // accounts: [source, destination | delegate, authority]
        if (!destinationOk(ix.accounts[1])) return refuse(`${at}: token transfer to an account that is not the user's or a venue account`, programs);
      } else if (tag === T_TRANSFER_CHECKED || tag === T_APPROVE_CHECKED) {
        // accounts: [source, mint, destination | delegate, authority]
        if (!destinationOk(ix.accounts[2])) return refuse(`${at}: token transfer to an account that is not the user's or a venue account`, programs);
      } else if (tag === T_TRANSFER_FEE_EXT) {
        // Token-2022 transfer-fee extension; sub-instruction 1 = TransferCheckedWithFee.
        if (ix.data[1] !== 1 || !destinationOk(ix.accounts[2])) return refuse(`${at}: token transfer to an account that is not the user's or a venue account`, programs);
      } else if (!TOKEN_HARMLESS.has(tag)) {
        return refuse(`${at}: token instruction ${tag} is not allowed`, programs);
      }
    } else if (ix.program === ATA_PROGRAM) {
      // Create (empty data or 0) / CreateIdempotent (1): [payer, account, owner, mint, system, token].
      const tag = ix.data.length === 0 ? 0 : ix.data[0];
      if (ix.data.length > 1 || (tag !== 0 && tag !== 1)) return refuse(`${at}: associated-token instruction ${tag} is not allowed`, programs);
      const [, account, owner] = ix.accounts;
      if (owner !== opts.wallet && !(account !== undefined && venueAccounts.has(account)) && !(owner !== undefined && venueAccounts.has(owner))) {
        return refuse(`${at}: token account created for an owner that is not the user or a venue account`, programs);
      }
    } else if (ix.program === COMPUTE_BUDGET_PROGRAM) {
      const data = Buffer.from(ix.data);
      const tag = data[0];
      if (tag === CB_SET_UNIT_LIMIT && data.length === 5) unitLimit = BigInt(data.readUInt32LE(1));
      else if (tag === CB_SET_UNIT_PRICE && data.length === 9) unitPrice = data.readBigUInt64LE(1);
      else if (!((tag === CB_REQUEST_HEAP_FRAME || tag === CB_SET_LOADED_DATA_LIMIT) && data.length === 5)) {
        return refuse(`${at}: compute-budget instruction ${tag ?? "?"} is not allowed`, programs);
      }
    }
    // The venue programs themselves are trusted as built (see the header).
  }

  // Priority fee = price (micro-lamports per unit) × unit limit; it comes out of the fee payer's SOL.
  let priorityFeeLamports = 0n;
  if (userPaysFee) {
    priorityFeeLamports = (unitPrice * (unitLimit ?? MAX_COMPUTE_UNITS) + 999_999n) / 1_000_000n;
    if (priorityFeeLamports > MAX_PRIORITY_FEE_LAMPORTS) return refuse(`priority fee of ${priorityFeeLamports} lamports is above the cap`, programs);
  }

  return { ok: true, programs, accounts: allKeys, signatures: signerCount, priorityFeeLamports };
}
