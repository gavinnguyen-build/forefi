/**
 * Per-venue fee tolerances of the pre-sign guard (src/signer/fees.ts + guard.ts).
 * Every case is a real v0 transaction simulated on the fake chain; nothing is sent.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { JUPUSD_MINT, USDC_MINT } from "../src/config.js";
import { band, completeRule, DEFAULT_POLICY, FEE_POLICIES, PM_AMM_PROTOCOL_DAO, pmAmmFeeRecipients, policyFor, rentCap, spendRuleFor } from "../src/signer/fees.js";
import { checkSimulation, isWallet, type SpendRule } from "../src/signer/guard.js";
import { inspectTransaction, SYSTEM_PROGRAM } from "../src/signer/inspect.js";
import { decodeTx } from "../src/tx.js";
import { buildWithdrawTx } from "../src/withdraw.js";
import { ataOf, type Effect, effectTx, FakeChain } from "./harness.js";

const USD = 1_000_000n;
const DOLLARS = [
  { mint: USDC_MINT, decimals: 6 },
  { mint: JUPUSD_MINT, decimals: 6 },
];
const tok = (account: string, mint: string, owner: string, delta: bigint): Effect => ({ op: "token", account, mint, owner, delta: delta.toString() });

function setup() {
  const user = Keypair.generate().publicKey.toBase58();
  const program = Keypair.generate().publicKey;
  const chain = new FakeChain();
  chain.accounts.set(user, { lamports: 1_000_000_000n, owner: SYSTEM_PROGRAM, data: Buffer.alloc(0) });
  chain.setBalance(user, USDC_MINT, 1_000n * USD);
  const pda = (seed: string) => PublicKey.findProgramAddressSync([Buffer.from(seed)], program)[0].toBase58();
  const check = (rule: SpendRule, effects: Effect[], priorityFeeLamports = 0n) => {
    const txBase64 = effectTx(program, user, effects);
    const accounts = decodeTx(txBase64).message.staticAccountKeys.map((k) => k.toBase58());
    return checkSimulation({ chain, wallet: user, txBase64, accounts, signatures: 1, priorityFeeLamports, rule, dollarTokens: DOLLARS });
  };
  const usdc = ataOf(user, USDC_MINT);
  return { user, program, chain, pda, check, usdc };
}
const wallet = () => Keypair.generate().publicKey.toBase58();

describe("fee table", () => {
  it("is integer-only and every entry cites a source", () => {
    for (const [venue, kinds] of Object.entries(FEE_POLICIES)) {
      for (const [kind, p] of Object.entries(kinds ?? {})) {
        for (const b of [p.extraOut, p.toWallets]) {
          expect(typeof b.bps, `${venue}.${kind}`).toBe("bigint");
          expect(typeof b.fixedMicros, `${venue}.${kind}`).toBe("bigint");
          expect(b.bps, `${venue}.${kind}`).toBeLessThanOrEqual(500n); // never more than 5 %
        }
        expect(typeof p.maxRentLamports).toBe("bigint");
        expect(Number.isInteger(p.maxNewAccounts)).toBe(true);
        expect(p.source.length).toBeGreaterThan(10);
      }
    }
  });

  it("bands round up and never go below the fixed part", () => {
    expect(band({ bps: 500n, fixedMicros: 10_000n }, 10n * USD)).toBe(510_000n);
    expect(band({ bps: 100n, fixedMicros: 1n }, 1n)).toBe(2n); // ceil(0.01) + 1
    expect(band({ bps: 100n, fixedMicros: 1n }, -5n)).toBe(1n);
  });

  it("per venue and kind: Jupiter buys spend at most the accepted amount, sells may lose at most the fee, claims nothing", () => {
    expect(spendRuleFor("jupiter", "buy", { spendMicros: 10n * USD })).toMatchObject({ maxDollarOut: 10n * USD, maxToWallets: 0n, maxNewAccounts: 5 });
    expect(spendRuleFor("jupiter", "sell", { spendMicros: 0n, baseMicros: 10n * USD, sharesOut: 7n })).toMatchObject({ maxDollarOut: 510_000n, maxOtherOut: 7n, maxToWallets: 0n });
    expect(spendRuleFor("jupiter", "redeem", { spendMicros: 0n, sharesOut: 7n })).toMatchObject({ maxDollarOut: 0n, maxToWallets: 0n, maxNewAccounts: 1 });
    // pm-AMM: the 2 % fee is inside the buy amount / off the sell output; only the creator's half may reach a wallet
    expect(spendRuleFor("pm_amm", "buy", { spendMicros: 10n * USD })).toMatchObject({ maxDollarOut: 10n * USD, maxToWallets: 100_001n });
    expect(spendRuleFor("pm_amm", "sell", { spendMicros: 0n, baseMicros: 10n * USD })).toMatchObject({ maxDollarOut: 0n, maxToWallets: 120_000n });
    expect(spendRuleFor("pm_amm", "resolve", { spendMicros: 0n })).toMatchObject({ maxDollarOut: 0n, maxNewAccounts: 0, maxRentLamports: 0n });
    // a venue without an entry gets no tolerance at all
    expect(policyFor("world", "sell")).toBe(DEFAULT_POLICY);
    expect(spendRuleFor("world", "sell", { spendMicros: 0n, baseMicros: 10n * USD })).toMatchObject({ maxDollarOut: 0n, maxToWallets: 0n });
    // hand-written rules get strict defaults
    expect(completeRule({ label: "resolve", maxDollarOut: 0n })).toMatchObject({ maxToWallets: 0n, feeRecipients: [], maxNewAccounts: DEFAULT_POLICY.maxNewAccounts });
    // the sweep's slippage budget bounds the user's loss only: no wallet band, no fee recipient (it used to be both)
    expect(spendRuleFor("jupiter", "sweep", { spendMicros: 70_000n })).toMatchObject({ maxDollarOut: 70_000n, maxToWallets: 0n, feeRecipients: [] });
    expect(completeRule({ label: "sweep", venue: "jupiter", maxDollarOut: 70_000n })).toMatchObject({ maxToWallets: 0n, feeRecipients: [] });
  });

  it("pm-AMM fee recipients: the market's stored authority, Forefi's authority and the protocol DAO, nobody else", () => {
    const legacy = wallet();
    const forefi = wallet();
    expect(pmAmmFeeRecipients([legacy, null, undefined, " ", legacy], forefi).sort()).toEqual([PM_AMM_PROTOCOL_DAO, legacy, forefi].sort());
    expect(pmAmmFeeRecipients([], null)).toEqual([PM_AMM_PROTOCOL_DAO]);
    expect(isWallet(PM_AMM_PROTOCOL_DAO)).toBe(false); // off-curve: its USDC account is program custody anyway
  });

  it("knows wallets from program-derived addresses", () => {
    const { pda } = setup();
    expect(isWallet(wallet())).toBe(true);
    expect(isWallet(pda("vault"))).toBe(false);
  });
});

describe("guard with fee tolerances", () => {
  it("Jupiter sell: a fee pulled from the balance within 5 % + 1 cent passes; one micro more is refused", async () => {
    const { check, usdc, pda, user, chain } = setup();
    const yes = Keypair.generate().publicKey.toBase58();
    chain.setBalance(user, yes, 20n * USD);
    const rule = spendRuleFor("jupiter", "sell", { spendMicros: 0n, baseMicros: 10n * USD, sharesOut: 20n * USD });
    const sell = (fee: bigint) => [tok(ataOf(user, yes), yes, user, -20n * USD), tok(pda("escrow-yes"), yes, pda("order"), 20n * USD), tok(usdc, USDC_MINT, user, -fee), tok(pda("fees"), USDC_MINT, pda("fee-vault"), fee)];
    expect((await check(rule, sell(510_000n))).ok).toBe(true);
    expect(await check(rule, sell(510_001n))).toMatchObject({ ok: false, violation: true, reason: expect.stringContaining("dollar tokens shrink") });
  });

  it("Jupiter buy: up to the accepted amount into venue custody passes; one micro more is refused", async () => {
    const { check, usdc, pda, user } = setup();
    const rule = spendRuleFor("jupiter", "buy", { spendMicros: 10n * USD });
    const buy = (n: bigint) => [tok(usdc, USDC_MINT, user, -n), tok(pda("escrow"), JUPUSD_MINT, pda("order"), n)];
    expect((await check(rule, buy(10n * USD))).ok).toBe(true);
    expect((await check(rule, buy(10n * USD + 1n))).ok).toBe(false);
  });

  it("pm-AMM buy: the creator's fee half may reach the market authority's wallet; more is refused", async () => {
    const { check, usdc, pda, user } = setup();
    const creator = wallet();
    const rule = spendRuleFor("pm_amm", "buy", { spendMicros: 10n * USD, feeRecipients: pmAmmFeeRecipients([creator]) });
    const swap = (toCreator: bigint, to = creator) => [
      tok(usdc, USDC_MINT, user, -10n * USD),
      tok(pda("vault"), USDC_MINT, pda("market"), 10n * USD - 100_000n - toCreator),
      tok(pda("dao-ata"), USDC_MINT, pda("dao"), 100_000n),
      tok(ataOf(to, USDC_MINT), USDC_MINT, to, toCreator),
    ];
    expect((await check(rule, swap(100_000n))).ok).toBe(true);
    expect((await check(rule, swap(100_001n))).ok).toBe(true); // creator gets the odd unit
    expect(await check(rule, swap(100_002n))).toMatchObject({ ok: false, violation: true, reason: expect.stringContaining("fee recipients, allowed 100001") });
    // the DAO's half goes to the real DAO's USDC account (off-curve owner)
    const dao = PM_AMM_PROTOCOL_DAO;
    expect((await check(rule, [tok(usdc, USDC_MINT, user, -10n * USD), tok(pda("vault"), USDC_MINT, pda("market"), 9_800_000n), tok(ataOf(dao, USDC_MINT), USDC_MINT, dao, 100_000n), tok(ataOf(creator, USDC_MINT), USDC_MINT, creator, 100_000n)])).ok).toBe(true);
  });

  it("pm-AMM: a tampered swap routing the fee band to an attacker's wallet is refused, even within the old 1 % / 1.1 % band", async () => {
    const { check, usdc, pda, user, chain } = setup();
    const authority = wallet();
    const attacker = wallet();
    const recipients = pmAmmFeeRecipients([authority], wallet());
    const buy = spendRuleFor("pm_amm", "buy", { spendMicros: 10n * USD, feeRecipients: recipients });
    // the creator's half to the attacker instead of the authority (exactly 1 % — the old band let this through)
    const steal = [tok(usdc, USDC_MINT, user, -10n * USD), tok(pda("vault"), USDC_MINT, pda("market"), 9_800_000n), tok(pda("dao-ata"), USDC_MINT, pda("dao"), 100_000n), tok(ataOf(attacker, USDC_MINT), USDC_MINT, attacker, 100_000n)];
    expect(await check(buy, steal)).toMatchObject({ ok: false, violation: true, reason: expect.stringContaining(`go to ${attacker}`) });
    // one micro to the attacker next to an honest fee
    expect(await check(buy, [tok(usdc, USDC_MINT, user, -10n * USD), tok(pda("vault"), USDC_MINT, pda("market"), 9_799_999n), tok(ataOf(authority, USDC_MINT), USDC_MINT, authority, 100_000n), tok(ataOf(attacker, USDC_MINT), USDC_MINT, attacker, 1n)])).toMatchObject({ ok: false, reason: expect.stringContaining("unknown recipient") });
    // a rule without fee recipients pays nobody, not even a real authority
    const bare = spendRuleFor("pm_amm", "buy", { spendMicros: 10n * USD });
    expect((await check(bare, [tok(usdc, USDC_MINT, user, -10n * USD), tok(pda("vault"), USDC_MINT, pda("market"), 9_900_000n), tok(ataOf(authority, USDC_MINT), USDC_MINT, authority, 100_000n)])).ok).toBe(false);
    // sell: the proceeds' fee half (≤ 1.1 % + 1 cent) to the attacker is refused; to the authority it passes
    const yes = Keypair.generate().publicKey.toBase58();
    chain.setBalance(user, yes, 20n * USD);
    const sell = spendRuleFor("pm_amm", "sell", { spendMicros: 0n, baseMicros: 10n * USD, sharesOut: 20n * USD, feeRecipients: recipients });
    const sold = (to: string) => [tok(ataOf(user, yes), yes, user, -20n * USD), tok(usdc, USDC_MINT, user, 10n * USD), tok(pda("dao-ata"), USDC_MINT, pda("dao"), 102_041n), tok(ataOf(to, USDC_MINT), USDC_MINT, to, 102_041n)];
    expect((await check(sell, sold(authority))).ok).toBe(true);
    expect(await check(sell, sold(attacker))).toMatchObject({ ok: false, violation: true, reason: expect.stringContaining("unknown recipient") });
  });

  it("sweep: the slippage budget may only shrink the user's output — never land in a third party's wallet", async () => {
    const { check, usdc, pda, user, chain } = setup();
    chain.setBalance(user, JUPUSD_MINT, 7n * USD);
    chain.setToken(pda("pool-jupusd"), { mint: JUPUSD_MINT, owner: pda("pool"), amount: 1_000n * USD });
    const jup = ataOf(user, JUPUSD_MINT);
    const rule = spendRuleFor("jupiter", "sweep", { spendMicros: 70_000n }); // 1 % of $7
    const swap = (back: bigint, extra: Effect[] = []) => [tok(jup, JUPUSD_MINT, user, -7n * USD), tok(pda("pool-jupusd"), JUPUSD_MINT, pda("pool"), 7n * USD), tok(usdc, USDC_MINT, user, back), ...extra];
    // the route's slippage stays in the pool (program custody): passes up to the budget
    expect((await check(rule, swap(7n * USD - 525n))).ok).toBe(true); // the live quote: 6 999 475 for 7 000 000
    expect((await check(rule, swap(7n * USD - 70_000n))).ok).toBe(true);
    expect(await check(rule, swap(7n * USD - 70_001n))).toMatchObject({ ok: false, reason: expect.stringContaining("dollar tokens shrink") });
    // the same slippage paid to a third party's wallet is refused, however small
    const thief = wallet();
    for (const n of [1n, 70_000n]) {
      const stolen = [tok(jup, JUPUSD_MINT, user, -7n * USD), tok(pda("pool-jupusd"), JUPUSD_MINT, pda("pool"), 7n * USD - n), tok(ataOf(thief, JUPUSD_MINT), JUPUSD_MINT, thief, n), tok(usdc, USDC_MINT, user, 7n * USD - n)];
      expect(await check(rule, stolen), `${n}`).toMatchObject({ ok: false, violation: true, reason: expect.stringContaining("unknown recipient") });
    }
    expect(await check(rule, swap(7n * USD - 70_000n, [tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, 70_000n)]))).toMatchObject({ ok: false, reason: expect.stringContaining("unknown recipient") });
  });

  it("an unknown recipient is refused regardless of size, even with a large budget", async () => {
    const { check, usdc, pda, user, chain } = setup();
    const thief = wallet();
    const big = spendRuleFor("jupiter", "buy", { spendMicros: 500n * USD });
    // 1 micro of a $500 budget to an ordinary wallet
    expect(await check(big, [tok(usdc, USDC_MINT, user, -10n * USD), tok(pda("escrow"), USDC_MINT, pda("order"), 10n * USD - 1n), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, 1n)])).toMatchObject({
      ok: false,
      violation: true,
      reason: expect.stringContaining("unknown recipient"),
    });
    // the whole spend to an ordinary wallet (e.g. a swap leg whose output account belongs to an attacker)
    expect((await check(big, [tok(usdc, USDC_MINT, user, -10n * USD), tok(ataOf(thief, JUPUSD_MINT), JUPUSD_MINT, thief, 10n * USD)])).ok).toBe(false);
    // one share of the position being sold, to a wallet
    const yes = Keypair.generate().publicKey.toBase58();
    chain.setBalance(user, yes, 5n * USD);
    const sell = spendRuleFor("pm_amm", "sell", { spendMicros: 0n, baseMicros: 100n * USD, sharesOut: 5n * USD });
    expect(await check(sell, [tok(ataOf(user, yes), yes, user, -1n), tok(ataOf(thief, yes), yes, thief, 1n)])).toMatchObject({ ok: false, reason: expect.stringContaining("goes to a wallet") });
    // one lamport to a wallet, even though the SOL budget would cover it
    expect(await check(big, [{ op: "sol", account: user, delta: "-1" }, { op: "sol", account: thief, delta: "1" }], 5_000n)).toMatchObject({ ok: false, reason: expect.stringContaining("SOL goes to") });
    // and the sell band of the most generous venue does not open a path to a wallet either
    const jupSell = spendRuleFor("jupiter", "sell", { spendMicros: 0n, baseMicros: 100n * USD, sharesOut: 5n * USD });
    expect((await check(jupSell, [tok(usdc, USDC_MINT, user, -1n), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, 1n)])).ok).toBe(false);
  });

  it("a fee band never applies to a transfer to an outside address: the withdraw transaction is refused before simulation", async () => {
    const user = Keypair.generate().publicKey.toBase58();
    const tx = buildWithdrawTx(user, wallet(), 1n, Keypair.generate().publicKey.toBase58());
    const res = await inspectTransaction(tx, { wallet: user, allowlist: ["3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp"], lookup: async () => [] });
    expect(res.ok).toBe(false);
  });

  it("SOL: network fee + priority fee + rent of the accounts created, each capped by its size, within the venue's count and total", async () => {
    const { check, pda, user, program } = setup();
    const owner = program.toBase58();
    const rule = spendRuleFor("jupiter", "buy", { spendMicros: 10n * USD });
    // Jupiter CreateOrder2 as measured on mainnet: order 397 B, position 204 B, escrow token account (here: plain data)
    const created = [
      { account: pda("order"), lamports: 2_667_000n, space: 397 },
      { account: pda("position"), lamports: 1_686_560n, space: 204 },
      { account: pda("escrow"), lamports: 1_488_440n, space: 165 },
    ];
    const effects = (fee: bigint, accounts = created): Effect[] => {
      const rent = accounts.reduce((s, a) => s + a.lamports, 0n);
      return [{ op: "sol", account: user, delta: (-(rent + fee)).toString() }, ...accounts.map((a) => ({ op: "sol" as const, account: a.account, delta: a.lamports.toString(), owner, space: a.space }))];
    };
    expect((await check(rule, effects(5_000n + 17_500n), 17_500n)).ok).toBe(true); // base fee + priority fee
    expect(await check(rule, effects(5_000n + 17_501n), 17_500n)).toMatchObject({ ok: false, reason: expect.stringContaining("SOL drops") });
    // an account funded far above the rent of its size: the excess is not rent
    const fat = [{ account: pda("fat"), lamports: rentCap(100) + 1n, space: 100 }];
    expect(await check(rule, effects(5_000n, fat))).toMatchObject({ ok: false, reason: expect.stringContaining("SOL drops") });
    expect((await check(rule, effects(5_000n, [{ ...fat[0]!, lamports: rentCap(100) }]))).ok).toBe(true);
    // too many accounts for the venue (a Jupiter claim may create one; a fake-chain tx has room for a few effects only)
    const claim = spendRuleFor("jupiter", "redeem", { spendMicros: 0n });
    expect(await check(claim, effects(5_000n, created.slice(0, 2)))).toMatchObject({ ok: false, reason: expect.stringContaining("creates 2 accounts") });
    expect((await check(claim, effects(5_000n, created.slice(2)))).ok).toBe(true);
    // the total is bounded too: two accounts of 10 KB each fit the count but not Jupiter's rent budget
    const big = Array.from({ length: 2 }, (_, i) => ({ account: pda(`b${i}`), lamports: rentCap(10_000), space: 10_000 }));
    expect(await check(rule, effects(5_000n, big))).toMatchObject({ ok: false, reason: expect.stringContaining("SOL drops") });
    // resolving a pm-AMM market may create nothing
    expect(await check(spendRuleFor("pm_amm", "resolve", { spendMicros: 0n }), effects(5_000n, created.slice(0, 1)))).toMatchObject({ ok: false, reason: expect.stringContaining("allowed 0") });
  });
});
