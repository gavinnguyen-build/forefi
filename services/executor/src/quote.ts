import { bps, type Outcome, type Side, type VenueAdapter, type VenueId, type VenueQuote } from "@forefi/shared-types";
import { type Adapters, regionBlocked } from "./adapters.js";
import type { DemoBook } from "./demo.js";
import { getMarket, getPosition, getUser, getVerifiedSiblings, getWallet, insertQuote, type MarketRow, marketRef, type Queryable, type QuoteRow } from "./db.js";
import { ApiError, invalid, notFound } from "./errors.js";
import { rowToWire } from "./json.js";
import { orderSizeProblem } from "./limits.js";
import { costBasisOf } from "./positions.js";
import type { PickCandidate, Picker } from "./router-client.js";
import { quoteErrorBody } from "./venue-errors.js";

export interface QuoteInput {
  userId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  /** buy: what the user spends, all-in */
  usd?: bigint;
  /** sell: what the user sells */
  shares?: bigint;
  slippageBps?: number;
}

export interface QuoteResult {
  row: QuoteRow;
  /** buy: paid if it wins ($1 per share) */
  payout: bigint;
  /** sell: proceeds − cost basis */
  profit?: bigint;
  etaSeconds: number;
  breakdown: { label: string; amount: bigint }[];
}

export interface QuoteDeps {
  db: Queryable;
  adapters: Adapters;
  picker: Picker;
  defaultSlippageBps: number;
  forefiFeeBps: number;
  quoteTimeoutMs: number;
  /** Demo mode only (demo.ts): demo markets are priced from the DB, never by a venue. */
  demo?: DemoBook | null;
}

/** Typical time until the shares show up, per venue (keeper-filled venues are slower). */
const ETA_SECONDS: Record<VenueId, number> = { jupiter: 15, world: 5, pm_amm: 3 };

/** True when the venue could not quote with the user's wallet and estimated its fee instead. */
function feeEstimated(row: QuoteRow): boolean {
  const vq = row.payload.venueQuote as { payload?: { feeEstimated?: unknown } } | undefined;
  return vq?.payload?.feeEstimated === true;
}

/**
 * Forefi's own builder fee inside the venue fee (VenueQuote.appFee, e.g. World `platformFeeScale`),
 * read back from the stored quote; 0 when the venue collects none for us.
 */
export function appFeeOf(row: Pick<QuoteRow, "payload" | "fee_micros">): bigint {
  const raw = (row.payload.venueQuote as { appFee?: unknown } | undefined)?.appFee;
  let v = 0n;
  if (typeof raw === "bigint") v = raw;
  else if (typeof raw === "string" && /^\d+$/.test(raw)) v = BigInt(raw);
  else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) v = BigInt(raw);
  return v > row.fee_micros ? row.fee_micros : v;
}

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((ok, fail) => {
    const t = setTimeout(() => fail(new Error("quote timed out")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        ok(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        fail(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Venue quotes say when they expire; accept seconds or milliseconds, clamp to 5–60 s. */
export function quoteExpiry(expiresAt: number, nowMs: number): Date {
  const ms = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  return new Date(Math.min(Math.max(ms, nowMs + 5_000), nowMs + 60_000));
}

export function isMarketOpen(m: Pick<MarketRow, "status" | "close_time">, nowMs = Date.now()): boolean {
  return m.status === "open" && (!m.close_time || m.close_time.getTime() > nowMs);
}

export class QuoteService {
  constructor(private readonly d: QuoteDeps) {}

  async quote(input: QuoteInput): Promise<QuoteResult> {
    const { db, adapters } = this.d;
    if (input.side === "buy" ? !input.usd || input.usd <= 0n : !input.shares || input.shares <= 0n) {
      throw invalid(input.side === "buy" ? "usd is required for a buy" : "shares is required for a sell");
    }
    const [user, wallet, market] = await Promise.all([getUser(db, input.userId), getWallet(db, input.userId), getMarket(db, input.marketId)]);
    if (!user) throw notFound("User");
    if (!market) throw notFound("Market");
    if (!isMarketOpen(market)) throw new ApiError("market_closed", "This market is closed");
    // The Buy sheet blocks outside the market's bounds first; this is the backstop (venues refuse too).
    if (input.side === "buy") {
      const problem = orderSizeProblem(input.usd!, market.meta);
      if (problem) throw invalid(problem);
    }

    // Demo mode: a market labelled demo (World mock, demo crew) never reaches a venue adapter.
    if (this.d.demo && (await this.d.demo.isDemoMarket(market.id))) {
      const held = await getPosition(db, input.userId, input.marketId, input.outcome);
      if (input.side === "sell" && (!held || held.shares < input.shares!)) throw invalid(held ? "You don't have that many shares" : "Nothing to sell");
      const row = await this.d.demo.quote({ userId: input.userId, market, outcome: input.outcome, side: input.side, usd: input.usd, shares: input.shares, slippageBps: input.slippageBps ?? this.d.defaultSlippageBps });
      return this.describe(row, held && held.shares > 0n ? { shares: held.shares, cost: held.cost_micros } : null);
    }

    // Demo mode, paper trade (demo.ts): the demo user on a real Polymarket / Forecast market. The venue is
    // asked for its real live quote WITHOUT a wallet (it estimates the fee); the order fills in the DB.
    const paper = !!this.d.demo && (await this.d.demo.isPaperTrade(input.userId, market));

    // A held position pins the venue: sells always go back to it, and adding to
    // it stays there too so a position never spans two venues.
    const position = await getPosition(db, input.userId, input.marketId, input.outcome);
    const held = position && position.shares > 0n ? position : null;
    if (input.side === "sell") {
      if (!held) throw invalid("Nothing to sell");
      if (input.shares! > held.shares) throw invalid("You don't have that many shares");
    }

    // Candidates: the market itself + verified-identical siblings (CLAUDE.md #7).
    const siblings = await getVerifiedSiblings(db, input.marketId);
    let regionRule: string | null = null;
    const candidates: { market: MarketRow; adapter: VenueAdapter }[] = [];
    for (const m of [market, ...siblings]) {
      if (held && m.venue_id !== held.venue_id) continue;
      if (!m.venue_enabled || !isMarketOpen(m)) continue;
      if (input.side === "buy" && orderSizeProblem(input.usd!, m.meta)) continue;
      const adapter = adapters[m.venue_id];
      if (!adapter) continue;
      if (candidates.some((c) => c.adapter.id === adapter.id)) continue;
      const rule = regionBlocked(adapter.regionPolicy(), user.region);
      if (rule) {
        regionRule = rule.reason;
        continue;
      }
      candidates.push({ market: m, adapter });
    }
    if (candidates.length === 0) {
      if (regionRule) throw new ApiError("region_blocked", "Not open in your region");
      throw new ApiError("unavailable", "This market can't be traded right now");
    }

    const slippageBps = input.slippageBps ?? this.d.defaultSlippageBps;
    const settled = await Promise.allSettled(
      candidates.map((c) =>
        timeout(
          c.adapter.quote({ market: marketRef(c.market), outcome: input.outcome, side: input.side, usd: input.side === "buy" ? input.usd : undefined, shares: input.side === "sell" ? input.shares : undefined, slippageBps, wallet: paper ? undefined : wallet?.address }),
          this.d.quoteTimeoutMs,
        ),
      ),
    );

    const good: { market: MarketRow; quote: VenueQuote }[] = [];
    const log: Record<string, unknown>[] = [];
    let passThrough: ApiError | null = null;
    for (const [i, s] of settled.entries()) {
      const c = candidates[i]!;
      if (s.status === "fulfilled" && s.value.shares > 0n && s.value.usd > 0n) {
        good.push({ market: c.market, quote: s.value });
        log.push({ venue: c.adapter.id, marketId: c.market.id, ok: true, usd: s.value.usd.toString(), shares: s.value.shares.toString(), avgPrice: s.value.avgPrice.toString(), fee: s.value.fee.toString() });
      } else {
        const err = s.status === "rejected" ? (s.reason as Error) : new Error("empty quote");
        const mapped = quoteErrorBody(err);
        if (err instanceof ApiError) passThrough = err;
        else if (mapped) passThrough = new ApiError(mapped.code, mapped.message);
        log.push({ venue: c.adapter.id, marketId: c.market.id, ok: false, error: err.message });
      }
    }
    if (good.length === 0) throw passThrough ?? new ApiError("unavailable", "No price available right now");

    const nowMs = Date.now();
    const pickInput: PickCandidate[] = good.map((g) => ({
      venue: g.quote.venue,
      usd: g.quote.usd,
      shares: g.quote.shares,
      fee: g.quote.fee,
      etaMs: ETA_SECONDS[g.quote.venue] * 1000,
      expiresAtMs: quoteExpiry(g.quote.expiresAt, nowMs).getTime(),
    }));
    const picked = await this.d.picker.pick(input.side, pickInput, slippageBps, held?.venue_id);
    const chosen = picked.index >= 0 ? good[picked.index] : undefined;
    if (!chosen) throw new ApiError("unavailable", "No price available right now");
    for (const l of log) if (l.venue === chosen.quote.venue && l.ok) Object.assign(l, { chosen: true, via: picked.via, reason: picked.reason });

    const row = await this.persist(input.userId, input.marketId, chosen.market.id, chosen.quote, slippageBps, log, paper);
    return this.describe(row, held ? { shares: held.shares, cost: held.cost_micros } : null);
  }

  /** Stores a venue quote as a `quotes` row (also used for the re-quote after a price move). */
  async persist(userId: string, marketId: string, venueMarketDbId: string, q: VenueQuote, slippageBps: number, candidates: unknown[], paper = false): Promise<QuoteRow> {
    return insertQuote(this.d.db, {
      userId,
      marketId,
      outcome: q.outcome,
      side: q.side,
      usd: q.usd,
      shares: q.shares,
      avgPrice: q.avgPrice,
      fee: q.fee,
      venueId: q.venue,
      candidates,
      payload: { venueMarketDbId, slippageBps, limit: q.limit, venueQuote: q as unknown as Record<string, unknown>, ...(paper ? { demo: true, paper: true } : {}) },
      expiresAt: quoteExpiry(q.expiresAt, Date.now()),
    });
  }

  describe(row: QuoteRow, position: { shares: bigint; cost: bigint } | null): QuoteResult {
    const res: QuoteResult = {
      row,
      payout: row.shares, // $1 per share, both 6 decimals
      etaSeconds: ETA_SECONDS[row.venue_id] ?? 10,
      // Plain words only — never a venue, chain or token name (CLAUDE.md #10).
      // The fee is already inside `usd`/`shares` (all-in). Without a wallet the venue estimates it.
      breakdown: [],
    };
    // A builder fee the venue collects for Forefi (World) is the Forefi line; the rest of the venue fee is the trading fee.
    const appFee = appFeeOf(row);
    res.breakdown = [
      { label: feeEstimated(row) ? "Trading fee (estimated)" : "Trading fee", amount: row.fee_micros - appFee },
      { label: "Forefi fee", amount: appFee > 0n ? appFee : bps(row.usd_micros, BigInt(this.d.forefiFeeBps)) },
    ];
    if (row.side === "sell" && position) res.profit = row.usd_micros - costBasisOf(position, row.shares);
    return res;
  }
}

/** Wire shape of POST /internal/quote: the quotes row (camelCase, without the opaque payload) + extras. */
export function quoteToWire(r: QuoteResult): Record<string, unknown> {
  return {
    ...rowToWire(r.row as unknown as Record<string, unknown>, ["payload"]),
    payout: r.payout.toString(),
    ...(r.profit !== undefined ? { profit: r.profit.toString() } : {}),
    etaSeconds: r.etaSeconds,
    breakdown: r.breakdown.map((b) => ({ label: b.label, amount: b.amount.toString() })),
    // Demo mode: a demo market or a paper trade (demo.ts) — the app shows its small "Demo" tag.
    demo: r.row.payload?.demo === true,
  };
}
