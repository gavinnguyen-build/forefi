/** Demo mode (src/demo.ts): demo markets fill in the DB with no transaction; real markets and production are untouched. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPosition } from "../src/db.js";
import { type DemoConfig, demoConfigFromEnv, demoFillAmounts } from "../src/demo.js";
import { ApiError } from "../src/errors.js";
import { serializeOrder } from "../src/orders.js";
import { addMarket, addUser, createTestDb, createWorld, eventStates, MockVenue, type TestDb, type World } from "./harness.js";

const USD = 1_000_000n;
const DEMO: DemoConfig = { timeScale: 60, userHandle: "tun_demo_test", startMicros: 250n * USD, realBalance: false };

let db: TestDb;
let w: World;
let jupiter: MockVenue;
let worldVenue: MockVenue;

beforeAll(async () => {
  db = await createTestDb();
  jupiter = new MockVenue("jupiter", "venue");
  worldVenue = new MockVenue("world");
  w = createWorld(db.pool, { jupiter, world: worldVenue }, {}, { demo: DEMO });
});
afterAll(async () => {
  await db?.drop();
});

async function demoUser(): Promise<string> {
  const r = await db.pool.query<{ id: string }>("insert into users (handle, privy_id) values ($1, $2) on conflict (handle) do update set handle = excluded.handle returning id", [DEMO.userHandle, `dev:${DEMO.userHandle}`]);
  return r.rows[0]!.id;
}

async function demoMarket(price = 400_000n): Promise<string> {
  const id = await addMarket(db.pool, "world", { title: "Demo: will it rain?" });
  await db.pool.query("update events set meta = meta || '{\"demo\":true}'::jsonb where id = (select event_id from markets where id = $1)", [id]);
  await db.pool.query("update markets set yes_price_micros = $2, no_price_micros = $3, yes_bid_micros = $4 where id = $1", [id, price.toString(), (USD - price).toString(), (price - 10_000n).toString()]);
  return id;
}

describe("demo config", () => {
  it("is off unless DEMO_MODE is set", () => {
    expect(demoConfigFromEnv({}, false)).toBeNull();
    expect(demoConfigFromEnv({ DEMO_MODE: "0" }, false)).toBeNull();
  });
  it("is refused in production", () => {
    expect(() => demoConfigFromEnv({ DEMO_MODE: "1" }, true)).toThrow(/production/);
  });
  it("reads scale, handle, start balance and the dev wallet", () => {
    expect(demoConfigFromEnv({ DEMO_MODE: "1", DEMO_TIME_SCALE: "60", DEMO_USER_HANDLE: "Tun", DEMO_START_BALANCE_MICROS: "5000000" }, false)).toEqual({ timeScale: 60, userHandle: "tun", startMicros: 5_000_000n, realBalance: false });
    expect(demoConfigFromEnv({ DEMO_MODE: "true", FOREFI_DEV_SIGNER_KEYPAIR: "/k.json" }, false)?.realBalance).toBe(true);
  });
});

describe("demo fill amounts (integers)", () => {
  it("buys whole share micros at the ask, rounding down", () => {
    expect(demoFillAmounts("buy", 400_000n, 10n * USD)).toEqual({ usd: 10n * USD, shares: 25n * USD });
    expect(demoFillAmounts("buy", 300_000n, 1n * USD)).toEqual({ usd: USD, shares: 3_333_333n });
  });
  it("sells at the bid, rounding down", () => {
    expect(demoFillAmounts("sell", 390_000n, 25n * USD)).toEqual({ usd: 9_750_000n, shares: 25n * USD });
  });
  it("refuses a price outside (0, 1)", () => {
    expect(() => demoFillAmounts("buy", 0n, USD)).toThrow(ApiError);
    expect(() => demoFillAmounts("buy", USD, USD)).toThrow(ApiError);
  });
});

describe("demo markets", () => {
  it("quote → order fills in the DB: no transaction, no signature, venue never called", async () => {
    const userId = await demoUser();
    const marketId = await demoMarket();
    const before = { q: worldVenue.quoteCalls, b: worldVenue.buildCalls, s: w.chain.sendCalls };
    expect(await w.services.balance.getAvailable(userId)).toBe(250n * USD);

    const q = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(q.row.shares).toBe(25n * USD);
    expect(q.row.fee_micros).toBe(0n);
    expect(q.row.payload.demo).toBe(true);

    const order = await w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "demo-1" });
    expect(order.state).toBe("RECONCILED");
    expect(order.legs).toHaveLength(1);
    expect(order.legs[0]).toMatchObject({ step: "demo_fill", demo: true, tx: "" });
    expect(order.legs[0]!.signature).toBeUndefined();
    expect(serializeOrder(order).legs).toEqual([expect.objectContaining({ signature: null })]);
    expect(await eventStates(db.pool, order.id)).toEqual(["ACCEPTED", "PLACING", "FILLED", "RECONCILED"]);
    expect({ q: worldVenue.quoteCalls, b: worldVenue.buildCalls, s: w.chain.sendCalls }).toEqual(before);

    const pos = await getPosition(db.pool, userId, marketId, "yes");
    expect(pos?.shares).toBe(25n * USD);
    expect(await w.services.balance.getAvailable(userId)).toBe(240n * USD);

    // Idempotent on the key.
    const again = await w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "demo-1" });
    expect(again.id).toBe(order.id);
    expect(await w.services.balance.getAvailable(userId)).toBe(240n * USD);
  });

  it("sells go back into the demo balance, and a won demo settlement counts", async () => {
    const userId = await demoUser();
    const marketId = await demoMarket(500_000n);
    const q = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 20n * USD });
    await w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "demo-2" });
    const start = await w.services.balance.getAvailable(userId);
    const s = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "sell", shares: 10n * USD });
    const sold = await w.services.machine.create({ userId, quoteId: s.row.id, idempotencyKey: "demo-3" });
    expect(sold.state).toBe("RECONCILED");
    expect(await w.services.balance.getAvailable(userId)).toBe(start + 4_900_000n);

    await db.pool.query("insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won, redeem_state) values ($1, $2, 'yes', $3, $4, $3, true, 'pending')", [userId, marketId, (30n * USD).toString(), (15n * USD).toString()]);
    expect(await w.services.balance.getAvailable(userId)).toBe(start + 4_900_000n + 30n * USD);
    // Nothing on chain to collect for a demo market.
    expect(await w.services.redeem.redeem({ userId, marketId, outcome: "yes" })).toEqual({ tx: null });
  });

  it("refuses more than the demo balance", async () => {
    const userId = await demoUser();
    const marketId = await demoMarket();
    const q = await w.services.quotes.quote({ userId, marketId, outcome: "no", side: "buy", usd: 10_000n * USD });
    await expect(w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "demo-4" })).rejects.toMatchObject({ body: { code: "insufficient_balance" } });
  });

  it("only the demo user can trade a demo market", async () => {
    const other = await addUser(w);
    const marketId = await demoMarket();
    await expect(w.services.quotes.quote({ userId: other.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD })).rejects.toMatchObject({ body: { code: "unavailable" } });
  });

  it("real markets are quoted by the venue (paper for the demo user, real for anyone else), and demo money never pays a real venue", async () => {
    const userId = await demoUser();
    const real = await addMarket(db.pool, "jupiter");
    const calls = jupiter.quoteCalls;
    const q = await w.services.quotes.quote({ userId, marketId: real, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(jupiter.quoteCalls).toBe(calls + 1);
    expect(q.row.payload).toMatchObject({ demo: true, paper: true });
    expect(await w.services.balance.availableFor(userId, "jupiter")).toBe(0n);
    // Anyone else: a real quote, and without a wallet a real order is refused exactly as without demo mode.
    const other = await addUser(w);
    await db.pool.query("delete from wallets where user_id = $1", [other.id]);
    const oq = await w.services.quotes.quote({ userId: other.id, marketId: real, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(oq.row.payload.demo).toBeUndefined();
    expect(oq.row.payload.paper).toBeUndefined();
    await expect(w.services.machine.create({ userId: other.id, quoteId: oq.row.id, idempotencyKey: "real-1" })).rejects.toThrow(/No wallet/);
  });

  it("without demo mode a demo quote is refused and demo markets go to the venue like any other", async () => {
    const plain = createWorld(db.pool, { jupiter, world: worldVenue });
    const user = await addUser(plain);
    const marketId = await demoMarket();
    const calls = worldVenue.quoteCalls;
    const q = await plain.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(worldVenue.quoteCalls).toBe(calls + 1);
    expect(q.row.payload.demo).toBeUndefined();
    // A demo quote made while demo mode was on cannot be filled by a process without it.
    const userId = await demoUser();
    const dq = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 5n * USD });
    await expect(plain.services.machine.create({ userId, quoteId: dq.row.id, idempotencyKey: "demo-off" })).rejects.toMatchObject({ body: { code: "unavailable" } });
  });
});
