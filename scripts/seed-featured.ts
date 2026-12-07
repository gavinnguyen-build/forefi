/**
 * Opens Forefi's featured markets on pm-AMM (services/keepers/src/featured.ts has the questions
 * and rules; docs/DECISIONS.md D1/D3 the why).
 *
 *   pnpm seed:featured --dry-run            plan + on-chain reads + simulation, sends nothing
 *   pnpm seed:featured                      devnet: create what is missing
 *   pnpm seed:featured --yes-mainnet        mainnet: create what is missing (real USDC)
 *
 * Env (names only in .env.example):
 *   PM_AMM_CLUSTER        mainnet | devnet (default mainnet)
 *   SOLANA_RPC_URL / SOLANA_DEVNET_RPC_URL
 *   SEED_WALLET_KEY       seed wallet secret (JSON array, base58 or keygen file path): funds every
 *                         seed and pays the network fees. Never printed.
 *   SEED_USDC_MICROS      seed per featured market in USDC micros (groups split it across answers)
 *   PM_AMM_RESOLVER_KEY   Forefi's market authority (the executor's key; run this on the executor
 *                         host). It signs initialize_* only, after the allowlist check.
 *   PM_AMM_AUTHORITY_PUBKEY / PM_AMM_FEATURED_CREATORS  public keys, used by --dry-run when the
 *                         secrets are absent.
 *   DATABASE_URL          rows are written BEFORE each send (CLAUDE.md #6); optional for --dry-run.
 *   SPORTS_API_KEY        API-Sports key: a sports market is opened only after its fixture id is checked
 *                         (teams + kick-off) against API-Sports; without the key it is skipped.
 *
 * Idempotent: on-chain ids are derived from each market's key (same key → same PDAs), and a market
 * whose accounts exist is never created twice; DB rows are upserted by `featured_key`.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPmAmmAdapter } from "../packages/venues/src/pm_amm/index.js";
import { marketPda, groupPda } from "../packages/venues/src/pm_amm/accounts.js";
import { PM_AMM_PROGRAM_ID, USDC_MINT } from "../packages/venues/src/pm_amm/constants.js";
import { web3 } from "../packages/venues/src/pm_amm/deps.js";
import { createPool, type Db, withTx } from "../services/keepers/src/db.js";
import { FEATURED, type FeaturedSettle, type FeaturedSpec, onchainName, type PlanItem, planFeatured } from "../services/keepers/src/featured.js";
import { parseGame, SPORTS_HOSTS } from "../services/keepers/src/data/sports.js";
import { AuthoritySigner, loadAuthorityKeypair } from "../services/executor/src/signer/authority.js";
import { signatureOf } from "../services/executor/src/tx.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(resolve(ROOT, ".env"))) process.loadEnvFile(resolve(ROOT, ".env"));

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const env = process.env;
const cluster = env.PM_AMM_CLUSTER === "devnet" ? "devnet" : "mainnet";
const rpcUrl = (cluster === "devnet" ? env.SOLANA_DEVNET_RPC_URL : env.SOLANA_RPC_URL) || (cluster === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
const seedMicros = BigInt(env.SEED_USDC_MICROS?.trim() || "5000000");
const programId = new web3.PublicKey(PM_AMM_PROGRAM_ID);
const usdc = new web3.PublicKey(USDC_MINT[cluster]);

/** Rent the authority pays per account set, measured with getMinimumBalanceForRentExemption on mainnet (docs/DECISIONS.md). */
const RENT_PER_MARKET_LAMPORTS = 14_500_000n;
const RENT_PER_GROUP_LAMPORTS = 9_200_000n;

/** `resolution_source` text, same wording as the executor's (services/executor/src/crew.ts settledBySource). */
function settleLabel(sb: FeaturedSettle): string {
  switch (sb.kind) {
    case "price_feed":
      return `Pyth ${sb.symbol} ${sb.op} ${sb.value}`;
    case "weather":
      return `Open-Meteo ${sb.place.name} ${sb.metric} ${sb.date}`;
    case "econ":
      return `FRED ${sb.seriesId} ${sb.period}`;
    case "sports":
      return `API-Sports ${sb.sport} ${sb.fixtureId}`;
  }
}

/** Sports fixtures are checked against API-Sports before anything is sent: same teams, same kick-off, not started. */
async function checkData(specs: readonly FeaturedSpec[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const spec of specs) {
    const sb = spec.settledBy;
    if (sb.kind !== "sports") continue;
    if (!env.SPORTS_API_KEY) {
      out.set(spec.key, "SPORTS_API_KEY not set: can't verify the fixture id");
      continue;
    }
    try {
      const path = sb.sport === "football" ? "/fixtures" : "/games";
      const res = await fetch(`${SPORTS_HOSTS[sb.sport]}${path}?id=${sb.fixtureId}`, { headers: { "x-apisports-key": env.SPORTS_API_KEY }, signal: AbortSignal.timeout(15_000) });
      const body = (await res.json()) as { response?: any[] };
      const r = body.response?.[0];
      const g = parseGame(sb.sport, r);
      const home = r?.teams?.home?.name;
      const away = r?.teams?.away?.name;
      if (!g || home !== sb.home || away !== sb.away || g.kickoff?.toISOString() !== new Date(sb.kickoff).toISOString() || g.status !== "NS") {
        out.set(spec.key, `fixture ${sb.fixtureId} doesn't match (${home ?? "?"} v ${away ?? "?"}, ${g?.kickoff?.toISOString() ?? "?"}, ${g?.status ?? "?"})`);
      }
    } catch (e) {
      out.set(spec.key, `couldn't check the fixture: ${(e as Error).message}`);
    }
  }
  return out;
}

function fail(msg: string): never {
  console.error(`seed-featured: ${msg}`);
  process.exit(1);
}

function keypairFrom(name: string, value: string | undefined) {
  if (!value?.trim()) return null;
  try {
    return loadAuthorityKeypair(value);
  } catch {
    fail(`${name} is not a valid Solana secret key`);
  }
}

async function main(): Promise<void> {
  if (!DRY && cluster === "mainnet" && !args.has("--yes-mainnet")) fail("refusing to send on mainnet without --yes-mainnet (try --dry-run first)");
  const seedKp = keypairFrom("SEED_WALLET_KEY", env.SEED_WALLET_KEY);
  const authKp = keypairFrom("PM_AMM_RESOLVER_KEY", env.PM_AMM_RESOLVER_KEY);
  delete env.SEED_WALLET_KEY;
  delete env.PM_AMM_RESOLVER_KEY;
  if (!DRY && (!seedKp || !authKp)) fail("SEED_WALLET_KEY and PM_AMM_RESOLVER_KEY are required to send (use --dry-run to plan without them)");
  const seedPub = seedKp?.publicKey.toBase58() ?? env.PM_AMM_FEATURED_CREATORS?.split(",")[0]?.trim() ?? web3.Keypair.generate().publicKey.toBase58();
  const authPub = authKp?.publicKey.toBase58() ?? env.PM_AMM_AUTHORITY_PUBKEY?.trim() ?? web3.Keypair.generate().publicKey.toBase58();
  const authority = authKp ? new AuthoritySigner(authKp) : null;
  if (!DRY && env.PM_AMM_FEATURED_CREATORS && !env.PM_AMM_FEATURED_CREATORS.split(",").map((s) => s.trim()).includes(seedPub)) {
    fail("the seed wallet is not listed in PM_AMM_FEATURED_CREATORS");
  }

  const connection = new web3.Connection(rpcUrl, "confirmed");
  const adapter = createPmAmmAdapter({ PM_AMM_CLUSTER: cluster, SOLANA_RPC_URL: env.SOLANA_RPC_URL, SOLANA_DEVNET_RPC_URL: env.SOLANA_DEVNET_RPC_URL }, { connection });

  let db: Db | null = null;
  if (env.DATABASE_URL) {
    db = createPool(env.DATABASE_URL, 2);
    try {
      await db.query("select featured_key from pm_amm_markets limit 0");
    } catch (e) {
      if (!DRY) fail(`database not ready (apply infra/supabase/migrations/0004_forefi_crew.sql): ${(e as Error).message}`);
      console.warn("  (database unavailable or not migrated — planning without it)");
      await db.end().catch(() => {});
      db = null;
    }
  } else if (!DRY) fail("DATABASE_URL is required to send");

  const existing = new Map<string, "pending" | "open" | "resolved" | "cancelled">();
  if (db) {
    const r = await db.query<{ featured_key: string; status: string }>(
      `select distinct on (pm.featured_key) pm.featured_key, m.status from pm_amm_markets pm join markets m on m.id = pm.market_id
        where pm.featured_key is not null and position('#' in pm.featured_key) = 0 order by pm.featured_key, (m.status = 'open') desc`,
    );
    for (const row of r.rows) existing.set(row.featured_key, row.status === "open" ? "open" : row.status === "resolved" ? "resolved" : row.status === "cancelled" ? "cancelled" : "pending");
  }

  const blocked = await checkData(FEATURED);
  const plan = planFeatured(FEATURED, { now: new Date(), seedMicros, existing }).map((p) =>
    p.action !== "skip" && blocked.has(p.spec.key) ? { ...p, action: "skip" as const, reason: blocked.get(p.spec.key)! } : p,
  );
  const [sol, usdcBal] = await Promise.all([
    connection.getBalance(new web3.PublicKey(seedPub)).catch(() => null),
    connection.getParsedTokenAccountsByOwner(new web3.PublicKey(seedPub), { mint: usdc }).then((r) => r.value.reduce((a, x) => a + BigInt(x.account.data.parsed.info.tokenAmount.amount as string), 0n)).catch(() => null),
  ]);
  const todo = plan.filter((p) => p.action !== "skip");
  const needUsdc = todo.reduce((a, p) => a + p.seedTotal, 0n);
  const needRent = todo.reduce((a, p) => a + RENT_PER_MARKET_LAMPORTS * BigInt(p.legs) + (p.legs > 1 ? RENT_PER_GROUP_LAMPORTS : 0n), 0n);

  console.log(`\nForefi featured markets — ${DRY ? "DRY RUN (nothing is sent)" : "LIVE"} on ${cluster}`);
  console.log(`  program        ${PM_AMM_PROGRAM_ID} (unaudited — small amounts only)`);
  console.log(`  seed wallet    ${seedPub}${seedKp ? "" : " (placeholder: SEED_WALLET_KEY not set)"}  USDC ${usdcBal ?? "?"}  SOL lamports ${sol ?? "?"}`);
  console.log(`  authority      ${authPub}${authKp ? "" : " (placeholder: PM_AMM_RESOLVER_KEY not set)"}`);
  console.log(`  seed / market  ${seedMicros} USDC micros; needs ${needUsdc} USDC micros from the seed wallet and ≈${needRent} lamports of rent from the authority\n`);

  for (const p of plan) {
    const kind = p.spec.answers === "yes_no" ? "yes/no" : `${p.legs} answers`;
    const settle = settleLabel(p.spec.settledBy);
    console.log(`• [${p.action}] ${p.spec.key} — "${p.spec.question}" (${kind}, stops ${p.spec.tradingStops}, ${settle}) — ${p.reason}`);
    if (p.action === "skip") continue;
    const addrs = addressesOf(p);
    const onChain = await connection.getMultipleAccountsInfo([...addrs.markets, ...(addrs.group ? [addrs.group] : [])].map((a) => new web3.PublicKey(a)));
    const present = onChain.filter(Boolean).length;
    console.log(`    ${addrs.group ? `group ${addrs.group}; ` : ""}markets ${addrs.markets.join(", ")} — ${present}/${onChain.length} accounts already on chain`);
    if (DRY) {
      await dryRun(p, seedPub, authPub, adapter, connection);
      continue;
    }
    await createOne(p, { db: db!, adapter, connection, seedKp: seedKp!, authority: authority!, seedPub, authPub, addrs });
  }
  await db?.end();
}

function addressesOf(p: PlanItem): { group: string | null; markets: string[] } {
  return {
    group: p.ids.groupId !== null ? groupPda(programId, p.ids.groupId).toBase58() : null,
    markets: p.ids.marketIds.map((id) => marketPda(programId, id).toBase58()),
  };
}

async function build(p: PlanItem, seedPub: string, authPub: string, adapter: ReturnType<typeof createPmAmmAdapter>) {
  const name = onchainName(p.spec.question);
  if (p.spec.answers === "yes_no") {
    return adapter.crew.buildCreateMarket({ creator: seedPub, authority: authPub, name, endTs: p.endTs, initialPriceBps: p.initialPriceBps, seed: p.seedTotal, marketId: p.ids.marketIds[0]! });
  }
  return adapter.crew.buildCreateGroup({ creator: seedPub, authority: authPub, name, answers: p.spec.answers, endTs: p.endTs, seed: p.seedTotal, groupId: p.ids.groupId!, legIds: p.ids.marketIds });
}

async function dryRun(p: PlanItem, seedPub: string, authPub: string, adapter: ReturnType<typeof createPmAmmAdapter>, connection: InstanceType<typeof web3.Connection>): Promise<void> {
  let built;
  try {
    built = await build(p, seedPub, authPub, adapter);
  } catch (e) {
    console.log(`    build: not possible yet — ${(e as Error).message}`);
    return;
  }
  // Group legs need the group account to exist first, so only the first transaction of a group can be simulated now.
  const sims = p.legs > 1 ? built.txs.slice(0, 1) : built.txs;
  for (const t of sims) {
    const tx = web3.VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
    const res = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true }).catch((e: Error) => ({ value: { err: e.message, unitsConsumed: undefined, logs: [] as string[] } }));
    const v = res.value as { err: unknown; unitsConsumed?: number; logs?: string[] | null };
    console.log(`    simulate "${t.label}": ${v.err ? `ERROR ${JSON.stringify(v.err)} ${(v.logs ?? []).slice(-2).join(" | ")}` : "ok"}${v.unitsConsumed ? ` (${v.unitsConsumed} CU)` : ""}`);
  }
  console.log(`    ${built.txs.length} transaction(s), ${built.txs[0]!.base64.length} base64 chars for the first`);
}

interface Ctx {
  db: Db;
  adapter: ReturnType<typeof createPmAmmAdapter>;
  connection: InstanceType<typeof web3.Connection>;
  seedKp: InstanceType<typeof web3.Keypair>;
  authority: AuthoritySigner;
  seedPub: string;
  authPub: string;
  addrs: { group: string | null; markets: string[] };
}

async function upsertRows(p: PlanItem, c: Ctx): Promise<string[]> {
  return withTx(c.db, async (tx) => {
    const u = await tx.query<{ id: string }>(
      `insert into users (handle, display_name, avatar_color, kind) values ('forefi', 'Forefi', '#9945FF', 'user')
       on conflict (handle) do update set display_name = users.display_name returning id`,
    );
    const userId = u.rows[0]!.id;
    await tx.query(`insert into wallets (user_id, address, kind) values ($1, $2, 'embedded') on conflict do nothing`, [userId, c.seedPub]);
    const eventAddr = c.addrs.group ?? c.addrs.markets[0]!;
    const close = new Date(p.spec.tradingStops);
    const source = settleLabel(p.spec.settledBy);
    const meta = { pending: true, crew: true, featured: true, featuredKey: p.spec.key, visibility: "everyone", resultBy: p.spec.resultBy, cluster };
    const ev = await tx.query<{ id: string }>(
      `insert into events (venue_id, venue_event_id, title, category, rules, resolution_source, close_time, status, is_multi, creator_user_id, provider, meta)
       values ('pm_amm', $1, $2, $3, $4, $5, $6, 'closed', $7, $8, 'crew', $9::jsonb)
       on conflict (venue_id, venue_event_id) do update set creator_user_id = excluded.creator_user_id returning id`,
      [eventAddr, p.spec.question, p.spec.category, p.spec.rules, source, close, p.legs > 1, userId, JSON.stringify(meta)],
    );
    const eventId = ev.rows[0]!.id;
    const titles = p.spec.answers === "yes_no" ? [p.spec.question] : p.spec.answers;
    const ids: string[] = [];
    for (const [i, title] of titles.entries()) {
      const addr = c.addrs.markets[i]!;
      const yes = BigInt(p.initialPriceBps) * 100n;
      const m = await tx.query<{ id: string }>(
        `insert into markets (event_id, venue_id, venue_market_id, title, resolution_rules, resolution_source, close_time, status, yes_price_micros, no_price_micros, sort_order, meta)
         values ($1, 'pm_amm', $2, $3, $4, $5, $6, 'closed', $7, $8, $9, $10::jsonb)
         on conflict (venue_id, venue_market_id) do update set event_id = excluded.event_id returning id`,
        [eventId, addr, title, p.spec.rules, source, close, yes.toString(), (1_000_000n - yes).toString(), i, JSON.stringify({ pending: true, marketAddress: addr, cluster, ...(c.addrs.group ? { groupAddress: c.addrs.group } : {}) })],
      );
      const marketId = m.rows[0]!.id;
      ids.push(marketId);
      await tx.query(
        `insert into pm_amm_markets (market_id, creator_id, onchain_address, seed_micros, initial_price_bps, resolution_mode, resolution_detail, authority, featured_key)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         on conflict (market_id) do nothing`,
        [marketId, userId, addr, p.seedPerLeg.toString(), p.initialPriceBps, "oracle",
         JSON.stringify({ settledBy: p.spec.settledBy, resultBy: p.spec.resultBy, yesIf: p.spec.rules, featured: true }), c.authPub, i === 0 ? p.spec.key : `${p.spec.key}#${i}`],
      );
    }
    return ids;
  });
}

async function createOne(p: PlanItem, c: Ctx): Promise<void> {
  // 1. Rows first (pending), so a crash after a send leaves a record (CLAUDE.md #6).
  const marketIds = await upsertRows(p, c);
  // 2. Build with the fixed ids; send only what the chain does not have yet.
  const built = await build(p, c.seedPub, c.authPub, c.adapter);
  const targets = p.legs > 1 ? [c.addrs.group!, ...c.addrs.markets] : [c.addrs.markets[0]!];
  let last: string | null = null;
  for (const [i, t] of built.txs.entries()) {
    const target = targets[i];
    if (target && (await c.connection.getAccountInfo(new web3.PublicKey(target)))) {
      console.log(`    "${t.label}": already on chain`);
      continue;
    }
    const tx = web3.VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
    tx.sign([c.seedKp]);
    const signed = c.authority.sign(Buffer.from(tx.serialize()).toString("base64"), "create");
    const raw = Buffer.from(signed, "base64");
    const sig = signatureOf(signed);
    await c.db.query("insert into audit_log (actor, action, detail) values ('seed-featured', 'featured_create_sent', $1::jsonb)", [JSON.stringify({ key: p.spec.key, label: t.label, signature: sig })]);
    await c.connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
    const bh = (built.payload ?? {}) as { blockhash?: string; lastValidBlockHeight?: number };
    const conf = await c.connection.confirmTransaction({ signature: sig, blockhash: bh.blockhash!, lastValidBlockHeight: bh.lastValidBlockHeight! }, "confirmed");
    if (conf.value.err) fail(`${p.spec.key} "${t.label}" failed on chain: ${JSON.stringify(conf.value.err)} (signature ${sig})`);
    console.log(`    "${t.label}": ${sig}`);
    last = sig;
  }
  // 3. Open the rows; the seed is the Forefi account's liquidity.
  await withTx(c.db, async (tx) => {
    await tx.query(`update markets set status = 'open', meta = meta - 'pending', updated_at = now() where id = any($1::uuid[])`, [marketIds]);
    await tx.query(`update events set status = 'open', meta = meta - 'pending', updated_at = now() where id = (select event_id from markets where id = $1)`, [marketIds[0]]);
    await tx.query(`update pm_amm_markets set create_tx = coalesce(create_tx, $2) where market_id = any($1::uuid[])`, [marketIds, last ?? "already-on-chain"]);
    await tx.query(
      `insert into liquidity_positions (user_id, market_id, amount_micros)
       select creator_id, market_id, seed_micros from pm_amm_markets where market_id = any($1::uuid[])
       on conflict (user_id, market_id) do nothing`,
      [marketIds],
    );
  });
  console.log(`    open: ${p.spec.key}`);
}

main().catch((e) => {
  // Never print env or keys: message only.
  console.error(`seed-featured failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
