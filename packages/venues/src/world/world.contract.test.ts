/**
 * World adapter contract against services/world-mock (in-process, random port).
 * The adapter is the production one; only its base URLs point at the mock.
 */
import type { AddressInfo } from "node:net";
import { createMockServer, type MockServer } from "@forefi/world-mock";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldFromConfig } from "../index.js";
import { resolveWorldConfig } from "./config.js";
import { worldContract } from "./contract.js";
import { isDemoAdapter } from "./demo.js";
import { createWorldAdapter, type WorldAdapter } from "./index.js";

let mock: MockServer;
let base = "";

beforeAll(async () => {
  mock = createMockServer({ seed: "contract", epoch: Math.floor(Date.now() / 1000) });
  await mock.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(mock.app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await mock.app.close();
});

const urls = () => ({ metadataUrl: base, orderUrl: base, landerUrl: `${base}/lander`, rpcUrl: `${base}/rpc`, retries: 0 });
const plain = (): WorldAdapter => createWorldAdapter({ WORLD_API_KEY: "test-key" }, urls());

describe("world adapter ↔ world-mock contract", () => {
  worldContract({
    adapter: plain,
    feeAdapter: () => createWorldAdapter({ WORLD_API_KEY: "test-key" }, { ...urls(), platformFeeScale: 10, feeAccount: "mock-fee" }),
    keyless: () => createWorldAdapter({}, urls()),
    trade: { wallet: "DemoWa11et1111111111111111111111111111111111" },
  });

  it("the mock refuses requests without x-api-key (401), like World", async () => {
    const res = await fetch(`${base}/api/v1/events`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthorized" });
  });

  it("the mock Lander refuses anything that is not a mock envelope", async () => {
    const res = await fetch(`${base}/lander`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "k" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [Buffer.from([1, 2, 3, 4]).toString("base64")] }),
    });
    const body = (await res.json()) as { error?: { message?: string }; result?: unknown };
    expect(body.result).toBeUndefined();
    expect(body.error?.message).toMatch(/not_a_mock_transaction/);
  });
});

describe("registry in WORLD_MODE=mock", () => {
  it("marks events demo, builds simulated legs and drops countActive", async () => {
    const port = new URL(base).port;
    const cfg = resolveWorldConfig({ WORLD_MODE: "mock", WORLD_MOCK_PORT: port });
    expect(cfg.mode).toBe("mock");
    const a = worldFromConfig(cfg)!;
    expect(isDemoAdapter(a)).toBe(true);
    expect(a.countActive).toBeUndefined();
    let ev;
    for await (const e of a.listEvents()) {
      if (e.markets.some((m) => m.status === "open" && m.yesPrice !== undefined && m.yesPrice > 50_000n && m.yesPrice < 950_000n)) {
        ev = e;
        break;
      }
    }
    expect(ev?.meta.demo).toBe(true);
    const m = ev!.markets.find((x) => x.status === "open" && x.yesPrice !== undefined && x.yesPrice > 50_000n && x.yesPrice < 950_000n)!;
    const r = { venueMarketId: m.venueMarketId, venueEventId: ev!.venueEventId, meta: m.meta };
    const q = await a.quote({ market: r, outcome: "yes", side: "buy", usd: 5_000_000n, slippageBps: 200 });
    // default builder fee (scale 10) is itemised in demo too
    expect(q.appFee).toBeGreaterThan(0n);
    const built = await a.buildBuy(q, "DemoWa11et2222222222222222222222222222222222");
    expect(built.txs.every((t) => t.submitVia === "simulated" && t.programs?.length === 0)).toBe(true);
  });
});
