/**
 * Crew markets with Forefi's pm-AMM market authority (docs/DECISIONS.md D1): the user funds the
 * seed and signs first; the executor adds the authority's co-signature; the resolver keeper's
 * settle requests are signed by the authority alone. Real Postgres, fake chain.
 */
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getOrder } from "../src/db.js";
import { serializeOrder } from "../src/orders.js";
import { AuthoritySigner, signatureOfSigner } from "../src/signer/authority.js";
import { decodeTx } from "../src/tx.js";
import { addUser, createTestDb, createWorld, drain, MockPmAmm, MockVenue, signWith, type TestDb } from "./harness.js";

const USD = 1_000_000n;
const GRANT = { perTrade: 250n * USD, perDay: 1000n * USD };
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.drop();
});

const authorityKp = Keypair.generate();
function setup() {
  const pmAmm = new MockPmAmm();
  const authority = new AuthoritySigner(authorityKp);
  const w = createWorld(db.pool, { jupiter: new MockVenue("jupiter", "venue"), pm_amm: pmAmm }, {}, { authority });
  return { w, pmAmm, authority };
}
const req = (over: Record<string, unknown> = {}) => ({
  question: "Will the office plant survive December?",
  answers: "yes_no" as const,
  category: "crew" as const,
  yesIf: "The plant is alive on Jan 1",
  settledBy: { kind: "price_feed" as const, symbol: "BTC", op: ">" as const, value: "50000" },
  tradingStops: new Date(Date.now() + 86_400_000).toISOString(),
  resultBy: new Date(Date.now() + 2 * 86_400_000).toISOString(),
  startingOddsPct: 50,
  seed: (20n * USD).toString(),
  bond: "0",
  visibility: "everyone" as const,
  tagged: [],
  ...over,
});
const allSigned = (b64: string) => decodeTx(b64).signatures.every((s) => s.some((x) => x !== 0));

describe("crew create with the market authority", () => {
  it("one-tap: user signs, executor co-signs with the authority, the market opens; authority recorded", async () => {
    const { w, authority } = setup();
    const user = await addUser(w, { grant: GRANT });
    const r = await w.services.crew.createMarkets({ userId: user.id, req: req(), idempotencyKey: "auth-1" });
    const order = await drain(w.services, r.order.id);
    expect(order.state).toBe("RECONCILED");
    const leg = order.legs[0]!;
    expect(leg.cosigner).toBe("pm_amm_authority");
    expect(allSigned(leg.signedTx!)).toBe(true);
    expect(signatureOfSigner(leg.signedTx!, authority.publicKey)).not.toBeNull();
    expect(signatureOfSigner(leg.signedTx!, user.wallet)).toBe(leg.signature); // the user pays the fee: their signature is the tx id
    const pm = (await db.pool.query("select authority, onchain_address from pm_amm_markets where market_id = $1", [r.marketIds[0]])).rows[0];
    expect(pm.authority).toBe(authority.publicKey);
  });

  it("on device: toSign has the authority slot empty; /signed adds the co-signature before the broadcast", async () => {
    const { w, authority } = setup();
    const user = await addUser(w);
    w.signer.enabled = false; // no one-tap signer → the device signs
    const r = await w.services.crew.createMarkets({ userId: user.id, req: req(), idempotencyKey: "auth-2" });
    const waiting = (await getOrder(db.pool, r.order.id))!;
    expect(waiting.state).toBe("NEEDS_SIGNATURE");
    const toSign = serializeOrder(waiting).toSign as { base64: string }[];
    expect(signatureOfSigner(toSign[0]!.base64, authority.publicKey)).toBeNull();
    const deviceSigned = signWith(user.keypair, toSign[0]!.base64);
    await w.services.machine.submitSigned(r.order.id, [deviceSigned], user.id);
    const done = await drain(w.services, r.order.id);
    expect(done.state).toBe("RECONCILED");
    expect(allSigned(done.legs[0]!.signedTx!)).toBe(true);
    expect(w.chain.landed).toContain(done.legs[0]!.signature);
  });

  it("refuses a device-signed create that the authority's allowlist rejects (never broadcast)", async () => {
    const { w, pmAmm } = setup();
    const user = await addUser(w);
    w.signer.enabled = false;
    // A compromised builder puts a forbidden instruction next to the create.
    const orig = pmAmm.crew.buildCreateMarket;
    pmAmm.crew.buildCreateMarket = async (p) => {
      const b = await orig(p);
      const { pmAmmTx } = await import("./harness.js");
      return { ...b, txs: [{ ...b.txs[0]!, base64: pmAmmTx(p.creator, [{ name: "initialize_market", signer: p.authority! }, { name: "swap", signer: p.creator }]) }] };
    };
    const r = await w.services.crew.createMarkets({ userId: user.id, req: req(), idempotencyKey: "auth-3" });
    const waiting = (await getOrder(db.pool, r.order.id))!;
    const toSign = serializeOrder(waiting).toSign as { base64: string }[];
    const sends = w.chain.sendCalls;
    await expect(w.services.machine.submitSigned(r.order.id, [signWith(user.keypair, toSign[0]!.base64)], user.id)).rejects.toThrow(/not valid/);
    expect(w.chain.sendCalls).toBe(sends);
  });
});

describe("settle with the market authority", () => {
  async function openMarket(answers: "yes_no" | string[] = "yes_no") {
    const s = setup();
    const user = await addUser(s.w, { grant: GRANT });
    const r = await s.w.services.crew.createMarkets({ userId: user.id, req: req({ answers }), idempotencyKey: `open-${Math.random()}` });
    await drain(s.w.services, r.order.id);
    await db.pool.query("update markets set close_time = now() - interval '1 minute' where id = any($1::uuid[])", [r.marketIds]);
    return { ...s, user, r };
  }

  it("resolve: signed by the authority only (the creator's signer is not used), recorded before the send, idempotent", async () => {
    const { w, r, authority } = await openMarket();
    const userSignsBefore = w.signer.signCalls;
    const res = await w.services.crew.resolve(r.marketIds[0]!, "yes");
    expect(w.signer.signCalls).toBe(userSignsBefore);
    expect(w.chain.landed.at(-1)).toBe(res.tx);
    const row = (await db.pool.query("select outcome, resolved_tx, settle_sigs from pm_amm_markets where market_id = $1", [r.marketIds[0]])).rows[0];
    expect(row).toEqual({ outcome: "yes", resolved_tx: res.tx, settle_sigs: [res.tx] });
    expect(await w.services.crew.resolve(r.marketIds[0]!, "no")).toEqual(res); // already settled: same answer
    const audit = (await db.pool.query("select detail from audit_log where action = 'crew_settle_sent' and detail->>'marketId' = $1", [r.marketIds[0]])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].detail.authority).toBe(authority.publicKey);
  });

  it("cancel: a group is cancelled (all legs NO); a standalone market resolves NO", async () => {
    const group = await openMarket(["Red", "Blue", "Green"]);
    await group.w.services.crew.resolve(group.r.marketIds[0]!, "cancel");
    expect(group.pmAmm.cancels).toBe(1);
    const single = await openMarket();
    const res = await single.w.services.crew.resolve(single.r.marketIds[0]!, "cancel");
    expect(single.pmAmm.cancels).toBe(0);
    expect((await db.pool.query("select outcome from pm_amm_markets where market_id = $1", [single.r.marketIds[0]])).rows[0].outcome).toBe("no");
    expect(res.tx).toBe(single.w.chain.landed.at(-1));
  });
});
