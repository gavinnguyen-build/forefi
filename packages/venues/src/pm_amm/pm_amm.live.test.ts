/**
 * @live — pm_amm against Solana DEVNET only (never mainnet). Run: `pnpm --filter @forefi/venues test:live`.
 *
 * Read-only by default: enumerate, quote, build, and `simulateTransaction` for a throwaway
 * wallet funded with test USDC by the public faucet. The throwaway key lives in memory only.
 *
 * A real round trip (create market → buy → sell) needs devnet SOL, which cannot be obtained
 * programmatically any more (RPC airdrop returns 410, the faucet's SOL reserve is usually
 * empty). It runs when the throwaway wallet did get SOL, or when PM_AMM_LIVE_KEYPAIR holds a
 * devnet-only test keypair (JSON byte array). Otherwise it is skipped with a clear message.
 */
import { describe, expect, it } from "vitest";
import type { BuildResult, NormalizedEvent, NormalizedMarket, PublicTrade } from "@forefi/shared-types";
import { ata, noMintPda, tokenAmount, yesMintPda } from "./accounts.js";
import { DEFAULT_RPC, PM_AMM_PROGRAM_ID, TOKEN_PROGRAM, USDC_MINT } from "./constants.js";
import { web3, type Keypair, type PublicKey } from "./deps.js";
import { createPmAmmAdapter, type PmAmmBuildPayload, type PmAmmQuotePayload } from "./index.js";
import { simulateSwap } from "./math.js";

const RPC = process.env.SOLANA_DEVNET_RPC_URL || DEFAULT_RPC.devnet;
const conn = new web3.Connection(RPC, "confirmed");
const programId = new web3.PublicKey(PM_AMM_PROGRAM_ID);
const usdcMint = new web3.PublicKey(USDC_MINT.devnet);
const adapter = createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", SOLANA_DEVNET_RPC_URL: RPC }, { connection: conn });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = 240_000;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const throwaway = web3.Keypair.generate(); // in memory only, never printed
let target: { event: NormalizedEvent; market: NormalizedMarket } | undefined;
let faucetSignature: string | undefined;
let recentTrades: PublicTrade[] = [];
const sellCandidates: NormalizedMarket[] = [];

async function chainNow(): Promise<number> {
  return (await conn.getBlockTime(await conn.getSlot("confirmed"))) ?? Math.floor(Date.now() / 1000);
}
async function usdcBalance(owner: PublicKey): Promise<bigint> {
  return tokenAmount((await conn.getAccountInfo(ata(usdcMint, owner)))?.data);
}
async function signAndSend(built: BuildResult, signer: Keypair): Promise<string[]> {
  const sigs: string[] = [];
  const p = built.payload as PmAmmBuildPayload;
  for (const t of built.txs) {
    const tx = web3.VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
    tx.sign([signer]);
    const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
    const res = await conn.confirmTransaction({ signature: sig, blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`${t.label} failed: ${JSON.stringify(res.value.err)}`);
    sigs.push(sig);
  }
  return sigs;
}

describe("pm_amm @live devnet", () => {
  it("is pointed at devnet", async () => {
    expect(adapter.cluster).toBe("devnet");
    expect(await conn.getGenesisHash()).toBe(DEVNET_GENESIS);
  });

  it("enumerates markets and groups", { timeout: T }, async () => {
    const t0 = Date.now();
    const events: NormalizedEvent[] = [];
    for await (const e of adapter.listEvents()) events.push(e);
    const ms = Date.now() - t0;
    const active = await adapter.countActive!();
    const open = events.filter((e) => e.status === "open");
    const multi = events.filter((e) => e.isMulti);
    console.log(`[pm_amm live] ${events.length} events in ${ms} ms (${open.length} open, ${multi.length} multi-outcome); countActive = ${active.markets}`);
    expect(events.length).toBeGreaterThan(0);
    expect(active.markets).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.venue).toBe("pm_amm");
      expect(e.category).toBe("crew");
      expect(e.markets.length).toBe(e.isMulti ? e.markets.length : 1);
      if (e.isMulti) expect(e.markets.length).toBeGreaterThanOrEqual(2);
    }
    const now = Date.now() / 1000;
    // A liquid standalone market with at least a day left: a stable quoting target.
    for (const e of open) {
      const m = e.markets[0]!;
      if (e.isMulti || !m.liquidity || m.liquidity < 50_000_000n || !m.yesPrice) continue;
      if (Date.parse(m.closeTime!) / 1000 < now + 86_400 || m.yesPrice < 150_000n || m.yesPrice > 850_000n) continue;
      target ??= { event: e, market: m };
      // Markets that have traded away from their seed price most likely have holders.
      if (m.meta.initialPriceBps !== undefined && Math.abs(Number(m.yesBid! + m.yesPrice!) / 2 - Number(m.meta.initialPriceBps) * 100) > 20_000) sellCandidates.push(m);
    }
    expect(target, "no liquid open market found on devnet").toBeDefined();
    console.log(`[pm_amm live] target market ${target!.market.venueMarketId} "${target!.market.title}" yes=${target!.market.yesPrice} no=${target!.market.noPrice} closes ${target!.market.closeTime}`);

    const again = await adapter.getEvent(target!.event.venueEventId);
    expect(again?.markets[0]?.venueMarketId).toBe(target!.market.venueMarketId);
    if (multi[0]) {
      const viaLeg = await adapter.getEvent(multi[0].markets[0]!.venueMarketId);
      expect(viaLeg?.venueEventId).toBe(multi[0].venueEventId);
    }
  });

  it("quotes a buy and a sell on a live market", { timeout: T }, async (ctx) => {
    if (!target) return ctx.skip();
    const ref = { venueMarketId: target.market.venueMarketId, meta: target.market.meta };
    const t0 = Date.now();
    const buy = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100 });
    const ms = Date.now() - t0;
    const sell = await adapter.quote({ market: ref, outcome: "yes", side: "sell", shares: 1_000_000n, slippageBps: 100 });
    console.log(
      `[pm_amm live] buy $5 YES → ${buy.shares} shares @ ${buy.avgPrice} (fee ${buy.fee}, min ${buy.limit}) in ${ms} ms; sell 1 YES → ${sell.usd} (fee ${sell.fee})`,
    );
    expect(buy.fee).toBe(100_000n);
    expect(buy.shares > 5_000_000n).toBe(true); // a share costs < $1
    expect(buy.limit < buy.shares).toBe(true);
    // all-in average ≥ the listed ask (price impact only moves it up)
    expect(buy.avgPrice >= target.market.yesPrice! - 2_000n).toBe(true);
    expect(sell.usd > 0n && sell.usd < 1_000_000n).toBe(true);
    const liq = await adapter.getLiquidity(ref, "yes", "buy");
    expect(liq.kind).toBe("amm");
  });

  it("builds a buy for a faucet-funded throwaway wallet and simulates it (not sent)", { timeout: T }, async (ctx) => {
    if (!target) return ctx.skip();
    const wallet = throwaway.publicKey;
    const faucet = await adapter.crew.faucet!(wallet.toBase58());
    if (!faucet.ok) {
      console.warn(`[pm_amm live] SKIPPED simulation: faucet refused (${faucet.detail})`);
      return ctx.skip();
    }
    faucetSignature = faucet.detail;
    for (let i = 0; i < 20 && (await usdcBalance(wallet)) === 0n; i++) await sleep(1500);
    expect(await usdcBalance(wallet)).toBe(1_000_000_000n);
    console.log(`[pm_amm live] faucet tx ${faucetSignature}`);

    // The throwaway wallet has no SOL. With `sigVerify: false` any funded account can stand in
    // as fee payer, so borrow the faucet's own (public) fee payer for the simulation only.
    const faucetTx = await conn.getTransaction(faucetSignature!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const sponsor = faucetTx!.transaction.message.staticAccountKeys[0]!;
    const sponsored = createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", FEE_PAYER_PUBKEY: sponsor.toBase58() }, { connection: conn });

    const ref = { venueMarketId: target.market.venueMarketId, meta: target.market.meta };
    const market = new web3.PublicKey(ref.venueMarketId);
    const yesAta = ata(yesMintPda(programId, market), wallet);
    const pre = (await sponsored.getMarketAccount(ref.venueMarketId))!;
    const q = await sponsored.quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: wallet.toBase58() });
    const t0 = Date.now();
    const built = await sponsored.buildBuy(q, wallet.toBase58());
    const buildMs = Date.now() - t0;
    const p = built.payload as PmAmmBuildPayload;
    expect(p.feePayer).toBe(sponsor.toBase58());
    expect(p.signers).toEqual([sponsor.toBase58(), wallet.toBase58()]);
    for (const prog of built.txs[0]!.programs!) expect(sponsored.programIds).toContain(prog);

    const tx = web3.VersionedTransaction.deserialize(Buffer.from(built.txs[0]!.base64, "base64"));
    const sim = await conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [yesAta.toBase58(), ata(usdcMint, wallet).toBase58()] },
    });
    if (sim.value.err) console.error(sim.value.logs?.join("\n"));
    expect(sim.value.err).toBeNull();
    const got = tokenAmount(Buffer.from(sim.value.accounts![0]!.data[0]!, "base64"));
    const usdcAfter = tokenAmount(Buffer.from(sim.value.accounts![1]!.data[0]!, "base64"));
    expect(usdcAfter).toBe(1_000_000_000n - 5_000_000n);
    expect(got >= q.limit).toBe(true);

    // The deployed program must agree with math.ts to the unit at SOME cluster second near now.
    const now = await chainNow();
    let exactAt: number | undefined;
    for (let t = now - 45; t <= now + 45; t++) {
      if (simulateSwap(pre, "usdcToYes", 5_000_000n, t).out === got) {
        exactAt = t;
        break;
      }
    }
    console.log(
      `[pm_amm live] simulated buy: ${got} YES for 5 USDC (quote ${q.shares}, min ${q.limit}), ${sim.value.unitsConsumed} CU, built in ${buildMs} ms; ` +
        `math.ts reproduces the program's output exactly at cluster t=${exactAt} (quote priced for t=${(q.payload as PmAmmQuotePayload).quotedForTs})`,
    );
    expect(exactAt, "deployed program output differs from the math.ts port").toBeDefined();
    expect(sim.value.unitsConsumed!).toBeLessThan(1_400_000);
  });

  it("lists recent public swaps", { timeout: T }, async (ctx) => {
    let trades: PublicTrade[];
    try {
      trades = await adapter.listPublicTrades!({ limit: 12 });
      recentTrades = trades;
    } catch (e) {
      console.warn(`[pm_amm live] SKIPPED public trades: ${String((e as Error).message).slice(0, 120)}`);
      return ctx.skip();
    }
    const brief = trades.slice(0, 2).map((t) => `${t.side} ${t.outcome} ${t.usd} micros @ ${t.price} ref ${t.ref.slice(0, 12)}`);
    console.log(`[pm_amm live] ${trades.length} recent swaps: ${brief.join(" | ")}`);
    for (const t of trades) {
      expect(t.venue).toBe("pm_amm");
      expect(t.usd > 0n && t.price > 0n && t.price <= 1_100_000n).toBe(true);
    }
  });

  it("builds a sell for an existing holder and simulates it (not sent)", { timeout: T }, async (ctx) => {
    if (!target || !faucetSignature) return ctx.skip();
    // Any wallet that still holds what it recently bought will do: simulation needs no signature.
    let holder: PublicKey | undefined;
    let balance = 0n;
    let ref = { venueMarketId: "", meta: {} as Record<string, unknown> };
    let outcome: "yes" | "no" = "yes";
    const now0 = await chainNow();
    for (const t of recentTrades) {
      const m = await adapter.getMarketAccount(t.venueMarketId);
      if (!m || m.resolved || m.endTs - now0 < 300 || m.authority === t.wallet) continue;
      const market = new web3.PublicKey(t.venueMarketId);
      const mint = t.outcome === "yes" ? yesMintPda(programId, market) : noMintPda(programId, market);
      const owner = new web3.PublicKey(t.wallet);
      const amount = tokenAmount((await conn.getAccountInfo(ata(mint, owner)))?.data);
      if (amount < 1_000_000n) continue;
      holder = owner;
      balance = amount;
      outcome = t.outcome;
      ref = { venueMarketId: t.venueMarketId, meta: {} };
      break;
    }
    // Fallback: scan the holders of a few liquid markets (one filtered token-program read each).
    for (const c of holder ? [] : sellCandidates.slice(0, 6)) {
      const market = new web3.PublicKey(c.venueMarketId);
      const mint = yesMintPda(programId, market);
      try {
        const accounts = await conn.getProgramAccounts(new web3.PublicKey(TOKEN_PROGRAM), {
          commitment: "confirmed",
          filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint.toBase58() } }],
        });
        for (const { pubkey, account } of accounts) {
          const owner = new web3.PublicKey(account.data.subarray(32, 64));
          const amount = tokenAmount(account.data);
          if (amount >= 1_000_000n && amount > balance && ata(mint, owner).equals(pubkey) && owner.toBase58() !== c.meta.authority) {
            holder = owner;
            balance = amount;
            outcome = "yes";
            ref = { venueMarketId: c.venueMarketId, meta: {} };
          }
        }
      } catch (e) {
        console.warn(`[pm_amm live] holder scan failed: ${String((e as Error).message).slice(0, 80)}`);
        break;
      }
      if (holder) break;
    }
    if (!holder) {
      console.warn("[pm_amm live] SKIPPED sell simulation: no recent buyer still holds ≥ 1 share on an open market");
      return ctx.skip();
    }
    const faucetTx = await conn.getTransaction(faucetSignature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const sponsor = faucetTx!.transaction.message.staticAccountKeys[0]!;
    const sponsored = createPmAmmAdapter({ PM_AMM_CLUSTER: "devnet", FEE_PAYER_PUBKEY: sponsor.toBase58() }, { connection: conn });
    const shares = balance < 3_000_000n ? balance : 3_000_000n;
    const usdcAta = ata(usdcMint, holder);
    const usdcBefore = await usdcBalance(holder);
    const pre = (await sponsored.getMarketAccount(ref.venueMarketId))!;
    const q = await sponsored.quote({ market: ref, outcome, side: "sell", shares, slippageBps: 100, wallet: holder.toBase58() });
    const built = await sponsored.buildSell(q, holder.toBase58());
    const tx = web3.VersionedTransaction.deserialize(Buffer.from(built.txs[0]!.base64, "base64"));
    const sim = await conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [usdcAta.toBase58()] },
    });
    if (sim.value.err) console.error(sim.value.logs?.join("\n"));
    expect(sim.value.err).toBeNull();
    const got = tokenAmount(Buffer.from(sim.value.accounts![0]!.data[0]!, "base64")) - usdcBefore;
    expect(got >= q.limit).toBe(true);
    const now = await chainNow();
    let exactAt: number | undefined;
    for (let t = now - 45; t <= now + 45; t++) {
      if (simulateSwap(pre, outcome === "yes" ? "yesToUsdc" : "noToUsdc", shares, t).out === got) {
        exactAt = t;
        break;
      }
    }
    console.log(
      `[pm_amm live] simulated sell on ${ref.venueMarketId}: ${shares} ${outcome.toUpperCase()} → ${got} USDC (quote ${q.usd}, min ${q.limit}), ` +
        `${sim.value.unitsConsumed} CU; exact vs math.ts at cluster t=${exactAt}`,
    );
    expect(exactAt, "deployed program output differs from the math.ts port").toBeDefined();
  });

  it("builds create-market for a funded creator and simulates it (not sent)", { timeout: T }, async (ctx) => {
    if (!target) return ctx.skip();
    // Borrow a real creator's pubkey: they hold SOL (rent) and usually test USDC. Simulation only.
    const creator = new web3.PublicKey(target.market.meta.authority as string);
    const [sol, usdcHeld] = await Promise.all([conn.getBalance(creator), usdcBalance(creator)]);
    if (sol < 0.06 * web3.LAMPORTS_PER_SOL || usdcHeld < 20_000_000n) {
      console.warn(`[pm_amm live] SKIPPED create-market simulation: creator has ${sol / web3.LAMPORTS_PER_SOL} SOL / ${usdcHeld} mUSDC`);
      return ctx.skip();
    }
    const built = await adapter.crew.buildCreateMarket({
      creator: creator.toBase58(),
      name: "Forefi live simulation (never sent)",
      endTs: (await chainNow()) + 3600,
      initialPriceBps: 4000,
      seed: 20_000_000n,
    });
    const tx = web3.VersionedTransaction.deserialize(Buffer.from(built.txs[0]!.base64, "base64"));
    const sim = await conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [built.marketAddress] },
    });
    if (sim.value.err) console.error(sim.value.logs?.join("\n"));
    expect(sim.value.err).toBeNull();
    const { decodeMarket } = await import("./accounts.js");
    const m = decodeMarket(built.marketAddress, Buffer.from(sim.value.accounts![0]!.data[0]!, "base64"))!;
    expect(m.authority).toBe(creator.toBase58());
    expect(m.initialPriceBps).toBe(4000);
    expect(m.lZero > 0n).toBe(true); // seeded in the same tx → tradeable immediately
    expect(m.totalLpShares >> 48n).toBe(20_000_000n);
    console.log(`[pm_amm live] simulated create+seed: market ${built.marketAddress} would exist with L0 bits ${m.lZero}, ${sim.value.unitsConsumed} CU`);
  });

  it("round trip on devnet: create market → buy → sell", { timeout: 600_000 }, async (ctx) => {
    // Hard stop: this test signs and sends. Devnet genesis or nothing.
    expect(await conn.getGenesisHash()).toBe(DEVNET_GENESIS);
    let trader = throwaway;
    if (process.env.PM_AMM_LIVE_KEYPAIR) {
      trader = web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.PM_AMM_LIVE_KEYPAIR) as number[]));
    }
    const wallet = trader.publicKey;
    let sol = await conn.getBalance(wallet);
    if (sol < 0.08 * web3.LAMPORTS_PER_SOL) {
      try {
        const sig = await conn.requestAirdrop(wallet, 0.2 * web3.LAMPORTS_PER_SOL);
        const bh = await conn.getLatestBlockhash();
        await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
        sol = await conn.getBalance(wallet);
      } catch (e) {
        console.warn(`[pm_amm live] devnet SOL airdrop unavailable: ${String((e as Error).message).slice(0, 120)}`);
      }
    }
    if (sol < 0.08 * web3.LAMPORTS_PER_SOL) {
      console.warn(
        `[pm_amm live] SKIPPED round trip: wallet has ${sol / web3.LAMPORTS_PER_SOL} SOL (creating a market needs ~0.05). ` +
          "Fund a devnet-only test keypair at https://faucet.solana.com and pass it as PM_AMM_LIVE_KEYPAIR='[…64 bytes…]'.",
      );
      return ctx.skip();
    }
    if ((await usdcBalance(wallet)) < 30_000_000n) {
      const f = await adapter.crew.faucet!(wallet.toBase58());
      for (let i = 0; i < 20 && (await usdcBalance(wallet)) < 30_000_000n; i++) await sleep(1500);
      if ((await usdcBalance(wallet)) < 30_000_000n) {
        console.warn(`[pm_amm live] SKIPPED round trip: no test USDC (${f.detail})`);
        return ctx.skip();
      }
    }
    const w = wallet.toBase58();

    // 1. create + seed
    const created = await adapter.crew.buildCreateMarket({
      creator: w,
      name: `Forefi live test ${new Date().toISOString().slice(0, 16)}`,
      endTs: (await chainNow()) + 3600,
      initialPriceBps: 4000,
      seed: 20_000_000n,
    });
    const [createSig] = await signAndSend(created, trader);
    console.log(`[pm_amm live] create market ${created.marketAddress}: ${createSig}`);
    const ref = { venueMarketId: created.marketAddress, meta: {} };
    const event = await adapter.getEvent(created.marketAddress);
    expect(event?.status).toBe("open");
    expect(event!.markets[0]!.yesPrice! > 400_000n && event!.markets[0]!.yesPrice! < 415_000n).toBe(true);

    // 2. buy 5 USDC of YES
    const pre = (await adapter.getMarketAccount(created.marketAddress))!;
    const buyQ = await adapter.quote({ market: ref, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 100, wallet: w });
    const buyBuilt = await adapter.buildBuy(buyQ, w);
    const [buySig] = await signAndSend(buyBuilt, trader);
    const buyFill = await adapter.getFill(buyBuilt, buySig, w);
    console.log(`[pm_amm live] buy: ${buySig} → ${buyFill.sharesFilled} YES for ${buyFill.usdFilled} (quote ${buyQ.shares}, min ${buyQ.limit})`);
    expect(buyFill.state).toBe("filled");
    expect(buyFill.sharesFilled >= buyQ.limit).toBe(true);
    expect(buyFill.usdFilled).toBe(buyQ.usd); // creator keeps their half of the fee: 5 − 0.05
    const buyTime = (await conn.getTransaction(buySig!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))!.blockTime!;
    expect(simulateSwap(pre, "usdcToYes", 5_000_000n, buyTime).out).toBe(buyFill.sharesFilled); // exact, to the unit

    const held = await adapter.getPositions(w);
    expect(held.find((p) => p.venueMarketId === created.marketAddress && p.outcome === "yes")?.shares).toBe(buyFill.sharesFilled);

    // 3. sell everything back
    const pre2 = (await adapter.getMarketAccount(created.marketAddress))!;
    const sellQ = await adapter.quote({ market: ref, outcome: "yes", side: "sell", shares: buyFill.sharesFilled, slippageBps: 100, wallet: w });
    const sellBuilt = await adapter.buildSell(sellQ, w);
    const [sellSig] = await signAndSend(sellBuilt, trader);
    const sellFill = await adapter.getFill(sellBuilt, sellSig, w);
    console.log(`[pm_amm live] sell: ${sellSig} → ${sellFill.usdFilled} USDC for ${sellFill.sharesFilled} YES (quote ${sellQ.usd}, min ${sellQ.limit})`);
    expect(sellFill.state).toBe("filled");
    expect(sellFill.sharesFilled).toBe(buyFill.sharesFilled);
    expect(sellFill.usdFilled >= sellQ.limit).toBe(true);
    const sellTime = (await conn.getTransaction(sellSig!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))!.blockTime!;
    const sim = simulateSwap(pre2, "yesToUsdc", buyFill.sharesFilled, sellTime);
    expect(sim.out + (sim.fee - sim.fee / 2n)).toBe(sellFill.usdFilled);
    expect((await adapter.getPositionsForMarkets(w, [ref])).filter((p) => p.outcome === "yes")).toEqual([]);
  });
});
