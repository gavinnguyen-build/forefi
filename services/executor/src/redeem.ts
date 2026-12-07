/**
 * Redeem a resolved position (SPEC §19.4): the venue's claim needs the holder's
 * signature, so the keeper asks us and we sign through the user's one-tap
 * signer. The user never sees a claim step.
 */
import type { Outcome } from "@forefi/shared-types";
import type { Adapters } from "./adapters.js";
import type { BalanceService } from "./balance.js";
import { type Chains, chainForVenue } from "./chain.js";
import { getMarket, getPosition, getVerifiedSiblings, getWallet, marketRef, type Pool } from "./db.js";
import type { DemoBook } from "./demo.js";
import type { DirectExec } from "./direct.js";
import { ApiError, notFound } from "./errors.js";
import type { Publisher } from "./realtime.js";
import { spendRuleFor } from "./signer/fees.js";

export interface RedeemDeps {
  pool: Pool;
  adapters: Adapters;
  direct: DirectExec;
  chains: Chains;
  balance: BalanceService;
  publisher: Publisher;
  pmAmmCluster: "devnet" | "mainnet";
  /** Demo mode only (demo.ts): demo markets and paper positions settle in the DB; there is nothing on chain to collect. */
  demo?: DemoBook | null;
}

export class RedeemService {
  private readonly inflight = new Map<string, Promise<{ tx: string | null }>>();
  constructor(private readonly d: RedeemDeps) {}

  /** POST /internal/redeem */
  redeem(input: { userId: string; marketId: string; outcome: Outcome }): Promise<{ tx: string | null }> {
    const key = `${input.userId}:${input.marketId}:${input.outcome}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.doRedeem(input).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async doRedeem(input: { userId: string; marketId: string; outcome: Outcome }): Promise<{ tx: string | null }> {
    const { pool } = this.d;
    // Demo markets and paper positions (demo.ts) settle in the DB: the payout is in the paper ledger.
    if (this.d.demo && ((await this.d.demo.isDemoMarket(input.marketId)) || (await this.d.demo.hasDemoOrders(input.userId, input.marketId)))) {
      await this.d.balance.invalidate(input.userId);
      await this.d.publisher.publish(input.userId, { type: "balance" });
      return { tx: null };
    }
    const [market, wallet, position] = await Promise.all([getMarket(pool, input.marketId), getWallet(pool, input.userId), getPosition(pool, input.userId, input.marketId, input.outcome)]);
    if (!market) throw notFound("Market");
    if (!wallet) throw notFound("Wallet");
    // The position remembers its venue; redeem there (it may be a verified sibling market).
    let venueMarket = market;
    if (position && position.venue_id !== market.venue_id) {
      const sibling = (await getVerifiedSiblings(pool, input.marketId)).find((m) => m.venue_id === position.venue_id);
      if (!sibling) throw new ApiError("unavailable", "This position can't be settled right now");
      venueMarket = sibling;
    }
    const adapter = this.d.adapters[venueMarket.venue_id];
    if (!adapter) throw new ApiError("unavailable", "This position can't be settled right now");
    const built = await adapter.buildRedeem(marketRef(venueMarket), input.outcome, wallet.address);
    if (!built || built.txs.length === 0) return { tx: null };
    const tx = await this.d.direct.run({
      userId: input.userId,
      wallet: wallet.address,
      built,
      adapter,
      chain: chainForVenue(this.d.chains, venueMarket.venue_id, this.d.pmAmmCluster),
      // Collecting may burn the position's outcome tokens; it never costs dollars.
      rule: spendRuleFor(venueMarket.venue_id, "redeem", { spendMicros: 0n, sharesOut: position?.shares ?? 0n }),
      action: "redeem_sent",
      detail: { marketId: input.marketId, outcome: input.outcome },
    });
    await this.d.balance.invalidate(input.userId);
    await this.d.publisher.publish(input.userId, { type: "balance" });
    return { tx };
  }
}
