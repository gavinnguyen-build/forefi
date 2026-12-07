import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { AuthorityRefused, AuthoritySigner, checkAuthorityTx, loadAuthorityKeypair, PM_AMM_PROGRAM_ID, signatureOfSigner } from "../src/signer/authority.js";
import { verifySigned } from "../src/tx.js";

const program = new PublicKey(PM_AMM_PROGRAM_ID);
const disc = (n: string) => createHash("sha256").update(`global:${n}`).digest().subarray(0, 8);
const authorityKp = Keypair.generate();
const authority = authorityKp.publicKey;
const userKp = Keypair.generate();
const user = userKp.publicKey;
const market = Keypair.generate().publicKey;
const group = Keypair.generate().publicKey;
const BLOCKHASH = Keypair.generate().publicKey.toBase58();

const pmIx = (name: string, keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[], extra = Buffer.alloc(8)) =>
  new TransactionInstruction({ programId: program, keys, data: Buffer.concat([disc(name), extra]) });
const s = (pubkey: PublicKey, isSigner = false, isWritable = true) => ({ pubkey, isSigner, isWritable });

function tx(ixs: TransactionInstruction[], payer: PublicKey = user): string {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
const createIxs = () => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
  pmIx("initialize_market", [s(authority, true), s(market), s(Keypair.generate().publicKey, false, false)]),
  pmIx("deposit_liquidity", [s(user, true), s(market)]),
];

describe("checkAuthorityTx — create", () => {
  it("accepts init (authority #0) + deposit (user) with the user as fee payer", () => {
    expect(checkAuthorityTx(tx(createIxs()), authority.toBase58(), "create")).toEqual({ ok: true, instructions: ["initialize_market", "deposit_liquidity"] });
    const group3 = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      pmIx("initialize_market", [s(authority, true), s(market)]),
      pmIx("deposit_liquidity", [s(user, true), s(market)]),
      pmIx("attach_leg_to_group", [s(authority, true, false), s(group), s(market)]),
    ];
    expect(checkAuthorityTx(tx(group3), authority.toBase58(), "create").ok).toBe(true);
    expect(checkAuthorityTx(tx([pmIx("initialize_group_market", [s(authority, true), s(group)])]), authority.toBase58(), "create").ok).toBe(true);
  });

  it("refuses the authority as fee payer of a create, or as the depositor", () => {
    expect(checkAuthorityTx(tx(createIxs(), authority), authority.toBase58(), "create").reason).toMatch(/fee/);
    const deposit = [pmIx("initialize_market", [s(authority, true), s(market)]), pmIx("deposit_liquidity", [s(authority, true), s(market)])];
    expect(checkAuthorityTx(tx(deposit), authority.toBase58(), "create").reason).toMatch(/deposit_liquidity/);
  });

  it("refuses any System / Token instruction, unknown programs and unknown pm-AMM instructions", () => {
    const drain = [...createIxs(), SystemProgram.transfer({ fromPubkey: authority, toPubkey: user, lamports: 1 })];
    expect(checkAuthorityTx(tx(drain), authority.toBase58(), "create").reason).toMatch(/not allowed/);
    const swap = [...createIxs(), pmIx("swap", [s(user, true), s(market)])];
    expect(checkAuthorityTx(tx(swap), authority.toBase58(), "create").reason).toMatch(/not allowed/);
    const settleInCreate = [...createIxs(), pmIx("resolve_market", [s(authority, true), s(market)])];
    expect(checkAuthorityTx(tx(settleInCreate), authority.toBase58(), "create").reason).toMatch(/not allowed for create/);
  });

  it("refuses the authority anywhere but account #0", () => {
    const sneaky = [pmIx("initialize_market", [s(user, true), s(market), s(authority, true)])];
    expect(checkAuthorityTx(tx(sneaky), authority.toBase58(), "create").reason).toMatch(/account #0/);
  });

  it("refuses when the authority is not a signer, or lookup tables are used", () => {
    expect(checkAuthorityTx(tx([pmIx("deposit_liquidity", [s(user, true), s(market)])]), authority.toBase58(), "create").reason).toMatch(/not a signer/);
    const msg = new TransactionMessage({ payerKey: user, recentBlockhash: BLOCKHASH, instructions: createIxs() }).compileToV0Message([
      { key: Keypair.generate().publicKey, state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [market] } } as never,
    ]);
    const withLut = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
    expect(checkAuthorityTx(withLut, authority.toBase58(), "create").reason).toMatch(/lookup/);
    expect(checkAuthorityTx("bm90IGEgdHg=", authority.toBase58(), "create").reason).toBe("not a transaction");
  });
});

describe("checkAuthorityTx — settle", () => {
  it("accepts resolve / resolve_group / cascade / cancel with the authority paying the fee", () => {
    expect(checkAuthorityTx(tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), pmIx("resolve_market", [s(authority, true, false), s(market)], Buffer.from([1]))], authority), authority.toBase58(), "settle").ok).toBe(true);
    expect(checkAuthorityTx(tx([pmIx("cancel_group_market", [s(authority, true, false), s(group)])], authority), authority.toBase58(), "settle").ok).toBe(true);
    const cascade = [pmIx("resolve_group_leg", [s(group, false, false), s(market)]), pmIx("resolve_group_leg", [s(group, false, false), s(Keypair.generate().publicKey)])];
    expect(checkAuthorityTx(tx(cascade, authority), authority.toBase58(), "settle").ok).toBe(true);
  });

  it("caps the priority fee when the authority pays", () => {
    const pricey = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }), pmIx("resolve_market", [s(authority, true), s(market)])];
    expect(checkAuthorityTx(tx(pricey, authority), authority.toBase58(), "settle").reason).toMatch(/priority/);
    const fine = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }), pmIx("resolve_market", [s(authority, true), s(market)])];
    expect(checkAuthorityTx(tx(fine, authority), authority.toBase58(), "settle").ok).toBe(true);
  });

  it("refuses create instructions under settle", () => {
    expect(checkAuthorityTx(tx([pmIx("initialize_market", [s(authority, true), s(market)])], authority), authority.toBase58(), "settle").ok).toBe(false);
  });
});

describe("AuthoritySigner", () => {
  it("adds its signature after the user's and keeps the user's signature valid", () => {
    const signer = new AuthoritySigner(authorityKp);
    const unsigned = tx(createIxs());
    const userSigned = VersionedTransaction.deserialize(Buffer.from(unsigned, "base64"));
    userSigned.sign([userKp]);
    const partial = Buffer.from(userSigned.serialize()).toString("base64");
    expect(() => verifySigned(unsigned, partial, user.toBase58())).toThrow(/fully signed/);
    const full = signer.sign(partial, "create");
    verifySigned(unsigned, full, user.toBase58()); // all signatures present, user's still valid
    expect(signatureOfSigner(full, authority.toBase58())).not.toBeNull();
    expect(signatureOfSigner(full, user.toBase58())).toBe(signatureOfSigner(partial, user.toBase58()));
  });

  it("throws AuthorityRefused and never signs a disallowed transaction", () => {
    const signer = new AuthoritySigner(authorityKp);
    expect(() => signer.sign(tx([SystemProgram.transfer({ fromPubkey: authority, toPubkey: user, lamports: 5 })], authority), "settle")).toThrow(AuthorityRefused);
    expect(JSON.stringify(signer)).toBe(JSON.stringify({ publicKey: authority.toBase58() }));
  });
});

describe("loadAuthorityKeypair", () => {
  it("reads a JSON array, base58, or a keygen file; errors never echo the secret", () => {
    const json = JSON.stringify([...authorityKp.secretKey]);
    expect(loadAuthorityKeypair(json).publicKey.equals(authority)).toBe(true);
    expect(loadAuthorityKeypair(bs58.encode(authorityKp.secretKey)).publicKey.equals(authority)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "auth-"));
    writeFileSync(join(dir, "k.json"), json);
    expect(loadAuthorityKeypair(join(dir, "k.json")).publicKey.equals(authority)).toBe(true);
    const secretish = bs58.encode(authorityKp.secretKey.subarray(0, 40));
    try {
      loadAuthorityKeypair(secretish);
      throw new Error("should throw");
    } catch (e) {
      expect((e as Error).message).not.toContain(secretish);
      expect((e as Error).message).toMatch(/PM_AMM_RESOLVER_KEY/);
    }
  });
});
