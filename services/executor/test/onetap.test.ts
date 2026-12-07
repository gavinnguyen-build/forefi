/** ONE_TAP_REAL_MONEY (default off): the Privy session signer never signs a user order while it is off. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookupResolver } from "../src/chain.js";
import { configFromEnv, envFlag } from "../src/config.js";
import { ONE_TAP_OFF, PrivySigner, type PrivySigning } from "../src/signer/privy.js";
import { backendSigners } from "../src/signer/select.js";
import { SignerUnavailable } from "../src/signer/types.js";
import { addMarket, addUser, createTestDb, createWorld, drain, FakeChain, MockPmAmm, MockVenue, signWith, type TestDb, type TestUser } from "./harness.js";

const USD = 1_000_000n;
const PRIVY = { appId: "app", appSecret: "secret", authorizationPrivateKey: "auth" };

describe("ONE_TAP_REAL_MONEY flag", () => {
  const base = { INTERNAL_KEY: "dev-internal-key", DATABASE_URL: "postgres://x" };
  it("is off by default and only on for an explicit truthy value", () => {
    expect(configFromEnv(base).oneTapRealMoney).toBe(false);
    for (const v of ["true", "TRUE", "1", "yes", "on"]) expect(configFromEnv({ ...base, ONE_TAP_REAL_MONEY: v }).oneTapRealMoney, v).toBe(true);
    for (const v of ["", "false", "0", "no", "off", "maybe", "  "]) expect(envFlag(v), v).toBe(false);
  });

  it("without the flag the Privy signer is not even created; the dev keypair signer is unaffected", () => {
    const db = { query: async () => ({ rows: [] }) } as never;
    const lookup = async () => [];
    let made = 0;
    const make = (): PrivySigning => (made++, { signTransaction: async () => "x" });
    const dir = mkdtempSync(join(tmpdir(), "forefi-onetap-"));
    const keyFile = join(dir, "dev.json");
    writeFileSync(keyFile, JSON.stringify(Array.from(Keypair.generate().secretKey)));

    const off = backendSigners({ production: false, privy: PRIVY, oneTapRealMoney: false, devSignerKeypairPath: keyFile }, db, lookup, make);
    expect(off.signers.map((s) => s.name)).toEqual(["dev-keypair"]);
    expect(made).toBe(0);
    expect(off.notes.join(" ")).toContain("ONE_TAP_REAL_MONEY is off");

    const on = backendSigners({ production: false, privy: PRIVY, oneTapRealMoney: true, devSignerKeypairPath: keyFile }, db, lookup, make);
    expect(on.signers.map((s) => s.name)).toEqual(["dev-keypair", "privy"]);
    // in production the dev signer never exists, whatever the flag
    expect(backendSigners({ production: true, privy: PRIVY, oneTapRealMoney: true, devSignerKeypairPath: keyFile }, db, lookup, make).signers.map((s) => s.name)).toEqual(["privy"]);
  });
});

describe("with a database", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.drop();
  });

  /** A world whose only backend signer is the real PrivySigner with a fake Privy client. */
  function world(realMoney: boolean | undefined) {
    const calls: string[] = [];
    const keys = new Map<string, Keypair>();
    const privy: PrivySigning = {
      signTransaction: async (walletId, tx) => {
        calls.push(walletId);
        return signWith(keys.get(walletId)!, tx);
      },
    };
    const chain = new FakeChain();
    const signer = realMoney === undefined ? new PrivySigner(db.pool, privy, lookupResolver({ mainnet: chain })) : new PrivySigner(db.pool, privy, lookupResolver({ mainnet: chain }), { realMoney });
    const venue = new MockVenue("world");
    const w = createWorld(db.pool, { world: venue, pm_amm: new MockPmAmm() }, {}, { signers: [signer] });
    const add = async (): Promise<TestUser> => {
      const u = await addUser(w, { usdc: 100n * USD, grant: { perTrade: 250n * USD, perDay: 1000n * USD } });
      keys.set(`privy-${u.id}`, u.keypair);
      return u;
    };
    return { w, calls, signer, add };
  }
  async function buy(w: ReturnType<typeof world>["w"], u: TestUser) {
    const marketId = await addMarket(db.pool, "world");
    const q = await w.services.quotes.quote({ userId: u.id, marketId, outcome: "yes", side: "buy", usd: 10n * USD });
    const o = await w.services.machine.create({ userId: u.id, quoteId: q.row.id, idempotencyKey: `ot-${Math.random()}` });
    return drain(w.services, o.id);
  }

  for (const [label, flag] of [
    ["off (explicit)", false],
    ["off (not configured)", undefined],
  ] as const) {
    it(`flag ${label}: a user with an active one-tap grant still gets NEEDS_SIGNATURE; Privy is never asked`, async () => {
      const { w, calls, signer, add } = world(flag);
      const u = await add();
      expect(await signer.canSign(u.id)).toEqual({ ok: false, reason: ONE_TAP_OFF });
      await expect(signer.sign(u.id, u.wallet, "AA==", [])).rejects.toBeInstanceOf(SignerUnavailable);
      const o = await buy(w, u);
      expect(o.state).toBe("NEEDS_SIGNATURE");
      expect(o.quote.signedBy).toBe("device");
      expect(o.quote.needsSignatureReason).toContain("ONE_TAP_REAL_MONEY");
      expect(calls).toHaveLength(0);
      expect(w.chain.sendCalls).toBe(0);
    });
  }

  it("flag on: the same order is signed by the session signer inside the grant", async () => {
    const { w, calls, add } = world(true);
    const u = await add();
    const o = await buy(w, u);
    expect(o.quote.signedBy).toBe("session");
    expect(o.state).toBe("RECONCILED");
    expect(calls).toEqual([`privy-${u.id}`]);
  });
});
