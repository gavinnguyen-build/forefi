/**
 * Executor integration tests: real Postgres (a throwaway database created from
 * the migration and dropped afterwards), mock venues, mock signer, fake chain.
 */
import type { AddressInfo } from "node:net";
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JUPUSD_MINT, USDC_MINT } from "../src/config.js";
import { claimOrder, getOrder, getPosition, type OrderRow } from "../src/db.js";
import { ApiError } from "../src/errors.js";
import { parseOrderError, serializeOrder } from "../src/orders.js";
import { quoteToWire } from "../src/quote.js";
import { createApp } from "../src/server.js";
import { PrivySigner } from "../src/signer/privy.js";
import { SignerRefused } from "../src/signer/types.js";
import { decodeTx } from "../src/tx.js";
import { addMarket, addUser, createTestDb, createWorld, drain, eventStates, groupMarkets, MockPmAmm, MockVenue, signWith, type TestDb, type TestUser, venueTx, type World } from "./harness.js";

const USD = 1_000_000n;
const GRANT = { perTrade: 250n * USD, perDay: 1000n * USD };
let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.drop();
});

/** Fresh venues + services per test; the database is shared (every test adds its own users and markets). */
function setup(timing = {}) {
  const jupiter = new MockVenue("jupiter", "venue"); // lands through adapter.submit()
  const world = new MockVenue("world"); // lands through our RPC
  const pmAmm = new MockPmAmm();
  const w = createWorld(db.pool, { jupiter, world, pm_amm: pmAmm }, timing);
  return { w, jupiter, world, pmAmm };
}

async function buy(w: World, user: TestUser, marketId: string, usd: bigint, key = `k-${Math.random()}`, acceptPrice = false): Promise<OrderRow> {
  const q = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd });
  return w.services.machine.create({ userId: user.id, quoteId: q.row.id, idempotencyKey: key, acceptPrice });
}

async function expectApiError(p: Promise<unknown>, code: string): Promise<ApiError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).body.code).toBe(code);
  return err as ApiError;
}

const count = async (sql: string, args: unknown[]) => Number((await db.pool.query<{ n: bigint }>(sql, args)).rows[0]!.n);

describe("order state machine", () => {
  it("happy buy → RECONCILED with a position; events in order; realtime published", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "jupiter");

    const q = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(q.row.venue_id).toBe("jupiter");
    expect(q.row.shares).toBe(19_800_000n); // ($10 − 1% fee) / 50¢
    expect(q.payout).toBe(q.row.shares);
    const wireQuote = quoteToWire(q);
    expect(wireQuote.usdMicros).toBe("10000000");
    expect(wireQuote.payload).toBeUndefined();
    expect(wireQuote.demo).toBe(false);
    // Plain words only in the breakdown — no venue / chain / token names.
    expect(wireQuote.breakdown).toEqual([
      { label: "Trading fee", amount: "100000" },
      { label: "Forefi fee", amount: "0" },
    ]);

    const created = await w.services.machine.create({ userId: user.id, quoteId: q.row.id, idempotencyKey: "happy-1" });
    const order = await drain(w.services, created.id);

    expect(order.state).toBe("RECONCILED");
    expect(order.shares_filled).toBe(19_800_000n);
    expect(order.usd_filled_micros).toBe(10n * USD);
    expect(order.avg_price_micros).toBe((10n * USD * USD) / 19_800_000n);
    expect(order.legs).toHaveLength(1);
    expect(order.legs[0]!.signature).toBe(w.chain.landed[0]);
    expect(order.legs[0]!.venue_order_id).toBe("jupiter-order-1");
    expect(jupiter.buildCalls).toBe(1);
    expect(jupiter.submitCalls).toBe(1); // went through adapter.submit, not our RPC
    expect(w.signer.signCalls).toBe(1);
    expect(w.chain.landed).toHaveLength(1);

    const pos = await getPosition(db.pool, user.id, marketId, "yes");
    expect(pos).toMatchObject({ venue_id: "jupiter", shares: 19_800_000n, cost_micros: 10n * USD, realized_pnl_micros: 0n });

    const states = await eventStates(db.pool, order.id);
    expect(states[0]).toBe("ACCEPTED");
    expect(states.filter((s, i) => s !== states[i - 1])).toEqual(["ACCEPTED", "PLACING", "FILLED", "RECONCILED"]);

    const mine = w.bus.published.filter((p) => p.userId === user.id);
    expect(mine.some((p) => p.message.type === "balance")).toBe(true);
    const lastOrderMsg = mine.filter((p) => p.message.type === "order").at(-1)!.message.order as Record<string, unknown>;
    expect(lastOrderMsg.state).toBe("RECONCILED");
    expect(lastOrderMsg.sharesFilled).toBe("19800000");

    // the signed bytes are exactly the venue's transaction (never modified)
    const leg = order.legs[0]!;
    expect(Buffer.from(decodeTx(leg.signedTx!).message.serialize()).equals(Buffer.from(decodeTx(leg.tx).message.serialize()))).toBe(true);
  });

  it("is idempotent on (user, idempotencyKey): a double POST gives one order and one send", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "jupiter");
    const q = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    const input = { userId: user.id, quoteId: q.row.id, idempotencyKey: "same-key" };
    const [a, b] = await Promise.all([w.services.machine.create(input), w.services.machine.create(input)]);
    const c = await w.services.machine.create(input);
    expect(a.id).toBe(b.id);
    expect(c.id).toBe(a.id);
    const done = await drain(w.services, a.id);
    expect(done.state).toBe("RECONCILED");
    expect(await count("select count(*) as n from orders where user_id = $1", [user.id])).toBe(1);
    expect(jupiter.buildCalls).toBe(1);
    expect(w.signer.signCalls).toBe(1);
    expect(w.chain.landed).toHaveLength(1);
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!.shares).toBe(19_800_000n);
  });

  it("crash after signing, before the broadcast → resumes with the stored signature, no second signature, lands once", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    w.chain.crash = "before_send";
    const created = await buy(w, user, marketId, 10n * USD);
    expect(created.state).toBe("PLACING");
    const signature = created.legs[0]!.signature!;
    expect(signature).toBeTruthy(); // stored before the send was attempted
    expect(created.legs[0]!.sentAt).toBeTruthy();
    expect(w.chain.landed).toHaveLength(0);

    // "restart": a new machine over the same database, no memory of the old one
    const after = w.restart();
    const order = await drain(after, created.id);
    expect(order.state).toBe("RECONCILED");
    expect(order.legs[0]!.signature).toBe(signature);
    expect(w.signer.signCalls).toBe(1);
    expect(world.buildCalls).toBe(1);
    expect(w.chain.landed).toEqual([signature]);
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!.shares).toBe(order.shares_filled);
  });

  it("crash right after the broadcast → found on chain on resume, never sent again", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    w.chain.crash = "after_send";
    const created = await buy(w, user, marketId, 10n * USD);
    expect(created.state).toBe("PLACING");
    expect(w.chain.sendCalls).toBe(1);

    const after = w.restart();
    const order = await drain(after, created.id);
    expect(order.state).toBe("RECONCILED");
    expect(w.chain.sendCalls).toBe(1); // looked up, not re-sent
    expect(w.signer.signCalls).toBe(1);
    expect(world.buildCalls).toBe(1);
    expect(await count("select count(*) as n from positions where user_id = $1", [user.id])).toBe(1);
  });

  it("an unsigned transaction whose blockhash expired is rebuilt, not sent stale", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    w.signer.refuse = new Error("signer is down"); // unexpected error → order parks in PLACING, built but unsigned
    const created = await buy(w, user, marketId, 10n * USD);
    expect(created.state).toBe("PLACING");
    expect(created.legs[0]!.signedTx).toBeUndefined();
    const stale = created.legs[0]!.tx;
    w.chain.expired.add(decodeTx(stale).message.recentBlockhash);
    w.signer.refuse = null;

    const order = await drain(w.restart(), created.id);
    expect(order.state).toBe("RECONCILED");
    expect(world.buildCalls).toBe(2);
    expect(order.legs[0]!.tx).not.toBe(stale);
    expect(order.quote.rebuilds).toBe(1);
    expect(w.chain.landed).toHaveLength(1);
  });

  it("price moved → FAILED with price_moved + a new quote; nothing signed; acceptPrice goes through", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "jupiter");
    const q = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    jupiter.price = 660_000n; // 50¢ → 66¢, far beyond 2% slippage

    const failed = await w.services.machine.create({ userId: user.id, quoteId: q.row.id, idempotencyKey: "pm-1" });
    expect(failed.state).toBe("FAILED");
    const err = parseOrderError(failed.error)!;
    expect(err.code).toBe("price_moved");
    expect(err.message).toBe("Price moved to 67¢"); // all-in average incl. fee
    expect(err.oldShares).toBe("19800000");
    expect(err.newShares).toBe("15000000");
    expect(err.newQuoteId).toBeTruthy();
    expect(w.signer.signCalls).toBe(0);
    expect(w.chain.sendCalls).toBe(0);
    expect(jupiter.buildCalls).toBe(0);
    expect(await getPosition(db.pool, user.id, marketId, "yes")).toBeNull();
    expect(serializeOrder(failed).error).toMatchObject({ code: "price_moved", newQuoteId: err.newQuoteId });

    const retry = await w.services.machine.create({ userId: user.id, quoteId: err.newQuoteId!, idempotencyKey: "pm-2", acceptPrice: true });
    const done = await drain(w.services, retry.id);
    expect(done.state).toBe("RECONCILED");
    expect(done.shares_filled).toBe(15_000_000n);
  });

  it("the venue refusing to build (price moved / minimum size) maps to plain errors", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "jupiter");
    const venueError = (code: string, details: Record<string, unknown>) => Object.assign(new Error("venue says no"), { name: "VenueError", code, venue: "jupiter", details });

    jupiter.buildError = venueError("unavailable", { reason: "price_moved" });
    const a = await buy(w, user, marketId, 10n * USD);
    expect(a.state).toBe("FAILED");
    expect(parseOrderError(a.error)).toMatchObject({ code: "price_moved" });
    expect(parseOrderError(a.error)!.newQuoteId).toBeTruthy();

    jupiter.buildError = venueError("invalid", { reason: "insufficient_funds" });
    const b = await buy(w, user, marketId, 10n * USD);
    expect(parseOrderError(b.error)).toMatchObject({ code: "insufficient_balance", bet: "10000000" });

    jupiter.buildError = null;
    jupiter.quoteError = venueError("min_size", { minMicros: "5000000" });
    const err = await expectApiError(w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 1n * USD }), "invalid");
    expect(err.body.message).toBe("Minimum is $5 for this market.");
  });

  it("insufficient balance → need / balance / bet; running orders hold their money", async () => {
    const { w } = setup();
    const user = await addUser(w, { usdc: 4n * USD, grant: GRANT });
    w.chain.setBalance(user.wallet, JUPUSD_MINT, 6n * USD); // $4 + $6 in the payout token = $10
    const marketId = await addMarket(db.pool, "world");
    expect(await w.services.balance.getAvailable(user.id)).toBe(10n * USD);

    const q = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 22n * USD });
    const err = await expectApiError(w.services.machine.create({ userId: user.id, quoteId: q.row.id, idempotencyKey: "nsf-1" }), "insufficient_balance");
    expect(err.body).toMatchObject({ need: "12000000", balance: "10000000", bet: "22000000", message: "Need $12.00 more" });
    expect(err.status).toBe(402);
    expect(await count("select count(*) as n from orders where user_id = $1", [user.id])).toBe(0);

    // A $6 order in flight (sent, not yet on chain) reserves $6 → a second $6 does not fit in $10.
    w.chain.landOnSend = false;
    const first = await buy(w, user, marketId, 6n * USD);
    expect(first.state).toBe("PLACING");
    expect(await w.services.balance.getAvailable(user.id)).toBe(4n * USD);
    const q2 = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 6n * USD });
    const err2 = await expectApiError(w.services.machine.create({ userId: user.id, quoteId: q2.row.id, idempotencyKey: "nsf-2" }), "insufficient_balance");
    expect(err2.body).toMatchObject({ need: "2000000", balance: "4000000", bet: "6000000" });
  });

  it("over the one-tap limit → NEEDS_SIGNATURE with toSign → /signed continues to RECONCILED", async () => {
    const { w } = setup();
    const user = await addUser(w, { usdc: 500n * USD, grant: { perTrade: 20n * USD, perDay: 1000n * USD } });
    const marketId = await addMarket(db.pool, "world");

    const order = await buy(w, user, marketId, 50n * USD);
    expect(order.state).toBe("NEEDS_SIGNATURE");
    expect(order.quote.needsSignatureReason).toBe("limit_exceeded:per_trade");
    expect(w.signer.signCalls).toBe(0);
    expect(w.chain.sendCalls).toBe(0);
    const wire = serializeOrder(order);
    const toSign = wire.toSign as { base64: string; label: string }[];
    expect(toSign).toHaveLength(1);
    expect(toSign[0]!.label).toBe("Buy");

    // a different transaction signed by the right wallet is rejected
    const other = signWith(user.keypair, venueTx(Keypair.generate().publicKey, user.wallet, Keypair.generate().publicKey));
    await expectApiError(w.services.machine.submitSigned(order.id, [other]), "invalid");
    // the right transaction signed by the wrong key is rejected
    await expectApiError(w.services.machine.submitSigned(order.id, [toSign[0]!.base64]), "invalid");
    expect((await getOrder(db.pool, order.id))!.state).toBe("NEEDS_SIGNATURE");

    const signed = signWith(user.keypair, toSign[0]!.base64);
    const continued = await w.services.machine.submitSigned(order.id, [signed]);
    expect(continued.quote.signedBy).toBe("device");
    const done = await drain(w.services, order.id);
    expect(done.state).toBe("RECONCILED");
    expect(w.signer.signCalls).toBe(0); // the backend signer never touched it
    expect(w.chain.landed).toHaveLength(1);
    expect((await eventStates(db.pool, order.id)).filter((s, i, a) => s !== a[i - 1])).toEqual(["ACCEPTED", "NEEDS_SIGNATURE", "PLACING", "FILLED", "RECONCILED"]);
    // posting the same signature again changes nothing
    expect((await w.services.machine.submitSigned(order.id, [signed])).state).toBe("RECONCILED");
    expect(w.chain.landed).toHaveLength(1);
  });

  it("rolling 24h limit: the order that crosses it falls back to the device; device-signed spend is not counted", async () => {
    const { w } = setup();
    const user = await addUser(w, { usdc: 500n * USD, grant: { perTrade: 20n * USD, perDay: 25n * USD } });
    const marketId = await addMarket(db.pool, "world");
    const a = await drain(w.services, (await buy(w, user, marketId, 15n * USD)).id);
    expect(a.state).toBe("RECONCILED");
    expect(a.quote.signedBy).toBe("session");
    const b = await buy(w, user, marketId, 15n * USD); // 15 + 15 > 25
    expect(b.state).toBe("NEEDS_SIGNATURE");
    expect(b.quote.needsSignatureReason).toBe("limit_exceeded:per_day");
    await w.services.machine.submitSigned(b.id, [signWith(user.keypair, b.legs[0]!.tx)]);
    expect((await drain(w.services, b.id)).state).toBe("RECONCILED");
    const c = await buy(w, user, marketId, 10n * USD); // 15 (session) + 10 ≤ 25
    expect((await drain(w.services, c.id)).quote.signedBy).toBe("session");
  });

  it("no signer available → NEEDS_SIGNATURE; a signer refusal mid-flight also falls back to the device", async () => {
    const { w } = setup();
    const user = await addUser(w);
    const marketId = await addMarket(db.pool, "world");
    w.signer.enabled = false;
    const a = await buy(w, user, marketId, 10n * USD);
    expect(a.state).toBe("NEEDS_SIGNATURE");

    w.signer.enabled = true;
    w.signer.refuse = new SignerRefused("program X is not on the allowlist");
    const b = await buy(w, user, marketId, 10n * USD);
    expect(b.state).toBe("NEEDS_SIGNATURE");
    expect(b.legs[0]!.signedTx).toBeUndefined();
    expect(w.chain.sendCalls).toBe(0);
  });

  it("routes a buy to the best verified venue, never to an unverified one; the sell goes back to the held venue", async () => {
    const { w, jupiter, world, pmAmm } = setup();
    const user = await addUser(w, { grant: GRANT });
    const mJup = await addMarket(db.pool, "jupiter");
    const mWorld = await addMarket(db.pool, "world");
    const mUnverified = await addMarket(db.pool, "pm_amm");
    await groupMarkets(db.pool, [{ marketId: mJup }, { marketId: mWorld }, { marketId: mUnverified, verifiedBy: null }]);
    jupiter.price = 500_000n;
    world.price = 400_000n; // better
    pmAmm.price = 100_000n; // best by far, but its "same" verdict was never verified

    const q = await w.services.quotes.quote({ userId: user.id, marketId: mJup, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(q.row.venue_id).toBe("world");
    expect(pmAmm.quoteCalls).toBe(0);
    expect((q.row.candidates as { venue: string }[]).map((c) => c.venue).sort()).toEqual(["jupiter", "world"]);
    const bought = await drain(w.services, (await w.services.machine.create({ userId: user.id, quoteId: q.row.id, idempotencyKey: "route-buy" })).id);
    expect(bought.state).toBe("RECONCILED");
    expect(bought.venue_id).toBe("world");
    const pos = (await getPosition(db.pool, user.id, mJup, "yes"))!;
    expect(pos.venue_id).toBe("world");
    expect(pos.shares).toBe(24_750_000n);

    // Now the other venue would pay more for the shares — the sell must still go to the venue that holds them.
    jupiter.bid = 900_000n;
    world.bid = 600_000n;
    const sq = await w.services.quotes.quote({ userId: user.id, marketId: mJup, outcome: "yes", side: "sell", shares: 10n * USD });
    expect(sq.row.venue_id).toBe("world");
    expect(sq.row.usd_micros).toBe(5_940_000n); // 10 × 60¢ − 1%
    expect(sq.profit).toBe(5_940_000n - (10n * USD * 10n * USD) / 24_750_000n); // proceeds − cost basis of 10 shares
    const sold = await drain(w.services, (await w.services.machine.create({ userId: user.id, quoteId: sq.row.id, idempotencyKey: "route-sell" })).id);
    expect(sold.state).toBe("RECONCILED");
    expect(sold.venue_id).toBe("world");
    expect(world.buildCalls).toBe(2);
    expect(jupiter.buildCalls).toBe(0);
    const after = (await getPosition(db.pool, user.id, mJup, "yes"))!;
    const basis = (10n * USD * 10n * USD) / 24_750_000n;
    expect(after).toMatchObject({ venue_id: "world", shares: 14_750_000n, cost_micros: 10n * USD - basis, realized_pnl_micros: 5_940_000n - basis });

    // adding to the position also stays on the held venue, even if another is cheaper now
    jupiter.price = 100_000n;
    const again = await w.services.quotes.quote({ userId: user.id, marketId: mJup, outcome: "yes", side: "buy", usd: 5n * USD });
    expect(again.row.venue_id).toBe("world");

    // selling more than is held is refused
    await expectApiError(w.services.quotes.quote({ userId: user.id, marketId: mJup, outcome: "yes", side: "sell", shares: 99n * USD }), "invalid");
    await expectApiError(w.services.quotes.quote({ userId: user.id, marketId: mJup, outcome: "no", side: "sell", shares: 1n * USD }), "invalid");
  });

  it("partial fill → PARTIAL (position holds the part) → the rest arrives → RECONCILED", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    world.fills = [
      { state: "pending", sharesFilled: 0n, usdFilled: 0n },
      { state: "partial", sharesFilled: 8n * USD, usdFilled: 4n * USD },
      { state: "partial", sharesFilled: 8n * USD, usdFilled: 4n * USD },
      { state: "filled", sharesFilled: 19n * USD, usdFilled: 10n * USD },
    ];
    const created = await buy(w, user, marketId, 10n * USD);
    let order = created;
    for (let i = 0; i < 10 && order.state !== "PARTIAL"; i++) order = (await w.services.machine.advance(created.id))!;
    expect(order.state).toBe("PARTIAL");
    expect(order.shares_filled).toBe(8n * USD);
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!).toMatchObject({ shares: 8n * USD, cost_micros: 4n * USD });

    order = await drain(w.services, created.id);
    expect(order.state).toBe("RECONCILED");
    expect(order.shares_filled).toBe(19n * USD);
    expect(order.usd_filled_micros).toBe(10n * USD);
    // the delta was booked once, not the total twice
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!).toMatchObject({ shares: 19n * USD, cost_micros: 10n * USD });
  });

  it("partial fill that never completes → RECONCILED with what filled; the rest is free again", async () => {
    const { w, world } = setup({ partialGraceMs: -1 });
    const user = await addUser(w, { usdc: 10n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    world.fills = [{ state: "partial", sharesFilled: 8n * USD, usdFilled: 4n * USD }];
    const order = await drain(w.services, (await buy(w, user, marketId, 10n * USD)).id);
    expect(order.state).toBe("RECONCILED");
    expect(order.shares_filled).toBe(8n * USD);
    expect(order.usd_filled_micros).toBe(4n * USD);
    expect(order.avg_price_micros).toBe(500_000n);
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!.shares).toBe(8n * USD);
    expect((await eventStates(db.pool, order.id)).filter((s, i, a) => s !== a[i - 1])).toEqual(["ACCEPTED", "PLACING", "PARTIAL", "RECONCILED"]);
    // nothing is reserved any more
    w.chain.setBalance(user.wallet, USDC_MINT, 6n * USD);
    await w.services.balance.invalidate(user.id);
    expect(await w.services.balance.getAvailable(user.id)).toBe(6n * USD);
  });

  it("the venue fails to fill after the transaction landed → FAILED → REFUNDING → REFUNDED, no position", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    world.fills = [{ state: "failed", sharesFilled: 0n, usdFilled: 0n, error: "keeper could not fill" }];
    const order = await drain(w.services, (await buy(w, user, marketId, 10n * USD)).id);
    expect(order.state).toBe("REFUNDED");
    expect(parseOrderError(order.error)!.code).toBe("unavailable");
    expect(order.shares_filled).toBe(0n);
    expect(await getPosition(db.pool, user.id, marketId, "yes")).toBeNull();
    expect((await eventStates(db.pool, order.id)).filter((s, i, a) => s !== a[i - 1])).toEqual(["ACCEPTED", "PLACING", "FAILED", "REFUNDING", "REFUNDED"]);
    expect(await w.services.balance.getAvailable(user.id)).toBe(100n * USD); // reservation released
    // terminal: more passes change nothing
    expect((await w.services.machine.advance(order.id))!.state).toBe("REFUNDED");
  });

  it("a transaction that reverts on chain → FAILED (nothing left the wallet), stays FAILED", async () => {
    const { w } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    w.chain.landOnSend = false;
    const created = await buy(w, user, marketId, 10n * USD);
    w.chain.statuses.set(created.legs[0]!.signature!, { state: "failed", error: "custom program error: 0x1771" });
    const order = await drain(w.services, created.id);
    expect(order.state).toBe("FAILED");
    expect(await claimOrder(db.pool, order.id, 1_000)).toBeNull(); // the worker does not pick it up again
  });

  it("region, closed market, expired quote, someone else's quote", async () => {
    const { w, world } = setup();
    world.blocked = ["US"];
    const us = await addUser(w, { region: "US-NY" });
    const vn = await addUser(w, { region: "VN" });
    const marketId = await addMarket(db.pool, "world");
    await expectApiError(w.services.quotes.quote({ userId: us.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD }), "region_blocked");
    const q = await w.services.quotes.quote({ userId: vn.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });

    await expectApiError(w.services.machine.create({ userId: us.id, quoteId: q.row.id, idempotencyKey: "x" }), "not_found");
    await db.pool.query("update quotes set expires_at = now() - interval '1 second' where id = $1", [q.row.id]);
    await expectApiError(w.services.machine.create({ userId: vn.id, quoteId: q.row.id, idempotencyKey: "x" }), "quote_expired");

    const closed = await addMarket(db.pool, "world", { status: "closed" });
    await expectApiError(w.services.quotes.quote({ userId: vn.id, marketId: closed, outcome: "yes", side: "buy", usd: 10n * USD }), "market_closed");
  });

  it("the worker loop claims and finishes orders by itself (FOR UPDATE SKIP LOCKED)", async () => {
    const { w } = setup({ inlineAdvanceMs: 0 });
    // park whatever earlier tests deliberately left unfinished (they belong to other fake chains)
    await db.pool.query("update orders set locked_until = now() + interval '1 hour' where state not in ('RECONCILED','REFUNDED')");
    const user = await addUser(w, { usdc: 1000n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    const orders = await Promise.all([1, 2, 3, 4].map((i) => buy(w, user, marketId, 10n * USD, `loop-${i}`)));
    // two workers racing over the same rows
    const second = w.restart();
    for (let i = 0; i < 40; i++) {
      await Promise.all([w.services.machine.tick(), second.machine.tick()]);
      const left = await count("select count(*) as n from orders where user_id = $1 and state <> 'RECONCILED'", [user.id]);
      if (left === 0) break;
    }
    for (const o of orders) expect((await getOrder(db.pool, o.id))!.state).toBe("RECONCILED");
    expect(w.chain.landed).toHaveLength(4); // each order landed exactly once
    expect(w.signer.signCalls).toBe(4);
    expect((await getPosition(db.pool, user.id, marketId, "yes"))!.cost_micros).toBe(40n * USD);
  });
});

describe("withdraw", () => {
  it("always returns toSign; backend signers refuse it; /signed broadcasts once and records", async () => {
    const { w } = setup();
    const user = await addUser(w, { usdc: 50n * USD, grant: GRANT });
    const to = Keypair.generate().publicKey.toBase58();

    await expectApiError(w.services.withdraw.create({ userId: user.id, amount: 80n * USD, toAddress: to }), "insufficient_balance");
    await expectApiError(w.services.withdraw.create({ userId: user.id, amount: 5n * USD, toAddress: "not-an-address" }), "invalid");

    const intent = await w.services.withdraw.create({ userId: user.id, amount: 20n * USD, toAddress: to });
    expect(intent.toSign.label).toBe("Withdraw");
    expect(w.signer.signCalls).toBe(0);

    // The real Privy signer path refuses this transaction before Privy is ever called, and audits it.
    let privyCalls = 0;
    // (even with one-tap real money on)
    const privy = new PrivySigner(db.pool, { signTransaction: async () => (privyCalls++, "") }, async () => [], { realMoney: true });
    expect((await privy.canSign(user.id)).ok).toBe(true);
    await expect(privy.sign(user.id, user.wallet, intent.toSign.base64, [])).rejects.toBeInstanceOf(SignerRefused);
    expect(privyCalls).toBe(0);
    expect(await count("select count(*) as n from audit_log where user_id = $1 and action = 'sign_refused'", [user.id])).toBe(1);

    // tampered: same wallet signs a different withdrawal
    const { buildWithdrawTx } = await import("../src/withdraw.js");
    const tampered = signWith(user.keypair, buildWithdrawTx(user.wallet, to, 49n * USD, Keypair.generate().publicKey.toBase58()));
    await expectApiError(w.services.withdraw.signed(intent.id, tampered), "invalid");
    await expectApiError(w.services.withdraw.signed(intent.id, intent.toSign.base64), "invalid"); // unsigned
    expect(w.chain.sendCalls).toBe(0);

    const signed = signWith(user.keypair, intent.toSign.base64);
    const res = await w.services.withdraw.signed(intent.id, signed);
    expect(res.status).toBe("done");
    expect(res.tx).toBe(w.chain.landed[0]);
    const again = await w.services.withdraw.signed(intent.id, signed);
    expect(again).toEqual(res);
    expect(w.chain.sendCalls).toBe(1);
    const row = (await db.pool.query("select status, tx, amount_micros from withdrawals where id = $1", [intent.id])).rows[0];
    expect(row).toMatchObject({ status: "done", tx: res.tx, amount_micros: 20n * USD });
    expect(await count("select count(*) as n from audit_log where user_id = $1 and action = 'withdraw_sent'", [user.id])).toBe(1);
  });
});

describe("crew markets, redeem, sweep, chart", () => {
  it("creates a Yes/No crew market: rows + a seed order that opens the market when it lands", async () => {
    const { w, pmAmm } = setup();
    const user = await addUser(w, { grant: GRANT });
    const req = {
      question: "Will Fi learn to wink with both eyes by Friday?",
      answers: "yes_no" as const,
      category: "crew" as const,
      yesIf: "Fi winks with both eyes on camera",
      settledBy: { kind: "price_feed" as const, symbol: "BTC", op: ">" as const, value: "50000" },
      tradingStops: new Date(Date.now() + 86_400_000).toISOString(),
      resultBy: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      startingOddsPct: 30,
      seed: (20n * USD).toString(),
      bond: (5n * USD).toString(), // an older client: ignored, no bond since D6
      visibility: "everyone" as const,
      tagged: [],
    };
    const r = await w.services.crew.createMarkets({ userId: user.id, req, idempotencyKey: "crew-1" });
    const again = await w.services.crew.createMarkets({ userId: user.id, req, idempotencyKey: "crew-1" });
    expect(again.order.id).toBe(r.order.id);
    expect(again.marketIds).toEqual(r.marketIds);
    expect(pmAmm.crewBuilds).toBe(1);
    expect(r.marketIds).toHaveLength(1);

    const order = await drain(w.services, r.order.id);
    expect(order.state).toBe("RECONCILED");
    expect(order.quote.kind).toBe("crew_create");
    const m = (await db.pool.query("select m.status, m.yes_price_micros, m.venue_id, m.meta, e.creator_user_id, e.status as event_status, p.onchain_address, p.create_tx, p.seed_micros, p.bond_micros, p.initial_price_bps from markets m join events e on e.id = m.event_id join pm_amm_markets p on p.market_id = m.id where m.id = $1", [r.marketIds[0]])).rows[0];
    expect(m).toMatchObject({ status: "open", event_status: "open", venue_id: "pm_amm", yes_price_micros: 300_000n, creator_user_id: user.id, seed_micros: 20n * USD, bond_micros: 0n, initial_price_bps: 3000 });
    expect(m.create_tx).toBe(w.chain.landed[0]);
    expect(m.onchain_address).toBe(m.meta.marketAddress);
    expect(m.meta.pending).toBeUndefined();
    // The collateral is recorded from the start: the app hides crew markets in an earlier (devnet test) collateral.
    expect(m.meta.collateralMint).toBe(USDC_MINT);
    expect(await getPosition(db.pool, user.id, r.marketIds[0]!, "yes")).toBeNull(); // a seed is liquidity, not a bet
    // The chart starts at the starting odds.
    expect((await db.pool.query("select yes_price_micros from price_points where market_id = $1", [r.marketIds[0]])).rows).toEqual([{ yes_price_micros: 300_000n }]);

    // liquidity quote + add
    const lq = await w.services.crew.liquidityQuote(r.marketIds[0]!, 10n * USD);
    expect(lq).toMatchObject({ pool: "100000000", poolAfter: "110000000", feeSharePct: 25 });
    const add = await drain(w.services, (await w.services.crew.addLiquidity({ userId: user.id, marketId: r.marketIds[0]!, usd: 10n * USD, idempotencyKey: "liq-1" })).id);
    expect(add.state).toBe("RECONCILED");
    expect((await db.pool.query("select amount_micros from liquidity_positions where user_id = $1", [user.id])).rows[0].amount_micros).toBe(30n * USD);

    // resolve: refused while trading is open; signed by the creator's signer afterwards; idempotent
    await expectApiError(w.services.crew.resolve(r.marketIds[0]!, "yes"), "invalid");
    await db.pool.query("update markets set close_time = now() - interval '1 minute' where id = $1", [r.marketIds[0]]);
    const res = await w.services.crew.resolve(r.marketIds[0]!, "yes");
    expect(res.tx).toBe(w.chain.landed.at(-1));
    expect(await w.services.crew.resolve(r.marketIds[0]!, "yes")).toEqual(res);
    expect((await db.pool.query("select outcome, resolved_tx from pm_amm_markets where market_id = $1", [r.marketIds[0]])).rows[0]).toEqual({ outcome: "yes", resolved_tx: res.tx });
  });

  it("multiple choice: one event, one market per answer; a failed create cancels the placeholders", async () => {
    const { w } = setup();
    const user = await addUser(w, { grant: GRANT });
    const base = { question: "Who wins the office chess cup?", category: "crew" as const, yesIf: "Announced winner", settledBy: { kind: "price_feed" as const, symbol: "BTC", op: ">" as const, value: "50000" }, tradingStops: new Date(Date.now() + 86_400_000).toISOString(), resultBy: new Date(Date.now() + 2 * 86_400_000).toISOString(), startingOddsPct: 50, seed: (30n * USD).toString(), visibility: "everyone" as const, tagged: [] };
    const ok = await w.services.crew.createMarkets({ userId: user.id, req: { ...base, answers: ["An", "Binh", "Chi"] }, idempotencyKey: "multi-1" });
    expect(ok.marketIds).toHaveLength(3);
    expect((await drain(w.services, ok.order.id)).state).toBe("RECONCILED");
    const rows = (await db.pool.query("select title, status, sort_order from markets where event_id = $1 order by sort_order", [ok.eventId])).rows;
    expect(rows.map((r) => r.title)).toEqual(["An", "Binh", "Chi"]);
    expect(rows.every((r) => r.status === "open")).toBe(true);

    w.chain.landOnSend = false;
    const bad = await w.services.crew.createMarkets({ userId: user.id, req: { ...base, answers: "yes_no" }, idempotencyKey: "multi-2" });
    w.chain.statuses.set((await getOrder(db.pool, bad.order.id))!.legs[0]!.signature!, { state: "failed", error: "boom" });
    expect((await drain(w.services, bad.order.id)).state).toBe("FAILED");
    expect((await db.pool.query("select status from markets where id = $1", [bad.marketIds[0]])).rows[0].status).toBe("cancelled");

    await expectApiError(w.services.crew.createMarkets({ userId: user.id, req: { ...base, answers: ["only one"] }, idempotencyKey: "multi-3" }), "invalid");
    await expectApiError(w.services.crew.createMarkets({ userId: user.id, req: { ...base, answers: "yes_no", seed: (5000n * USD).toString() }, idempotencyKey: "multi-4" }), "insufficient_balance");
  });

  it("redeem signs through the user's signer and returns the tx; null when there is nothing to collect", async () => {
    const { w, world } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    expect(await w.services.redeem.redeem({ userId: user.id, marketId, outcome: "yes" })).toEqual({ tx: null });
    world.redeemable = true;
    const res = await w.services.redeem.redeem({ userId: user.id, marketId, outcome: "yes" });
    expect(res.tx).toBe(w.chain.landed[0]);
    expect(await count("select count(*) as n from audit_log where user_id = $1 and action = 'redeem_sent'", [user.id])).toBe(1);
    // a retry after the claim landed (the keeper's first call timed out) answers with that claim, sends nothing
    expect(await w.services.redeem.redeem({ userId: user.id, marketId, outcome: "yes" })).toEqual({ tx: res.tx });
    expect(w.chain.landed).toHaveLength(1);
    // no one-tap signer → a clear error, not a silent skip
    world.redeemable = true;
    w.signer.enabled = false;
    await expectApiError(w.services.redeem.redeem({ userId: user.id, marketId, outcome: "yes" }), "unavailable");
  });

  it("sweep swaps the payout token back to USDC through the swap provider; null when there is none", async () => {
    const { w } = setup();
    const user = await addUser(w, { grant: GRANT });
    expect(await w.services.sweep.sweep(user.id)).toEqual({ tx: null });
    w.chain.setBalance(user.wallet, JUPUSD_MINT, 7n * USD);
    const res = await w.services.sweep.sweep(user.id);
    expect(res.tx).toBeTruthy();
    expect(w.swap.executed).toHaveLength(1);
    expect(await count("select count(*) as n from audit_log where user_id = $1 and action in ('sweep_sent','sweep_done')", [user.id])).toBe(2);
  });

  it("chart: falls back to the venue's history and caches it in price_points", async () => {
    const { w, world } = setup();
    const marketId = await addMarket(db.pool, "world");
    const now = Date.now();
    world.history = [
      { ts: now - 3_000_000, yesPrice: 500_000n },
      { ts: now - 2_000_000, yesPrice: 550_000n },
      { ts: now - 1_000_000, yesPrice: 640_000n },
    ];
    const first = await w.services.chart.chart(marketId, "1H");
    expect(first.points.map((p) => p.c)).toEqual([50, 55, 64]);
    expect(first.points[0]!.t).toBe(now - 3_000_000);
    expect(await count("select count(*) as n from price_points where market_id = $1", [marketId])).toBe(3);
    world.history = [];
    expect((await w.services.chart.chart(marketId, "1H")).points).toHaveLength(3); // served from the table now
    await expectApiError(w.services.chart.chart(marketId, "5Y"), "invalid");
  });

  it("pm-AMM fill: stores the pool's new price (read back from the venue) as a chart point", async () => {
    const { w, pmAmm } = setup();
    const user = await addUser(w, { grant: GRANT });
    const marketId = await addMarket(db.pool, "pm_amm");
    pmAmm.live = { yes: 612_000n, no: 388_000n };
    const order = await drain(w.services, (await buy(w, user, marketId, 10n * USD)).id);
    expect(order.state).toBe("RECONCILED");
    const pts = (await db.pool.query("select yes_price_micros from price_points where market_id = $1", [marketId])).rows;
    expect(pts).toEqual([{ yes_price_micros: 612_000n }]);
    expect((await db.pool.query("select yes_price_micros, no_price_micros from markets where id = $1", [marketId])).rows[0]).toEqual({ yes_price_micros: 612_000n, no_price_micros: 388_000n });
    // Other venues: no extra read, no point.
    const { w: w2, world } = setup();
    const u2 = await addUser(w2, { grant: GRANT });
    const other = await addMarket(db.pool, "world");
    world.live = { yes: 700_000n, no: 300_000n };
    expect((await drain(w2.services, (await buy(w2, u2, other, 10n * USD)).id)).state).toBe("RECONCILED");
    expect(await count("select count(*) as n from price_points where market_id = $1", [other])).toBe(0);
  });

  it("pm-AMM chart: carries the last price before the range to its start and ends at the current price", async () => {
    const { w } = setup();
    const marketId = await addMarket(db.pool, "pm_amm");
    await db.pool.query("update markets set yes_price_micros = 640000 where id = $1", [marketId]);
    await db.pool.query("insert into price_points (market_id, ts, yes_price_micros) values ($1, now() - interval '3 hours', 500000), ($1, now() - interval '30 minutes', 640000)", [marketId]);
    const before = Date.now();
    const { points } = await w.services.chart.chart(marketId, "1H");
    expect(points.map((p) => p.c)).toEqual([50, 64, 64]);
    expect(points[0]!.t).toBeGreaterThanOrEqual(before - 3_600_000 - 1000);
    expect(points[0]!.t).toBeLessThanOrEqual(Date.now() - 3_600_000);
    expect(points[2]!.t).toBeGreaterThanOrEqual(before);
    // Closed market: no "now" point; ALL has no carry-forward.
    await db.pool.query("update markets set status = 'closed' where id = $1", [marketId]);
    expect((await w.services.chart.chart(marketId, "ALL")).points.map((p) => p.c)).toEqual([50, 64]);
    // A brand-new open market with only its starting price still draws a line.
    const fresh = await addMarket(db.pool, "pm_amm");
    await db.pool.query("update markets set yes_price_micros = 300000 where id = $1", [fresh]);
    await db.pool.query("insert into price_points (market_id, ts, yes_price_micros) values ($1, now() - interval '1 minute', 300000)", [fresh]);
    expect((await w.services.chart.chart(fresh, "1D")).points.map((p) => p.c)).toEqual([30, 30]);
  });
});

describe("HTTP API", () => {
  it("guards with x-internal-key, speaks camelCase JSON with string money, maps errors to ApiErrorBody", async () => {
    const { w } = setup();
    const user = await addUser(w, { usdc: 30n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "world");
    const app = createApp({ internalKey: "test-key", ...w.services, health: async () => ({ ok: true }) });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown, key: string | null = "test-key") => {
      const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(key ? { "x-internal-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    try {
      expect((await call("GET", "/internal/health", undefined, null)).json).toEqual({ ok: true });
      expect((await call("GET", `/internal/balance/${user.id}`, undefined, null)).status).toBe(401);
      expect((await call("GET", `/internal/balance/${user.id}`, undefined, "wrong")).json.code).toBe("unauthorized");
      expect((await call("GET", `/internal/balance/${user.id}`)).json).toEqual({ available: "30000000" });
      expect((await call("GET", "/internal/nope")).status).toBe(404);

      const bad = await call("POST", "/internal/quote", { userId: user.id, marketId, outcome: "maybe", side: "buy", usd: "10000000" });
      expect(bad.status).toBe(400);
      expect(bad.json.code).toBe("invalid");
      expect((await call("POST", "/internal/quote", { userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10.5 })).status).toBe(400);

      const q = await call("POST", "/internal/quote", { userId: user.id, marketId, outcome: "yes", side: "buy", usd: "10000000" });
      expect(q.status).toBe(200);
      expect(q.json).toMatchObject({ marketId, userId: user.id, outcome: "yes", side: "buy", usdMicros: "10000000", shares: "19800000", payout: "19800000", feeMicros: "100000" });
      expect(typeof q.json.etaSeconds).toBe("number");
      expect(q.json.expiresAt).toMatch(/^\d{4}-/);

      const o = await call("POST", "/internal/orders", { userId: user.id, quoteId: q.json.id, idempotencyKey: "http-1" });
      expect(o.status).toBe(200);
      expect(o.json).toMatchObject({ userId: user.id, marketId, side: "buy", usdMicros: "10000000", sharesEst: "19800000", kind: "trade" });
      await drain(w.services, o.json.id);
      const got = await call("GET", `/internal/orders/${o.json.id}`);
      expect(got.json).toMatchObject({ id: o.json.id, state: "RECONCILED", sharesFilled: "19800000", error: null });
      expect(got.json.legs[0].signature).toBeTruthy();
      expect(got.json.quote).toBeUndefined();

      const big = await call("POST", "/internal/quote", { userId: user.id, marketId, outcome: "yes", side: "buy", usd: "500000000" });
      const nsf = await call("POST", "/internal/orders", { userId: user.id, quoteId: big.json.id, idempotencyKey: "http-2" });
      expect(nsf.status).toBe(402);
      expect(nsf.json).toMatchObject({ code: "insufficient_balance", bet: "500000000" });

      const wd = await call("POST", "/internal/withdraw", { userId: user.id, amount: "1000000", toAddress: Keypair.generate().publicKey.toBase58() });
      expect(wd.json.toSign.base64).toBeTruthy();
      const chart = await call("GET", `/internal/chart?marketId=${marketId}&range=1D`);
      expect(chart.json).toEqual({ points: [] });
      expect((await call("POST", "/internal/sweep", { userId: user.id })).json).toEqual({ tx: null });
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
    }
  });
});

describe("market size bounds and all-in fee label", () => {
  it("rejects buys outside markets.meta min/max with a clean invalid, before any venue call; create re-checks", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { usdc: 2_000n * USD, grant: GRANT });
    const marketId = await addMarket(db.pool, "jupiter");
    await db.pool.query(`update markets set meta = meta || '{"minUsdMicros":"5000000","maxUsdMicros":"1000000000"}'::jsonb where id = $1`, [marketId]);

    const low = await expectApiError(w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 4_990_000n }), "invalid");
    expect(low.body.message).toBe("Minimum is $5 for this market.");
    const high = await expectApiError(w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 1_000_000_001n }), "invalid");
    expect(high.body.message).toBe("Maximum is $1000 for this market.");
    expect(jupiter.quoteCalls).toBe(0);

    const ok = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 5n * USD });
    expect(ok.row.usd_micros).toBe(5n * USD);
    // The market's minimum rises after the quote: the order is refused, nothing is created.
    await db.pool.query(`update markets set meta = meta || '{"minUsdMicros":"6000000"}'::jsonb where id = $1`, [marketId]);
    await expectApiError(w.services.machine.create({ userId: user.id, quoteId: ok.row.id, idempotencyKey: `min-${Math.random()}` }), "invalid");
    expect(await count("select count(*) as n from orders where quote_id = $1", [ok.row.id])).toBe(0);
  });

  it("labels the fee 'estimated' when the venue had to estimate it (no wallet)", async () => {
    const { w, jupiter } = setup();
    const user = await addUser(w, { usdc: 100n * USD });
    const marketId = await addMarket(db.pool, "jupiter");
    const real = jupiter.quote.bind(jupiter);
    jupiter.quote = async (req) => {
      const q = await real(req);
      return { ...q, payload: { ...q.payload, feeEstimated: true } };
    };
    const est = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(est.breakdown[0]).toEqual({ label: "Trading fee (estimated)", amount: est.row.fee_micros });
    expect(est.row.fee_micros).toBe(100_000n); // inside usd: shares = (10 − 0.10) / 0.50
    expect(est.row.shares).toBe(19_800_000n);
    jupiter.quote = real;
    const firm = await w.services.quotes.quote({ userId: user.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(firm.breakdown[0]!.label).toBe("Trading fee");
  });
});
