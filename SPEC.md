# SPEC — Chain-abstracted Social Prediction Market (mobile)

> Working name: **Forefi**
> Date: 2026-12-06 · Hackathon: Solana Perps & Prediction Markets (Main track + bounty "Best use of the pm-AMM by PREDICT")
> Status: complete product — not split into phases. The "Build order" section (§14) is only the order of technical dependencies, not a scope cut.

---

## 0. Locked decisions (2026-12-07) — override every section below in case of conflict
1. **Name: Forefi.** Mascot: the fox **Fi** (one eye open, one eye winking). Solana colors: purple `#9945FF`, green `#14F195` (YES), pink `#FF4D8D` (NO), background `#0C0A14`. Fonts Fredoka + Inter. UI follows the canvas "Forefi — Mascot & UI/UX" (36 screens): little text, no exposed chain/bridge/gas, English.
2. **Hackathon:** Solana Perps & Prediction Markets, submission deadline **Tuesday 8/12/2026 16:00 ET** (= 04:00 Wednesday 9/12 Vietnam time). Main track is scored on 4 points: real user/problem · demo runs the full loop · reason for being on Solana · execution quality. The pm-AMM bounty weighs on-chain traction heavily, requires a public repo + a short demo.
3. **pm-AMM is mandatory** (create markets, trade, resolve). Dispute/oracle/advanced LP parts come later.
4. **Solana only.** Drop all EVM: no predict.fun, Opinion, Limitless, Polymarket-direct; no EVM wallet, no bridge, no cross-chain Sweeper, no `BridgeProvider`. Venues: **World (integrate early, priority)** · **Jupiter Prediction API** (Polymarket + Jupiter Forecast) · **pm-AMM** (mainnet). Every section below that mentions EVM/bridge (§3 the BNB/Base/Polygon rows, §6, the cross-chain part of §5, §7, §8, §13, §14, §17, §18) is considered **out of scope**, saved for a later version.
   - **World:** settles in CASH → the app automatically swaps USDC↔CASH (Jupiter) in the same buy/sell transaction; the user only sees `$`. First task: read `docs.world.xyz`, confirm the program ID, API/SDK access rights, builder fee; if access must be requested, contact World via the hackathon channel immediately.
   - Wallet: only one embedded Solana wallet + a one-time signing permission with limits.
   - **Deposits are still multi-chain:** the user deposits any token from any chain (along with card/Apple Pay). A deposit provider (candidates: Unifold, Relay, deBridge) automatically converts and transfers to **USDC on Solana**. This is a one-way flow for deposits only; markets and orders are still only on Solana. Withdrawals: USDC on Solana.
5. **Publishing (App Store/Play) comes later.** For now the app just needs to run, without bugs.
6. **Market types:** Yes/No **and** multiple-choice (an event with multiple outcomes, each outcome has Yes/No) — following the Polymarket standard. Data model: `events` 1—n `markets`.
7. **User money (friendly to people who don't know crypto):**
   - One `$` balance. Selling or winning a market → money is **automatically added to the balance**, no "claim" step, no choosing an exchange.
   - **Each order goes to only one venue** with the best all-in price (no order splitting). The position remembers its venue; selling always goes back to that same venue, invisible to the user.
8. **Day-one feed:** the indexer **tracks large public wallets** on the venues and shows them as "sharp" (label "Tracked wallet") so they can be followed/copied right away; real users are added over time.
9. **Simple copy-trade:** copy = buy the same side as the source wallet, amount set by the user, at the current price. Risk is the user's own decision; UI shows only one line: "You copy at the live price. It can differ from <name>'s."
10. **Market: global.** Not designed specifically for Vietnam. Still keep `regionPolicy()` in the adapter to block per each venue's rules.
11. **Quality:** usable MVP, no bugs. Player protection (deposit limits, self-exclusion) comes later; only 18+ at the login screen is needed.
12. **Update 2026-12-07 (Prompt 1):**
   - **Kalshi has closed on Solana**, DFlow no longer has a prediction market product. **Do not use Kalshi data in any form** (index, display, settling markets) — Kalshi's data terms prohibit it. No DFlow adapter; Kalshi code/fixtures have been deleted.
   - **Jupiter Prediction API** (`https://api.jup.ag/prediction/v1`, header `x-api-key`): provider `polymarket` (default) and `bisonfi` = **Jupiter Forecast** (5- and 15-minute up/down rounds, BTC 24/7, SPCX during US exchange hours; 5–1,000 USDC; pays out automatically). `depositMint` always sends **USDC**. Quotes subtract `estimatedTotalFeeUsd`. Minimum order $5. Some regions are rejected → "Not open in your region". Free 1 RPS, keyless 0.5 RPS.
   - **pm-AMM runs on mainnet** (the bounty scores real on-chain traction), market types with a cancel/refund path (see `docs/DECISIONS.md`); the keeper holds the resolver key and settles per Pyth or a public source + 24h dispute; if overdue and nobody settles → cancel/refund. The Crew section only shows markets created via Forefi.
   - **1-tap with real money is off by default** (`ONE_TAP_REAL_MONEY`) until the real-money smoke tests (`scripts/smoke/`) all pass.

---

## 1. Vision
**Erase the boundaries between every prediction market on every chain.**
The user deposits once, sees **one balance in $**, types an amount, sees how many shares they get, swipes once and it's done. The user never sees the words "chain", "bridge", "gas", "sign transaction". The app automatically finds the best price across all venues — like FOMO does with tokens.

On top of that is a **FOMO-style social network**: see which markets friends/sharps are entering, copy with one tap, create your own markets (on PREDICT's pm-AMM) and earn creator fees.

## 2. Product principles (non-negotiable)
1. **One balance.** Shown in USD. Do not show token, chain, collateral.
2. **Sign at most once** — when enabling "1-tap trading" during onboarding. After that every trade/sell/redeem/bridge runs in the background.
3. **Enter $ → see the number of shares → swipe.** The quote is the *all-in* price (venue fee + bridge + swap + gas + app fee).
4. **The app optimizes price automatically**: routes each order to the one venue with the best price.
5. **Non-custodial**: money sits in the user's own wallet; the app only signs within the policy the user granted; the user can revoke at any time.
6. **Cover ≥ 80% of markets available in the wider market**, measured publicly.
7. **pm-AMM is the core of the social layer**: every user-created market is a pm-AMM market.

## 3. Venues
Every venue is **tradable** (buy, sell, redeem) — there are no display-only venues.

| Venue | Chain | Collateral | Entry path | Notes |
|---|---|---|---|---|
| **Polymarket** | Solana (via Jupiter) + Polygon (direct) | USDC / Polymarket's Polygon collateral | Jupiter Prediction API; CLOB V2 + builder code + gasless relayer | Direct to cover what Jupiter lacks + earn the builder fee |
| **Jupiter Forecast** | Solana | USDC | Jupiter Prediction API, `provider=bisonfi` | 5/15-minute up/down rounds (BTC, SPCX). Fills immediately in `/execute`, pays out automatically |
| **World (world.xyz)** | Solana | **CASH** | Order/Metadata API + TS SDK (`docs.world.xyz`) | Resolves via Chainlink. **Main track judge** |
| **predict.fun** | BNB | **USDT BSC (18 decimals)** — TODO-verify (another source says USDC) | REST + WS + TS/Python SDK, self-generated API key at `developers.predict.fun`, EIP-712, Predict Account (Kernel smart wallet) | Same CTF design as Polymarket v1 → reuse the CTF adapter. Collateral earns Venus yield |
| **Opinion** | BNB | TODO-verify | Open API + CLOB SDK | |
| **Limitless** | Base | USDC | `limitless-sdk` / API | |
| **pm-AMM (PREDICT)** | Solana | USDC | `@pm-amm/sdk` (34 instruction), program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (same ID devnet/mainnet), repo `sparkfun-labs/pm-amm`, builder kit `predict-pm-amm.dev/hackathon.md`, `predict-pm-amm.dev/llms.txt` | Social markets. 2% fee on the USDC side (50% protocol / 50% creator), YES↔NO swap free. Resolved by authority. Not audited, upgrade authority is 1 key |

> ⚠️ Name clearly in code: `predictfun` (BNB) ≠ `pm_amm` (PREDICT, Solana).

**Adapter interface** (every venue implements the same):
```ts
interface VenueAdapter {
  id: VenueId; chain: ChainId; collateral: TokenRef;
  listMarkets(cursor?): AsyncIterable<NormalizedMarket>;
  streamPrices(marketIds): AsyncIterable<PriceUpdate>;
  getLiquidity(marketId, outcome, side): Liquidity;      // orderbook depth | AMM curve | RFQ
  quote(req: QuoteRequest): VenueQuote;                   // all-in, in the venue's collateral
  buildBuy(q: VenueQuote, wallet): UnsignedTx[] | SignedOrderIntent;
  buildSell(...); buildRedeem(...);
  getPositions(wallet): Position[];
  regionPolicy(): RegionRule[];
}
```

## 4. Wallets and authorization — "sign once"
- **Privy** embedded wallets: each user has a **Solana wallet + EVM wallet** created at login (Apple/Google/email). The user does not see addresses unless they open "Advanced".
- **Session signer with policy** (TODO-verify the feature name & Privy's current policy capabilities for both Solana and EVM): during onboarding the user taps **"Enable 1-tap trading"** = signs **once** to grant the backend permission to sign within the scope:
  - Only calls the **allowlist**: venue programs/contracts, bridge/intent, swap, USDC/CASH/USDT approve to the correct spender.
  - **Limits**: each order ≤ X$, each day ≤ Y$ (user-adjustable).
  - **Duration** (e.g. 30 days, auto-renewed with 1 signature).
  - **Never** allows transferring money to an external address. Withdrawals always require the user to sign on the device.
  - One-tap revoke in Settings.
- Orders exceeding the policy → the app automatically opens an on-device signing screen (fallback), no error.
- Gas: sponsored on every chain (the app's Solana fee payer; EVM paymaster / the venue's gasless relayer). Gas cost is folded into the all-in price.

## 5. Unified Balance
- **Home = USDC on Solana** in the user's Solana wallet. This is the displayed "Balance".
- Money sitting on other chains (pending trades, sale proceeds, winnings) is **automatically swept home** by the Sweeper.
- Displayed balance = Solana USDC + money in transit home (marked "processing") + value of open positions (separate tab).
- **Deposits**: card/Apple Pay (onramp) · any token/chain (deposit infra — candidate: Unifold; or intent bridge) → always to Solana USDC.
- **Withdrawals**: to an external wallet (requires user signature) or offramp.

## 6. Chain abstraction — Bridge & Swap
- **Intent bridge** sits behind a `BridgeProvider` interface (provider is replaceable — lesson from OneBalance shutting down its API in 5/2026). Candidates: Relay, deBridge, Across, Mayan, LI.FI. The router picks a provider by fee + time + reliability, with fallback.
- **Collateral swap** is inside the same intent when possible: USDC(Sol) → USDT(BSC) for predict.fun; USDC → CASH for World (Jupiter swap); etc.
- **Universal accounts** (Particle) are an alternative to evaluate — not a mandatory dependency.
- **Inventory buffer (optional, configurable)**: keep a little collateral on the user's EVM wallet after the first trade so the next order doesn't wait for a bridge; the Sweeper reclaims it when idle for more than N hours.

## 7. Smart Order Router (SOR)
Input: `market_group`, outcome, side (buy/sell), USD amount (or number of shares).
1. **Candidates**: every venue with a market in that group that has passed the region gate.
2. **Per-venue matching model**:
   - CLOB (Polymarket, predict.fun, Opinion, Limitless): walk the orderbook depth.
   - AMM (pm-AMM): compute from the pm-AMM invariant (L_eff by √(1−t/T)) — use math from the SDK.
   - RFQ/API (Jupiter, DFlow, World): get quotes directly.
3. **Cross-chain cost**: bridge fee + swap + gas + **latency penalty** (expected price movement during the bridge time; live markets are penalized more heavily).
4. **Optimization**: choose **one venue** for the most shares (buy). Sell always goes to the venue holding the position. No order splitting (see §0.7).
5. **Constraints**: only combine venues within the same `market_group` whose resolution rules are verified equivalent (§9). Maximum slippage set by the user (default 2%).
6. Returns: total shares, average price, payout if winning, breakdown (hidden by default), estimated time, quote TTL.

The heavy computation (depth walk, split optimizer) is written as a **Rust worker** (gRPC).

## 8. Execution Engine
State machine for each order (stored in DB, idempotent, resumable after crash):
```
QUOTED → ACCEPTED → (FUNDING: bridge/swap if needed) → PLACING → FILLED | PARTIAL → RECONCILED
                                   ↘ FAILED → REFUNDING → REFUNDED (money back home)
```
- Re-quote if the price deviates beyond slippage after the bridge completes; if still bad → cancel and refund home.
- Partial fill → the remainder goes home.
- Sell: the reverse (sell on the venue → sweep home).
- **Redeem Keeper**: watches resolution on every venue → auto-redeems → sweeps home → push notification "You won $X".
- Every step has its tx hash stored; an "Order details" screen (hidden behind a button) for advanced users.

## 9. Market Index & Matcher
- **Indexer** for every venue: poll + stream → normalized `markets` table (title, outcomes, resolution rules, resolution source, close time, price, depth, volume).
- **Matcher** merges duplicate markets into a `market_group`:
  1. Filter candidates: category + close time (±48h) + embedding cosine (pgvector).
  2. An LLM reads both sides' resolution rules → `same | different | unsure` + reason + score.
  3. `same` with a high score → merged automatically; `unsure` → review queue (admin UI).
  4. Two markets that differ only in resolution rules are **never** merged for routing.
- **Coverage**: `coverage_snapshots` per venue — share of active markets indexed, by market count and by volume. Public screen in the app + internal dashboard. Target ≥ 80% overall (in practice aiming for ~100% on integrated venues).

## 10. Social — FOMO-style
- **Feed** (Following / For you): activity cards — avatar · "just bought YES $50 @ 62¢" · market · current price · their PnL · **Copy** button (1 tap, same direction, my default amount). "New market" cards created by users (pm-AMM). "Hot market" cards (price/volume movement).
- **Follow**, suggested sharps during onboarding, **leaderboard** (PnL, win rate, ROI — day/week/season).
- **Automatic copy-trade** (optional): follow a sharp with $/order, $/day limits — runs within the session signer policy.
- **Comments** on markets and on activity; reactions.
- **Profile**: PnL, win rate, open positions (public/hidden), markets created, creator fees earned, followers.
- **Challenges**: create a pm-AMM market from a question and tag friends.
- **Push notifications**: someone I follow enters a market; a market I hold moves sharply; closing soon; resolved/won; someone copies me.
- **Share**: deep link + card image (PnL, position) for X/Telegram.

## 11. Social markets on pm-AMM
- **Create market**: question · type (binary / multi-outcome 2–32) · deadline · starting price · USDC seed amount · **resolution source** (choose: Pyth/Switchboard/Chainlink price oracle · URL/public source · manual with dispute) · creator bond.
- Call `createMarket({ name, durationSecs, initialPriceBps, depositUsdc })` (and the multi-outcome variant) → post to the feed.
- **Creator receives 50% of fees** (2% on the USDC side). Shown on the profile.
- **LP**: the creator is the first LP; other users can add liquidity. The keeper calls `accrue` periodically (permissionless) to pay LPs the gradually withdrawn liquidity.
- **Resolve** (pm-AMM currently only has authority, no oracle/dispute yet):
  - The app holds resolution authority via a **Resolver** service with a process:
    - Markets with an oracle → auto-resolve per the oracle (Pyth/Switchboard/Chainlink adapter — contributed back to PREDICT).
    - Manual markets → creator proposes the outcome + evidence → **24h dispute window** (anyone can report with a bond) → if disputed: a moderator decides; the wrong side loses its bond.
  - Seed/position limits per market (not audited).
- **Multi-outcome**: normalize probabilities when displaying (they only sum to 1 at seed and resolve).

## 12. Screens
1. **Onboarding**: log in → create wallet (in the background) → **Enable 1-tap trading** (sign once, explain limits) → deposit → choose topics of interest → follow suggested sharps.
2. **Home/Feed**: Following / For you, activity cards, Copy.
3. **Explore**: Trending · Sports · Crypto · Politics · Economy · Culture · Community markets. Search the full index. Filters: closing soon, volume, movement.
4. **Market detail**: question, YES/NO price (best price across the whole market), chart, resolution rules (per the venue that actually fills), who is holding, comments, Buy YES/NO buttons.
5. **Trade sheet**: large $ numeric keypad, quick buttons ($5/$10/$25/$100/Max) → "You get ≈ 161 YES shares · Win and get $161" → swipe to buy → animation + haptic. No venue selection screen.
6. **Sell**: from a position → enter % or $ → see $ received → swipe.
7. **Create market** (pm-AMM).
8. **Portfolio**: open positions (merged across all venues), PnL, history, status of orders in progress.
9. **Profile** (mine / others), **Leaderboard**.
10. **Wallet**: balance, deposit, withdraw, history. "Advanced": wallet address per chain, export key, revoke session signer, limits.
11. **Notifications**, **Settings** (limits, slippage, copy-trade, position privacy, region).
12. Public **Coverage**: % of markets per venue.

## 13. Architecture
```
Mobile — Expo / React Native (TS)
  Privy SDK (login, embedded Solana + EVM, session signer grant)
  UI: feed, trade sheet, charts; deep links; push (Expo notifications)

API Gateway — FastAPI (Python 3.12)
  auth (Privy JWT) · REST + WebSocket (prices, realtime feed)

Services
  indexer      (TS workers — use the venue's official SDK)
  matcher      (Python — embeddings + LLM via LiteLLM)
  router       (Rust gRPC — depth walk, split optimizer)
  executor     (TS workers — build/sign tx via Privy session signer, state machine)
  bridge       (TS — BridgeProvider interface, multi-provider)
  sweeper / redeem-keeper / pm-amm-keeper (accrue) / resolver
  social       (Python — feed fan-out, follow, comment, leaderboard)
  positions    (TS — Helius webhooks Solana + EVM indexers → positions, PnL)
  notifier     (push)
  compliance   (region gating, venue rules)

Data: Supabase Postgres + pgvector · Redis (queue, price cache, rate limit)
Infra: Hetzner + Coolify · Cloudflare Tunnel · RPC: Helius / OrbitFlare (free for participants — give credit) + RPC Polygon/BSC/Base
Observability: OpenTelemetry, Sentry, order status dashboard
```
> Reason executor/indexer/bridge are written in **TypeScript**: the official SDKs of pm-AMM, World, Polymarket CLOB V2, predict.fun all have TS versions. Python is kept for API, social, matcher; Rust for router.

### Data model (condensed)
```sql
users(id, privy_id, handle, avatar, region, created_at)
wallets(user_id, chain, address, kind)                         -- solana | evm
session_grants(user_id, signer_id, policy jsonb, expires_at, revoked_at)
venues(id, name, chain, collateral, enabled)
markets(id, venue_id, venue_market_id, title, category, outcomes jsonb,
        resolution_rules, resolution_source, close_time, status,
        best_bid, best_ask, depth jsonb, volume_24h, creator_user_id, embedding vector)
market_groups(id, canonical_title, category, close_time)
market_group_members(group_id, market_id, match_score, verdict, verified_by)
orders(id, user_id, group_id, outcome, side, usd_in, shares_out_est, state,
       quote jsonb, legs jsonb, created_at, updated_at)            -- legs: venue, bridge, tx hashes
positions(user_id, market_id, outcome, shares, avg_price, realized_pnl)
balances_view  -- materialized: home USDC + in-flight + per-chain dust
follows(follower_id, followee_id) · copy_rules(user_id, target_id, per_trade, per_day, active)
posts(id, user_id, kind, market_id, order_id, body) · comments(...) · reactions(...)
pm_amm_markets(market_id, creator_id, seed_usdc, resolution_mode, bond, dispute_deadline, outcome)
disputes(id, market_id, reporter_id, bond, claim, status)
coverage_snapshots(venue_id, total_active, indexed, volume_total, volume_indexed, ts)
```

### Main API
```
GET  /markets?q&category&sort      GET /groups/{id}
POST /quote {group_id, outcome, side, usd|shares}   → quote_id, shares, avg_price, payout, eta
POST /orders {quote_id}             → order_id (stream status via WS)
POST /markets/pm-amm               POST /markets/{id}/resolve-proposal  POST /disputes
GET  /feed?tab                      POST /follow  POST /copy-rules  POST /comments
GET  /me/balance  /me/positions  /me/orders
POST /deposit/intent               POST /withdraw (requires user signature)
GET  /coverage
```

## 14. Build order (dependencies, not a scope cut)
```
[A] Monorepo + infra + Supabase schema
 ├─[B] Privy auth + Solana/EVM wallets + session signer + policy ──┐
 ├─[C] Venue adapters (each venue in parallel) ── [D] Indexer ── [E] Matcher ── [F] Router
 ├─[G] BridgeProvider + swap ─────────────────────────────────┤
 └─[H] Social core (users, follow, posts, comments)           │
[I] Executor state machine  ←── B, C, F, G
[J] Positions + PnL + Sweeper + Redeem keeper  ←── I
[K] pm-AMM create/LP/accrue keeper + Resolver/dispute/oracle adapters ←── B, C
[L] Mobile app all screens ←── APIs of every block above
[M] Automatic copy-trade, leaderboard, notifications, share cards ←── H, I, J
[N] Coverage dashboard, compliance gating, observability, load test, security review
```
Maximum parallelism: C (one agent/branch per venue), G, H, L (UI with mock API).

## 15. Revenue
- Small app fee added to the all-in price (shown in the breakdown).
- Polymarket builder fee (taker/maker, configurable) · Kalshi builder code · builder programs of World/Jupiter/DFlow/predict.fun (TODO-verify).
- pm-AMM: the creator fee share when the app is the creator (official markets) — creator users keep their 50%.

## 16. Pitch
- **Why pm-AMM** for social markets (the bounty's question): small, niche, short-lived markets → CLOBs have no market maker so the book is empty; CPMM makes LPs lose nearly everything near expiry; LMSR needs an operator subsidy; parimutuel has no continuous price so it can't be copy-traded. Dynamic pm-AMM keeps LVR uniform and withdraws liquidity gradually → a creator with a small seed can still run a market.
- **For Solana**: Solana is where the user's balance lives; all prediction market liquidity (including BNB/Base/Polygon) is pulled in for Solana users.
- **For World**: adds order flow and mobile users to World.
- **Different from Agg / Jupiter**: they are price-comparison terminals. We are a FOMO-style mobile **social network** + social markets on pm-AMM; aggregation is the foundation.
- Live metrics: coverage %, number of user-created pm-AMM markets, mainnet volume, number of users.

## 17. Risks
| Risk | Mitigation |
|---|---|
| Bridge latency moves the price | Latency penalty in the router, re-quote, inventory buffer, automatic refund |
| Beta APIs change (Jupiter, predict.fun REST) | Adapter + contract tests run daily, with a fallback source (DFlow) |
| Bridge provider shuts down | Multi-source `BridgeProvider` |
| Session signer abused | Allowlist + limits + duration + never allow external transfers + audit log |
| Wrongly merging markets with different rules | Conservative matcher + manual review + show the original rules |
| Social market resolution manipulated | Oracle when possible, bond + dispute, size limits |
| Regional legal issues (Kalshi, Polymarket…) | Region gating in the adapter, clear terms |
| pm-AMM not audited | Seed/position limits, monitor upgrade authority |

## 18. TODO-verify before coding (read the real docs, don't guess)
- [ ] Privy: session signer / delegated signing feature + policy engine for **both Solana and EVM**; current limitations.
- [ ] Jupiter Prediction API: order/sell/redeem endpoints, % of Polymarket markets covered, fees, regional conditions, builder program.
- [x] ~~DFlow~~ — no longer has a product (§0.12).
- [ ] World: program ID, API key/whitelist, builder fee, CASH flow.
- [ ] Polymarket CLOB V2: current collateral on Polygon, builder fee limits, relayer tiers.
- [ ] predict.fun: actual collateral (USDT vs USDC), Predict Account flow, rate limit.
- [ ] Opinion, Limitless: SDK, auth, collateral, order signing.
- [ ] pm-AMM: API reference (`doc/api-reference.md`), multi-outcome instruction, accrue, market creation permissions.
- [ ] Bridge providers: Solana↔Polygon/BSC/Base support, fees, time, SDK.
- [ ] Onramp support for Vietnam/SEA users.
- [ ] Hackathon rules: can one product be submitted to both the main track + bounty.

---

## 19. Changes after verifying docs (2026-12-07) — override the sections above in case of conflict
Details + sources: `docs/venues/*.md`. Real response fixtures: `packages/venues/fixtures/`.

| # | Old SPEC says | Verified reality | Decision in code |
|---|---|---|---|
| 1 | DFlow is the fallback Kalshi source | DFlow no longer has a prediction market product; Kalshi closed on Solana | **No DFlow adapter**, venue `dflow` removed from the schema. Do not use Kalshi data (terms prohibit it) |
| 2 | Jupiter covers Polymarket + Kalshi | Jupiter Prediction API in practice only has Polymarket left; buying Kalshi returns `kalshi_buys_disabled` | The indexer never calls `provider=kalshi`. Add Jupiter Forecast (`bisonfi`). Coverage = number of tradable markets per source |
| 3 | Sell/win → USDC | Jupiter pays **JupUSD**; minimum buy order **$5**; actual fee 2–5% of notional (read from `estimatedTotalFeeUsd`) | Always send `depositMint` = USDC. `$` balance = USDC + JupUSD (if winnings arrive in JupUSD, the keeper converts to USDC). All-in quote subtracts `estimatedTotalFeeUsd` |
| 4 | "No claim step" | Jupiter `claim` and pm-AMM `claim_winnings` both require the holder's signature | The keeper signs claims via the user's session signer (within the allowlist) → the user still doesn't see a claim step. If 1-tap isn't enabled → the app automatically opens on-device signing |
| 5 | World has a TS SDK, open to all | No SDK; every call needs `x-api-key` (Google Form, 2–5 days); `/order` returns a v1 tx, must be sent via `lander.world.xyz`; no separate USDC↔CASH swap needed (World's router does it) | `world` adapter written from the OpenAPI, **disabled until `WORLD_API_KEY` is available**. Need to request the key immediately |
| 6 | pm-AMM: L_eff ∝ √(1−t/T) | L_eff = L₀·√(end_ts − now) (seconds remaining) | Use the math from SDK `@pm-amm/sdk@0.2.0`; rescale reserves to "now" before quoting |
| 7 | Creator "receives fees" | No fee-collection instruction: 50% of fees go straight to the creator's USDC ATA in each swap | Only needs indexing for display |
| 8 | The app's Resolver holds authority + dispute | `market.authority` = creator; only manual resolve after `end_ts`; no on-chain oracle/dispute | Replaced by market types with their own resolver + a cancel path (`docs/DECISIONS.md`); the resolver keeper settles per Pyth or proposal + 24h off-chain dispute |
| 9 | Bounty scores "on-chain traction" | `hackathon.md` only requires a usable app + a deployed URL on **devnet** + repo | The project owner confirmed the bounty scores real on-chain traction → **mainnet** (`PM_AMM_CLUSTER=mainnet`), devnet only for testing. Web build (Expo web) to have a deploy URL |
| 10 | Privy "session signer" | Current name: **signers** (`useSigners().addSigners`); Solana policy has no daily/USD limits; `@privy-io/expo` needs a dev build, doesn't run on web | $/order and $/day limits are checked by the executor before signing; Privy policy handles the program allowlist + blocking external transfers. Web uses `@privy-io/react-auth` |
| 11 | Deposit: Unifold/Relay/deBridge | Unifold closed its docs; deBridge has no deposit address | **Relay deposit address** (crypto) + **Privy funding / MoonPay** (card, Apple Pay) |
| 12 | Crew markets settled by "public source" (link) + creator proposal + 24h dispute | Nobody can settle automatically; if the creator disappears / settles wrongly, money gets stuck | **D6:** new crew markets can only be created when Forefi settles automatically from machine-readable data: Pyth (prices), Open-Meteo (weather), FRED (economics), API-Sports (sports). The API generates rules + timing from the data selection; the keeper settles by exactly those rules. Old `source` markets still run the old flow. Bet vault: not used (`docs/venues/pm_amm_bet_vault.md`). See `docs/venues/{weather,fred,sports}.md` |
| 13 | Creator posts a bond when creating a crew market | New crew markets settle themselves from data (D6): no proposal/dispute so the bond no longer serves a purpose | Remove the bond from the market creation flow (UI + API, `total` = seed). Old markets still show the bond. Deviation from canvas `CreateMoney` (bond line removed) is intentional |

Needs a human (cannot be automated): request `WORLD_API_KEY`; create the Privy app (app id/secret, key quorum, policy); Relay API key; Helius/OrbitFlare RPC key.
