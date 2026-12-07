/** Documented World response shapes (OpenAPI field names, docs/venues/world.md) built from the simulation. */
import type { Activity, Fill, Ledger, Position } from "./ledger.js";
import { CASH_MINT, dec6, ONE, prob8, type MockEvent, type MockMarket, type WorldSim } from "./world.js";

const iso = (s: number) => new Date(s * 1000).toISOString();
const sec = (s: number) => Math.floor(s);

function rules(e: MockEvent, sim: WorldSim) {
  const tokens: Record<string, { type: "string" | "timestamp"; value: string | number }> = { close: { type: "timestamp", value: sec(sim.closeTime(e)) } };
  for (const [k, v] of Object.entries(e.tokens)) tokens[k] = { type: "string", value: v };
  // TODO(world-live): verify — `RulesSummary.tokens` is documented only as `object`; this `{key: {type, value}}` form is our guess.
  return { template: e.rule, tokens };
}

export function marketShape(sim: WorldSim, e: MockEvent, m: MockMarket, t = sim.clock.sim()) {
  const st = sim.state(e, m, t);
  const v = sim.volume(e, t);
  const share = BigInt(e.markets.length);
  const close = sec(sim.closeTime(e));
  const noAsk = st.bid === null ? null : ONE - st.bid;
  const noBid = st.ask === null ? null : ONE - st.ask;
  return {
    ticker: m.ticker,
    eventTicker: e.ticker,
    marketType: "binary",
    title: m.title,
    subtitle: e.subtitle,
    yesSubTitle: m.yesSubTitle,
    noSubTitle: m.noSubTitle,
    imageUrl: null,
    openTime: sec(e.openTime),
    closeTime: close,
    expirationTime: close + e.dispute,
    closedAt: st.status === "active" ? null : close,
    updatedAt: sec(t),
    status: st.status,
    result: st.result,
    yesRedemptionValue: st.status === "finalized" ? (st.result === "yes" ? 10_000 : 0) : null,
    disputeWindowSeconds: e.dispute,
    // TODO(world-live): verify — unit of `volume` / `*Fp` is undocumented; the mock uses whole dollars and 6-dp dollar strings.
    volume: Number(v.total / share / ONE),
    volumeFp: dec6(v.total / share),
    volume24hFp: dec6(v.day / share),
    openInterest: Number(v.total / share / ONE / 4n),
    openInterestFp: dec6(v.total / share / 4n),
    tradesTotal: Math.floor(v.trades / e.markets.length),
    trades24h: Math.floor(v.trades / e.markets.length / 6),
    uniqueTraders: Math.max(1, Math.floor(v.traders / e.markets.length)),
    yesBid: prob8(st.bid),
    yesAsk: prob8(st.ask),
    noBid: prob8(noBid),
    noAsk: prob8(noAsk),
    canCloseEarly: false,
    earlyCloseCondition: null,
    fractionalTradingEnabled: true,
    rulesPrimary: rules(e, sim),
    rulesSecondary: { template: "Demo market simulated by the Forefi World mock. No real money, no chain.", tokens: {} },
    accounts: {
      [CASH_MINT]: {
        marketLedger: m.marketLedger,
        yesMint: m.yesMint,
        noMint: m.noMint,
        isInitialized: true,
        redemptionStatus: st.status === "finalized" ? "open" : null,
        scalarOutcomePct: null,
      },
    },
    metadata: { mock: true },
    line: null,
    marketKind: null,
    side: null,
    subject: null,
  };
}

export function eventShape(sim: WorldSim, e: MockEvent, nested: boolean, t = sim.clock.sim()) {
  const v = sim.volume(e, t);
  const out: Record<string, unknown> = {
    ticker: e.ticker,
    seriesTicker: e.seriesTicker,
    title: e.title,
    subtitle: e.subtitle,
    imageUrl: null,
    strikeDate: sec(sim.closeTime(e)),
    strikePeriod: null,
    category: e.category,
    competition: null,
    competitionScope: null,
    tags: e.tags,
    volume: Number(v.total / ONE),
    volume24h: Number(v.day / ONE),
    volumeFp: dec6(v.total),
    volume24hFp: dec6(v.day),
    openInterest: Number(v.total / ONE / 4n),
    openInterestFp: dec6(v.total / 4n),
    liquidity: e.depthUsd,
    tradesTotal: v.trades,
    trades24h: Math.floor(v.trades / 6),
    uniqueTraders: v.traders,
    settlementSources: [{ name: e.source.name, url: e.source.url ?? null }],
    mutuallyExclusive: e.mutuallyExclusive,
    gameEventTicker: null,
    marketKind: null,
    updatedAt: sec(t),
    metadata: { mock: true },
  };
  if (nested) out.markets = e.markets.map((m) => marketShape(sim, e, m, t));
  return out;
}

/** Event-level status filter: an event "is" active while any market trades, else its markets' common state. */
export function eventStatus(sim: WorldSim, e: MockEvent, t = sim.clock.sim()): string {
  return sim.status(e, t);
}

export function orderbookShape(sim: WorldSim, e: MockEvent, m: MockMarket, realMs: number) {
  const st = sim.state(e, m);
  const qty = (p: bigint | null) => (p === null || p === 0n ? null : Number((sim.depth(e) * 4n) / p) / 4); // contracts at top of book
  const num = (p: bigint | null) => (p === null ? null : Number(p) / 1e6);
  const side = (bid: bigint | null, ask: bigint | null) =>
    bid === null && ask === null ? null : { ts: Math.floor(realMs / 1000), slotId: 0, bid: num(bid), ask: num(ask), bidQty: qty(bid), askQty: qty(ask) };
  return {
    yesMint: m.yesMint,
    noMint: m.noMint,
    status: st.status,
    yes: side(st.bid, st.ask),
    no: side(st.ask === null ? null : ONE - st.ask, st.bid === null ? null : ONE - st.bid),
  };
}

export function positionShape(sim: WorldSim, mint: string, pos: Position) {
  const found = sim.byMint(mint);
  if (!found) return null;
  const { event, market, outcome } = found;
  const st = sim.state(event, market);
  const yesMid = st.mid;
  const mark = yesMid === null ? (st.result ? (st.result === outcome ? ONE : 0n) : null) : outcome === "yes" ? yesMid : ONE - yesMid;
  const value = mark === null ? null : (pos.shares * mark) / ONE;
  const pnl = value === null ? null : value - pos.cost;
  return {
    marketTicker: market.ticker,
    eventTicker: event.ticker,
    marketTitle: market.title,
    shortTitle: market.yesSubTitle,
    imageUrl: null,
    outcome,
    outcomeMint: mint,
    settlementMint: CASH_MINT,
    size: pos.shares.toString(),
    avgEntryPrice: pos.shares > 0n ? dec6((pos.cost * ONE) / pos.shares) : "0",
    costBasisUsd: pos.cost.toString(),
    markPrice: mark === null ? null : dec6(mark),
    marketValueUsd: value === null ? null : value.toString(),
    unrealizedPnlUsd: pnl === null ? null : pnl.toString(),
    unrealizedPnlPercent: pnl === null || pos.cost === 0n ? null : dec6((pnl * 100n * ONE) / pos.cost),
    status: st.status,
  };
}

export function tradeShape(f: Fill, index: number) {
  return {
    kind: "swap",
    signature: f.signature,
    eventIndex: index,
    blockTimestamp: Math.floor(f.simTs),
    inputMint: f.inputMint,
    inputAmount: f.inAmount.toString(),
    outputMint: f.outputMint,
    outputAmount: f.outAmount.toString(),
    signers: [f.wallet],
    receiver: f.wallet,
    marketTicker: f.marketTicker,
    side: f.outcome,
    isAutoRedeem: false,
    feeMint: f.fee > 0n ? CASH_MINT : null,
    feeAmount: f.fee > 0n ? f.fee.toString() : null,
    feeAccount: f.feeAccount,
  };
}

export function activityShape(a: Activity) {
  return {
    kind: a.kind,
    side: a.side,
    marketTicker: a.marketTicker,
    eventTicker: a.eventTicker,
    outcome: a.outcome,
    outcomeAmount: a.outcomeAmount.toString(),
    totalUsd: a.totalUsd.toString(),
    price: dec6(a.price),
    realizedPnlUsd: a.realizedPnlUsd.toString(),
    avgEntryPrice: null,
    signature: a.signature,
    timestamp: Math.floor(a.simTs),
    isAutoRedeem: a.isAutoRedeem,
  };
}

export function walletSummary(ledger: Ledger, sim: WorldSim, addr: string) {
  return {
    wallet: addr,
    demo: true,
    balance: ledger.balance(addr).toString(),
    positions: ledger.positionsOf(addr).map(({ mint, pos }) => positionShape(sim, mint, pos)).filter(Boolean),
    updatedAt: iso(sim.clock.sim()),
  };
}
