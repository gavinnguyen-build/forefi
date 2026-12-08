# Forefi

[![ci](https://github.com/gavinnguyen-build/forefi/actions/workflows/ci.yml/badge.svg)](https://github.com/gavinnguyen-build/forefi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-9945FF.svg)](LICENSE)

**Call it before it happens.**

Prediction markets are scattered across venues, and the one your friends actually care about often doesn't exist. Forefi is a mobile app on Solana that fixes both.

- **Trade in seconds.** Hold one dollar balance. Type an amount, see your shares, slide to buy. Forefi routes each order to the venue with the best all-in price, fees included.
- **Make your own market.** Your crew can open a market on anything with a clear, data-backed outcome and an end time (a price, the weather, an economic release, a match result), powered by PREDICT's pm-AMM. Forefi settles it automatically from that data.

| Feed | Explore | Market |
|---|---|---|
| <img src="docs/media/feed.png" width="220"> | <img src="docs/media/explore.png" width="220"> | <img src="docs/media/market.png" width="220"> |
| **Buy** | **Open a crew market** | **Coverage** |
| <img src="docs/media/buy.png" width="220"> | <img src="docs/media/crew-create.png" width="220"> | <img src="docs/media/coverage.png" width="220"> |

Screenshots: the Expo web build running on real indexed data from the Jupiter Prediction API.

---

## Why Solana: where a group chat becomes a market

A crew bet lives or dies in the moment. Someone says "no way that happens", and you have until the hype fades to turn it into a market.

- **Speed that keeps up with the chat.** Sub-second block times mean your friends see the price move while they're still arguing.
- **Fees that respect a $2 opinion.** Network fees are typically a fraction of a cent, so small calls stay worth making.
- **Infrastructure we can plug into.** Stablecoins (USDC), embedded wallets (Privy), oracles (Pyth) and trading venues (Jupiter, PREDICT) are already here, so we spend our time on the product.
- **A crowd that shows up for consumer apps.** Solana users have embraced social, community-driven products such as pump.fun. Forefi is built for that habit.
- **Open by default.** Crew markets live on-chain as pm-AMM markets, where any wallet or app can trade them.
- **Convenience without giving up control.** One embedded wallet (Privy) holds your USDC. Approve per-trade and daily limits once, then trade with a tap. See [Security](#security).

Other chains can offer some of these. Solana gives Forefi all of them in the same place as the venues it routes to.

## Why pm-AMM: the market maker your group chat doesn't have

A crew market has one creator, a few friends, a few dollars of liquidity and a fixed end time.

- **Born liquid.** The first friend can trade without waiting for a second one to take the other side.
- **Built for yes or no.** It's designed around outcome tokens that end at $1 or $0.
- **Every opinion moves the price.** The odds become a live scoreboard of what your crew believes.
- **Change your mind.** Sell before the result instead of being locked in.
- **Long-tail friendly.** A question only five people care about can still have a market.
- **No quoting desk.** The creator adds liquidity once and the curve does the quoting.

No pm-AMM, no instant market maker designed for outcomes. No cheap, fast chain, no reason to bet $2 on it.

<details>
<summary><b>The math: pm-AMM vs order book, parimutuel, LMSR and constant product</b></summary>

| Design | How price is formed | What goes wrong for small, expiring markets |
|---|---|---|
| **Order book** | Makers post bids and asks | Somebody has to quote both sides all the time. A market with five friends has an empty book, so there is no price and no fill. |
| **Parimutuel** | Pool split among winners at close | The payout is only known at close. There is no price to show while the market is open, and no way to exit early. |
| **LMSR** (Hanson) | `C(q) = b·ln Σ e^{q_i/b}` | The market maker's worst-case loss is `b·ln(n)`: **$69.31** for a binary market with `b = 100`. Depth `b` is fixed for the market's whole life. |
| **Constant product** (`x·y = k`) | Ratio of reserves | Depth is fixed in time. The paper shows its LP loss is uneven: it grows as the price nears 0 or 1 and as expiry nears. |
| **pm-AMM** | `P = Φ((y − x) / L_eff)`, `L_eff = L₀·√(T − t)` | Built for this case. See below. |

**What the paper shows** (Moallemi & Robinson, *pm-AMM: A Uniform AMM for Prediction Markets*, Paradigm, 2024, [paradigm.xyz/writing/pm-amm](https://www.paradigm.xyz/writing/pm-amm)):

- The model treats an outcome token as a Gaussian score. Under that model, the static pm-AMM has **LVR (loss-versus-rebalancing) that is the same fraction of pool value at every price**.
- The dynamic pm-AMM shrinks liquidity with time left, `L_eff = L₀·√(T − t)`. This makes the **expected LVR uniform over time** up to expiry, instead of spiking at the end.
- The liquidity released as `L_eff` falls goes back to the LPs.

PREDICT's program implements this curve. The YES reserve is `x = L_eff·(uΦ(u) + φ(u) − u)` and the NO reserve is `y = L_eff·(uΦ(u) + φ(u))`, with `u = (y − x)/L_eff` ([`docs/venues/pm_amm.md`](docs/venues/pm_amm.md)). `L_eff` uses seconds remaining until `end_ts`. The program charges a 2% fee on the USDC leg, split 50/50 between the protocol and the market creator.

**Worked example.** We computed these numbers ourselves from the formulas above. Fees are ignored. A trader spends $50 on YES in a 50% market. The CPMM and the pm-AMM each start with 100 YES / 100 NO in reserve (pool value $100). LMSR uses `b = 100`.

| | Shares received | Price after |
|---|---|---|
| LMSR, `b = 100`: shares `Δ` solve `50 = b·ln(½ + ½e^{Δ/b})` | 83.18 | 69.7% |
| CPMM: mint 50 pairs, then `x' = k / y'` | 83.33 | 69.2% |
| pm-AMM, `L_eff = 100/φ(0) = 250.66`: solve `y(u') = 150` | 87.84 | 63.7% |

At the same reserves, the pm-AMM moves the price less around 50%, which is where new crew markets start. As the end nears, `L_eff` shrinks: with ¼ of the time left, `L_eff` is half of what it was (`√¼ = ½`). Prices then react more to late information. LPs get the released reserves instead of being run over at expiry.

</details>

## On-chain proof (Solana devnet)

Crew markets run on PREDICT's pm-AMM program on Solana devnet, with devnet mUSDC as collateral. Every trade, settlement and payout below is a real transaction you can open on Solana Explorer.

| What | Link |
|---|---|
| pm-AMM program | [`GV1FMG…N16y`](https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet) |
| Forefi market authority (creates and settles crew markets) | [`2PUhF1…9Zz7`](https://explorer.solana.com/address/2PUhF195VLx9DzCeqEx2BwBRA6Qs9xZwjA7YLKKg9Zz7?cluster=devnet) |
| Player wallet used in the demo | [`CqdVs4…mJ9a`](https://explorer.solana.com/address/CqdVs4RCieR9NBRxsodNigUqT9waqeMGyReEbm8EmJ9a?cluster=devnet) |

One full loop, market "Solana above $60.5 on Dec 7?" (opened in the app, settled by the keeper from the on-chain Pyth SOL/USD price):

| Step | Transaction |
|---|---|
| Open market + $25 seed | [`AaAtdvgn…hryhBR`](https://explorer.solana.com/tx/AaAtdvgnUy6BfPr32chibMeRCbKCBhFZRMKYidKsKxpMMtrqqztYuwkLtuf5poWJpRRyRUJHZbVcCpKiYhryhBR?cluster=devnet) |
| Buy YES $10 | [`4abfGzek…N95R2r`](https://explorer.solana.com/tx/4abfGzek8UfALSqQqjpAC3sSa8C5Ck6N3EjRpvmSCtouDQGjn3ZjJ2pGM38NdeMgb1BGfhdicFGMP36FV5N95R2r?cluster=devnet) |
| Buy NO $10 | [`2UAWFyt5…Jy4irF`](https://explorer.solana.com/tx/2UAWFyt5fqFbsDTDnJKuJ1JqLC63fwDYajCrzBYcwV6JmdAN8o2SR19FD6FUn767ui1e8dvyFxhBVUAWcRJy4irF?cluster=devnet) |
| Sell half the YES | [`23CnbuXV…ixqEhU`](https://explorer.solana.com/tx/23CnbuXVdiXEaP2bd5aCtdDSRxzopKzsTTdH8zst5sRMnft89MNaZqB2AFJmyZx3TBzhhJyyUSChtV2wyBixqEhU?cluster=devnet) |
| Keeper settles NO (Pyth $59.94 < $60.50) | [`2wgJHi9M…4hVY57`](https://explorer.solana.com/tx/2wgJHi9MfvXeACUhDPvNmjDMPmVTJLtyJN6hreoL7DUenpgjMLrv9Rn9eezf1bpUerVFD4YEMoaPBNmNwD4hVY57?cluster=devnet) |
| Winnings paid to the player automatically (+$21.45) | [`3VXhtPiX…qHHAHj`](https://explorer.solana.com/tx/3VXhtPiXWChq6WAknN6H24K3gb1K77GYJvGsqYgV9Mr1oBBs5sj5JqwzigPvV2tU3XcYW1G2SzrA2ppCKbqHHAHj?cluster=devnet) |

The two wallets above hold the full history (76 transactions, none failed, as of Dec 9). In the app, Settings › Advanced › Transactions lists each one with its Explorer link.

## Architecture

```mermaid
flowchart LR
  M[apps/mobile<br/>Expo / React Native] -- HTTPS / WS --> A[apps/api<br/>FastAPI :8787]
  A -- HTTP + internal key --> E[services/executor<br/>order state machine + guarded signer :8790]
  E -- gRPC --> R[services/router<br/>Rust: pick venue, walk depth :8791]
  E -- VenueAdapter --> V[packages/venues<br/>jupiter · pm_amm · world]
  E -- Redis pub/sub --> A
  A --> P[(Postgres)]
  E --> P
  I[services/indexer] --> P
  K[services/keepers<br/>redeem · resolver · sweep] --> P
  K --> E
  PO[services/positions] --> P
  ADM[apps/admin<br/>Next.js] --> P
  V --> J[Jupiter Prediction API<br/>Polymarket + Forecast]
  V --> PM[PREDICT pm-AMM<br/>Solana program]
  V --> W[World]
```

Wiring contract, ports and the internal API: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Decisions: [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Quickstart

Requires Node 24 (or ≥20), pnpm 12, [uv](https://docs.astral.sh/uv/), Rust stable and Docker.

```bash
git clone https://github.com/gavinnguyen-build/forefi.git forefi && cd forefi
cp .env.example .env          # works as is: dev sign-in, no API keys needed
pnpm install
pnpm dev:infra                # Postgres :5442 + Redis :6389
pnpm demo:seed                # reset the LOCAL dev DB and load demo data
pnpm demo:run                 # start the whole stack in demo mode + the Expo web app
```

Then open `http://localhost:8095` (press `w` in Expo for web, `i` for the iOS simulator). For deployment (Hetzner + Coolify + Cloudflare Tunnel), see [`docs/DEPLOY.md`](docs/DEPLOY.md).

<details><summary>Run each service by hand</summary>

```bash
(cd services/router && cargo run --release)                 # :8791
pnpm --filter @forefi/executor dev                          # :8790
(cd apps/api && uv run uvicorn forefi_api.main:app --port 8787)
pnpm --filter @forefi/indexer dev                           # fills markets from the venues
pnpm --filter @forefi/keepers dev
cd apps/mobile && cp .env.example .env && npx expo start --port 8095
```

Real-money smoke tests (developer's own test wallets only, `--dry-run` signs nothing): [`scripts/smoke/README.md`](scripts/smoke/README.md).
</details>

### Tests

```bash
pnpm typecheck && pnpm test                         # TS: unit + integration (mock venues, real Postgres from dev:infra)
(cd apps/api && uv run ruff check . && uv run mypy && uv run pytest -q)
(cd services/router && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
pnpm test:live                                      # contract tests against the real venue APIs (network; nightly in CI)
```

Last local run (2026-12-07): **TS 465 tests** (venues 172, executor 141, keepers 67, indexer 43, admin 33, positions 9) · **Python 59** · **Rust 41**, all passing. Typecheck, ruff, mypy, clippy and fmt are clean. CI runs the same commands plus a gitleaks scan of the full history ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## Security

Full review: [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md).

- **No user keys, ever.** Forefi never stores, logs or sends a user's private key or seed. The backend can only sign through the user's Privy signer, inside the limits the user granted.
- **One choke point for backend signatures** (`GuardedSigner`). Every transaction first goes through:
  1. an instruction allowlist (venue programs only; no durable nonces; capped priority fee; no stray token-account creation)
  2. a **pre-sign simulation** that compares every account before and after. A buy may spend at most the accepted amount. A sell or claim may not reduce dollars. Owners, delegates and close authorities may not change. Unknown wallets get nothing.
- Limits and grants are checked again right before each signature. The executor is idempotent and resumes after a crash, and it writes each state to the DB before sending.
- **Withdrawals are never signed by the backend.** Only the device signs them.
- **Real-money one-tap is OFF** (`ONE_TAP_REAL_MONEY=false`). It stays off until the real-money smoke tests in `scripts/smoke/` pass on every venue. Until then, every order is signed on the device.
- **Known gaps:** the guard does not yet prove where a buy's dollars go (R1 in the review). The Privy server-side policy has not been tested. pm-AMM is an unaudited program with a single-key upgrade authority, so mainnet use is limited to small amounts.

## Built during the hackathon

Everything in this repo was written during the Solana Perps & Prediction Markets hackathon (Dec 2026). That covers the mobile app (36 screens from our own design canvas), API, executor and signing guard, Rust router, venue adapters, indexer, keepers, admin, smoke tests and deploy setup. The full history is in the git log.

## Open-source components used

| Component | Used for | License |
|---|---|---|
| [`@pm-amm/sdk`](https://www.npmjs.com/package/@pm-amm/sdk) 0.2.0 (PREDICT) | pm-AMM instructions, PDAs, IDL | MIT |
| `@solana/web3.js` 1.x, `@solana/kit`, `@solana/spl-token` | Transactions, token accounts | MIT / MIT / Apache-2.0 |
| `@anchor-lang/core` | Anchor client for pm-AMM | MIT OR Apache-2.0 |
| Privy (`@privy-io/expo`, `@privy-io/react-auth`, `@privy-io/node`) | Embedded wallet, signers | Apache-2.0 |
| Expo, React Native, expo-router, react-native-web | Mobile + web app | MIT |
| TanStack Query, zustand | Client data and state | MIT |
| Next.js | Admin | MIT |
| FastAPI, Uvicorn, asyncpg, Pydantic, httpx, PyJWT, redis-py | API gateway | MIT / BSD-3 / Apache-2.0 / MIT / BSD-3 / MIT / MIT |
| tonic, prost, tokio, protox | Rust gRPC router | MIT / Apache-2.0 / MIT / MIT OR Apache-2.0 |
| `@grpc/grpc-js`, ioredis, node-postgres (`pg`) | Service plumbing | Apache-2.0 / MIT / MIT |
| vitest, pytest, proptest, ruff, mypy, gitleaks | Tests and checks | MIT (proptest: MIT OR Apache-2.0) |
| Fredoka, Inter (`@expo-google-fonts`) | Fonts | SIL OFL 1.1 |

Services and APIs (not open source): Jupiter Prediction API, PREDICT pm-AMM program, Pyth Hermes, Open-Meteo, FRED, API-Sports, Privy, Relay, Helius / OrbitFlare RPC.

## Data sources and terms

- Weather data by [Open-Meteo.com](https://open-meteo.com/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Includes Copernicus C3S / ECMWF reanalysis and the GeoNames location database (CC BY). The free API is non-commercial: a commercial launch needs an Open-Meteo subscription ([`docs/venues/weather.md`](docs/venues/weather.md)).
- This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis. [FRED API Terms of Use](https://fred.stlouisfed.org/docs/api/terms_of_use.html).
- Price data: [Pyth Network](https://pyth.network). Sports results: API-Sports ([`docs/venues/sports.md`](docs/venues/sports.md)).
- Market data and trading: Jupiter Prediction API (Polymarket, Jupiter Forecast). Forefi does not use Kalshi data in any form.
- RPC: Helius / OrbitFlare (set via `SOLANA_RPC_URL`).

## License

[MIT](LICENSE) © Forefi contributors. See [CONTRIBUTING.md](CONTRIBUTING.md).
