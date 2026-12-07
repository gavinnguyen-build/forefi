# Forefi — how the pieces talk

Read `SPEC.md` (§0 and §19 override the rest) and `CLAUDE.md` first. This file is the wiring contract between services so they can be built in parallel.

```
apps/mobile ──HTTPS/WS──► apps/api (FastAPI :8787) ──HTTP──► services/executor (:8790)
                              │  ▲                              │ uses packages/venues (VenueAdapter)
                              │  └── Redis pub/sub ◄────────────┤ gRPC ► services/router (Rust :8791)
                              ▼                                 ▼
                          Postgres (:5442)  ◄──── services/indexer, services/keepers, services/positions
```

## Ports & env (dev)
| Thing | Value |
|---|---|
| Postgres | `postgresql://forefi:forefi@localhost:5442/forefi` (`DATABASE_URL`) — schema `infra/supabase/migrations/0001_init.sql` |
| Redis | `redis://localhost:6389` (`REDIS_URL`) |
| API | `:8787`, prefix `/v1` |
| Executor internal HTTP | `:8790` (`EXECUTOR_URL`), header `x-internal-key: $INTERNAL_KEY` |
| Router gRPC | `:8791` (`ROUTER_URL`) |
| Expo | `:8095` |

All env vars live in `.env` at the repo root (see `.env.example`); never commit `.env`.

## Units
Integers everywhere: USDC micros, share micros (6 dp), price = micros per share. Postgres `bigint`. JSON carries them as **decimal strings**. No floats for money in TS (bigint), Python (int/Decimal) or Rust (u64/u128).

## Who owns what
| Owner | Writes | Notes |
|---|---|---|
| `services/indexer` | `events`, `markets`, `price_points`, `coverage_snapshots`, tracked `users`/`wallets`/`posts(kind=trade)`/`user_stats` for tracked wallets | one worker per venue, through `VenueAdapter` only |
| `services/executor` | `quotes`, `orders`, `order_events`, `positions`, `withdrawals`, `creator_payouts` state/signature, `pm_amm_markets` on-chain fields, `audit_log` | the only place that builds/signs/sends transactions |
| `services/keepers` | `settlements`, `notifications` (won/lost/closing), `pm_amm_markets.last_accrue_at`, JupUSD→USDC sweep via executor | redeem keeper, pm-amm accrue, resolver (after dispute window), sweeper |
| `apps/api` | `users`, `wallets`, `session_grants`, `follows`, `copy_rules`, `posts` (user trades, market_created), `comments`, `reactions`, `notifications`, `watchlist`, `deposits`, `disputes`, `creator_payouts` (insert), `pm_amm_markets` off-chain fields | reads everything; never touches a venue SDK |

## Executor internal API (`x-internal-key`)
JSON, camelCase, money as strings. Errors: HTTP 4xx/5xx with `ApiErrorBody` (`packages/shared-types/src/api.ts`).

```
POST /internal/quote        {userId, marketId, outcome, side, usd?, shares?}        → quotes row (camelCase) + {payout, profit?, etaSeconds, breakdown[]}
POST /internal/orders       {userId, quoteId, idempotencyKey, acceptPrice?, copiedFromUserId?} → order row
GET  /internal/orders/:id[?userId=]                                                → order row (+ toSign[] when NEEDS_SIGNATURE); 404 if userId is given and is not the owner
POST /internal/orders/:id/signed {signed: string[], userId?}                       → order row  (404 if userId is not the owner)
GET  /internal/balance/:userId                                                     → {available}   (USDC + JupUSD on chain, minus funds reserved by running orders)
POST /internal/withdraw     {userId, amount, toAddress}                            → {id, toSign:{base64,label}}
POST /internal/withdraw/:id/signed {signed, userId?}                               → {status, tx}  (404 if userId is not the owner)
POST /internal/crew/markets {userId, req: CreateMarketReq, idempotencyKey}         → {eventId, marketIds[], order}
POST /internal/crew/markets/:marketId/resolve {outcome}                            → {tx}     (called by keepers after the dispute window)
GET  /internal/crew/markets/:marketId/liquidity?usd=                               → LiquidityQuote
POST /internal/crew/markets/:marketId/liquidity {userId, usd, idempotencyKey}      → order row
POST /internal/creator-payouts/:id/send                                           → {id, amount, state, signature}  (D5: pays a creator_payouts row from Forefi's authority wallet; idempotent, crash-resumable)
POST /internal/redeem       {userId, marketId, outcome}                            → {tx | null}
POST /internal/sweep        {userId}                                               → {tx | null}  (JupUSD → USDC)
GET  /internal/chart?marketId=&range=                                              → {points:[{t, c}]}  (c = yes chance 0–100)
GET  /internal/health
```

Order rows use the DB states (`ACCEPTED|NEEDS_SIGNATURE|PLACING|FILLED|PARTIAL|RECONCILED|FAILED|REFUNDING|REFUNDED`). The API maps them to the client's `OrderState` and the three step labels of screen 13.

## Realtime
Executor/keepers `PUBLISH forefi:user:<userId>` JSON `{type:"order"|"balance"|"notification", …}` and `forefi:prices` `{type:"price", marketId, yesPrice, noPrice}`. The API's `/v1/ws` subscribes and relays to the right sockets.

## Order state machine (executor)
1. `/internal/orders`: load quote (must be unexpired, same user) → check region, balance, one-tap limits (`session_grants.per_trade_micros`, rolling 24h `per_day_micros`) → `INSERT orders … state=ACCEPTED` (unique `(user_id, idempotency_key)` makes retries safe).
2. Worker claims rows with `FOR UPDATE SKIP LOCKED`, sets `locked_until`. **Every transition is written to the DB before the side effect** (CLAUDE.md #6): build tx → store in `legs` → `PLACING` → sign → store signature → send. On restart, an order in `PLACING` with a stored signature is *looked up on chain*, never re-sent blindly.
3. Signing: `Signer.sign(userId, tx)`.
   - `PrivySigner` — user granted a signer: checks every instruction's program id against the allowlist, then asks Privy to sign.
   - No grant, or order over the limit → state `NEEDS_SIGNATURE` with `toSign[]`; the app signs on device and POSTs `/signed`.
   - `DevKeypairSigner` — only when `FOREFI_DEV_SIGNER_KEYPAIR` is set **and** `NODE_ENV != production`; signs for the one dev user whose wallet equals that keypair. It is a developer's own test wallet, never a user key.
4. `getFill` polling → `FILLED|PARTIAL` → update `positions` (venue remembered; sells go back to it) → `RECONCILED`. Failure → `FAILED` → (`REFUNDING` if funds left the wallet) → `REFUNDED`.
5. Price moved beyond slippage before sending → order `FAILED` with `error.code = "price_moved"` + `newQuoteId`; the app shows "Price moved to 66¢" and can re-POST with `acceptPrice`.

## Routing
One order → one venue (SPEC §0.7). Buy: ask every enabled adapter that lists a market in the same verified `market_group` (or just the market itself) for an all-in quote, send the candidates to the Rust router, take the one with the most shares. Sell: always the venue stored on the position. If the router is unreachable the executor applies the same rule locally (identical, deterministic tie-break by venue id) and logs it.

## Auth
`Authorization: Bearer <Privy access token>` (ES256 JWT, `aud` = `PRIVY_APP_ID`, `iss` = `privy.io`, JWKS cached). `POST /v1/auth/session` upserts `users` + `wallets` from Privy's user record.
Dev only: if `FOREFI_DEV_AUTH=1`, `Bearer dev:<handle>` is accepted and maps to a user with that handle (wallet = `FOREFI_DEV_WALLET` if set). Refused when `ENV=production`.

## Hard rules that code review will check
1. No user private key/seed is stored, logged or transmitted. 2. No path sends user funds to a non-allowlisted address without an on-device signature (withdraw always returns `toSign`). 3. Venues only via `VenueAdapter`. 4. `pm_amm` naming. 5. Integer money. 6. Idempotent executor. 7. No grouping without a verified `same` verdict. 9. One venue per order; no claim step visible. 10. No chain/bridge/gas/token words in API fields the main UI renders.
