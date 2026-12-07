# Contributing to Forefi

Thanks for helping. Please keep changes small and focused.

## Before you start
- Read [`SPEC.md`](SPEC.md) (§0 and §19 override everything else) and [`CLAUDE.md`](CLAUDE.md) (hard rules). If code and SPEC disagree, open an issue instead of guessing.
- Scope is **Solana only**: World, Jupiter Prediction API and PREDICT pm-AMM.

## Hard rules (short version)
- Never store, log or send a user's private key or seed. The backend signs only through the Privy signer, and only through `GuardedSigner`.
- Every venue goes through `VenueAdapter` (`packages/venues`). Never call a venue SDK from anywhere else.
- Money is an integer in token decimals (`bigint` / `u64` / `int`). Never use a float for money.
- Executor changes must stay idempotent and crash-resumable. Write the state to the DB before sending a transaction.
- Do not guess venue endpoints: read the real docs and write what you find in `docs/venues/<venue>.md`, with a recorded fixture.
- Naming: `pm_amm` means PREDICT pm-AMM. Do not abbreviate it to `predict`.

## Dev loop
```bash
pnpm install && pnpm dev:infra
pnpm typecheck && pnpm test
(cd apps/api && uv run ruff check . && uv run mypy && uv run pytest -q)
(cd services/router && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
```
Tests that hit real venue APIs live in `*.live.test.ts` and run with `pnpm test:live`. CI runs them nightly, not on PRs.

## Pull requests
- Use one topic per PR and write a clear commit message (`feat(executor): …`, `fix(api): …`).
- Add tests: unit tests for math (router, pm-AMM, fees), contract tests plus a fixture for adapters, and integration tests with a mock venue for the executor.
- Never commit secrets (`.env`, keypairs, `*.pem`). CI runs gitleaks over the full history. If a false positive is unavoidable, add a narrow regex to `.gitleaks.toml`, never a whole path.
- UI must follow the design canvas in `design/`. Never show chain, bridge, gas or token jargon on the main screens.

By contributing you agree that your work is licensed under the [MIT License](LICENSE).
