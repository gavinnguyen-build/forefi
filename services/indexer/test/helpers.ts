import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ListLane, MarketRef, NormalizedEvent, NormalizedMarket, PriceUpdate, PublicTrade, TopWallet, VenueAdapter, VenueId, VenuePosition,
} from "@forefi/shared-types";
import pg from "pg";
import { createPool, type Db } from "../src/db.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgresql://forefi:forefi@localhost:5442/forefi";

export interface TestDb {
  db: Db;
  drop(): Promise<void>;
}

/** A throwaway database built from the real migration; dropped by `drop()`. */
export async function createTestDb(): Promise<TestDb> {
  const name = `forefi_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const db = createPool(url.toString(), 4);
  // Every migration, in order (0001_init.sql first).
  const migrations = resolve(ROOT, "infra/supabase/migrations");
  for (const f of readdirSync(migrations).filter((x) => x.endsWith(".sql")).sort()) await db.query(readFileSync(resolve(migrations, f), "utf8"));
  return {
    db,
    async drop() {
      await db.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

export function market(id: string, over: Partial<NormalizedMarket> = {}): NormalizedMarket {
  return { venueMarketId: id, title: id, status: "open", yesPrice: 500_000n, noPrice: 500_000n, meta: {}, ...over };
}

export function event(id: string, markets: NormalizedMarket[], over: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    venue: "jupiter", venueEventId: id, title: `Event ${id}`, category: "crypto", status: "open",
    isMulti: markets.length > 1, closeTime: "2027-01-01T00:00:00.000Z", markets, meta: {}, ...over,
  };
}

export type LeaderboardPeriod = "day" | "week" | "season" | "all";

/** In-memory VenueAdapter; trading methods throw because indexer code must never call them. */
export class MockAdapter implements VenueAdapter {
  readonly chain = "solana" as const;
  readonly collateral = { symbol: "USDC", mint: "mint", decimals: 6 };
  readonly programIds: string[] = [];
  events: NormalizedEvent[] = [];
  byId = new Map<string, NormalizedEvent | null>();
  active?: { markets: number; volume?: bigint };
  updates: PriceUpdate[] = [];
  trades: PublicTrade[] = [];
  tradeCalls: { wallet?: string; since?: number; limit?: number }[] = [];
  failAfter?: number;
  /** Leaderboards by period; only served after `useLeaderboard()`. */
  boards: Partial<Record<LeaderboardPeriod, TopWallet[]>> = {};
  topCalls: { period: LeaderboardPeriod; limit?: number }[] = [];
  /** Absent by default, like a venue without a leaderboard (the method is optional). */
  listTopWallets?: VenueAdapter["listTopWallets"];

  constructor(readonly id: VenueId = "jupiter") {}

  useLeaderboard(boards: Partial<Record<LeaderboardPeriod, TopWallet[]>>): this {
    this.boards = boards;
    this.listTopWallets = async (opts) => {
      this.topCalls.push(opts);
      return (this.boards[opts.period] ?? []).slice(0, opts.limit ?? 30);
    };
    return this;
  }

  /** Lanes this mock serves (like Jupiter's hot/new/rounds) and what each lane yields. */
  lanes?: ListLane[];
  laneEvents: Partial<Record<ListLane, NormalizedEvent[]>> = {};
  laneCalls: ListLane[] = [];

  async *listEvents(opts: { lane?: ListLane } = {}): AsyncIterable<NormalizedEvent> {
    if (opts.lane && opts.lane !== "all") {
      this.laneCalls.push(opts.lane);
      for (const e of this.laneEvents[opts.lane] ?? []) yield e;
      return;
    }
    let n = 0;
    for (const e of this.events) {
      if (this.failAfter !== undefined && n++ >= this.failAfter) throw new Error("venue down");
      yield e;
    }
  }
  countActive = async (): Promise<{ markets: number; volume?: bigint }> => {
    if (!this.active) throw new Error("no count");
    return this.active;
  };
  async getEvent(venueEventId: string): Promise<NormalizedEvent | null> {
    return this.byId.get(venueEventId) ?? null;
  }
  async *streamPrices(markets: MarketRef[]): AsyncIterable<PriceUpdate> {
    const want = new Set(markets.map((m) => m.venueMarketId));
    for (const u of this.updates) if (want.has(u.venueMarketId)) yield u;
  }
  listPublicTrades = async (opts: { wallet?: string; since?: number; limit?: number }): Promise<PublicTrade[]> => {
    this.tradeCalls.push(opts);
    return this.trades.filter((t) => !opts.wallet || t.wallet === opts.wallet);
  };
  async getPositions(): Promise<VenuePosition[]> {
    return [];
  }
  regionPolicy(): [] {
    return [];
  }
  getPriceHistory(): never { throw new Error("not used"); }
  getLiquidity(): never { throw new Error("not used"); }
  quote(): never { throw new Error("not used"); }
  buildBuy(): never { throw new Error("not used"); }
  buildSell(): never { throw new Error("not used"); }
  buildRedeem(): never { throw new Error("not used"); }
  getFill(): never { throw new Error("not used"); }
}

export class FakePublisher {
  sent: { channel: string; message: Record<string, unknown> }[] = [];
  async publish(channel: string, message: string): Promise<number> {
    this.sent.push({ channel, message: JSON.parse(message) as Record<string, unknown> });
    return 1;
  }
}

export const at = (iso: string): Date => new Date(iso);
