# Submission — Solana Perps & Prediction Markets hackathon

**Deadline: Tue 8 Dec 2026, 16:00 ET** (Wed 9 Dec 04:00 Vietnam time).
Tracks: **Main track** + **"Best use of the pm-AMM by PREDICT"** bounty.

Nothing in this file has been pushed. The lead runs these steps by hand.

## Links to fill in

| What | Link |
|---|---|
| Public repo | `https://github.com/<OWNER>/<REPO>` |
| Demo video (≤ 3 min) | `<VIDEO_URL>` |
| Deployed web app (Expo web) | `<DEMO_URL>` |
| pm-AMM bounty deployment (devnet, see below) | `<DEVNET_DEMO_URL>` |
| On-chain proof (Solscan links), if any | `<TX_LINKS or "none yet">` |

When the repo exists, replace `OWNER/REPO` in `README.md` (CI badge and clone URL).

## Pre-push checklist

- [ ] `git status` is clean. No `.env`, keypair, `*.pem`, DB dump or `scripts/smoke/results/*.json` is staged (`git status --ignored` to check).
- [ ] `apps/admin/app/coverage/page.tsx` is committed. It was ignored by the old `coverage/` rule in `.gitignore`, which is fixed now: `git add apps/admin/app/coverage`.
- [ ] Secret scan is clean over the full history: `gitleaks git --log-opts="--all" --redact --config .gitleaks.toml .`
- [ ] Local CI passes: `pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`, then the `apps/api` and `services/router` commands in the README.
- [ ] `docs/media/` holds `demo.gif` plus feed / explore / market / buy / crew-create / coverage `.png`.
- [ ] README venue status still matches `docs/PROGRESS.md` (update it if real transactions happen before the deadline).
- [ ] Video recorded (`pnpm demo:record`, `docs/DEMO_SCRIPT.md`) and uploaded.
- [ ] Web app deployed (`docs/DEPLOY.md`) and opened in a fresh browser.

## Create the public repo and push

```bash
cd forefi
gh auth status                                   # logged in as the account that will own the repo
git switch main
git log --oneline | head                         # last commit is the submission state

# Option A: create + push in one go
gh repo create <OWNER>/<REPO> --public --source . --remote origin --push \
  --description "Forefi — one balance, every prediction market on Solana, crew markets on PREDICT pm-AMM"

# Option B: the repo already exists
git remote add origin git@github.com:<OWNER>/<REPO>.git
git push -u origin main

# Tag the submission
git tag -a v0.1.0-hackathon -m "Solana Perps & Prediction Markets hackathon submission"
git push origin v0.1.0-hackathon

# Optional: make the repo look finished
gh repo edit <OWNER>/<REPO> --add-topic solana --add-topic prediction-markets --add-topic pm-amm --add-topic expo
gh run list --limit 3                            # watch CI on the first push
```

Do not rewrite history after the push. The gitleaks scan (2026-12-07, 11 commits) found no real secret.

## Main-track judging (SPEC §0.2) and where we answer it

| Criterion | Our answer | Evidence |
|---|---|---|
| Real user, real problem | Prediction markets are split across venues, wallets and claim steps. Small social bets have no venue at all. | README "Problem" |
| Demo runs end to end | Sign in → feed → market → type $ → see shares → slide to buy → position → sell; open a crew market | Video, `docs/DEMO_SCRIPT.md` |
| Why Solana | One USDC balance, one embedded wallet, sign once with limits, pm-AMM on-chain markets | README "Why Solana" |
| Quality of execution | 465 TS + 59 Python + 41 Rust tests, a security review of the signing path, CI with a secret scan | README "Tests" and "Security" |

## pm-AMM bounty: requirements (from `https://predict-pm-amm.dev/hackathon.md`, read 2026-12-07)

The page asks for:
1. **"A working app anyone can open and use"**: a **deployed URL on devnet**, ideally with burner wallets so the jury can trade in one tap.
2. **The repo.**
3. A demo video is "a bonus, not a substitute".
4. Judging is "at the jury's discretion". The jury looks for a real, usable application and an interesting use case for prediction markets.
5. Built on `@pm-amm/sdk` (we use `0.2.0`). Collateral on devnet is mUSDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`, and markets must last at least 300 s.

SPEC §0.2 says the bounty weighs real on-chain traction, which is why Forefi targets **mainnet** (`PM_AMM_CLUSTER=mainnet`, SPEC §19 #9). That differs from the page, which asks for a **devnet** URL. To meet the written requirement:
- [ ] Deploy a web build with `PM_AMM_CLUSTER=devnet` (mock USDC, devnet RPC) and put that URL in the form. Alternatively, explain in the form why the main URL is mainnet.
- [ ] Create at least one crew market and make a few trades on that deployment, so the jury sees on-chain activity. Link the transactions.
- [ ] Burner wallets (recommended, not required): not built. Dev sign-in is used instead.

## Disclosure lines (paste into the submission form)

- **World:** the World integration runs on a mock server while our API key request is pending approval. The adapter follows World's OpenAPI spec and is switched off without `WORLD_API_KEY`.
- **Real-money one-tap is off.** `ONE_TAP_REAL_MONEY` defaults to false until the real-money smoke tests pass on every venue. Every order is signed on the device.
- **What is verified on chain:** one real Jupiter mainnet buy transaction was built by the venue and passed our signing guard in **dry-run** (simulated, not sent). pm-AMM create/buy/sell were **simulated** on devnet. As of this writing, **no real-money trade and no real pm-AMM transaction has been sent** by Forefi (keys and funds pending). Update this line, with Solscan links, if that changes before submitting.
- **Jupiter Forecast:** integrated, but no round was open while we tested, so it has not been traded.
- **pm-AMM program** is unaudited and has a single-key upgrade authority. Mainnet use is limited to small amounts.
- Coverage counts are real indexed markets: Polymarket via Jupiter, plus pm-AMM markets indexed from devnet.
- Third-party data: Open-Meteo (CC BY 4.0), FRED (not endorsed by the Federal Reserve Bank of St. Louis), Pyth, API-Sports. Forefi does not use Kalshi data.
- RPC credit: Helius / OrbitFlare (if used in the deployed build).
