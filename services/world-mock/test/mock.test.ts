import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CATALOG } from "../src/catalog.js";
import { createMockServer } from "../src/server.js";

const EPOCH = 1_796_600_000; // fixed unix seconds
const H = { "x-api-key": "test" };
const CASH = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";

function at(seed: string, realSec: number, scale = 1) {
  let now = realSec * 1000;
  const s = createMockServer({ seed, epoch: EPOCH, scale, now: () => now });
  return { ...s, set: (sec: number) => (now = sec * 1000) };
}

async function events(s: ReturnType<typeof at>, query = "withNestedMarkets=true&limit=200") {
  const r = await s.app.inject({ url: `/api/v1/events?${query}`, headers: H });
  expect(r.statusCode).toBe(200);
  return r.json() as { events: { ticker: string; markets: { ticker: string; status: string; result: string; yesAsk: string | null; accounts: Record<string, { yesMint: string; noMint: string }> }[] }[]; cursor: number | null };
}

describe("world-mock determinism", () => {
  it("same seed + same clock → identical catalogue, prices and history", async () => {
    const a = at("seed-1", EPOCH + 3600);
    const b = at("seed-1", EPOCH + 3600);
    expect(JSON.stringify(await events(a))).toBe(JSON.stringify(await events(b)));
    const t = (await events(a)).events[0]!.markets[0]!.ticker;
    const url = `/api/v1/market/${t}/percentage-history?startTs=${EPOCH - 86_400}&endTs=${EPOCH + 3600}&resolution=900`;
    expect((await a.app.inject({ url, headers: H })).body).toBe((await b.app.inject({ url, headers: H })).body);
  });

  it("history does not depend on the order it was read in", async () => {
    const a = at("seed-1", EPOCH + 7200);
    const b = at("seed-1", EPOCH + 7200);
    const t = (await events(a)).events[3]!.markets[0]!.ticker;
    // a reads late first, b reads early first
    await a.app.inject({ url: `/api/v1/market/${t}`, headers: H });
    const url = `/api/v1/market/${t}/percentage-history?startTs=${EPOCH - 3 * 86_400}&endTs=${EPOCH}&resolution=3600`;
    expect((await a.app.inject({ url, headers: H })).body).toBe((await b.app.inject({ url, headers: H })).body);
  });

  it("another seed gives other prices", async () => {
    const a = JSON.stringify((await events(at("seed-1", EPOCH))).events.map((e) => e.markets.map((m) => m.yesAsk)));
    const b = JSON.stringify((await events(at("seed-2", EPOCH))).events.map((e) => e.markets.map((m) => m.yesAsk)));
    expect(a).not.toBe(b);
  });

  it("serves 40–60 events, Yes/No and many-answer, across the categories, without images", async () => {
    const all = (await events(at("seed-1", EPOCH))).events as unknown as { category: string; imageUrl: unknown; mutuallyExclusive: boolean }[];
    expect(all.length).toBeGreaterThanOrEqual(40);
    expect(all.length).toBeLessThanOrEqual(60);
    expect(new Set(all.map((e) => e.category))).toEqual(new Set(["sports", "crypto", "politics", "culture", "economics"]));
    expect(all.some((e) => e.mutuallyExclusive)).toBe(true);
    expect(all.some((e) => !e.mutuallyExclusive)).toBe(true);
    expect(all.every((e) => e.imageUrl === null)).toBe(true);
    expect(CATALOG.length).toBeGreaterThan(30);
  });

  it("paginates with an integer offset cursor until null", async () => {
    const s = at("seed-1", EPOCH);
    const first = await events(s, "limit=20");
    expect(first.cursor).toBe(20);
    const second = await events(s, `limit=20&cursor=${first.cursor}`);
    expect(second.events[0]!.ticker).not.toBe(first.events[0]!.ticker);
    const last = await events(s, "limit=20&cursor=40");
    expect(last.cursor).toBeNull();
  });
});

describe("world-mock lifecycle, time scale and auto-redemption", () => {
  it("with DEMO_TIME_SCALE=60 a 2 h market is determined after 2 real minutes and finalized after its dispute window", async () => {
    const s = at("seed-1", EPOCH, 60);
    const evTicker = (await events(s)).events.find((e) => e.ticker.endsWith("-ARSCHE"))!.ticker; // closes at epoch + 2 h (sim)
    const status = async () => ((await s.app.inject({ url: `/api/v1/event/${evTicker}?withNestedMarkets=true`, headers: H })).json() as { markets: { status: string; result: string }[] }).markets;
    expect((await status()).every((m) => m.status === "active")).toBe(true);
    s.set(EPOCH + 119);
    expect((await status())[0]!.status).toBe("active");
    s.set(EPOCH + 121);
    const det = await status();
    expect(det.every((m) => m.status === "determined")).toBe(true);
    expect(det.filter((m) => m.result === "yes")).toHaveLength(1); // exactly one answer wins
    s.set(EPOCH + 121 + 6); // 300 s dispute / 60
    expect((await status()).every((m) => m.status === "finalized")).toBe(true);
  });

  it("fills a buy at the mock Lander, then auto-redeems the winner into the demo balance (no claim)", async () => {
    const s = at("seed-1", EPOCH, 60);
    const wallet = "DemoWallet";
    const ev = (await events(s)).events.find((e) => e.ticker.endsWith("-FINALE"))!; // Yes/No, closes at epoch + 4 h (sim)
    const m = ev.markets[0]!;
    const start = BigInt(((await s.app.inject({ url: `/mock/wallet/${wallet}` })).json() as { balance: string }).balance);
    // buy the side that will win so the payout is visible
    const winner = s.sim.resultOf(s.sim.event(ev.ticker)!, s.sim.market(m.ticker)!.market);
    const mint = winner === "yes" ? m.accounts[CASH]!.yesMint : m.accounts[CASH]!.noMint;
    const o = (await s.app.inject({ url: `/order?inputMint=${CASH}&outputMint=${mint}&amount=20000000&userPublicKey=${wallet}&slippageBps=100`, headers: H })).json() as { transaction: string; outAmount: string };
    const land = (await s.app.inject({ method: "POST", url: "/lander", headers: H, payload: { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [o.transaction] } })).json() as { result: string };
    expect(land.result).toMatch(/^mock-tx-/);
    const after = BigInt(((await s.app.inject({ url: `/mock/wallet/${wallet}` })).json() as { balance: string }).balance);
    expect(after).toBe(start - 20_000_000n);
    expect(((await s.app.inject({ url: `/api/v1/positions?wallet=${wallet}`, headers: H })).json() as { positions: unknown[] }).positions).toHaveLength(1);

    s.set(EPOCH + 4 * 60 + 31); // closed (4 min) + 1800 s dispute / 60 = 30 s
    const wallet2 = (await s.app.inject({ url: `/mock/wallet/${wallet}` })).json() as { balance: string; positions: unknown[] };
    expect(BigInt(wallet2.balance)).toBe(after + BigInt(o.outAmount)); // $1 per winning share
    expect(wallet2.positions).toHaveLength(0);
    const act = (await s.app.inject({ url: `/api/v1/activity?wallet=${wallet}`, headers: H })).json() as { activity: { kind: string; isAutoRedeem: boolean }[] };
    expect(act.activity[0]).toMatchObject({ kind: "redeem", isAutoRedeem: true });
  });

  it("force-resolves an event through the control API", async () => {
    const s = at("seed-1", EPOCH);
    const t = (await events(s)).events.find((e) => e.ticker.endsWith("-BUDGET"))!.ticker;
    const r = await s.app.inject({ method: "POST", url: `/mock/resolve/${t}`, payload: { winner: 0 } });
    expect(r.statusCode).toBe(200);
    const ev = (await s.app.inject({ url: `/api/v1/event/${t}?withNestedMarkets=true`, headers: H })).json() as { markets: { status: string; result: string }[] };
    expect(ev.markets[0]).toMatchObject({ status: "determined", result: "yes" });
  });

  it("rolls crypto Up/Down dailies with the simulated day", async () => {
    const s = at("seed-1", EPOCH);
    const daily = (await events(s, "seriesTicker=WXBTCD")).events.map((e) => e.ticker);
    expect(daily).toHaveLength(3);
    s.set(EPOCH + 86_400);
    const next = (await events(s, "seriesTicker=WXBTCD")).events.map((e) => e.ticker);
    expect(next).not.toEqual(daily);
    expect(next).toContain(daily[2]);
  });

  it("never emits a Solana-looking signature or accepts a non-mock transaction", async () => {
    const s = at("seed-1", EPOCH);
    const bad = (await s.app.inject({ method: "POST", url: "/lander", headers: H, payload: { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [Buffer.alloc(200, 7).toString("base64")] } })).json() as { error?: unknown };
    expect(bad.error).toBeDefined();
    const st = (await s.app.inject({ method: "POST", url: "/rpc", payload: { jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [["5".repeat(88)]] } })).json() as { result: { value: unknown[] } };
    expect(st.result.value).toEqual([null]);
  });
});

describe("world-mock prices WebSocket", () => {
  it("pushes world_prices ticker messages for subscribed tickers", async () => {
    const s = createMockServer({ seed: "ws", epoch: Math.floor(Date.now() / 1000), wsIntervalMs: 250 });
    await s.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (s.app.server.address() as AddressInfo).port;
    try {
      const ticker = s.sim.events()[0]!.markets[0]!.ticker;
      const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, { headers: H });
        ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", channel: "world_prices", tickers: [ticker] })));
        ws.on("message", (raw) => {
          ws.close();
          resolve(JSON.parse(String(raw)) as Record<string, unknown>);
        });
        ws.on("error", reject);
      });
      expect(msg).toMatchObject({ channel: "world_prices", type: "ticker", market_ticker: ticker });
      expect(String(msg.yes_bid)).toMatch(/^0\.\d{8}$/);
    } finally {
      await s.app.close();
    }
  });
});
