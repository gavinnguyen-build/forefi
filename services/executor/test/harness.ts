/** Test doubles + a throwaway Postgres database built from the real migration. */
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  bps,
  type BuildResult,
  type FillStatus,
  type Liquidity,
  type MarketRef,
  type NormalizedEvent,
  type Outcome,
  type PmAmmCrew,
  type PricePoint,
  type PriceUpdate,
  type QuoteRequest,
  type RegionRule,
  SHARE_UNIT,
  type VenueAdapter,
  type VenueId,
  type VenuePosition,
  type VenueQuote,
} from "@forefi/shared-types";
import { type AddressLookupTableAccount, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import pg from "pg";
import type { Adapters } from "../src/adapters.js";
import { createServices, type Services } from "../src/app.js";
import { dollarTokensOf } from "../src/balance.js";
import { type AccountState, type Chain, lookupResolver, type Simulation, type TxStatus } from "../src/chain.js";
import { DEFAULT_TIMING, JUPUSD_MINT, loadEnvFile, REPO_ROOT, type Timing, USDC_MINT } from "../src/config.js";
import { createPool, type OrderRow, type Pool } from "../src/db.js";
import type { DemoConfig } from "../src/demo.js";
import { MemoryBus } from "../src/realtime.js";
import { LocalPicker } from "../src/router-client.js";
import { type AuthoritySigner, PM_AMM_PROGRAM_ID } from "../src/signer/authority.js";
import { parseTokenAccountData } from "../src/signer/guard.js";
import { SYSTEM_PROGRAM, TOKEN_PROGRAM } from "../src/signer/inspect.js";
import { type CanSign, type Signer, SignerSet } from "../src/signer/types.js";
import type { SwapOrder, SwapProvider } from "../src/sweep.js";
import { decodeTx, signatureOf } from "../src/tx.js";

export const FAST: Timing = { ...DEFAULT_TIMING, tickMs: 5, pollMs: 0, fillPollMs: 0, retryBackoffMs: 0, resendMs: 0, inlineAdvanceMs: 10_000, confirmTimeoutMs: 2_000, balanceCacheSec: 1 };

// ───────────── database ─────────────
export interface TestDb {
  pool: Pool;
  drop(): Promise<void>;
}

/** Creates `forefi_exec_test_<random>` from infra/supabase/migrations/0001_init.sql; drop() removes it. */
export async function createTestDb(): Promise<TestDb> {
  loadEnvFile();
  const base = process.env.DATABASE_URL ?? "postgresql://forefi:forefi@localhost:5442/forefi";
  const name = `forefi_exec_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString(), 8);
  // Every migration, in order (0001_init.sql first).
  const migrations = resolve(REPO_ROOT, "infra/supabase/migrations");
  for (const f of readdirSync(migrations).filter((x) => x.endsWith(".sql")).sort()) await pool.query(readFileSync(resolve(migrations, f), "utf8"));
  return {
    pool,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`drop database if exists ${name} with (force)`);
      await c.end();
    },
  };
}

// ───────────── chain ─────────────
export class FakeChain implements Chain {
  readonly balances = new Map<string, bigint>();
  readonly statuses = new Map<string, TxStatus>();
  readonly expired = new Set<string>();
  readonly landed: string[] = [];
  readonly tables: AddressLookupTableAccount[] = [];
  sendCalls = 0;
  /** A sent transaction confirms immediately. */
  landOnSend = true;
  /** Simulate the process dying around the broadcast. */
  crash: null | "before_send" | "after_send" = null;
  constructor(readonly cluster: "mainnet" | "devnet" = "mainnet") {}

  setBalance(owner: string, mint: string, amount: bigint): void {
    this.balances.set(`${owner}:${mint}`, amount);
    this.setToken(ataOf(owner, mint), { mint, owner, amount });
  }
  async getTokenBalance(owner: string, mint: string): Promise<bigint> {
    return this.balances.get(`${owner}:${mint}`) ?? 0n;
  }
  async sendRaw(signedBase64: string): Promise<string> {
    this.sendCalls++;
    const sig = signatureOf(signedBase64);
    if (this.crash === "before_send") {
      this.crash = null;
      throw new Error("simulated crash before the broadcast");
    }
    if (this.landOnSend && !this.statuses.has(sig)) {
      this.statuses.set(sig, { state: "confirmed" });
      this.landed.push(sig);
    }
    if (this.crash === "after_send") {
      this.crash = null;
      throw new Error("simulated crash after the broadcast");
    }
    return sig;
  }
  async getSignatureStatus(signature: string): Promise<TxStatus> {
    return this.statuses.get(signature) ?? { state: "not_found" };
  }
  async isBlockhashValid(blockhash: string): Promise<boolean> {
    return !this.expired.has(blockhash);
  }
  async getLatestBlockhash(): Promise<string> {
    return Keypair.generate().publicKey.toBase58();
  }
  async getLookupTables(keys: PublicKey[]): Promise<AddressLookupTableAccount[]> {
    return this.tables.filter((t) => keys.some((k) => k.equals(t.key)));
  }

  /** Accounts by address, for simulate(). setBalance() keeps the owner's associated token account here too. */
  readonly accounts = new Map<string, AccountState>();
  simulateError: Error | null = null;
  simulateCalls = 0;
  setToken(address: string, t: { mint: string; owner: string; amount: bigint; delegate?: string; delegatedAmount?: bigint; closeAuthority?: string }): void {
    this.accounts.set(address, { lamports: 2_039_280n, owner: TOKEN_PROGRAM, data: tokenAccountData(t) });
  }
  tokenAmount(address: string): bigint {
    return parseTokenAccountData(this.accounts.get(address))?.amount ?? 0n;
  }
  /**
   * Runs the transaction against a copy of `accounts`. Instructions built by `effectTx`
   * (data = [2, JSON]) carry what the "program" does; every other instruction does nothing.
   */
  async simulate(txBase64: string, accounts: string[]): Promise<Simulation> {
    this.simulateCalls++;
    if (this.simulateError) throw this.simulateError;
    const state = new Map(this.accounts);
    for (const ix of decodeTx(txBase64).message.compiledInstructions) {
      if (ix.data[0] !== 2) continue;
      for (const e of JSON.parse(Buffer.from(ix.data.subarray(1)).toString("utf8")) as Effect[]) {
        const cur = state.get(e.account) ?? null;
        const tok = parseTokenAccountData(cur);
        if (e.op === "token") {
          const base = tok ?? { mint: e.mint!, owner: e.owner!, amount: 0n };
          const amount = base.amount + BigInt(e.delta!);
          if (amount < 0n) throw new Error("simulated program error: insufficient funds");
          state.set(e.account, { lamports: cur?.lamports ?? 2_039_280n, owner: TOKEN_PROGRAM, data: tokenAccountData({ ...base, delegate: tok?.delegate ?? undefined, delegatedAmount: tok?.delegatedAmount, closeAuthority: tok?.closeAuthority ?? undefined, amount }) });
        } else if (e.op === "authority" && tok) {
          state.set(e.account, { ...cur!, data: tokenAccountData({ ...tok, delegate: e.delegate ?? tok.delegate ?? undefined, delegatedAmount: e.delegate ? BigInt(e.delta ?? "0") : tok.delegatedAmount, closeAuthority: e.closeAuthority ?? tok.closeAuthority ?? undefined, owner: e.owner ?? tok.owner }) });
        } else if (e.op === "close") {
          state.delete(e.account);
        } else if (e.op === "sol") {
          const lamports = (cur?.lamports ?? 0n) + BigInt(e.delta!);
          if (lamports <= 0n) state.delete(e.account);
          else state.set(e.account, { lamports, owner: cur?.owner ?? e.owner ?? SYSTEM_PROGRAM, data: cur?.data ?? Buffer.alloc(e.space ?? 0) });
        }
      }
    }
    return { before: accounts.map((a) => this.accounts.get(a) ?? null), after: accounts.map((a) => state.get(a) ?? null) };
  }
}

/** What a fake program does to one account when the fake chain simulates it. Amounts are decimal strings. */
export interface Effect {
  op: "token" | "authority" | "close" | "sol";
  account: string;
  /** token: change of the balance; sol: change in lamports; authority+delegate: delegated amount. */
  delta?: string;
  /** token: used when the account does not exist yet. authority: new owner. sol: owner program of a new account. */
  mint?: string;
  owner?: string;
  delegate?: string;
  closeAuthority?: string;
  /** sol: data size of a new account (its rent is capped by it). */
  space?: number;
}

export function tokenAccountData(t: { mint: string; owner: string; amount: bigint; delegate?: string; delegatedAmount?: bigint; closeAuthority?: string }): Buffer {
  const d = Buffer.alloc(165);
  new PublicKey(t.mint).toBuffer().copy(d, 0);
  new PublicKey(t.owner).toBuffer().copy(d, 32);
  d.writeBigUInt64LE(t.amount, 64);
  if (t.delegate) {
    d.writeUInt32LE(1, 72);
    new PublicKey(t.delegate).toBuffer().copy(d, 76);
    d.writeBigUInt64LE(t.delegatedAmount ?? 0n, 121);
  }
  d[108] = 1;
  if (t.closeAuthority) {
    d.writeUInt32LE(1, 129);
    new PublicKey(t.closeAuthority).toBuffer().copy(d, 133);
  }
  return d;
}

export const ataOf = (owner: string, mint: string): string => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true).toBase58();

/** A real v0 transaction with one instruction of `program` that, on the fake chain, has the given effects. */
export function effectTx(program: PublicKey, wallet: string, effects: Effect[], blockhash = Keypair.generate().publicKey.toBase58()): string {
  const touched = [...new Set(effects.map((e) => e.account))].filter((a) => a !== wallet);
  const ix = new TransactionInstruction({
    programId: program,
    keys: [{ pubkey: new PublicKey(wallet), isSigner: true, isWritable: true }, ...touched.map((a) => ({ pubkey: new PublicKey(a), isSigner: false, isWritable: true }))],
    data: Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify(effects), "utf8")]),
  });
  const msg = new TransactionMessage({ payerKey: new PublicKey(wallet), recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

// ───────────── venue ─────────────
export function venueTx(program: PublicKey, wallet: string, vault: PublicKey, blockhash = Keypair.generate().publicKey.toBase58()): string {
  const ix = new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: new PublicKey(wallet), isSigner: true, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([1]),
  });
  const msg = new TransactionMessage({ payerKey: new PublicKey(wallet), recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

/** Scriptable VenueAdapter. Prices are micros per share. */
export class MockVenue implements VenueAdapter {
  readonly chain = "solana" as const;
  readonly collateral = { symbol: "USDC", mint: USDC_MINT, decimals: 6 };
  readonly program = Keypair.generate().publicKey;
  /** The venue's custody: a program-derived (off-curve) address, like a real escrow/vault authority. */
  readonly vault = PublicKey.findProgramAddressSync([Buffer.from("vault")], this.program)[0];
  readonly programIds: string[];
  /** Price to buy one share. */
  price = 500_000n;
  /** Price received when selling one share (defaults to `price`). */
  bid: bigint | null = null;
  feeBps = 100n;
  blocked: string[] = [];
  quoteCalls = 0;
  buildCalls = 0;
  submitCalls = 0;
  redeemable = false;
  history: PricePoint[] = [];
  /** getFill answers, in order; the last one repeats. Empty → filled as quoted. */
  fills: FillStatus[] = [];
  quoteError: Error | null = null;
  buildError: Error | null = null;
  /** Set by createWorld: where a venue-submitted transaction lands. */
  net: FakeChain | null = null;
  submit?: (signedBase64: string, built: BuildResult) => Promise<{ signature?: string; venueOrderId?: string }>;

  constructor(
    readonly id: VenueId,
    private readonly submitVia: "rpc" | "venue" = "rpc",
  ) {
    this.programIds = [this.program.toBase58()];
    if (submitVia === "venue") {
      this.submit = async (signedBase64) => {
        this.submitCalls++;
        return { signature: await this.net!.sendRaw(signedBase64) };
      };
    }
  }

  async *listEvents(): AsyncIterable<NormalizedEvent> {}
  async getEvent(): Promise<NormalizedEvent | null> {
    return null;
  }
  /** What one price poll answers (streamPrices yields it once per market, then ends). Null → nothing. */
  live: { yes: bigint; no: bigint } | null = null;
  async *streamPrices(markets: MarketRef[] = []): AsyncIterable<PriceUpdate> {
    if (!this.live) return;
    for (const m of markets) yield { venue: this.id, venueMarketId: m.venueMarketId, yesPrice: this.live.yes, noPrice: this.live.no, ts: Date.now() };
  }
  async getPriceHistory(): Promise<PricePoint[]> {
    return this.history;
  }
  async getLiquidity(): Promise<Liquidity> {
    return { kind: "rfq" };
  }
  async quote(req: QuoteRequest): Promise<VenueQuote> {
    this.quoteCalls++;
    if (this.quoteError) throw this.quoteError;
    const slip = BigInt(req.slippageBps);
    if (req.side === "buy") {
      const usd = req.usd!;
      const fee = bps(usd, this.feeBps);
      const shares = ((usd - fee) * SHARE_UNIT) / this.price;
      return { venue: this.id, market: req.market, outcome: req.outcome, side: "buy", usd, shares, avgPrice: (usd * SHARE_UNIT) / shares, fee, limit: shares - bps(shares, slip), expiresAt: Date.now() + 30_000, payload: { shares, usd } };
    }
    const shares = req.shares!;
    const gross = (shares * (this.bid ?? this.price)) / SHARE_UNIT;
    const fee = bps(gross, this.feeBps);
    const usd = gross - fee;
    return { venue: this.id, market: req.market, outcome: req.outcome, side: "sell", usd, shares, avgPrice: (usd * SHARE_UNIT) / shares, fee, limit: usd - bps(usd, slip), expiresAt: Date.now() + 30_000, payload: { shares, usd } };
  }
  private build(q: VenueQuote, wallet: string, label: string): BuildResult {
    this.buildCalls++;
    if (this.buildError) throw this.buildError;
    return {
      txs: [{ base64: venueTx(this.program, wallet, this.vault), label, programs: this.programIds, submitVia: this.submitVia }],
      venueOrderId: `${this.id}-order-${this.buildCalls}`,
      payload: { shares: q.shares, usd: q.usd }, // bigint on purpose: must survive the DB round trip
    };
  }
  async buildBuy(q: VenueQuote, wallet: string): Promise<BuildResult> {
    return this.build(q, wallet, "Buy");
  }
  async buildSell(q: VenueQuote, wallet: string): Promise<BuildResult> {
    return this.build(q, wallet, "Sell");
  }
  async buildRedeem(_m: MarketRef, _o: Outcome, wallet: string): Promise<BuildResult | null> {
    if (!this.redeemable) return null;
    this.redeemable = false;
    return { txs: [{ base64: venueTx(this.program, wallet, this.vault), label: "Collect", submitVia: this.submitVia }] };
  }
  async getFill(built: BuildResult): Promise<FillStatus> {
    if (this.fills.length > 0) return this.fills.length > 1 ? this.fills.shift()! : this.fills[0]!;
    const p = built.payload as { shares: bigint; usd: bigint };
    if (typeof p.shares !== "bigint") throw new Error("payload lost its bigint");
    return { state: "filled", sharesFilled: p.shares, usdFilled: p.usd };
  }
  async getPositions(): Promise<VenuePosition[]> {
    return [];
  }
  regionPolicy(): RegionRule[] {
    return this.blocked.length ? [{ blocked: this.blocked, reason: "not offered there" }] : [];
  }
}

/**
 * A real pm-AMM-shaped transaction (real program id + Anchor discriminators, so the market-authority
 * allowlist in signer/authority.ts sees what it would on chain). `ixs[i].signer` is account #0.
 */
export function pmAmmTx(payer: string, ixs: { name: string; signer: string; extra?: string[] }[], blockhash = Keypair.generate().publicKey.toBase58()): string {
  const program = new PublicKey(PM_AMM_PROGRAM_ID);
  const instructions = ixs.map(
    (ix) =>
      new TransactionInstruction({
        programId: program,
        keys: [{ pubkey: new PublicKey(ix.signer), isSigner: true, isWritable: true }, ...(ix.extra ?? []).map((a) => ({ pubkey: new PublicKey(a), isSigner: false, isWritable: true }))],
        data: Buffer.concat([createHash("sha256").update(`global:${ix.name}`).digest().subarray(0, 8), Buffer.alloc(8)]),
      }),
  );
  const msg = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash, instructions }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

/** pm_amm mock with the crew interface. With `p.authority`, it builds the two-signer create of docs/DECISIONS.md D1. */
export class MockPmAmm extends MockVenue {
  readonly cluster = "mainnet" as const;
  crewBuilds = 0;
  cancels = 0;
  private createTx(creator: string, authority: string | undefined, market: string): string {
    if (!authority) return venueTx(this.program, creator, this.vault);
    return pmAmmTx(creator, [
      { name: "initialize_market", signer: authority, extra: [market] },
      { name: "deposit_liquidity", signer: creator, extra: [market] },
    ]);
  }
  readonly crew: PmAmmCrew = {
    buildCreateMarket: async (p) => {
      this.crewBuilds++;
      const marketAddress = Keypair.generate().publicKey.toBase58();
      return { txs: [{ base64: this.createTx(p.creator, p.authority, marketAddress), label: "Open market" }], marketAddress };
    },
    buildCreateGroup: async (p) => {
      this.crewBuilds++;
      const marketAddresses = p.answers.map(() => Keypair.generate().publicKey.toBase58());
      return { txs: [{ base64: this.createTx(p.creator, p.authority, marketAddresses[0]!), label: "Open market" }], groupAddress: Keypair.generate().publicKey.toBase58(), marketAddresses };
    },
    buildResolve: async (m, _o, authority) => ({ txs: [{ base64: pmAmmTx(authority, [{ name: "resolve_market", signer: authority, extra: [m.venueMarketId] }]), label: "Settle" }] }),
    buildCancelGroup: async (m, authority) => {
      if (!m.meta?.groupAddress) throw Object.assign(new Error("not a group"), { details: { reason: "not_group" } });
      this.cancels++;
      return { txs: [{ base64: pmAmmTx(authority, [{ name: "cancel_group_market", signer: authority, extra: [String(m.meta.groupAddress)] }]), label: "Cancel" }] };
    },
    quoteLiquidity: async (_m, usd) => ({ pool: 100_000_000n, poolAfter: 100_000_000n + usd, shareBps: 2_500 }),
    buildAddLiquidity: async (_m, _usd, wallet) => ({ txs: [{ base64: venueTx(this.program, wallet, this.vault), label: "Add" }] }),
    buildAccrue: async () => null,
  };
  constructor() {
    super("pm_amm");
    this.programIds.push(PM_AMM_PROGRAM_ID);
  }
}

// ───────────── signer ─────────────
/** Signs with test keypairs. `enabled=false` behaves like "no one-tap grant". */
export class MockSigner implements Signer {
  readonly name = "mock";
  readonly keys = new Map<string, Keypair>();
  enabled = true;
  signCalls = 0;
  refuse: Error | null = null;
  async canSign(): Promise<CanSign> {
    return this.enabled ? { ok: true } : { ok: false, reason: "disabled" };
  }
  async sign(_userId: string, wallet: string, txBase64: string): Promise<string> {
    this.signCalls++;
    if (this.refuse) throw this.refuse;
    return signWith(this.keys.get(wallet)!, txBase64);
  }
}

export function signWith(kp: Keypair, txBase64: string): string {
  const tx = decodeTx(txBase64);
  tx.sign([kp]);
  return Buffer.from(tx.serialize()).toString("base64");
}

export class MockSwap implements SwapProvider {
  readonly program = Keypair.generate().publicKey;
  readonly programIds = [this.program.toBase58()];
  executed: string[] = [];
  /** Replace to play a compromised swap API. */
  build: ((p: { wallet: string; amount: bigint }) => SwapOrder) | null = null;
  async order(p: { wallet: string; amount: bigint }): Promise<SwapOrder | null> {
    if (this.build) return this.build(p);
    const out = p.amount - 100n;
    const effects: Effect[] = [
      { op: "token", account: ataOf(p.wallet, JUPUSD_MINT), mint: JUPUSD_MINT, owner: p.wallet, delta: (-p.amount).toString() },
      { op: "token", account: ataOf(p.wallet, USDC_MINT), mint: USDC_MINT, owner: p.wallet, delta: out.toString() },
    ];
    return { txBase64: effectTx(this.program, p.wallet, effects), requestId: "req-1", outAmount: out, cosigned: false };
  }
  async execute(signedBase64: string): Promise<{ signature: string }> {
    this.executed.push(signedBase64);
    return { signature: signatureOf(signedBase64) };
  }
}

// ───────────── world ─────────────
export interface World {
  pool: Pool;
  chain: FakeChain;
  bus: MemoryBus;
  signer: MockSigner;
  swap: MockSwap;
  adapters: Adapters;
  services: Services;
  /** A second set of services over the same DB = the process after a restart. */
  restart(timing?: Partial<Timing>): Services;
}

/** `signers` replaces the default MockSigner (e.g. the real Privy signer with a fake Privy client). */
export function createWorld(pool: Pool, adapters: Adapters, timing: Partial<Timing> = {}, opts: { signers?: Signer[]; authority?: AuthoritySigner; demo?: DemoConfig } = {}): World {
  const chain = new FakeChain();
  const bus = new MemoryBus();
  const signer = new MockSigner();
  const swap = new MockSwap();
  const guard = { db: pool, lookup: lookupResolver({ mainnet: chain }), dollarTokens: dollarTokensOf(adapters) };
  for (const a of Object.values(adapters)) if (a instanceof MockVenue) a.net = chain;
  const make = (t: Partial<Timing>) =>
    createServices({
      pool,
      adapters,
      signers: new SignerSet(opts.signers ?? [signer], guard),
      chains: { mainnet: chain },
      picker: new LocalPicker(),
      publisher: bus,
      cache: bus,
      swap,
      pmAmmCluster: "mainnet",
      defaultSlippageBps: 200,
      forefiFeeBps: 0,
      defaultPerTradeMicros: 250_000_000n,
      defaultPerDayMicros: 1_000_000_000n,
      timing: { ...FAST, ...timing, ...t },
      authority: opts.authority ?? null,
      demo: opts.demo ?? null,
    });
  return { pool, chain, bus, signer, swap, adapters, services: make({}), restart: (t = {}) => make(t) };
}

export interface TestUser {
  id: string;
  wallet: string;
  keypair: Keypair;
}

let seq = 0;
export async function addUser(w: World, opts: { usdc?: bigint; region?: string; grant?: { perTrade: bigint; perDay: bigint } } = {}): Promise<TestUser> {
  const keypair = Keypair.generate();
  const wallet = keypair.publicKey.toBase58();
  const r = await w.pool.query<{ id: string }>("insert into users (handle, region) values ($1, $2) returning id", [`user${++seq}_${randomBytes(3).toString("hex")}`, opts.region ?? null]);
  const id = r.rows[0]!.id;
  await w.pool.query("insert into wallets (user_id, address, privy_wallet_id) values ($1, $2, $3)", [id, wallet, `privy-${id}`]);
  if (opts.grant) {
    await w.pool.query("insert into session_grants (user_id, signer_id, per_trade_micros, per_day_micros, expires_at) values ($1, 'quorum', $2, $3, now() + interval '30 days')", [id, opts.grant.perTrade.toString(), opts.grant.perDay.toString()]);
  }
  w.signer.keys.set(wallet, keypair);
  w.chain.setBalance(wallet, USDC_MINT, opts.usdc ?? 100_000_000n);
  return { id, wallet, keypair };
}

export async function addMarket(pool: Pool, venue: VenueId, opts: { title?: string; status?: string } = {}): Promise<string> {
  const ev = await pool.query<{ id: string }>("insert into events (venue_id, venue_event_id, title) values ($1, $2, $3) returning id", [venue, `ev-${randomBytes(4).toString("hex")}`, opts.title ?? "Will it rain tomorrow?"]);
  const m = await pool.query<{ id: string }>("insert into markets (event_id, venue_id, venue_market_id, title, status, meta) values ($1, $2, $3, $4, $5, $6::jsonb) returning id", [
    ev.rows[0]!.id,
    venue,
    `mk-${randomBytes(4).toString("hex")}`,
    opts.title ?? "Will it rain tomorrow?",
    opts.status ?? "open",
    JSON.stringify({ ticker: "RAIN" }),
  ]);
  return m.rows[0]!.id;
}

export async function groupMarkets(pool: Pool, members: { marketId: string; verdict?: string; verifiedBy?: string | null }[]): Promise<void> {
  const g = await pool.query<{ id: string }>("insert into market_groups (canonical_title) values ('group') returning id");
  for (const m of members) {
    await pool.query("insert into market_group_members (group_id, market_id, verdict, verified_by) values ($1, $2, $3, $4)", [g.rows[0]!.id, m.marketId, m.verdict ?? "same", m.verifiedBy === undefined ? "auto" : m.verifiedBy]);
  }
}

/** Advances an order until it stops changing (or reaches a final state). */
export async function drain(services: Services, orderId: string, max = 30): Promise<OrderRow> {
  let last = "";
  let row: OrderRow | null = null;
  for (let i = 0; i < max; i++) {
    row = await services.machine.advance(orderId);
    if (!row) throw new Error("order vanished");
    const sig = `${row.state}:${row.updated_at.toISOString()}:${row.shares_filled}`;
    if (["RECONCILED", "REFUNDED", "NEEDS_SIGNATURE"].includes(row.state) || (row.state === "FAILED" && !row.legs.some((l) => l.landed))) return row;
    if (sig === last && i > 3) return row;
    last = sig;
  }
  return row!;
}

export async function eventStates(pool: Pool, orderId: string): Promise<string[]> {
  const r = await pool.query<{ state: string }>("select state from order_events where order_id = $1 order by id", [orderId]);
  return r.rows.map((x) => x.state);
}
