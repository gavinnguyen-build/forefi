/**
 * Order state machine (docs/ARCHITECTURE.md). Rules it keeps:
 *  - idempotent on (user_id, idempotency_key);
 *  - every transition is written (orders + order_events) BEFORE its side effect;
 *  - a signed transaction is looked up on chain before it is ever (re)broadcast,
 *    and only the identical signed bytes are re-broadcast — a new signature is
 *    made only after the old blockhash has expired without the tx landing;
 *  - one order → one venue; fills update `positions`, which remembers the venue.
 */
import { type ApiErrorBody, type BuildResult, type FillStatus, formatUsd, SHARE_UNIT, type VenueAdapter, type VenueQuote } from "@forefi/shared-types";
import { type Adapters, crewOf, regionBlocked } from "./adapters.js";
import type { BalanceService } from "./balance.js";
import { type Chain, type Chains, chainForVenue, PreflightError } from "./chain.js";
import type { Timing } from "./config.js";
import type { DemoBook } from "./demo.js";
import { recordFillPrice } from "./crew-price.js";
import { crewLegs, crewOrderFailed, crewOrderFilled, liquidityOrderFilled, rebuildCrewCreate } from "./crew-core.js";
import {
  applyFillToPosition,
  claimOrder,
  claimWork,
  getActiveGrant,
  getMarket,
  getOrder,
  getOrderByKey,
  getPmAmmMarket,
  getPosition,
  getQuote,
  getUser,
  getWallet,
  insertOrder,
  type Leg,
  type MarketRow,
  marketRef,
  oneTapSpent24h,
  type OrderMeta,
  type OrderRow,
  type Pool,
  releaseOrder,
  reservedShares,
  StaleOrder,
  staleNeedsSignature,
  updateOrder,
  withTx,
} from "./db.js";
import { ApiError, invalid, notFound } from "./errors.js";
import { rowToWire } from "./json.js";
import { checkOneTapLimits, orderSizeProblem } from "./limits.js";
import { isMarketOpen, type QuoteService } from "./quote.js";
import type { Publisher } from "./realtime.js";
import { pmAmmFeeRecipients, spendRuleFor } from "./signer/fees.js";
import { AuthorityRefused, type AuthoritySigner } from "./signer/authority.js";
import type { SpendRule } from "./signer/guard.js";
import { type GuardedSigner, SignerRefused, type SignerSet, SignerUnavailable, SpendViolation } from "./signer/types.js";
import { blockhashOf, SignedTxMismatch, signatureOrNull, verifySigned } from "./tx.js";
import { classifyVenueError } from "./venue-errors.js";

export interface MachineDeps {
  pool: Pool;
  adapters: Adapters;
  signers: SignerSet;
  chains: Chains;
  balance: BalanceService;
  publisher: Publisher;
  quotes: QuoteService;
  pmAmmCluster: "devnet" | "mainnet";
  defaultPerTradeMicros: bigint;
  defaultPerDayMicros: bigint;
  timing: Timing;
  /** Forefi's pm-AMM market authority: co-signs crew-create legs after the user (docs/DECISIONS.md D1). */
  authority?: AuthoritySigner | null;
  /** Demo mode only (demo.ts). */
  demo?: DemoBook | null;
}

export interface CreateOrderInput {
  userId: string;
  quoteId: string;
  idempotencyKey: string;
  acceptPrice?: boolean;
  copiedFromUserId?: string | null;
}

type Step = { order: OrderRow; next: "continue" | "done" } | { order: OrderRow; next: "wait"; delayMs: number };

interface Ctx {
  wallet: string;
  adapter: VenueAdapter;
  chain: Chain;
  market: MarketRow;
}

type Built = { ok: true; legs: Leg[]; meta: OrderMeta } | { ok: false; error: ApiErrorBody; detail?: Record<string, unknown> };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function parseOrderError(error: string | null): ApiErrorBody | null {
  if (!error) return null;
  try {
    const v = JSON.parse(error) as ApiErrorBody;
    if (v && typeof v.code === "string") return v;
  } catch {
    /* plain text */
  }
  return { code: "unavailable", message: error };
}

/** Order row on the wire: DB columns in camelCase, money as strings, `toSign[]` when a device signature is needed. */
export function serializeOrder(o: OrderRow): Record<string, unknown> {
  const out = rowToWire(o as unknown as Record<string, unknown>, ["quote", "legs", "error", "locked_until"]);
  out.kind = o.quote.kind;
  out.legs = o.legs.map((l) => ({ step: l.step, label: l.label, signature: l.signature ?? null, venueOrderId: l.venue_order_id ?? null, confirmed: !!l.confirmed, at: l.at }));
  out.error = parseOrderError(o.error);
  if (o.state === "NEEDS_SIGNATURE") out.toSign = o.legs.filter((l) => !l.signedTx).map((l) => ({ base64: l.tx, label: l.label }));
  return out;
}

function toLegs(step: string, built: BuildResult): Leg[] {
  const at = new Date().toISOString();
  return built.txs.map((t) => ({ step, label: t.label, tx: t.base64, submitVia: t.submitVia ?? "rpc", venue_order_id: built.venueOrderId, at }));
}

const anyLanded = (o: OrderRow) => o.legs.some((l) => l.landed);

/**
 * What one transaction of this order may take from the user (signer/guard.ts), with the
 * venue's known fee band (signer/fees.ts). Buy / crew create / add liquidity: at most the
 * dollars the user accepted. Sell: no dollars beyond the venue's documented fee, and at most
 * the order's shares of one position token. Applied to every transaction of the order.
 * `feeRecipients`: the only wallets the venue's fee band may pay (pm-AMM: `pmAmmFeeRecipients`).
 */
export function spendRule(o: Pick<OrderRow, "side" | "usd_micros" | "shares_est" | "quote" | "venue_id">, feeRecipients: readonly string[] = []): SpendRule {
  if (o.quote.kind !== "trade") return spendRuleFor(o.venue_id, o.quote.kind, { spendMicros: o.usd_micros });
  return o.side === "buy"
    ? spendRuleFor(o.venue_id, "buy", { spendMicros: o.usd_micros, feeRecipients })
    : spendRuleFor(o.venue_id, "sell", { spendMicros: 0n, baseMicros: o.usd_micros, sharesOut: o.shares_est, feeRecipients });
}

export class OrderMachine {
  constructor(private readonly d: MachineDeps) {}

  // ───────────── API entry points ─────────────

  /** POST /internal/orders */
  async create(input: CreateOrderInput): Promise<OrderRow> {
    const { pool, adapters } = this.d;
    const existing = await getOrderByKey(pool, input.userId, input.idempotencyKey);
    if (existing) return existing;

    const quote = await getQuote(pool, input.quoteId);
    if (!quote || quote.user_id !== input.userId) throw notFound("Quote");
    if (quote.expires_at.getTime() <= Date.now()) throw new ApiError("quote_expired", "That price expired");
    // Demo mode: a demo quote is filled in the DB (demo.ts) — no transaction, no signer, no venue.
    if (quote.payload.demo === true) {
      if (!this.d.demo) throw new ApiError("unavailable", "This market can't be traded right now");
      const row = await this.d.demo.fill(quote, { idempotencyKey: input.idempotencyKey, copiedFromUserId: input.copiedFromUserId });
      await this.afterMoney(row);
      return row;
    }
    const [user, wallet, market, venueMarket] = await Promise.all([getUser(pool, input.userId), getWallet(pool, input.userId), getMarket(pool, quote.market_id), getMarket(pool, quote.payload.venueMarketDbId)]);
    if (!user) throw notFound("User");
    if (!wallet) throw invalid("No wallet yet");
    if (!market || !venueMarket || !isMarketOpen(market) || !isMarketOpen(venueMarket)) throw new ApiError("market_closed", "This market is closed");
    const adapter = adapters[quote.venue_id];
    if (!adapter) throw new ApiError("unavailable", "This market can't be traded right now");
    if (regionBlocked(adapter.regionPolicy(), user.region)) throw new ApiError("region_blocked", "Not open in your region");
    // Backstop for the market's size bounds (Jupiter: $5 min; Forecast: $5–$1,000). The app blocks first.
    if (quote.side === "buy") {
      const problem = orderSizeProblem(quote.usd_micros, venueMarket.meta) ?? orderSizeProblem(quote.usd_micros, market.meta);
      if (problem) throw invalid(problem);
    }

    const order = await withTx(pool, async (db) => {
      // One order at a time per user so two taps cannot both spend the same dollars.
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [input.userId]);
      const again = await getOrderByKey(db, input.userId, input.idempotencyKey);
      if (again) return again;
      if (quote.side === "buy") {
        const available = await this.d.balance.availableFor(input.userId, quote.venue_id, db);
        if (available < quote.usd_micros) {
          const need = quote.usd_micros - available;
          throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: quote.usd_micros.toString() });
        }
      } else {
        const [pos, reserved] = await Promise.all([getPosition(db, input.userId, quote.market_id, quote.outcome), reservedShares(db, input.userId, quote.market_id, quote.outcome)]);
        if (!pos || pos.shares - reserved < quote.shares) throw invalid("You don't have that many shares");
        if (pos.venue_id !== quote.venue_id) throw invalid("Ask for a new price");
      }
      const row = await insertOrder(db, {
        userId: input.userId,
        marketId: quote.market_id,
        quoteId: quote.id,
        idempotencyKey: input.idempotencyKey,
        outcome: quote.outcome,
        side: quote.side,
        usd: quote.usd_micros,
        sharesEst: quote.shares,
        venueId: quote.venue_id,
        meta: { kind: "trade", venueMarketDbId: quote.payload.venueMarketDbId, slippageBps: quote.payload.slippageBps, limit: quote.payload.limit, acceptPrice: !!input.acceptPrice },
        copiedFromUserId: input.copiedFromUserId ?? null,
      });
      return row ?? (await getOrderByKey(db, input.userId, input.idempotencyKey))!;
    });
    return this.kick(order);
  }

  /** POST /internal/orders/:id/signed — the device signed what we built. */
  async submitSigned(orderId: string, signed: string[], userId?: string): Promise<OrderRow> {
    const { pool } = this.d;
    const o = await getOrder(pool, orderId);
    // Someone else's order looks exactly like a missing one.
    if (!o || (userId !== undefined && o.user_id !== userId)) throw notFound("Order");
    if (o.state !== "NEEDS_SIGNATURE") return o; // already continued (retry of the same POST) or finished
    const wallet = await getWallet(pool, o.user_id);
    if (!wallet) throw invalid("No wallet yet");
    const pending = o.legs.filter((l) => !l.signedTx);
    if (signed.length !== pending.length) throw invalid(`Expected ${pending.length} signed transaction(s)`);
    const now = new Date().toISOString();
    let n = 0;
    const legs = o.legs.map((l) => {
      if (l.signedTx) return l;
      const s = signed[n++]!;
      try {
        // Only the exact transaction the executor built is accepted.
        verifySigned(l.tx, s, wallet.address, l.submitVia === "venue" || !!l.cosigner);
      } catch (err) {
        throw invalid(err instanceof SignedTxMismatch ? err.message : "Signed transaction is not valid");
      }
      let full: string;
      try {
        full = this.cosign(l, s, wallet.address);
      } catch (err) {
        if (err instanceof AuthorityRefused || err instanceof SignedTxMismatch) throw invalid("Signed transaction is not valid");
        throw err;
      }
      return { ...l, signedTx: full, signature: signatureOrNull(full) ?? undefined, signedAt: now };
    });
    let row: OrderRow;
    try {
      row = await updateOrder(pool, o, { state: "PLACING", legs, meta: { ...o.quote, signedBy: "device" } }, { step: "signed_on_device", signatures: legs.map((l) => l.signature) });
    } catch (err) {
      if (err instanceof StaleOrder) return (await getOrder(pool, orderId))!;
      throw err;
    }
    await this.publishOrder(row);
    return this.kick(row);
  }

  async get(orderId: string, userId?: string): Promise<OrderRow> {
    const o = await getOrder(this.d.pool, orderId);
    if (!o || (userId !== undefined && o.user_id !== userId)) throw notFound("Order");
    return o;
  }

  /** Runs the first steps inline so the HTTP answer already shows progress (or `toSign`). */
  async kick(order: OrderRow): Promise<OrderRow> {
    const run = this.advance(order.id).catch((err) => {
      console.error(`[executor] order ${order.id}:`, errText(err));
      return null;
    });
    await Promise.race([run, sleep(this.d.timing.inlineAdvanceMs)]);
    return (await getOrder(this.d.pool, order.id)) ?? order;
  }

  // ───────────── worker ─────────────

  /** Claims and advances one order as far as it can go right now. */
  async advance(orderId: string): Promise<OrderRow | null> {
    const claimed = await claimOrder(this.d.pool, orderId, this.d.timing.lockMs);
    if (!claimed) return getOrder(this.d.pool, orderId);
    return this.run(claimed);
  }

  /** One worker pass: claim with FOR UPDATE SKIP LOCKED, advance each. */
  async tick(limit = 8): Promise<number> {
    await this.expireUnsigned();
    const rows = await claimWork(this.d.pool, limit, this.d.timing.lockMs);
    await Promise.all(rows.map((r) => this.run(r)));
    return rows.length;
  }

  private async expireUnsigned(): Promise<void> {
    for (const o of await staleNeedsSignature(this.d.pool, this.d.timing.needsSignatureTtlMs)) {
      try {
        const row = await updateOrder(this.d.pool, o, { state: "FAILED", error: JSON.stringify({ code: "quote_expired", message: "Not confirmed in time" } satisfies ApiErrorBody) }, { reason: "signature_timeout" });
        await this.afterFailure(row);
      } catch (err) {
        if (!(err instanceof StaleOrder)) console.error(`[executor] expire ${o.id}:`, errText(err));
      }
    }
  }

  private async run(claimed: OrderRow): Promise<OrderRow | null> {
    const { pool } = this.d;
    let cur = claimed;
    try {
      let delay: number | null = 0;
      for (let i = 0; i < 40; i++) {
        const r = await this.step(cur);
        cur = r.order;
        if (r.next === "continue") continue;
        delay = r.next === "wait" ? r.delayMs : null;
        break;
      }
      await releaseOrder(pool, cur.id, delay);
    } catch (err) {
      if (err instanceof StaleOrder) return getOrder(pool, cur.id);
      console.error(`[executor] order ${cur.id} (${cur.state}):`, errText(err));
      await this.onError(cur, err).catch((e) => console.error(`[executor] order ${cur.id} error handling:`, errText(e)));
    }
    return getOrder(pool, cur.id);
  }

  /** Unexpected error: back off and retry; give up after maxAttempts. */
  private async onError(o: OrderRow, err: unknown): Promise<void> {
    const { pool, timing } = this.d;
    const fresh = (await getOrder(pool, o.id)) ?? o;
    const attempts = fresh.attempts + 1;
    if (attempts >= timing.maxAttempts && (fresh.state === "ACCEPTED" || fresh.state === "PLACING" || fresh.state === "PARTIAL")) {
      if (fresh.state === "PARTIAL") {
        const row = await updateOrder(pool, fresh, { state: "RECONCILED", attempts }, { reason: "gave_up", error: errText(err) });
        await this.afterMoney(row);
      } else {
        await this.fail(fresh, { code: "unavailable", message: "Couldn't place this order. Try again." }, { error: errText(err), attempts });
      }
      await releaseOrder(pool, o.id, null);
      return;
    }
    await updateOrder(pool, fresh, { attempts }, { step: "error", error: errText(err) });
    await releaseOrder(pool, o.id, Math.min(timing.retryBackoffMs * 2 ** Math.min(attempts, 6), 60_000));
  }

  private step(o: OrderRow): Promise<Step> {
    switch (o.state) {
      case "ACCEPTED":
        return this.onAccepted(o);
      case "PLACING":
        return this.onPlacing(o);
      case "PARTIAL":
        return this.onPartial(o);
      case "FILLED":
        return this.onFilled(o);
      case "FAILED":
        return this.onFailed(o);
      case "REFUNDING":
        return this.onRefunding(o);
      default:
        return Promise.resolve({ order: o, next: "done" });
    }
  }

  private async ctx(o: OrderRow): Promise<Ctx | ApiErrorBody> {
    const { pool, adapters } = this.d;
    const [wallet, market] = await Promise.all([getWallet(pool, o.user_id), getMarket(pool, o.quote.venueMarketDbId)]);
    const adapter = adapters[o.venue_id];
    if (!wallet || !market || !adapter) return { code: "unavailable", message: "This market can't be traded right now" };
    return { wallet: wallet.address, adapter, market, chain: chainForVenue(this.d.chains, o.venue_id, this.d.pmAmmCluster) };
  }

  /**
   * Wallets a pm-AMM swap's fee may be paid to: the market's stored on-chain authority (indexer:
   * `markets.meta.authority`; creation: `pm_amm_markets.authority`), Forefi's authority and the
   * protocol DAO. Other venues pay no fee to an ordinary wallet.
   */
  private async feeRecipients(o: OrderRow, ctx: Ctx): Promise<string[]> {
    if (o.venue_id !== "pm_amm" || o.quote.kind !== "trade") return [];
    const pm = await getPmAmmMarket(this.d.pool, ctx.market.id);
    const indexed = typeof ctx.market.meta.authority === "string" ? ctx.market.meta.authority : null;
    return pmAmmFeeRecipients([indexed, pm?.authority], this.d.authority?.publicKey);
  }

  // ───────────── ACCEPTED: (re)quote, build, decide who signs ─────────────

  private async onAccepted(o: OrderRow): Promise<Step> {
    const ctx = await this.ctx(o);
    if ("code" in ctx) return this.fail(o, ctx);

    let legs = o.legs;
    let meta = o.quote;
    // crew_create arrives with its transaction already built (the rows depend on its addresses).
    const prebuilt = legs.length > 0 && legs.every((l) => !l.signedTx) && (await this.blockhashValid(ctx.chain, legs[0]!.tx));
    if (!prebuilt) {
      const b = await this.build(o, ctx);
      if (!b.ok) return this.fail(o, b.error, b.detail);
      legs = b.legs;
      meta = b.meta;
    }

    const who = await this.whoSigns(o);
    if (who.mode === "device") {
      const row = await updateOrder(this.d.pool, o, { state: "NEEDS_SIGNATURE", legs, meta: { ...meta, signedBy: "device", needsSignatureReason: who.reason } }, { reason: who.reason });
      await this.publishOrder(row);
      return { order: row, next: "done" };
    }
    const row = await updateOrder(this.d.pool, o, { state: "PLACING", legs, meta: { ...meta, signedBy: "session" } }, { step: "built", txs: legs.length });
    await this.publishOrder(row);
    return { order: row, next: "continue" };
  }

  private async blockhashValid(chain: Chain, txBase64: string): Promise<boolean> {
    return chain.isBlockhashValid(blockhashOf(txBase64));
  }

  /**
   * One-tap signer if there is one and the order is inside the limits; otherwise the device.
   * Asked when the order is accepted AND again right before every backend signature, so a
   * grant that was revoked, expired or lowered in between is honoured.
   */
  private async whoSigns(o: OrderRow): Promise<{ mode: "session"; signer: GuardedSigner } | { mode: "device"; reason: string }> {
    const picked = await this.d.signers.pick(o.user_id);
    if (!picked.signer) return { mode: "device", reason: picked.reason };
    if (o.side === "buy") {
      const grant = await getActiveGrant(this.d.pool, o.user_id);
      const limits = { perTradeMicros: grant?.per_trade_micros ?? this.d.defaultPerTradeMicros, perDayMicros: grant?.per_day_micros ?? this.d.defaultPerDayMicros };
      const spent = await oneTapSpent24h(this.d.pool, o.user_id, o.id);
      const check = checkOneTapLimits(o.usd_micros, spent, limits);
      if (!check.ok) return { mode: "device", reason: `limit_exceeded:${check.reason}` };
    }
    return { mode: "session", signer: picked.signer };
  }

  /** Fresh venue quote → price check → venue-built transaction(s). Nothing is sent here. */
  private async build(o: OrderRow, ctx: Ctx): Promise<Built> {
    const meta = o.quote;
    const generic: ApiErrorBody = { code: "unavailable", message: "Couldn't place this order. Try again." };
    try {
      if (meta.kind === "crew_create") {
        const authority = this.d.authority?.publicKey;
        const built = await rebuildCrewCreate(this.d.pool, this.d.adapters, o, ctx.wallet, authority);
        return { ok: true, legs: crewLegs(toLegs("create", built), authority), meta: { ...meta, built: { venueOrderId: built.venueOrderId, payload: built.payload } } };
      }
      if (meta.kind === "liquidity") {
        const crew = crewOf(this.d.adapters);
        if (!crew) return { ok: false, error: generic };
        const built = await crew.crew.buildAddLiquidity(marketRef(ctx.market), o.usd_micros, ctx.wallet);
        return { ok: true, legs: toLegs("liquidity", built), meta: { ...meta, built: { venueOrderId: built.venueOrderId, payload: built.payload } } };
      }

      if (!isMarketOpen(ctx.market)) return { ok: false, error: { code: "market_closed", message: "This market is closed" } };
      const fresh: VenueQuote = await ctx.adapter.quote({
        market: marketRef(ctx.market),
        outcome: o.outcome,
        side: o.side,
        usd: o.side === "buy" ? o.usd_micros : undefined,
        shares: o.side === "sell" ? o.shares_est : undefined,
        slippageBps: meta.slippageBps,
        wallet: ctx.wallet,
      });
      // Price moved past what the user accepted? Offer the new price instead of sending.
      const got = o.side === "buy" ? fresh.shares : fresh.usd;
      if (!meta.acceptPrice && meta.limit !== undefined && got < meta.limit) {
        return { ok: false, error: await this.priceMoved(o, fresh), detail: { limit: meta.limit.toString(), got: got.toString() } };
      }
      const built = o.side === "buy" ? await ctx.adapter.buildBuy(fresh, ctx.wallet) : await ctx.adapter.buildSell(fresh, ctx.wallet);
      if (built.txs.length === 0) return { ok: false, error: generic, detail: { error: "venue returned no transaction" } };
      // A demo venue's mock envelope (WORLD_MODE=mock) is not a transaction: it is never signed or sent.
      // Demo markets are filled by the demo book before reaching here; anything else is refused.
      if (built.txs.some((t) => t.submitVia === "simulated")) return { ok: false, error: generic, detail: { error: "simulated venue transaction refused" } };
      return { ok: true, legs: toLegs(o.side, built), meta: { ...meta, built: { venueOrderId: built.venueOrderId, payload: built.payload } } };
    } catch (err) {
      const detail = { error: errText(err) };
      const f = classifyVenueError(err);
      if (f.kind === "error") return { ok: false, error: f.body, detail };
      if (f.kind === "insufficient_funds") {
        // The venue checks the wallet when it builds; our own check passed, so say what we know.
        const available = await this.d.balance.availableFor(o.user_id, o.venue_id).catch(() => null);
        const body: ApiErrorBody = { code: "insufficient_balance", message: "Not enough balance for this order", bet: o.usd_micros.toString() };
        if (available !== null) {
          body.balance = available.toString();
          if (available < o.usd_micros) {
            body.need = (o.usd_micros - available).toString();
            body.message = `Need $${formatUsd(o.usd_micros - available)} more`;
          }
        }
        return { ok: false, error: body, detail };
      }
      // The venue itself refused to build below the accepted price: offer the new one.
      try {
        const fresh = await ctx.adapter.quote({ market: marketRef(ctx.market), outcome: o.outcome, side: o.side, usd: o.side === "buy" ? o.usd_micros : undefined, shares: o.side === "sell" ? o.shares_est : undefined, slippageBps: meta.slippageBps, wallet: ctx.wallet });
        return { ok: false, error: await this.priceMoved(o, fresh), detail };
      } catch (again) {
        return { ok: false, error: { code: "price_moved", message: "Price moved. Check the new price.", oldShares: o.shares_est.toString() }, detail: { ...detail, requote: errText(again) } };
      }
    }
  }

  private async priceMoved(o: OrderRow, fresh: VenueQuote): Promise<ApiErrorBody> {
    const q = await this.d.quotes.persist(o.user_id, o.market_id, o.quote.venueMarketDbId, fresh, o.quote.slippageBps, [{ venue: fresh.venue, requoteOf: o.id }]);
    const cents = (fresh.avgPrice + 5_000n) / 10_000n;
    return { code: "price_moved", message: `Price moved to ${cents}¢`, newQuoteId: q.id, newPrice: fresh.avgPrice.toString(), newShares: fresh.shares.toString(), oldShares: o.shares_est.toString() };
  }

  // ───────────── PLACING: sign → record → send → confirm → fill ─────────────

  private async onPlacing(o: OrderRow): Promise<Step> {
    const { pool, timing } = this.d;
    const ctx = await this.ctx(o);
    if ("code" in ctx) {
      if (anyLanded(o) || o.legs.some((l) => l.signedTx)) throw new Error(ctx.message); // keep retrying: something may be in flight
      return this.fail(o, ctx);
    }
    const idx = o.legs.findIndex((l) => !l.confirmed);
    if (idx === -1) return this.pollFill(o, ctx);
    const leg = o.legs[idx]!;
    const setLeg = (patch: Partial<Leg>): Leg[] => o.legs.map((l, i) => (i === idx ? { ...l, ...patch } : l));

    // 1. Not signed yet → one-tap signer (the allowlist check lives inside the signer).
    if (!leg.signedTx) {
      if (!(await this.blockhashValid(ctx.chain, leg.tx))) return this.rebuild(o, ctx, idx, "unsigned transaction expired");
      const picked = o.quote.signedBy === "device" ? ({ mode: "device", reason: "waiting for the device" } as const) : await this.whoSigns(o);
      if (picked.mode === "device") return this.toDevice(o, picked.reason);
      let signed: string;
      try {
        // Venue-built transactions are signed as given — never altered (they may be pre-co-signed).
        signed = await picked.signer.sign({ userId: o.user_id, wallet: ctx.wallet, txBase64: leg.tx, allowlist: ctx.adapter.programIds, chain: ctx.chain, rule: spendRule(o, await this.feeRecipients(o, ctx)) });
        // A venue that lands the tx itself may add the last signature at submission → partial is fine there.
        verifySigned(leg.tx, signed, ctx.wallet, leg.submitVia === "venue" || !!leg.cosigner);
        signed = this.cosign(leg, signed, ctx.wallet);
      } catch (err) {
        if (err instanceof AuthorityRefused) return this.fail(o, { code: "unavailable", message: "Couldn't place this order. Try again." }, { reason: err.message });
        // The simulation shows this transaction taking more than the order allows: it is not offered to the device either.
        if (err instanceof SpendViolation) return this.fail(o, { code: "unavailable", message: "Couldn't place this order. Try again." }, { reason: err.message });
        if (err instanceof SignerRefused || err instanceof SignerUnavailable || err instanceof SignedTxMismatch) return this.toDevice(o, err.message);
        throw err;
      }
      const signature = signatureOrNull(signed) ?? undefined;
      // The signed bytes (and the signature, when the user is the fee payer) are in the DB before anything is broadcast.
      const row = await updateOrder(pool, o, { legs: setLeg({ signedTx: signed, signature, signedAt: new Date().toISOString() }) }, { step: "signed", signature, signer: picked.signer.name });
      return { order: row, next: "continue" };
    }

    // 2. Signed: look it up on chain first — never send blindly.
    // (signature is unknown only when a venue co-signs as fee payer at submission.)
    const signature = leg.signature ?? signatureOrNull(leg.signedTx) ?? undefined;
    if (signature) {
      const status = await ctx.chain.getSignatureStatus(signature);
      if (status.state === "confirmed") {
        const row = await updateOrder(pool, o, { legs: setLeg({ signature, confirmed: true, landed: true }), meta: { ...o.quote, landedAt: Date.now() } }, { step: "confirmed", signature });
        return { order: row, next: "continue" };
      }
      if (status.state === "failed") {
        // The transaction reverted on chain: nothing but the network fee left the wallet.
        return this.fail(o, { code: "unavailable", message: "This order didn't go through. Nothing was spent." }, { signature, chainError: status.error });
      }
      if (status.state === "pending") return { order: o, next: "wait", delayMs: timing.pollMs };
    }

    // not found (or not yet identifiable)
    if (!(await this.blockhashValid(ctx.chain, leg.signedTx))) {
      if (signature) {
        const again = await ctx.chain.getSignatureStatus(signature);
        if (again.state !== "not_found") return { order: o, next: "continue" };
        return this.rebuild(o, ctx, idx, "signed transaction expired without landing");
      }
      if (!leg.sentAt) return this.rebuild(o, ctx, idx, "signed transaction expired before it was sent");
      // Sent, but the venue never told us its signature: we cannot prove it did not land.
      // Treat it as landed so the order goes through the refund check instead of being re-sent.
      const row = await updateOrder(pool, o, { legs: setLeg({ landed: true }) }, { step: "outcome_unknown" });
      return this.fail(row, { code: "unavailable", message: "This order didn't fill. Your money is on its way back." }, { reason: "submitted without a signature and expired" });
    }
    const lastSend = leg.sentAt ? Date.parse(leg.sentAt) : 0;
    if (leg.sentAt && Date.now() - lastSend < timing.resendMs) return { order: o, next: "wait", delayMs: timing.pollMs };

    // 3. Record the send, then broadcast the identical signed bytes.
    let row = await updateOrder(pool, o, { legs: setLeg({ sentAt: new Date().toISOString(), sends: (leg.sends ?? 0) + 1 }) }, { step: "sending", signature, attempt: (leg.sends ?? 0) + 1 });
    try {
      if (leg.submitVia === "venue" && ctx.adapter.submit) {
        const res = await ctx.adapter.submit(leg.signedTx, this.builtOf(row));
        const newOrderId = res.venueOrderId && res.venueOrderId !== row.quote.built?.venueOrderId ? res.venueOrderId : undefined;
        const newSig = !signature && res.signature ? res.signature : undefined;
        if (newOrderId || newSig) {
          row = await updateOrder(
            pool,
            row,
            {
              legs: newSig ? row.legs.map((l, i) => (i === idx ? { ...l, signature: newSig } : l)) : undefined,
              meta: newOrderId ? { ...row.quote, built: { ...row.quote.built, venueOrderId: newOrderId } } : undefined,
            },
            { step: "submitted", signature: newSig ?? signature, venueOrderId: newOrderId },
          );
        }
      } else {
        await ctx.chain.sendRaw(leg.signedTx);
      }
    } catch (err) {
      if (err instanceof PreflightError) {
        return this.fail(row, { code: "unavailable", message: "This order didn't go through. Nothing was spent." }, { signature, error: err.message, logs: err.logs?.slice(-6) });
      }
      throw err; // unknown outcome → retry path looks the signature up again
    }
    return { order: row, next: "wait", delayMs: timing.pollMs };
  }

  /**
   * Adds the second signature a leg needs (Forefi's pm-AMM market authority) — only to bytes
   * the user has already validly signed, and only after the authority's own allowlist check.
   */
  private cosign(leg: Leg, userSigned: string, wallet: string): string {
    if (!leg.cosigner) return userSigned;
    if (!this.d.authority) throw new AuthorityRefused("market authority is not configured");
    const full = this.d.authority.sign(userSigned, "create");
    verifySigned(leg.tx, full, wallet, leg.submitVia === "venue");
    return full;
  }

  private builtOf(o: OrderRow): BuildResult {
    return { txs: o.legs.map((l) => ({ base64: l.tx, label: l.label, submitVia: l.submitVia })), venueOrderId: o.quote.built?.venueOrderId, payload: o.quote.built?.payload };
  }

  private async toDevice(o: OrderRow, reason: string): Promise<Step> {
    const legs = o.legs.map((l) => (l.confirmed ? l : { ...l, signedTx: undefined, signature: undefined, signedAt: undefined, sentAt: undefined }));
    const row = await updateOrder(this.d.pool, o, { state: "NEEDS_SIGNATURE", legs, meta: { ...o.quote, signedBy: "device", needsSignatureReason: reason } }, { reason });
    await this.publishOrder(row);
    return { order: row, next: "done" };
  }

  /** The built transaction can no longer land (blockhash expired): build a fresh one. */
  private async rebuild(o: OrderRow, ctx: Ctx, idx: number, reason: string): Promise<Step> {
    const rebuilds = (o.quote.rebuilds ?? 0) + 1;
    if (idx > 0 || rebuilds > 3) {
      return this.fail(o, { code: "unavailable", message: "Couldn't place this order. Try again." }, { reason, rebuilds });
    }
    const b = await this.build(o, ctx);
    if (!b.ok) return this.fail(o, b.error, { ...b.detail, reason });
    const meta: OrderMeta = { ...b.meta, rebuilds };
    if (o.quote.signedBy === "device") {
      const row = await updateOrder(this.d.pool, o, { state: "NEEDS_SIGNATURE", legs: b.legs, meta }, { reason, rebuilt: true });
      await this.publishOrder(row);
      return { order: row, next: "done" };
    }
    const row = await updateOrder(this.d.pool, o, { legs: b.legs, meta }, { step: "rebuilt", reason });
    return { order: row, next: "continue" };
  }

  /** Every transaction is on chain; ask the venue whether the order filled. */
  private async pollFill(o: OrderRow, ctx: Ctx): Promise<Step> {
    const { pool, timing } = this.d;
    const signature = o.legs[o.legs.length - 1]?.signature;
    if (o.quote.kind !== "trade") {
      const row = await withTx(pool, async (db) => {
        if (o.quote.kind === "crew_create") await crewOrderFilled(db, o, signature);
        else await liquidityOrderFilled(db, o);
        return updateOrder(db, o, { state: "FILLED", usdFilled: o.usd_micros }, { signature });
      });
      await this.afterMoney(row);
      return { order: row, next: "continue" };
    }

    const fill = await ctx.adapter.getFill(this.builtOf(o), signature, ctx.wallet);
    if (fill.state === "filled") return { order: await this.applyFill(o, fill, "FILLED"), next: "continue" };
    if (fill.state === "partial") {
      const row = await this.applyFill(o, fill, "PARTIAL", { partialSince: Date.now() });
      return { order: row, next: "wait", delayMs: timing.fillPollMs };
    }
    const landedAt = o.quote.landedAt ?? Date.now();
    if (fill.state === "failed" || Date.now() - landedAt > timing.fillTimeoutMs) {
      return this.fail(o, { code: "unavailable", message: "This order didn't fill. Your money is on its way back." }, { venueError: fill.error ?? (fill.state === "pending" ? "fill timed out" : undefined), signature });
    }
    return { order: o, next: "wait", delayMs: timing.fillPollMs };
  }

  /** Books the newly filled part (delta) into `positions` and the order, atomically. */
  private async applyFill(o: OrderRow, fill: FillStatus, to: "FILLED" | "PARTIAL" | "RECONCILED", metaPatch: Partial<OrderMeta> = {}): Promise<OrderRow> {
    const shares = fill.sharesFilled > o.shares_filled ? fill.sharesFilled : o.shares_filled;
    const usd = fill.usdFilled > o.usd_filled_micros ? fill.usdFilled : o.usd_filled_micros;
    const dShares = shares - o.shares_filled;
    const dUsd = usd - o.usd_filled_micros;
    const row = await withTx(this.d.pool, async (db) => {
      if (dShares > 0n) {
        await applyFillToPosition(db, { userId: o.user_id, marketId: o.market_id, outcome: o.outcome, venueId: o.venue_id, side: o.side, shares: dShares, usd: dUsd });
      }
      return updateOrder(
        db,
        o,
        { state: to, sharesFilled: shares, usdFilled: usd, avgPrice: shares > 0n ? (usd * SHARE_UNIT) / shares : null, meta: { ...o.quote, ...metaPatch } },
        { fill: fill.state, sharesFilled: shares.toString(), usdFilled: usd.toString(), signature: fill.signature },
      );
    });
    await this.afterMoney(row);
    if (o.venue_id === "pm_amm" && o.quote.kind === "trade" && dShares > 0n) await this.recordCrewPrice(o);
    return row;
  }

  /** pm-AMM trade filled: store the pool's new price as a chart point now (crew-price.ts). Never fails the order. */
  private async recordCrewPrice(o: OrderRow): Promise<void> {
    try {
      const market = await getMarket(this.d.pool, o.quote.venueMarketDbId);
      const adapter = this.d.adapters.pm_amm;
      if (market && adapter) await recordFillPrice(this.d.pool, adapter, market);
    } catch (err) {
      console.warn(`[executor] crew price point ${o.market_id}:`, err instanceof Error ? err.message : err);
    }
  }

  // ───────────── PARTIAL / FILLED ─────────────

  private async onPartial(o: OrderRow): Promise<Step> {
    const { timing } = this.d;
    const ctx = await this.ctx(o);
    if ("code" in ctx) throw new Error(ctx.message);
    const fill = await ctx.adapter.getFill(this.builtOf(o), o.legs[o.legs.length - 1]?.signature, ctx.wallet);
    if (fill.state === "filled") return { order: await this.applyFill(o, fill, "FILLED"), next: "continue" };
    const since = o.quote.partialSince ?? Date.now();
    const over = fill.state === "failed" || Date.now() - since > timing.partialGraceMs;
    if (over) {
      // Keep what filled; the unfilled part goes back to the balance.
      const row = await this.applyFill(o, fill.state === "partial" ? fill : { ...fill, sharesFilled: o.shares_filled, usdFilled: o.usd_filled_micros }, "RECONCILED");
      return { order: row, next: "done" };
    }
    if (fill.state === "partial" && fill.sharesFilled > o.shares_filled) {
      return { order: await this.applyFill(o, fill, "PARTIAL"), next: "wait", delayMs: timing.fillPollMs };
    }
    return { order: o, next: "wait", delayMs: timing.fillPollMs };
  }

  private async onFilled(o: OrderRow): Promise<Step> {
    const row = await updateOrder(this.d.pool, o, { state: "RECONCILED" }, {});
    await this.afterMoney(row);
    return { order: row, next: "done" };
  }

  // ───────────── FAILED → REFUNDING → REFUNDED ─────────────

  private async fail(o: OrderRow, error: ApiErrorBody, detail: Record<string, unknown> = {}): Promise<Step> {
    const row = await withTx(this.d.pool, async (db) => {
      if (o.quote.kind === "crew_create") await crewOrderFailed(db, o);
      return updateOrder(db, o, { state: "FAILED", error: JSON.stringify(error) }, { ...detail, code: error.code, landed: anyLanded(o) });
    });
    await this.afterFailure(row);
    // Funds left the wallet → the worker walks FAILED → REFUNDING → REFUNDED.
    return { order: row, next: anyLanded(row) ? "continue" : "done" };
  }

  private async onFailed(o: OrderRow): Promise<Step> {
    if (!anyLanded(o)) return { order: o, next: "done" };
    const row = await updateOrder(this.d.pool, o, { state: "REFUNDING" }, {});
    await this.publishOrder(row);
    return { order: row, next: "continue" };
  }

  /**
   * The venue returns an unfilled order's funds itself (escrow close); the
   * executor has no cancel call in VenueAdapter. Here we make sure nothing
   * filled late, then mark the order refunded and refresh the balance.
   */
  private async onRefunding(o: OrderRow): Promise<Step> {
    if (o.quote.kind === "trade") {
      const ctx = await this.ctx(o);
      if (!("code" in ctx)) {
        const fill = await ctx.adapter.getFill(this.builtOf(o), o.legs[o.legs.length - 1]?.signature, ctx.wallet).catch(() => null);
        if (fill && (fill.state === "filled" || fill.state === "partial") && fill.sharesFilled > o.shares_filled) {
          return { order: await this.applyFill(o, fill, "RECONCILED"), next: "done" };
        }
      }
    }
    const row = await updateOrder(this.d.pool, o, { state: "REFUNDED" }, {});
    await this.afterMoney(row);
    return { order: row, next: "done" };
  }

  // ───────────── realtime ─────────────

  private async publishOrder(o: OrderRow): Promise<void> {
    await this.d.publisher.publish(o.user_id, { type: "order", order: serializeOrder(o) });
  }

  private async afterMoney(o: OrderRow): Promise<void> {
    await this.d.balance.invalidate(o.user_id);
    await this.publishOrder(o);
    await this.d.publisher.publish(o.user_id, { type: "balance" });
  }

  private async afterFailure(o: OrderRow): Promise<void> {
    await this.publishOrder(o);
    await this.d.publisher.publish(o.user_id, { type: "balance" }); // the reservation is gone
  }
}

/** Background loop. `stop()` waits for the pass in flight. */
export function startWorker(machine: OrderMachine, tickMs: number, extra: (() => Promise<void>)[] = []): { stop(): Promise<void>; lastLoopAt(): Date | null } {
  let running = true;
  let last: Date | null = null;
  const loop = (async () => {
    while (running) {
      try {
        const n = await machine.tick();
        for (const fn of extra) await fn();
        last = new Date();
        if (n === 0) await sleep(tickMs);
        else await sleep(Math.min(tickMs, 100));
      } catch (err) {
        console.error("[executor] worker:", errText(err));
        await sleep(tickMs * 4);
      }
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
    },
    /** End of the last complete worker pass (health endpoint). */
    lastLoopAt: () => last,
  };
}
