# PROGRESS

Updated: 2026-12-07 (after Prompt 1). Submission deadline: Tuesday 8/12/2026 16:00 ET.

## Done (run and checked)
| Block | Status | Checked by |
|---|---|---|
| Docs verification (SPEC §18) | `docs/venues/*.md` + real fixtures; SPEC errors recorded in `SPEC.md §19` | read real docs, called real APIs |
| Monorepo skeleton, schema, API contract, proto, CI | done | typecheck clean across the workspace |
| `services/router` (Rust gRPC) | PickVenue, WalkDepth | 41 tests, clippy, fmt |
| `packages/venues` — `jupiter` | data reads, quotes run for real | 59 unit + 9 live |
| `packages/venues` — `pm_amm` | bigint math matches the on-chain program; create/buy/sell simulated on devnet | 52 unit + 7 live (1 skip) |
| `packages/venues` — `world` | written from the OpenAPI spec, **has not touched the API** (missing key) | 25 unit |
| `services/executor` | state machine, signer, routing, withdraw, crew | 65 tests (mock venue + real Postgres) |
| `apps/api` (FastAPI) | every route in `api.ts` | 44 tests, ruff, mypy |
| `services/{indexer,keepers,positions}` | done | 54 tests; indexer run for real: 1,398 events / 25,406 markets |
| `apps/admin` | matches, disputes, coverage, orders | 32 tests, `next build` |
| `apps/mobile` | 36 screens following `design/`, runs on web with real data | typecheck; screenshot of each route |

Run together: Postgres + Redis + router + executor + API + web app. The real quote flow (API → executor → Jupiter orderbook) returns results; the errors "Minimum is $5" and "No wallet yet" display correctly.

## Prompt 1 (done, not yet run with real money)
| Block | Done | Checked |
|---|---|---|
| Drop DFlow/Kalshi | deleted the `dflow` adapter/fixtures/venue; the indexer never calls `provider=kalshi` and filters it out if present | migration 0003; API test asserts the words DFlow/Kalshi no longer appear |
| Jupiter | all-in quotes (subtract `estimatedTotalFeeUsd`; with no wallet yet, estimate 5% and label "estimated"); `depositMint`=USDC; min $5 / Forecast max $1,000; region error → "Not open in your region"; 1 RPS limiter (`JUP_RPS`), hot/new/rounds lanes, coverage recorded per part | venues 172, executor 124, indexer 43 |
| Jupiter Forecast | adapter + indexer (5/15-minute rounds, UP/DOWN, automatic payout); round cards on Feed Live and Explore "Quick rounds" | real fixtures; **no round is currently open on Jupiter**, so no real buy/sell yet |
| pm-AMM | mainnet; Forefi key as authority for every market (the user still puts up the seed money); resolver keeper: Pyth / proposal + 24h dispute / overdue → cancel; `pnpm seed:featured --dry-run` (7 self-written markets); Crew shows only Forefi markets | keepers 43; dry-run reads mainnet; `docs/DECISIONS.md` |
| Fixes from review | win rate "New" under 10 markets; coverage = number of markets per source; onboarding has Skip, back goes backward; creator fee on profile + Review | API 48, admin 33, screenshots |
| Guard | fee tolerance per venue/order type (`signer/fees.ts`), unknown recipients are still blocked; `ONE_TAP_REAL_MONEY` off by default | executor 124 |
| Smoke + deploy | `scripts/smoke/` (4 steps, `--dry-run`, requires `--yes`); Dockerfile for every service, `infra/docker-compose.prod.yml`, `docs/DEPLOY.md`, health endpoint; web export in a 390×844 frame | 8 images build + healthy; smoke step 1 dry-run passes the guard with a real Jupiter transaction |

Questions awaiting the project owner: see the end-of-Prompt-1 report (cancelling a pm-AMM market is not a refund; creator fees go to the Forefi wallet).

## Prompt 2 (done)
| Block | Done | Checked |
|---|---|---|
| World | adapter `WORLD_MODE=live\|mock` per the docs (11 `TODO(world-live)` items), mock server `services/world-mock` (48 self-written markets), "Demo" label, not counted in coverage/traction | venues 191, world-mock 11 |
| Crew markets settle only on data | Pyth / Open-Meteo / FRED / API-Sports; keeper settles automatically + stores evidence | keepers 72, API 62 |
| Creator fee withdrawal | the Forefi wallet holds the fees, the creator taps to withdraw | executor 157 |
| Repo | English README, MIT, CONTRIBUTING, CI (TS/Python/Rust + gitleaks), `docs/SUBMISSION.md` | gitleaks over full history: no secrets |

Awaiting the project owner: (1) economic/weather/sports data sources (FRED's terms forbid gambling; Open-Meteo and API-Sports need paid plans); (2) repo name + public visibility to push; (3) the pm-AMM bounty requires a deploy URL on devnet.

## Filming demo (done)
| Block | Done | Checked |
|---|---|---|
| `pnpm demo:seed` | resets the local DB (:5442, refuses anywhere else / production), migrations, keeps Polymarket (`--keep-markets`), 30 real sharps from `infra/demo/sharps.json`, Tun + 3 demo friends, 2 demo crew markets, World mock | runs in ~25 s |
| `pnpm demo:run` | full stack with `DEMO_MODE=1`, `DEMO_TIME_SCALE=60`, `WORLD_MODE=mock`; automatically restarts services that crash | run for real |
| Demo path | executor `demo.ts` (demo markets matched in the DB, no transactions, no signatures; demo balance), keepers `demo.ts` (demo crew markets settle on the accelerated clock); refuses in production | executor 157, keepers 72, API 62 |
| `pnpm demo:record` | Playwright 390×844 → video + a screenshot of each scene into `docs/media/` (not committed) | |

## Cannot run for real yet (missing keys / money)
| Task | Needs |
|---|---|
| Privy login, one-tap signing, on-device signing, card/Apple Pay deposit | Privy app: `PRIVY_APP_ID/SECRET`, client id, key quorum + policy |
| Real buy / sell / claim on Jupiter | wallet with USDC + SOL (mainnet, small amounts) + signer |
| Real market creation / trade / resolve on pm-AMM mainnet | `PM_AMM_RESOLVER_KEY` (wallet with SOL), `SEED_WALLET_KEY` (USDC + SOL), `PYTH_API_KEY`, mainnet RPC |
| World | `WORLD_API_KEY` (form, 2–5 days) |
| Multi-chain crypto deposits | `RELAY_API_KEY` |
| Market-merging matcher (LLM) | `LITELLM_URL/KEY` — without it nothing is merged (per rule 7) |

## Review round (done)
- **Signing path security** — `docs/SECURITY_REVIEW.md`. Every backend signature goes through a single point (`services/executor/src/signer/guard.ts`): it checks the program allowlist, then **simulates the transaction and compares the wallet balance before/after** by order type (a buy must not spend more than the accepted amount, a sell/claim must not reduce money, etc.). Limits and one-tap permission are re-checked right before signing. Executor 89 tests.
- **Design reconciliation** — 35 screens checked element by element against `design/*.dc.html`; the discrepancies have been fixed.
- **Whale wallets** — taken from the Jupiter leaderboard via the adapter: 30 wallets, stats by week/month/all time, real trade posts.
- **Sports markets** — the moneyline is the main event; spread/over-under markets are split into separate events ("… · Spread").
- **Coverage** — real snapshot: 109,036 Jupiter markets (Polymarket) + ~1,280 pm-AMM devnet markets.

Current tests: TS 329 (venues 146, executor 89, indexer 31, keepers 22, positions 9, admin 32) · Python 47 · Rust 41 · typecheck clean across the repo.

## Must do before enabling one-tap with real money
- Try one real buy, sell and claim on each venue: the simulation check uses zero tolerance, so we need to confirm the venues' real transactions are not wrongly rejected.
- Create the Privy policy per the proposal in `docs/SECURITY_REVIEW.md` and check Privy's server-side signing behavior.

## Risks / notes
- Kalshi is closed on Solana; do not use Kalshi data (SPEC §0.12). Sources: Polymarket + Forecast (Jupiter), Crew (pm-AMM), World later.
- Jupiter pays out JupUSD; actual fees 2–5%; minimum order $5. Quotes with no wallet yet are indicative (fees not included).
- Refund: the adapter has no cancel → an order that fails before going on-chain becomes FAILED, with no separate refund transaction.
- pm-AMM bond / dispute is off-chain (SPEC §0.3); there is no bond slashing mechanism yet.
- Market cover images and evidence images: no place to upload images yet.
- Withdrawal to card: no off-ramp yet → that row is disabled ("Coming soon").
- Store release is deferred (SPEC §0.5); native Privy needs a dev build (`npx expo run:ios`).
