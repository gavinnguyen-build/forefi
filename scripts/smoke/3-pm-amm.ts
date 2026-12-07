/**
 * Smoke 3 — pm-AMM on MAINNET: open a small market → buy both sides from two wallets → resolve → claim.
 *
 *   pnpm --filter @forefi/smoke smoke:3 -- --yes [--seed 2] [--usd 1] [--minutes 6] [--winner yes|no]
 *   pnpm --filter @forefi/smoke smoke:3 -- --dry-run --wallet-address <A pubkey> --wallet-b-address <B pubkey>
 *
 * Market type (docs/DECISIONS.md D1/D2): a standalone binary (yes/no) crew market created through the
 * executor's crew route (POST /internal/crew/markets). Forefi's key (PM_AMM_RESOLVER_KEY) is the on-chain
 * authority and co-signs the create; wallet A is the creator (pays the seed, signs on the device path or
 * via the dev signer). The executor resolves with the authority; the creator fee half goes to the authority.
 *
 * Executor: PM_AMM_CLUSTER=mainnet, PM_AMM_RESOLVER_KEY set, and (to claim without a phone)
 * FOREFI_DEV_SIGNER_KEYPAIR = SMOKE_WALLET_A. Wallet A is the creator and buys the winning side;
 * wallet B buys the other side on the device path (signed here) and, as the loser, has nothing to claim.
 */
import { db, ensureUser, Executor, fmtUsd, guarded, main, position, preflight, Run, sleep, testWallet, trade, usdArg, type WireOrder, driveOrder, USDC_MINT } from "./lib.js";
import { crewOf } from "../../services/executor/src/adapters.js";
import { adapters, chainFor, dryTrade, guardBuilt } from "./dryrun.js";

const NEEDED = [
  { name: "EXECUTOR_URL" },
  { name: "INTERNAL_KEY" },
  { name: "DATABASE_URL" },
  { name: "SOLANA_RPC_URL" },
  { name: "PM_AMM_RESOLVER_KEY", dryRunOptional: true },
  { name: "SMOKE_WALLET_A", dryRunOptional: true },
  { name: "SMOKE_WALLET_B", dryRunOptional: true },
];

void main(async (a) => {
  preflight(a, "3 — pm-AMM mainnet create → trade → resolve → claim", NEEDED);
  const seed = usdArg(a, "seed", "SMOKE_PM_AMM_SEED_USD", "2", 20n);
  const usd = usdArg(a, "usd", "SMOKE_PM_AMM_USD", "1", 10n);
  const minutes = Math.max(3, Math.min(60, Number(a.opts.get("minutes") ?? 6)));
  const winner = (a.opts.get("winner") ?? "yes") as "yes" | "no";
  const loser = winner === "yes" ? "no" : "yes";
  const wa = testWallet(a, "wallet A (creator)", "SMOKE_WALLET_A", "wallet-address");
  const wb = testWallet(a, "wallet B", "SMOKE_WALLET_B", "wallet-b-address");
  const pool = db();
  const r = new Run("3-pm-amm", a, "mainnet");
  try {
    return await guarded(r, async () => {
      const ex = Executor.fromEnv();
      const [ua, ub] = await r.step("executor (pm-AMM on mainnet, authority set) + smoke users", async (rec) => {
        const h = await ex.health();
        rec.detail.health = h;
        if (h.pmAmmCluster !== "mainnet") throw new Error(`executor runs pm-AMM on ${String(h.pmAmmCluster)}; this smoke is for mainnet (PM_AMM_CLUSTER=mainnet)`);
        if (!h.pmAmmAuthority && !a.dryRun) throw new Error("executor has no pm-AMM market authority (PM_AMM_RESOLVER_KEY)");
        return [await ensureUser(pool, wa), await ensureUser(pool, wb)] as const;
      });

      const stops = new Date(Date.now() + minutes * 60_000);
      const createReq = {
        question: `Forefi smoke ${new Date().toISOString().slice(0, 16)}: will this test resolve ${winner.toUpperCase()}?`,
        answers: "yes_no",
        startingOddsPct: 50,
        tradingStops: stops.toISOString(),
        seed: seed.toString(),
        category: "crew",
        visibility: "everyone",
        yesIf: "The Forefi smoke test resolves it YES.",
      };

      if (a.dryRun) {
        await r.step("dry run: build + guard the create transaction (adapter)", async (rec) => {
          const c = crewOf(await adapters());
          if (!c) throw new Error("no pm-AMM adapter with crew support");
          const ad = c.adapter;
          console.log(`  cluster: ${chainFor("pm_amm").cluster}`);
          // The executor adds Forefi's authority as a co-signer; the user's side of the tx is what the guard checks.
          const built = await c.crew.buildCreateMarket({ creator: wa.address, authority: (await ex.health()).pmAmmAuthority as string | undefined, name: createReq.question.slice(0, 60), endTs: Math.floor(stops.getTime() / 1000), initialPriceBps: 5000, seed });
          await guardBuilt(rec, ad, built, wa.address, "crew_create", { spendMicros: seed });
        });
        await r.step("dry run: an existing open mainnet pm-AMM market — build + guard a buy (if one exists)", async (rec) => {
          const m = await pool.query<{ id: string }>("select m.id from markets m where m.venue_id = 'pm_amm' and m.status = 'open' and coalesce(m.meta->>'cluster','') = 'mainnet' order by m.created_at desc limit 1");
          if (!m.rows[0]) {
            rec.detail.skipped = "no open mainnet pm-AMM market in the DB";
            return;
          }
          await dryTrade(rec, pool, wb.address, { marketId: m.rows[0].id, outcome: loser, side: "buy", usd });
        });
        return;
      }

      const marketId = await r.step(`open a binary market (seed ${fmtUsd(seed)}, trading stops in ${minutes} min)`, async (rec) => {
        const res = await ex.call<{ eventId: string; marketIds: string[]; order: WireOrder }>("POST", "/internal/crew/markets", { userId: ua, req: createReq, idempotencyKey: `smoke-3-create-${Date.now()}` });
        Object.assign(rec.detail, { eventId: res.eventId, marketIds: res.marketIds });
        const order = await driveOrder(r, rec, ex, wa, ua, res.order);
        if (order.state !== "RECONCILED") throw new Error(`create order ended ${order.state}${order.error ? `: ${order.error.message}` : ""}`);
        const m = await pool.query<{ status: string }>("select status from markets where id = $1", [res.marketIds[0]]);
        if (m.rows[0]?.status !== "open") throw new Error(`market is ${m.rows[0]?.status} after create`);
        return res.marketIds[0]!;
      });

      await r.step(`wallet A buys ${winner.toUpperCase()} for ${fmtUsd(usd)}`, (rec) => trade(r, rec, ex, wa, ua, { marketId, outcome: winner, side: "buy", usd }));
      await r.step(`wallet B buys ${loser.toUpperCase()} for ${fmtUsd(usd)}`, (rec) => trade(r, rec, ex, wb, ub, { marketId, outcome: loser, side: "buy", usd }));

      await r.step(`wait for trading to stop, then resolve ${winner.toUpperCase()}`, async (rec) => {
        const wait = stops.getTime() - Date.now() + 5_000;
        if (wait > 0) {
          console.log(`  waiting ${Math.ceil(wait / 1000)}s for end_ts…`);
          await sleep(wait);
        }
        const res = await ex.call<{ tx: string }>("POST", `/internal/crew/markets/${marketId}/resolve`, { outcome: winner });
        rec.detail.resolve = res;
        r.sig(rec, res.tx, "Resolve market");
      });

      await r.step("wallet A claims (no claim step for the user: the executor signs it)", async (rec) => {
        const chain = chainFor("pm_amm");
        const pos = await position(pool, ua, marketId, winner);
        const before = await chain.getTokenBalance(wa.address, USDC_MINT);
        const res = await ex.call<{ tx: string | null }>("POST", "/internal/redeem", { userId: ua, marketId, outcome: winner });
        if (!res.tx) throw new Error("nothing was claimed");
        r.sig(rec, res.tx, "Collect winnings");
        const after = await chain.getTokenBalance(wa.address, USDC_MINT);
        const expected = pos?.shares ?? 0n; // 1 USDC micro per winning share unit
        Object.assign(rec.detail, { shares: pos?.shares ?? 0n, usdcBefore: before, usdcAfter: after, credit: after - before, expected });
        console.log(`  credit ${fmtUsd(after - before)} for ${expected} share units`);
        if (after - before < expected - 10_000n) throw new Error(`credit ${fmtUsd(after - before)} is less than the position (${fmtUsd(expected)})`);
      });
    });
  } finally {
    await pool.end();
  }
});
