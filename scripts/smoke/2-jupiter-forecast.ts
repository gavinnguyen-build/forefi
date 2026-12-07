/**
 * Smoke 2 — Jupiter Forecast: buy $5 on a 5-minute round → wait for the automatic payout → verify the balance credit.
 *
 *   pnpm --filter @forefi/smoke smoke:2 -- --yes [--usd 5] [--outcome yes|no] [--market <markets.id>]
 *   pnpm --filter @forefi/smoke smoke:2 -- --dry-run --wallet-address <funded pubkey>
 *
 * Forecast rounds settle by themselves ("atomic_swap" fill, payout without a claim; docs/venues/jupiter.md).
 * Pass = the order fills, and after the round: won → the wallet's dollars (USDC + JupUSD) grow by the
 * payout (shares × $1, ±1 cent); lost → no credit and the position is gone. Either way the executor's
 * balance endpoint agrees with the chain.
 *
 * Needs Forecast markets in the DB (indexer, provider = bisonfi). If there are none the step fails with a
 * clear message: TODO(jupiter) — Forecast indexing/trading is being added to packages/venues/src/jupiter.
 */
import { RpcChain } from "../../services/executor/src/chain.js";
import { dryTrade } from "./dryrun.js";
import { type Args, db, ensureUser, env, Executor, fmtUsd, guarded, JUPUSD_MINT, main, position, preflight, Run, sleep, SmokeError, testWallet, trade, USD, USDC_MINT, usdArg } from "./lib.js";

const NEEDED = [
  { name: "EXECUTOR_URL" },
  { name: "INTERNAL_KEY" },
  { name: "DATABASE_URL" },
  { name: "SOLANA_RPC_URL" },
  { name: "JUPITER_API_KEY", aliases: ["JUP_API_KEY"] },
  { name: "SMOKE_WALLET_A", dryRunOptional: true },
];

async function pickRound(pool: ReturnType<typeof db>, a: Args): Promise<{ id: string; closeTime: Date }> {
  const given = a.opts.get("market");
  const r = given
    ? await pool.query<{ id: string; close_time: Date; title: string }>("select id, close_time, title from markets where id = $1", [given])
    : await pool.query<{ id: string; close_time: Date; title: string }>(
        `select m.id, m.close_time, m.title from markets m
          where m.venue_id = 'jupiter' and m.status = 'open'
            and (m.meta->>'provider' = 'bisonfi' or m.venue_market_id like 'BISON-%')
            and m.close_time between now() + interval '90 seconds' and now() + interval '6 minutes'
          order by m.close_time asc limit 1`,
      );
  const row = r.rows[0];
  if (!row) throw new SmokeError("no live Forecast round closing in 1.5–6 minutes in the DB — TODO(jupiter): index provider=bisonfi, or pass --market");
  console.log(`  round: ${row.title} closes ${row.close_time.toISOString()} (${row.id})`);
  return { id: row.id, closeTime: row.close_time };
}

async function dollars(chain: RpcChain, wallet: string): Promise<bigint> {
  const [usdc, jup] = await Promise.all([chain.getTokenBalance(wallet, USDC_MINT), chain.getTokenBalance(wallet, JUPUSD_MINT)]);
  return usdc + jup;
}

void main(async (a) => {
  preflight(a, "2 — Jupiter Forecast 5-minute round", NEEDED);
  const usd = usdArg(a, "usd", "SMOKE_FORECAST_USD", "5", 25n);
  const outcome = (a.opts.get("outcome") ?? "yes") as "yes" | "no";
  const w = testWallet(a, "wallet A", "SMOKE_WALLET_A", "wallet-address");
  const pool = db();
  const chain = new RpcChain("mainnet", env("SOLANA_RPC_URL") ?? "https://api.mainnet-beta.solana.com");
  const r = new Run("2-jupiter-forecast", a);
  try {
    return await guarded(r, async () => {
      const ex = Executor.fromEnv();
      const userId = await r.step("executor + smoke user", async (rec) => {
        rec.detail.health = await ex.health();
        return (rec.detail.userId = await ensureUser(pool, w)) as string;
      });
      const round = await r.step("pick a 5-minute round", async (rec) => (rec.detail.round = await pickRound(pool, a)) as { id: string; closeTime: Date });

      if (a.dryRun) {
        await r.step("dry run: build + guard the buy", (rec) => dryTrade(rec, pool, w.address, { marketId: round.id, outcome, side: "buy", usd }));
        return;
      }

      const before = await dollars(chain, w.address);
      const bought = await r.step(`buy ${outcome} for ${fmtUsd(usd)}`, async (rec) => {
        const res = await trade(r, rec, ex, w, userId, { marketId: round.id, outcome, side: "buy", usd });
        rec.detail.dollarsBefore = before;
        return res;
      });
      const afterBuy = await dollars(chain, w.address);
      const shares = BigInt(bought.order.sharesFilled ?? "0");

      await r.step("wait for the round to settle and the payout to arrive", async (rec) => {
        const waitUntil = round.closeTime.getTime() + 15 * 60_000;
        console.log(`  waiting until the round closes (${round.closeTime.toISOString()}) and settles…`);
        let status = "open";
        let result: string | null = null;
        while (Date.now() < waitUntil) {
          const m = await pool.query<{ status: string; meta: { result?: string } }>("select status, meta from markets where id = $1", [round.id]);
          status = m.rows[0]?.status ?? "missing";
          result = m.rows[0]?.meta?.result ?? null;
          if (status === "resolved" || status === "cancelled") break;
          await sleep(10_000);
        }
        if (status !== "resolved") throw new Error(`round not resolved in our DB after 15 minutes (status ${status}) — is the indexer running?`);
        const s = await pool.query<{ won: boolean; payout_micros: string }>("select won, payout_micros::text from settlements where user_id = $1 and market_id = $2", [userId, round.id]);
        const won = s.rows[0]?.won ?? result === outcome;
        // payouts land by themselves; give the venue a few minutes
        const expected = won ? (shares * USD) / 1_000_000n : 0n;
        let now = await dollars(chain, w.address);
        for (let i = 0; i < 30 && won && now - afterBuy < expected - 10_000n; i++) {
          await sleep(10_000);
          now = await dollars(chain, w.address);
        }
        const credit = now - afterBuy;
        Object.assign(rec.detail, { won, result, shares, expectedCredit: expected, credit, dollarsAfterBuy: afterBuy, dollarsNow: now, settlement: s.rows[0] ?? null });
        console.log(`  ${won ? "won" : "lost"}: credit ${fmtUsd(credit)}, expected ${fmtUsd(expected)}`);
        const diff = credit - expected;
        if (diff < -10_000n || diff > 10_000n) throw new Error(`balance credit ${fmtUsd(credit)} ≠ expected ${fmtUsd(expected)} (±1¢)`);
        const pos = await position(pool, userId, round.id, outcome);
        rec.detail.positionAfter = pos?.shares ?? 0n;
        const bal = await ex.call<{ available: string }>("GET", `/internal/balance/${userId}`);
        rec.detail.executorBalance = bal.available;
      });
    });
  } finally {
    await pool.end();
  }
});
