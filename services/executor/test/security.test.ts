/**
 * Regression tests for docs/SECURITY_REVIEW.md. Every adversarial case is a real
 * @solana/web3.js transaction; nothing is ever sent to a cluster.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  AuthorityType,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSetAuthorityInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configFromEnv, JUPUSD_MINT, USDC_MINT } from "../src/config.js";
import { applyFillToPosition, getOrder, getPosition, withTx } from "../src/db.js";
import { ApiError } from "../src/errors.js";
import { serializeOrder, spendRule } from "../src/orders.js";
import { createApp } from "../src/server.js";
import { createDevSigner } from "../src/signer/dev.js";
import { checkSimulation, NO_SPEND, type SpendRule } from "../src/signer/guard.js";
import { ATA_PROGRAM, inspectTransaction, type LookupResolver, MAX_PRIORITY_FEE_LAMPORTS, SYSTEM_PROGRAM } from "../src/signer/inspect.js";
import { PrivySigner } from "../src/signer/privy.js";
import { SignerRefused, SignerUnavailable } from "../src/signer/types.js";
import { decodeTx } from "../src/tx.js";
import { addMarket, addUser, ataOf, createTestDb, createWorld, drain, type Effect, effectTx, FakeChain, MockPmAmm, MockVenue, signWith, type TestDb, type TestUser, type World } from "./harness.js";

const user = Keypair.generate();
const wallet = user.publicKey.toBase58();
const venueProgram = Keypair.generate().publicKey;
const vault = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const allowlist = [venueProgram.toBase58()];
const noTables: LookupResolver = async () => [];
const blockhash = () => Keypair.generate().publicKey.toBase58();
const usdc = new PublicKey(USDC_MINT);

const venueIx = (accounts: PublicKey[] = [vault]) =>
  new TransactionInstruction({
    programId: venueProgram,
    keys: [{ pubkey: user.publicKey, isSigner: true, isWritable: true }, ...accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))],
    data: Buffer.from([7]),
  });

function v0(instructions: TransactionInstruction[], payer: PublicKey = user.publicKey): string {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash(), instructions }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

const inspect = (tx: string) => inspectTransaction(tx, { wallet, allowlist, lookup: noTables });
const refused = async (tx: string, why: string) => {
  const res = await inspect(tx);
  expect(res.ok).toBe(false);
  expect(res.reason).toContain(why);
};

describe("transaction inspection — adversarial transactions", () => {
  it("refuses a transaction with no venue instruction (compute-budget only, or base programs only)", async () => {
    await refused(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })]), "no venue instruction");
    // every instruction on its own is "allowed", but nothing here is a trade
    const own = getAssociatedTokenAddressSync(usdc, user.publicKey);
    await refused(v0([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, own, user.publicKey, usdc), SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: user.publicKey, lamports: 1 })]), "no venue instruction");
  });

  it("caps the priority fee when the user pays the network fee", async () => {
    // no limit set → 1.4M units × 1_000_000_000 µlamports = 1.4 SOL tipped to validators out of the user's wallet
    await refused(v0([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }), venueIx()]), "priority fee");
    // the same price with an explicit tiny limit is fine, and so is the exact cap
    expect((await inspect(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 5_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }), venueIx()]))).ok).toBe(true);
    const atCap = Number(MAX_PRIORITY_FEE_LAMPORTS); // with 1M units, µlamports per unit == lamports in total
    expect((await inspect(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: atCap }), venueIx()]))).ok).toBe(true);
    await refused(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: atCap + 1 }), venueIx()]), "priority fee");
    // someone else is the fee payer (the user only co-signs): not the user's money
    expect((await inspect(v0([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }), venueIx()], stranger))).ok).toBe(true);
  });

  it("refuses unknown compute-budget instructions", async () => {
    const ix = new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([0, 1, 0, 0, 0, 255, 255, 255, 255]) }); // deprecated RequestUnits with an "additional fee"
    await refused(v0([ix, venueIx()]), "compute-budget instruction");
  });

  it("refuses a durable-nonce transaction (it would never expire) and Allocate on the wallet", async () => {
    const nonce = Keypair.generate().publicKey;
    await refused(v0([SystemProgram.nonceAdvance({ noncePubkey: nonce, authorizedPubkey: user.publicKey }), venueIx()]), "System instruction 4");
    await refused(v0([venueIx(), SystemProgram.allocate({ accountPubkey: user.publicKey, space: 8 })]), "System instruction 8");
  });

  it("refuses System account funding for a stranger (CreateAccount, CreateAccountWithSeed)", async () => {
    await refused(v0([venueIx(), SystemProgram.createAccount({ fromPubkey: user.publicKey, newAccountPubkey: stranger, lamports: 5_000_000_000, space: 0, programId: SystemProgram.programId })]), "System transfer");
    const seeded = await PublicKey.createWithSeed(stranger, "x", SystemProgram.programId);
    await refused(v0([venueIx(), SystemProgram.createAccountWithSeed({ fromPubkey: user.publicKey, newAccountPubkey: seeded, basePubkey: stranger, seed: "x", lamports: 5_000_000_000, space: 0, programId: SystemProgram.programId })]), "System transfer");
  });

  it("refuses paying rent for a stranger's token account; allows the user's own and a venue's", async () => {
    const theirs = getAssociatedTokenAddressSync(usdc, stranger);
    await refused(v0([venueIx(), createAssociatedTokenAccountIdempotentInstruction(user.publicKey, theirs, stranger, usdc)]), "token account created for an owner");
    const own = getAssociatedTokenAddressSync(usdc, user.publicKey);
    expect((await inspect(v0([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, own, user.publicKey, usdc), venueIx()]))).ok).toBe(true);
    const escrow = getAssociatedTokenAddressSync(usdc, vault);
    expect((await inspect(v0([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, escrow, vault, usdc), venueIx([vault, escrow])]))).ok).toBe(true);
    // RecoverNested and anything else the ATA program may grow: not classified → refused
    const recover = new TransactionInstruction({ programId: new PublicKey(ATA_PROGRAM), keys: [{ pubkey: user.publicKey, isSigner: true, isWritable: true }], data: Buffer.from([2]) });
    await refused(v0([venueIx(), recover]), "associated-token instruction 2");
  });

  it("refuses token delegation, account close and Token-2022 moves that leave the user's accounts", async () => {
    const own = getAssociatedTokenAddressSync(usdc, user.publicKey);
    await refused(v0([venueIx(), createApproveInstruction(own, stranger, user.publicKey, 2n ** 63n)]), "token transfer");
    await refused(v0([venueIx(), createCloseAccountInstruction(own, stranger, user.publicKey)]), "token transfer");
    const own22 = getAssociatedTokenAddressSync(usdc, user.publicKey, false, TOKEN_2022_PROGRAM_ID);
    const theirs22 = getAssociatedTokenAddressSync(usdc, stranger, false, TOKEN_2022_PROGRAM_ID);
    await refused(v0([venueIx(), createTransferCheckedInstruction(own22, usdc, theirs22, user.publicKey, 1n, 6, [], TOKEN_2022_PROGRAM_ID)]), "token transfer");
    await refused(v0([venueIx(), createSetAuthorityInstruction(own22, user.publicKey, AuthorityType.AccountOwner, stranger, [], TOKEN_2022_PROGRAM_ID)]), "token instruction 6");
    // closing into the user's own wallet is fine
    expect((await inspect(v0([venueIx(), createCloseAccountInstruction(own, user.publicKey, user.publicKey)]))).ok).toBe(true);
  });

  it("finds a transfer hidden after many allowed instructions", async () => {
    const own = getAssociatedTokenAddressSync(usdc, user.publicKey);
    const theirs = getAssociatedTokenAddressSync(usdc, stranger);
    const padding = Array.from({ length: 6 }, () => venueIx());
    await refused(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ...padding, createTransferCheckedInstruction(own, usdc, theirs, user.publicKey, 9_000_000n, 6)]), "instruction 7");
  });

  it("fails closed on a message version it cannot read and on non-canonical bytes", async () => {
    const good = Buffer.from(v0([venueIx()]), "base64");
    expect((await inspect(good.toString("base64"))).ok).toBe(true);
    // 1 signature slot: [0x01][64 bytes][0x80 = v0 prefix]. Flip the version to 1.
    expect(good[65]).toBe(0x80);
    const v1 = Buffer.from(good);
    v1[65] = 0x81;
    await refused(v1.toString("base64"), "not a decodable transaction");
    // trailing bytes a second parser might read differently
    await refused(Buffer.concat([good, Buffer.from([1, 2, 3])]).toString("base64"), "not canonically encoded");
    await refused("", "not a decodable transaction");
  });

  it("extra signers are fine, but the wallet must be one of them", async () => {
    const cosigner = Keypair.generate().publicKey;
    const ix = new TransactionInstruction({
      programId: venueProgram,
      keys: [
        { pubkey: user.publicKey, isSigner: true, isWritable: true },
        { pubkey: cosigner, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([7]),
    });
    expect((await inspect(v0([ix], cosigner))).ok).toBe(true);
    const without = new TransactionInstruction({ programId: venueProgram, keys: [{ pubkey: user.publicKey, isSigner: false, isWritable: true }], data: Buffer.from([7]) });
    await refused(v0([without], cosigner), "not a signer");
  });
});

describe("production switches", () => {
  const base = { DATABASE_URL: "postgresql://x/y", INTERNAL_KEY: "k".repeat(40) };

  it("treats ENV=production / prod / Production and NODE_ENV=production as production", () => {
    for (const env of [{ ENV: "production" }, { ENV: "prod" }, { ENV: "Production" }, { ENV: " PROD " }, { NODE_ENV: "production" }]) {
      expect(configFromEnv({ ...base, ...env }).production).toBe(true);
    }
    expect(configFromEnv({ ...base, ENV: "development" }).production).toBe(false);
    expect(configFromEnv(base).production).toBe(false);
  });

  it("refuses the dev internal key and short keys in production only", () => {
    expect(() => configFromEnv({ ...base, ENV: "production", INTERNAL_KEY: "dev-internal-key" })).toThrow(/INTERNAL_KEY/);
    expect(() => configFromEnv({ ...base, ENV: "Prod", INTERNAL_KEY: "short" })).toThrow(/INTERNAL_KEY/);
    expect(configFromEnv({ ...base, ENV: "development", INTERNAL_KEY: "dev-internal-key" }).internalKey).toBe("dev-internal-key");
  });

  it("never creates the dev keypair signer in production; a broken key file does not leak into the error", () => {
    const dir = mkdtempSync(join(tmpdir(), "forefi-dev-signer-"));
    const good = join(dir, "id.json");
    writeFileSync(good, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    const db = { query: async () => ({ rows: [] }) as never };
    for (const env of [{ ENV: "production" }, { ENV: "Production" }, { NODE_ENV: "production" }]) {
      const cfg = configFromEnv({ ...base, ...env, FOREFI_DEV_SIGNER_KEYPAIR: good });
      expect(createDevSigner(db, noTables, cfg)).toBeNull();
    }
    expect(createDevSigner(db, noTables, configFromEnv({ ...base, FOREFI_DEV_SIGNER_KEYPAIR: good }))).not.toBeNull();

    const bad = join(dir, "bad.json");
    writeFileSync(bad, "5JsecretSECRETsecretSECRET-not-json");
    let message = "";
    try {
      createDevSigner(db, noTables, { production: false, devSignerKeypairPath: bad });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("not a solana-keygen file");
    expect(message).not.toContain("5Jsecret");
  });
});

describe("with a database", () => {
  const USD = 1_000_000n;
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.drop();
  });
  const setup = () => {
    const world = new MockVenue("world");
    return { w: createWorld(db.pool, { world, pm_amm: new MockPmAmm() }), world };
  };
  const count = async (sql: string, args: unknown[]) => Number((await db.pool.query<{ n: bigint }>(sql, args)).rows[0]!.n);
  const apiError = async (p: Promise<unknown>, code: string) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).body.code).toBe(code);
  };

  it("Privy signer: a grant revoked or expired after canSign() is honoured at signing time", async () => {
    const { w, world } = setup();
    const u = await addUser(w, { grant: { perTrade: 250n * USD, perDay: 1000n * USD } });
    const calls: string[] = [];
    const signer = new PrivySigner(db.pool, { signTransaction: async (walletId, tx) => (calls.push(walletId), signWith(u.keypair, tx)) }, noTables, { realMoney: true });
    const tx = () => v0Tx(world.program, u.wallet);
    expect((await signer.canSign(u.id)).ok).toBe(true);
    await signer.sign(u.id, u.wallet, tx(), world.programIds);
    expect(calls).toEqual([`privy-${u.id}`]);

    await db.pool.query("update session_grants set revoked_at = now() where user_id = $1", [u.id]);
    await expect(signer.sign(u.id, u.wallet, tx(), world.programIds)).rejects.toBeInstanceOf(SignerUnavailable);
    await db.pool.query("update session_grants set revoked_at = null, expires_at = now() - interval '1 second' where user_id = $1", [u.id]);
    await expect(signer.sign(u.id, u.wallet, tx(), world.programIds)).rejects.toBeInstanceOf(SignerUnavailable);
    expect((await signer.canSign(u.id)).ok).toBe(false);
    expect(calls).toHaveLength(1); // Privy was never asked again

    // and it never signs for a wallet that is not this user's
    await db.pool.query("update session_grants set expires_at = now() + interval '1 day' where user_id = $1", [u.id]);
    const other = await addUser(w);
    await expect(signer.sign(u.id, other.wallet, v0Tx(world.program, other.wallet), world.programIds)).rejects.toBeInstanceOf(SignerUnavailable);
    // a compute-budget-only transaction is refused before Privy is reached, and audited
    const feeOnly = Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: u.keypair.publicKey, recentBlockhash: blockhash(), instructions: [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5 })] }).compileToV0Message()).serialize()).toString("base64");
    await expect(signer.sign(u.id, u.wallet, feeOnly, world.programIds)).rejects.toBeInstanceOf(SignerRefused);
    expect(calls).toHaveLength(1);
    expect(await count("select count(*) as n from audit_log where user_id = $1 and action = 'sign_refused'", [u.id])).toBe(1);
  });

  it("one-tap limits are checked again right before the backend signs", async () => {
    const { w } = setup();
    const u = await addUser(w, { usdc: 500n * USD, grant: { perTrade: 50n * USD, perDay: 100n * USD } });
    const marketId = await addMarket(db.pool, "world");
    // The order is accepted inside the limits, but the first signing attempt dies (provider outage).
    w.signer.refuse = new Error("signer outage");
    const q = await w.services.quotes.quote({ userId: u.id, marketId, outcome: "yes", side: "buy", usd: 40n * USD });
    const order = await w.services.machine.create({ userId: u.id, quoteId: q.row.id, idempotencyKey: "recheck-1" });
    expect(order.state).toBe("PLACING");
    expect(order.quote.signedBy).toBe("session");
    expect(order.legs[0]!.signedTx).toBeUndefined();
    const attempts = w.signer.signCalls;

    // Meanwhile the user lowers the per-bet limit below this order.
    await db.pool.query("update session_grants set per_trade_micros = $2 where user_id = $1", [u.id, (10n * USD).toString()]);
    w.signer.refuse = null;
    const after = await drain(w.services, order.id);
    expect(after.state).toBe("NEEDS_SIGNATURE");
    expect(after.quote.needsSignatureReason).toBe("limit_exceeded:per_trade");
    expect(w.signer.signCalls).toBe(attempts); // the backend signer was not asked again
    expect(w.chain.sendCalls).toBe(0);
  });

  it("concurrent orders cannot both slip under the rolling 24h limit", async () => {
    const { w } = setup();
    const u = await addUser(w, { usdc: 500n * USD, grant: { perTrade: 20n * USD, perDay: 25n * USD } });
    const marketId = await addMarket(db.pool, "world");
    const quotes = await Promise.all([1, 2, 3].map(() => w.services.quotes.quote({ userId: u.id, marketId, outcome: "yes", side: "buy", usd: 15n * USD })));
    const orders = await Promise.all(quotes.map((q, i) => w.services.machine.create({ userId: u.id, quoteId: q.row.id, idempotencyKey: `race-${i}` })));
    const done = await Promise.all(orders.map((o) => drain(w.services, o.id)));
    const session = done.filter((o) => o.quote.signedBy === "session");
    expect(session.length).toBeLessThanOrEqual(1); // 15 + 15 > 25
    expect(done.filter((o) => o.state === "NEEDS_SIGNATURE").length).toBeGreaterThanOrEqual(2);
    expect(w.signer.signCalls).toBeLessThanOrEqual(1);
  });

  // ───────────── pre-sign simulation guard ─────────────
  const GRANT = { perTrade: 250n * USD, perDay: 1000n * USD };
  const tok = (account: string, mint: string, owner: string, delta: bigint): Effect => ({ op: "token", account, mint, owner, delta: delta.toString() });
  const refusals = (userId: string) => count("select count(*) as n from audit_log where user_id = $1 and action = 'sign_refused'", [userId]);
  /** A venue whose buy / sell / redeem transactions do exactly `effects` on the fake chain. */
  function rig(world: MockVenue, effects: (wallet: string, q: { usd: bigint; shares: bigint }) => Effect[]) {
    const built = (q: { usd: bigint; shares: bigint }, wallet: string, label: string) => ({ txs: [{ base64: effectTx(world.program, wallet, effects(wallet, q)), label, submitVia: "rpc" as const }], venueOrderId: `rig-${Math.random()}`, payload: { shares: q.shares, usd: q.usd } });
    world.buildBuy = async (q, wallet) => built(q, wallet, "Buy");
    world.buildSell = async (q, wallet) => built(q, wallet, "Sell");
    world.buildRedeem = async (_m, _o, wallet) => built({ usd: 0n, shares: 0n }, wallet, "Collect");
  }
  async function trade(w: World, u: TestUser, marketId: string, side: "buy" | "sell", amount: bigint) {
    const q = await w.services.quotes.quote({ userId: u.id, marketId, outcome: "yes", side, ...(side === "buy" ? { usd: amount } : { shares: amount }) });
    const o = await w.services.machine.create({ userId: u.id, quoteId: q.row.id, idempotencyKey: `g-${Math.random()}` });
    return drain(w.services, o.id);
  }
  const escrow = Keypair.generate().publicKey.toBase58();
  const thief = Keypair.generate().publicKey.toBase58();

  it("buy: spending exactly the order amount passes; one micro more, or anything else of the user's, is refused and never offered to the device", async () => {
    const { w, world } = setup();
    const u = await addUser(w, { usdc: 100n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    const usdcAta = ataOf(u.wallet, USDC_MINT);
    w.chain.accounts.set(u.wallet, { lamports: 1_000_000_000n, owner: SYSTEM_PROGRAM, data: Buffer.alloc(0) });
    const orderAccount = () => Keypair.generate().publicKey.toBase58();

    // honest: the dollars go to the venue's escrow; the user pays the fee and the rent of the venue's order account
    rig(world, (wallet, q) => [
      tok(usdcAta, USDC_MINT, wallet, -q.usd),
      tok(escrow, USDC_MINT, world.vault.toBase58(), q.usd),
      // order account of 397 bytes: rent capped at (128 + 397) × 6 960 = 3 654 000
      { op: "sol", account: wallet, delta: "-3005000" },
      { op: "sol", account: orderAccount(), delta: "3000000", owner: world.program.toBase58(), space: 397 },
    ]);
    const ok = await trade(w, u, marketId, "buy", 10n * USD);
    expect(ok.state).toBe("RECONCILED");
    expect(w.signer.signCalls).toBe(1);

    const cases: [string, (wallet: string, q: { usd: bigint }) => Effect[]][] = [
      ["dollar tokens shrink", (wallet, q) => [tok(usdcAta, USDC_MINT, wallet, -(q.usd + 1n)), tok(escrow, USDC_MINT, thief, q.usd + 1n)]],
      ["dollar tokens shrink", (wallet, q) => [tok(usdcAta, USDC_MINT, wallet, -q.usd), tok(ataOf(wallet, JUPUSD_MINT), JUPUSD_MINT, wallet, -1n)]],
      ["would leave the user's accounts", (wallet, q) => [tok(usdcAta, USDC_MINT, wallet, -q.usd), tok(ataOf(wallet, otherMint), otherMint, wallet, -1n)]],
      ["SOL drops", (wallet, q) => [tok(usdcAta, USDC_MINT, wallet, -q.usd), { op: "sol", account: wallet, delta: "-500000000" }, { op: "sol", account: thief, delta: "500000000" }]],
      ["gets a delegate", (wallet, q) => [tok(usdcAta, USDC_MINT, wallet, -q.usd), { op: "authority", account: usdcAta, delegate: thief, delta: "18446744073709551615" }]],
      ["handed to another owner", () => [{ op: "authority", account: usdcAta, owner: thief }]],
      ["different close authority", () => [{ op: "authority", account: usdcAta, closeAuthority: thief }]],
      ["wallet account itself", (wallet) => [{ op: "sol", account: wallet, delta: "0", owner: thief }, { op: "close", account: wallet }]],
    ];
    const otherMint = Keypair.generate().publicKey.toBase58();
    w.chain.setBalance(u.wallet, JUPUSD_MINT, 5n * USD);
    w.chain.setBalance(u.wallet, otherMint, 5n);
    for (const [why, effects] of cases) {
      rig(world, effects);
      const before = await refusals(u.id);
      const o = await trade(w, u, marketId, "buy", 10n * USD);
      expect(o.state, why).toBe("FAILED"); // not NEEDS_SIGNATURE: a transaction that steals is not shown to the user either
      expect(serializeOrder(o).toSign, why).toBeUndefined();
      expect(o.legs.every((l) => !l.signedTx), why).toBe(true);
      const row = await db.pool.query<{ detail: { reason: string; action: string } }>("select detail from audit_log where user_id = $1 and action = 'sign_refused' order by id desc limit 1", [u.id]);
      expect(await refusals(u.id), why).toBe(before + 1);
      expect(row.rows[0]!.detail.reason, why).toContain(why);
      expect(row.rows[0]!.detail.action).toBe("buy");
    }
    expect(w.signer.signCalls).toBe(1); // only the honest one ever reached the signer
    expect(w.chain.sendCalls).toBe(1);
  });

  it("sell: the position token may leave up to the order's shares; a sell that also drains dollars, or takes more shares, is refused", async () => {
    const { w, world } = setup();
    const u = await addUser(w, { usdc: 100n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    const yesMint = Keypair.generate().publicKey.toBase58();
    const yesAta = ataOf(u.wallet, yesMint);
    const usdcAta = ataOf(u.wallet, USDC_MINT);
    const bought = await trade(w, u, marketId, "buy", 10n * USD); // mock venue: no on-chain effects
    expect(bought.state).toBe("RECONCILED");
    w.chain.setBalance(u.wallet, yesMint, bought.shares_filled);
    const half = bought.shares_filled / 2n;

    rig(world, (wallet, q) => [tok(yesAta, yesMint, wallet, -q.shares), tok(usdcAta, USDC_MINT, wallet, q.usd)]);
    expect((await trade(w, u, marketId, "sell", half)).state).toBe("RECONCILED");
    const signed = w.signer.signCalls;

    rig(world, (wallet, q) => [tok(yesAta, yesMint, wallet, -q.shares), tok(usdcAta, USDC_MINT, wallet, -50n * USD), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, 50n * USD)]);
    expect((await trade(w, u, marketId, "sell", 1n * USD)).state).toBe("FAILED");
    rig(world, (wallet, q) => [tok(yesAta, yesMint, wallet, -(q.shares + 1n)), tok(usdcAta, USDC_MINT, wallet, q.usd)]);
    expect((await trade(w, u, marketId, "sell", 1n * USD)).state).toBe("FAILED");
    expect(w.signer.signCalls).toBe(signed);
    expect((await getPosition(db.pool, u.id, marketId, "yes"))!.shares).toBe(bought.shares_filled - half);
  });

  it("redeem: outcome tokens may be burnt, but a claim that moves the user's dollars or other tokens is refused", async () => {
    const { w, world } = setup();
    const u = await addUser(w, { usdc: 100n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    const yesMint = Keypair.generate().publicKey.toBase58();
    const yesAta = ataOf(u.wallet, yesMint);
    const usdcAta = ataOf(u.wallet, USDC_MINT);
    const shares = (await trade(w, u, marketId, "buy", 10n * USD)).shares_filled;
    w.chain.setBalance(u.wallet, yesMint, shares);
    const signed = w.signer.signCalls;
    const redeem = () => w.services.redeem.redeem({ userId: u.id, marketId, outcome: "yes" });

    // payout redirected AND the user's dollars taken
    rig(world, (wallet) => [tok(yesAta, yesMint, wallet, -shares), tok(usdcAta, USDC_MINT, wallet, -1n), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, shares + 1n)]);
    await apiError(redeem(), "unavailable");
    // more outcome tokens than the position holds
    w.chain.setBalance(u.wallet, yesMint, shares + 5n);
    rig(world, (wallet) => [tok(yesAta, yesMint, wallet, -(shares + 5n))]);
    await apiError(redeem(), "unavailable");
    // a second, unrelated token leaves with the claim
    const otherMint = Keypair.generate().publicKey.toBase58();
    w.chain.setBalance(u.wallet, otherMint, 9n);
    rig(world, (wallet) => [tok(yesAta, yesMint, wallet, -shares), tok(ataOf(wallet, otherMint), otherMint, wallet, -9n)]);
    await apiError(redeem(), "unavailable");
    // the simulation cannot run → fail closed
    rig(world, (wallet) => [tok(yesAta, yesMint, wallet, -shares), tok(usdcAta, USDC_MINT, wallet, shares)]);
    w.chain.simulateError = new Error("rpc down");
    await apiError(redeem(), "unavailable");
    w.chain.simulateError = null;
    expect(w.signer.signCalls).toBe(signed);
    expect(w.chain.landed).toHaveLength(1); // only the buy

    // honest claim: tokens burnt, dollars arrive
    expect((await redeem()).tx).toBeTruthy();
    expect(w.signer.signCalls).toBe(signed + 1);
  });

  it("every backend signature goes through the guard, whatever the signer does itself; a failed simulation falls back to the device", async () => {
    const { w, world } = setup();
    const u = await addUser(w, { usdc: 100n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    // The mock signer inspects nothing. A transaction for a program off the allowlist must still be refused.
    const rogue = Keypair.generate().publicKey;
    world.buildBuy = async (q, wallet) => ({ txs: [{ base64: effectTx(rogue, wallet, []), label: "Buy", submitVia: "rpc" as const }], payload: { shares: q.shares, usd: q.usd } });
    const a = await trade(w, u, marketId, "buy", 10n * USD);
    expect(a.state).toBe("NEEDS_SIGNATURE");
    expect(a.quote.needsSignatureReason).toContain("not on the allowlist");
    expect(w.signer.signCalls).toBe(0);

    rig(world, (wallet, q) => [tok(ataOf(wallet, USDC_MINT), USDC_MINT, wallet, -q.usd)]);
    w.chain.simulateError = new Error("rpc down");
    const b = await trade(w, u, marketId, "buy", 10n * USD);
    expect(b.state).toBe("NEEDS_SIGNATURE"); // an outage is not theft: the user can still confirm on the device
    expect(b.quote.needsSignatureReason).toContain("simulation failed");
    expect(w.signer.signCalls).toBe(0);
    expect(w.chain.sendCalls).toBe(0);
  });

  it("crew create / add liquidity may spend the confirmed amount and no more; resolving spends nothing", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const chain = new FakeChain();
    chain.setBalance(wallet, USDC_MINT, 100n * USD);
    const program = Keypair.generate().publicKey;
    const check = (rule: SpendRule, effects: Effect[]) => {
      const txBase64 = effectTx(program, wallet, effects);
      const accounts = decodeTx(txBase64).message.staticAccountKeys.map((k) => k.toBase58());
      return checkSimulation({ chain, wallet, txBase64, accounts, signatures: 1, rule, dollarTokens: [{ mint: USDC_MINT, decimals: 6 }, { mint: JUPUSD_MINT, decimals: 6 }] });
    };
    // the venue's custody is a program-derived address (paying an ordinary wallet is an unknown recipient, see fees.test.ts)
    const custody = PublicKey.findProgramAddressSync([Buffer.from("custody")], program)[0].toBase58();
    const spend = (n: bigint) => [tok(ataOf(wallet, USDC_MINT), USDC_MINT, wallet, -n), tok(escrow, USDC_MINT, custody, n)];
    const seedOrder = { side: "buy" as const, usd_micros: 25n * USD, shares_est: 0n, venue_id: "pm_amm" as const };
    for (const kind of ["crew_create", "liquidity"] as const) {
      const rule = spendRule({ ...seedOrder, quote: { kind, venueMarketDbId: "", slippageBps: 0 } });
      expect(rule).toMatchObject({ label: kind, maxDollarOut: 25n * USD, maxToWallets: 0n });
      expect((await check(rule, spend(25n * USD))).ok).toBe(true);
      expect(await check(rule, spend(25n * USD + 1n))).toMatchObject({ ok: false, violation: true });
    }
    expect((await check(NO_SPEND("resolve"), [])).ok).toBe(true);
    expect(await check(NO_SPEND("resolve"), spend(1n))).toMatchObject({ ok: false, violation: true });
    // a swap between the user's own dollar tokens nets out; a brand-new account must arrive without a delegate
    expect((await check(NO_SPEND("x"), [tok(ataOf(wallet, USDC_MINT), USDC_MINT, wallet, -5n), tok(ataOf(wallet, JUPUSD_MINT), JUPUSD_MINT, wallet, 5n)])).ok).toBe(true);
    const fresh = ataOf(wallet, JUPUSD_MINT);
    expect(await check(NO_SPEND("x"), [tok(fresh, JUPUSD_MINT, wallet, 5n), { op: "authority", account: fresh, delegate: thief, delta: "5" }])).toMatchObject({ ok: false, violation: true });
    // a token account that vanishes with its balance: that balance left the user (burned or moved) and is counted
    expect(await check({ label: "buy", maxDollarOut: 100n * USD - 1n }, [{ op: "close", account: ataOf(wallet, USDC_MINT) }])).toMatchObject({ ok: false, violation: true });
    expect(await check(NO_SPEND("x"), [{ op: "close", account: ataOf(wallet, USDC_MINT) }])).toMatchObject({ ok: false, violation: true });
    // a pm-AMM claim burns the whole YES and NO balance (accounts closed) and pays dollars: two tokens only when allowed
    const [yes, no] = [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()];
    chain.setBalance(wallet, yes, 6n * USD);
    chain.setBalance(wallet, no, 4n * USD);
    const claim = [{ op: "close" as const, account: ataOf(wallet, yes) }, { op: "close" as const, account: ataOf(wallet, no) }, tok(ataOf(wallet, USDC_MINT), USDC_MINT, wallet, 6n * USD)];
    expect((await check({ label: "redeem", maxDollarOut: 0n, maxOtherOut: 6n * USD, maxOtherTokens: 2 }, claim)).ok).toBe(true);
    expect(await check({ label: "redeem", maxDollarOut: 0n, maxOtherOut: 6n * USD }, claim)).toMatchObject({ ok: false, violation: true });
    expect(await check({ label: "redeem", maxDollarOut: 0n, maxOtherOut: 5n * USD, maxOtherTokens: 2 }, claim)).toMatchObject({ ok: false, violation: true });
    // wrapped SOL is the one account SPL lets close with a balance (its lamports go elsewhere): always refused
    const wsol = "So11111111111111111111111111111111111111112";
    chain.setBalance(wallet, wsol, 1_000_000n);
    expect(await check({ label: "redeem", maxDollarOut: 0n, maxOtherOut: 10n * USD, maxOtherTokens: 2 }, [{ op: "close", account: ataOf(wallet, wsol) }])).toMatchObject({ ok: false, violation: true });
    chain.simulateError = new Error("boom");
    expect(await check(NO_SPEND("x"), [])).toMatchObject({ ok: false, violation: false });
  });

  it("sweep: a swap that pays someone else's account, pays less than promised, or leaves a delegate behind is never signed", async () => {
    const { w } = setup();
    const u = await addUser(w, { grant: GRANT });
    w.chain.setBalance(u.wallet, JUPUSD_MINT, 7n * USD);
    const jup = ataOf(u.wallet, JUPUSD_MINT);
    const own = ataOf(u.wallet, USDC_MINT);
    const evil = (effects: (amount: bigint) => Effect[]) => {
      w.swap.build = (p) => ({ txBase64: effectTx(w.swap.program, p.wallet, effects(p.amount)), requestId: "evil", outAmount: p.amount, cosigned: false });
    };
    const none = async () => {
      await apiError(w.services.sweep.sweep(u.id), "unavailable");
      expect(w.signer.signCalls).toBe(0);
      expect(w.swap.executed).toHaveLength(0);
    };
    // 1. output goes to the attacker's token account while the response claims a fair outAmount
    evil((amount) => [tok(jup, JUPUSD_MINT, u.wallet, -amount), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, amount)]);
    await none();
    // 2. right account, but far less than the response says
    evil((amount) => [tok(jup, JUPUSD_MINT, u.wallet, -amount), tok(own, USDC_MINT, u.wallet, amount / 2n)]);
    await none();
    // 3. fair amounts, but the user's USDC account is left with a delegate
    evil((amount) => [tok(jup, JUPUSD_MINT, u.wallet, -amount), tok(own, USDC_MINT, u.wallet, amount), { op: "authority", account: own, delegate: thief, delta: "999999999" }]);
    await none();
    // 4. the simulation cannot run → fail closed
    w.swap.build = null;
    w.chain.simulateError = new Error("rpc down");
    await none();
    w.chain.simulateError = null;
    // 5. within the 1 % slippage budget, but that slippage lands in a third party's wallet (F18: it used to pass)
    evil((amount) => [tok(jup, JUPUSD_MINT, u.wallet, -amount), tok(own, USDC_MINT, u.wallet, amount - 50_000n), tok(ataOf(thief, USDC_MINT), USDC_MINT, thief, 50_000n)]);
    await none();
    w.swap.build = null;
    expect(await refusals(u.id)).toBe(5);

    // the honest swap still goes through
    expect((await w.services.sweep.sweep(u.id)).tx).toBeTruthy();
    expect(w.swap.executed).toHaveLength(1);
  });

  it("pm-AMM order: the fee band pays only the market's stored authority — the same 1 % to an attacker fails the order", async () => {
    const pm = new MockPmAmm();
    const w = createWorld(db.pool, { world: new MockVenue("world"), pm_amm: pm });
    const u = await addUser(w, { usdc: 100n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "pm_amm");
    const authority = Keypair.generate().publicKey.toBase58();
    await db.pool.query("update markets set meta = meta || jsonb_build_object('authority', $2::text) where id = $1", [marketId, authority]);
    const vaultPda = PublicKey.findProgramAddressSync([Buffer.from("vault")], pm.program)[0].toBase58();
    const swap = (to: string) => (wallet: string, q: { usd: bigint }) => {
      const fee = (q.usd * 200n) / 10_000n;
      return [tok(ataOf(wallet, USDC_MINT), USDC_MINT, wallet, -q.usd), tok(vaultPda, USDC_MINT, pm.vault.toBase58(), q.usd - fee + fee / 2n), tok(ataOf(to, USDC_MINT), USDC_MINT, to, fee - fee / 2n)];
    };
    rig(pm, swap(authority));
    const ok = await trade(w, u, marketId, "buy", 10n * USD);
    expect(ok.state).toBe("RECONCILED");
    rig(pm, swap(thief));
    const before = await refusals(u.id);
    const bad = await trade(w, u, marketId, "buy", 10n * USD);
    expect(bad.state).toBe("FAILED");
    expect(serializeOrder(bad).toSign).toBeUndefined();
    expect(await refusals(u.id)).toBe(before + 1);
  });

  it("concurrent first fills of one position are all booked (no lost update)", async () => {
    const { w } = setup();
    const u = await addUser(w);
    const marketId = await addMarket(db.pool, "world");
    await Promise.all(Array.from({ length: 8 }, () => withTx(db.pool, (tx) => applyFillToPosition(tx, { userId: u.id, marketId, outcome: "yes", venueId: "world", side: "buy", shares: 2n * USD, usd: 1n * USD }))));
    expect(await getPosition(db.pool, u.id, marketId, "yes")).toMatchObject({ shares: 16n * USD, cost_micros: 8n * USD });
  });

  it("orders and withdrawals cannot be advanced or read on behalf of another user", async () => {
    const { w } = setup();
    const owner = await addUser(w, { usdc: 500n * USD, grant: { perTrade: 20n * USD, perDay: 1000n * USD } });
    const other = await addUser(w);
    const marketId = await addMarket(db.pool, "world");
    const q = await w.services.quotes.quote({ userId: owner.id, marketId, outcome: "yes", side: "buy", usd: 50n * USD });
    const order = await w.services.machine.create({ userId: owner.id, quoteId: q.row.id, idempotencyKey: "own-1" });
    expect(order.state).toBe("NEEDS_SIGNATURE");
    const signed = signWith(owner.keypair, order.legs[0]!.tx);
    const intent = await w.services.withdraw.create({ userId: owner.id, amount: 5n * USD, toAddress: Keypair.generate().publicKey.toBase58() });
    const signedWithdraw = signWith(owner.keypair, intent.toSign.base64);

    await apiError(w.services.machine.submitSigned(order.id, [signed], other.id), "not_found");
    await apiError(w.services.machine.get(order.id, other.id), "not_found");
    await apiError(w.services.withdraw.signed(intent.id, signedWithdraw, other.id), "not_found");
    expect((await getOrder(db.pool, order.id))!.state).toBe("NEEDS_SIGNATURE");
    expect(w.chain.sendCalls).toBe(0);

    // over HTTP, as apps/api calls it
    const app = createApp({ internalKey: "test-key", ...w.services, health: async () => ({ ok: true }) });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown, key = "test-key") => {
      const res = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-internal-key": key }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    try {
      expect((await call("POST", `/internal/orders/${order.id}/signed`, { signed: [signed], userId: other.id })).status).toBe(404);
      expect((await call("POST", `/internal/orders/${order.id}/signed`, { signed: [signed], userId: "nope" })).status).toBe(400);
      expect((await call("GET", `/internal/orders/${order.id}?userId=${other.id}`)).status).toBe(404);
      expect((await call("POST", `/internal/withdraw/${intent.id}/signed`, { signed: signedWithdraw, userId: other.id })).status).toBe(404);
      // every money route needs the key
      for (const [method, path] of [
        ["POST", "/internal/orders"],
        ["POST", `/internal/orders/${order.id}/signed`],
        ["GET", `/internal/orders/${order.id}`],
        ["POST", "/internal/withdraw"],
        ["POST", `/internal/withdraw/${intent.id}/signed`],
        ["POST", "/internal/redeem"],
        ["POST", "/internal/sweep"],
        ["POST", "/internal/crew/markets"],
        ["POST", `/internal/crew/markets/${marketId}/resolve`],
        ["POST", `/internal/crew/markets/${marketId}/liquidity`],
      ] as const) {
        expect((await call(method, path, method === "POST" ? {} : undefined, "test-keY")).status).toBe(401);
      }
      expect((await getOrder(db.pool, order.id))!.state).toBe("NEEDS_SIGNATURE");

      const ok = await call("POST", `/internal/orders/${order.id}/signed`, { signed: [signed], userId: owner.id });
      expect(ok.status).toBe(200);
      expect((await drain(w.services, order.id)).state).toBe("RECONCILED");
      expect((await call("POST", `/internal/withdraw/${intent.id}/signed`, { signed: signedWithdraw, userId: owner.id })).json.status).toBe("done");
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
    }
  });
});

function v0Tx(program: PublicKey, forWallet: string): string {
  const ix = new TransactionInstruction({ programId: program, keys: [{ pubkey: new PublicKey(forWallet), isSigner: true, isWritable: true }], data: Buffer.from([1]) });
  const msg = new TransactionMessage({ payerKey: new PublicKey(forWallet), recentBlockhash: blockhash(), instructions: [ix] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
