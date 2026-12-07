/**
 * Payout token (JupUSD, CASH) → USDC sweep (SPEC §19.3). The ONE swap that does not go through a
 * VenueAdapter; it lives only here, behind `SwapProvider`.
 *
 * Endpoint checked against https://developers.jup.ag/docs/llms.txt on 2026-12-07:
 * the current Swap API is v2 — `GET https://api.jup.ag/swap/v2/order` returns a
 * transaction for the taker, `POST https://api.jup.ag/swap/v2/execute` lands it
 * (transactions from /order must go through /execute). The older
 * lite-api.jup.ag `/swap/v1/quote` + `/swap` pair is being phased out.
 */
import { type BalanceService, type PayoutToken, toMicros } from "./balance.js";
import type { Chain } from "./chain.js";
import { USDC_MINT } from "./config.js";
import { getWallet, insertAudit, type Pool } from "./db.js";
import type { DirectExec } from "./direct.js";
import { ApiError, notFound } from "./errors.js";
import type { Publisher } from "./realtime.js";
import { spendRuleFor } from "./signer/fees.js";

export const JUPITER_AGGREGATOR_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** Swap API `excludeRouters` values other than Metis [DOC: api-reference/swap/order]. */
export const NON_METIS_ROUTERS = ["jupiterz", "dflow", "okx"] as const;

export interface SwapOrder {
  txBase64: string;
  requestId: string;
  outAmount: bigint;
  /** true when someone else pays the network fee and co-signs at execution. */
  cosigned: boolean;
}

export interface SwapProvider {
  /** Programs a swap transaction may invoke (on top of the base programs). */
  readonly programIds: readonly string[];
  /** null = no route / nothing to do. */
  order(p: { wallet: string; inputMint: string; outputMint: string; amount: bigint; slippageBps: number }): Promise<SwapOrder | null>;
  execute(signedBase64: string, requestId: string): Promise<{ signature: string }>;
}

export class JupiterSwap implements SwapProvider {
  readonly programIds = [JUPITER_AGGREGATOR_V6];
  constructor(
    private readonly apiKey?: string,
    private readonly baseUrl = "https://api.jup.ag/swap/v2",
  ) {}

  private headers(): Record<string, string> {
    return this.apiKey ? { "x-api-key": this.apiKey } : {};
  }

  async order(p: { wallet: string; inputMint: string; outputMint: string; amount: bigint; slippageBps: number }): Promise<SwapOrder | null> {
    const qs = new URLSearchParams({
      inputMint: p.inputMint,
      outputMint: p.outputMint,
      amount: p.amount.toString(),
      taker: p.wallet,
      slippageBps: String(p.slippageBps),
      // Keep to the aggregator (Metis) route so the program allowlist stays static: every other
      // router id the Swap API documents (`jupiterz`, `dflow` = a third-party spot router, `okx`)
      // is excluded. Not related to any prediction venue.
      excludeRouters: NON_METIS_ROUTERS.join(","),
    });
    const res = await fetch(`${this.baseUrl}/order?${qs}`, { headers: this.headers(), signal: AbortSignal.timeout(10_000) });
    const body = (await res.json().catch(() => ({}))) as { transaction?: string | null; requestId?: string; outAmount?: string; errorMessage?: string; error?: string; signatureFeePayer?: string | null };
    if (!res.ok) throw new Error(`swap order failed: ${res.status} ${body.error ?? ""}`.trim());
    if (!body.transaction || !body.requestId || !body.outAmount) return null;
    return { txBase64: body.transaction, requestId: body.requestId, outAmount: BigInt(body.outAmount), cosigned: !!body.signatureFeePayer && body.signatureFeePayer !== p.wallet };
  }

  async execute(signedBase64: string, requestId: string): Promise<{ signature: string }> {
    const res = await fetch(`${this.baseUrl}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers() },
      body: JSON.stringify({ signedTransaction: signedBase64, requestId }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { status?: string; signature?: string; error?: string; code?: number };
    if (!res.ok || body.status !== "Success" || !body.signature) throw new Error(`swap execute failed: ${body.error ?? res.status} (${body.code ?? "?"})`);
    return { signature: body.signature };
  }
}

export interface SweepDeps {
  pool: Pool;
  balance: BalanceService;
  direct: DirectExec;
  swap: SwapProvider;
  /** Mainnet: where the swap is simulated before it is signed. */
  chain: Chain;
  publisher: Publisher;
  payoutTokens: PayoutToken[];
  /** Below this there is nothing worth sweeping. */
  minMicros?: bigint;
}

export class SweepService {
  private readonly inflight = new Map<string, Promise<{ tx: string | null }>>();
  constructor(private readonly d: SweepDeps) {}

  /** POST /internal/sweep — called by the keeper when the account is idle. */
  sweep(userId: string): Promise<{ tx: string | null }> {
    const running = this.inflight.get(userId);
    if (running) return running;
    const p = this.doSweep(userId).finally(() => this.inflight.delete(userId));
    this.inflight.set(userId, p);
    return p;
  }

  private async doSweep(userId: string): Promise<{ tx: string | null }> {
    const wallet = await getWallet(this.d.pool, userId);
    if (!wallet) throw notFound("Wallet");
    await this.d.balance.invalidate(userId);
    const { byMint } = await this.d.balance.onChain(userId);
    let last: string | null = null;
    for (const token of this.d.payoutTokens) {
      const amount = byMint[token.mint] ?? 0n;
      const micros = toMicros(amount, token.decimals);
      if (micros < (this.d.minMicros ?? 10_000n)) continue;

      const order = await this.d.swap.order({ wallet: wallet.address, inputMint: token.mint, outputMint: USDC_MINT, amount, slippageBps: 50 });
      if (!order) continue;
      // Dollar for dollar: refuse anything worse than 1% off.
      if (order.outAmount * 100n < micros * 99n) throw new ApiError("unavailable", "Sweep price is off; will retry later");

      // `order` is an API response: its transaction and its `outAmount` are untrusted. The signing
      // guard simulates it: the user's dollar tokens (payout token out, USDC in — both in accounts
      // the user owns) may shrink by at most 1%, nothing else of the user's may leave, and the
      // slippage may only stay in the route's program-owned accounts: not one dollar may land in a
      // third party's wallet (fees.ts `jupiter.sweep`: no wallet band, no fee recipients).
      const minOut = (micros * 99n + 99n) / 100n;
      const rule = spendRuleFor("jupiter", "sweep", { spendMicros: micros - minOut });
      const signed = await this.d.direct.sign(userId, wallet.address, order.txBase64, this.d.swap.programIds, this.d.chain, rule, order.cosigned);
      await insertAudit(this.d.pool, userId, "sweep_sent", { requestId: order.requestId, mint: token.mint, amount: amount.toString(), outAmount: order.outAmount.toString() });
      try {
        last = (await this.d.swap.execute(signed, order.requestId)).signature;
      } catch (err) {
        await insertAudit(this.d.pool, userId, "sweep_failed", { requestId: order.requestId, error: err instanceof Error ? err.message : String(err) });
        throw new ApiError("unavailable", "Sweep didn't go through; will retry later");
      }
      await insertAudit(this.d.pool, userId, "sweep_done", { requestId: order.requestId, signature: last });
    }
    if (last) {
      await this.d.balance.invalidate(userId);
      await this.d.publisher.publish(userId, { type: "balance" });
    }
    return { tx: last };
  }
}
