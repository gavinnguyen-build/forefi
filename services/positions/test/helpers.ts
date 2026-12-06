import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Outcome } from "@forefi/shared-types";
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
  const db = createPool(url.toString(), 10);
  await db.query(readFileSync(resolve(ROOT, "infra/supabase/migrations/0001_init.sql"), "utf8"));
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

export const at = (iso: string): Date => new Date(iso);

export async function reset(db: Db): Promise<void> {
  await db.query("truncate users, events, audit_log, market_groups cascade");
}

export async function addUser(db: Db, handle: string): Promise<string> {
  return (await db.query("insert into users (handle) values ($1) returning id", [handle])).rows[0].id;
}

export interface SeedMarket {
  venue?: string;
  title?: string;
  status?: string;
  result?: Outcome | null;
  closeTime?: string | null;
  yesPrice?: bigint | null;
  isMulti?: boolean;
  answer?: string;
  eventId?: string;
  liquidity?: bigint | null;
}

let seq = 0;
export async function addMarket(db: Db, o: SeedMarket = {}): Promise<{ marketId: string; eventId: string }> {
  const n = ++seq;
  const venue = o.venue ?? "jupiter";
  const eventId =
    o.eventId ??
    (await db.query(
      `insert into events (venue_id, venue_event_id, title, category, close_time, status, is_multi)
       values ($1, $2, $3, 'crypto', $4, $5, $6) returning id`,
      [venue, `ev-${n}`, o.title ?? `BTC above $120k`, o.closeTime ?? null, o.status ?? "open", o.isMulti ?? false],
    )).rows[0].id;
  const marketId = (await db.query(
    `insert into markets (event_id, venue_id, venue_market_id, title, close_time, status, result, yes_price_micros, liquidity_micros)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [eventId, venue, `mk-${n}`, o.answer ?? o.title ?? "BTC above $120k", o.closeTime ?? null, o.status ?? "open", o.result ?? null,
     o.yesPrice === undefined ? "500000" : o.yesPrice === null ? null : o.yesPrice.toString(), o.liquidity === undefined || o.liquidity === null ? null : o.liquidity.toString()],
  )).rows[0].id;
  return { marketId, eventId };
}

export async function addPosition(db: Db, userId: string, marketId: string, outcome: Outcome, shares: bigint, cost: bigint, venue = "jupiter"): Promise<void> {
  await db.query(
    "insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros) values ($1,$2,$3,$4,$5,$6)",
    [userId, marketId, outcome, venue, shares.toString(), cost.toString()],
  );
}

export async function addWallet(db: Db, userId: string, address: string, kind = "embedded"): Promise<void> {
  await db.query("insert into wallets (user_id, address, kind) values ($1, $2, $3)", [userId, address, kind]);
}
