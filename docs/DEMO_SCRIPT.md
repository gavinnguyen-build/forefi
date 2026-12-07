# Demo script (≈2–3 min)

A repeatable walkthrough that can be filmed. Development only: every demo flag is refused when
`ENV`/`NODE_ENV` is `production` (executor, API and keepers will not start; the scripts exit).

## Commands

```bash
pnpm dev:infra                         # Postgres :5442 + Redis :6389 (docker)
pnpm demo:seed --keep-markets          # reset the LOCAL dev DB + load demo data (~25 s, keeps indexed Polymarket rows)
pnpm demo:run --replace                # whole stack in demo mode; --replace stops this repo's processes on the demo ports
pnpm demo:record                       # Playwright at 390×844 → docs/media/demo-raw.webm + docs/media/NN-*.png
```

- `pnpm demo:seed` without `--keep-markets` re-creates the DB from the migrations and runs one bounded
  Polymarket index pass (`DEMO_INDEX_SECONDS`, default 300). `--skip-world` skips the World mock.
  `--capture-sharps` rewrites `infra/demo/sharps.json` from the current DB and exits.
- The seed refuses any `DATABASE_URL` that is not `localhost:5442` with the `forefi-postgres-1` container running.
- `pnpm demo:run` sets `DEMO_MODE=1`, `DEMO_TIME_SCALE=60` (override with the env var), `WORLD_MODE=mock`,
  `FOREFI_DEV_AUTH=1`, `EXPO_PUBLIC_DEV_HANDLE=tun`, and starts router, World mock, executor, API, indexer
  (health on :8796), keepers, positions and Expo web (:8095). Ctrl-C stops all of it.
- `pnpm demo:record` needs the system Chrome (`CHROME_PATH` to override) and Playwright's ffmpeg once:
  `node scripts/demo/node_modules/playwright-core/cli.js install ffmpeg`. `scripts/record-demo.ts` is the same recorder.
- Seed → film order: the fast crew market settles `DEMO_CREW_CLOSE_MINUTES` (default 180) of demo time
  after it was seeded or after the keepers started, whichever is later: 3 real minutes at ×60. Re-seed
  before each take (`pnpm demo:seed --keep-markets`); `demo:run` restarts services whose DB connections the
  reset dropped. For the recorder, `DEMO_CREW_CLOSE_MINUTES=240` (4 min) leaves room for scenes 1–4.

Demo env (all ignored unless `DEMO_MODE=1`, all refused in production):

| Variable | Default | Read by |
|---|---|---|
| `DEMO_MODE` | off | executor, API, keepers, scripts |
| `DEMO_TIME_SCALE` | 1 (`demo:run`: 60) | keepers (crew), World mock |
| `DEMO_USER_HANDLE` | `tun` | executor, API, seed |
| `DEMO_START_BALANCE_MICROS` | 250000000 ($250) | executor |
| `DEMO_CREW_CLOSE_MINUTES` | 180 | seed |

## What "demo" means in code

- A market is demo when its event has `events.meta.demo = true`: World markets served by the local mock
  (`services/world-mock`) and the two crew markets the seed loads. The app shows a **Demo** tag on them; the
  indexer and `/v1/coverage` never count them.
- With `DEMO_MODE=1` the executor (`services/executor/src/demo.ts`) quotes a demo market from the price in the DB
  (no fee) and fills it in the DB: states ACCEPTED → PLACING → FILLED → RECONCILED are written as usual, the only
  leg is `{step: "demo_fill", demo: true}`, **no transaction is built, signed or sent and no signature is stored**.
  Only the demo user can trade demo markets. Real markets never take this path.
- Demo crew markets carry `settledBy: {kind: "demo", outcome}`; the keepers' demo loop (`services/keepers/src/demo.ts`)
  settles them on the accelerated clock with a DB update (`resolved_tx` stays null, `settle_detail.source = "demo"`,
  audit actor `keeper:demo`). The real resolver ignores them. The redeem keeper then writes settlements as for any
  market; the executor answers `{tx: null}` for demo markets.
- **Balance.** No dev wallet: Tun has no wallet and a demo balance = $250 + demo sells − demo buys + demo winnings,
  only while `DEMO_MODE=1` (the API asks the executor for it only for the demo handle). With
  `FOREFI_DEV_SIGNER_KEYPAIR` (+ `FOREFI_DEV_WALLET`, the developer's own funded wallet) the balance shown is that
  wallet's real on-chain balance, Polymarket trades go live through the normal path, and demo trades are checked
  against the demo ledger without changing the real balance. Demo money can never pay a real venue
  (`availableFor` is 0 for the ledger).

## Scenes — live vs demo

Without a dev wallet (the default recording):

| # | Scene | Live (real) | Demo |
|---|---|---|---|
| 1 | Sign in → $ balance | API, auth flow (dev sign-in, not Privy) | balance = demo ledger ($250) |
| 2 | Feed → **Copy** | the 30 sharps are real Jupiter leaderboard wallets and their trades are real (fixture captured from a live index; the indexer refreshes them) | the Copy shown is on Mai's trade (demo friend) on a demo market, filled on the demo path; real-money 1-tap stays off (`ONE_TAP_REAL_MONEY=false`) |
| 3 | Explore → buy | Polymarket events, prices and the "You get X shares · Win $Y" quote come from Jupiter in real time; the recording does **not** confirm it (no funds) | World markets come from the local mock (Demo tag); the World buy fills on the demo path. Quick rounds (Jupiter Forecast) are real when a round is open |
| 4 | Open a crew market → friend trades → resolve → **You called it!** → share | the create form's data list and preview come from the real API | the market Tun "opened earlier" is a demo crew market (not on chain), Mai's trade and the chat are demo rows, the resolve is the demo keeper |
| 5 | Portfolio + Wallet | — | positions and winnings from demo fills/settlements |
| 6 | Coverage + "built on Solana" | coverage counts are real indexed markets per source; demo markets are excluded | — |

With `FOREFI_DEV_SIGNER_KEYPAIR` set (developer's own funded mainnet wallet): scene 1 shows the real wallet
balance and scene 3's Polymarket buy can be confirmed for real (≥ $5, real fees). A real pm-AMM crew market needs
`PM_AMM_RESOLVER_KEY` + a funded seed wallet (`pnpm seed:featured`); its resolve is data-settled and cannot be
accelerated, so scene 4 stays on the demo market in any take.

Never claim demo rows as traction: Tun, Mai (`mai_demo`), Khoa (`khoa_demo`), Linh (`linh_demo`), their trades and
the crew markets are demo data.

## Voice-over

1. **Open the app.** "This is Forefi. One balance in dollars. Type an amount, see your shares, swipe. No chains, no tokens." *(On screen: sign in, the $ balance. In this take the balance is a demo balance.)*
2. **Feed.** "My feed shows what sharp traders and my friends just did. Mai just went YES — one tap to copy." *(The sharps are real wallets; this copy runs on a demo market. Real-money one-tap is switched off until it's audited.)*
3. **Explore.** "Every market in one place: Polymarket, World, quick five-minute rounds. Twenty-five dollars here gets me this many shares, and this is what I win." *(Polymarket quote is live; the World market is the demo mock.)*
4. **Crew.** "Markets for my crew run on PREDICT's pm-AMM: pick the data that settles it, write the question, add the seed — three steps. Here's one I opened: Mai bought YES… and it's settled. You called it!" *(The market shown is a demo crew market settled by the demo keeper.)* "Share the win."
5. **Portfolio.** "Winnings are already in my balance. No claim button."
6. **Close.** "Coverage shows live markets per source. Forefi — built on Solana with Jupiter, World and PREDICT's pm-AMM."
