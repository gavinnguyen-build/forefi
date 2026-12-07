/**
 * Pre-sign simulation guard (CLAUDE.md #2). The inspection in inspect.ts only
 * sees top-level instructions; it cannot tell what an allowlisted venue program
 * does with the accounts it is given, and a venue API response is untrusted.
 * So before ANY backend signature the exact transaction is simulated (never
 * broadcast) and the user's own balances are compared before and after:
 *
 *  - dollar tokens (USDC + the venues' payout tokens) held in token accounts the
 *    user owns may shrink, in total, by at most `rule.maxDollarOut`;
 *  - any other token may only shrink when the rule allows it (a sell / redeem:
 *    one mint, at most `rule.maxOtherOut` units);
 *  - no token account of the user may change owner, gain or widen a delegate,
 *    change its close authority, or be closed while it holds wrapped SOL (an SPL
 *    balance that vanishes with its account was burned or moved and counts as leaving);
 *  - the wallet's SOL may drop only by the network fee (base fee per signature + the
 *    priority fee the transaction itself sets) plus the rent of the accounts it
 *    creates — each account's rent capped by its size, at most `maxNewAccounts`
 *    accounts and `maxRentLamports` in total — and the wallet account itself must
 *    stay a plain system account;
 *  - unknown recipients: a token account of an ordinary wallet (an on-curve key that
 *    is not the user) may receive dollars only when that wallet is one of the rule's
 *    `feeRecipients` (e.g. the pm-AMM market authority), and those together only up
 *    to `maxToWallets`; any other wallet may receive no dollar at all, and no wallet
 *    may receive the token that leaves the user; an ordinary wallet's SOL account may
 *    receive nothing. This holds however small the amount and however large the
 *    order's budget.
 *    Program-owned custody (escrows, vaults, pool and fee PDAs: off-curve owners)
 *    may receive funds within the budget.
 *
 * The per-venue / per-kind fee bands live in fees.ts. Anything else — including a
 * simulation that fails or cannot run — refuses.
 */
import { PublicKey } from "@solana/web3.js";
import type { AccountState, Chain } from "../chain.js";
import { completeRule, LAMPORTS_PER_BYTE_CAP } from "./fees.js";
import { MAX_PRIORITY_FEE_LAMPORTS, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "./inspect.js";

export interface DollarToken {
  mint: string;
  decimals: number;
}

/** What one backend-signed transaction may take from the user. Integer units only. */
export interface SpendRule {
  /** For the audit log: "buy", "sell", "redeem", "crew_create", "liquidity", "resolve", "sweep". */
  label: string;
  /** Most the user's dollar tokens may shrink, in USDC micros (0 for everything that is not a spend). */
  maxDollarOut: bigint;
  /** Most of ONE non-dollar token (the position being sold / redeemed) that may leave, in its base units. */
  maxOtherOut?: bigint;
  /**
   * How many different non-dollar tokens may leave, each within `maxOtherOut` (default 1). A pm-AMM claim burns the
   * whole YES and NO balance of one market, so it is 2 there. Leaving to another wallet is refused regardless.
   */
  maxOtherTokens?: number;
  /** Venue the transaction is for (fees.ts table). */
  venue?: string;
  /** Most dollars (micros) that may land, in total, in token accounts owned by `feeRecipients`. Default 0. */
  maxToWallets?: bigint;
  /**
   * The only ordinary wallets (other than the user) that may receive dollars, within `maxToWallets`:
   * the venue's actual fee recipients for this transaction. Default none: no wallet may receive any.
   */
  feeRecipients?: readonly string[];
  /** Most accounts the transaction may create at the user's expense. Default from fees.ts. */
  maxNewAccounts?: number;
  /** Most rent (lamports) the user may fund for those accounts, in total. Default from fees.ts. */
  maxRentLamports?: bigint;
}

/** Wrapped SOL: the one SPL mint whose token accounts can be closed while holding a balance. */
const NATIVE_MINT = "So11111111111111111111111111111111111111112";

export const NO_SPEND =(label: string): SpendRule => ({ label, maxDollarOut: 0n });

/** Base fee per signature. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/** True for an ordinary key (a wallet someone holds the secret of); false for a program-derived address. */
export function isWallet(address: string): boolean {
  try {
    return PublicKey.isOnCurve(new PublicKey(address).toBytes());
  } catch {
    return true; // unparseable → treat as a stranger
  }
}

interface TokenAccount {
  mint: string;
  owner: string;
  amount: bigint;
  delegate: string | null;
  delegatedAmount: bigint;
  closeAuthority: string | null;
}

/** SPL Token / Token-2022 token account (165 bytes; Token-2022 appends extensions after an account-type byte = 2). */
export function parseTokenAccountData(acc: AccountState | null | undefined): TokenAccount | null {
  if (!acc || (acc.owner !== TOKEN_PROGRAM && acc.owner !== TOKEN_2022_PROGRAM)) return null;
  const d = acc.data;
  if (d.length < 165 || (d.length > 165 && d[165] !== 2)) return null;
  if (d[108] === 0) return null; // uninitialized
  const key = (at: number) => new PublicKey(d.subarray(at, at + 32)).toBase58();
  const hasDelegate = d.readUInt32LE(72) !== 0;
  return {
    mint: key(0),
    owner: key(32),
    amount: d.readBigUInt64LE(64),
    delegate: hasDelegate ? key(76) : null,
    delegatedAmount: hasDelegate ? d.readBigUInt64LE(121) : 0n,
    closeAuthority: d.readUInt32LE(129) !== 0 ? key(133) : null,
  };
}

export interface SimulationCheck {
  chain: Chain;
  wallet: string;
  txBase64: string;
  /** Every account of the transaction (Inspection.accounts). */
  accounts: string[];
  signatures: number;
  /** Priority fee the transaction sets when the user pays the network fee (Inspection.priorityFeeLamports). Capped. */
  priorityFeeLamports?: bigint;
  rule: SpendRule;
  dollarTokens: readonly DollarToken[];
}

export type SimulationVerdict = { ok: true } | { ok: false; reason: string; /** true: the transaction itself is wrong (not an outage) */ violation: boolean };

export async function checkSimulation(c: SimulationCheck): Promise<SimulationVerdict> {
  const bad = (reason: string): SimulationVerdict => ({ ok: false, reason, violation: true });
  const rule = completeRule(c.rule);
  const accounts = [...new Set(c.accounts)];
  let before: (AccountState | null)[];
  let after: (AccountState | null)[];
  try {
    ({ before, after } = await c.chain.simulate(c.txBase64, accounts));
    if (before.length !== accounts.length || after.length !== accounts.length) throw new Error("incomplete account states");
  } catch (err) {
    return { ok: false, reason: `simulation failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, violation: false };
  }

  const net = new Map<string, bigint>();
  let rent = 0n;
  let newAccounts = 0;
  /** What token accounts of other ordinary wallets received: by owner, then by mint. */
  const toWallets: { owner: string; mint: string; gained: bigint }[] = [];
  let solToWallets: string | null = null;
  for (const [i, address] of accounts.entries()) {
    const pre = before[i] ?? null;
    const post = after[i] ?? null;

    if (address === c.wallet) {
      if (pre && (!post || post.owner !== pre.owner || post.data.length !== pre.data.length)) return bad("the wallet account itself is changed");
      if (!pre && post && post.owner !== SYSTEM_PROGRAM) return bad("the wallet account itself is changed");
      continue;
    }
    // Rent of accounts this transaction creates (token accounts, venue order accounts…), each capped by its size.
    // Lamports above that cap are not rent. A new plain system account is a transfer, not rent.
    if (!pre && post && post.owner !== SYSTEM_PROGRAM) {
      const cap = (128n + BigInt(post.data.length)) * LAMPORTS_PER_BYTE_CAP;
      rent += post.lamports < cap ? post.lamports : cap;
      newAccounts++;
    }
    // SOL landing in an ordinary wallet other than the user's: a transfer to a stranger, never a fee.
    if (post && post.owner === SYSTEM_PROGRAM && post.data.length === 0 && post.lamports > (pre?.lamports ?? 0n) && isWallet(address)) solToWallets ??= address;

    const p = parseTokenAccountData(pre);
    const q = parseTokenAccountData(post);
    const add = (mint: string, delta: bigint) => net.set(mint, (net.get(mint) ?? 0n) + delta);
    if (p && p.owner === c.wallet) {
      if (!q) {
        // SPL Token closes only empty accounts (wrapped SOL excepted: its lamports go to the close destination),
        // so a balance that vanished was moved or burned inside this transaction: count it as leaving. A move to
        // another wallet shows up there and is refused below.
        if (p.amount > 0n && p.mint === NATIVE_MINT) return bad(`token account ${address} is closed while it holds wrapped SOL`);
        add(p.mint, -p.amount);
        continue;
      }
      if (q.owner !== c.wallet || q.mint !== p.mint) return bad(`token account ${address} is handed to another owner`);
      if (q.delegate && (q.delegate !== p.delegate || q.delegatedAmount > p.delegatedAmount)) return bad(`token account ${address} gets a delegate`);
      if (q.closeAuthority !== p.closeAuthority) return bad(`token account ${address} gets a different close authority`);
      add(p.mint, q.amount - p.amount);
    } else if (q && q.owner === c.wallet) {
      // Newly the user's: must come without strings attached.
      if (q.delegate || q.closeAuthority) return bad(`token account ${address} arrives with a delegate or close authority`);
      add(q.mint, q.amount);
    } else if (q && isWallet(q.owner)) {
      // Someone else's ordinary wallet: remember what it received.
      const gained = q.amount - (p && p.mint === q.mint && p.owner === q.owner ? p.amount : 0n);
      if (gained > 0n) toWallets.push({ owner: q.owner, mint: q.mint, gained });
    }
  }

  // Dollar tokens: net change across all of the user's accounts, in micros. Losses round up, gains round down.
  const dollars = new Map(c.dollarTokens.map((t) => [t.mint, t.decimals]));
  let dollarOut = 0n;
  const others: { mint: string; out: bigint }[] = [];
  for (const [mint, delta] of net) {
    const decimals = dollars.get(mint);
    if (decimals === undefined) {
      if (delta < 0n) others.push({ mint, out: -delta });
      continue;
    }
    if (decimals === 6) dollarOut -= delta;
    else if (decimals < 6) dollarOut -= delta * 10n ** BigInt(6 - decimals);
    else {
      const unit = 10n ** BigInt(decimals - 6);
      dollarOut -= delta < 0n ? -((-delta + unit - 1n) / unit) : delta / unit;
    }
  }
  if (dollarOut > rule.maxDollarOut) return bad(`the user's dollar tokens shrink by ${dollarOut}, allowed ${rule.maxDollarOut}`);
  if (others.length > 0) {
    const allowed = rule.maxOtherOut ?? 0n;
    if (others.length > (rule.maxOtherTokens ?? 1) || allowed <= 0n || others.some((o) => o.out > allowed)) {
      return bad(`${others.map((o) => `${o.out} of token ${o.mint}`).join(" and ")} would leave the user's accounts, allowed ${allowed} of one token`);
    }
  }

  const w = accounts.indexOf(c.wallet);
  const solBefore = before[w]?.lamports ?? 0n;
  const solAfter = after[w]?.lamports ?? 0n;
  if (newAccounts > rule.maxNewAccounts) return bad(`the transaction creates ${newAccounts} accounts at the user's expense, allowed ${rule.maxNewAccounts}`);
  if (rent > rule.maxRentLamports) rent = rule.maxRentLamports;
  const priority = c.priorityFeeLamports ?? 0n;
  const solAllowed = LAMPORTS_PER_SIGNATURE * BigInt(c.signatures) + (priority < MAX_PRIORITY_FEE_LAMPORTS ? priority : MAX_PRIORITY_FEE_LAMPORTS) + rent;
  if (solBefore - solAfter > solAllowed) return bad(`the wallet's SOL drops by ${solBefore - solAfter} lamports, allowed ${solAllowed}`);

  // Unknown recipients — checked after the amounts, and refused whatever the size.
  if (solToWallets) return bad(`SOL goes to ${solToWallets}, a wallet that is not the user's`);
  const feeRecipients = new Set(rule.feeRecipients);
  let dollarsToFeeRecipients = 0n;
  for (const { owner, mint, gained } of toWallets) {
    const decimals = dollars.get(mint);
    if (decimals === undefined) {
      if (others.some((o) => o.mint === mint)) return bad(`the user's token ${mint} goes to a wallet that is not the user's`);
      continue; // a token the user never had (e.g. a venue minting to its own keeper)
    }
    const micros = decimals >= 6 ? (gained + 10n ** BigInt(decimals - 6) - 1n) / 10n ** BigInt(decimals - 6) : gained * 10n ** BigInt(6 - decimals);
    if (!feeRecipients.has(owner)) return bad(`${micros} dollar micros go to ${owner}, a wallet that is not the user's (unknown recipient)`);
    dollarsToFeeRecipients += micros;
  }
  if (dollarsToFeeRecipients > rule.maxToWallets) {
    return bad(`${dollarsToFeeRecipients} dollar micros go to the venue's fee recipients, allowed ${rule.maxToWallets}`);
  }

  return { ok: true };
}
