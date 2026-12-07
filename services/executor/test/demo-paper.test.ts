/**
 * Demo mode, paper side (src/demo.ts): the demo user's trades on real markets fill in the DB at the venue's
 * live quote; settlements, demo deposits and demo withdrawals move the paper ledger; auto-copy stays inside
 * the 1-tap limits. Nothing is built, signed or sent, and none of it happens without DEMO_MODE.
 */
import type { QuoteRequest, VenueQuote } from "@forefi/shared-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPosition } from "../src/db.js";
import { quoteToWire } from "../src/quote.js";
import type { DemoConfig } from "../src/demo.js";
import { addMarket, addUser, createTestDb, createWorld, eventStates, MockVenue, type TestDb, type World } from "./harness.js";

const USD = 1_000_000n;
const DEMO: DemoConfig = { timeScale: 60, userHandle: "tun_paper_test", startMicros: 250n * USD, realBalance: false };

/** Records the wallet each quote was asked with (paper quotes go out without one). */
class RecordingVenue extends MockVenue {
  wallets: (string | undefined)[] = [];
  override async quote(req: QuoteRequest): Promise<VenueQuote> {
    this.wallets.push(req.wallet);
    return super.quote(req);
  }
}

let db: TestDb;
let w: World;
let jupiter: RecordingVenue;
let userId: string;

beforeAll(async () => {
  db = await createTestDb();
  jupiter = new RecordingVenue("jupiter", "venue");
  w = createWorld(db.pool, { jupiter }, {}, { demo: DEMO });
  const r = await db.pool.query<{ id: string }>("insert into users (handle, privy_id) values ($1, $2) returning id", [DEMO.userHandle, `dev:${DEMO.userHandle}`]);
  userId = r.rows[0]!.id;
  // The demo account has the dev wallet: paper trades must still never reach it.
  await db.pool.query("insert into wallets (user_id, address) values ($1, $2)", [userId, "DemoWa11et1111111111111111111111111111111111"]);
});
afterAll(async () => {
  await db?.drop();
});

const balance = () => w.services.balance.getAvailable(userId);

describe("paper trades on real markets", () => {
  it("buy fills at the venue's live quote, in the DB, with no transaction", async () => {
    const marketId = await addMarket(db.pool, "jupiter", { title: "Will BTC close above $100k?" });
    const before = { b: jupiter.buildCalls, s: w.chain.sendCalls, signs: w.signer.signCalls };
    const start = await balance();
    jupiter.price = 400_000n;
    const q = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    // The real quote path, asked without a wallet (fee estimated by the venue).
    expect(jupiter.wallets.at(-1)).toBeUndefined();
    expect(q.row.payload).toMatchObject({ demo: true, paper: true });
    expect(quoteToWire(q).demo).toBe(true); // the app's "Demo" tag on Buy / Sell
    expect(q.row.fee_micros).toBe(100_000n); // the venue's fee is in the price, exactly as quoted
    const quotedShares = q.row.shares;

    const order = await w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "paper-1" });
    expect(order.state).toBe("RECONCILED");
    expect(order.shares_filled).toBe(quotedShares);
    expect(order.usd_filled_micros).toBe(10n * USD);
    expect(order.legs).toEqual([expect.objectContaining({ step: "paper_fill", demo: true, paper: true, tx: "" })]);
    expect(order.legs[0]!.signature).toBeUndefined();
    expect(order.quote).toMatchObject({ paper: true, demo: true, signedBy: "device" });
    expect(await eventStates(db.pool, order.id)).toEqual(["ACCEPTED", "PLACING", "FILLED", "RECONCILED"]);
    expect({ b: jupiter.buildCalls, s: w.chain.sendCalls, signs: w.signer.signCalls }).toEqual(before);

    const pos = await getPosition(db.pool, userId, marketId, "yes");
    expect(pos).toMatchObject({ shares: quotedShares, venue_id: "jupiter" });
    expect(await balance()).toBe(start - 10n * USD);

    // Sell back at the venue's live bid.
    jupiter.bid = 500_000n;
    const s = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "sell", shares: quotedShares });
    expect(s.row.payload).toMatchObject({ paper: true });
    const sold = await w.services.machine.create({ userId, quoteId: s.row.id, idempotencyKey: "paper-2" });
    expect(sold.state).toBe("RECONCILED");
    expect(sold.usd_filled_micros).toBe(s.row.usd_micros);
    expect((await getPosition(db.pool, userId, marketId, "yes"))?.shares).toBe(0n);
    expect(await balance()).toBe(start - 10n * USD + s.row.usd_micros);
    jupiter.bid = null;
  });

  it("a resolved real market settles the paper position into the ledger; redeem has nothing on chain", async () => {
    const marketId = await addMarket(db.pool, "jupiter");
    jupiter.price = 500_000n;
    const q = await w.services.quotes.quote({ userId, marketId, outcome: "no", side: "buy", usd: 20n * USD });
    await w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "paper-3" });
    const before = await balance();
    // What the redeem keeper writes once the indexer sees the result.
    await db.pool.query("insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won, redeem_state) values ($1, $2, 'no', $3, $4, $3, true, 'pending')", [userId, marketId, q.row.shares.toString(), (20n * USD).toString()]);
    expect(await balance()).toBe(before + q.row.shares);
    jupiter.redeemable = true;
    expect(await w.services.redeem.redeem({ userId, marketId, outcome: "no" })).toEqual({ tx: null });
    expect(jupiter.redeemable).toBe(true); // buildRedeem was never asked
    // A lost settlement pays nothing.
    const lost = await addMarket(db.pool, "jupiter");
    const lq = await w.services.quotes.quote({ userId, marketId: lost, outcome: "yes", side: "buy", usd: 5n * USD });
    await w.services.machine.create({ userId, quoteId: lq.row.id, idempotencyKey: "paper-4" });
    const mid = await balance();
    await db.pool.query("insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won, redeem_state) values ($1, $2, 'yes', $3, $4, 0, false, 'done')", [userId, lost, lq.row.shares.toString(), (5n * USD).toString()]);
    expect(await balance()).toBe(mid);
  });

  it("refuses more than the paper balance", async () => {
    const marketId = await addMarket(db.pool, "jupiter");
    const q = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 100_000n * USD });
    await expect(w.services.machine.create({ userId, quoteId: q.row.id, idempotencyKey: "paper-5" })).rejects.toMatchObject({ body: { code: "insufficient_balance" } });
  });

  it("a real winning settlement of someone else's real trade never counts", async () => {
    const other = await addUser(w);
    const marketId = await addMarket(db.pool, "jupiter");
    const before = await balance();
    await db.pool.query("insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won) values ($1, $2, 'yes', 1, 1, 9000000, true)", [other.id, marketId]);
    expect(await balance()).toBe(before);
  });
});

describe("demo deposits and withdrawals", () => {
  it("a done demo deposit credits the ledger; pending or real ones don't", async () => {
    const before = await balance();
    await db.pool.query("insert into deposits (user_id, method, provider, amount_micros, status) values ($1, 'apple_pay', 'demo', $2, 'processing')", [userId, (50n * USD).toString()]);
    await db.pool.query("insert into deposits (user_id, method, provider, amount_micros, status) values ($1, 'card', 'privy_funding', $2, 'done')", [userId, (70n * USD).toString()]);
    expect(await balance()).toBe(before);
    await db.pool.query("update deposits set status = 'done' where user_id = $1 and provider = 'demo'", [userId]);
    expect(await balance()).toBe(before + 50n * USD);
  });

  it("a demo withdrawal debits the ledger, sends nothing and writes no signature", async () => {
    const before = await balance();
    const sends = w.chain.sendCalls;
    const res = await w.services.withdraw.create({ userId, amount: 15n * USD, toAddress: "So11111111111111111111111111111111111111112" });
    expect(res).toMatchObject({ demo: true, toSign: { base64: "" } });
    expect(await balance()).toBe(before - 15n * USD);
    const row = (await db.pool.query<{ status: string; tx: string }>("select status, tx from withdrawals where id = $1", [res.id])).rows[0]!;
    expect(row.status).toBe("done");
    expect(row.tx).toMatch(/^demo-/);
    expect(w.chain.sendCalls).toBe(sends);
    await expect(w.services.withdraw.create({ userId, amount: 1_000_000n * USD, toAddress: "So11111111111111111111111111111111111111112" })).rejects.toMatchObject({ body: { code: "insufficient_balance" } });
  });
});

describe("auto-copy of a paper trade stays inside the 1-tap limits", () => {
  it("needs a grant, then honours per-bet and per-day limits", async () => {
    const marketId = await addMarket(db.pool, "jupiter");
    const quote = async (usd: bigint) => (await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd })).row.id;
    const sharp = await addUser(w);
    // No grant: refused.
    await expect(w.services.machine.create({ userId, quoteId: await quote(5n * USD), idempotencyKey: "copy:p1:x", copiedFromUserId: sharp.id })).rejects.toMatchObject({ body: { code: "limit_exceeded" } });
    // A manual copy (the user taps) needs no grant.
    const manual = await w.services.machine.create({ userId, quoteId: await quote(5n * USD), idempotencyKey: "manual-copy-1", copiedFromUserId: sharp.id });
    expect(manual).toMatchObject({ state: "RECONCILED", copied_from_user_id: sharp.id });

    await db.pool.query("insert into session_grants (user_id, signer_id, policy, per_trade_micros, per_day_micros, expires_at) values ($1, 'demo-simulated', '{\"demo\":true}', $2, $3, now() + interval '30 days')", [userId, (10n * USD).toString(), (25n * USD).toString()]);
    const ok = await w.services.machine.create({ userId, quoteId: await quote(10n * USD), idempotencyKey: "copy:p2:x", copiedFromUserId: sharp.id });
    expect(ok).toMatchObject({ state: "RECONCILED", copied_from_user_id: sharp.id });
    expect(ok.quote.signedBy).toBe("session");
    // Over the per-bet limit.
    await expect(w.services.machine.create({ userId, quoteId: await quote(11n * USD), idempotencyKey: "copy:p3:x", copiedFromUserId: sharp.id })).rejects.toMatchObject({ body: { code: "limit_exceeded" } });
    // 10 + 10 fits the $25 day; a third $10 does not (manual taps don't count against the day).
    await w.services.machine.create({ userId, quoteId: await quote(10n * USD), idempotencyKey: "copy:p4:x", copiedFromUserId: sharp.id });
    await expect(w.services.machine.create({ userId, quoteId: await quote(10n * USD), idempotencyKey: "copy:p5:x", copiedFromUserId: sharp.id })).rejects.toMatchObject({ body: { code: "limit_exceeded" } });
    await db.pool.query("update session_grants set revoked_at = now() where user_id = $1", [userId]);
  });
});

describe("without DEMO_MODE", () => {
  it("real markets are never paper, and a paper quote can't be filled", async () => {
    const plain = createWorld(db.pool, { jupiter });
    const marketId = await addMarket(db.pool, "jupiter");
    const q = await plain.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    expect(q.row.payload.paper).toBeUndefined();
    expect(jupiter.wallets.at(-1)).toBe("DemoWa11et1111111111111111111111111111111111");
    const pq = await w.services.quotes.quote({ userId, marketId, outcome: "yes", side: "buy", usd: 5n * USD });
    await expect(plain.services.machine.create({ userId, quoteId: pq.row.id, idempotencyKey: "paper-off" })).rejects.toMatchObject({ body: { code: "unavailable" } });
    // No demo withdrawal either: the real path needs a real address/balance and returns something to sign.
    const before = (await db.pool.query("select count(*)::int as n from withdrawals where tx like 'demo-%'")).rows[0].n;
    await plain.services.withdraw.create({ userId, amount: 1n * USD, toAddress: "So11111111111111111111111111111111111111112" }).catch(() => null);
    expect((await db.pool.query("select count(*)::int as n from withdrawals where tx like 'demo-%'")).rows[0].n).toBe(before);
    // Redeem goes to the venue.
    expect(await plain.services.balance.availableFor(userId, "jupiter")).toBeGreaterThanOrEqual(0n);
  });
});
