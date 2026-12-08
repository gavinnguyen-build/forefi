# CLAUDE.md — working rules for this repo

Project: **Forefi**. Read `SPEC.md` before anything else; **§0 overrides every other section**. Current scope: **Solana only** (World, Jupiter, DFlow, pm-AMM). Do not write EVM trading code; the only exception is multi-chain deposits into Solana USDC through a deposit provider. The SPEC is the source of truth; if the code contradicts the SPEC, stop and ask.

## The product in one sentence
A FOMO-style mobile app for prediction markets: one USD balance, type $ → see your shares → slide; the app routes across every venue on every chain by itself; the social layer runs on PREDICT's pm-AMM (Solana).

## Monorepo
```
apps/
  mobile/          Expo / React Native (TS)
  api/             FastAPI (Python 3.12) — gateway, social, matcher
  admin/           Next.js — match review, disputes, coverage
services/
  router/          Rust (gRPC) — depth walk, split optimizer
  executor/        TS — order state machine, signs through the Privy session signer
  indexer/         TS — one worker per venue
  bridge/          TS — multi-source BridgeProvider
  keepers/         TS — sweeper, redeem, pm-amm accrue, resolver
  positions/       TS — Helius webhooks + EVM indexers
packages/
  venues/          TS — one adapter per venue, all behind the VenueAdapter interface
  shared-types/    TS + JSON schema generated into Python/Rust
  proto/           gRPC definitions
infra/             Coolify, docker-compose, Supabase migrations
```

## Hard rules
1. **Never** store, log or transmit a user's private key or seed. The backend signs only through the Privy session signer, within the policy the user granted.
2. **No** code path may move a user's funds to an address outside the allowlist without a signature on the device.
3. Every venue goes through `VenueAdapter`; every bridge goes through `BridgeProvider`. Never call a venue or bridge SDK directly from anywhere else.
4. Naming: `pm_amm` = PREDICT pm-AMM (Solana). `predictfun` = predict.fun (BNB). Never abbreviate to `predict`.
5. Money is an integer in the token's decimals (bigint / u128 / Decimal). Never use floats for money.
6. The executor must be idempotent and resumable after a crash; every state transition is written to the DB before the tx is sent.
7. Never merge two markets into one `market_group` for routing unless their resolution rules have been verified as equivalent.
8. **TODO-verify** items in SPEC §18: read the real docs (llms.txt, API reference, repo) before writing an adapter. Never guess endpoints. Record the findings in `docs/venues/<venue>.md`.
9. Each order goes to exactly one venue; sells and winnings are credited to the balance automatically, with no claim step.
10. The UI follows the Forefi canvas exactly (colors, fonts, copy). The UI never shows chain/bridge/gas/technical token words on main screens; only under "Advanced".

## Quality
- Tests: unit tests for math (router, pm-AMM, fees); a contract test per adapter run against the real API (tagged `@live`, run daily); executor integration tests with a mock venue.
- Every adapter has fixtures recorded from real responses.
- Lint/format: ruff + mypy (Python), eslint + tsc strict (TS), clippy (Rust).
- Small commits with clear messages; never commit secrets (.env, keys).

## Stack & infrastructure
Supabase (Postgres + pgvector), Redis, Hetzner + Coolify, Cloudflare Tunnel, LiteLLM for LLMs, Helius/OrbitFlare RPC. Credit OrbitFlare/Helius in the submission if used.
