/**
 * Shared plumbing for the real-money smoke tests (README.md).
 *
 * Every trade goes through the real code paths: the executor's internal HTTP API
 * (quote → order → sign → send → fill, with the pre-sign guard) and, for --dry-run,
 * the VenueAdapter + the executor's own guard modules. Nothing here calls a venue
 * SDK directly.
 *
 * Keys: only the developer's OWN test wallets, read from keypair files named in env
 * (solana-keygen JSON). They are never logged, never written anywhere, and never sent
 * to the executor: the script signs `toSign` locally, like the phone would.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../..");
export const RESULTS_DIR = resolve(here, "results");
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUPUSD_MINT = "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD";
export const USD = 1_000_000n;

loadDotenv({ path: resolve(REPO_ROOT, ".env"), quiet: true });

// ───────────── args / env ─────────────
export interface Args {
  yes: boolean;
  dryRun: boolean;
  /** --key value pairs */
  opts: Map<string, string>;
}

export function parseArgs(argv = process.argv.slice(2)): Args {
  const opts = new Map<string, string>();
  let yes = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue;
    if (a === "--yes") yes = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
      const v = inline ?? (argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[++i]! : "true");
      opts.set(k, v);
    }
  }
  return { yes, dryRun, opts };
}

export function env(name: string, ...aliases: string[]): string | undefined {
  for (const n of [name, ...aliases]) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

/** Dollars from `--name` or env, as micros (integer; "5" / "5.25" accepted, max 6 decimals). */
export function usdArg(a: Args, name: string, envName: string, fallback: string, maxUsd: bigint): bigint {
  const raw = a.opts.get(name) ?? env(envName) ?? fallback;
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(raw);
  if (!m) throw new SmokeError(`--${name} must be a dollar amount like 5 or 5.25 (got "${raw}")`);
  const micros = BigInt(m[1]!) * USD + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (micros <= 0n || micros > maxUsd * USD) throw new SmokeError(`--${name} must be between $0 and $${maxUsd} for a smoke test`);
  return micros;
}

export class SmokeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmokeError";
  }
}

/**
 * Refuses to touch real money unless `--yes` is given and every needed env var is set.
 * With --dry-run the missing ones are listed but the script continues up to signing.
 */
export function preflight(a: Args, step: string, needed: { name: string; aliases?: string[]; dryRunOptional?: boolean }[]): void {
  const missing = needed.filter((n) => !env(n.name, ...(n.aliases ?? [])));
  console.log(`\n=== smoke ${step} ${a.dryRun ? "(DRY RUN — nothing is signed or sent)" : "(REAL MONEY)"} ===`);
  if (a.dryRun) {
    for (const m of missing) console.log(`  · not set: ${m.name}${m.dryRunOptional ? "" : " (needed for the real run)"}`);
    const hard = missing.filter((m) => !m.dryRunOptional && ["DATABASE_URL", "INTERNAL_KEY", "EXECUTOR_URL", "SOLANA_RPC_URL"].includes(m.name));
    if (hard.length) throw new SmokeError(`dry run needs ${hard.map((m) => m.name).join(", ")}`);
    return;
  }
  if (!a.yes) throw new SmokeError("refusing to run with real money without --yes (or use --dry-run)");
  if (missing.length) throw new SmokeError(`missing env: ${missing.map((m) => m.name).join(", ")}`);
}

// ───────────── keys (developer's own test wallets only) ─────────────
/** Loads a solana-keygen keypair file. The file's content is never printed (also not in errors). */
export function loadKeypair(path: string, label: string): Keypair {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null; // never surface the parser message: it quotes the file
  }
  if (!Array.isArray(raw) || raw.length !== 64) throw new SmokeError(`${label}: ${path} is not a solana-keygen keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

/** A test wallet: the keypair (real run) or just the address (dry run, from `--<label>-address` or the keypair). */
export interface TestWallet {
  label: string;
  address: string;
  keypair: Keypair | null;
}

export function testWallet(a: Args, label: string, keyEnv: string, addressOpt: string): TestWallet {
  const path = env(keyEnv);
  if (path) {
    const kp = loadKeypair(path, keyEnv);
    return { label, address: kp.publicKey.toBase58(), keypair: kp };
  }
  const address = a.opts.get(addressOpt) ?? env(`${keyEnv}_ADDRESS`);
  if (a.dryRun && address) return { label, address, keypair: null };
  if (a.dryRun) throw new SmokeError(`dry run needs a funded address: --${addressOpt} <pubkey> (or ${keyEnv})`);
  throw new SmokeError(`${keyEnv} (path to the test wallet's keypair file) is required`);
}

/** Signs a transaction for the wallet, exactly as built (adds the one signature, changes nothing else). */
export function signLocally(w: TestWallet, base64: string): string {
  if (!w.keypair) throw new SmokeError(`${w.label}: no keypair, cannot sign`);
  const tx = VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
  tx.sign([w.keypair]);
  return Buffer.from(tx.serialize()).toString("base64");
}

// ───────────── output ─────────────
export function solscan(signature: string, cluster: "mainnet" | "devnet" = "mainnet"): string {
  return `https://solscan.io/tx/${signature}${cluster === "devnet" ? "?cluster=devnet" : ""}`;
}

export const fmtUsd = (micros: bigint): string => {
  const neg = micros < 0n;
  const m = neg ? -micros : micros;
  return `${neg ? "-" : ""}$${m / USD}.${(m % USD).toString().padStart(6, "0")}`;
};

export interface StepRecord {
  name: string;
  ok: boolean;
  startedAt: string;
  finishedAt?: string;
  signatures: { signature: string; explorer: string; label?: string }[];
  detail: Record<string, unknown>;
  error?: string;
}

/** Runs sub-steps in order, stops at the first failure, writes results/<file>.json either way. */
export class Run {
  readonly steps: StepRecord[] = [];
  constructor(
    readonly name: string,
    readonly a: Args,
    readonly cluster: "mainnet" | "devnet" = "mainnet",
  ) {}

  async step<T>(name: string, fn: (rec: StepRecord) => Promise<T>): Promise<T> {
    const rec: StepRecord = { name, ok: false, startedAt: new Date().toISOString(), signatures: [], detail: {} };
    this.steps.push(rec);
    console.log(`\n▶ ${name}`);
    try {
      const out = await fn(rec);
      rec.ok = true;
      rec.finishedAt = new Date().toISOString();
      console.log(`  ✓ ${name}`);
      return out;
    } catch (err) {
      rec.error = err instanceof Error ? err.message : String(err);
      rec.finishedAt = new Date().toISOString();
      console.log(`  ✗ ${name}: ${rec.error}`);
      throw new StepFailed(name, rec.error);
    }
  }

  sig(rec: StepRecord, signature: string, label?: string): void {
    const explorer = solscan(signature, this.cluster);
    rec.signatures.push({ signature, explorer, label });
    console.log(`  tx ${label ? `(${label}) ` : ""}${signature}\n     ${explorer}`);
  }

  write(extra: Record<string, unknown> = {}): string {
    mkdirSync(RESULTS_DIR, { recursive: true });
    const ok = this.steps.length > 0 && this.steps.every((s) => s.ok);
    const file = resolve(RESULTS_DIR, `${this.name}${this.a.dryRun ? ".dry-run" : ""}.json`);
    const body = { smoke: this.name, dryRun: this.a.dryRun, pass: ok, at: new Date().toISOString(), cluster: this.cluster, steps: this.steps, ...extra };
    writeFileSync(file, `${JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
    console.log(`\n${ok ? "PASS" : "FAIL"} — ${file}`);
    return file;
  }
}

export class StepFailed extends Error {
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(`${step}: ${message}`);
  }
}

/** Entry point wrapper: exit code 0 = pass, 1 = fail, 2 = refused / misconfigured. */
export async function main(run: (a: Args) => Promise<Run>): Promise<void> {
  const a = parseArgs();
  let r: Run | null = null;
  try {
    r = await run(a);
    r.write();
    process.exit(r.steps.every((s) => s.ok) ? 0 : 1);
  } catch (err) {
    if (err instanceof SmokeError) {
      console.error(`\nrefused: ${err.message}`);
      process.exit(2);
    }
    if (err instanceof RunAborted) {
      err.run.write();
      process.exit(1);
    }
    console.error(`\nerror: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/** Thrown to end a run after a failed step (results are still written). */
export class RunAborted extends Error {
  constructor(readonly run: Run) {
    super("aborted");
  }
}

/** Runs `body`; a failed step ends the run with its results written. */
export async function guarded(r: Run, body: () => Promise<void>): Promise<Run> {
  try {
    await body();
    return r;
  } catch (err) {
    if (err instanceof StepFailed) throw new RunAborted(r);
    throw err;
  }
}

export const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

// ───────────── database (smoke user rows) ─────────────
export function db(): pg.Pool {
  const url = env("DATABASE_URL");
  if (!url) throw new SmokeError("DATABASE_URL is required");
  return new pg.Pool({ connectionString: url, max: 2 });
}

/**
 * The executor acts for users in the DB. A smoke wallet gets its own user row
 * (handle `smoke_<address prefix>`); an existing row for that address is reused.
 */
export async function ensureUser(pool: pg.Pool, w: TestWallet, opts: { privyWalletId?: string } = {}): Promise<string> {
  const found = await pool.query<{ user_id: string }>("select user_id from wallets where address = $1", [w.address]);
  if (found.rows[0]) {
    if (opts.privyWalletId) await pool.query("update wallets set privy_wallet_id = $2 where address = $1", [w.address, opts.privyWalletId]);
    return found.rows[0].user_id;
  }
  const u = await pool.query<{ id: string }>("insert into users (handle, display_name) values ($1, $2) returning id", [`smoke_${w.address.slice(0, 10).toLowerCase()}`, `Smoke ${w.label}`]);
  const id = u.rows[0]!.id;
  await pool.query("insert into wallets (user_id, address, privy_wallet_id) values ($1, $2, $3)", [id, w.address, opts.privyWalletId ?? null]);
  return id;
}

// ───────────── executor HTTP ─────────────
export class Executor {
  constructor(
    readonly url: string,
    private readonly key: string,
  ) {}

  static fromEnv(): Executor {
    const url = env("EXECUTOR_URL") ?? "http://localhost:8790";
    const key = env("INTERNAL_KEY");
    if (!key) throw new SmokeError("INTERNAL_KEY is required");
    return new Executor(url.replace(/\/$/, ""), key);
  }

  async call<T = Record<string, unknown>>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.url}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-internal-key": this.key },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      const cause = (err as { cause?: { message?: string; code?: string } }).cause;
      throw new Error(`executor ${method} ${path} unreachable at ${this.url}: ${cause?.code ?? cause?.message ?? (err as Error).message}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    if (!res.ok) throw new Error(`executor ${method} ${path} → ${res.status} ${JSON.stringify(json).slice(0, 500)}`);
    return json as T;
  }

  health(): Promise<Record<string, unknown>> {
    return this.call("GET", "/internal/health");
  }
}

export interface WireOrder {
  id: string;
  state: string;
  kind?: string;
  sharesFilled?: string;
  usdMicros?: string;
  legs: { step: string; label: string; signature: string | null; confirmed: boolean }[];
  toSign?: { base64: string; label: string }[];
  error?: { code: string; message: string } | null;
  [k: string]: unknown;
}

const TERMINAL = new Set(["RECONCILED", "REFUNDED", "FAILED", "CANCELLED"]);

/**
 * Drives an order to a terminal state. NEEDS_SIGNATURE → signs `toSign` locally with the
 * test wallet (the "device") once per round and posts it back; records every signature.
 */
export async function driveOrder(r: Run, rec: StepRecord, ex: Executor, w: TestWallet, userId: string, first: WireOrder, timeoutMs = 5 * 60_000): Promise<WireOrder> {
  let o = first;
  const seen = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let signedRounds = 0;
  for (;;) {
    for (const l of o.legs) {
      if (l.signature && !seen.has(l.signature)) {
        seen.add(l.signature);
        r.sig(rec, l.signature, l.label);
      }
    }
    if (TERMINAL.has(o.state)) return o;
    if (o.state === "NEEDS_SIGNATURE" && o.toSign?.length) {
      if (++signedRounds > 4) throw new Error("asked to sign more than 4 times");
      console.log(`  order ${o.id} needs the device signature (${o.toSign.map((t) => t.label).join(", ")}) → signing with ${w.label}`);
      o = await ex.call<WireOrder>("POST", `/internal/orders/${o.id}/signed`, { userId, signed: o.toSign.map((t) => signLocally(w, t.base64)) });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`order ${o.id} still ${o.state} after ${timeoutMs / 1000}s`);
    await sleep(2_000);
    o = await ex.call<WireOrder>("GET", `/internal/orders/${o.id}?userId=${userId}`);
  }
}

export interface WireQuote {
  id: string;
  venueId: string;
  shares: string;
  usdMicros: string;
  avgPrice?: string;
  [k: string]: unknown;
}

/** POST /internal/quote then /internal/orders, driven to the end. */
export async function trade(
  r: Run,
  rec: StepRecord,
  ex: Executor,
  w: TestWallet,
  userId: string,
  p: { marketId: string; outcome: "yes" | "no"; side: "buy" | "sell"; usd?: bigint; shares?: bigint },
): Promise<{ quote: WireQuote; order: WireOrder }> {
  const quote = await ex.call<WireQuote>("POST", "/internal/quote", { userId, marketId: p.marketId, outcome: p.outcome, side: p.side, usd: p.usd?.toString(), shares: p.shares?.toString() });
  console.log(`  quote ${quote.id}: ${p.side} ${p.outcome} on ${quote.venueId} — ${quote.shares} share units for ${fmtUsd(BigInt(quote.usdMicros))}`);
  rec.detail.quote = quote;
  const created = await ex.call<WireOrder>("POST", "/internal/orders", { userId, quoteId: quote.id, idempotencyKey: `smoke-${r.name}-${rec.name}-${Date.now()}`, acceptPrice: true });
  const order = await driveOrder(r, rec, ex, w, userId, created);
  rec.detail.order = { id: order.id, state: order.state, sharesFilled: order.sharesFilled, signedBy: (order.quote as { signedBy?: string } | undefined)?.signedBy, error: order.error };
  if (order.state !== "RECONCILED") throw new Error(`order ${order.id} ended ${order.state}${order.error ? `: ${order.error.message}` : ""}`);
  return { quote, order };
}

export async function position(pool: pg.Pool, userId: string, marketId: string, outcome: string): Promise<{ shares: bigint; venue_id: string } | null> {
  const res = await pool.query<{ shares: string; venue_id: string }>("select shares::text, venue_id from positions where user_id = $1 and market_id = $2 and outcome = $3", [userId, marketId, outcome]);
  const row = res.rows[0];
  return row ? { shares: BigInt(row.shares), venue_id: row.venue_id } : null;
}
