# Real-money smoke tests

Four scripts that move **small amounts of real money** through the real code paths: the executor's
internal HTTP API (quote → order → sign → send → fill, with the pre-sign guard and the per-venue fee
tolerances of `services/executor/src/signer/fees.ts`) and, for `--dry-run`, the VenueAdapter plus the
executor's own guard modules. No venue SDK is called directly.

**One-tap with real money (`ONE_TAP_REAL_MONEY`) stays OFF in every shared environment until all four
steps have passed on mainnet**, with their result files in `scripts/smoke/results/`.

## Rules

- Only the developer's **own** test wallets. Keys are keypair files (solana-keygen JSON) named in env;
  never commit them (`keypair*.json`, `.env` are gitignored), never paste them anywhere. The scripts
  never print, store or send a key: they sign `toSign` locally, like the phone would.
- Every script refuses to run without `--yes` and all the env it needs (exit code 2).
- Amounts come from args/env and are capped in code ($25 per trade, $20 seed).
- Each sub-step prints the transaction signature + Solscan link; the run stops at the first failure.
- Each run writes `results/<step>.json` (or `<step>.dry-run.json`); the folder is gitignored.

## Setup

```bash
pnpm install
# executor for steps 1–3 (ENV=development so the dev signer is allowed; never on the production box):
FOREFI_DEV_SIGNER_KEYPAIR=$SMOKE_WALLET_A pnpm --filter @forefi/executor dev
pnpm --filter @forefi/indexer dev          # markets in the DB (Jupiter incl. Forecast rounds, pm-AMM)
```

| Env | Used by | What |
| - | - | - |
| `EXECUTOR_URL`, `INTERNAL_KEY`, `DATABASE_URL`, `SOLANA_RPC_URL` | all | the stack under test |
| `JUPITER_API_KEY` (alias `JUP_API_KEY`) | 1, 2, 4 | the executor's Jupiter adapter |
| `SMOKE_WALLET_A` | 1, 2, 3 | path to test wallet A's keypair file (≥ $15 USDC + 0.05 SOL) |
| `SMOKE_WALLET_B` | 3 | path to test wallet B's keypair file (≥ $3 USDC + 0.02 SOL) |
| `PM_AMM_RESOLVER_KEY` | 3 (executor) | Forefi's pm-AMM market authority, loaded by the executor; `PM_AMM_CLUSTER=mainnet` |
| `SEED_WALLET_KEY` | — | used by `scripts/seed-featured.ts`, not by these steps |
| `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_CLIENT_ID`, `PRIVY_AUTHORIZATION_PRIVATE_KEY`, `PRIVY_SIGNER_KEY_QUORUM_ID`, `PRIVY_SIGNER_POLICY_ID` | 4 | Privy app + Forefi's signer and its policy |
| `SMOKE_PRIVY_WALLET_ID`, `SMOKE_PRIVY_WALLET_ADDRESS` | 4 | the developer's own Privy embedded wallet that granted the signer |
| `SMOKE_JUPITER_USD`, `SMOKE_FORECAST_USD`, `SMOKE_PM_AMM_SEED_USD`, `SMOKE_PM_AMM_USD`, `SMOKE_ONE_TAP_USD`, `SMOKE_ONE_TAP_PER_TRADE_USD`, `SMOKE_ONE_TAP_PER_DAY_USD`, `SMOKE_JUPITER_CLAIM_MARKET` | optional | amounts / ids (args win) |

## Order and what "pass" means

Run them one at a time, in this order. Start each with `--dry-run` first.

```bash
pnpm --filter @forefi/smoke smoke:1 -- --dry-run --wallet-address <A pubkey>
pnpm --filter @forefi/smoke smoke:1 -- --yes
```

1. **`1-jupiter-polymarket.ts`** — buy $5 of a Polymarket market on Jupiter → sell the whole position →
   claim a resolved position if you pass `--claim-market <markets.id> --claim-outcome yes|no`.
   *Pass*: both orders end `RECONCILED`, the position is back to 0, the claim (if any) lands. The guard
   signed Jupiter's real create-order transactions under the Jupiter fee bands.
2. **`2-jupiter-forecast.ts`** — buy $5 on a live 5-minute Forecast round, wait for it to settle.
   *Pass*: the order fills; after settlement the wallet's USDC + JupUSD grew by `shares × $1` (±1¢) if it
   won, or by nothing if it lost; no claim transaction was needed. Needs Forecast rounds in the DB
   (provider `bisonfi`); if there are none the step says so (TODO for the Jupiter adapter/indexer).
3. **`3-pm-amm.ts`** — on **mainnet**: wallet A opens a binary crew market (seed $2, trading stops in
   `--minutes`), A buys the winning side, B buys the other side (device path, signed by the script),
   the executor resolves it with Forefi's authority, A's winnings are claimed by the executor.
   *Pass*: every order `RECONCILED`, resolve and claim land, A's USDC grows by at least its shares.
   Market type per `docs/DECISIONS.md` D1/D2: standalone binary crew market, Forefi's key is the
   on-chain authority (co-signs the create, resolves), wallet A is the creator and pays the seed.
4. **`4-one-tap-privy.ts`** — run the executor with `ONE_TAP_REAL_MONEY=true` for this step only.
   *Pass*: (a) the Privy policy reads back as Solana, default-deny, program allowlist, no key export;
   (b) a $5 order inside the grant is signed by the **session** signer and fills; (c) an order above the
   per-trade limit goes to `NEEDS_SIGNATURE` (`limit_exceeded`) with no signature; (d) with
   `--policy-cap-usd`, an order the Privy policy forbids falls back to `NEEDS_SIGNATURE` (`privy: …`).

`pnpm --filter @forefi/smoke smoke:all -- --yes` runs 1 → 4 and stops at the first failure.

## Dry run

`--dry-run` needs no keys: give funded public addresses (`--wallet-address`, `--wallet-b-address`). It
checks the stack, picks markets, has the **venue build the real transaction** through the VenueAdapter
and runs the executor's inspection + pre-sign simulation guard on it (with the venue's fee band) against
the cluster — everything up to signing. Nothing is signed or sent and no order row is created (it does
upsert a `smoke_…` user row for the address).

## Not verified yet

- Step 2 depends on Forecast markets being indexed and tradable through the Jupiter adapter.
- Step 4 (a) reads `GET https://api.privy.io/v1/policies/:id` with app-secret Basic auth; the response
  shape is taken from `docs/venues/privy.md` and has not been seen live.
- The fee bands for Jupiter sells/claims and pm-AMM swaps were checked against docs and measured mainnet
  transactions, but only a Jupiter **buy** has been run through the guard live (dry run, 2026-12-07).
