/**
 * Fastify app serving World's documented surfaces from the simulation:
 *   Metadata API   /api/v1/…                (https://api.world.xyz)
 *   Order API      /order, /tokens, …       (https://quote-api.world.xyz)
 *   WebSocket      /api/v1/ws               (wss://quote-api.world.xyz/api/v1/ws)
 *   Lander         POST /lander             (https://lander.world.xyz, JSON-RPC sendTransaction)
 * plus two mock-only surfaces that the real World does not have:
 *   POST /rpc      a tiny Solana-JSON-RPC look-alike that answers only for mock ids
 *   /mock/…        clock, wallet, force-resolve, fees (demo control)
 *
 * Honesty rules: no real chain is touched, no real signature is produced (ids are
 * `mock-…`), real transactions are refused, and balances are demo credits.
 */
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createClock, type MockClock } from "./clock.js";
import { blockHeight, Ledger, OrderError } from "./ledger.js";
import { activityShape, eventShape, eventStatus, marketShape, orderbookShape, positionShape, tradeShape, walletSummary } from "./shapes.js";
import { CASH_MINT, ONE, prob8, USDC_MINT, WorldSim, type MockEvent } from "./world.js";

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface MockOptions {
  seed?: string;
  /** Unix seconds; default = now rounded down to the minute. */
  epoch?: number;
  scale?: number;
  /** Demo credit per new wallet, whole dollars. */
  startBalanceUsd?: number;
  /** Price push interval of the WebSocket, ms. */
  wsIntervalMs?: number;
  now?: () => number;
  logger?: boolean;
}

export interface MockServer {
  app: FastifyInstance;
  sim: WorldSim;
  ledger: Ledger;
  clock: MockClock;
}

type Q = Record<string, string | undefined>;

function int(v: string | undefined, d: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : d;
}
const truthy = (v: string | undefined) => v === "true" || v === "1";

function err(reply: FastifyReply, status: number, code: string, msg: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).send({ code, msg, ...extra });
}

export function createMockServer(opts: MockOptions = {}): MockServer {
  const now = opts.now ?? Date.now;
  const clock = createClock({ epoch: opts.epoch ?? Math.floor(now() / 60_000) * 60, scale: opts.scale ?? 1, now });
  const sim = new WorldSim({ seed: opts.seed ?? "forefi-demo", clock });
  const ledger = new Ledger(sim, { startBalance: BigInt(Math.max(0, Math.floor(opts.startBalanceUsd ?? 1000))) * ONE, now });
  const app = Fastify({ logger: opts.logger ?? false });

  // Every documented World surface needs x-api-key [docs]; 401 = missing key.
  const needsKey = (url: string) => /^\/(api\/|order|tokens|venues|priority-fees|lander)/.test(url);
  app.addHook("onRequest", async (req, reply) => {
    if (needsKey(req.url) && !req.headers["x-api-key"]) return err(reply, 401, "unauthorized", "Missing x-api-key header");
  });

  // ───────────── Metadata API ─────────────

  const listed = (q: Q): MockEvent[] => {
    const t = clock.sim();
    let evs = sim.events(t);
    if (q.seriesTicker) evs = evs.filter((e) => e.seriesTicker === q.seriesTicker);
    if (q.status) evs = evs.filter((e) => eventStatus(sim, e, t) === q.status);
    if (q.category) evs = evs.filter((e) => e.category === q.category);
    if (q.tags) {
      const want = q.tags.split(",");
      evs = evs.filter((e) => e.tags.some((x) => want.includes(x)));
    }
    // `updatedSince`: every simulated event changes continuously (prices), so all of them match.
    const order = q.sortOrder === "desc" ? -1 : 1;
    const key = q.sortBy ?? "strikeDate";
    const val = (e: MockEvent): number => {
      if (key === "volume" || key === "openInterest") return Number(sim.volume(e, t).total);
      if (key === "volume24h") return Number(sim.volume(e, t).day);
      if (key === "updatedAt") return t;
      return sim.closeTime(e);
    };
    return [...evs].sort((a, b) => (val(a) - val(b)) * order || a.ticker.localeCompare(b.ticker));
  };

  const page = <T>(rows: T[], q: Q, maxLimit = 200) => {
    const limit = int(q.limit, 100, 1, maxLimit);
    const offset = int(q.cursor, 0);
    const slice = rows.slice(offset, offset + limit);
    return { slice, cursor: offset + limit < rows.length ? offset + limit : null };
  };

  app.get("/api/v1/events", async (req, reply) => {
    const q = req.query as Q;
    if (q.sortBy === "updatedAt" && !q.updatedSince) return err(reply, 400, "bad_request", "sortBy=updatedAt requires updatedSince");
    const { slice, cursor } = page(listed(q), q);
    return { events: slice.map((e) => eventShape(sim, e, truthy(q.withNestedMarkets))), cursor };
  });

  app.get("/api/v1/search", async (req, reply) => {
    const q = req.query as Q;
    if (!q.q) return err(reply, 400, "bad_request", "q is required");
    const terms = q.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = listed(q).filter((e) => {
      const hay = `${e.title} ${e.ticker} ${e.seriesTicker} ${e.category} ${e.tags.join(" ")} ${e.markets.map((m) => m.yesSubTitle).join(" ")}`.toLowerCase();
      return terms.every((x) => hay.includes(x));
    });
    const { slice, cursor } = page(rows, q, 100);
    return { events: slice.map((e) => eventShape(sim, e, truthy(q.withNestedMarkets))), cursor };
  });

  app.get("/api/v1/event/:ticker", async (req, reply) => {
    const e = sim.event((req.params as { ticker: string }).ticker);
    if (!e) return err(reply, 404, "not_found", "Event not found");
    return eventShape(sim, e, truthy((req.query as Q).withNestedMarkets));
  });

  // No live sports state in the mock: 404 = "no live data" [docs].
  app.get("/api/v1/event/:ticker/live", async (_req, reply) => err(reply, 404, "not_found", "No live data"));

  const historyRange = (q: Q, defaultRes: number) => {
    const end = int(q.endTs, Math.floor(clock.sim()));
    const start = int(q.startTs, end - 86_400);
    return { start, end: Math.min(end, Math.floor(clock.sim())), res: int(q.resolution, defaultRes, 1) };
  };

  app.get("/api/v1/event/:ticker/percentage-history", async (req, reply) => {
    const q = req.query as Q;
    const e = sim.event((req.params as { ticker: string }).ticker);
    if (!e) return err(reply, 404, "not_found", "Event not found");
    const { start, end, res } = historyRange(q, 3600);
    const max = int(q.maxMarkets, 3, 1, 25);
    return {
      markets: e.markets.slice(0, max).map((m) => ({
        ticker: m.ticker,
        yesMint: m.yesMint,
        noMint: m.noMint,
        points: sim.history(e, m, start, end, res).map((x) => ({ ts: x.ts, percentage: Number(x.p) / 1e6 })),
      })),
    };
  });

  app.get("/api/v1/markets", async (req) => {
    const q = req.query as Q;
    const t = clock.sim();
    let rows = sim.events(t).flatMap((e) => e.markets.map((m) => ({ e, m })));
    if (q.eventTicker) rows = rows.filter((r) => r.e.ticker === q.eventTicker);
    if (q.status) rows = rows.filter((r) => sim.status(r.e, t) === q.status);
    rows.sort((a, b) => sim.closeTime(a.e) - sim.closeTime(b.e) || a.m.ticker.localeCompare(b.m.ticker));
    const { slice, cursor } = page(rows, q);
    return { markets: slice.map((r) => marketShape(sim, r.e, r.m, t)), cursor };
  });

  const marketOf = (req: FastifyRequest) => {
    const p = req.params as { ticker?: string; mint?: string };
    if (p.mint) return sim.byMint(p.mint);
    return p.ticker ? sim.market(p.ticker) : undefined;
  };

  for (const prefix of ["/api/v1/market/:ticker", "/api/v1/market/by-mint/:mint"]) {
    app.get(prefix, async (req, reply) => {
      const hit = marketOf(req);
      if (!hit) return err(reply, 404, "not_found", "Market not found");
      return marketShape(sim, hit.event, hit.market);
    });
    app.get(`${prefix}/orderbook`, async (req, reply) => {
      const hit = marketOf(req);
      if (!hit) return err(reply, 404, "not_found", "Market not found");
      return orderbookShape(sim, hit.event, hit.market, clock.realMs());
    });
    app.get(`${prefix}/percentage-history`, async (req, reply) => {
      const hit = marketOf(req);
      if (!hit) return err(reply, 404, "not_found", "Market not found");
      const { start, end, res } = historyRange(req.query as Q, 3600);
      return {
        yesMint: hit.market.yesMint,
        noMint: hit.market.noMint,
        points: sim.history(hit.event, hit.market, start, end, res).map((x) => ({ ts: x.ts, percentage: Number(x.p) / 1e6 })),
      };
    });
    app.get(`${prefix}/price-history`, async (req, reply) => {
      const hit = marketOf(req);
      if (!hit) return err(reply, 404, "not_found", "Market not found");
      const { start, end, res } = historyRange(req.query as Q, 3600);
      const pts = sim.history(hit.event, hit.market, start, end, res);
      const half = 10_000n;
      const side = (flip: boolean) =>
        pts.map((x) => {
          const p = flip ? ONE - x.p : x.p;
          return { ts: x.ts, bid: prob8(p > half ? p - half : 0n), ask: prob8(p + half < ONE ? p + half : ONE) };
        });
      return { yesMint: hit.market.yesMint, noMint: hit.market.noMint, yes: side(false), no: side(true) };
    });
    app.get(`${prefix}/candlesticks`, async (req, reply) => {
      const hit = marketOf(req);
      if (!hit) return err(reply, 404, "not_found", "Market not found");
      const q = req.query as Q;
      const period = int(q.periodInterval, 60, 1) * 60;
      const end = int(q.endTs, Math.floor(clock.sim()));
      const start = int(q.startTs, end - 86_400);
      if ((end - start) / period > 5000) return err(reply, 400, "bad_request", "More than 5,000 candlesticks requested");
      const pts = sim.history(hit.event, hit.market, start, end, 300);
      const out: { ts: number; open: number; high: number; low: number; close: number }[] = [];
      for (const x of pts) {
        const b = x.ts - (x.ts % period);
        const v = Number(x.p) / 1e6;
        const last = out[out.length - 1];
        if (last && last.ts === b) {
          last.high = Math.max(last.high, v);
          last.low = Math.min(last.low, v);
          last.close = v;
        } else out.push({ ts: b, open: v, high: v, low: v, close: v });
      }
      return { candlesticks: out };
    });
  }

  app.post("/api/v1/filter_outcome_mints", async (req, reply) => {
    const body = (req.body ?? {}) as { addresses?: unknown };
    const addrs = Array.isArray(body.addresses) ? body.addresses.filter((a): a is string => typeof a === "string") : [];
    if (addrs.length > 200) return err(reply, 400, "bad_request", "At most 200 addresses");
    const seen = new Set<string>();
    const markets = [];
    for (const a of addrs) {
      const hit = sim.byMint(a);
      if (hit && !seen.has(hit.market.ticker)) {
        seen.add(hit.market.ticker);
        markets.push(marketShape(sim, hit.event, hit.market));
      }
    }
    return { markets };
  });

  app.get("/api/v1/series", async () => {
    const t = clock.sim();
    const bySeries = new Map<string, MockEvent>();
    for (const e of sim.events(t)) if (!bySeries.has(e.seriesTicker)) bySeries.set(e.seriesTicker, e);
    return { series: [...bySeries.values()].map((e) => ({ ticker: e.seriesTicker, title: e.seriesTicker, category: e.category, tags: e.tags, settlementSources: [{ name: e.source.name, url: null }] })) };
  });

  app.get("/api/v1/categories", async () => {
    const out: Record<string, string[]> = {};
    for (const e of sim.events()) out[e.category] = [...new Set([...(out[e.category] ?? []), ...e.tags])];
    return { categories: out };
  });

  app.get("/api/v1/tags", async () => {
    const tags = new Map<string, string>();
    for (const e of sim.events()) for (const t of e.tags) tags.set(t, e.category);
    return { tags: [...tags.entries()].map(([slug, category], i) => ({ slug, label: slug.replace(/-/g, " "), category, parentSlug: null, sortOrder: i })) };
  });

  app.get("/api/v1/positions", async (req, reply) => {
    const q = req.query as Q;
    if (!q.wallet) return err(reply, 400, "bad_request", "wallet is required");
    let rows = ledger.positionsOf(q.wallet).map(({ mint, pos }) => positionShape(sim, mint, pos)).filter((p): p is NonNullable<typeof p> => p !== null);
    // Finalized positions drop out (they were auto-redeemed) [docs].
    rows = rows.filter((p) => p.status !== "finalized");
    if (q.marketTicker) rows = rows.filter((p) => p.marketTicker === q.marketTicker);
    if (q.eventTicker) rows = rows.filter((p) => p.eventTicker === q.eventTicker);
    return { positions: rows };
  });

  app.get("/api/v1/activity", async (req, reply) => {
    const q = req.query as Q;
    if (!q.wallet) return err(reply, 400, "bad_request", "wallet is required");
    const { slice } = page(ledger.activityOf(q.wallet), q, 250);
    return { activity: slice.map(activityShape), cursor: null };
  });

  const trades = (filter: (f: ReturnType<Ledger["allFills"]>[number]) => boolean, q: Q) => {
    const rows = ledger.allFills().filter(filter).sort((a, b) => b.simTs - a.simTs);
    const { slice } = page(rows, q, 250);
    return { trades: slice.map((f, i) => tradeShape(f, i)), cursor: null };
  };
  app.get("/api/v1/trades", async (req, reply) => {
    const q = req.query as Q;
    if (!q.wallet && !q.mint) return err(reply, 400, "bad_request", "wallet or mint is required");
    return trades((f) => (q.wallet ? f.wallet === q.wallet : true) && (q.mint ? f.inputMint === q.mint || f.outputMint === q.mint : true), q);
  });
  app.get("/api/v1/trades/by-market/:ticker", async (req) => trades((f) => f.marketTicker === (req.params as { ticker: string }).ticker, req.query as Q));
  app.get("/api/v1/trades/by-event/:ticker", async (req) => trades((f) => f.eventTicker === (req.params as { ticker: string }).ticker, req.query as Q));

  // ───────────── Order API ─────────────

  app.get("/order", async (req, reply) => {
    const q = req.query as Q;
    if (!q.inputMint || !q.outputMint || q.amount === undefined) return err(reply, 400, "bad_request", "inputMint, outputMint and amount are required");
    if (!/^\d+$/.test(q.amount)) return err(reply, 400, "bad_request", "amount must be an integer");
    const slippage = q.slippageBps === undefined || q.slippageBps === "auto" ? 50 : int(q.slippageBps, 50, 0, 10_000);
    try {
      const quote = ledger.quote({
        inputMint: q.inputMint,
        outputMint: q.outputMint,
        amount: BigInt(q.amount),
        slippageBps: slippage,
        platformFeeScale: int(q.platformFeeScale, 0, -1, 10_000),
        feeAccount: q.feeAccount ?? null,
      });
      const version = q.transactionVersion === "v1" ? "v1" : "v0";
      const body: Record<string, unknown> = {
        inputMint: quote.inputMint,
        inAmount: quote.inAmount.toString(),
        outputMint: quote.outputMint,
        outAmount: quote.outAmount.toString(),
        otherAmountThreshold: quote.minOutAmount.toString(),
        minOutAmount: quote.minOutAmount.toString(),
        slippageBps: quote.slippageBps,
        priceImpactPct: quote.priceImpactPct,
        contextSlot: 0,
        executionMode: "sync",
        transactionVersion: version,
        isNativePredictionMarketOutput: quote.side === "buy",
        platformFee: quote.fee > 0n ? { amount: quote.fee.toString(), feeBps: quote.feeBps, mode: quote.feeMode, feeAccount: q.feeAccount ?? null } : null,
        routePlan: quote.routePlan,
      };
      if (q.userPublicKey) {
        const built = ledger.build(quote, q.userPublicKey, q.feeAccount ?? null);
        Object.assign(body, {
          transaction: built.transaction,
          lastValidBlockHeight: built.lastValidBlockHeight,
          computeUnitLimit: 0,
          prioritizationFeeLamports: 0,
          prioritizationType: { computeBudget: { microLamports: 0, estimatedMicroLamports: 0 } },
          destinationWalletMustSign: false,
        });
      }
      return body;
    } catch (e) {
      if (e instanceof OrderError) return err(reply, e.status, e.code, e.message, e.extra);
      throw e;
    }
  });

  app.get("/tokens", async () => [CASH_MINT, USDC_MINT]);
  app.get("/tokens-with-decimals", async () => [
    [CASH_MINT, 6],
    [USDC_MINT, 6],
  ]);
  app.get("/venues", async () => ["mock-world", "mock-swap"]);
  app.get("/priority-fees", async () => ({ mediumMicroLamports: 0, highMicroLamports: 0, veryHighMicroLamports: 0 }));

  // ───────────── Lander (JSON-RPC sendTransaction only) ─────────────

  const landerHandler = async (req: FastifyRequest) => {
    const body = (req.body ?? {}) as { id?: unknown; method?: unknown; params?: unknown[] };
    const id = body.id ?? 1;
    if (body.method !== "sendTransaction") return { jsonrpc: "2.0", id, error: { code: -32601, message: "Lander implements sendTransaction only" } };
    const tx = Array.isArray(body.params) ? body.params[0] : undefined;
    if (typeof tx !== "string") return { jsonrpc: "2.0", id, error: { code: -32602, message: "params[0] must be a base64 transaction" } };
    try {
      return { jsonrpc: "2.0", id, result: ledger.land(tx) };
    } catch (e) {
      if (e instanceof OrderError) return { jsonrpc: "2.0", id, error: { code: -32002, message: `${e.code}: ${e.message}` } };
      throw e;
    }
  };
  app.post("/lander", landerHandler);
  app.post("/lander/", landerHandler);

  // ───────────── mock-only: Solana-RPC look-alike for mock ids ─────────────

  app.post("/rpc", async (req) => {
    const body = (req.body ?? {}) as { id?: unknown; method?: string; params?: unknown[] };
    const id = body.id ?? 1;
    const params = Array.isArray(body.params) ? body.params : [];
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const ctx = { slot: 0 };
    switch (body.method) {
      case "getBlockHeight":
        return ok(blockHeight(clock.realMs()));
      case "getSignatureStatuses": {
        const sigs = Array.isArray(params[0]) ? (params[0] as unknown[]) : [];
        return ok({ context: ctx, value: sigs.map((s) => (typeof s === "string" && ledger.fillBySignature(s) ? { slot: 0, confirmations: null, err: null, confirmationStatus: "confirmed", status: { Ok: null } } : null)) });
      }
      case "getTransaction": {
        const f = typeof params[0] === "string" ? ledger.fillBySignature(params[0]) : undefined;
        if (!f) return ok(null);
        const bal = (rows: Record<string, bigint>) =>
          Object.entries(rows).map(([mint, amount], i) => ({ accountIndex: i, mint, owner: f.wallet, programId: TOKEN_2022, uiTokenAmount: { amount: amount.toString(), decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: (Number(amount) / 1e6).toString() } }));
        return ok({ slot: 0, blockTime: Math.floor(f.simTs), version: "mock", meta: { err: null, fee: 0, preTokenBalances: bal(f.pre), postTokenBalances: bal(f.post), logMessages: ["mock fill — no chain"] }, transaction: { signatures: [f.signature], message: { accountKeys: [] } } });
      }
      case "getTokenAccountsByOwner": {
        const owner = typeof params[0] === "string" ? params[0] : "";
        const mint = (params[1] as { mint?: string } | undefined)?.mint;
        if (!owner || mint !== CASH_MINT) return ok({ context: ctx, value: [] });
        const amount = ledger.balance(owner);
        return ok({
          context: ctx,
          value: [
            {
              // A placeholder account key: the mock has no token accounts, only a demo ledger.
              pubkey: "11111111111111111111111111111111",
              account: {
                executable: false,
                lamports: 0,
                owner: TOKEN_2022,
                rentEpoch: 0,
                space: 165,
                data: { program: "spl-token-2022", space: 165, parsed: { type: "account", info: { mint: CASH_MINT, owner, state: "initialized", isNative: false, tokenAmount: { amount: amount.toString(), decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: (Number(amount) / 1e6).toString() } } } },
              },
            },
          ],
        });
      }
      case "getBalance":
        return ok({ context: ctx, value: 0 });
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `The mock RPC answers only for mock fills (got ${String(body.method)})` } };
    }
  });

  // ───────────── mock-only: demo control ─────────────

  app.get("/mock/health", async () => ({ ok: true, service: "world-mock", demo: true, seed: sim.seed, epoch: clock.epoch, scale: clock.scale, simNow: new Date(clock.sim() * 1000).toISOString(), events: sim.events().length }));
  app.get("/mock/clock", async () => ({ epoch: clock.epoch, scale: clock.scale, sim: clock.sim(), simIso: new Date(clock.sim() * 1000).toISOString() }));
  app.get("/mock/wallet/:addr", async (req) => walletSummary(ledger, sim, (req.params as { addr: string }).addr));
  app.get("/mock/fees", async () => ({ demo: true, collected: Object.fromEntries([...ledger.feesCollected].map(([k, v]) => [k, v.toString()])) }));
  app.post("/mock/settle", async () => ({ settled: ledger.settle() }));
  /** Ends trading on an event now; the result is the seeded one unless `{winner: index}` (single market: 0 = Yes, -1 = No). */
  app.post("/mock/resolve/:ticker", async (req, reply) => {
    const body = (req.body ?? {}) as { winner?: unknown };
    const winner = typeof body.winner === "number" && Number.isInteger(body.winner) ? body.winner : undefined;
    const ok = sim.force((req.params as { ticker: string }).ticker, winner);
    if (!ok) return err(reply, 400, "bad_request", "Unknown event or already closed");
    const e = sim.event((req.params as { ticker: string }).ticker)!;
    return { ticker: e.ticker, status: sim.status(e), finalizesAt: new Date((sim.closeTime(e) + e.dispute) * 1000).toISOString() };
  });

  // ───────────── WebSocket: world_prices ─────────────

  void app.register(websocket);
  void app.register(async (scope) => {
    scope.get("/api/v1/ws", { websocket: true }, (socket) => {
      let all = false;
      const tickers = new Set<string>();
      const last = new Map<string, string>();
      const push = () => {
        const t = clock.sim();
        for (const e of sim.events(t)) {
          for (const m of e.markets) {
            if (!all && !tickers.has(m.ticker)) continue;
            const st = sim.state(e, m, t);
            const msg = {
              channel: "world_prices",
              type: "ticker",
              market_ticker: m.ticker,
              yes_bid: prob8(st.bid),
              yes_ask: prob8(st.ask),
              no_bid: prob8(st.ask === null ? null : ONE - st.ask),
              no_ask: prob8(st.bid === null ? null : ONE - st.bid),
            };
            const key = `${msg.yes_bid}|${msg.yes_ask}`;
            if (last.get(m.ticker) === key) continue;
            last.set(m.ticker, key);
            socket.send(JSON.stringify(msg));
          }
        }
      };
      const timer = setInterval(push, Math.max(250, opts.wsIntervalMs ?? 2000));
      socket.on("message", (raw: Buffer) => {
        let m: { type?: string; channel?: string; tickers?: unknown; all?: unknown };
        try {
          m = JSON.parse(raw.toString()) as typeof m;
        } catch {
          return;
        }
        if (m.channel !== "world_prices") return; // `live` has no data in the mock
        const list = Array.isArray(m.tickers) ? m.tickers.filter((x): x is string => typeof x === "string") : [];
        if (m.type === "subscribe") {
          if (m.all === true) {
            all = true;
            tickers.clear();
          } else {
            all = false;
            for (const x of list) tickers.add(x);
          }
          last.clear();
          push();
        } else if (m.type === "unsubscribe") {
          if (m.all === true) all = false;
          else if (!all) for (const x of list) tickers.delete(x);
        }
      });
      socket.on("close", () => clearInterval(timer));
    });
  });

  return { app, sim, ledger, clock };
}
