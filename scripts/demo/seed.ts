/**
 * pnpm demo:seed — reset the LOCAL dev database and load deterministic demo data (scripts/demo).
 *
 *   pnpm demo:seed                     fresh DB from the migrations + a bounded Polymarket index pass
 *   pnpm demo:seed --keep-markets      keep the Polymarket/Forecast rows already indexed (fast; recommended)
 *   pnpm demo:seed --skip-world        don't start/index the World mock
 *   pnpm demo:seed --capture-sharps    (re)write infra/demo/sharps.json from the current DB, then exit
 *
 * Safety: refuses ENV/NODE_ENV=production, and refuses any DATABASE_URL that is not the local docker
 * DB (localhost:5442, container forefi-postgres-1). Nothing here signs or sends a transaction.
 *
 * What is real and what is demo:
 *  - Polymarket events/prices: real (Jupiter), as indexed.
 *  - The 30 sharps: real Jupiter leaderboard wallets and their real trades, from infra/demo/sharps.json
 *    (captured from a live index run; the running indexer refreshes them).
 *  - Tun, Mai, Khoa, Linh: demo people (handles end in `_demo` except the demo login `tun`).
 *  - Crew markets here: demo-labelled (`events.meta.demo = true`), not on chain, settled by the demo keeper.
 *  - World: the local World mock (demo-labelled by its indexer).
 *  - In DEMO_MODE (pnpm demo:run) Tun's Polymarket/Forecast trades are paper trades at the real live quote,
 *    and deposits / withdrawals / 1-tap are simulated (services/executor/src/demo.ts, apps/api deposit.py).
 *    The reset here also clears every paper order, demo deposit and demo 1-tap grant.
 */
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { demoUuid, fail, httpOk, loadRootEnv, localDevDbUrl, PG_CONTAINER, refuseProduction, ROOT, run, sleep } from "./lib.js";

pg.types.setTypeParser(20, (v: string) => v); // int8 stays a string: no float on the way

const args = new Set(process.argv.slice(2));
const KEEP = args.has("--keep-markets");
const SKIP_WORLD = args.has("--skip-world");
const CAPTURE = args.has("--capture-sharps");
const SHARPS_FILE = resolve(ROOT, "infra/demo/sharps.json");
const WORLD_MOCK_URL = process.env.WORLD_MOCK_URL ?? "http://localhost:8797";
const USD = 1_000_000n;

loadRootEnv();
refuseProduction();
const dbUrl = localDevDbUrl(process.env.DATABASE_URL);
const dbName = dbUrl.pathname.slice(1);
const adminUrl = new URL(dbUrl.toString());
adminUrl.pathname = "/postgres";

const step = (s: string) => console.log(`\n▸ ${s}`);

// ───────────────────────── sharps fixture ─────────────────────────

interface SharpsFixture {
  capturedAt: string;
  note: string;
  users: Record<string, unknown>[];
  stats: Record<string, unknown>[];
  events: Record<string, unknown>[];
  markets: Record<string, unknown>[];
  posts: Record<string, unknown>[];
}

async function captureSharps(c: pg.Client): Promise<void> {
  const users = (await c.query(
    `select u.handle, u.display_name, u.avatar_color, u.avatar_url, u.bio, u.topics, w.address
       from users u join wallets w on w.user_id = u.id where u.kind = 'tracked' order by u.handle`,
  )).rows;
  if (users.length === 0) fail("no tracked sharps in the DB to capture (run the indexer: pnpm --filter @forefi/indexer exec tsx src/main.ts --tracked)");
  const stats = (await c.query(
    `select w.address, s.period, s.pnl_micros, s.volume_micros, s.wins, s.losses, s.roi_bps, s.top_category
       from user_stats s join users u on u.id = s.user_id join wallets w on w.user_id = u.id where u.kind = 'tracked' order by 1, 2`,
  )).rows;
  const posts = (await c.query(
    `select w.address, p.kind, m.venue_id, m.venue_market_id, p.outcome, p.side, p.usd_micros, p.price_micros, p.source_ref, p.created_at
       from posts p join users u on u.id = p.user_id join wallets w on w.user_id = u.id join markets m on m.id = p.market_id
      where u.kind = 'tracked' order by p.created_at, p.source_ref`,
  )).rows;
  const marketKeys = [...new Set(posts.map((p) => `${p.venue_id}|${p.venue_market_id}`))];
  const markets = (await c.query(
    `select m.venue_id, m.venue_market_id, e.venue_event_id, m.title, m.resolution_rules, m.resolution_source, m.close_time, m.status, m.result,
            m.yes_price_micros, m.no_price_micros, m.yes_bid_micros, m.no_bid_micros, m.volume_micros, m.sort_order, m.meta
       from markets m join events e on e.id = m.event_id where (m.venue_id || '|' || m.venue_market_id) = any($1::text[]) order by 1, 2`,
    [marketKeys],
  )).rows;
  const eventKeys = [...new Set(markets.map((m) => `${m.venue_id}|${m.venue_event_id}`))];
  const events = (await c.query(
    `select venue_id, venue_event_id, title, category, image_url, rules, resolution_source, close_time, status, is_multi, volume_micros, meta, provider
       from events where (venue_id || '|' || venue_event_id) = any($1::text[]) order by 1, 2`,
    [eventKeys],
  )).rows;
  const fixture: SharpsFixture = {
    capturedAt: new Date().toISOString(),
    note: "Real Jupiter leaderboard wallets and their real public trades, captured from a live indexer run (services/indexer tracked.ts). Loaded by pnpm demo:seed; never edited by hand.",
    users,
    stats,
    events,
    markets,
    posts,
  };
  writeFileSync(SHARPS_FILE, `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(`  wrote ${SHARPS_FILE}: ${users.length} sharps, ${posts.length} trades, ${markets.length} markets`);
}

// ───────────────────────── market data kept across the reset ─────────────────────────

/** Tables kept by --keep-markets, with the rows to keep (real Jupiter data only; never pm_amm/world/demo rows). */
const KEEP_TABLES: { table: string; where: string }[] = [
  { table: "events", where: "venue_id = 'jupiter' and coalesce(meta->>'demo','') <> 'true'" },
  { table: "markets", where: "event_id in (select id from events where venue_id = 'jupiter' and coalesce(meta->>'demo','') <> 'true')" },
  { table: "price_points", where: "market_id in (select m.id from markets m join events e on e.id = m.event_id where e.venue_id = 'jupiter' and coalesce(e.meta->>'demo','') <> 'true')" },
  { table: "coverage_snapshots", where: "venue_id = 'jupiter'" },
];

async function columnsOf(c: pg.Client, table: string): Promise<string[]> {
  const r = await c.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position`,
    [table],
  );
  return r.rows.map((x) => x.column_name);
}

function psqlInContainer(sql: string, io: { in?: string; out?: string }): Promise<void> {
  return new Promise((ok, bad) => {
    const child = spawn("docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", dbUrl.username || "forefi", "-d", dbName, "-v", "ON_ERROR_STOP=1", "-q", "-c", sql], {
      stdio: [io.in ? "pipe" : "ignore", io.out ? "pipe" : "inherit", "inherit"],
    });
    if (io.in) createReadStream(io.in).pipe(child.stdin!);
    if (io.out) child.stdout!.pipe(createWriteStream(io.out));
    child.on("exit", (code) => (code === 0 ? ok() : bad(new Error(`psql exited ${code} for: ${sql.slice(0, 80)}`))));
    child.on("error", bad);
  });
}

async function exportMarkets(c: pg.Client, dir: string): Promise<Map<string, string[]>> {
  const cols = new Map<string, string[]>();
  for (const k of KEEP_TABLES) {
    const list = await columnsOf(c, k.table);
    cols.set(k.table, list);
    const t0 = Date.now();
    await psqlInContainer(`copy (select ${list.join(", ")} from ${k.table} where ${k.where}) to stdout`, { out: join(dir, `${k.table}.copy`) });
    console.log(`  saved ${k.table} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
  return cols;
}

async function importMarkets(dir: string, cols: Map<string, string[]>): Promise<void> {
  for (const k of KEEP_TABLES) {
    const t0 = Date.now();
    await psqlInContainer(`copy ${k.table} (${cols.get(k.table)!.join(", ")}) from stdin`, { in: join(dir, `${k.table}.copy`) });
    console.log(`  restored ${k.table} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
}

// ───────────────────────── reset + migrations ─────────────────────────

async function resetDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await admin.query(`create database ${dbName} owner ${dbUrl.username || "forefi"}`);
  await admin.end();
}

/** Same rules as infra/migrate.sh: every file once, in order, each in one transaction, recorded with its sha256. */
async function migrate(c: pg.Client): Promise<void> {
  const dir = resolve(ROOT, "infra/supabase/migrations");
  await c.query("create table if not exists public.schema_migrations (name text primary key, sha256 text not null, applied_at timestamptz not null default now())");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, f), "utf8");
    const sum = createHash("sha256").update(sql).digest("hex");
    await c.query("begin");
    await c.query(sql);
    await c.query("insert into public.schema_migrations (name, sha256) values ($1, $2)", [f, sum]);
    await c.query("commit");
    console.log(`  applied ${f}`);
  }
}

// ───────────────────────── demo rows ─────────────────────────

const PEOPLE = [
  { key: "tun", handle: (process.env.DEMO_USER_HANDLE?.trim() || "tun").toLowerCase(), name: "Tun", color: "#14F195", bio: "Demo account for the Forefi walkthrough." },
  { key: "mai", handle: "mai_demo", name: "Mai", color: "#FF8CB8", bio: "Demo crew friend." },
  { key: "khoa", handle: "khoa_demo", name: "Khoa", color: "#7C5CFF", bio: "Demo crew friend." },
  { key: "linh", handle: "linh_demo", name: "Linh", color: "#FFB547", bio: "Demo crew friend." },
] as const;

async function loadSharps(c: pg.Client): Promise<string[]> {
  if (!existsSync(SHARPS_FILE)) {
    console.log("  infra/demo/sharps.json missing: no sharps loaded (run with --capture-sharps on a DB that has them)");
    return [];
  }
  const fx = JSON.parse(readFileSync(SHARPS_FILE, "utf8")) as SharpsFixture;
  const ids = new Map<string, string>();
  for (const u of fx.users) {
    const id = demoUuid(`sharp:${String(u.address)}`);
    ids.set(String(u.address), id);
    await c.query(
      `insert into users (id, handle, display_name, avatar_color, avatar_url, bio, topics, kind) values ($1,$2,$3,$4,$5,$6,$7,'tracked') on conflict (handle) do nothing`,
      [id, u.handle, u.display_name, u.avatar_color, u.avatar_url, u.bio, u.topics ?? []],
    );
    await c.query(`insert into wallets (user_id, address, kind) values ($1, $2, 'tracked') on conflict do nothing`, [id, u.address]);
  }
  for (const s of fx.stats) {
    const id = ids.get(String(s.address));
    if (!id) continue;
    await c.query(
      `insert into user_stats (user_id, period, pnl_micros, volume_micros, wins, losses, roi_bps, top_category) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (user_id, period) do nothing`,
      [id, s.period, s.pnl_micros, s.volume_micros, s.wins, s.losses, s.roi_bps, s.top_category],
    );
  }
  // Markets the trades point at: real Polymarket rows from the capture, inserted only when the index lacks them.
  for (const e of fx.events) {
    await c.query(
      `insert into events (venue_id, venue_event_id, title, category, image_url, rules, resolution_source, close_time, status, is_multi, volume_micros, meta, provider)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13) on conflict (venue_id, venue_event_id) do nothing`,
      [e.venue_id, e.venue_event_id, e.title, e.category, e.image_url, e.rules, e.resolution_source, e.close_time, e.status, e.is_multi, e.volume_micros, JSON.stringify(e.meta ?? {}), e.provider],
    );
  }
  for (const m of fx.markets) {
    await c.query(
      `insert into markets (event_id, venue_id, venue_market_id, title, resolution_rules, resolution_source, close_time, status, result,
                            yes_price_micros, no_price_micros, yes_bid_micros, no_bid_micros, volume_micros, sort_order, meta)
       select e.id, $1, $2, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb from events e where e.venue_id = $1 and e.venue_event_id = $3
       on conflict (venue_id, venue_market_id) do nothing`,
      [m.venue_id, m.venue_market_id, m.venue_event_id, m.title, m.resolution_rules, m.resolution_source, m.close_time, m.status, m.result,
       m.yes_price_micros, m.no_price_micros, m.yes_bid_micros, m.no_bid_micros, m.volume_micros, m.sort_order, JSON.stringify(m.meta ?? {})],
    );
  }
  let posts = 0;
  for (const p of fx.posts) {
    const id = ids.get(String(p.address));
    if (!id) continue;
    const r = await c.query(
      `insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref, created_at)
       select $1, $2, m.id, $5, $6, $7, $8, $9, $10 from markets m where m.venue_id = $3 and m.venue_market_id = $4
       on conflict (source_ref) do nothing`,
      [id, p.kind, p.venue_id, p.venue_market_id, p.outcome, p.side, p.usd_micros, p.price_micros, p.source_ref, p.created_at],
    );
    posts += r.rowCount ?? 0;
  }
  console.log(`  ${fx.users.length} sharps (captured ${fx.capturedAt}), ${posts} of their real trades`);
  // Followed by Tun: the five with the best all-time P&L.
  return fx.users
    .map((u) => ({ id: ids.get(String(u.address))!, pnl: BigInt(String(fx.stats.find((s) => s.address === u.address && s.period === "all")?.pnl_micros ?? "0")) }))
    .sort((a, b) => (b.pnl > a.pnl ? 1 : b.pnl < a.pnl ? -1 : a.id.localeCompare(b.id)))
    .slice(0, 5)
    .map((x) => x.id);
}

async function loadPeople(c: pg.Client, followSharps: string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const p of PEOPLE) {
    const id = demoUuid(`person:${p.key}`);
    ids[p.key] = id;
    await c.query(
      `insert into users (id, privy_id, handle, display_name, avatar_color, bio, topics, onboarded_at, kind)
       values ($1, $2, $3, $4, $5, $6, $7, now(), 'user')`,
      [id, `dev:${p.handle}`, p.handle, p.name, p.color, p.bio, ["crypto", "sports", "culture"]],
    );
  }
  // The demo user's wallet: only the developer's own wallet, and only when it is configured.
  const devWallet = process.env.FOREFI_DEV_WALLET?.trim();
  if (devWallet) await c.query(`insert into wallets (user_id, address, kind) values ($1, $2, 'embedded')`, [ids.tun, devWallet]);
  const follows: [string, string][] = [
    ...followSharps.map((s) => [ids.tun!, s] as [string, string]),
    [ids.tun!, ids.mai!], [ids.tun!, ids.khoa!], [ids.tun!, ids.linh!],
    [ids.mai!, ids.tun!], [ids.khoa!, ids.tun!], [ids.linh!, ids.tun!], [ids.mai!, ids.khoa!],
  ];
  for (const [a, b] of follows) await c.query(`insert into follows (follower_id, followee_id) values ($1, $2) on conflict do nothing`, [a, b]);
  console.log(`  Tun (login "dev:${PEOPLE[0].handle}")${devWallet ? " with the dev wallet" : " — no wallet: demo balance in DEMO_MODE"}, 3 demo friends, ${follows.length} follows`);
  return ids;
}

interface CrewSpec {
  key: string;
  title: string;
  category: string;
  closeMinutes: number;
  priceBps: number;
  outcome: "yes" | "no";
}

/** Demo crew markets: labelled demo, not on chain, settled by the demo keeper (services/keepers/src/demo.ts). */
async function loadCrew(c: pg.Client, ids: Record<string, string>): Promise<{ marketIds: string[] }> {
  const fastMinutes = Number(process.env.DEMO_CREW_CLOSE_MINUTES ?? "180");
  const specs: CrewSpec[] = [
    { key: "half", title: "Will Mai run the Saigon half-marathon under 2 hours?", category: "sports", closeMinutes: fastMinutes, priceBps: 4200, outcome: "yes" },
    { key: "fifa", title: "Will Khoa beat Tun at FIFA this weekend?", category: "culture", closeMinutes: 2 * 24 * 60, priceBps: 3500, outcome: "no" },
  ];
  const now = Date.now();
  const marketIds: string[] = [];
  for (const s of specs) {
    const eventId = demoUuid(`crew-event:${s.key}`);
    const marketId = demoUuid(`crew-market:${s.key}`);
    marketIds.push(marketId);
    const close = new Date(now + s.closeMinutes * 60_000);
    const rules = `Demo market for the Forefi walkthrough. It is not on chain and no money moves: the demo keeper settles it ${s.outcome.toUpperCase()} when its accelerated clock ends (DEMO_MODE only).`;
    const yes = BigInt(s.priceBps) * 100n;
    await c.query(
      `insert into events (id, venue_id, venue_event_id, title, category, rules, resolution_source, close_time, status, creator_user_id, provider, meta, volume_micros)
       values ($1, 'pm_amm', $2, $3, $4, $5, 'Demo keeper', $6, 'open', $7, 'crew', $8::jsonb, $9)`,
      [eventId, `demo:crew:${s.key}`, s.title, s.category, rules, close, ids.tun, JSON.stringify({ demo: true, crew: true, visibility: "everyone" }), (60n * USD).toString()],
    );
    await c.query(
      `insert into markets (id, event_id, venue_id, venue_market_id, title, resolution_rules, resolution_source, close_time, status,
                            yes_price_micros, no_price_micros, yes_bid_micros, no_bid_micros, prev_yes_price_micros, volume_micros, liquidity_micros, meta)
       values ($1, $2, 'pm_amm', $3, $4, $5, 'Demo keeper', $6, 'open', $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
      [marketId, eventId, `demo:crew:${s.key}`, s.title, rules, close, yes.toString(), (USD - yes).toString(), (yes - 10_000n).toString(), (USD - yes - 10_000n).toString(),
       (yes - 60_000n).toString(), (60n * USD).toString(), (50n * USD).toString(), JSON.stringify({ demo: true })],
    );
    await c.query(
      `insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, resolution_detail, authority)
       values ($1, $2, $3, $4, 'oracle', $5::jsonb, null)`,
      [marketId, ids.tun, (50n * USD).toString(), s.priceBps - 600, JSON.stringify({ settledBy: { kind: "demo", outcome: s.outcome }, yesIf: rules, visibility: "everyone", demo: true })],
    );
    await c.query(`insert into liquidity_positions (user_id, market_id, amount_micros) values ($1, $2, $3)`, [ids.tun, marketId, (50n * USD).toString()]);
    // A short, deterministic price history: the opening price, then today's.
    for (let i = 0; i < 12; i++) {
      const p = yes - 60_000n + BigInt(Math.round((60_000 * i) / 11));
      await c.query(`insert into price_points (market_id, ts, yes_price_micros) values ($1, $2, $3)`, [marketId, new Date(now - (12 - i) * 10 * 60_000), p.toString()]);
    }
    await c.query(
      `insert into posts (user_id, kind, market_id, body, source_ref, created_at) values ($1, 'market_created', $2, $3, $4, $5)`,
      [ids.tun, marketId, s.title, `demo:created:${s.key}`, new Date(now - 2 * 3_600_000)],
    );
  }
  // The crew friend's trade on the fast market (demo person, demo market, no transaction).
  await friendTrade(c, ids.mai!, marketIds[0]!, "yes", 20n * USD, 400_000n, "demo:trade:mai:half", now - 2 * 60_000);
  await friendTrade(c, ids.linh!, marketIds[1]!, "no", 15n * USD, 650_000n, "demo:trade:linh:fifa", now - 45 * 60_000);
  await c.query(
    `insert into comments (event_id, user_id, body, created_at) values ($1, $2, 'Training paid off. Easy YES 🏃', $3), ($1, $4, 'Bold. I like it.', $5)`,
    [demoUuid("crew-event:half"), ids.mai, new Date(now - 90_000), ids.khoa, new Date(now - 60_000)],
  );
  console.log(`  2 demo crew markets by Tun ("${specs[0]!.title}" settles after ${specs[0]!.closeMinutes} min of demo time)`);
  return { marketIds };
}

async function friendTrade(c: pg.Client, userId: string, marketId: string, outcome: "yes" | "no", usd: bigint, price: bigint, ref: string, at: number): Promise<void> {
  const shares = (usd * USD) / price;
  await c.query(
    `insert into positions (user_id, market_id, outcome, venue_id, shares, cost_micros) values ($1, $2, $3, (select venue_id from markets where id = $2), $4, $5)
     on conflict (user_id, market_id, outcome) do update set shares = positions.shares + excluded.shares, cost_micros = positions.cost_micros + excluded.cost_micros`,
    [userId, marketId, outcome, shares.toString(), usd.toString()],
  );
  await c.query(
    `insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref, created_at) values ($1, 'trade', $2, $3, 'buy', $4, $5, $6, $7)`,
    [userId, marketId, outcome, usd.toString(), price.toString(), ref, new Date(at)],
  );
}

// ───────────────────────── World mock ─────────────────────────

async function worldMock(c: pg.Client): Promise<boolean> {
  if (SKIP_WORLD) {
    console.log("  skipped (--skip-world)");
    return false;
  }
  let started: number | undefined;
  if (!(await httpOk(WORLD_MOCK_URL))) {
    if (!existsSync(resolve(ROOT, "services/world-mock/package.json"))) {
      console.log(`  World mock not built yet (services/world-mock) and nothing on ${WORLD_MOCK_URL}: skipped — re-run pnpm demo:seed once it exists`);
      return false;
    }
    console.log("  starting the World mock for one index pass (pnpm --filter @forefi/world-mock start) …");
    const child = spawn("pnpm", ["--filter", "@forefi/world-mock", "start"], { cwd: ROOT, detached: true, stdio: "ignore", env: { ...process.env, WORLD_MODE: "mock" } });
    child.unref();
    started = child.pid;
    for (let i = 0; i < 30 && !(await httpOk(WORLD_MOCK_URL)); i++) await sleep(1_000);
  }
  try {
    if (!(await httpOk(WORLD_MOCK_URL))) {
      console.log(`  World mock did not answer on ${WORLD_MOCK_URL}: skipped`);
      return false;
    }
    const code = await run("pnpm", ["--filter", "@forefi/indexer", "exec", "tsx", "src/main.ts", "--once", "--venue=world"], { env: { ...process.env, WORLD_MODE: "mock" }, timeoutMs: 180_000 });
    const n = await c.query<{ n: string }>("select count(*) as n from events where venue_id = 'world'");
    if (code !== 0 || n.rows[0]?.n === "0") {
      console.log(`  no World events indexed (indexer exit ${code}; does the indexer support WORLD_MODE=mock yet?): World skipped`);
      return false;
    }
    console.log(`  ${n.rows[0]?.n} World (demo) events indexed`);
    return true;
  } finally {
    // pnpm demo:run starts its own World mock; stop the one started here.
    if (started) {
      try {
        process.kill(-started, "SIGTERM");
      } catch {
        /* gone */
      }
    }
  }
}

/** Demo friends trade on World mock markets so the feed has something to Copy on the demo path. */
async function worldActivity(c: pg.Client, ids: Record<string, string>): Promise<number> {
  const r = await c.query<{ id: string; yes: string | null }>(
    `select m.id, m.yes_price_micros as yes from markets m join events e on e.id = m.event_id
      where m.venue_id = 'world' and coalesce(e.meta->>'demo','') = 'true' and m.status = 'open' and e.status = 'open'
        and m.yes_price_micros between 150000 and 850000
      order by e.volume_24h_micros desc, m.venue_market_id limit 3`,
  );
  const now = Date.now();
  const who = [ids.mai!, ids.khoa!, ids.linh!];
  for (const [i, m] of r.rows.entries()) {
    const yes = BigInt(m.yes!);
    await friendTrade(c, who[i % who.length]!, m.id, "yes", BigInt(10 + 5 * i) * USD, yes, `demo:trade:world:${i}`, now - (25 + i * 7) * 60_000);
  }
  return r.rows.length;
}

// ───────────────────────── main ─────────────────────────

async function main(): Promise<void> {
  console.log(`Forefi demo seed — ${dbUrl.host}/${dbName}${KEEP ? " (keeping Polymarket rows)" : ""}`);
  if (CAPTURE) {
    const c = new pg.Client({ connectionString: dbUrl.toString() });
    await c.connect();
    step("capturing sharps fixture");
    await captureSharps(c);
    await c.end();
    return;
  }

  let tmp: string | null = null;
  let cols: Map<string, string[]> | null = null;
  if (KEEP) {
    step("saving indexed Polymarket rows");
    const c = new pg.Client({ connectionString: dbUrl.toString() });
    await c.connect();
    const has = await c.query("select to_regclass('public.events') is not null as ok");
    if (has.rows[0]?.ok) {
      tmp = mkdtempSync(join(tmpdir(), "forefi-demo-"));
      cols = await exportMarkets(c, tmp);
    } else console.log("  nothing to keep (no schema yet)");
    await c.end();
  }

  step(`resetting database ${dbName}`);
  await resetDatabase();
  const c = new pg.Client({ connectionString: dbUrl.toString() });
  await c.connect();
  step("applying migrations");
  await migrate(c);

  if (tmp && cols) {
    step("restoring Polymarket rows");
    await importMarkets(tmp, cols);
    rmSync(tmp, { recursive: true, force: true });
    // Restored rows carry their ids: move the serial past them.
    await c.query("select setval(pg_get_serial_sequence('coverage_snapshots', 'id'), coalesce((select max(id) from coverage_snapshots), 0) + 1, false)");
  } else {
    const secs = Number(process.env.DEMO_INDEX_SECONDS ?? "300");
    step(`indexing Polymarket (one pass, at most ${secs}s; use --keep-markets to skip)`);
    const code = await run("pnpm", ["--filter", "@forefi/indexer", "exec", "tsx", "src/main.ts", "--once", "--venue=jupiter", `--duration=${secs}`], { timeoutMs: (secs + 60) * 1000 });
    if (code !== 0) console.log(`  indexer exited ${code}: continuing with what was indexed`);
  }

  step("sharps (real wallets, from infra/demo/sharps.json)");
  const follow = await loadSharps(c);
  step("demo people");
  const ids = await loadPeople(c, follow);
  step("demo crew markets");
  await loadCrew(c, ids);
  step("World mock");
  if (await worldMock(c)) console.log(`  ${await worldActivity(c, ids)} demo friend trades on World (demo) markets`);

  const n = await c.query<{ events: string; markets: string; sharps: string }>(
    `select (select count(*) from events where status = 'open') as events, (select count(*) from markets where status = 'open') as markets,
            (select count(*) from users where kind = 'tracked') as sharps`,
  );
  await c.end();
  const row = n.rows[0]!;
  console.log(`\n✓ demo data ready: ${row.events} open events / ${row.markets} open markets, ${row.sharps} sharps.`);
  const start = process.env.DEMO_START_BALANCE_MICROS?.trim();
  const startUsd = start && /^\d+$/.test(start) ? (BigInt(start) / USD).toString() : "250";
  console.log(`  Tun's balance in DEMO_MODE: $${startUsd} paper (DEMO_START_BALANCE_MICROS) + the dev wallet's devnet test USDC (crew trades).`);
  console.log("  Paper trades: Polymarket/Forecast at the live quote, filled in the DB (\"Demo trade\" in Advanced). Deposits, withdrawals and 1-tap are simulated.");
  console.log("  Next: pnpm demo:run   (then sign in as Tun; scripts/demo)");
}

main().catch((e) => {
  console.error(`demo seed failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
