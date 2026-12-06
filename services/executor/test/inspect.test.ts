import { createAssociatedTokenAccountIdempotentInstruction, createSetAuthorityInstruction, createTransferCheckedInstruction, createTransferInstruction, AuthorityType, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { USDC_MINT } from "../src/config.js";
import type { Queryable } from "../src/db.js";
import { DevKeypairSigner } from "../src/signer/dev.js";
import { inspectTransaction, type LookupResolver } from "../src/signer/inspect.js";
import { SignerRefused } from "../src/signer/types.js";
import { verifySigned, SignedTxMismatch, signatureOf } from "../src/tx.js";
import { buildWithdrawTx } from "../src/withdraw.js";

const user = Keypair.generate();
const wallet = user.publicKey.toBase58();
const venueProgram = Keypair.generate().publicKey;
const vault = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const allowlist = [venueProgram.toBase58()];
const noTables: LookupResolver = async () => [];
const blockhash = () => Keypair.generate().publicKey.toBase58();

const venueIx = (accounts: PublicKey[] = [vault]) =>
  new TransactionInstruction({
    programId: venueProgram,
    keys: [{ pubkey: user.publicKey, isSigner: true, isWritable: true }, ...accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))],
    data: Buffer.from([7]),
  });

function v0(instructions: TransactionInstruction[], tables: AddressLookupTableAccount[] = []): string {
  const msg = new TransactionMessage({ payerKey: user.publicKey, recentBlockhash: blockhash(), instructions }).compileToV0Message(tables);
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

function table(addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({
    key: Keypair.generate().publicKey,
    state: { deactivationSlot: 18446744073709551615n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses },
  });
}

const inspect = (tx: string, lookup: LookupResolver = noTables) => inspectTransaction(tx, { wallet, allowlist, lookup });

describe("transaction inspection (signer allowlist)", () => {
  it("passes a venue instruction with compute budget", async () => {
    const res = await inspect(v0([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), venueIx()]));
    expect(res.ok).toBe(true);
    expect(res.programs).toContain(venueProgram.toBase58());
  });

  it("passes a legacy (non-versioned) transaction too", async () => {
    const tx = new Transaction({ feePayer: user.publicKey, recentBlockhash: blockhash() }).add(venueIx());
    const b64 = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
    expect((await inspect(b64)).ok).toBe(true);
  });

  it("refuses a program that is not on the allowlist", async () => {
    const other = Keypair.generate().publicKey;
    const ix = new TransactionInstruction({ programId: other, keys: [{ pubkey: user.publicKey, isSigner: true, isWritable: true }], data: Buffer.alloc(1) });
    const res = await inspect(v0([venueIx(), ix]));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("not on the allowlist");
  });

  it("refuses a System transfer to a stranger", async () => {
    const res = await inspect(v0([venueIx(), SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: stranger, lamports: 1_000 })]));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("System transfer");
  });

  it("allows a System transfer into an account the venue instruction uses", async () => {
    const res = await inspect(v0([SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: vault, lamports: 1_000 }), venueIx()]));
    expect(res.ok).toBe(true);
  });

  it("refuses handing the wallet to another program (System Assign)", async () => {
    const res = await inspect(v0([venueIx(), SystemProgram.assign({ accountPubkey: user.publicKey, programId: stranger })]));
    expect(res.ok).toBe(false);
  });

  it("refuses an SPL transfer to a stranger's token account, allows one to the user's own", async () => {
    const mint = new PublicKey(USDC_MINT);
    const own = getAssociatedTokenAddressSync(mint, user.publicKey);
    const theirs = getAssociatedTokenAddressSync(mint, stranger);
    const bad = await inspect(v0([venueIx(), createTransferCheckedInstruction(own, mint, theirs, user.publicKey, 5_000_000n, 6)]));
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain("token transfer");

    const other = Keypair.generate().publicKey; // some other token account of the user's flow
    const good = await inspect(v0([venueIx(), createAssociatedTokenAccountIdempotentInstruction(user.publicKey, own, user.publicKey, mint), createTransferCheckedInstruction(other, mint, own, user.publicKey, 5_000_000n, 6)]));
    expect(good.ok).toBe(true);
  });

  it("refuses a plain SPL Transfer to a stranger and allows one into a venue account", async () => {
    const src = Keypair.generate().publicKey;
    expect((await inspect(v0([venueIx(), createTransferInstruction(src, stranger, user.publicKey, 1n)]))).ok).toBe(false);
    expect((await inspect(v0([venueIx(), createTransferInstruction(src, vault, user.publicKey, 1n)]))).ok).toBe(true);
  });

  it("refuses SetAuthority", async () => {
    const acc = Keypair.generate().publicKey;
    const res = await inspect(v0([venueIx(), createSetAuthorityInstruction(acc, user.publicKey, AuthorityType.AccountOwner, stranger)]));
    expect(res.ok).toBe(false);
  });

  it("refuses the withdraw transaction (must be signed on the device)", async () => {
    const res = await inspect(buildWithdrawTx(wallet, stranger.toBase58(), 1_000_000n, blockhash()));
    expect(res.ok).toBe(false);
  });

  it("resolves address lookup tables: a stranger hidden in a table is still refused", async () => {
    const alt = table([stranger, vault]);
    const tx = v0([venueIx(), SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: stranger, lamports: 5 })], [alt]);
    // sanity: the stranger really is loaded through the table, not a static key
    const msg = VersionedTransaction.deserialize(Buffer.from(tx, "base64")).message;
    expect(msg.addressTableLookups.length).toBe(1);
    expect(msg.staticAccountKeys.some((k) => k.equals(stranger))).toBe(false);

    const res = await inspect(tx, async () => [alt]);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("System transfer");
  });

  it("resolves address lookup tables: a venue account loaded from a table passes", async () => {
    const alt = table([vault]);
    const tx = v0([SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: vault, lamports: 5 }), venueIx([vault])], [alt]);
    expect(VersionedTransaction.deserialize(Buffer.from(tx, "base64")).message.addressTableLookups.length).toBe(1);
    expect((await inspect(tx, async () => [alt])).ok).toBe(true);
  });

  it("refuses when a lookup table cannot be loaded", async () => {
    const alt = table([vault]);
    const tx = v0([venueIx([vault])], [alt]);
    const res = await inspect(tx, noTables);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("lookup table");
  });

  it("refuses when the wallet is not a signer", async () => {
    const res = await inspectTransaction(v0([venueIx()]), { wallet: stranger.toBase58(), allowlist, lookup: noTables });
    expect(res.ok).toBe(false);
  });
});

describe("DevKeypairSigner", () => {
  const audits: unknown[][] = [];
  const db: Queryable = {
    async query(text: string, values?: unknown[]) {
      if (text.includes("audit_log")) audits.push(values ?? []);
      if (text.includes("from wallets")) return { rows: [{ user_id: "u1", address: wallet, privy_wallet_id: null }] } as never;
      return { rows: [] } as never;
    },
  };
  const signer = new DevKeypairSigner(db, user, noTables);

  it("signs an allowed transaction for its own wallet only", async () => {
    expect((await signer.canSign("u1")).ok).toBe(true);
    const tx = v0([venueIx()]);
    const signed = await signer.sign("u1", wallet, tx, allowlist);
    expect(() => verifySigned(tx, signed, wallet)).not.toThrow();
    expect(signatureOf(signed).length).toBeGreaterThan(60);
    await expect(signer.sign("u1", stranger.toBase58(), tx, allowlist)).rejects.toThrow();
  });

  it("refuses a transfer to a stranger and writes audit_log", async () => {
    audits.length = 0;
    const tx = v0([venueIx(), SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: stranger, lamports: 1 })]);
    await expect(signer.sign("u1", wallet, tx, allowlist)).rejects.toBeInstanceOf(SignerRefused);
    expect(audits.length).toBe(1);
    expect(audits[0]![1]).toBe("sign_refused");
  });
});

describe("verifySigned", () => {
  it("rejects a different transaction and an unsigned one", () => {
    const a = v0([venueIx()]);
    const b = v0([venueIx()]);
    const sign = (tx: string, kp: Keypair) => {
      const t = VersionedTransaction.deserialize(Buffer.from(tx, "base64"));
      t.sign([kp]);
      return Buffer.from(t.serialize()).toString("base64");
    };
    expect(() => verifySigned(a, sign(a, user), wallet)).not.toThrow();
    expect(() => verifySigned(a, sign(b, user), wallet)).toThrow(SignedTxMismatch);
    expect(() => verifySigned(a, a, wallet)).toThrow(SignedTxMismatch);
    // a signature that does not belong to the wallet key
    const forged = VersionedTransaction.deserialize(Buffer.from(a, "base64"));
    forged.signatures[0] = new Uint8Array(64).fill(3);
    expect(() => verifySigned(a, Buffer.from(forged.serialize()).toString("base64"), wallet)).toThrow(SignedTxMismatch);
  });
});
