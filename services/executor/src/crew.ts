/** Crew markets on pm-AMM (SPEC §11, §19.6–8): create, resolve, add liquidity. */
import { type CreateMarketReq, formatUsd, type LiquidityQuote, type Outcome } from "@forefi/shared-types";
import { type Adapters, crewOf } from "./adapters.js";
import type { BalanceService } from "./balance.js";
import { type Chains, chainForVenue } from "./chain.js";
import { buildCrew } from "./crew-core.js";
import { type CrewParams, getMarket, getOrderByKey, getPmAmmMarket, getUser, getWallet, insertOrder, marketRef, type OrderRow, type Pool, withTx } from "./db.js";
import type { DirectExec } from "./direct.js";
import { ApiError, invalid, notFound } from "./errors.js";
import { parseMicros } from "./json.js";
import type { OrderMachine } from "./orders.js";
import { NO_SPEND } from "./signer/guard.js";
import { isMarketOpen } from "./quote.js";

export interface CrewDeps {
  pool: Pool;
  adapters: Adapters;
  balance: BalanceService;
  machine: OrderMachine;
  direct: DirectExec;
  chains: Chains;
  pmAmmCluster: "devnet" | "mainnet";
}

/** The on-chain name is at most 64 bytes; cut on a character boundary. */
export function onchainName(question: string): string {
  let out = "";
  for (const ch of question.trim()) {
    if (Buffer.byteLength(out + ch, "utf8") > 64) break;
    out += ch;
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CrewService {
  private readonly resolving = new Map<string, Promise<{ tx: string }>>();
  constructor(private readonly d: CrewDeps) {}

  private crew() {
    const c = crewOf(this.d.adapters);
    if (!c) throw new ApiError("unavailable", "Opening markets is not available right now");
    return c;
  }

  private async created(order: OrderRow): Promise<{ eventId: string; marketIds: string[]; order: OrderRow }> {
    const m = await getMarket(this.d.pool, order.market_id);
    return { eventId: m?.event_id ?? "", marketIds: order.quote.crew?.marketIds ?? [order.market_id], order };
  }

  /** POST /internal/crew/markets */
  async createMarkets(input: { userId: string; req: CreateMarketReq; idempotencyKey: string }): Promise<{ eventId: string; marketIds: string[]; order: OrderRow }> {
    const { pool } = this.d;
    const { userId, req, idempotencyKey } = input;
    const existing = await getOrderByKey(pool, userId, idempotencyKey);
    if (existing) return this.created(existing);

    const question = typeof req?.question === "string" ? req.question.trim() : "";
    if (question.length < 3) throw invalid("Write a question first");
    const answers = req.answers === "yes_no" ? null : req.answers;
    if (answers && (!Array.isArray(answers) || answers.length < 2 || answers.length > 32 || answers.some((a) => typeof a !== "string" || !a.trim()))) throw invalid("Give 2 to 32 answers");
    const odds = Number(req.startingOddsPct);
    if (!answers && (!Number.isInteger(odds) || odds < 1 || odds > 99)) throw invalid("Starting odds must be 1–99%");
    const stops = Date.parse(req.tradingStops);
    if (!Number.isFinite(stops) || stops <= Date.now() + 60_000) throw invalid("Trading must stop in the future");
    let seed: bigint;
    let bond: bigint;
    try {
      seed = parseMicros(req.seed, "seed");
      bond = parseMicros(req.bond ?? "0", "bond");
    } catch (err) {
      throw invalid((err as Error).message);
    }
    if (seed <= 0n) throw invalid("Add some starting money");
    const tagged = (req.tagged ?? []).filter((t) => UUID.test(t));

    const { crew, adapter } = this.crew();
    const [user, wallet] = await Promise.all([getUser(pool, userId), getWallet(pool, userId)]);
    if (!user) throw notFound("User");
    if (!wallet) throw invalid("No wallet yet");
    const available = await this.d.balance.availableFor(userId, "pm_amm");
    if (available < seed) {
      const need = seed - available;
      throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: seed.toString() });
    }

    const initialPriceBps = answers ? Math.floor(10_000 / answers.length) : odds * 100;
    const params = { name: onchainName(question), answers: answers ? answers.map((a) => a.trim()) : null, endTs: Math.floor(stops / 1000), initialPriceBps, seed };
    // Built first: the rows below carry the addresses the venue derived.
    let build;
    try {
      build = await buildCrew(crew, wallet.address, params);
    } catch (err) {
      console.error("[executor] crew build:", err instanceof Error ? err.message : err);
      throw new ApiError("unavailable", "Couldn't open this market. Try again.");
    }
    const source = req.settledBy?.kind === "source" ? req.settledBy.url : req.settledBy ? `${req.settledBy.symbol} ${req.settledBy.op} ${req.settledBy.value}` : null;
    const titles = params.answers ?? [question];
    const perMarketSeed = seed / BigInt(titles.length);
    const yesPrice = BigInt(initialPriceBps) * 100n; // bps → micros per share

    const order = await withTx(pool, async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [userId]);
      const again = await getOrderByKey(db, userId, idempotencyKey);
      if (again) return again;
      const ev = await db.query<{ id: string }>(
        `insert into events (venue_id, venue_event_id, title, category, image_url, rules, resolution_source, close_time, status, is_multi, creator_user_id, meta)
         values ('pm_amm', $1, $2, $3, $4, $5, $6, $7, 'closed', $8, $9, $10::jsonb) returning id`,
        [build.eventAddress, question, req.category ?? "crew", req.coverUrl ?? null, req.yesIf ?? null, source, new Date(stops), !!answers, userId, JSON.stringify({ pending: true, crew: true, visibility: req.visibility ?? "everyone", resultBy: req.resultBy ?? null, cluster: adapter.cluster })],
      );
      const eventId = ev.rows[0]!.id;
      const marketIds: string[] = [];
      for (const [i, title] of titles.entries()) {
        const address = build.marketAddresses[i]!;
        const m = await db.query<{ id: string }>(
          `insert into markets (event_id, venue_id, venue_market_id, title, resolution_rules, resolution_source, close_time, status, yes_price_micros, no_price_micros, sort_order, meta)
           values ($1, 'pm_amm', $2, $3, $4, $5, $6, 'closed', $7, $8, $9, $10::jsonb) returning id`,
          [eventId, address, title, req.yesIf ?? null, source, new Date(stops), yesPrice.toString(), (1_000_000n - yesPrice).toString(), i, JSON.stringify({ pending: true, marketAddress: address, cluster: adapter.cluster, ...(answers ? { groupAddress: build.eventAddress } : {}) })],
        );
        const marketId = m.rows[0]!.id;
        marketIds.push(marketId);
        await db.query(
          `insert into pm_amm_markets (market_id, creator_id, onchain_address, seed_micros, initial_price_bps, resolution_mode, resolution_detail, bond_micros, invited)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::uuid[])`,
          [marketId, userId, address, perMarketSeed.toString(), initialPriceBps, req.settledBy?.kind === "price_feed" ? "oracle" : "source", JSON.stringify({ settledBy: req.settledBy ?? null, resultBy: req.resultBy ?? null, yesIf: req.yesIf ?? null }), bond.toString(), tagged],
        );
      }
      const crewParams: CrewParams = { ...params, marketIds };
      const row = await insertOrder(db, {
        userId,
        marketId: marketIds[0]!,
        quoteId: null,
        idempotencyKey,
        outcome: "yes",
        side: "buy",
        usd: seed,
        sharesEst: 0n,
        venueId: "pm_amm",
        meta: { kind: "crew_create", venueMarketDbId: marketIds[0]!, slippageBps: 0, crew: crewParams, built: { venueOrderId: build.built.venueOrderId, payload: build.built.payload } },
        legs: build.built.txs.map((t) => ({ step: "create", label: t.label, tx: t.base64, submitVia: t.submitVia ?? "rpc", venue_order_id: build.built.venueOrderId, at: new Date().toISOString() })),
      });
      return row!;
    });
    return this.created(await this.d.machine.kick(order));
  }

  /**
   * POST /internal/crew/markets/:marketId/resolve — keepers call this after the
   * off-chain dispute window. Only the creator (market authority) can sign it.
   */
  resolve(marketId: string, outcome: Outcome): Promise<{ tx: string }> {
    const running = this.resolving.get(marketId);
    if (running) return running;
    const p = this.doResolve(marketId, outcome).finally(() => this.resolving.delete(marketId));
    this.resolving.set(marketId, p);
    return p;
  }

  private async doResolve(marketId: string, outcome: Outcome): Promise<{ tx: string }> {
    const { pool } = this.d;
    const { crew, adapter } = this.crew();
    const [market, pm] = await Promise.all([getMarket(pool, marketId), getPmAmmMarket(pool, marketId)]);
    if (!market || !pm || market.venue_id !== "pm_amm") throw notFound("Market");
    if (pm.resolved_tx) return { tx: pm.resolved_tx };
    if (market.close_time && market.close_time.getTime() > Date.now()) throw new ApiError("invalid", "Trading hasn't stopped yet");
    const wallet = await getWallet(pool, pm.creator_id);
    if (!wallet) throw notFound("Wallet");
    const built = await crew.buildResolve(marketRef(market), outcome, wallet.address);
    const tx = await this.d.direct.run({
      userId: pm.creator_id,
      wallet: wallet.address,
      built,
      adapter,
      chain: chainForVenue(this.d.chains, "pm_amm", this.d.pmAmmCluster),
      rule: NO_SPEND("resolve"),
      action: "crew_resolve_sent",
      detail: { marketId, outcome },
    });
    await pool.query("update pm_amm_markets set outcome = $2, resolved_tx = $3 where market_id = $1", [marketId, outcome, tx]);
    return { tx };
  }

  /** GET /internal/crew/markets/:marketId/liquidity?usd= */
  async liquidityQuote(marketId: string, usd: bigint): Promise<LiquidityQuote> {
    const { crew } = this.crew();
    const market = await getMarket(this.d.pool, marketId);
    if (!market || market.venue_id !== "pm_amm") throw notFound("Market");
    const q = await crew.quoteLiquidity(marketRef(market), usd);
    return {
      pool: q.pool.toString(),
      poolAfter: q.poolAfter.toString(),
      feeSharePct: q.shareBps / 100,
      paidBackUntil: (market.close_time ?? new Date()).toISOString(),
    };
  }

  /** POST /internal/crew/markets/:marketId/liquidity */
  async addLiquidity(input: { userId: string; marketId: string; usd: bigint; idempotencyKey: string }): Promise<OrderRow> {
    const { pool } = this.d;
    const existing = await getOrderByKey(pool, input.userId, input.idempotencyKey);
    if (existing) return existing;
    this.crew();
    if (input.usd <= 0n) throw invalid("Enter an amount");
    const [market, wallet] = await Promise.all([getMarket(pool, input.marketId), getWallet(pool, input.userId)]);
    if (!market || market.venue_id !== "pm_amm") throw notFound("Market");
    if (!wallet) throw invalid("No wallet yet");
    if (!isMarketOpen(market)) throw new ApiError("market_closed", "This market is closed");
    const order = await withTx(pool, async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [input.userId]);
      const again = await getOrderByKey(db, input.userId, input.idempotencyKey);
      if (again) return again;
      const available = await this.d.balance.availableFor(input.userId, "pm_amm", db);
      if (available < input.usd) {
        const need = input.usd - available;
        throw new ApiError("insufficient_balance", `Need $${formatUsd(need)} more`, { need: need.toString(), balance: available.toString(), bet: input.usd.toString() });
      }
      const row = await insertOrder(db, {
        userId: input.userId,
        marketId: input.marketId,
        quoteId: null,
        idempotencyKey: input.idempotencyKey,
        outcome: "yes",
        side: "buy",
        usd: input.usd,
        sharesEst: 0n,
        venueId: "pm_amm",
        meta: { kind: "liquidity", venueMarketDbId: input.marketId, slippageBps: 0 },
      });
      return row!;
    });
    return this.d.machine.kick(order);
  }
}
