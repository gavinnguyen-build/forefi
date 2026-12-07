/**
 * pm_amm — PREDICT pm-AMM (Solana) behind `VenueAdapter` (+ `crew` for crew-market
 * lifecycle). Facts and sources: docs/venues/pm_amm.md.
 *
 * - Reads: raw `getProgramAccounts` / `getMultipleAccountsInfo`, decoded in accounts.ts.
 * - Pricing: math.ts, a bit-exact bigint port of the program's swap math.
 * - Transactions: the SDK's `ix.*` builders only (never `send.*`); every transaction
 *   is returned unsigned (v0) for the executor's signer. Nothing here holds a key.
 */
import { createHash } from "node:crypto";
import type {
  BuildResult,
  FillStatus,
  Liquidity,
  MarketRef,
  MarketStatus,
  Micros,
  NormalizedEvent,
  NormalizedMarket,
  Outcome,
  PmAmmAdapter,
  PmAmmCrew,
  PricePoint,
  PriceUpdate,
  PublicTrade,
  QuoteRequest,
  RegionRule,
  Side,
  UnsignedTx,
  VenuePosition,
  VenueQuote,
} from "@forefi/shared-types";
import { VenueError, type VenueErrorCode, type VenueErrorDetails } from "../errors.js";
import {
  ata,
  decodeGroup,
  decodeMarket,
  groupPda,
  marketPda,
  mintAuthority,
  mintSupply,
  noMintPda,
  randomId,
  tokenAmount,
  vaultPda,
  yesMintPda,
  type GroupAccount,
  type MarketAccount,
} from "./accounts.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  CLOSE_GUARD_SECS,
  COMPUTE_BUDGET_PROGRAM,
  CU_DEFAULT,
  CU_HEAVY,
  DEFAULT_RPC,
  DEVNET_FAUCET_URL,
  GROUP_ACCOUNT_SIZE,
  MARKET_ACCOUNT_SIZE,
  MARKET_COLLATERAL_OFFSET,
  MAX_GROUP_LEGS,
  MAX_NAME_BYTES,
  MIN_DEPOSIT,
  MIN_DURATION_SECS,
  MIN_ORDER,
  PM_AMM_PROGRAM_ID,
  PROTOCOL_DAO,
  QUOTE_LEAD_SECS,
  QUOTE_TTL_MS,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  USDC_MINT,
  type PmAmmCluster,
} from "./constants.js";
import { pmAmmSdk, splToken, web3, type AccountInfo, type Connection, type PmAmmClient, type PublicKey, type TransactionInstruction } from "./deps.js";
import {
  PmMathError,
  accrue,
  depositShareBps,
  feeOf,
  lEffective,
  minOutput,
  passesSolvencyGuard,
  simulateSwap,
  topOfBook,
  type SwapDirection,
} from "./math.js";

const VENUE = "pm_amm" as const;

export interface PmAmmEnv {
  PM_AMM_CLUSTER?: string;
  SOLANA_DEVNET_RPC_URL?: string;
  SOLANA_RPC_URL?: string;
  /** When set, this pubkey pays fees + account rent and must co-sign every transaction. */
  FEE_PAYER_PUBKEY?: string;
  /** streamPrices poll interval (default 5 s; 15 s on the public RPC endpoints). */
  PM_AMM_POLL_MS?: string;
  /** listEvents: how long after end_ts closed/resolved markets are still listed (default 14). */
  PM_AMM_HISTORY_DAYS?: string;
  /**
   * Devnet only: collateral mint for Forefi's crew markets instead of PREDICT's mUSDC (a Forefi TEST mint, used when
   * the mUSDC faucet is dry; docs/venues/pm_amm.md). Ignored on mainnet: there it is always Circle USDC.
   */
  PM_AMM_DEVNET_COLLATERAL_MINT?: string;
}

/** Test seams. */
export interface PmAmmDeps {
  connection?: Connection;
  fetch?: typeof fetch;
  /** Wall clock in ms (default Date.now). */
  nowMs?: () => number;
  /** Cluster clock in unix seconds (default: block time of the latest slot, cached). */
  chainNow?: () => Promise<number>;
}

/** Shape of `VenueQuote.payload` (JSON-safe: amounts are decimal strings). */
export interface PmAmmQuotePayload {
  kind: "pm_amm.swap";
  cluster: PmAmmCluster;
  market: string;
  direction: SwapDirection;
  /** Raw units handed to `swap(direction, amount_in, min_output)`. */
  amountIn: string;
  minOutput: string;
  /** Program output (net of fee) if the transaction lands at `quotedForTs`. */
  expectedOut: string;
  /** Cluster time (unix s) the quote was priced for = quote time + lead. */
  quotedForTs: number;
  /** market.authority — receives half of the fee. */
  creator: string;
  /** Mid YES price after the trade, micros. */
  yesPriceAfter: string;
  [k: string]: unknown;
}

/** Shape of `BuildResult.payload`. */
export interface PmAmmBuildPayload {
  kind: "pm_amm.swap" | "pm_amm.redeem" | "pm_amm.create_market" | "pm_amm.create_group" | "pm_amm.resolve" | "pm_amm.add_liquidity" | "pm_amm.accrue";
  cluster: PmAmmCluster;
  /** Fee payer of every tx. Differs from `wallet` only when FEE_PAYER_PUBKEY is set. */
  feePayer: string;
  /** Every required signer, fee payer first. */
  signers: string[];
  wallet: string;
  blockhash: string;
  lastValidBlockHeight: number;
  market?: string;
  outcome?: Outcome;
  side?: Side;
  /** Mints used to read the fill from token-balance deltas. */
  mints?: { usdc: string; yes: string; no: string };
  [k: string]: unknown;
}

export type PmAmmAdapterExt = PmAmmAdapter & {
  /** Positions for a known set of markets (2 batched reads per 50 markets) — for the indexer/positions service. */
  getPositionsForMarkets(wallet: string, markets: MarketRef[]): Promise<VenuePosition[]>;
  /** Raw decoded market, fresh from chain (null when it is not a USDC market of this program). */
  getMarketAccount(venueMarketId: string): Promise<MarketAccount | null>;
};

const err = (code: VenueErrorCode, message: string, details: VenueErrorDetails = {}, cause?: unknown): VenueError =>
  new VenueError(VENUE, code, message, details, cause);

function mathError(e: unknown): never {
  if (e instanceof PmMathError) {
    switch (e.programError) {
      case "MarketExpired":
      case "MarketAlreadyResolved":
      case "InvalidDuration":
        throw err("market_closed", "This market is closed", { venueCode: e.programError }, e);
      case "InsufficientLiquidity":
        throw err("no_liquidity", "This market has no liquidity yet", { venueCode: e.programError }, e);
      case "InvalidBudget":
      case "InsufficientOutput":
        throw err("min_size", "Amount is too small for this market", { venueCode: e.programError }, e);
      default:
        throw err("no_liquidity", "This size cannot be priced right now", { venueCode: e.programError }, e);
    }
  }
  throw e;
}

const chunk = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

const directionOf = (side: Side, outcome: Outcome): SwapDirection =>
  side === "buy" ? (outcome === "yes" ? "usdcToYes" : "usdcToNo") : outcome === "yes" ? "yesToUsdc" : "noToUsdc";

const SWAP_IX_DISCRIMINATOR = createHash("sha256").update("global:swap").digest().subarray(0, 8);

export function createPmAmmAdapter(env: PmAmmEnv = {}, deps: PmAmmDeps = {}): PmAmmAdapterExt {
  const cluster: PmAmmCluster = env.PM_AMM_CLUSTER === "mainnet" || env.PM_AMM_CLUSTER === "mainnet-beta" ? "mainnet" : "devnet";
  const rpcUrl = (cluster === "devnet" ? env.SOLANA_DEVNET_RPC_URL : env.SOLANA_RPC_URL) || DEFAULT_RPC[cluster];
  const isPublicRpc = /api\.(devnet|mainnet-beta)\.solana\.com/.test(rpcUrl);
  const pollMs = Math.max(1_000, Number(env.PM_AMM_POLL_MS) || (isPublicRpc ? 15_000 : 5_000));
  const txBatch = isPublicRpc ? 1 : 4;
  const historySecs = (Number(env.PM_AMM_HISTORY_DAYS) || 14) * 86_400;
  const nowMs = deps.nowMs ?? Date.now;
  const fetchImpl = deps.fetch ?? fetch;

  const programId = new web3.PublicKey(PM_AMM_PROGRAM_ID);
  const devnetMint = cluster === "devnet" ? env.PM_AMM_DEVNET_COLLATERAL_MINT?.trim() : undefined;
  const usdcMint = devnetMint ? pubkey(devnetMint, "PM_AMM_DEVNET_COLLATERAL_MINT") : new web3.PublicKey(USDC_MINT[cluster]);
  const usdc = usdcMint.toBase58();
  const dao = new web3.PublicKey(PROTOCOL_DAO);
  const feePayerKey = env.FEE_PAYER_PUBKEY ? pubkey(env.FEE_PAYER_PUBKEY, "FEE_PAYER_PUBKEY") : null;

  let connection: Connection | undefined = deps.connection;
  const conn = (): Connection => (connection ??= new web3.Connection(rpcUrl, "confirmed"));
  let client: PmAmmClient | undefined;
  const sdk = (): PmAmmClient => (client ??= pmAmmSdk.PmAmmClient.readOnly(conn(), programId, usdcMint));

  function pubkey(s: string, what = "address"): PublicKey {
    try {
      return new web3.PublicKey(s);
    } catch (e) {
      throw err("invalid", `Invalid ${what}`, {}, e);
    }
  }

  /** Any RPC failure → `unavailable`; our own VenueErrors pass through. */
  async function rpc<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof VenueError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw err("unavailable", `pm_amm RPC ${what} failed: ${msg.slice(0, 200)}`, { reason: /429/.test(msg) ? "rate_limited" : "rpc" }, e);
    }
  }

  // Cluster clock: Clock.unix_timestamp can drift from wall time; quotes must use it.
  let clockOffset: { at: number; offsetSecs: number } | undefined;
  async function chainNow(): Promise<number> {
    if (deps.chainNow) return deps.chainNow();
    const wall = nowMs();
    if (!clockOffset || wall - clockOffset.at > 60_000) {
      try {
        const slot = await conn().getSlot("confirmed");
        const t = await conn().getBlockTime(slot);
        if (t) clockOffset = { at: wall, offsetSecs: t - Math.floor(wall / 1000) };
      } catch {
        /* keep the previous offset; fall back to wall time */
      }
    }
    return Math.floor(wall / 1000) + (clockOffset?.offsetSecs ?? 0);
  }

  // ───────────────────────── reads ─────────────────────────

  async function multi(keys: PublicKey[]) {
    const out: (AccountInfo<Buffer> | null)[] = [];
    for (const part of chunk(keys, 100)) out.push(...(await rpc("getMultipleAccounts", () => conn().getMultipleAccountsInfo(part, "confirmed"))));
    return out;
  }

  function asUsdcMarket(address: string, info: AccountInfo<Buffer> | null): MarketAccount | null {
    if (!info || !info.owner.equals(programId)) return null;
    const m = decodeMarket(address, info.data);
    return m && m.collateralMint === usdc ? m : null;
  }

  async function getMarketAccount(venueMarketId: string): Promise<MarketAccount | null> {
    const key = pubkey(venueMarketId, "market");
    const [info] = await multi([key]);
    return asUsdcMarket(key.toBase58(), info ?? null);
  }

  async function requireMarket(ref: MarketRef): Promise<MarketAccount> {
    const m = await getMarketAccount(ref.venueMarketId);
    if (!m) throw err("invalid", "Unknown pm_amm market", { venueMarketId: ref.venueMarketId });
    return m;
  }

  interface Snapshot {
    at: number;
    markets: Map<string, MarketAccount>;
    groups: Map<string, GroupAccount>;
  }
  let snap: Snapshot | undefined;
  let snapInFlight: Promise<Snapshot> | undefined;
  async function snapshot(maxAgeMs = 15_000): Promise<Snapshot> {
    if (snap && nowMs() - snap.at < maxAgeMs) return snap;
    snapInFlight ??= (async () => {
      try {
        const [rawMarkets, rawGroups] = await rpc("getProgramAccounts", () =>
          Promise.all([
            conn().getProgramAccounts(programId, {
              commitment: "confirmed",
              filters: [{ dataSize: MARKET_ACCOUNT_SIZE }, { memcmp: { offset: MARKET_COLLATERAL_OFFSET, bytes: usdc } }],
            }),
            conn().getProgramAccounts(programId, { commitment: "confirmed", filters: [{ dataSize: GROUP_ACCOUNT_SIZE }] }),
          ]),
        );
        const markets = new Map<string, MarketAccount>();
        for (const a of rawMarkets) {
          const m = decodeMarket(a.pubkey.toBase58(), a.account.data);
          if (m && m.collateralMint === usdc) markets.set(m.address, m);
        }
        const groups = new Map<string, GroupAccount>();
        for (const a of rawGroups) {
          const g = decodeGroup(a.pubkey.toBase58(), a.account.data);
          if (g) groups.set(g.address, g);
        }
        return (snap = { at: nowMs(), markets, groups });
      } finally {
        snapInFlight = undefined;
      }
    })();
    return snapInFlight;
  }

  // ───────────────────────── normalisation ─────────────────────────

  const iso = (ts: number): string => new Date(ts * 1000).toISOString();
  const winnerOf = (m: MarketAccount): Outcome | undefined => (m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : undefined);

  function marketStatus(m: MarketAccount, now: number): MarketStatus {
    if (m.resolved) return "resolved";
    return m.endTs <= now ? "closed" : "open";
  }

  function normalizeMarket(m: MarketAccount, now: number, legIndex?: number): NormalizedMarket {
    const status = marketStatus(m, now);
    const result = winnerOf(m);
    const out: NormalizedMarket = {
      venueMarketId: m.address,
      title: m.name,
      status,
      closeTime: iso(m.endTs),
      meta: {
        marketId: m.marketId.toString(),
        authority: m.authority,
        yesMint: m.yesMint,
        noMint: m.noMint,
        vault: m.vault,
        collateralMint: m.collateralMint,
        endTs: m.endTs,
        initialPriceBps: m.initialPriceBps,
        ...(m.group ? { group: m.group, legIndex } : {}),
      },
    };
    if (result) out.result = result;
    if (status === "resolved") {
      const yes = result === "yes" ? 1_000_000n : 0n;
      out.yesPrice = out.yesBid = yes;
      out.noPrice = out.noBid = 1_000_000n - yes;
    } else if (m.lZero > 0n) {
      try {
        const tob = topOfBook(m);
        out.yesPrice = tob.yesAsk;
        out.noPrice = tob.noAsk;
        out.yesBid = tob.yesBid;
        out.noBid = tob.noBid;
        // Depth proxy: the larger reserve (tokens the pool can still sell), as of the last accrual.
        const deeper = m.reserveYes > m.reserveNo ? m.reserveYes : m.reserveNo;
        out.liquidity = deeper >> 48n;
      } catch {
        /* unpriceable state (math overflow at an extreme) — list without prices */
      }
    }
    return out;
  }

  function standaloneEvent(m: MarketAccount, now: number): NormalizedEvent {
    const market = normalizeMarket(m, now);
    return {
      venue: VENUE,
      venueEventId: m.address,
      title: m.name,
      category: "crew",
      closeTime: iso(m.endTs),
      status: market.status,
      isMulti: false,
      markets: [market],
      meta: { kind: "market", cluster, marketId: m.marketId.toString(), authority: m.authority },
    };
  }

  /** null when the group is incomplete or a leg is not a USDC market (not tradeable as a set). */
  function groupEvent(g: GroupAccount, legs: Map<string, MarketAccount>, now: number): NormalizedEvent | null {
    if (g.legCount < 2 || g.legCount > MAX_GROUP_LEGS) return null;
    const markets: NormalizedMarket[] = [];
    for (let i = 0; i < g.legCount; i++) {
      const address = g.legs[i];
      const leg = address ? legs.get(address) : undefined;
      if (!leg || leg.group !== g.address || leg.lZero === 0n) return null;
      const nm = normalizeMarket(leg, now, i);
      // Group already decided but this leg's cascade (`resolve_group_leg`) has not run yet.
      if (g.resolved && !leg.resolved) nm.status = "closed";
      markets.push(nm);
    }
    const cancelled = g.resolved && g.winningLeg >= g.legCount;
    const status: MarketStatus = cancelled ? "cancelled" : g.resolved ? "resolved" : g.endTs <= now ? "closed" : "open";
    return {
      venue: VENUE,
      venueEventId: g.address,
      title: g.name,
      category: "crew",
      closeTime: iso(g.endTs),
      status,
      isMulti: true,
      markets,
      meta: {
        kind: "group",
        cluster,
        groupId: g.groupId.toString(),
        authority: g.authority,
        legCount: g.legCount,
        ...(g.resolved && !cancelled ? { winningLeg: g.winningLeg } : {}),
      },
    };
  }

  // ───────────────────────── transactions ─────────────────────────

  const payerOf = (wallet: PublicKey): PublicKey => feePayerKey ?? wallet;
  const cuLimit = (units: number): TransactionInstruction => web3.ComputeBudgetProgram.setComputeUnitLimit({ units });
  const createAta = (payer: PublicKey, owner: PublicKey, mint: PublicKey): TransactionInstruction =>
    splToken.createAssociatedTokenAccountIdempotentInstruction(payer, ata(mint, owner), owner, mint);

  interface Built {
    tx: UnsignedTx;
    signers: string[];
  }
  function compile(ixs: TransactionInstruction[], wallet: PublicKey, blockhash: string, label: string): Built {
    const payerKey = payerOf(wallet);
    let base64: string;
    try {
      const message = new web3.TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
      base64 = Buffer.from(new web3.VersionedTransaction(message).serialize()).toString("base64");
      const signers = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map((k) => k.toBase58());
      const programs = [...new Set(ixs.map((ix) => ix.programId.toBase58()))];
      return { tx: { base64, programs, submitVia: "rpc", label }, signers };
    } catch (e) {
      throw err("invalid", `Could not assemble the ${label} transaction`, { reason: "tx_too_large" }, e);
    }
  }

  async function build(
    kind: PmAmmBuildPayload["kind"],
    wallet: PublicKey,
    txs: { ixs: TransactionInstruction[]; label: string }[],
    extra: Record<string, unknown> = {},
  ): Promise<BuildResult & { payload: PmAmmBuildPayload }> {
    const { blockhash, lastValidBlockHeight } = await rpc("getLatestBlockhash", () => conn().getLatestBlockhash("confirmed"));
    const built = txs.map((t) => compile(t.ixs, wallet, blockhash, t.label));
    const signers = [...new Set(built.flatMap((b) => b.signers))];
    return {
      txs: built.map((b) => b.tx),
      payload: {
        kind,
        cluster,
        feePayer: payerOf(wallet).toBase58(),
        signers,
        wallet: wallet.toBase58(),
        blockhash,
        lastValidBlockHeight,
        ...extra,
      },
    };
  }

  function assertTradeable(m: MarketAccount, now: number): void {
    if (m.resolved || m.endTs - now <= CLOSE_GUARD_SECS) throw err("market_closed", "This market is closed", { endTs: m.endTs });
    if (m.lZero <= 0n) throw err("no_liquidity", "This market has no liquidity yet");
  }

  function quotePayload(q: VenueQuote, side: Side): PmAmmQuotePayload {
    const p = q.payload as Partial<PmAmmQuotePayload>;
    if (q.venue !== VENUE || p.kind !== "pm_amm.swap" || q.side !== side || !p.market || !p.direction || !p.amountIn || !p.minOutput) {
      throw err("invalid", "Quote does not belong to pm_amm or is malformed");
    }
    if (p.cluster !== cluster) throw err("invalid", `Quote is for ${String(p.cluster)}, adapter runs on ${cluster}`);
    if (p.direction !== directionOf(side, q.outcome)) throw err("invalid", "Quote direction does not match its side/outcome");
    return p as PmAmmQuotePayload;
  }

  async function buildSwap(q: VenueQuote, walletStr: string, side: Side): Promise<BuildResult> {
    const p = quotePayload(q, side);
    const wallet = pubkey(walletStr, "wallet");
    const market = pubkey(p.market, "market");
    const amountIn = BigInt(p.amountIn);
    const minOut = BigInt(p.minOutput);
    const yesMint = yesMintPda(programId, market);
    const noMint = noMintPda(programId, market);
    const userUsdc = ata(usdcMint, wallet);
    const daoUsdc = ata(usdcMint, dao);
    const spendAta = side === "buy" ? userUsdc : ata(q.outcome === "yes" ? yesMint : noMint, wallet);

    const [marketInfo, spendInfo, userUsdcInfo, daoInfo] = await multi([market, spendAta, userUsdc, daoUsdc]);
    const m = asUsdcMarket(market.toBase58(), marketInfo ?? null);
    if (!m) throw err("invalid", "Unknown pm_amm market", { venueMarketId: p.market });
    assertTradeable(m, await chainNow());
    if (tokenAmount(spendInfo?.data) < amountIn) {
      throw err("invalid", side === "buy" ? "Not enough balance for this order" : "Not enough shares to sell", {
        reason: side === "buy" ? "insufficient_funds" : "insufficient_shares",
      });
    }
    const creator = new web3.PublicKey(m.authority);
    const selfCreator = creator.equals(wallet);
    const payer = payerOf(wallet);

    const ixs: TransactionInstruction[] = [cuLimit(CU_HEAVY), createAta(payer, wallet, yesMint), createAta(payer, wallet, noMint)];
    if (!userUsdcInfo) ixs.push(createAta(payer, wallet, usdcMint));
    if (!daoInfo) ixs.push(createAta(payer, dao, usdcMint));
    if (!selfCreator) {
      const [creatorInfo] = await multi([ata(usdcMint, creator)]);
      if (!creatorInfo) ixs.push(createAta(payer, creator, usdcMint));
    }
    ixs.push(
      await sdk().ix.swap({
        signer: wallet,
        market,
        direction: p.direction,
        amountIn,
        minOutput: minOut,
        creatorAuthority: creator,
        collateralMint: usdcMint,
      }),
    );
    return build("pm_amm.swap", wallet, [{ ixs, label: side === "buy" ? "Buy" : "Sell" }], {
      market: m.address,
      outcome: q.outcome,
      side,
      direction: p.direction,
      amountIn: amountIn.toString(),
      minOutput: minOut.toString(),
      mints: { usdc, yes: yesMint.toBase58(), no: noMint.toBase58() },
    });
  }

  // ───────────────────────── fills ─────────────────────────

  function programErrorName(txErr: unknown): string {
    const s = JSON.stringify(txErr);
    const custom = /"Custom":(\d+)/.exec(s);
    if (custom) {
      const known = pmAmmSdk.PM_AMM_ERRORS.get(Number(custom[1])) as { name?: string } | undefined;
      if (known?.name) return `${known.name} (${custom[1]})`;
    }
    return s;
  }

  type TokenBalance = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
  function tokenDelta(pre: TokenBalance[] | null | undefined, post: TokenBalance[] | null | undefined, owner: string, mint: string): bigint {
    const sum = (xs: TokenBalance[] | null | undefined) =>
      (xs ?? []).filter((b) => b.owner === owner && b.mint === mint).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
    return sum(post) - sum(pre);
  }
  const abs = (x: bigint): bigint => (x < 0n ? -x : x);

  async function getFill(built: BuildResult, signature: string | undefined, wallet: string): Promise<FillStatus> {
    const none = { sharesFilled: 0n, usdFilled: 0n };
    if (!signature) return { state: "pending", ...none };
    const p = (built.payload ?? {}) as Partial<PmAmmBuildPayload>;
    const tx = await rpc("getTransaction", () => conn().getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }));
    if (!tx) {
      if (typeof p.lastValidBlockHeight === "number") {
        const height = await rpc("getBlockHeight", () => conn().getBlockHeight("confirmed"));
        if (height > p.lastValidBlockHeight) {
          // Expired blockhash: look once more — it may have landed in the last valid block.
          const again = await rpc("getSignatureStatus", () => conn().getSignatureStatus(signature, { searchTransactionHistory: true }));
          if (!again.value) return { state: "failed", ...none, signature, error: "expired: blockhash no longer valid and the transaction never landed" };
        }
      }
      return { state: "pending", ...none, signature };
    }
    if (tx.meta?.err) return { state: "failed", ...none, signature, error: programErrorName(tx.meta.err) };
    const pre = tx.meta?.preTokenBalances as TokenBalance[] | undefined;
    const post = tx.meta?.postTokenBalances as TokenBalance[] | undefined;
    const usdDelta = tokenDelta(pre, post, wallet, usdc);
    let shares = 0n;
    if (p.mints && p.outcome) {
      shares = abs(tokenDelta(pre, post, wallet, p.outcome === "yes" ? p.mints.yes : p.mints.no));
    } else if (p.mints) {
      shares = abs(tokenDelta(pre, post, wallet, p.mints.yes)) + abs(tokenDelta(pre, post, wallet, p.mints.no));
    }
    return { state: "filled", sharesFilled: shares, usdFilled: abs(usdDelta), signature };
  }

  // ───────────────────────── positions ─────────────────────────

  function positionsOf(m: MarketAccount, yes: bigint, no: bigint): VenuePosition[] {
    const out: VenuePosition[] = [];
    const winner = winnerOf(m);
    for (const [outcome, shares, mint] of [
      ["yes", yes, m.yesMint],
      ["no", no, m.noMint],
    ] as const) {
      if (shares <= 0n) continue;
      const pos: VenuePosition = { venueMarketId: m.address, outcome, shares, meta: { mint, resolved: m.resolved, ...(m.group ? { group: m.group } : {}) } };
      if (m.resolved) pos.claimable = winner === outcome ? shares : 0n;
      out.push(pos);
    }
    return out;
  }

  async function getPositionsForMarkets(walletStr: string, markets: MarketRef[]): Promise<VenuePosition[]> {
    const wallet = pubkey(walletStr, "wallet");
    const out: VenuePosition[] = [];
    for (const part of chunk([...new Set(markets.map((r) => r.venueMarketId))], 33)) {
      const keys: PublicKey[] = [];
      for (const id of part) {
        const market = pubkey(id, "market");
        keys.push(market, ata(yesMintPda(programId, market), wallet), ata(noMintPda(programId, market), wallet));
      }
      const infos = await multi(keys);
      part.forEach((id, i) => {
        const m = asUsdcMarket(keys[i * 3]!.toBase58(), infos[i * 3] ?? null);
        if (m) out.push(...positionsOf(m, tokenAmount(infos[i * 3 + 1]?.data), tokenAmount(infos[i * 3 + 2]?.data)));
      });
    }
    return out;
  }

  /** No market list needed: wallet token accounts → mint authority (= market PDA) → market. */
  async function getPositions(walletStr: string): Promise<VenuePosition[]> {
    const wallet = pubkey(walletStr, "wallet");
    const held = await rpc("getTokenAccountsByOwner", () =>
      conn().getTokenAccountsByOwner(wallet, { programId: new web3.PublicKey(TOKEN_PROGRAM) }, "confirmed"),
    );
    const balances = new Map<string, bigint>();
    for (const { account } of held.value) {
      const amount = tokenAmount(account.data);
      if (amount <= 0n) continue;
      const mint = new web3.PublicKey(account.data.subarray(0, 32)).toBase58();
      if (mint !== usdc) balances.set(mint, (balances.get(mint) ?? 0n) + amount);
    }
    if (balances.size === 0) return [];
    const mints = [...balances.keys()];
    const mintInfos = await multi(mints.map((s) => new web3.PublicKey(s)));
    const candidates = new Set<string>();
    mintInfos.forEach((info) => {
      const authority = info && info.owner.toBase58() === TOKEN_PROGRAM ? mintAuthority(info.data) : null;
      if (authority) candidates.add(authority);
    });
    if (candidates.size === 0) return [];
    const addresses = [...candidates];
    const marketInfos = await multi(addresses.map((s) => new web3.PublicKey(s)));
    const out: VenuePosition[] = [];
    addresses.forEach((address, i) => {
      const m = asUsdcMarket(address, marketInfos[i] ?? null);
      if (m) out.push(...positionsOf(m, balances.get(m.yesMint) ?? 0n, balances.get(m.noMint) ?? 0n));
    });
    return out;
  }

  // ───────────────────────── public trades ─────────────────────────

  async function listPublicTrades(opts: { wallet?: string; since?: number; limit?: number }): Promise<PublicTrade[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const address = opts.wallet ? pubkey(opts.wallet, "wallet") : programId;
    const sigs = await rpc("getSignaturesForAddress", () =>
      conn().getSignaturesForAddress(address, { limit: opts.wallet ? Math.min(limit * 3, 100) : limit }, "confirmed"),
    );
    const wanted = sigs.filter((s) => !s.err && (opts.since === undefined || (s.blockTime ?? 0) * 1000 >= opts.since)).slice(0, limit * 2);
    const trades: PublicTrade[] = [];
    // Public endpoints limit getTransaction per method (429s starve the executor's fill checks): one at a time there.
    for (const part of chunk(wanted, txBatch)) {
      const txs = await Promise.all(
        part.map((s) =>
          rpc("getTransaction", () => conn().getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).catch(() => null),
        ),
      );
      txs.forEach((tx, i) => {
        if (!tx || tx.meta?.err) return;
        const sig = part[i]!.signature;
        const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses ?? undefined });
        for (const ix of tx.transaction.message.compiledInstructions) {
          const data = Buffer.from(ix.data);
          if (!keys.get(ix.programIdIndex)?.equals(programId) || data.length < 25 || !data.subarray(0, 8).equals(SWAP_IX_DISCRIMINATOR)) continue;
          const direction = data[8]!;
          if (direction > 3) continue; // YES<->NO has no USDC leg
          const at = (n: number) => keys.get(ix.accountKeyIndexes[n] ?? -1)?.toBase58();
          const [signer, market, collateral, yesMint, noMint] = [at(0), at(1), at(2), at(3), at(4)];
          if (!signer || !market || collateral !== usdc || !yesMint || !noMint) continue;
          if (opts.wallet && signer !== opts.wallet) continue;
          const outcome: Outcome = direction === 0 || direction === 2 ? "yes" : "no";
          const pre = tx.meta?.preTokenBalances as TokenBalance[] | undefined;
          const post = tx.meta?.postTokenBalances as TokenBalance[] | undefined;
          const usd = abs(tokenDelta(pre, post, signer, usdc));
          const shares = abs(tokenDelta(pre, post, signer, outcome === "yes" ? yesMint : noMint));
          if (usd === 0n || shares === 0n) continue;
          trades.push({
            venue: VENUE,
            venueMarketId: market,
            wallet: signer,
            outcome,
            side: direction < 2 ? "buy" : "sell",
            usd,
            price: (usd * 1_000_000n) / shares,
            ts: (tx.blockTime ?? 0) * 1000,
            ref: sig,
          });
        }
      });
      if (trades.length >= limit) break;
    }
    return trades.slice(0, limit);
  }

  // ───────────────────────── crew ─────────────────────────

  function checkName(name: string, what: string): string {
    const n = name.trim();
    const bytes = Buffer.byteLength(n, "utf8");
    if (bytes < 1 || bytes > MAX_NAME_BYTES) throw err("invalid", `${what} must be 1–${MAX_NAME_BYTES} bytes`, { reason: "name_length", bytes });
    return n;
  }
  async function checkEndTs(endTs: number): Promise<void> {
    const now = await chainNow();
    // Program: end_ts > now + 300. Leave a minute for signing + landing.
    if (!Number.isInteger(endTs) || endTs <= now + MIN_DURATION_SECS + 60) {
      throw err("invalid", "Trading must stay open for at least 6 minutes", { reason: "end_too_soon" });
    }
    if (endTs > now + 50 * 365 * 86_400) throw err("invalid", "End date is too far away", { reason: "end_too_far" });
  }
  async function requireUsdc(wallet: PublicKey, amount: bigint): Promise<void> {
    const [info] = await multi([ata(usdcMint, wallet)]);
    if (tokenAmount(info?.data) < amount) throw err("invalid", "Not enough balance", { reason: "insufficient_funds" });
  }

  /** Group of a leg (or the group itself), with every attached leg; null when it is neither. */
  async function loadGroup(ref: MarketRef): Promise<{ g: GroupAccount; legs: (MarketAccount | null)[] } | null> {
    const key = pubkey(ref.venueMarketId, "market");
    const [info] = await multi([key]);
    if (!info || !info.owner.equals(programId)) return null;
    let g = decodeGroup(key.toBase58(), info.data);
    if (!g) {
      const m = asUsdcMarket(key.toBase58(), info);
      if (!m?.group) return null;
      const [gi] = await multi([new web3.PublicKey(m.group)]);
      g = gi ? decodeGroup(m.group, gi.data) : null;
      if (!g) return null;
    }
    const legKeys = g.legs.map((l) => (l ? new web3.PublicKey(l) : null));
    const present = legKeys.filter((k): k is PublicKey => !!k);
    const infos = present.length ? await multi(present) : [];
    let j = 0;
    const legs = legKeys.map((k) => (k ? asUsdcMarket(k.toBase58(), infos[j++] ?? null) : null));
    return { g, legs };
  }

  /** `resolve_group_leg` for every leg not resolved yet, 8 per transaction. */
  async function cascadeTxs(g: GroupAccount, legs: (MarketAccount | null)[]): Promise<{ ixs: TransactionInstruction[]; label: string }[]> {
    const cascade: TransactionInstruction[] = [];
    for (let i = 0; i < g.legCount; i++) {
      if (legs[i]?.resolved) continue;
      cascade.push(await sdk().ix.resolveGroupLeg({ group: new web3.PublicKey(g.address), market: new web3.PublicKey(g.legs[i]!), legIndex: i }));
    }
    return chunk(cascade, 8).map((part, i) => ({ ixs: [cuLimit(CU_HEAVY), ...part], label: `Settle answers ${i + 1}` }));
  }

  const crew: PmAmmCrew = {
    async buildCreateMarket(p) {
      const creator = pubkey(p.creator, "creator");
      const authority = p.authority ? pubkey(p.authority, "authority") : creator;
      const name = checkName(p.name, "Question");
      if (!Number.isInteger(p.initialPriceBps) || p.initialPriceBps < 100 || p.initialPriceBps > 9900) {
        throw err("invalid", "Starting odds must be between 1% and 99%", { reason: "initial_price" });
      }
      if (p.seed < MIN_DEPOSIT) throw err("min_size", "Seed is too small", { min: MIN_DEPOSIT.toString() });
      await checkEndTs(p.endTs);
      await requireUsdc(creator, p.seed);
      const marketId = p.marketId ?? randomId();
      const market = marketPda(programId, marketId);
      // initialize_market: `authority` signs and pays the rent (payer = authority in the program).
      // deposit_liquidity: the creator signs and the seed leaves the creator's USDC account; the LP position is theirs.
      const ixs = [
        cuLimit(CU_HEAVY),
        await sdk().ix.initializeMarket({ authority, marketId, endTs: p.endTs, name, initialPriceBps: p.initialPriceBps, collateralMint: usdcMint }),
        await sdk().ix.depositLiquidity({ signer: creator, market, amount: p.seed, collateralMint: usdcMint }),
      ];
      const built = await build("pm_amm.create_market", creator, [{ ixs, label: "Create market" }], {
        market: market.toBase58(),
        marketId: marketId.toString(),
        authority: authority.toBase58(),
        seed: p.seed.toString(),
        mints: { usdc, yes: yesMintPda(programId, market).toBase58(), no: noMintPda(programId, market).toBase58() },
      });
      return { ...built, marketAddress: market.toBase58() };
    },

    /** `seed` is the total for the event, split evenly across the legs. Send txs[0] first, then the rest in order. */
    async buildCreateGroup(p) {
      const creator = pubkey(p.creator, "creator");
      const authority = p.authority ? pubkey(p.authority, "authority") : creator;
      const name = checkName(p.name, "Question");
      const n = p.answers.length;
      if (n < 2 || n > MAX_GROUP_LEGS) throw err("invalid", `A multiple-choice market needs 2–${MAX_GROUP_LEGS} answers`, { reason: "leg_count" });
      const answers = p.answers.map((a) => checkName(a, "Answer"));
      const perLeg = p.seed / BigInt(n);
      if (perLeg < MIN_DEPOSIT) throw err("min_size", "Seed is too small", { min: (MIN_DEPOSIT * BigInt(n)).toString() });
      await checkEndTs(p.endTs);
      await requireUsdc(creator, perLeg * BigInt(n));
      if (p.legIds && p.legIds.length !== n) throw err("invalid", "legIds must have one id per answer", { reason: "leg_ids" });
      const groupId = p.groupId ?? randomId();
      const group = groupPda(programId, groupId);
      const legBps = Math.floor(10_000 / n);
      const txs: { ixs: TransactionInstruction[]; label: string }[] = [
        {
          ixs: [cuLimit(CU_DEFAULT), await sdk().ix.initializeGroupMarket({ authority, groupId, endTs: p.endTs, name, legCount: n })],
          label: "Create market",
        },
      ];
      const marketAddresses: string[] = [];
      for (let i = 0; i < n; i++) {
        const marketId = p.legIds?.[i] ?? randomId();
        const market = marketPda(programId, marketId);
        marketAddresses.push(market.toBase58());
        txs.push({
          ixs: [
            cuLimit(CU_HEAVY),
            await sdk().ix.initializeMarket({ authority, marketId, endTs: p.endTs, name: answers[i]!, initialPriceBps: legBps, collateralMint: usdcMint }),
            await sdk().ix.depositLiquidity({ signer: creator, market, amount: perLeg, collateralMint: usdcMint }),
            await sdk().ix.attachLegToGroup({ authority, group, market, legIndex: i }),
          ],
          label: `Add answer ${i + 1} of ${n}`,
        });
      }
      const built = await build("pm_amm.create_group", creator, txs, {
        group: group.toBase58(),
        groupId: groupId.toString(),
        authority: authority.toBase58(),
        seedPerLeg: perLeg.toString(),
        sequential: true,
      });
      return { ...built, groupAddress: group.toBase58(), marketAddresses };
    },

    async buildCancelGroup(ref, authorityStr) {
      const authority = pubkey(authorityStr, "authority");
      const loaded = await loadGroup(ref);
      if (!loaded) throw err("invalid", "Only a multiple-choice market can be cancelled", { reason: "not_group" });
      const { g, legs } = loaded;
      if (g.authority !== authority.toBase58()) throw err("invalid", "Only the market authority can cancel it", { reason: "not_authority" });
      if (g.legs.some((l) => !l)) throw err("invalid", "Group is incomplete", { reason: "group_incomplete" });
      const now = await chainNow();
      if (now < g.endTs) throw err("invalid", "A market can only be cancelled after trading stops", { reason: "not_ended", endTs: g.endTs });
      if (g.resolved && g.winningLeg < g.legCount) throw err("invalid", "Market is already resolved", { reason: "already_resolved" });
      const txs: { ixs: TransactionInstruction[]; label: string }[] = [];
      if (!g.resolved) txs.push({ ixs: [cuLimit(CU_DEFAULT), await sdk().ix.cancelGroupMarket({ authority, group: new web3.PublicKey(g.address) })], label: "Cancel market" });
      txs.push(...(await cascadeTxs(g, legs)));
      if (txs.length === 0) throw err("invalid", "Market is already cancelled", { reason: "already_resolved" });
      return build("pm_amm.resolve", authority, txs, { group: g.address, cancelled: true, sequential: true });
    },

    async readCreatorFees(ref, opts = {}) {
      const market = pubkey(ref.venueMarketId, "market");
      const m = await requireMarket(ref);
      const creator = m.authority;
      const maxSigs = Math.max(1, Math.min(opts.maxSignatures ?? 1_000, 5_000));
      const sigs: string[] = [];
      let newest: string | null = null;
      let before: string | undefined;
      // Newest first, back to `until` (exclusive) or maxSigs.
      while (sigs.length < maxSigs) {
        const page = await rpc("getSignaturesForAddress", () =>
          conn().getSignaturesForAddress(market, { limit: Math.min(1_000, maxSigs - sigs.length), ...(before ? { before } : {}), ...(opts.until ? { until: opts.until } : {}) }, "confirmed"),
        );
        newest ??= page[0]?.signature ?? null;
        for (const s of page) if (!s.err) sigs.push(s.signature);
        if (page.length === 0 || page.length < Math.min(1_000, maxSigs)) break;
        before = page[page.length - 1]!.signature;
      }
      // The cursor moves past failed transactions too; only successful swaps are summed.
      let fees = 0n;
      let swaps = 0;
      for (const part of chunk(sigs, txBatch)) {
        const txs = await Promise.all(part.map((s) => rpc("getTransaction", () => conn().getTransaction(s, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))));
        for (const tx of txs) {
          if (!tx || tx.meta?.err) continue;
          const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses ?? undefined });
          const isSwapHere = tx.transaction.message.compiledInstructions.some((ix) => {
            const data = Buffer.from(ix.data);
            return keys.get(ix.programIdIndex)?.equals(programId) && data.subarray(0, 8).equals(SWAP_IX_DISCRIMINATOR) && keys.get(ix.accountKeyIndexes[1] ?? -1)?.equals(market);
          });
          if (!isSwapHere) continue;
          // A creator trading their own market keeps the half without a transfer: nothing to count.
          if (keys.get(0)?.toBase58() === creator) continue;
          const d = tokenDelta(tx.meta?.preTokenBalances as TokenBalance[] | undefined, tx.meta?.postTokenBalances as TokenBalance[] | undefined, creator, usdc);
          if (d > 0n) {
            fees += d;
            swaps++;
          }
        }
      }
      return { fees, swaps, newest: newest ?? opts.until ?? null };
    },

    /**
     * Standalone market: `resolve_market(outcome)`.
     * Group leg: only "this answer won" is expressible — `resolve_group(legIndex)` plus the
     * permissionless per-leg cascade (8 legs per tx); pass the winning leg with outcome "yes".
     */
    async buildResolve(ref, outcome, authorityStr) {
      const authority = pubkey(authorityStr, "authority");
      const m = await requireMarket(ref);
      const now = await chainNow();
      if (m.resolved) throw err("invalid", "Market is already resolved", { reason: "already_resolved" });
      if (now < m.endTs) throw err("invalid", "Market can only be resolved after trading stops", { reason: "not_ended", endTs: m.endTs });
      const market = new web3.PublicKey(m.address);
      if (!m.group) {
        if (m.authority !== authority.toBase58()) throw err("invalid", "Only the market creator can resolve it", { reason: "not_authority" });
        const ixs = [cuLimit(CU_DEFAULT), await sdk().ix.resolveMarket({ signer: authority, market, side: outcome })];
        return build("pm_amm.resolve", authority, [{ ixs, label: "Resolve market" }], { market: m.address, outcome });
      }
      if (outcome !== "yes") {
        throw err("invalid", "A multiple-choice market is resolved by naming the winning answer", { reason: "group_needs_winner" });
      }
      const group = new web3.PublicKey(m.group);
      const [info] = await multi([group]);
      const g = info ? decodeGroup(m.group, info.data) : null;
      if (!g) throw err("invalid", "Unknown pm_amm group", { group: m.group });
      if (g.authority !== authority.toBase58()) throw err("invalid", "Only the market creator can resolve it", { reason: "not_authority" });
      const winningLeg = g.legs.indexOf(m.address);
      if (winningLeg < 0 || g.legs.some((l) => !l)) throw err("invalid", "Group is incomplete and cannot be resolved", { reason: "group_incomplete" });
      const cascade: TransactionInstruction[] = [];
      for (let i = 0; i < g.legCount; i++) {
        cascade.push(await sdk().ix.resolveGroupLeg({ group, market: new web3.PublicKey(g.legs[i]!), legIndex: i }));
      }
      const txs: { ixs: TransactionInstruction[]; label: string }[] = [];
      if (!g.resolved) txs.push({ ixs: [cuLimit(CU_DEFAULT), await sdk().ix.resolveGroup({ authority, group, winningLeg })], label: "Resolve market" });
      chunk(cascade, 8).forEach((part, i) => txs.push({ ixs: [cuLimit(CU_HEAVY), ...part], label: `Settle answers ${i + 1}` }));
      return build("pm_amm.resolve", authority, txs, { market: m.address, group: m.group, winningLeg, outcome, sequential: true });
    },

    async quoteLiquidity(ref, usd) {
      const m = await requireMarket(ref);
      const [vaultInfo] = await multi([new web3.PublicKey(m.vault)]);
      const pool = tokenAmount(vaultInfo?.data);
      const now = await chainNow();
      if (usd < MIN_DEPOSIT) throw err("min_size", "Amount is too small", { min: MIN_DEPOSIT.toString() });
      if (m.resolved || m.endTs - now <= CLOSE_GUARD_SECS) throw err("market_closed", "This market is closed");
      try {
        return { pool, poolAfter: pool + usd, shareBps: depositShareBps(m, usd, now + QUOTE_LEAD_SECS, m.initialPriceBps) };
      } catch (e) {
        return mathError(e);
      }
    },

    async buildAddLiquidity(ref, usd, walletStr) {
      const wallet = pubkey(walletStr, "wallet");
      const m = await requireMarket(ref);
      if (usd < MIN_DEPOSIT) throw err("min_size", "Amount is too small", { min: MIN_DEPOSIT.toString() });
      if (m.resolved || m.endTs - (await chainNow()) <= CLOSE_GUARD_SECS) throw err("market_closed", "This market is closed");
      await requireUsdc(wallet, usd);
      const market = new web3.PublicKey(m.address);
      const ixs = [cuLimit(CU_HEAVY), await sdk().ix.depositLiquidity({ signer: wallet, market, amount: usd, collateralMint: usdcMint })];
      return build("pm_amm.add_liquidity", wallet, [{ ixs, label: "Add liquidity" }], {
        market: m.address,
        amount: usd.toString(),
        mints: { usdc, yes: m.yesMint, no: m.noMint },
      });
    },

    async buildAccrue(ref, payerStr) {
      const payer = pubkey(payerStr, "payer");
      const m = await requireMarket(ref);
      const now = await chainNow();
      // Nothing to release: resolved, unseeded, already accrued through expiry, or accrued this very second.
      if (m.resolved || m.lZero === 0n || m.totalLpShares === 0n || m.lastAccrualTs >= Math.min(now, m.endTs)) return null;
      const ixs = [cuLimit(CU_DEFAULT), await sdk().ix.accrue({ market: new web3.PublicKey(m.address) })];
      return build("pm_amm.accrue", payer, [{ ixs, label: "Accrue" }], { market: m.address });
    },

    async faucet(wallet) {
      if (cluster !== "devnet") return { ok: false, detail: "faucet exists on devnet only" };
      pubkey(wallet, "wallet");
      try {
        const res = await fetchImpl(DEVNET_FAUCET_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ wallet }),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; signature?: string; amount?: number; error?: string };
        if (res.ok && body.ok) return { ok: true, detail: body.signature };
        const retry = res.headers.get("retry-after");
        return { ok: false, detail: `${res.status} ${body.error ?? "faucet refused"}${retry ? ` (retry after ${retry}s)` : ""}` };
      } catch (e) {
        return { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
    },
  };

  // ───────────────────────── adapter ─────────────────────────

  return {
    id: VENUE,
    chain: "solana",
    cluster,
    collateral: { symbol: "USDC", mint: usdc, decimals: 6 },
    programIds: [PM_AMM_PROGRAM_ID, TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM],
    crew,

    /**
     * Open markets first (soonest close first), then closed/resolved ones whose end_ts is
     * within PM_AMM_HISTORY_DAYS. `cursor: "all"` lifts that window.
     */
    async *listEvents(opts) {
      const s = await snapshot();
      const now = await chainNow();
      const cutoff = opts?.cursor === "all" ? -Infinity : now - historySecs;
      const events: NormalizedEvent[] = [];
      for (const g of s.groups.values()) {
        if (g.endTs < cutoff) continue;
        const e = groupEvent(g, s.markets, now);
        if (e) events.push(e);
      }
      for (const m of s.markets.values()) {
        if (m.group || m.endTs < cutoff || m.lZero === 0n || !m.name) continue;
        events.push(standaloneEvent(m, now));
      }
      const rank = (e: NormalizedEvent) => (e.status === "open" ? 0 : 1);
      events.sort((a, b) => rank(a) - rank(b) || (a.closeTime ?? "").localeCompare(b.closeTime ?? ""));
      for (const e of events) {
        if (opts?.signal?.aborted) return;
        yield e;
      }
    },

    async countActive() {
      const s = await snapshot();
      const now = await chainNow();
      let markets = 0;
      for (const m of s.markets.values()) if (!m.resolved && m.endTs > now && m.lZero > 0n) markets++;
      return { markets };
    },

    /** Accepts a market address or a group address; a group leg resolves to its group's event. */
    async getEvent(venueEventId) {
      const key = pubkey(venueEventId, "event");
      const [info] = await multi([key]);
      if (!info || !info.owner.equals(programId)) return null;
      const now = await chainNow();
      let g = decodeGroup(key.toBase58(), info.data);
      if (!g) {
        const m = asUsdcMarket(key.toBase58(), info);
        if (!m) return null;
        if (!m.group) return standaloneEvent(m, now);
        const [groupInfo] = await multi([new web3.PublicKey(m.group)]);
        g = groupInfo ? decodeGroup(m.group, groupInfo.data) : null;
        if (!g) return null;
      }
      const legKeys = g.legs.filter((l): l is string => !!l);
      const legInfos = await multi(legKeys.map((l) => new web3.PublicKey(l)));
      const legs = new Map<string, MarketAccount>();
      legKeys.forEach((address, i) => {
        const m = asUsdcMarket(address, legInfos[i] ?? null);
        if (m) legs.set(address, m);
      });
      return groupEvent(g, legs, now);
    },

    async *streamPrices(markets, signal) {
      const keys = [...new Set(markets.map((m) => m.venueMarketId))].map((s) => pubkey(s, "market"));
      const last = new Map<string, string>();
      while (!signal?.aborted && keys.length > 0) {
        const updates: PriceUpdate[] = [];
        try {
          const infos = await multi(keys);
          const ts = nowMs();
          keys.forEach((key, i) => {
            const m = asUsdcMarket(key.toBase58(), infos[i] ?? null);
            if (!m) return;
            const nm = normalizeMarket(m, Math.floor(ts / 1000));
            if (nm.yesPrice === undefined || nm.noPrice === undefined) return;
            const sig = `${nm.yesPrice}/${nm.noPrice}/${nm.status}`;
            if (last.get(m.address) === sig) return;
            last.set(m.address, sig);
            const u: PriceUpdate = { venue: VENUE, venueMarketId: m.address, yesPrice: nm.yesPrice, noPrice: nm.noPrice, ts };
            if (nm.yesBid !== undefined) u.yesBid = nm.yesBid;
            if (nm.noBid !== undefined) u.noBid = nm.noBid;
            updates.push(u);
          });
        } catch {
          /* RPC hiccup: keep polling */
        }
        yield* updates;
        await new Promise<void>((resolve) => {
          const t = setTimeout(done, pollMs);
          function done() {
            clearTimeout(t);
            signal?.removeEventListener("abort", done);
            resolve();
          }
          signal?.addEventListener("abort", done, { once: true });
        });
      }
    },

    /** The chain keeps no price series and replaying swaps costs one RPC call each; the indexer stores `price_points`. */
    async getPriceHistory(): Promise<PricePoint[]> {
      return [];
    },

    async getLiquidity(ref): Promise<Liquidity> {
      const m = await requireMarket(ref);
      const now = await chainNow();
      const left = m.endTs - now;
      const live = !m.resolved && left > 0 && m.lZero > 0n;
      const { x, y } = live ? accrue(m, now) : { x: 0n, y: 0n };
      return {
        kind: "amm",
        // Token units (6 dp) the pool holds at cluster time `asOf`.
        reserves: { yes: (x >> 48n).toString(), no: (y >> 48n).toString() },
        params: {
          curve: "pm-amm",
          feeBps: "200",
          endTs: String(m.endTs),
          asOf: String(now),
          // I80F48 bit patterns (value = bits / 2^48), exactly as the program holds them.
          lZeroBits: m.lZero.toString(),
          lEffBits: live ? lEffective(m.lZero, left).toString() : "0",
          reserveYesBits: x.toString(),
          reserveNoBits: y.toString(),
          yesPrice: live ? topOfBook(m).yesMid.toString() : "0",
        },
      };
    },

    async quote(req: QuoteRequest): Promise<VenueQuote> {
      const amountIn = req.side === "buy" ? req.usd : req.shares;
      if (amountIn === undefined || amountIn <= 0n) {
        throw err("invalid", req.side === "buy" ? "A buy needs `usd`" : "A sell needs `shares`", { reason: "amount" });
      }
      // Below a cent the program's fixed-point noise is larger than the trade itself.
      if (amountIn < MIN_ORDER) throw err("min_size", "Amount is too small for this market", { min: MIN_ORDER.toString() });
      if (!Number.isFinite(req.slippageBps) || req.slippageBps < 0 || req.slippageBps >= 10_000) throw err("invalid", "Bad slippage", { reason: "slippage" });
      const market = pubkey(req.market.venueMarketId, "market");
      const [marketInfo, yesInfo, noInfo, vaultInfo] = await multi([
        market,
        yesMintPda(programId, market),
        noMintPda(programId, market),
        vaultPda(programId, market),
      ]);
      const m = asUsdcMarket(market.toBase58(), marketInfo ?? null);
      if (!m) throw err("invalid", "Unknown pm_amm market", { venueMarketId: req.market.venueMarketId });
      const now = await chainNow();
      assertTradeable(m, now);
      const direction = directionOf(req.side, req.outcome);
      const quotedForTs = now + QUOTE_LEAD_SECS;
      let sim;
      try {
        sim = simulateSwap(m, direction, amountIn, quotedForTs);
      } catch (e) {
        return mathError(e);
      }
      const vault = {
        vault: tokenAmount(vaultInfo?.data),
        yesSupply: mintSupply(yesInfo?.data),
        noSupply: mintSupply(noInfo?.data),
        unclaimedExcessYes: m.unclaimedExcessYes,
        unclaimedExcessNo: m.unclaimedExcessNo,
      };
      if (!passesSolvencyGuard(vault, direction, amountIn, sim)) {
        throw err("no_liquidity", "This market cannot take an order of that size", { reason: "insufficient_vault", venueCode: "InsufficientVault" });
      }
      const minOut = minOutput(sim.out, req.slippageBps);
      if (minOut <= 0n) throw err("min_size", "Amount is too small for this market");
      // The creator trading their own market keeps the creator half of the fee (no `creator_usdc` account).
      const creatorCut = req.wallet === m.authority ? sim.fee - sim.fee / 2n : 0n;
      const fee = sim.fee - creatorCut;
      let usd: Micros;
      let shares: bigint;
      let limit: bigint;
      let avgPrice: bigint;
      if (req.side === "buy") {
        usd = amountIn - creatorCut;
        shares = sim.out;
        limit = minOut;
        avgPrice = (usd * 1_000_000n + shares - 1n) / shares; // ceil: never understate what a share costs
      } else {
        usd = sim.out + creatorCut;
        shares = amountIn;
        limit = minOut + creatorCut;
        avgPrice = (usd * 1_000_000n) / shares; // floor: never overstate what a share fetches
      }
      const payload: PmAmmQuotePayload = {
        kind: "pm_amm.swap",
        cluster,
        market: m.address,
        direction,
        amountIn: amountIn.toString(),
        minOutput: minOut.toString(),
        expectedOut: sim.out.toString(),
        quotedForTs,
        creator: m.authority,
        yesPriceAfter: ((sim.priceAfter * 1_000_000n) >> 48n).toString(),
      };
      return {
        venue: VENUE,
        market: { venueMarketId: m.address, ...(req.market.venueEventId ? { venueEventId: req.market.venueEventId } : {}), meta: req.market.meta ?? {} },
        outcome: req.outcome,
        side: req.side,
        usd,
        shares,
        avgPrice,
        fee,
        limit,
        expiresAt: nowMs() + QUOTE_TTL_MS,
        payload,
      };
    },

    buildBuy: (q, wallet) => buildSwap(q, wallet, "buy"),
    buildSell: (q, wallet) => buildSwap(q, wallet, "sell"),

    /**
     * `claim_winnings`: burns the holder's whole YES + NO balance on a resolved market,
     * pays 1 USDC per winning token and closes the emptied token accounts. Must be signed
     * by the holder. null = not resolved yet, or the wallet holds nothing in this market.
     */
    async buildRedeem(ref, outcome, walletStr) {
      const wallet = pubkey(walletStr, "wallet");
      const market = pubkey(ref.venueMarketId, "market");
      const yesMint = yesMintPda(programId, market);
      const noMint = noMintPda(programId, market);
      const [marketInfo, yesInfo, noInfo, usdcInfo] = await multi([market, ata(yesMint, wallet), ata(noMint, wallet), ata(usdcMint, wallet)]);
      const m = asUsdcMarket(market.toBase58(), marketInfo ?? null);
      if (!m) throw err("invalid", "Unknown pm_amm market", { venueMarketId: ref.venueMarketId });
      if (!m.resolved) return null;
      const yes = tokenAmount(yesInfo?.data);
      const no = tokenAmount(noInfo?.data);
      if (yes === 0n && no === 0n) return null;
      const winner = winnerOf(m);
      const payout = winner === "yes" ? yes : winner === "no" ? no : 0n;
      const payer = payerOf(wallet);
      const ixs: TransactionInstruction[] = [cuLimit(CU_HEAVY)];
      // The instruction requires both token accounts (and the USDC one) to exist.
      if (!yesInfo) ixs.push(createAta(payer, wallet, yesMint));
      if (!noInfo) ixs.push(createAta(payer, wallet, noMint));
      if (!usdcInfo) ixs.push(createAta(payer, wallet, usdcMint));
      ixs.push(await sdk().ix.claimWinnings({ signer: wallet, market, collateralMint: usdcMint }));
      return build("pm_amm.redeem", wallet, [{ ixs, label: "Collect winnings" }], {
        market: m.address,
        outcome,
        winner,
        payout: payout.toString(),
        burned: { yes: yes.toString(), no: no.toString() },
        mints: { usdc, yes: yesMint.toBase58(), no: noMint.toBase58() },
      });
    },

    getFill,
    getPositions,
    getPositionsForMarkets,
    getMarketAccount,
    listPublicTrades,
    regionPolicy: (): RegionRule[] => [],
  };
}

export type { MarketAccount, GroupAccount } from "./accounts.js";
export { feeOf };
