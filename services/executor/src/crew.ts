/** Crew markets on pm-AMM (SPEC §11, §19.6–8): create, resolve, add liquidity. */
import { type CreateMarketReq, formatUsd, type SettledBySourceLegacy, type LiquidityQuote, type Outcome } from "@forefi/shared-types";
import { type Adapters, crewOf } from "./adapters.js";
import type { BalanceService } from "./balance.js";
import { type Chains, chainForVenue } from "./chain.js";
import { buildCrew, crewLegs } from "./crew-core.js";
import { type CrewParams, getMarket, getOrderByKey, getPmAmmMarket, getUser, getWallet, insertOrder, marketRef, type OrderRow, type Pool, withTx } from "./db.js";
import type { DirectExec } from "./direct.js";
import { ApiError, invalid, notFound } from "./errors.js";
import { PreflightError } from "./chain.js";
import { parseMicros } from "./json.js";
import type { OrderMachine } from "./orders.js";
import { type AuthoritySigner, AuthorityRefused } from "./signer/authority.js";
import { NO_SPEND } from "./signer/guard.js";
import { signatureOrNull } from "./tx.js";
import { isMarketOpen } from "./quote.js";

export interface CrewDeps {
  pool: Pool;
  adapters: Adapters;
  balance: BalanceService;
  machine: OrderMachine;
  direct: DirectExec;
  chains: Chains;
  pmAmmCluster: "devnet" | "mainnet";
  /** Forefi's pm-AMM market authority (docs/DECISIONS.md D1). null = legacy: the creator is the authority. */
  authority?: AuthoritySigner | null;
}

/** What the keeper asks for: an outcome, or cancel (group → every leg NO; standalone → NO, as the rules say). */
export type SettleAction = Outcome | "cancel";

/** The on-chain name is at most 64 bytes; cut on a character boundary. */
type SettledByAny = CreateMarketReq["settledBy"] | SettledBySourceLegacy;

/** `resolution_source` text for the events/markets rows (docs/DECISIONS.md D6: every new market settles from data). */
export function settledBySource(sb: SettledByAny | undefined): string | null {
  if (!sb) return null;
  switch (sb.kind) {
    case "source":
      return sb.url;
    case "price_feed":
      return `Pyth ${sb.symbol} ${sb.op} ${sb.value}`;
    case "weather":
      return `Open-Meteo ${sb.place.name} ${sb.metric} ${sb.date}`;
    case "econ":
      return `FRED ${sb.seriesId} ${sb.period}`;
    case "sports":
      return `API-Sports ${sb.sport} ${sb.fixtureId}`;
  }
}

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
    try {
      seed = parseMicros(req.seed, "seed");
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
      build = await buildCrew(crew, wallet.address, params, this.d.authority?.publicKey);
    } catch (err) {
      console.error("[executor] crew build:", err instanceof Error ? err.message : err);
      throw new ApiError("unavailable", "Couldn't open this market. Try again.");
    }
    const source = settledBySource(req.settledBy as SettledByAny | undefined);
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
          [eventId, address, title, req.yesIf ?? null, source, new Date(stops), yesPrice.toString(), (1_000_000n - yesPrice).toString(), i, JSON.stringify({ pending: true, marketAddress: address, cluster: adapter.cluster, ...(adapter.collateral?.mint ? { collateralMint: adapter.collateral.mint } : {}), ...(answers ? { groupAddress: build.eventAddress } : {}) })],
        );
        const marketId = m.rows[0]!.id;
        marketIds.push(marketId);
        // The chart starts at the starting odds the creator picked (what the program initialises the pool to).
        await db.query("insert into price_points (market_id, ts, yes_price_micros) values ($1, now(), $2) on conflict do nothing", [marketId, yesPrice.toString()]);
        await db.query(
          `insert into pm_amm_markets (market_id, creator_id, onchain_address, seed_micros, initial_price_bps, resolution_mode, resolution_detail, bond_micros, invited, authority)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::uuid[], $10)`,
          [marketId, userId, address, perMarketSeed.toString(), initialPriceBps, (req.settledBy as SettledByAny | undefined)?.kind === "source" ? "source" : "oracle", JSON.stringify({ settledBy: req.settledBy ?? null, resultBy: req.resultBy ?? null, yesIf: req.yesIf ?? null }), "0", tagged, this.d.authority?.publicKey ?? wallet.address],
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
        legs: crewLegs(
          build.built.txs.map((t) => ({ step: "create", label: t.label, tx: t.base64, submitVia: t.submitVia ?? "rpc", venue_order_id: build.built.venueOrderId, at: new Date().toISOString() })),
          this.d.authority?.publicKey,
        ),
      });
      return row!;
    });
    return this.created(await this.d.machine.kick(order));
  }

  /**
   * POST /internal/crew/markets/:marketId/resolve {outcome: "yes"|"no"|"cancel"} — called by the
   * resolver keeper once it has decided (Pyth price, dispute window, expiry). Markets opened with
   * Forefi's market authority are signed here with that key (the only place that holds it);
   * older markets whose authority is the creator still go through the creator's one-tap signer.
   */
  resolve(marketId: string, action: SettleAction): Promise<{ tx: string }> {
    const running = this.resolving.get(marketId);
    if (running) return running;
    const p = this.doResolve(marketId, action).finally(() => this.resolving.delete(marketId));
    this.resolving.set(marketId, p);
    return p;
  }

  private async doResolve(marketId: string, action: SettleAction): Promise<{ tx: string }> {
    const { pool } = this.d;
    const { crew, adapter } = this.crew();
    const [market, pm] = await Promise.all([getMarket(pool, marketId), getPmAmmMarket(pool, marketId)]);
    if (!market || !pm || market.venue_id !== "pm_amm") throw notFound("Market");
    if (pm.resolved_tx) return { tx: pm.resolved_tx };
    if (market.close_time && market.close_time.getTime() > Date.now()) throw new ApiError("invalid", "Trading hasn't stopped yet");
    const chain = chainForVenue(this.d.chains, "pm_amm", this.d.pmAmmCluster);
    const authority = this.d.authority;
    if (authority && pm.authority === authority.publicKey) {
      const tx = await this.settleWithAuthority(authority, marketId, marketRef(market), action, chain);
      await pool.query("update pm_amm_markets set outcome = $2, resolved_tx = $3 where market_id = $1", [marketId, action === "cancel" ? "no" : action, tx]);
      return { tx };
    }
    if (action === "cancel") throw new ApiError("invalid", "This market can only be resolved by its creator");
    const wallet = await getWallet(pool, pm.creator_id);
    if (!wallet) throw notFound("Wallet");
    const built = await crew.buildResolve(marketRef(market), action, wallet.address);
    const tx = await this.d.direct.run({
      userId: pm.creator_id,
      wallet: wallet.address,
      built,
      adapter,
      chain,
      rule: NO_SPEND("resolve"),
      action: "crew_resolve_sent",
      detail: { marketId, outcome: action },
    });
    await pool.query("update pm_amm_markets set outcome = $2, resolved_tx = $3 where market_id = $1", [marketId, action, tx]);
    return { tx };
  }

  /**
   * Builds, signs with the market authority (allowlist-checked in signer/authority.ts), records
   * the signature, THEN broadcasts — one transaction at a time. Safe to call again after a crash:
   * whatever already landed is skipped by the venue builder (it reads the chain), and a market the
   * chain already shows as settled returns the last recorded signature.
   */
  private async settleWithAuthority(authority: AuthoritySigner, marketId: string, ref: ReturnType<typeof marketRef>, action: SettleAction, chain: ReturnType<typeof chainForVenue>): Promise<string> {
    const { pool } = this.d;
    const { crew } = this.crew();
    let built;
    try {
      if (action === "cancel") {
        built = crew.buildCancelGroup ? await crew.buildCancelGroup(ref, authority.publicKey).catch((e: unknown) => (reasonOf(e) === "not_group" ? null : Promise.reject(e))) : null;
        // A standalone market has no cancel instruction: the market rules say it resolves NO.
        built ??= await crew.buildResolve(ref, "no", authority.publicKey);
      } else {
        built = await crew.buildResolve(ref, action, authority.publicKey);
      }
    } catch (e) {
      if (reasonOf(e) === "already_resolved") {
        const r = await pool.query<{ sig: string | null }>("select settle_sigs[array_length(settle_sigs, 1)] as sig from pm_amm_markets where market_id = $1", [marketId]);
        const last = r.rows[0]?.sig;
        if (last) return last;
        throw new ApiError("invalid", "This market is already settled");
      }
      throw e;
    }
    let last = "";
    for (const t of built.txs) {
      let signed: string;
      try {
        signed = authority.sign(t.base64, "settle");
      } catch (e) {
        if (e instanceof AuthorityRefused) {
          await insertAuditSafe(pool, "authority_refused", { marketId, reason: e.reason, label: t.label });
          throw new ApiError("unavailable", "This market can't be settled automatically");
        }
        throw e;
      }
      const sig = signatureOrNull(signed);
      if (!sig) throw new ApiError("unavailable", "This market can't be settled automatically");
      // Recorded before the broadcast (CLAUDE.md #6).
      await pool.query("update pm_amm_markets set settle_sigs = array_append(settle_sigs, $2) where market_id = $1", [marketId, sig]);
      await insertAuditSafe(pool, "crew_settle_sent", { marketId, action, signature: sig, label: t.label, authority: authority.publicKey });
      try {
        await chain.sendRaw(signed);
      } catch (e) {
        if (e instanceof PreflightError) throw new ApiError("unavailable", "The transaction didn't go through");
        throw e;
      }
      await this.d.direct.confirm(chain, sig);
      last = sig;
    }
    return last;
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

function reasonOf(e: unknown): string | undefined {
  const d = (e as { details?: { reason?: unknown } } | null)?.details;
  return typeof d?.reason === "string" ? d.reason : undefined;
}

async function insertAuditSafe(pool: Pool, action: string, detail: Record<string, unknown>): Promise<void> {
  await pool.query("insert into audit_log (actor, action, detail) values ('executor', $1, $2::jsonb)", [action, JSON.stringify(detail)]);
}
