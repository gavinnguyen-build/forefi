/** oracle-points.ts: samples the feeds of open crew price markets into oracle_points (migration 0007). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sampleOraclePoints } from "../src/oracle-points.js";
import { PYTH_FEEDS, type PriceSource, type PythPrice } from "../src/pyth.js";
import { addCrewMarket, addUser, createTestDb, reset, type TestDb } from "./helpers.js";

const NOW = new Date("2026-12-07T19:00:00Z");
let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});
beforeEach(async () => {
  await reset(t.db);
  await t.db.query("truncate oracle_points");
});

function source(seen: string[], publishTime = NOW.getTime() / 1000 - 10): PriceSource {
  return {
    feedId: async () => null,
    priceAt: async () => null,
    observe: async (feedId: string): Promise<PythPrice> => {
      seen.push(feedId);
      return { feedId, price: 5_954_000_000n, conf: 1n, expo: -8, publishTime };
    },
  };
}

async function priceMarket(creator: string, closeTime: string, feedId: string, outcome: string | null = null): Promise<string> {
  const { marketId } = await addCrewMarket(t.db, creator, { closeTime });
  await t.db.query(
    `update pm_amm_markets set resolution_mode = 'oracle', outcome = $3,
            resolution_detail = jsonb_build_object('settledBy', jsonb_build_object('kind','price_feed','symbol','SOL','feedId',$2::text,'op','>','value','59.54'))
      where market_id = $1`,
    [marketId, feedId, outcome],
  );
  return marketId;
}

describe("sampleOraclePoints", () => {
  it("reads each distinct feed of open price markets once and stores the update", async () => {
    const u = await addUser(t.db, "maker");
    await priceMarket(u, "2026-12-07T20:00:00Z", PYTH_FEEDS.SOL!);
    await priceMarket(u, "2026-12-08T10:00:00Z", `0x${PYTH_FEEDS.SOL!.toUpperCase()}`);
    await priceMarket(u, "2026-12-30T10:00:00Z", PYTH_FEEDS.BTC!); // > 7 days out
    await priceMarket(u, "2026-12-07T19:30:00Z", PYTH_FEEDS.ETH!, "yes"); // settled
    const seen: string[] = [];
    const r = await sampleOraclePoints({ db: t.db, prices: source(seen), now: () => NOW });
    expect(seen).toEqual([PYTH_FEEDS.SOL]);
    expect(r).toMatchObject({ feeds: 1, stored: 1 });
    const rows = (await t.db.query("select feed_id, price, expo, extract(epoch from ts)::bigint as ts from oracle_points")).rows;
    expect(rows).toEqual([{ feed_id: PYTH_FEEDS.SOL, price: 5_954_000_000n, expo: -8, ts: BigInt(NOW.getTime() / 1000 - 10) }]);
    // Same update again: nothing new.
    expect((await sampleOraclePoints({ db: t.db, prices: source([]), now: () => NOW })).stored).toBe(0);
  });

  it("does nothing without an on-chain source and prunes old points", async () => {
    await t.db.query("insert into oracle_points (feed_id, ts, price, expo) values ('ab', '2026-10-01T00:00:00Z', 1, -8)");
    const hermes: PriceSource = { feedId: async () => null, priceAt: async () => null };
    expect(await sampleOraclePoints({ db: t.db, prices: hermes, now: () => NOW })).toEqual({ feeds: 0, stored: 0, pruned: 0 });
    const r = await sampleOraclePoints({ db: t.db, prices: source([]), now: () => NOW });
    expect(r.pruned).toBe(1);
  });
});
