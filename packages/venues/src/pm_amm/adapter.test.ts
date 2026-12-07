import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { BuildResult, MarketRef, NormalizedEvent, VenueQuote } from "@forefi/shared-types";
import { VenueError } from "../errors.js";
import { ata, decodeGroup, decodeMarket, marketPda, noMintPda, vaultPda, yesMintPda, type MarketAccount } from "./accounts.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  PM_AMM_PROGRAM_ID,
  PROTOCOL_DAO,
  QUOTE_LEAD_SECS,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  USDC_MINT,
} from "./constants.js";
import { web3, type Connection, type PublicKey } from "./deps.js";
import { createPmAmmAdapter, type PmAmmBuildPayload, type PmAmmQuotePayload } from "./index.js";
import { feeOf, minOutput, simulateSwap } from "./math.js";

interface Fixture {
  recordedAt: string;
  markets: { address: string; dataBase64: string }[];
  groups: { address: string; dataBase64: string }[];
}
const fixture = JSON.parse(readFileSync(new URL("./fixtures/devnet-accounts.json", import.meta.url), "utf8")) as Fixture;
const NOW = Math.floor(Date.parse(fixture.recordedAt) / 1000);

const programId = new web3.PublicKey(PM_AMM_PROGRAM_ID);
const tokenProgram = new web3.PublicKey(TOKEN_PROGRAM);
const usdcMint = new web3.PublicKey(USDC_MINT.devnet);
const dao = new web3.PublicKey(PROTOCOL_DAO);
const BLOCKHASH = web3.Keypair.generate().publicKey.toBase58();

const markets = fixture.markets.map((f) => decodeMarket(f.address, Buffer.from(f.dataBase64, "base64"))!);
const groups = fixture.groups.map((f) => decodeGroup(f.address, Buffer.from(f.dataBase64, "base64"))!);
const live = markets.find((m) => !m.resolved && !m.group && m.endTs > NOW + 86_400)!;
const resolved = markets.find((m) => m.resolved && !m.group)!;
const openGroup = groups.find((g) => !g.resolved)!;

function tokenAccount(mint: PublicKey, owner: PublicKey, amount: bigint): Buffer {
  const b = Buffer.alloc(165);
  mint.toBuffer().copy(b, 0);
  owner.toBuffer().copy(b, 32);
  b.writeBigUInt64LE(amount, 64);
  b[108] = 1;
  return b;
}
function mintAccount(authority: PublicKey, supply: bigint): Buffer {
  const b = Buffer.alloc(82);
  b.writeUInt32LE(1, 0);
  authority.toBuffer().copy(b, 4);
  b.writeBigUInt64LE(supply, 36);
  b[44] = 6;
  b[45] = 1;
  return b;
}
/** Fixture market bytes with one field patched. */
function patched(m: MarketAccount, patch: (b: Buffer) => void): Buffer {
  const b = Buffer.from(fixture.markets.find((f) => f.address === m.address)!.dataBase64, "base64");
  patch(b);
  return b;
}

const TRADER_USDC = 100_000_000n;
type Acct = { data: Buffer; owner: PublicKey };
class Chain {
  accounts = new Map<string, Acct>();
  calls: string[] = [];
  txs = new Map<string, unknown>();
  blockHeight = 500;
  constructor() {
    for (const f of [...fixture.markets, ...fixture.groups]) this.accounts.set(f.address, { data: Buffer.from(f.dataBase64, "base64"), owner: programId });
    // every market gets its mints + a healthy vault
    for (const m of markets) {
      const market = new web3.PublicKey(m.address);
      // traders hold 50 YES + 50 NO, bought with 100 USDC that sits in the vault on top of the seed
      this.accounts.set(m.yesMint, { data: mintAccount(market, 50_000_000n), owner: tokenProgram });
      this.accounts.set(m.noMint, { data: mintAccount(market, 50_000_000n), owner: tokenProgram });
      this.accounts.set(m.vault, { data: tokenAccount(usdcMint, market, (m.totalLpShares >> 48n) + TRADER_USDC), owner: tokenProgram });
    }
  }
  setToken(mint: PublicKey, owner: PublicKey, amount: bigint) {
    this.accounts.set(ata(mint, owner).toBase58(), { data: tokenAccount(mint, owner, amount), owner: tokenProgram });
  }
  get conn(): Connection {
    const info = (a: Acct | undefined) => (a ? { data: a.data, owner: a.owner, lamports: 2_039_280, executable: false } : null);
    return {
      getMultipleAccountsInfo: async (keys: PublicKey[]) => {
        this.calls.push(`getMultipleAccountsInfo:${keys.length}`);
        return keys.map((k) => info(this.accounts.get(k.toBase58())));
      },
      getLatestBlockhash: async () => {
        this.calls.push("getLatestBlockhash");
        return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 };
      },
      getProgramAccounts: async (_p: PublicKey, cfg: { filters: { dataSize?: number }[] }) => {
        const size = cfg.filters.find((f) => f.dataSize)!.dataSize!;
        this.calls.push(`getProgramAccounts:${size}`);
        return [...this.accounts.entries()]
          .filter(([, a]) => a.owner.equals(programId) && a.data.length === size)
          .map(([k, a]) => ({ pubkey: new web3.PublicKey(k), account: info(a)! }));
      },
      getTokenAccountsByOwner: async (owner: PublicKey) => ({
        value: [...this.accounts.entries()]
          .filter(([, a]) => a.owner.equals(tokenProgram) && a.data.length === 165 && new web3.PublicKey(a.data.subarray(32, 64)).equals(owner))
          .map(([k, a]) => ({ pubkey: new web3.PublicKey(k), account: info(a)! })),
      }),
      getTransaction: async (sig: string) => this.txs.get(sig) ?? null,
      getBlockHeight: async () => this.blockHeight,
      getSignatureStatus: async () => ({ value: null }),
    } as unknown as Connection;
  }
}

const wallet = web3.Keypair.generate().publicKey;
const ref = (m: MarketAccount): MarketRef => ({ venueMarketId: m.address, meta: {} });
const decodeTx = (base64: string) => web3.VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
function instructions(base64: string) {
  const tx = decodeTx(base64);
  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions.map((ix) => ({
    program: keys[ix.programIdIndex]!.toBase58(),
    accounts: ix.accountKeyIndexes.map((i) => keys[i]!.toBase58()),
    data: Buffer.from(ix.data),
  }));
}
async function rejects(p: Promise<unknown>): Promise<VenueError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(VenueError);
    return e as VenueError;
  }
  throw new Error("expected a VenueError");
}

let chain: Chain;
const adapterFor = (env: Record<string, string> = {}) =>
  createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", ...env }, { connection: chain.conn, chainNow: async () => NOW, nowMs: () => NOW * 1000 });

beforeEach(() => {
  chain = new Chain();
  chain.setToken(usdcMint, wallet, 100_000_000n);
  chain.setToken(usdcMint, dao, 1n);
  chain.setToken(usdcMint, new web3.PublicKey(live.authority), 1n);
});

describe("pm_amm adapter — identity", () => {
  it("exposes venue constants and the signer allowlist", () => {
    const a = adapterFor();
    expect(a.id).toBe("pm_amm");
    expect(a.chain).toBe("solana");
    expect(a.cluster).toBe("devnet");
    expect(a.collateral).toEqual({ symbol: "USDC", mint: USDC_MINT.devnet, decimals: 6 });
    expect(a.programIds).toEqual([PM_AMM_PROGRAM_ID, TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM]);
    expect(a.regionPolicy()).toEqual([]);
    const main = createPmAmmAdapter({ PM_AMM_CLUSTER: "mainnet" }, { connection: chain.conn });
    expect(main.cluster).toBe("mainnet");
    expect(main.collateral.mint).toBe(USDC_MINT.mainnet);
  });

  it("uses a devnet test collateral mint only on devnet, never on mainnet", () => {
    const TEST_MINT = "7XtT1AzQCUsAQLftxHWBTSv3ePZHUSrGRbvK1q9D64QK";
    const dev = createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT }, { connection: chain.conn });
    expect(dev.collateral.mint).toBe(TEST_MINT);
    const main = createPmAmmAdapter({ PM_AMM_CLUSTER: "mainnet", PM_AMM_DEVNET_COLLATERAL_MINT: TEST_MINT }, { connection: chain.conn });
    expect(main.collateral.mint).toBe(USDC_MINT.mainnet);
    expect(() => createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", PM_AMM_DEVNET_COLLATERAL_MINT: "not-a-key" }, { connection: chain.conn })).toThrow();
  });
});

describe("pm_amm adapter — events", () => {
  async function all(a = adapterFor(), cursor?: string): Promise<NormalizedEvent[]> {
    const out: NormalizedEvent[] = [];
    for await (const e of a.listEvents(cursor ? { cursor } : undefined)) out.push(e);
    return out;
  }

  it("lists standalone markets as single-market events and groups as multi events", async () => {
    const events = await all(adapterFor(), "all");
    const single = events.find((e) => e.venueEventId === live.address)!;
    expect(single).toMatchObject({ venue: "pm_amm", category: "crew", isMulti: false, status: "open", title: live.name });
    expect(single.markets).toHaveLength(1);
    const mk = single.markets[0]!;
    expect(mk.venueMarketId).toBe(live.address);
    expect(mk.closeTime).toBe(new Date(live.endTs * 1000).toISOString());
    expect(mk.meta).toMatchObject({ marketId: live.marketId.toString(), authority: live.authority, yesMint: live.yesMint, noMint: live.noMint });
    // ask ≥ mid ≥ bid, and the two mids sum to 1
    expect(mk.yesPrice! > mk.yesBid!).toBe(true);
    expect(mk.yesPrice! + mk.noPrice! > 1_000_000n).toBe(true);
    expect(mk.yesBid! + mk.noBid! < 1_000_000n).toBe(true);
    expect(mk.liquidity! > 0n).toBe(true);

    const multi = events.find((e) => e.venueEventId === openGroup.address)!;
    expect(multi.isMulti).toBe(true);
    expect(multi.title).toBe(openGroup.name);
    expect(multi.markets.map((m) => m.venueMarketId)).toEqual(openGroup.legs);
    expect(multi.markets.map((m) => m.meta.legIndex)).toEqual(openGroup.legs.map((_, i) => i));
    // legs never appear as standalone events
    for (const leg of openGroup.legs) expect(events.some((e) => e.venueEventId === leg)).toBe(false);

    const done = events.find((e) => e.venueEventId === resolved.address)!;
    expect(done.status).toBe("resolved");
    expect(done.markets[0]!.result).toBe(resolved.winningSide === 1 ? "yes" : "no");
    expect(done.markets[0]!.yesPrice).toBe(resolved.winningSide === 1 ? 1_000_000n : 0n);
    // open first
    const firstClosed = events.findIndex((e) => e.status !== "open");
    expect(events.slice(firstClosed).every((e) => e.status !== "open")).toBe(true);
  });

  it("hides markets in a foreign collateral, unseeded markets and old history by default", async () => {
    chain.accounts.set(live.address, { data: patched(live, (b) => web3.Keypair.generate().publicKey.toBuffer().copy(b, 48)), owner: programId });
    const events = await all();
    expect(events.some((e) => e.venueEventId === live.address)).toBe(false);
    for (const e of events) expect(e.status === "open" || Date.parse(e.closeTime!) / 1000 >= NOW - 14 * 86_400).toBe(true);
    expect(await adapterFor().getEvent(live.address)).toBeNull();
  });

  it("countActive counts open, seeded USDC markets", async () => {
    const open = markets.filter((m) => !m.resolved && m.endTs > NOW && m.lZero > 0n).length;
    expect(await adapterFor().countActive!()).toEqual({ markets: open });
  });

  it("getEvent resolves a market, a group, and a group leg (→ its group)", async () => {
    const a = adapterFor();
    expect((await a.getEvent(live.address))!.venueEventId).toBe(live.address);
    expect((await a.getEvent(openGroup.address))!.markets).toHaveLength(openGroup.legCount);
    expect((await a.getEvent(openGroup.legs[1]!))!.venueEventId).toBe(openGroup.address);
    expect(await a.getEvent(web3.Keypair.generate().publicKey.toBase58())).toBeNull();
  });

  it("streamPrices yields once per change and stops on abort", async () => {
    const a = createPmAmmAdapter({ PM_AMM_POLL_MS: "1000" }, { connection: chain.conn, chainNow: async () => NOW, nowMs: () => NOW * 1000 });
    const ac = new AbortController();
    const seen: string[] = [];
    for await (const u of a.streamPrices([ref(live), ref(live)], ac.signal)) {
      seen.push(u.venueMarketId);
      expect(u.yesPrice! > 0n && u.noPrice! > 0n).toBe(true);
      ac.abort();
    }
    expect(seen).toEqual([live.address]);
  });

  it("getLiquidity describes the AMM", async () => {
    const l = await adapterFor().getLiquidity(ref(live), "yes", "buy");
    expect(l.kind).toBe("amm");
    if (l.kind !== "amm") return;
    expect(BigInt(l.reserves.yes!) > 0n && BigInt(l.reserves.no!) > 0n).toBe(true);
    expect(l.params).toMatchObject({ curve: "pm-amm", feeBps: "200", endTs: String(live.endTs), lZeroBits: live.lZero.toString() });
    expect(await adapterFor().getPriceHistory(ref(live), "1D")).toEqual([]);
  });
});

describe("pm_amm adapter — quote", () => {
  it("buy: exact program output priced a few seconds ahead, 2% fee, slippage limit", async () => {
    const q = await adapterFor().quote({ market: ref(live), outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });
    const sim = simulateSwap(live, "usdcToYes", 5_000_000n, NOW + QUOTE_LEAD_SECS);
    expect(q).toMatchObject({ venue: "pm_amm", outcome: "yes", side: "buy", usd: 5_000_000n, shares: sim.out, fee: feeOf(5_000_000n) });
    expect(q.fee).toBe(100_000n);
    expect(q.limit).toBe(minOutput(sim.out, 100));
    expect(q.limit < q.shares).toBe(true);
    expect(q.avgPrice).toBe((5_000_000n * 1_000_000n + sim.out - 1n) / sim.out);
    expect(q.expiresAt).toBe(NOW * 1000 + 30_000);
    const p = q.payload as PmAmmQuotePayload;
    expect(p).toEqual({
      kind: "pm_amm.swap",
      cluster: "devnet",
      market: live.address,
      direction: "usdcToYes",
      amountIn: "5000000",
      minOutput: q.limit.toString(),
      expectedOut: sim.out.toString(),
      quotedForTs: NOW + QUOTE_LEAD_SECS,
      creator: live.authority,
      yesPriceAfter: p.yesPriceAfter,
    });
    expect(JSON.parse(JSON.stringify(p))).toEqual(p); // JSON-safe: goes into quotes.payload
    expect(chain.calls).toEqual(["getMultipleAccountsInfo:4"]); // one RPC round trip
  });

  it("sell: USDC out net of the fee", async () => {
    const q = await adapterFor().quote({ market: ref(live), outcome: "no", side: "sell", shares: 3_000_000n, slippageBps: 50 });
    const sim = simulateSwap(live, "noToUsdc", 3_000_000n, NOW + QUOTE_LEAD_SECS);
    expect(q.usd).toBe(sim.out);
    expect(q.shares).toBe(3_000_000n);
    expect(q.fee).toBe(feeOf(sim.gross));
    expect(q.limit).toBe(minOutput(sim.out, 50));
    expect(q.avgPrice).toBe((sim.out * 1_000_000n) / 3_000_000n);
    expect((q.payload as PmAmmQuotePayload).direction).toBe("noToUsdc");
  });

  it("the creator keeps the creator half of the fee on their own market", async () => {
    const q = await adapterFor().quote({ market: ref(live), outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: live.authority });
    expect(q.fee).toBe(50_000n);
    expect(q.usd).toBe(4_950_000n);
  });

  it("maps failures to venue error codes", async () => {
    const a = adapterFor();
    const base = { market: ref(live), outcome: "yes" as const, slippageBps: 100 };
    expect((await rejects(a.quote({ ...base, side: "buy" }))).code).toBe("invalid");
    expect((await rejects(a.quote({ ...base, side: "sell", usd: 1n }))).code).toBe("invalid");
    expect((await rejects(a.quote({ ...base, side: "buy", usd: 0n }))).code).toBe("invalid");
    expect((await rejects(a.quote({ ...base, side: "sell", shares: 1n }))).code).toBe("min_size"); // program: InsufficientOutput
    expect((await rejects(a.quote({ ...base, side: "buy", usd: 5_000_000n, market: ref(resolved) }))).code).toBe("market_closed");
    expect((await rejects(a.quote({ ...base, side: "buy", usd: 5_000_000n, market: { venueMarketId: "nope", meta: {} } }))).code).toBe("invalid");
    expect((await rejects(a.quote({ ...base, side: "buy", usd: 5_000_000n, market: { venueMarketId: wallet.toBase58(), meta: {} } }))).code).toBe("invalid");

    const lateNow = live.endTs - 20; // inside the close guard
    const late = createPmAmmAdapter({}, { connection: chain.conn, chainNow: async () => lateNow });
    expect((await rejects(late.quote({ ...base, side: "buy", usd: 5_000_000n }))).code).toBe("market_closed");

    chain.accounts.set(live.address, { data: patched(live, (b) => b.fill(0, 192, 208)), owner: programId }); // l_zero = 0
    expect((await rejects(a.quote({ ...base, side: "buy", usd: 5_000_000n }))).code).toBe("no_liquidity");
  });

  it("refuses a size the vault cannot back (program would revert InsufficientVault)", async () => {
    chain.accounts.set(live.vault, { data: tokenAccount(usdcMint, new web3.PublicKey(live.address), 10n), owner: tokenProgram });
    const e = await rejects(adapterFor().quote({ market: ref(live), outcome: "yes", side: "sell", shares: 3_000_000n, slippageBps: 100 }));
    expect(e.code).toBe("no_liquidity");
    expect(e.details.reason).toBe("insufficient_vault");
  });
});

describe("pm_amm adapter — buildBuy / buildSell", () => {
  const market = new web3.PublicKey(live.address);
  const yesMint = yesMintPda(programId, market);
  const noMint = noMintPda(programId, market);
  const buyQuote = (a = adapterFor()): Promise<VenueQuote> => a.quote({ market: ref(live), outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });

  it("builds an unsigned v0 tx: compute budget, YES+NO ATAs, swap with min-out", async () => {
    const a = adapterFor();
    const q = await buyQuote(a);
    const built = await a.buildBuy(q, wallet.toBase58());
    expect(built.txs).toHaveLength(1);
    const t = built.txs[0]!;
    expect(t.submitVia).toBe("rpc");
    expect(t.label).toBe("Buy");
    expect(t.programs).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, PM_AMM_PROGRAM_ID]);

    const tx = decodeTx(t.base64);
    expect(tx.version).toBe(0);
    expect(tx.message.recentBlockhash).toBe(BLOCKHASH);
    expect(tx.message.header.numRequiredSignatures).toBe(1);
    expect(tx.message.staticAccountKeys[0]!.equals(wallet)).toBe(true);
    expect(tx.signatures.every((s) => s.every((b) => b === 0))).toBe(true); // unsigned
    expect(tx.serialize().length).toBeLessThanOrEqual(1232);

    const ixs = instructions(t.base64);
    expect(ixs.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, PM_AMM_PROGRAM_ID]);
    // SetComputeUnitLimit(1_400_000)
    expect(ixs[0]!.data[0]).toBe(2);
    expect(ixs[0]!.data.readUInt32LE(1)).toBe(1_400_000);
    // idempotent ATA creates (instruction 1) for YES and NO, paid by the wallet
    for (const [i, mint] of [[1, yesMint], [2, noMint]] as const) {
      expect(ixs[i]!.data).toEqual(Buffer.from([1]));
      expect(ixs[i]!.accounts.slice(0, 4)).toEqual([wallet.toBase58(), ata(mint, wallet).toBase58(), wallet.toBase58(), mint.toBase58()]);
    }
    // swap accounts, in the order of the program's `Swap` struct
    const swap = ixs[3]!;
    expect(swap.accounts).toEqual([
      wallet.toBase58(),
      live.address,
      USDC_MINT.devnet,
      live.yesMint,
      live.noMint,
      live.vault,
      ata(usdcMint, wallet).toBase58(),
      ata(yesMint, wallet).toBase58(),
      ata(noMint, wallet).toBase58(),
      ata(usdcMint, dao).toBase58(),
      ata(usdcMint, new web3.PublicKey(live.authority)).toBase58(),
      TOKEN_PROGRAM,
    ]);
    // data: 8-byte discriminator, direction (0 = UsdcToYes), amount_in u64, min_output u64
    expect(swap.data.length).toBe(25);
    expect(swap.data[8]).toBe(0);
    expect(swap.data.readBigUInt64LE(9)).toBe(5_000_000n);
    expect(swap.data.readBigUInt64LE(17)).toBe(q.limit);

    const p = built.payload as PmAmmBuildPayload;
    expect(p).toMatchObject({
      kind: "pm_amm.swap",
      cluster: "devnet",
      feePayer: wallet.toBase58(),
      signers: [wallet.toBase58()],
      wallet: wallet.toBase58(),
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 1_000,
      market: live.address,
      outcome: "yes",
      side: "buy",
      direction: "usdcToYes",
      amountIn: "5000000",
      minOutput: q.limit.toString(),
      mints: { usdc: USDC_MINT.devnet, yes: live.yesMint, no: live.noMint },
    });
    expect(JSON.parse(JSON.stringify(built))).toEqual(built); // legs are stored as JSON
  });

  it("creates the DAO and creator fee accounts when they do not exist yet", async () => {
    chain.accounts.delete(ata(usdcMint, dao).toBase58());
    chain.accounts.delete(ata(usdcMint, new web3.PublicKey(live.authority)).toBase58());
    const a = adapterFor();
    const built = await a.buildBuy(await buyQuote(a), wallet.toBase58());
    const ixs = instructions(built.txs[0]!.base64);
    expect(ixs.map((i) => i.program)).toEqual([
      COMPUTE_BUDGET_PROGRAM,
      ASSOCIATED_TOKEN_PROGRAM,
      ASSOCIATED_TOKEN_PROGRAM,
      ASSOCIATED_TOKEN_PROGRAM,
      ASSOCIATED_TOKEN_PROGRAM,
      PM_AMM_PROGRAM_ID,
    ]);
    expect(ixs[3]!.accounts[2]).toBe(PROTOCOL_DAO);
    expect(ixs[4]!.accounts[2]).toBe(live.authority);
    expect(decodeTx(built.txs[0]!.base64).serialize().length).toBeLessThanOrEqual(1232);
  });

  it("FEE_PAYER_PUBKEY: sponsor pays fees + rent and is the first of two signers", async () => {
    const sponsor = web3.Keypair.generate().publicKey;
    const a = adapterFor({ FEE_PAYER_PUBKEY: sponsor.toBase58() });
    const built = await a.buildBuy(await buyQuote(a), wallet.toBase58());
    const tx = decodeTx(built.txs[0]!.base64);
    expect(tx.message.header.numRequiredSignatures).toBe(2);
    expect(tx.message.staticAccountKeys[0]!.equals(sponsor)).toBe(true);
    expect(tx.message.staticAccountKeys[1]!.equals(wallet)).toBe(true);
    const p = built.payload as PmAmmBuildPayload;
    expect(p.feePayer).toBe(sponsor.toBase58());
    expect(p.signers).toEqual([sponsor.toBase58(), wallet.toBase58()]);
    const ixs = instructions(built.txs[0]!.base64);
    expect(ixs[1]!.accounts[0]).toBe(sponsor.toBase58()); // rent payer
    expect(ixs[3]!.accounts[0]).toBe(wallet.toBase58()); // swap signer stays the user
  });

  it("the creator trading their own market passes no creator fee account", async () => {
    const creator = new web3.PublicKey(live.authority);
    chain.setToken(usdcMint, creator, 50_000_000n);
    const a = adapterFor();
    const q = await a.quote({ market: ref(live), outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: live.authority });
    const swap = instructions((await a.buildBuy(q, live.authority)).txs[0]!.base64).at(-1)!;
    // Anchor encodes an absent optional account as the program id
    expect(swap.accounts[10]).toBe(PM_AMM_PROGRAM_ID);
  });

  it("sell: burns shares, and creates the USDC account if the wallet has none", async () => {
    const seller = web3.Keypair.generate().publicKey;
    chain.setToken(noMint, seller, 4_000_000n);
    const a = adapterFor();
    const q = await a.quote({ market: ref(live), outcome: "no", side: "sell", shares: 3_000_000n, slippageBps: 100 });
    const built = await a.buildSell(q, seller.toBase58());
    expect(built.txs[0]!.label).toBe("Sell");
    const ixs = instructions(built.txs[0]!.base64);
    expect(ixs).toHaveLength(5);
    expect(ixs[3]!.accounts.slice(1, 4)).toEqual([ata(usdcMint, seller).toBase58(), seller.toBase58(), USDC_MINT.devnet]);
    const swap = ixs[4]!;
    expect(swap.data[8]).toBe(3); // NoToUsdc
    expect(swap.data.readBigUInt64LE(9)).toBe(3_000_000n);
    expect(swap.data.readBigUInt64LE(17)).toBe(q.limit);
  });

  it("pre-flights balance, quote ownership, side and market state", async () => {
    const a = adapterFor();
    const q = await buyQuote(a);
    const poor = web3.Keypair.generate().publicKey.toBase58();
    const e1 = await rejects(a.buildBuy(q, poor));
    expect([e1.code, e1.details.reason]).toEqual(["invalid", "insufficient_funds"]);
    const sellQ = await a.quote({ market: ref(live), outcome: "yes", side: "sell", shares: 1_000_000n, slippageBps: 100 });
    const e2 = await rejects(a.buildSell(sellQ, wallet.toBase58()));
    expect([e2.code, e2.details.reason]).toEqual(["invalid", "insufficient_shares"]);
    expect((await rejects(a.buildSell(q, wallet.toBase58()))).code).toBe("invalid");
    expect((await rejects(a.buildBuy({ ...q, venue: "jupiter" }, wallet.toBase58()))).code).toBe("invalid");
    expect((await rejects(a.buildBuy({ ...q, payload: { ...q.payload, cluster: "mainnet" } }, wallet.toBase58()))).code).toBe("invalid");
    chain.accounts.set(live.address, { data: patched(live, (b) => (b[312] = 1)), owner: programId }); // resolved meanwhile
    expect((await rejects(a.buildBuy(q, wallet.toBase58()))).code).toBe("market_closed");
  });
});

describe("pm_amm adapter — redeem, fills, positions", () => {
  const market = new web3.PublicKey(resolved.address);
  const yesMint = yesMintPda(programId, market);
  const noMint = noMintPda(programId, market);
  const winMint = resolved.winningSide === 1 ? yesMint : noMint;
  const loseMint = resolved.winningSide === 1 ? noMint : yesMint;
  const winner = resolved.winningSide === 1 ? "yes" : "no";

  it("buildRedeem: null until resolved / when nothing is held, else claim_winnings signed by the holder", async () => {
    const a = adapterFor();
    expect(await a.buildRedeem(ref(live), "yes", wallet.toBase58())).toBeNull();
    expect(await a.buildRedeem(ref(resolved), winner, wallet.toBase58())).toBeNull();
    chain.setToken(winMint, wallet, 7_000_000n);
    const built = (await a.buildRedeem(ref(resolved), winner, wallet.toBase58()))!;
    expect(built.txs[0]!.label).toBe("Collect winnings");
    const ixs = instructions(built.txs[0]!.base64);
    // CU limit, create the missing losing-side ATA (the program requires both), claim
    expect(ixs.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, PM_AMM_PROGRAM_ID]);
    expect(ixs[1]!.accounts[3]).toBe(loseMint.toBase58());
    expect(ixs[2]!.accounts).toEqual([
      wallet.toBase58(),
      resolved.address,
      USDC_MINT.devnet,
      resolved.yesMint,
      resolved.noMint,
      resolved.vault,
      ata(yesMint, wallet).toBase58(),
      ata(noMint, wallet).toBase58(),
      ata(usdcMint, wallet).toBase58(),
      TOKEN_PROGRAM,
    ]);
    expect(decodeTx(built.txs[0]!.base64).message.staticAccountKeys[0]!.equals(wallet)).toBe(true);
    expect(built.payload).toMatchObject({ kind: "pm_amm.redeem", winner, payout: "7000000" });
  });

  const bal = (mint: string, owner: string, amount: bigint) => ({ mint, owner, uiTokenAmount: { amount: amount.toString() } });
  const swapBuilt: BuildResult = {
    txs: [],
    payload: { kind: "pm_amm.swap", lastValidBlockHeight: 1_000, outcome: "yes", side: "buy", mints: { usdc: USDC_MINT.devnet, yes: live.yesMint, no: live.noMint } },
  };

  it("getFill reads what actually moved from token-balance deltas", async () => {
    const w = wallet.toBase58();
    chain.txs.set("sigBuy", {
      meta: {
        err: null,
        preTokenBalances: [bal(USDC_MINT.devnet, w, 100_000_000n), bal(USDC_MINT.devnet, PROTOCOL_DAO, 5n)],
        postTokenBalances: [bal(USDC_MINT.devnet, w, 95_000_000n), bal(live.yesMint, w, 8_765_432n), bal(USDC_MINT.devnet, PROTOCOL_DAO, 50_005n)],
      },
    });
    expect(await adapterFor().getFill(swapBuilt, "sigBuy", w)).toEqual({ state: "filled", sharesFilled: 8_765_432n, usdFilled: 5_000_000n, signature: "sigBuy" });

    chain.txs.set("sigSell", {
      meta: {
        err: null,
        preTokenBalances: [bal(USDC_MINT.devnet, w, 95_000_000n), bal(live.yesMint, w, 8_765_432n)],
        postTokenBalances: [bal(USDC_MINT.devnet, w, 99_700_000n), bal(live.yesMint, w, 0n)],
      },
    });
    const sell = { ...swapBuilt, payload: { ...swapBuilt.payload, side: "sell" } };
    expect(await adapterFor().getFill(sell, "sigSell", w)).toMatchObject({ state: "filled", sharesFilled: 8_765_432n, usdFilled: 4_700_000n });
  });

  it("getFill: pending, failed (program error named), expired", async () => {
    const a = adapterFor();
    const w = wallet.toBase58();
    expect(await a.getFill(swapBuilt, undefined, w)).toEqual({ state: "pending", sharesFilled: 0n, usdFilled: 0n });
    expect((await a.getFill(swapBuilt, "unknown", w)).state).toBe("pending");
    chain.txs.set("sigFail", { meta: { err: { InstructionError: [3, { Custom: 6007 }] } } });
    const failed = await a.getFill(swapBuilt, "sigFail", w);
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("SlippageExceeded");
    chain.blockHeight = 1_001;
    const expired = await a.getFill(swapBuilt, "unknown", w);
    expect(expired.state).toBe("failed");
    expect(expired.error).toContain("expired");
  });

  it("getPositions finds YES/NO holdings from the wallet alone; claimable once resolved", async () => {
    const liveNo = noMintPda(programId, new web3.PublicKey(live.address));
    chain.setToken(liveNo, wallet, 2_500_000n);
    chain.setToken(winMint, wallet, 7_000_000n);
    chain.setToken(loseMint, wallet, 1_000_000n);
    chain.setToken(web3.Keypair.generate().publicKey, wallet, 9n); // unrelated token: mint account missing
    const a = adapterFor();
    const byKey = (ps: Awaited<ReturnType<typeof a.getPositions>>) =>
      Object.fromEntries(ps.map((p) => [`${p.venueMarketId}:${p.outcome}`, [p.shares, p.claimable]]));
    const expected = {
      [`${live.address}:no`]: [2_500_000n, undefined],
      [`${resolved.address}:${winner}`]: [7_000_000n, 7_000_000n],
      [`${resolved.address}:${winner === "yes" ? "no" : "yes"}`]: [1_000_000n, 0n],
    };
    expect(byKey(await a.getPositions(wallet.toBase58()))).toEqual(expected);
    expect(byKey(await a.getPositionsForMarkets(wallet.toBase58(), [ref(live), ref(resolved), ref(markets.find((m) => m.group)!)]))).toEqual(expected);
    expect(await a.getPositions(web3.Keypair.generate().publicKey.toBase58())).toEqual([]);
  });
});

describe("pm_amm adapter — crew", () => {
  const creator = web3.Keypair.generate().publicKey;
  const endTs = NOW + 86_400;
  beforeEach(() => chain.setToken(usdcMint, creator, 500_000_000n));

  it("buildCreateMarket: one tx = initialize_market + first deposit, tradeable immediately", async () => {
    const built = await adapterFor().crew.buildCreateMarket({ creator: creator.toBase58(), name: "Will it rain?", endTs, initialPriceBps: 3500, seed: 20_000_000n });
    expect(built.txs).toHaveLength(1);
    const p = built.payload as PmAmmBuildPayload;
    const market = marketPda(programId, BigInt(p.marketId as string));
    expect(built.marketAddress).toBe(market.toBase58());
    const ixs = instructions(built.txs[0]!.base64);
    expect(ixs.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID, PM_AMM_PROGRAM_ID]);
    expect(built.txs[0]!.programs).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID]);
    const init = ixs[1]!;
    expect(init.accounts.slice(0, 6)).toEqual([
      creator.toBase58(),
      market.toBase58(),
      USDC_MINT.devnet,
      yesMintPda(programId, market).toBase58(),
      noMintPda(programId, market).toBase58(),
      vaultPda(programId, market).toBase58(),
    ]);
    // args: market_id u64, end_ts i64, name (u32 len + bytes), initial_price_bps u16
    expect(init.data.readBigUInt64LE(8).toString()).toBe(p.marketId);
    expect(Number(init.data.readBigInt64LE(16))).toBe(endTs);
    expect(init.data.subarray(28, 28 + init.data.readUInt32LE(24)).toString()).toBe("Will it rain?");
    expect(init.data.readUInt16LE(init.data.length - 2)).toBe(3500);
    const deposit = ixs[2]!;
    expect(deposit.accounts.slice(0, 5)).toEqual([creator.toBase58(), market.toBase58(), USDC_MINT.devnet, vaultPda(programId, market).toBase58(), ata(usdcMint, creator).toBase58()]);
    expect(deposit.data.readBigUInt64LE(8)).toBe(20_000_000n);
    expect(decodeTx(built.txs[0]!.base64).serialize().length).toBeLessThanOrEqual(1232);
  });

  it("buildCreateMarket validates name, odds, seed, end time and balance", async () => {
    const c = adapterFor().crew;
    const ok = { creator: creator.toBase58(), name: "Q?", endTs, initialPriceBps: 5000, seed: 20_000_000n };
    expect((await rejects(c.buildCreateMarket({ ...ok, name: "x".repeat(65) }))).details.reason).toBe("name_length");
    expect((await rejects(c.buildCreateMarket({ ...ok, name: "é".repeat(33) }))).details.reason).toBe("name_length");
    expect((await rejects(c.buildCreateMarket({ ...ok, name: " " }))).details.reason).toBe("name_length");
    expect((await rejects(c.buildCreateMarket({ ...ok, initialPriceBps: 99 }))).details.reason).toBe("initial_price");
    expect((await rejects(c.buildCreateMarket({ ...ok, initialPriceBps: 9901 }))).details.reason).toBe("initial_price");
    expect((await rejects(c.buildCreateMarket({ ...ok, seed: 999n }))).code).toBe("min_size");
    expect((await rejects(c.buildCreateMarket({ ...ok, endTs: NOW + 330 }))).details.reason).toBe("end_too_soon");
    expect((await rejects(c.buildCreateMarket({ ...ok, seed: 600_000_000n }))).details.reason).toBe("insufficient_funds");
  });

  it("buildCreateGroup: group tx, then one tx per answer (init + deposit + attach)", async () => {
    const answers = ["Arsenal", "Chelsea", "Spurs"];
    const built = await adapterFor().crew.buildCreateGroup({ creator: creator.toBase58(), name: "Who wins?", answers, endTs, seed: 30_000_000n });
    expect(built.txs).toHaveLength(4);
    expect(built.marketAddresses).toHaveLength(3);
    expect(new Set(built.marketAddresses).size).toBe(3);
    expect(instructions(built.txs[0]!.base64).map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID]);
    expect(instructions(built.txs[0]!.base64)[1]!.accounts.slice(0, 2)).toEqual([creator.toBase58(), built.groupAddress]);
    built.marketAddresses.forEach((address, i) => {
      const ixs = instructions(built.txs[i + 1]!.base64);
      expect(ixs.map((x) => x.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID, PM_AMM_PROGRAM_ID, PM_AMM_PROGRAM_ID]);
      expect(ixs[1]!.accounts[1]).toBe(address);
      expect(ixs[1]!.data.readUInt16LE(ixs[1]!.data.length - 2)).toBe(3333); // 10_000 / 3
      expect(ixs[2]!.data.readBigUInt64LE(8)).toBe(10_000_000n); // seed split evenly
      expect(ixs[3]!.accounts).toEqual([creator.toBase58(), built.groupAddress, address]);
      expect(ixs[3]!.data[8]).toBe(i);
      expect(decodeTx(built.txs[i + 1]!.base64).serialize().length).toBeLessThanOrEqual(1232);
    });
    expect(built.payload).toMatchObject({ kind: "pm_amm.create_group", seedPerLeg: "10000000", sequential: true });
    const c = adapterFor().crew;
    expect((await rejects(c.buildCreateGroup({ creator: creator.toBase58(), name: "Q", answers: ["only"], endTs, seed: 30_000_000n }))).details.reason).toBe("leg_count");
    expect((await rejects(c.buildCreateGroup({ creator: creator.toBase58(), name: "Q", answers: Array.from({ length: 33 }, (_, i) => `a${i}`), endTs, seed: 99_000_000n }))).details.reason).toBe("leg_count");
  });

  it("buildResolve: creator only, only after end_ts", async () => {
    const c = adapterFor().crew;
    expect((await rejects(c.buildResolve(ref(live), "yes", live.authority))).details.reason).toBe("not_ended");
    const after = createPmAmmAdapter({}, { connection: chain.conn, chainNow: async () => live.endTs + 1 }).crew;
    expect((await rejects(after.buildResolve(ref(live), "yes", wallet.toBase58()))).details.reason).toBe("not_authority");
    const built = await after.buildResolve(ref(live), "no", live.authority);
    const ixs = instructions(built.txs[0]!.base64);
    expect(ixs.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID]);
    expect(ixs[1]!.accounts).toEqual([live.authority, live.address]);
    expect(ixs[1]!.data[8]).toBe(1); // Side::No
    expect((await rejects(after.buildResolve(ref(resolved), "yes", resolved.authority))).details.reason).toBe("already_resolved");
  });

  it("buildResolve on a group leg: resolve_group(winning leg) + cascade over every leg", async () => {
    const after = createPmAmmAdapter({}, { connection: chain.conn, chainNow: async () => openGroup.endTs + 1 }).crew;
    const winner = markets.find((m) => m.address === openGroup.legs[1])!;
    expect((await rejects(after.buildResolve(ref(winner), "no", openGroup.authority))).details.reason).toBe("group_needs_winner");
    const built = await after.buildResolve(ref(winner), "yes", openGroup.authority);
    expect(built.txs).toHaveLength(2);
    const head = instructions(built.txs[0]!.base64);
    expect(head[1]!.accounts).toEqual([openGroup.authority, openGroup.address]);
    expect(head[1]!.data[8]).toBe(1); // winning_leg
    const cascade = instructions(built.txs[1]!.base64).slice(1);
    expect(cascade.map((i) => i.accounts)).toEqual(openGroup.legs.map((leg) => [openGroup.address, leg]));
    expect(cascade.map((i) => i.data[8])).toEqual(openGroup.legs.map((_, i) => i));
  });

  it("buildCreateMarket with a separate authority: authority = init account #0 (rent payer), creator deposits and pays the fee", async () => {
    const authority = web3.Keypair.generate().publicKey;
    const built = await adapterFor().crew.buildCreateMarket({ creator: creator.toBase58(), authority: authority.toBase58(), name: "Will it snow?", endTs, initialPriceBps: 5000, seed: 5_000_000n });
    const tx = decodeTx(built.txs[0]!.base64);
    expect(tx.message.header.numRequiredSignatures).toBe(2);
    expect(tx.message.staticAccountKeys[0]!.toBase58()).toBe(creator.toBase58()); // fee payer
    expect((built.payload as PmAmmBuildPayload).signers).toEqual([creator.toBase58(), authority.toBase58()]);
    const [, init, deposit] = instructions(built.txs[0]!.base64);
    expect(init!.accounts[0]).toBe(authority.toBase58());
    expect(deposit!.accounts[0]).toBe(creator.toBase58());
    expect(deposit!.accounts[4]).toBe(ata(usdcMint, creator).toBase58()); // the seed leaves the creator's USDC
    expect(built.payload).toMatchObject({ authority: authority.toBase58() });
  });

  it("buildCreateGroup with a separate authority: group, leg init and attach are the authority's; deposits the creator's", async () => {
    const authority = web3.Keypair.generate().publicKey;
    const built = await adapterFor().crew.buildCreateGroup({ creator: creator.toBase58(), authority: authority.toBase58(), name: "Yes or no?", answers: ["Yes", "No"], endTs, seed: 10_000_000n });
    expect(instructions(built.txs[0]!.base64)[1]!.accounts[0]).toBe(authority.toBase58());
    for (const t of built.txs.slice(1)) {
      const [, init, deposit, attach] = instructions(t.base64);
      expect([init!.accounts[0], deposit!.accounts[0], attach!.accounts[0]]).toEqual([authority.toBase58(), creator.toBase58(), authority.toBase58()]);
      expect(decodeTx(t.base64).message.staticAccountKeys[0]!.toBase58()).toBe(creator.toBase58());
      expect(decodeTx(t.base64).serialize().length).toBeLessThanOrEqual(1232);
    }
  });

  it("buildCancelGroup: authority only, after end_ts; cancel then cascade every leg; standalone has no cancel", async () => {
    const before = adapterFor().crew;
    expect((await rejects(before.buildCancelGroup!(ref(markets.find((m) => m.address === openGroup.legs[0])!), openGroup.authority))).details.reason).toBe("not_ended");
    const after = createPmAmmAdapter({}, { connection: chain.conn, chainNow: async () => openGroup.endTs + 1 }).crew;
    expect((await rejects(after.buildCancelGroup!({ venueMarketId: openGroup.address, meta: {} }, wallet.toBase58()))).details.reason).toBe("not_authority");
    expect((await rejects(after.buildCancelGroup!(ref(live), live.authority))).details.reason).toBe("not_group");
    const built = await after.buildCancelGroup!({ venueMarketId: openGroup.legs[0]!, meta: {} }, openGroup.authority);
    const head = instructions(built.txs[0]!.base64);
    expect(head.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID]);
    expect(head[1]!.accounts).toEqual([openGroup.authority, openGroup.address]);
    expect(head[1]!.data.subarray(0, 8)).toEqual(createHash("sha256").update("global:cancel_group_market").digest().subarray(0, 8));
    const cascade = built.txs.slice(1).flatMap((t) => instructions(t.base64).slice(1));
    expect(cascade.map((i) => i.accounts)).toEqual(openGroup.legs.map((leg) => [openGroup.address, leg]));
    expect(decodeTx(built.txs[0]!.base64).message.staticAccountKeys[0]!.toBase58()).toBe(openGroup.authority); // the authority pays settle fees
  });

  it("readCreatorFees: sums the authority's USDC increase over successful swaps on this market only", async () => {
    const a = adapterFor();
    const market = new web3.PublicKey(live.address);
    const creatorKey = live.authority;
    const swapData = Buffer.concat([createHash("sha256").update("global:swap").digest().subarray(0, 8), Buffer.from([0]), Buffer.alloc(16)]);
    const mkTx = (opts: { market?: string; delta: bigint; err?: unknown; signer?: string; data?: Buffer }) => {
      const signer = opts.signer ?? wallet.toBase58();
      const keys = [signer, opts.market ?? market.toBase58()].map((k) => new web3.PublicKey(k));
      return {
        blockTime: NOW,
        meta: {
          err: opts.err ?? null,
          preTokenBalances: [{ mint: USDC_MINT.devnet, owner: creatorKey, uiTokenAmount: { amount: "1000" } }],
          postTokenBalances: [{ mint: USDC_MINT.devnet, owner: creatorKey, uiTokenAmount: { amount: (1000n + opts.delta).toString() } }],
          loadedAddresses: { writable: [], readonly: [] },
        },
        transaction: {
          message: {
            getAccountKeys: () => ({ get: (i: number) => (i === 2 ? programId : keys[i]) }),
            compiledInstructions: [{ programIdIndex: 2, accountKeyIndexes: [0, 1], data: opts.data ?? swapData }],
          },
        },
      };
    };
    chain.txs.set("s1", mkTx({ delta: 10_000n }));
    chain.txs.set("s2", mkTx({ delta: 20_001n }));
    chain.txs.set("s3", mkTx({ delta: 99n, err: { InstructionError: [0, { Custom: 6007 }] } }));
    chain.txs.set("s4", mkTx({ delta: 77n, market: markets.find((m) => m.address !== live.address)!.address }));
    chain.txs.set("s5", mkTx({ delta: 55n, data: Buffer.alloc(25) })); // not a swap
    chain.txs.set("s6", mkTx({ delta: 5n, signer: creatorKey })); // the creator trading their own market
    const sigs = ["s6", "s5", "s4", "s3", "s2", "s1"].map((signature) => ({ signature, err: signature === "s3" ? {} : null }));
    const conn = chain.conn as unknown as Record<string, unknown>;
    const withSigs = { ...conn, getSignaturesForAddress: async (_k: PublicKey, o: { until?: string }) => (o.until ? sigs.slice(0, sigs.findIndex((x) => x.signature === o.until)) : sigs) };
    const b = createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet" }, { connection: withSigs as unknown as Connection, chainNow: async () => NOW });
    expect(await b.crew.readCreatorFees!(ref(live))).toEqual({ fees: 30_001n, swaps: 2, newest: "s6" });
    expect(await b.crew.readCreatorFees!(ref(live), { until: "s2" })).toEqual({ fees: 0n, swaps: 0, newest: "s6" });
    expect(await b.crew.readCreatorFees!(ref(live), { until: "s6" })).toEqual({ fees: 0n, swaps: 0, newest: "s6" });
    void a;
  });

  it("quoteLiquidity / buildAddLiquidity / buildAccrue", async () => {
    const c = adapterFor().crew;
    const pool = (live.totalLpShares >> 48n) + TRADER_USDC; // what the mock vault holds
    const q = await c.quoteLiquidity(ref(live), 25_000_000n);
    expect(q.pool).toBe(pool);
    expect(q.poolAfter).toBe(pool + 25_000_000n);
    expect(q.shareBps).toBeGreaterThan(0);
    expect(q.shareBps).toBeLessThan(10_000);
    expect((await rejects(c.quoteLiquidity(ref(resolved), 5_000_000n))).code).toBe("market_closed");

    const add = await c.buildAddLiquidity(ref(live), 5_000_000n, wallet.toBase58());
    const ixs = instructions(add.txs[0]!.base64);
    expect(ixs.map((i) => i.program)).toEqual([COMPUTE_BUDGET_PROGRAM, PM_AMM_PROGRAM_ID]);
    expect(ixs[1]!.accounts[0]).toBe(wallet.toBase58());
    expect(ixs[1]!.data.readBigUInt64LE(8)).toBe(5_000_000n);
    expect((await rejects(c.buildAddLiquidity(ref(live), 999n, wallet.toBase58()))).code).toBe("min_size");

    const accrue = (await c.buildAccrue(ref(live), wallet.toBase58()))!;
    expect(instructions(accrue.txs[0]!.base64)[1]!.accounts).toEqual([live.address]);
    expect(await c.buildAccrue(ref(resolved), wallet.toBase58())).toBeNull();
    const sameSecond = createPmAmmAdapter({}, { connection: chain.conn, chainNow: async () => live.lastAccrualTs }).crew;
    expect(await sameSecond.buildAccrue(ref(live), wallet.toBase58())).toBeNull();
  });

  it("faucet: devnet only, reports the faucet's answer", async () => {
    const calls: { url: string; body: string }[] = [];
    const fakeFetch = (async (url: string, init: { body: string }) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify({ ok: true, signature: "sig123", amount: 1000 }), { status: 200 });
    }) as unknown as typeof fetch;
    const dev = createPmAmmAdapter({}, { connection: chain.conn, fetch: fakeFetch });
    expect(await dev.crew.faucet!(wallet.toBase58())).toEqual({ ok: true, detail: "sig123" });
    expect(calls).toEqual([{ url: "https://pm-amm-devnet.vercel.app/api/faucet", body: JSON.stringify({ wallet: wallet.toBase58() }) }]);
    const limited = createPmAmmAdapter({}, { connection: chain.conn, fetch: (async () => new Response(JSON.stringify({ error: "rate limited" }), { status: 429, headers: { "retry-after": "3600" } })) as unknown as typeof fetch });
    expect(await limited.crew.faucet!(wallet.toBase58())).toEqual({ ok: false, detail: "429 rate limited (retry after 3600s)" });
    const main = createPmAmmAdapter({ PM_AMM_CLUSTER: "mainnet" }, { connection: chain.conn, fetch: fakeFetch });
    expect((await main.crew.faucet!(wallet.toBase58())).ok).toBe(false);
    expect(calls).toHaveLength(1); // mainnet never reaches the network
  });
});
