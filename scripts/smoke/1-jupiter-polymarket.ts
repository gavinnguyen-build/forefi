/**
 * Smoke 1 — Jupiter (Polymarket markets): buy $5 → sell it all → claim a resolved position if one exists.
 *
 *   pnpm --filter @forefi/smoke smoke:1 -- --yes [--usd 5] [--market <markets.id>] [--claim-market <markets.id> --claim-outcome yes|no]
 *   pnpm --filter @forefi/smoke smoke:1 -- --dry-run --wallet-address <funded pubkey>
 *
 * Executor: run it with FOREFI_DEV_SIGNER_KEYPAIR = SMOKE_WALLET_A (ENV=development) to exercise the
 * backend-signing path + guard; without it every order goes NEEDS_SIGNATURE and is signed here (device path).
 * The claim goes through POST /internal/redeem, which needs a backend signer (dev keypair or one-tap).
 */
import { dryTrade } from "./dryrun.js";
import { type Args, db, ensureUser, env, Executor, guarded, main, position, preflight, Run, SmokeError, testWallet, trade, usdArg } from "./lib.js";

const NEEDED = [
  { name: "EXECUTOR_URL" },
  { name: "INTERNAL_KEY" },
  { name: "DATABASE_URL" },
  { name: "SOLANA_RPC_URL" },
  { name: "JUPITER_API_KEY", aliases: ["JUP_API_KEY"] },
  { name: "SMOKE_WALLET_A", dryRunOptional: true },
];

/** An open Jupiter market (Polymarket) closing more than a day from now, most traded first. */
async function pickMarket(pool: ReturnType<typeof db>, a: Args): Promise<string> {
  const given = a.opts.get("market");
  if (given) return given;
  const r = await pool.query<{ id: string; title: string }>(
    `select m.id, m.title from markets m
      where m.venue_id = 'jupiter' and m.status = 'open' and (m.close_time is null or m.close_time > now() + interval '1 day')
        and coalesce(m.meta->>'provider', 'polymarket') = 'polymarket'
      order by m.volume_micros desc nulls last limit 1`,
  );
  if (!r.rows[0]) throw new SmokeError("no open Jupiter market in the DB (run the indexer) — or pass --market <markets.id>");
  console.log(`  market: ${r.rows[0].title} (${r.rows[0].id})`);
  return r.rows[0].id;
}

void main(async (a) => {
  preflight(a, "1 — Jupiter Polymarket buy → sell → claim", NEEDED);
  const usd = usdArg(a, "usd", "SMOKE_JUPITER_USD", "5", 25n);
  const outcome = (a.opts.get("outcome") ?? "yes") as "yes" | "no";
  const w = testWallet(a, "wallet A", "SMOKE_WALLET_A", "wallet-address");
  const pool = db();
  const r = new Run("1-jupiter-polymarket", a);
  try {
    return await guarded(r, async () => {
      const ex = Executor.fromEnv();
      const userId = await r.step("executor + smoke user", async (rec) => {
        const h = await ex.health();
        rec.detail.health = h;
        if (!(h.adapters as string[] | undefined)?.includes("jupiter")) throw new Error("executor has no jupiter adapter (JUPITER_API_KEY?)");
        const id = await ensureUser(pool, w);
        rec.detail.userId = id;
        rec.detail.wallet = w.address;
        console.log(`  executor ${ex.url} signers=[${(h.signers as string[]).join(", ")}] user=${id} wallet=${w.address}`);
        return id;
      });
      const marketId = await r.step("pick market", async (rec) => (rec.detail.marketId = await pickMarket(pool, a)) as string);

      if (a.dryRun) {
        await r.step(`dry run: build + guard a ${usd / 1_000_000n}$ buy`, (rec) => dryTrade(rec, pool, w.address, { marketId, outcome, side: "buy", usd }));
        // a quote through the executor's HTTP API too (no order is created)
        await r.step("dry run: executor quote", async (rec) => {
          rec.detail.quote = await ex.call("POST", "/internal/quote", { userId, marketId, outcome, side: "buy", usd: usd.toString() });
        });
        return;
      }

      await r.step(`buy ${outcome} for $${Number(usd) / 1e6}`, (rec) => trade(r, rec, ex, w, userId, { marketId, outcome, side: "buy", usd }));
      await r.step("sell the whole position", async (rec) => {
        const pos = await position(pool, userId, marketId, outcome);
        if (!pos || pos.shares <= 0n) throw new Error("no position after the buy");
        rec.detail.sharesBefore = pos.shares;
        await trade(r, rec, ex, w, userId, { marketId, outcome, side: "sell", shares: pos.shares });
        const after = await position(pool, userId, marketId, outcome);
        rec.detail.sharesAfter = after?.shares ?? 0n;
        if ((after?.shares ?? 0n) !== 0n) throw new Error(`position still holds ${after?.shares} share units`);
      });

      const claimMarket = a.opts.get("claim-market") ?? env("SMOKE_JUPITER_CLAIM_MARKET");
      if (!claimMarket) {
        await r.step("claim (skipped: no resolved position given — pass --claim-market)", async (rec) => {
          rec.detail.skipped = true;
        });
        return;
      }
      await r.step("claim a resolved position", async (rec) => {
        const claimOutcome = (a.opts.get("claim-outcome") ?? "yes") as "yes" | "no";
        const res = await ex.call<{ tx: string | null }>("POST", "/internal/redeem", { userId, marketId: claimMarket, outcome: claimOutcome });
        rec.detail.redeem = res;
        if (res.tx) r.sig(rec, res.tx, "Collect winnings");
        else console.log("  nothing to claim (venue: no claim required / already auto-claimed)");
      });
    });
  } finally {
    await pool.end();
  }
});
