/**
 * Creator earnings payouts (docs/DECISIONS.md D5): the authority's "creator_payout" allowlist, and
 * the send flow (idempotent, crash-resumable, ledger re-checked). Real Postgres, fake chain.
 */
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, type TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PreflightError } from "../src/chain.js";
import { USDC_MINT } from "../src/config.js";
import { buildCreatorPayoutTx, CreatorPayoutService } from "../src/creator-payouts.js";
import { AuthorityRefused, AuthoritySigner, checkAuthorityTx, checkCreatorPayoutTx, type CreatorPayoutExpect } from "../src/signer/authority.js";
import { blockhashOf, decodeTx, signatureOf } from "../src/tx.js";
import { addMarket, addUser, createTestDb, createWorld, MockPmAmm, type TestDb, type World } from "./harness.js";

const USD = 1_000_000n;
const authorityKp = Keypair.generate();
const authority = authorityKp.publicKey;
const recipient = Keypair.generate().publicKey;
const mint = new PublicKey(USDC_MINT);
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
const expect5: CreatorPayoutExpect = { recipient: recipient.toBase58(), amount: 5n * USD, mint: USDC_MINT, decimals: 6 };
const ata = (owner: PublicKey, m = mint) => getAssociatedTokenAddressSync(m, owner, true);

function tx(ixs: TransactionInstruction[], payer: PublicKey = authority): string {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
const createIx = (to = recipient, m = mint, payer = authority) => createAssociatedTokenAccountIdempotentInstruction(payer, ata(to, m), to, m);
const transferIx = (amount = 5n * USD, to = recipient, m = mint, from = authority) => createTransferCheckedInstruction(ata(from, m), m, ata(to, m), from, amount, 6);
const check = (b64: string, e: Partial<CreatorPayoutExpect> = {}) => checkCreatorPayoutTx(b64, authority.toBase58(), { ...expect5, ...e });

describe("checkCreatorPayoutTx — allow", () => {
  it("accepts the transaction the executor builds", () => {
    const built = buildCreatorPayoutTx(authority.toBase58(), recipient.toBase58(), 5n * USD, BLOCKHASH);
    expect(check(built)).toEqual({ ok: true, instructions: ["ata_create_idempotent", "transfer_checked"] });
  });
  it("accepts a lone transferChecked and a modest compute budget", () => {
    expect(check(tx([transferIx()])).ok).toBe(true);
    expect(check(tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }), createIx(), transferIx()])).ok).toBe(true);
  });
});

describe("checkCreatorPayoutTx — deny", () => {
  it("wrong amount (more or less than the ledger)", () => {
    expect(check(tx([createIx(), transferIx(5n * USD + 1n)])).reason).toMatch(/amount/);
    expect(check(tx([createIx(), transferIx(4n * USD)])).reason).toMatch(/amount/);
  });
  it("wrong destination: someone else's account, or a create for someone else", () => {
    const other = Keypair.generate().publicKey;
    expect(check(tx([transferIx(5n * USD, other)])).reason).toMatch(/destination/);
    expect(check(tx([createIx(other), transferIx()])).reason).toMatch(/recipient/);
    // Built for `other` but checked against the registered wallet → refused.
    expect(check(buildCreatorPayoutTx(authority.toBase58(), other.toBase58(), 5n * USD, BLOCKHASH)).ok).toBe(false);
  });
  it("extra instruction: a SOL transfer, a second token transfer, a second create", () => {
    expect(check(tx([createIx(), transferIx(), SystemProgram.transfer({ fromPubkey: authority, toPubkey: recipient, lamports: 1 })])).reason).toMatch(/not allowed/);
    expect(check(tx([transferIx(), transferIx()])).reason).toMatch(/more than one token/);
    expect(check(tx([createIx(), createIx(), transferIx()])).reason).toMatch(/more than one associated/);
  });
  it("wrong mint", () => {
    const fake = Keypair.generate().publicKey;
    expect(check(tx([createIx(recipient, fake), transferIx(5n * USD, recipient, fake)])).ok).toBe(false);
    expect(check(tx([transferIx(5n * USD, recipient, fake)])).ok).toBe(false);
  });
  it("source not the authority's account, a fee payer other than the authority, an extra signer", () => {
    const thief = Keypair.generate().publicKey;
    const fromElsewhere = createTransferCheckedInstruction(ata(thief), mint, ata(recipient), authority, 5n * USD, 6);
    expect(check(tx([fromElsewhere])).reason).toMatch(/source/);
    expect(check(tx([transferIx()], recipient)).reason).toMatch(/fee/);
    const coSigned = createTransferCheckedInstruction(ata(authority), mint, ata(recipient), authority, 5n * USD, 6, [thief]);
    expect(check(tx([coSigned])).ok).toBe(false);
  });
  it("no transfer at all, a priority fee over the cap, and no payout under other purposes", () => {
    expect(check(tx([createIx()])).reason).toMatch(/no transfer/);
    expect(check(tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }), transferIx()])).reason).toMatch(/priority/);
    expect(checkAuthorityTx(tx([createIx(), transferIx()]), authority.toBase58(), "settle").ok).toBe(false);
    expect(checkAuthorityTx(tx([createIx(), transferIx()], recipient), authority.toBase58(), "create").ok).toBe(false);
  });
  it("AuthoritySigner.signCreatorPayout signs only what passes", () => {
    const signer = new AuthoritySigner(authorityKp);
    const good = buildCreatorPayoutTx(authority.toBase58(), recipient.toBase58(), 5n * USD, BLOCKHASH);
    expect(signatureOf(signer.signCreatorPayout(good, expect5))).toBeTruthy();
    expect(() => signer.signCreatorPayout(good, { ...expect5, amount: 6n * USD })).toThrow(AuthorityRefused);
  });
});

// ───────────── the send flow ─────────────
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.drop();
});

const signer = new AuthoritySigner(authorityKp);
function world(opts: { authority?: AuthoritySigner | null } = {}): World {
  return createWorld(db.pool, { pm_amm: new MockPmAmm() }, { confirmTimeoutMs: 200 }, { authority: opts.authority === null ? undefined : (opts.authority ?? signer) });
}
async function creatorWithFees(w: World, fees: bigint, marketAuthority = authority.toBase58()) {
  const user = await addUser(w);
  const marketId = await addMarket(db.pool, "pm_amm");
  await db.pool.query("insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, authority, creator_fees_micros) values ($1, $2, 1, 5000, 'source', $3, $4)", [
    marketId,
    user.id,
    marketAuthority,
    fees.toString(),
  ]);
  return user;
}
async function request(userId: string, amount: bigint): Promise<string> {
  const r = await db.pool.query<{ id: string }>("insert into creator_payouts (user_id, amount_micros, idempotency_key) values ($1, $2, $3) returning id", [userId, amount.toString(), `k-${Math.random()}`]);
  return r.rows[0]!.id;
}
const rowOf = async (id: string) => (await db.pool.query("select * from creator_payouts where id = $1", [id])).rows[0];
const ledger = async (userId: string) => (await db.pool.query("select earned_micros::text as earned, paid_micros::text as paid from creator_ledger where user_id = $1", [userId])).rows[0];

describe("creator payout send", () => {
  it("sends exactly the ledger amount to the creator's registered wallet, once", async () => {
    const w = world();
    const user = await creatorWithFees(w, 5n * USD);
    const id = await request(user.id, 5n * USD);
    const out = await w.services.creatorPayouts.send(id);
    expect(out.state).toBe("sent");
    expect(w.chain.sendCalls).toBe(1);
    const row = await rowOf(id);
    expect(row.signature).toBe(out.signature);
    // The signed bytes: authority → creator's USDC account, exact amount.
    expect(check(row.signed_tx, { recipient: user.wallet }).ok).toBe(true);
    expect(decodeTx(row.signed_tx).message.staticAccountKeys.map((k) => k.toBase58())).toContain(getAssociatedTokenAddressSync(mint, new PublicKey(user.wallet), true).toBase58());
    const audit = await db.pool.query("select detail from audit_log where action = 'creator_payout_sent' and detail->>'payoutId' = $1", [id]);
    expect(audit.rows[0].detail.to).toBe(user.wallet);
    expect(w.bus.published.some((p) => p.userId === user.id && p.message.type === "balance")).toBe(true);
    // Again: no second broadcast.
    expect((await w.services.creatorPayouts.send(id)).state).toBe("sent");
    expect(w.chain.sendCalls).toBe(1);
    expect(await ledger(user.id)).toEqual({ earned: "5000000", paid: "5000000" });
  });

  it("two concurrent sends broadcast once", async () => {
    const w = world();
    const user = await creatorWithFees(w, 3n * USD);
    const id = await request(user.id, 3n * USD);
    const [a, b] = await Promise.all([w.services.creatorPayouts.send(id), w.restart().creatorPayouts.send(id)]);
    expect([a.state, b.state]).toEqual(["sent", "sent"]);
    expect(a.signature).toBe(b.signature);
    expect(new Set(w.chain.landed).size).toBe(1);
  });

  it("crash around the broadcast: resumes from the stored signature and re-sends the SAME bytes", async () => {
    const w = world();
    const user = await creatorWithFees(w, 2n * USD);
    const id = await request(user.id, 2n * USD);
    w.chain.landOnSend = false;
    w.chain.crash = "before_send";
    const first = await w.services.creatorPayouts.send(id);
    expect(first.state).toBe("sending");
    const stored = await rowOf(id);
    expect(stored.signature).toBeTruthy();
    // The restarted process: looks the signature up, re-broadcasts the same transaction.
    w.chain.landOnSend = true;
    const calls = w.chain.sendCalls;
    const after = await w.restart().creatorPayouts.send(id);
    expect(after.state).toBe("sent");
    expect(after.signature).toBe(stored.signature);
    expect(w.chain.sendCalls).toBeGreaterThan(calls);
    expect(w.chain.landed).toEqual([stored.signature]);
    expect((await rowOf(id)).signed_tx).toBe(stored.signed_tx);
  });

  it("a sending row whose blockhash expired unseen fails and frees the amount; reconcile does it too", async () => {
    const w = world();
    const user = await creatorWithFees(w, 2n * USD);
    const id = await request(user.id, 2n * USD);
    w.chain.landOnSend = false;
    expect((await w.services.creatorPayouts.send(id)).state).toBe("sending");
    w.chain.expired.add(blockhashOf((await rowOf(id)).signed_tx));
    await w.restart().creatorPayouts.reconcile();
    const row = await rowOf(id);
    expect(row.state).toBe("failed");
    expect(row.error).toMatch(/expired/);
    expect(await ledger(user.id)).toEqual({ earned: "2000000", paid: "0" });
  });

  it("reconcile picks up a stale requested row the API never sent", async () => {
    const w = world();
    const user = await creatorWithFees(w, USD);
    const id = await request(user.id, USD);
    await db.pool.query("update creator_payouts set created_at = now() - interval '1 minute' where id = $1", [id]);
    await w.services.creatorPayouts.reconcile();
    expect((await rowOf(id)).state).toBe("sent");
  });

  it("refuses to pay more than the ledger, or without a wallet; nothing is broadcast", async () => {
    const w = world();
    const user = await creatorWithFees(w, 2n * USD);
    const id = await request(user.id, 3n * USD);
    expect((await w.services.creatorPayouts.send(id)).state).toBe("failed");
    expect((await rowOf(id)).error).toMatch(/more paid out than earned/);
    // Fees of a market where the creator was the authority are not owed by Forefi.
    const legacy = await creatorWithFees(w, 9n * USD, "");
    await db.pool.query("update pm_amm_markets set authority = $2 where creator_id = $1", [legacy.id, legacy.wallet]);
    const id2 = await request(legacy.id, USD);
    expect((await w.services.creatorPayouts.send(id2)).state).toBe("failed");
    expect(w.chain.sendCalls).toBe(0);
  });

  it("a rejected broadcast (e.g. Forefi's wallet is short) fails the payout", async () => {
    const w = world();
    const user = await creatorWithFees(w, USD);
    const id = await request(user.id, USD);
    w.chain.sendRaw = async () => {
      throw new PreflightError("insufficient funds");
    };
    const out = await w.services.creatorPayouts.send(id);
    expect(out.state).toBe("failed");
    expect(await ledger(user.id)).toEqual({ earned: "1000000", paid: "0" });
  });

  it("without the authority key, or with payouts off, the request fails cleanly", async () => {
    const w = world({ authority: null });
    const user = await creatorWithFees(w, USD);
    const id = await request(user.id, USD);
    expect((await w.services.creatorPayouts.send(id)).state).toBe("failed");
    expect(w.chain.sendCalls).toBe(0);

    const w2 = world();
    const off = new CreatorPayoutService({ pool: db.pool, chain: w2.chain, authority: signer, balance: w2.services.balance, publisher: w2.bus, pollMs: 0, confirmWaitMs: 0, enabled: false });
    const user2 = await creatorWithFees(w2, USD);
    const id2 = await request(user2.id, USD);
    expect((await off.send(id2)).state).toBe("failed");
    expect((await rowOf(id2)).error).toMatch(/off/);
    expect(w2.chain.sendCalls).toBe(0);
  });
});
