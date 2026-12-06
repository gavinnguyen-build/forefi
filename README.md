# Forefi

**Call it before it happens.** Every market. One balance. Your crew.

A FOMO-style mobile app for prediction markets on Solana: one dollar balance, type an amount → see your shares → slide. Forefi routes each order to the best price, and the social layer (follow, copy, open your own market) runs on PREDICT's pm-AMM.

- Product spec: [`SPEC.md`](SPEC.md) (§0 and §19 win) · rules: [`CLAUDE.md`](CLAUDE.md)
- How services talk: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · status: [`docs/PROGRESS.md`](docs/PROGRESS.md)
- Verified venue notes: [`docs/venues/`](docs/venues)
- Design (fixed): [`design/`](design) — 36 artboards

## Layout
```
apps/mobile      Expo / React Native         apps/api     FastAPI gateway
apps/admin       Next.js (matches, disputes, coverage)
services/router  Rust gRPC                   services/executor  order state machine + signing
services/indexer · keepers · positions       packages/venues    one adapter per venue
packages/shared-types · packages/proto       infra/             docker-compose, migrations
```

## Run it locally
Needs Node 20+, pnpm, uv, cargo, Docker.

```bash
cp .env.example .env                 # fill in keys you have; dev sign-in works without Privy
pnpm install
pnpm dev:infra                       # Postgres :5442 (schema auto-applied), Redis :6389

(cd services/router && cargo run --release)          # :8791
pnpm --filter @forefi/executor dev                   # :8790
(cd apps/api && uv run uvicorn forefi_api.main:app --port 8787)
pnpm --filter @forefi/indexer dev                    # fills markets from the venues
pnpm --filter @forefi/keepers dev

cd apps/mobile && cp .env.example .env && npx expo start --port 8095   # press w for web, i for iOS
```

## Tests
```bash
pnpm typecheck && pnpm test          # TS unit + integration (needs dev infra up)
pnpm test:live                       # contract tests against the real venue APIs
(cd apps/api && uv run pytest -q)
(cd services/router && cargo test)
```

## Credits
RPC: Helius / OrbitFlare. Markets: Jupiter Prediction API, World, PREDICT pm-AMM. Wallets: Privy. Deposits: Relay.
