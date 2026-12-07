/**
 * Known, bounded fee tolerances per venue and per order kind (signer/guard.ts).
 *
 * The guard compares the user's balances before and after a simulated
 * transaction. These tables say how much more than the order's own amount a
 * transaction may take, and where it may go:
 *
 *  - `extraOut`  — dollars (USDC micros) the user's balance may shrink by ON TOP of
 *                  the order's spend, as a band of the order amount (a fee pulled
 *                  from the user's balance at signing time);
 *  - `toWallets` — dollars that may land in token accounts of the transaction's
 *                  KNOWN FEE RECIPIENTS (`SpendRule.feeRecipients`, e.g. the pm-AMM
 *                  market authority that takes the creator's fee half). Any dollar
 *                  to an ordinary wallet (on-curve key) that is not the user and not
 *                  a listed fee recipient is an "unknown recipient" and is refused
 *                  whatever the amount; more than this band to the fee recipients
 *                  is refused too;
 *  - `maxNewAccounts` / `maxRentLamports` — accounts the user pays rent for as fee payer.
 *
 * All amounts are integers: bps of the order amount (rounded up) + a fixed
 * part in micros. No floats. Sources are cited per entry; measured values are
 * marked [LIVE] (mainnet reads, 2026-12-07) and documented ones [DOC].
 *
 * Nothing here relaxes the destination rules: a transfer to a non-allowlisted
 * owner is still refused by inspect.ts, and withdrawals never use a backend
 * signature at all (withdraw.ts always returns `toSign`).
 */
import type { VenueId } from "@forefi/shared-types";
import type { SpendRule } from "./guard.js";

/** ceil(base × bps / 10 000) + fixedMicros. */
export interface FeeBand {
  bps: bigint;
  fixedMicros: bigint;
}

export interface KindPolicy {
  extraOut: FeeBand;
  toWallets: FeeBand;
  maxNewAccounts: number;
  /** Sum of the rent of new accounts the user may fund, in lamports (each account is also capped by its size). */
  maxRentLamports: bigint;
  source: string;
}

export type PolicyKind = "buy" | "sell" | "redeem" | "crew_create" | "liquidity" | "resolve" | "sweep";

const ZERO: FeeBand = { bps: 0n, fixedMicros: 0n };

/**
 * Rent upper bound used for budgets: the pre-2026 rate of 6 960 lamports per byte
 * (incl. the 128-byte account overhead). Mainnet charges 5 080/byte today [LIVE:
 * getMinimumBalanceForRentExemption(165) = 1 488 440], so budgets made with the old rate are a ceiling.
 */
export const LAMPORTS_PER_BYTE_CAP = 6_960n;
export const rentCap = (space: number): bigint => (128n + BigInt(space)) * LAMPORTS_PER_BYTE_CAP;
/** SPL token account (165 bytes) at the capped rate = 2 039 280. */
const TOKEN_ACCOUNT_RENT = rentCap(165);

/** Used for venues/kinds without an entry: no fee at all, two token accounts of rent at most. */
export const DEFAULT_POLICY: KindPolicy = {
  extraOut: ZERO,
  toWallets: ZERO,
  maxNewAccounts: 2,
  maxRentLamports: 2n * TOKEN_ACCOUNT_RENT,
  source: "default: no fee, at most two token accounts of rent",
};

// Jupiter Prediction account sizes [LIVE: CreateOrder2 txs of program 3ZZuTbwC… on mainnet,
// new-account lamports ÷ 5 080]: order account 397 B (2 667 000), position 204 B (1 686 560),
// order escrow = token account 165 B (1 488 440). Capped-rate rents: 3 654 000 / 2 311 680 / 2 039 280.
const JUP_ORDER_RENT = rentCap(397);
const JUP_POSITION_RENT = rentCap(204);

export const FEE_POLICIES: Partial<Record<VenueId, Partial<Record<PolicyKind, KindPolicy>>>> = {
  jupiter: {
    buy: {
      // The trading fee is charged in the deposit mint, out of the deposit itself [DOC docs/venues/jupiter.md
      // "Fees"; LIVE: $4.865 size + $0.1208 fee on a $5 build]. So a buy never spends more than the accepted amount.
      extraOut: ZERO,
      toWallets: ZERO,
      // order + position + order escrow [LIVE] + the user's JupUSD account on a first trade + one spare token account.
      maxNewAccounts: 5,
      maxRentLamports: JUP_ORDER_RENT + JUP_POSITION_RENT + 3n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/jupiter.md Fees + Program IDs; CreateOrder2 rents measured on mainnet 2026-12-07",
    },
    sell: {
      // Sells pay the trading fee, rounded up to the cent; observed 2.1–5.0 % of size, formula UNVERIFIED
      // [DOC + LIVE, docs/venues/jupiter.md "Fees"]. The keeper normally takes it from the proceeds, so the user's
      // balance should not shrink at all; the band only covers a fee pulled up front: 5 % + 1 cent of the order amount.
      extraOut: { bps: 500n, fixedMicros: 10_000n },
      toWallets: ZERO,
      // order + order escrow [LIVE] + the user's JupUSD account for the proceeds.
      maxNewAccounts: 3,
      maxRentLamports: JUP_ORDER_RENT + 2n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/jupiter.md Fees (≤5.0% observed, rounded up to the cent); CreateOrder2 rents measured on mainnet",
    },
    redeem: {
      // "$1 per winning contract, no fee" [DOC]; ClaimPayout2 creates no account [LIVE], the JupUSD account may be missing.
      extraOut: ZERO,
      toWallets: ZERO,
      maxNewAccounts: 1,
      maxRentLamports: TOKEN_ACCOUNT_RENT,
      source: "docs/venues/jupiter.md Claim: no fee; ClaimPayout2 measured on mainnet",
    },
    sweep: {
      // JupUSD → USDC through Jupiter: the loss is bounded by the swap's minimum output (sweep.ts passes it as
      // spendMicros). Slippage may only reduce what the user gets back: it stays in the pool / order book
      // (program-owned accounts), never in a third party's wallet. Jupiter takes no fee on this route
      // [LIVE 2026-12-07: /swap/v2/order JupUSD→USDC, feeBps 0, platformFee 0, Metis via Manifest; the
      // simulated transaction pays no ordinary wallet — docs/SECURITY_REVIEW.md F18].
      extraOut: ZERO,
      toWallets: ZERO,
      maxNewAccounts: 1,
      maxRentLamports: TOKEN_ACCOUNT_RENT,
      source: "sweep.ts minOut; at most the user's USDC account is created",
    },
  },
  pm_amm: {
    buy: {
      // 2 % off the USDC input; split dao = fee/2, creator = fee − fee/2 [DOC docs/venues/pm_amm.md "Fees", swap.rs].
      // The fee is inside amount_in, so no extra spend. The "creator" half goes to market.authority's USDC account —
      // Forefi's key for crew markets (docs/DECISIONS.md D1), an ordinary wallet: ≤ ceil(1 % of the input) + 1.
      // The band applies ONLY to the fee recipients (`pmAmmFeeRecipients`): market authority + protocol DAO.
      extraOut: ZERO,
      toWallets: { bps: 100n, fixedMicros: 1n },
      // user USDC, YES, NO + DAO and creator USDC accounts: "a swap needs up to 5 ATAs" [DOC].
      maxNewAccounts: 5,
      maxRentLamports: 5n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/pm_amm.md Fees (SWAP_FEE_BPS = 200, 50/50 DAO/creator) + Gotchas (5 ATAs)",
    },
    sell: {
      // The 2 % is taken off the curve output, so the user's dollars only grow. The creator's half of the fee on the
      // gross output (gross = net ÷ 0.98 → ≤ 1.0205 % of net) lands in an ordinary wallet; 110 bps + 1 cent leaves room
      // for a better fill than quoted.
      extraOut: ZERO,
      toWallets: { bps: 110n, fixedMicros: 10_000n },
      maxNewAccounts: 5,
      maxRentLamports: 5n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/pm_amm.md Fees: fee off the curve output on a sell",
    },
    redeem: {
      // claim_winnings is free and closes emptied ATAs [DOC]; the adapter may create the USDC/YES/NO accounts it needs.
      extraOut: ZERO,
      toWallets: ZERO,
      maxNewAccounts: 3,
      maxRentLamports: 3n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/pm_amm.md Fees: redeem_pair and claim_winnings are free",
    },
    liquidity: {
      extraOut: ZERO,
      toWallets: ZERO,
      // LP position + YES/NO/USDC accounts.
      maxNewAccounts: 4,
      maxRentLamports: 4n * TOKEN_ACCOUNT_RENT,
      source: "docs/venues/pm_amm.md deposit_liquidity: no fee",
    },
    crew_create: {
      // initialize_market (market 443 B, YES/NO mints, vault) + the first deposit. "about 0.04–0.05 SOL per market" [DOC].
      extraOut: ZERO,
      toWallets: ZERO,
      maxNewAccounts: 8,
      maxRentLamports: 50_000_000n,
      source: "docs/venues/pm_amm.md Hackathon: ~0.04–0.05 SOL per market",
    },
    resolve: {
      extraOut: ZERO,
      toWallets: ZERO,
      maxNewAccounts: 0,
      maxRentLamports: 0n,
      source: "resolve_market moves no funds",
    },
  },
};

/**
 * pm-AMM protocol DAO, the program's compiled-in receiver of the other fee half [DOC docs/venues/pm_amm.md
 * "Program": `4qXy…8QEph`, since the 2026-09-23 upgrade; same value as PROTOCOL_DAO in packages/venues].
 * It is off-curve, so the guard already treats its USDC account as program custody; listed for completeness.
 */
export const PM_AMM_PROTOCOL_DAO = "4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph";

/**
 * Who may receive the pm-AMM swap fee: the market's on-chain authority (as stored: `markets.meta.authority`
 * from the indexer's chain read, `pm_amm_markets.authority` from creation), Forefi's own market authority
 * (D1) and the protocol DAO. Blank / duplicate entries are dropped. Nobody else.
 */
export function pmAmmFeeRecipients(stored: readonly (string | null | undefined)[], forefiAuthority?: string | null): string[] {
  const out = new Set<string>([PM_AMM_PROTOCOL_DAO]);
  for (const a of [...stored, forefiAuthority]) if (typeof a === "string" && a.trim()) out.add(a.trim());
  return [...out];
}

export function policyFor(venue: VenueId | string | undefined, kind: string): KindPolicy {
  const byVenue = venue ? FEE_POLICIES[venue as VenueId] : undefined;
  return byVenue?.[kind as PolicyKind] ?? DEFAULT_POLICY;
}

export function band(b: FeeBand, base: bigint): bigint {
  const pos = base > 0n ? base : 0n;
  return (pos * b.bps + 9_999n) / 10_000n + b.fixedMicros;
}

/**
 * The SpendRule for one transaction of `kind` on `venue`.
 * @param spendMicros  dollars the action itself spends (a buy's accepted amount; 0 for a sell / redeem)
 * @param baseMicros   amount fee bands are taken of (the order amount; defaults to spendMicros)
 * @param sharesOut    most of ONE position token that may leave (sell / redeem)
 * @param feeRecipients  the only ordinary wallets the `toWallets` band may pay (none = nobody)
 */
export function spendRuleFor(
  venue: VenueId | string | undefined,
  kind: PolicyKind,
  a: { spendMicros: bigint; baseMicros?: bigint; sharesOut?: bigint; feeRecipients?: readonly string[] },
): SpendRule {
  const p = policyFor(venue, kind);
  const base = a.baseMicros ?? a.spendMicros;
  const rule: SpendRule = {
    label: kind,
    venue,
    maxDollarOut: a.spendMicros + band(p.extraOut, base),
    maxToWallets: band(p.toWallets, base),
    feeRecipients: [...(a.feeRecipients ?? [])],
    maxNewAccounts: p.maxNewAccounts,
    maxRentLamports: p.maxRentLamports,
  };
  if (a.sharesOut !== undefined) rule.maxOtherOut = a.sharesOut;
  return rule;
}

/** Fills the bounds a hand-written rule left out from the venue/kind table (strict defaults). */
export function completeRule(rule: SpendRule): Required<Pick<SpendRule, "maxToWallets" | "feeRecipients" | "maxNewAccounts" | "maxRentLamports">> & SpendRule {
  const p = policyFor(rule.venue, rule.label);
  return {
    ...rule,
    maxToWallets: rule.maxToWallets ?? 0n,
    feeRecipients: rule.feeRecipients ?? [],
    maxNewAccounts: rule.maxNewAccounts ?? p.maxNewAccounts,
    maxRentLamports: rule.maxRentLamports ?? p.maxRentLamports,
  };
}
