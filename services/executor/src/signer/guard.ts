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
 *    change its close authority, or be closed while it holds a balance;
 *  - the wallet's SOL may drop only by fees plus rent of accounts the transaction creates,
 *    and the wallet account itself must stay a plain system account.
 *
 * Anything else — including a simulation that fails or cannot run — refuses.
 */
import { PublicKey } from "@solana/web3.js";
import type { AccountState, Chain } from "../chain.js";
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
}

export const NO_SPEND = (label: string): SpendRule => ({ label, maxDollarOut: 0n });

/** Base fee per signature. */
const LAMPORTS_PER_SIGNATURE = 5_000n;
/** Rent counted for one account the transaction creates (≈ 2.8 KB); more than that is not rent. */
const MAX_RENT_PER_ACCOUNT = 20_000_000n;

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
  rule: SpendRule;
  dollarTokens: readonly DollarToken[];
}

export type SimulationVerdict = { ok: true } | { ok: false; reason: string; /** true: the transaction itself is wrong (not an outage) */ violation: boolean };

export async function checkSimulation(c: SimulationCheck): Promise<SimulationVerdict> {
  const bad = (reason: string): SimulationVerdict => ({ ok: false, reason, violation: true });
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
  for (const [i, address] of accounts.entries()) {
    const pre = before[i] ?? null;
    const post = after[i] ?? null;

    if (address === c.wallet) {
      if (pre && (!post || post.owner !== pre.owner || post.data.length !== pre.data.length)) return bad("the wallet account itself is changed");
      if (!pre && post && post.owner !== SYSTEM_PROGRAM) return bad("the wallet account itself is changed");
      continue;
    }
    // Rent of accounts this transaction creates (token accounts, venue order accounts…). A new plain system account is a transfer, not rent.
    if (!pre && post && post.owner !== SYSTEM_PROGRAM) rent += post.lamports < MAX_RENT_PER_ACCOUNT ? post.lamports : MAX_RENT_PER_ACCOUNT;

    const p = parseTokenAccountData(pre);
    const q = parseTokenAccountData(post);
    const add = (mint: string, delta: bigint) => net.set(mint, (net.get(mint) ?? 0n) + delta);
    if (p && p.owner === c.wallet) {
      if (!q) {
        if (p.amount > 0n) return bad(`token account ${address} is closed while it holds a balance`);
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
  if (dollarOut > c.rule.maxDollarOut) return bad(`the user's dollar tokens shrink by ${dollarOut}, allowed ${c.rule.maxDollarOut}`);
  if (others.length > 0) {
    const allowed = c.rule.maxOtherOut ?? 0n;
    if (others.length > 1 || allowed <= 0n || others[0]!.out > allowed) {
      return bad(`${others.map((o) => `${o.out} of token ${o.mint}`).join(" and ")} would leave the user's accounts, allowed ${allowed} of one token`);
    }
  }

  const w = accounts.indexOf(c.wallet);
  const solBefore = before[w]?.lamports ?? 0n;
  const solAfter = after[w]?.lamports ?? 0n;
  const solAllowed = LAMPORTS_PER_SIGNATURE * BigInt(c.signatures) + MAX_PRIORITY_FEE_LAMPORTS + rent;
  if (solBefore - solAfter > solAllowed) return bad(`the wallet's SOL drops by ${solBefore - solAfter} lamports, allowed ${solAllowed}`);

  return { ok: true };
}
