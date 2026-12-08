# World (world.xyz) — venue verification

Verified 2026-12-06/07 against `docs.world.xyz` (llms.txt, llms-full.txt, both OpenAPI specs), Solana mainnet RPC, and Jupiter's public API.
Re-read 2026-12-07 (the per-page `.md` API reference and concept pages listed under Sources) to align the adapter and build the local mock.
Anything not confirmed from a real source is marked **`TODO(world-live): verify`**; the same tag marks the matching lines in `packages/venues/src/world/*`.

Legend: **[docs]** = stated in World docs/OpenAPI · **[chain]** = read from Solana mainnet · **[live]** = observed from a live HTTP call · **[press]** = news reporting only.

## Summary

- World is a Solana-native, self-custodial, binary (YES/NO) prediction market protocol. Settlement token is **CASH**. Every market resolves through Chainlink. [docs]
- **API access is gated.** Every REST, WebSocket and transaction-submission request needs an `x-api-key`. Keys are requested through a Google Form; stated turnaround is 2–5 days. [docs] Without a key every host returned `403` with an empty body. [live]
- **No World API response could be captured.** Fixtures in `packages/venues/fixtures/world/` are real on-chain and Jupiter responses plus a record of the 403 probes. World REST shapes in this document come from the OpenAPI specs, not from live payloads.
- **Trade flow is quote-then-sign, not an order book API.** `GET /order` returns a quote plus a base64 unsigned transaction; the user partially signs; you submit it to World's **Lander** endpoint, which adds a second signature. There are no resting orders, no order ID, no cancel. [docs]
- **There is no published TS SDK.** The docs "Tooling" page is a stub; no npm package was found. Integration is plain HTTP + `@solana/kit`. [docs][live]
- `/order` accepts any SPL token as input and routes `input → CASH → outcome` in one atomic transaction, so a separate Jupiter USDC→CASH swap is likely unnecessary (USDC as input specifically is **`TODO(world-live): verify`** — needs a keyed `/tokens` call). [docs]

## Verified vs TODO(world-live) — status 2026-12-07

**Verified from the docs (OpenAPI per page, concept pages):**
- Hosts: Metadata `https://api.world.xyz` (`/api/v1/…`), Order `https://quote-api.world.xyz` (root paths), Lander `https://lander.world.xyz` (JSON-RPC `sendTransaction`). [docs]
- `x-api-key` header on every REST call, the WebSocket handshake and Lander. Error table: `401` = missing key, `403` = invalid/revoked. [docs]
- `/events` accepts `status` (`initialized|active|determined|finalized`), `category`, `tags`, `limit`, integer `cursor`, `withNestedMarkets`, `updatedSince` + `sortBy=updatedAt` (400 without `updatedSince`). [docs]
- Market/event `volume`, `volume24h` are `int64` (nullable on events); `*Fp` fixed-point strings alongside. [docs]
- `/market/{ticker}/percentage-history` returns `{yesMint, noMint, points: [{ts, percentage}]}` with `percentage` a YES probability in **`[0, 1]`** (earlier notes said 0–100; corrected). [docs]
- `/order` is exact-in; `transactionVersion` defaults to **`v0`**, `v1` optional; Lander accepts either ("Submit either a v0 or a v1 transaction"). [docs]
- Builder fee: `platformFeeScale` 0–999 (3 implied decimals) + `feeAccount` (existing CASH token account); `platform_fee_account_not_specified_for_platform_fee_scale` when the account is missing; reported in `platformFee {amount, feeBps, mode}`. [docs]
- WebSocket channel `world_prices`, snake_case 8-decimal strings, top of book only. [docs]
- Auto-redeem of winners on `finalized`; no claim step. [docs]

**`TODO(world-live): verify` (needs a key / real payloads):**
1. WebSocket host: Endpoints page `wss://quote-api.world.xyz/api/v1/ws` vs code samples `wss://api.world.xyz/api/v1/ws` (adapter default = samples; override with `WORLD_WS_URL`).
2. Units of `volume` / `volume24h`: whole USD vs 6-decimal base units (adapter treats them as whole USD).
3. Rules token shape for timestamps (`{type: "timestamp", value}`) and how multi-token templates render.
4. Whether `category`/`tags` filters on `/events` work server-side (OpenAPI says yes, the Discover recipe says no).
5. USDC accepted as `inputMint` (call `/tokens` with a key).
6. When `executionMode: "async"` occurs; the adapter refuses non-`sync` quotes.
7. Minimum order size; `fractionalTradingEnabled` behaviour.
8. Real `platformFee.amount` vs `k·p·(1−p)·c` on a keyed quote, and the 10:1 fee-like transfers seen on chain.
9. Privy session signer partially signing a v0/v1 tx with Lander's empty signer slot.
10. Rate limits (unpublished) and any IP geo-blocking.
11. A first set of recorded fixtures: `/events?withNestedMarkets=true`, `/orderbook`, `/order` (with and without `userPublicKey`), `/positions`, `/trades/by-market`, `/tokens`.

## Local mock (`services/world-mock`) and modes

World stays gated until the key arrives, so a local mock serves the **documented** surface with our own data. It is a demo tool: no real money, no real wallet, no real Solana transaction.

- **Modes** (`resolveWorldConfig` in `packages/venues/src/world/config.ts`): `WORLD_MODE=live` (needs `WORLD_API_KEY`), `WORLD_MODE=mock`, or unset → live when `WORLD_API_KEY` is set, otherwise World is disabled. URLs come from `WORLD_METADATA_URL`, `WORLD_ORDER_URL`, `WORLD_WS_URL`, `WORLD_LANDER_URL`; in mock mode they default to `http://127.0.0.1:${WORLD_MOCK_PORT:-8797}` (or `WORLD_MOCK_URL`). The adapter is identical in both modes; the registry wraps it with `asDemoWorld` in mock mode, which sets `events.meta.demo=true`, marks built transactions `submitVia: "simulated"` and drops coverage counts.
- **Builder fee:** `WORLD_PLATFORM_FEE_SCALE` (default 10 = 0.010) and `WORLD_FEE_ACCOUNT`; live sends no fee without an account. The executor shows it as its own breakdown line ("Forefi fee") from `VenueQuote.appFee`.
- **Start:** `pnpm --filter @forefi/world-mock start` (port `WORLD_MOCK_PORT`, default 8797). Env: `WORLD_MOCK_SEED` (deterministic data), `WORLD_MOCK_EPOCH`, `DEMO_TIME_SCALE` (simulated seconds per real second), `WORLD_MOCK_START_BALANCE`, `WORLD_MOCK_WS_MS`. Any non-empty `x-api-key` is accepted; a missing key returns 401 like the docs.
- **Index it:** `WORLD_MODE=mock pnpm --filter @forefi/indexer exec tsx src/main.ts --once --venue=world` (or run the indexer normally with `WORLD_MODE=mock`). Events land with `provider='world'` and `meta.demo=true`; the API returns `EventCard.demo=true`; mobile shows a "DEMO" tag on rows, feed cards and market headers; coverage shows World as "Demo" and never counts demo markets.
- **Data:** 48 hand-written events (football, NBA, esports, politics/economics, culture, crypto incl. rolling BTC/ETH/SOL dailies), no images. Seeded logit random walk with volume, unique traders, 7-day history; lifecycle `active → determined → finalized` on the simulated clock.
- **Trading:** `/order` simulates depth-based slippage and the `k·p·(1−p)` fee; `/lander` "lands" only the mock's own envelope (`FOREFI-MOCK-UNSIGNED-TX:` base64), returns ids like `mock-tx-000001`, and finalized markets auto-credit winners. A mock `/rpc` answers status/balance calls for mock ids only. Control routes: `/mock/health`, `/mock/clock`, `/mock/wallet/:addr`, `/mock/fees`, `POST /mock/settle`, `POST /mock/resolve/:ticker`.
- **Safety:** the executor refuses any `submitVia: "simulated"` leg (never signs or broadcasts for demo World); demo positions are skipped by positions reconciliation; indexer coverage snapshots and API coverage exclude `meta.demo`. Mock state is in memory and resets on restart.
- **Tests:** `packages/venues/src/world/world.contract.test.ts` runs the shared contract suite (`contract.ts`) against the mock in-process; `world.live.test.ts` runs the same suite against the real API when `WORLD_API_KEY` is set (`@live`, skipped otherwise).

## What it is

- "World is a Solana-native, self-custodial prediction market protocol. Trade YES or NO contracts on real-world questions across sports, crypto, politics, and culture." [docs]
- Launched 2026-07-01 inside Phantom wallet and at world.xyz; Phantom moved its prediction markets from Kalshi-via-DFlow to World. Team not publicly identified; no token. [press]
- Docs refer to the operator as "the Foundation"; GitHub org is `world-protocol-foundation` (exists, zero public repos). [docs][live]
- Pricing model: liquidity providers quote; the API exposes **top-of-book only** (best bid/ask + size per side). Trades are called "swaps (AMM fills)" in the trade schema. There is no user-facing limit order book. [docs]
- On-chain, sampled trades are executed by program `DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH` (instructions `Swap` / `SwapWithDestination`), which CPIs into the World program. [chain] The `/order` parameter set (`executionMode` sync/async, `platformFeeScale`, `predictionMarketInitPayer`, …) closely matches DFlow's Trade API. That World's router *is* DFlow infrastructure is an inference, **`TODO(world-live): verify`** by any World statement.

## Program & CASH

| Item | Value | Source |
| - | - | - |
| Chain | Solana mainnet | docs |
| World program ID | `prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM` | docs; executable, BPF upgradeable — chain |
| Program upgrade authority | `6YrRV52Eq3qmWYyMsq9Wn3kCTokk1xYQJgpKQTWrKj7b` | chain |
| Market authority | `DDucv2DeUsTsg1rfAcWAnUSUVpqfdHEzxX66ARB2JYVg` (only trust markets with this authority at byte offset 8) | docs; matches sampled accounts — chain |
| Router program seen on trades | `DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH` | chain |
| Lander co-signer seen on trades | `LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA` | chain |
| CASH mint | `CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH` | docs + chain |
| CASH decimals | 6 | docs + chain |
| CASH token program | **Token-2022** (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) | chain |
| CASH mint authority | `HJT2TXrhbWta2ax7V86vcnmX7ZmAVzua4v2yrGwchXB7` | chain |
| CASH freeze authority | `DtE4jDNfrKXmPs3ghBbdtZpP5CmYA5vaVDkZyZzgbr5f` | chain |
| CASH extensions | permanentDelegate, mintCloseAuthority, defaultAccountState=initialized, confidentialTransferMint, transferHook (programId null), metadataPointer, tokenMetadata | chain |
| CASH supply | ~136.2M | chain |
| Outcome tokens | YES/NO mints per market, **Token-2022**, 6 decimals, PDAs `["yes_mint", market]` / `["no_mint", market]` | docs; Token-2022 confirmed — chain |

**Who issues CASH.** The on-chain metadata URI is `https://token-metadata.bridge.xyz/solana/cash.json` [chain]. Reporting (Decrypt, Stripe case study) says CASH is Phantom's USD stablecoin, created on Bridge's (Stripe) Open Issuance platform, launched September 2025 [press]. World's docs never name the issuer.

**USDC↔CASH liquidity on Jupiter: yes.** [live]
- 100 USDC → 100.027958 CASH, price impact 0, single hop via Manifest.
- 10,000 CASH → 9,996.759 USDC, impact ~0.005%, Manifest 89% / Whirlpool 11%.
- Jupiter token record: verified, tagged `stable` + `token-2022`, ~$3.5M pool liquidity, ~820k holders, price ≈ $0.9994.
- Endpoint used: `lite-api.jup.ag/swap/v1/quote` and `/tokens/v2/search`.

Market account layout (320 bytes, C-repr, fixed offsets) and PDA seeds `["market", authority, settlement_mint, market_id_le]` are in the docs' Onchain Reference; a decoded real account is in the fixtures. [docs][chain]

## Base URLs & auth

| Service | URL |
| - | - |
| Metadata API | `https://api.world.xyz` (paths under `/api/v1/…`) |
| Order API | `https://quote-api.world.xyz` (paths at root: `/order`, `/tokens`, …) |
| Lander (tx submission, JSON-RPC `sendTransaction` only) | `https://lander.world.xyz` |
| Lander Jito bundles (`sendBundle`, ≤5 txs) | `https://lander.world.xyz/jito` |
| WebSocket | **conflict in docs**: Endpoints page says `wss://quote-api.world.xyz/api/v1/ws`; every code sample uses `wss://api.world.xyz/api/v1/ws`. Both returned 403 unauthenticated. Which is correct is **`TODO(world-live): verify`**. |

- **Auth:** header `x-api-key: <key>` on every REST call, on the WebSocket handshake (header, not query param), and on Lander. "All production deployments must send an API key." [docs]
- **Getting a key:** Google Form linked from `docs.world.xyz/api-access/api-keys` — `https://docs.google.com/forms/d/e/1FAIpQLScbTopqLorvm34ckq83MNtMA2w5BUNyK9OhppcOpIi7-eCocQ/viewform`. "We will get back to you within 2-5 days." [docs] No self-serve signup, no separate builder registration or whitelist is documented.
- **No dev/sandbox/devnet environment documented.** The WS page mentions "dev and production" URLs but lists only production. `dev-api.world.xyz` resolves and returns 403; its purpose is **`TODO(world-live): verify`**.
- **Rate limits:** numbers are **not published**. Docs only say `429` = "Too many requests in a short window… retry with backoff" and mention "production rate limits" for keyed access.
- **Observed status codes without a key:** `403`, empty body, on all hosts — including with a deliberately invalid key. Docs say `401` = missing key, `403` = invalid/revoked. Treat both as auth failure. [live]
- **Keep the key server-side.** Docs require proxying through a backend for browser/mobile clients. [docs]

## Data model

Hierarchy: **Series → Event → Market → {YES mint, NO mint}**. [docs]

- Every market is binary; `marketType` is always `"binary"`.
- **Multi-outcome = one event with N binary markets** (one per team/participant/outcome). `event.mutuallyExclusive` is true when the markets form one on-chain group where exactly one wins. Do not assume `markets[0]`.
- Game lines (spread/total ladders) are separate child events (`gameEventTicker`, `marketKind`, `line`, `side`, `subject`), hidden from listings unless `kind=lines|all|spread|total`.
- Five variants, identified from the **series**, not `marketType`: 1 Up/Down (`WXBTC15M`), 2 Match Result (`WXFIFAWCM26`), 3 Tournament Winner (deprecated), 4 Tournament Winner v2 (`WXATP`), 5 Chainlink Markets (`WXNBAMOVE`). On-chain sample of 1,975 market accounts: type 5 ×976, type 1 ×916, type 4 ×50, type 3 ×17, type 2 ×16. [chain]

**Event fields:** `ticker`, `seriesTicker`, `title`, `subtitle`, `imageUrl`, `strikeDate` (unix s), `category`, `tags[]`, `volume`, `volume24h`, `openInterest`, `liquidity` (+ `*Fp` fixed-point strings), `tradesTotal`, `trades24h`, `uniqueTraders`, `settlementSources[] {name, url}`, `mutuallyExclusive`, `gameEventTicker`, `marketKind`, `updatedAt`, `metadata`, `markets[]` (only with `withNestedMarkets=true`).

**Market fields:** `ticker`, `eventTicker`, `marketType`, `title`, `subtitle`, `yesSubTitle`, `noSubTitle`, `imageUrl`, `openTime`, `closeTime`, `expirationTime`, `closedAt`, `updatedAt` (unix s), `status`, `result` (`yes`|`no`|`scalar`|`""`), `yesRedemptionValue` (bps), `disputeWindowSeconds`, `volume`, `openInterest`, `volumeFp`, `volume24hFp`, `openInterestFp`, `tradesTotal`, `trades24h`, `uniqueTraders`, `yesBid`, `yesAsk`, `noBid`, `noAsk` (strings, probability 0–1), `canCloseEarly`, `earlyCloseCondition`, `fractionalTradingEnabled`, `rulesPrimary`, `rulesSecondary`, `accounts`, `metadata`, plus line fields.

- **Outcome mints:** `market.accounts[CASH_MINT] = { marketLedger, yesMint, noMint, isInitialized, redemptionStatus, scalarOutcomePct }`.
- **Rules:** `rulesPrimary`/`rulesSecondary` are `{ template, tokens }` — a sentence with `{key}` placeholders and tokens of type `string` or `timestamp` (unix s). You must render them client-side.
- **Resolution source:** `settlementSources` on the event/series; Chainlink IDs in `metadata` (`feed_id_hex`, `chainlink_event_id`, `chainlink_market_id`).
- **Status:** `initialized → active → determined → finalized`. `inactive` appears in responses (active market with empty book) but is not a filter value. Only `active` accepts trades. `closeTime` is a conservative outer bound for sports; use `status`.
- **Units:** CASH and outcome tokens 6 decimals, amounts as integer strings; prices are probabilities in `[0,1]`; redemption values in bps; `*_ms` metadata fields are milliseconds, everything else unix seconds; Up/Down `open_price`/`close_price` are `u64 / 1e11` USD.
- **Pagination:** `limit` + `cursor`. Cursor is an **integer offset** on events/markets/search/calendar and an **opaque string** (`block_timestamp,tx_index,event_index`) on trades/activity. Loop until `cursor` is `null`.
- **Search:** `GET /api/v1/search?q=` — case-insensitive substring, terms AND-ed, limit capped at 100.
- **Categories/tags:** `GET /categories` → `{categories: {slug: [tagSlugs]}}`; `GET /tags` → `{tags: [{slug, label, category, parentSlug, sortOrder}]}`. The OpenAPI lists `category` and `tags` query filters on `/events`; the Discover Markets recipe says there is no server-side category filter. **Conflict — test with a key.**
- **Incremental sync:** `updatedSince` (unix s, inclusive) with `sortBy=updatedAt&sortOrder=asc`; `sortBy=updatedAt` without `updatedSince` returns 400.

## Endpoints table

All require `x-api-key`. Shapes from OpenAPI (`/api/metadata-openapi.json`, `/api/order-openapi.json`); none captured live.

**Metadata API — `https://api.world.xyz`**

| Method & path | Key params | Returns |
| - | - | - |
| GET `/api/v1/series` | `category`, `tags`, `kind` | series list |
| GET `/api/v1/series/{series_ticker}` | | series |
| GET `/api/v1/events` | `limit`, `cursor`, `withNestedMarkets`, `seriesTicker`, `status`, `category`, `tags`, `kind`, `updatedSince`, `sortBy` (`strikeDate` default, `volume`, `volume24h`, `openInterest`, `updatedAt`), `sortOrder` | `{events, cursor}` |
| GET `/api/v1/event/{event_ticker}` | `withNestedMarkets` | event |
| GET `/api/v1/event/{event_ticker}/lines` | | `{gameEventTicker, groups[]}` |
| GET `/api/v1/event/{event_ticker}/live` | | sports score/clock; 404 = no live data |
| GET `/api/v1/event/{event_ticker}/candlesticks` | `startTs`, `endTs`, `periodInterval` | OHLC per market (≤25 markets) |
| GET `/api/v1/event/{event_ticker}/price-history` | `startTs`, `endTs`, `resolution` | yes/no snapshots per market |
| GET `/api/v1/event/{event_ticker}/percentage-history` | `startTs`, `endTs`, `resolution`, `maxMarkets` (default 3, cap 25) | YES-probability line per market |
| GET `/api/v1/calendar` | `startDate`, `endDate` (≤92 days), event filters | events grouped by UTC day |
| GET `/api/v1/markets` | `limit`, `cursor`, `eventTicker`, `status`, `updatedSince`, `sortBy` (`closeTime` default, `updatedAt`), `sortOrder` | `{markets, cursor}` |
| GET `/api/v1/market/{ticker}` | | market |
| GET `/api/v1/market/by-mint/{mint_address}` | YES or NO mint | market |
| GET `/api/v1/market/{ticker}/orderbook` and `/market/by-mint/{mint}/orderbook` | | `{yesMint, noMint, status, yes, no}`; each side `{ts, slotId, bid, ask, bidQty, askQty}` or null — **top of book only** |
| GET `/api/v1/market/{ticker}/candlesticks` (+ `by-mint`) | `startTs`, `endTs`, `periodInterval` minutes: 1, 5, 15, 60, 1440 | `{candlesticks: [{ts, open, high, low, close}]}`; YES-side mid; max 5,000 candles/request |
| GET `/api/v1/market/{ticker}/price-history` (+ `by-mint`) | `startTs`, `endTs`, `resolution` seconds: 1, 5, 15, 60, 300, 900, 3600 | `{yesMint, noMint, yes[], no[]}` |
| GET `/api/v1/market/{ticker}/percentage-history` (+ `by-mint`) | same | `{yesMint, noMint, points: [{ts, percentage}]}`, percentage in `[0,1]`, gap-resistant |
| POST `/api/v1/filter_outcome_mints` | body `{addresses: string[]}` (max 200) | `{markets}` for matching mints |
| GET `/api/v1/trades` | `wallet` or `mint` (one required), `limit` 1–250 (default 100), `cursor`, `sortBy`, `sortOrder` | `{trades, cursor}` |
| GET `/api/v1/trades/by-event/{event_ticker}` | + `includeRelated` | same |
| GET `/api/v1/trades/by-market/{market_ticker}` | | same |
| GET `/api/v1/positions` | `wallet` (required), `marketTicker` xor `eventTicker`, `includeRelated` | `{positions}` |
| GET `/api/v1/activity` | `wallet` (required), `limit` 1–250, `cursor`, `marketTicker` xor `eventTicker`, `sortBy`, `sortOrder` | `{activity, cursor}` |
| GET `/api/v1/categories`, `/api/v1/tags` | `status` | taxonomy |
| GET `/api/v1/search` | `q` (required), `limit` ≤100, `cursor`, `withNestedMarkets`, `seriesTicker`, `status` | `{events, cursor}` |

**Order API — `https://quote-api.world.xyz`**

| Method & path | Purpose |
| - | - |
| GET `/order` | quote, plus a transaction when `userPublicKey` is passed |
| GET `/tokens`, `/tokens-with-decimals` | mints the router supports (for non-CASH input) |
| GET `/venues` | venues the router supports |
| GET `/priority-fees` | `{mediumMicroLamports, highMicroLamports, veryHighMicroLamports}` |
| GET `/priority-fees/stream` | WebSocket stream of the same |

**WebSocket** — channels `world_prices` and `live`.
- Subscribe: `{"type":"subscribe","channel":"world_prices","tickers":["…"]}` or `"all": true`.
- Message: `{"channel":"world_prices","type":"ticker","market_ticker":"…","yes_bid":"0.50000000","yes_ask":"0.51000002","no_bid":"…","no_ask":"…"}` (snake_case, 8-decimal strings, nullable).
- Top-of-book only; no depth, no trade stream. Use it for display, and `/order` for an executable quote.

**Not available:** depth beyond top of book, leaderboard, any order-status / open-orders / cancel endpoint.

## Trading flow with example request+response

Buy, sell, close and manual redeem are all the same call with the mints swapped. [docs]

1. **Discover** the market and read `accounts[CASH_MINT].yesMint` / `.noMint`. Check `status == "active"`.
2. **Quote + build:** `GET https://quote-api.world.xyz/order`.
   - Required: `inputMint`, `outputMint`, `amount` (integer, **input token's** base units — exact-in only).
   - Pass `userPublicKey` to get a transaction; omit it for a quote only.
   - Recommended by docs: `dynamicComputeUnitLimit=true` (server simulates; otherwise a bad route lands and reverts with `ProgramFailedToComplete`), `transactionVersion=v1`.
   - Slippage: `slippageBps` (int or `"auto"`, default auto), `priceImpactTolerancePct`, `maxOutcomeAbsolutePriceImpact` (e.g. `"0.01"`).
   - Builder fee: `platformFeeScale`, `feeAccount`.
   - Gasless: `sponsor` (sponsor pays fee + account rent; user and sponsor both sign), `sponsorExec`.
   - Routing output: `destinationWallet`, `destinationTokenAccount`, `initSettlementAta`, `payoutReceiver`, `setOutcomeAccountCloseAuthority` (default true).
3. **Sign:** decode base64 `transaction`, **partially sign** with the user's key. A full `signTransaction` throws because Lander's signature slot is empty. `v1` transactions need a v1-aware deserializer — `@solana/web3.js` 1.x `VersionedTransaction.deserialize` cannot read them.
4. **Submit to Lander**, not an RPC: JSON-RPC `sendTransaction` at `https://lander.world.xyz` with `x-api-key`, `encoding: base64`, `skipPreflight: true`. Lander adds the last signature. "Without that signature the transaction never lands."
5. **Confirm** on your own RPC via `getSignatureStatuses` until confirmed or block height passes `lastValidBlockHeight`.

Direction table:

| Action | `inputMint` | `outputMint` | `amount` |
| - | - | - | - |
| Buy | CASH (or any SPL) | `yesMint` / `noMint` | input token base units |
| Sell / reduce / close | outcome mint | CASH (or any SPL) | outcome base units |
| Manual redeem | winning outcome mint | CASH | held balance |

Example request (from docs):

```
GET https://quote-api.world.xyz/order
  ?userPublicKey=<wallet>
  &inputMint=CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH
  &outputMint=<yesMint>
  &amount=100000                 # 0.1 CASH
  &dynamicComputeUnitLimit=true
  &transactionVersion=v1
x-api-key: <key>
```

Response **shape** (from OpenAPI `OrderResponse`; values are placeholders, not a captured response):

```jsonc
{
  "inputMint": "CASHx9K…",            // required
  "inAmount": "100000",               // required, string
  "outputMint": "<yesMint>",          // required
  "outAmount": "<string>",            // required, expected out after all fees
  "otherAmountThreshold": "<string>", // required, min out; tx fails below this
  "minOutAmount": "<string>",         // required, same as otherAmountThreshold
  "slippageBps": 0,                   // required
  "priceImpactPct": "<string>",       // required, "0.01" = 1%
  "contextSlot": 0,                   // required
  "executionMode": "sync",            // required, "sync" | "async"
  "transactionVersion": "v1",         // required
  "isNativePredictionMarketOutput": true,
  "platformFee": null,                // or { amount, feeBps, mode }
  "routePlan": [{ "venue": "…", "marketKey": "…", "inputMint": "…", "outputMint": "…",
                  "inAmount": "…", "outAmount": "…", "inputMintDecimals": 6, "outputMintDecimals": 6 }],
  // only when userPublicKey was sent:
  "transaction": "<base64>",
  "lastValidBlockHeight": 0,
  "computeUnitLimit": 0,
  "prioritizationFeeLamports": 0,
  "prioritizationType": "…",
  "destinationWalletMustSign": false
}
```

Errors: JSON `{ code, msg }`. Notable 400 codes: `route_not_found` (also returned when selling into a market with no bid), `leg_price_at_limit` (carries `limit`, `base`, `quote`), `price_impact_too_high`, `zero_out_amount`, `requested_input_amount_is_zero`, `invalid_fee_account`, `platform_fee_account_not_specified_for_platform_fee_scale`. 503: `amm_map_not_initialized`, `amm_map_lagging`. 504: `request_timed_out`.

- **Order status:** there is none. A trade is a single atomic transaction; status = Solana signature status. Fills can also be read from program events (`OutcomeRedeemed`, etc.) or `/trades`.
- **Cancel:** not applicable; unsent transactions expire at `lastValidBlockHeight`.
- **`executionMode: "async"`** exists in the schema (with `revertMint`), but the World docs describe only the single-transaction flow. When async occurs for World markets is **`TODO(world-live): verify`**; an adapter should reject or explicitly handle non-`sync` responses.
- **Min order size:** not documented. **`TODO(world-live): verify`.** Docs examples use 0.1 CASH. `fractionalTradingEnabled` is per market.
- **Redeem:** automatic by default. A crank redeems winners into the holder's CASH ATA (creating it if needed), burns losers, closes the outcome account and refunds rent. Manual redeem (via `/order`) is only needed if the wallet set `auto_redeem_disabled`. Redemption opens when `status` is `finalized` and `accounts[CASH].redemptionStatus == "open"`. Scalar (voided) outcomes pay both sides by `scalarOutcomePct` bps.

Observed on-chain buy (fixture `solana-rpc.getTransaction.buy-outcome-v1.json`): version-1 transaction, signers = user + `LanderCPY8…`, user paid 25.010359 CASH, received 31.706223 outcome tokens, network fee 85,001 lamports, 185,860 CU. [chain]

## Positions

`GET /api/v1/positions?wallet=<pubkey>` → `{ positions: [...] }`, read-only, any wallet. [docs]

Fields: `marketTicker`, `eventTicker`, `marketTitle`, `shortTitle`, `imageUrl`, `outcome` (`yes`|`no`), `outcomeMint`, `settlementMint`, `size` (base units string), `avgEntryPrice` (0–1 string), `costBasisUsd`, `markPrice`, `marketValueUsd`, `unrealizedPnlUsd`, `unrealizedPnlPercent`, `status` (`active`|`inactive`|`determined`).

- `size` and all `*Usd` fields are 6-decimal base units as strings.
- Average-cost basis (not FIFO). `markPrice` = top-of-book mid, or the single quoted side.
- Positions in `finalized` markets drop out; burned losers drop out. No-quote markets omit mark/value/PnL.
- Not paginated in the spec.

**Per-wallet activity:** `GET /api/v1/activity?wallet=` — rows of `kind` `swap`|`redeem`|`burn`, `side`, `outcomeAmount`, `totalUsd`, `price`, `realizedPnlUsd`, `avgEntryPrice`, `signature`, `timestamp`, `isAutoRedeem`.

**Public trades feed:** `GET /api/v1/trades` (by `wallet` or `mint`), `/trades/by-event/{ticker}`, `/trades/by-market/{ticker}` — `kind`, `signature`, `eventIndex`, `blockTimestamp`, `inputMint`/`inputAmount`, `outputMint`/`outputAmount`, `signers[]`, `receiver`, `marketTicker`, `side`, `isAutoRedeem`, `feeMint`/`feeAmount`/`feeAccount`. Price must be derived from the amounts. Per-event/market stats `tradesTotal`, `trades24h`, `uniqueTraders` exist.

**Leaderboard:** none documented.

Fallback without the API: wallet Token-2022 balances via RPC + `POST /filter_outcome_mints` (still needs a key), or decode market accounts directly from chain.

## Fees & builder

- **Builder ("platform") fee:** set per order on `/order` — no registration or builder-code program documented. [docs]
  - `platformFeeScale` = integer `k` in `[0, 999]` with 3 implied decimals (`50` → 0.050).
  - Fee = `k × p × (1 − p) × c`, where `p` = all-in outcome price and `c` = contracts. Max at p = 0.5, zero at p = 0 or 1, so redemption is free.
  - `feeAccount` = an **existing CASH token account** (normally your wallet's CASH ATA). `/order` does not create it; wrong mint → `invalid_fee_account`. Always collected in CASH.
  - The response's `platformFee { amount, feeBps, mode }` reports the computed fee. Fee is paid inside the trade transaction.
  - `platformFeeBps` / `platformFeeMode` also exist in the schema; for prediction-market legs the docs direct you to `platformFeeScale`.
- **Protocol fee:** the docs publish **no** protocol/venue fee schedule. The market account has an `authority_fee_scale` field ("authority-collected fee scale"); it was `0` on all 1,975 sampled accounts. [chain]
- **Observation, interpretation `TODO(world-live): verify`:** in two sampled third-party trades, two CASH accounts received fee-like transfers in an exact 10:1 ratio — owner `8psNvWTrdNTiVRNzAgsou9kETXNJm2SXZyaKuJraVRtf` (≈ k 0.10) and owner `CoRVRhVtRkanHVom1HhBpmN2PFrPv2pr7Q2pwj584h9j` (≈ k 0.01). On a 25.01 CASH buy that was 0.578 + 0.058 CASH. These could be the originating app's platform fee and a split of it, or a protocol take. Ask World, and compare `outAmount` with and without `platformFeeScale` once keyed.
- **LP spread** is embedded in the quote. [docs]
- **Network costs:** priority fee is chosen by the server (`prioritizationFeeLamports=auto` default; cap with `prioritizationFeeMaxLamports`). First buy in a market creates an outcome token account (rent refunded on auto-close). `sponsor` lets your backend pay these.

## Region rules

Builders are contractually responsible for geo-blocking; failure "may result in… revocation of API access". [docs]

Restricted list (docs page `/countries`): Australia, Belarus, Belgium, Burundi, Central African Republic, Cuba, Democratic Republic of the Congo, Ethiopia, France, Germany, Iran, Iraq, Italy, Japan, Lebanon, Libya, Myanmar, Netherlands, Nicaragua, North Korea, Poland, Russia, **Singapore**, Somalia, South Sudan, Sudan, Syria, **Taiwan**, **Thailand**, United Kingdom, **United States**, US Minor Outlying Islands, Venezuela, Yemen, Zimbabwe — plus any jurisdiction under comprehensive US sanctions. VPN circumvention is prohibited by the ToS.

Vietnam is not on the list as of this check. Whether the API itself geo-blocks by IP is **`TODO(world-live): verify`**.

## SDK

- **No TypeScript SDK is published.** `docs.world.xyz/tooling/overview` reads "Stub. This page is being written." No World package was found on npm (searches returned only unrelated packages such as `@worlddevkit/*`). [live]
- The `world-protocol-foundation` GitHub org has no public repos; the `world-skills` agent-skills repo is private ("Contact us for access"). [docs][live]
- What the docs actually use:
  - `@solana/kit` — `createSolanaRpc`, `getTransactionDecoder`, `getBase64Encoder`, `partiallySignTransaction`, `getBase64EncodedWireTransaction`, `createKeyPairSignerFromBytes`.
  - `@solana-program/token-2022` — `getTokenDecoder`, `TOKEN_2022_PROGRAM_ADDRESS`.
  - `ws` for Node WebSocket headers.
- Machine-readable contracts to generate types from:
  - `https://docs.world.xyz/api/metadata-openapi.json` (title `markets-api`, v0.1.0)
  - `https://docs.world.xyz/api/order-openapi.json` (title `World API`, v0.1.0)
- Docs MCP server: `https://docs.world.xyz/mcp`.

## Gotchas

1. **Lander is mandatory.** The returned transaction names a signer you do not hold. Sending to a normal RPC will never land. Use sign-only (partial) signing — a "sign and send" wallet/session-signer method will not work.
2. **v1 transactions.** Reading World trades from RPC requires `maxSupportedTransactionVersion: 1`; with `0` the RPC returns error `-32015` (fixture included). `@solana/web3.js` 1.x and `@solana/wallet-adapter` cannot serialize v1. `v0` is the documented default and Lander accepts both; whether the signing stack handles either is to be tested.
3. **Everything is Token-2022** — CASH and outcome mints. Use the Token-2022 program ID for ATAs, balances and closes.
4. **CASH has a permanent delegate and a freeze authority.** The issuer can move or freeze balances. Worth a line in risk disclosures.
5. **Outcome accounts have a protocol close authority by default**, so a user-side `CloseAccount` fails; they auto-close at determination.
6. **`amount` is always in input-token units** (exact-in). To buy N shares you must derive the CASH amount from a quote.
7. **Selling needs a bid.** Ask-only markets return `route_not_found`. `inactive` markets cannot be traded.
8. **Top-of-book only.** For size-dependent pricing, call `/order` without `userPublicKey` at the intended amount.
9. **Prices are strings in some places and numbers in others** (`yesBid` string; orderbook `bid` double; WS 8-decimal strings). Parse to fixed-point; do not do money math in float.
10. **Rules are templated**, not plain text.
11. **Event-level `category`/`tags` filter:** OpenAPI and recipe disagree (see Data model).
12. **WebSocket host:** Endpoints page and code samples disagree.
13. **401 vs 403:** docs and observed behaviour disagree.
14. **`destinationWallet` disables auto-close and auto-ATA creation**; pass `initSettlementAta=true` in that case or the payout can fail to land.
15. **`payoutReceiver` is sticky** — stored on the wallet's `UserSettings` PDA, applies to all later auto-redemptions.
16. **Dispute windows are per market** (`disputeWindowSeconds`; on-chain sample: 0 for Up/Down, 300 or 1800 otherwise) and are not enforced by the program — an off-chain resolver tracks them.
17. Candlesticks: max 5,000 per request; blank when the YES side lacks a two-sided quote. Use percentage-history for a continuous line.

## Sources (URLs)

- https://docs.world.xyz/llms.txt
- https://docs.world.xyz/llms-full.txt
- https://docs.world.xyz/api/metadata-openapi.json
- https://docs.world.xyz/api/order-openapi.json
- https://docs.world.xyz/api-access/api-keys
- https://docs.world.xyz/api-access/endpoints
- https://docs.world.xyz/concepts/onchain-reference
- https://docs.world.xyz/concepts/transaction-submission
- https://docs.world.xyz/concepts/fees
- https://docs.world.xyz/concepts/auto-redemption
- https://docs.world.xyz/concepts/market-resolution
- https://docs.world.xyz/concepts/data-model
- https://docs.world.xyz/concepts/units-and-precision
- https://docs.world.xyz/countries
- https://docs.world.xyz/terms-of-service
- https://docs.world.xyz/tooling/overview (stub)
- https://docs.world.xyz/recipes/buy-outcome-tokens
- https://docs.world.xyz/recipes/trade-from-a-browser
- https://docs.world.xyz/recipes/track-positions
- https://docs.world.xyz/recipes/add-platform-fees
- https://docs.world.xyz/recipes/redeem-outcome-tokens
- https://docs.world.xyz/api/changelog
- API key form: https://docs.google.com/forms/d/e/1FAIpQLScbTopqLorvm34ckq83MNtMA2w5BUNyK9OhppcOpIi7-eCocQ/viewform
- Solana mainnet RPC `https://api.mainnet-beta.solana.com` (getAccountInfo, getProgramAccounts, getSignaturesForAddress, getTransaction)
- CASH metadata: https://token-metadata.bridge.xyz/solana/cash.json
- Jupiter: https://lite-api.jup.ag/swap/v1/quote , https://lite-api.jup.ag/tokens/v2/search
- GitHub org: https://github.com/world-protocol-foundation
- Press: https://theblock.co/post/406900/solana-based-prediction-market-app-on-phantom-wallet-launches · https://thedefiant.io/news/defi/world-launches-onchain-prediction-market-on-solana-through-phantom · https://solanacompass.com/news/phantoms-disclosure-page-reveals-world-prediction-markets-as-its-solana-infrastructure-provider · https://decrypt.co/342305 · https://stripe.com/customers/phantom-spotlight

Fixtures (`packages/venues/fixtures/world/`):

| File | What it is |
| - | - |
| `solana-rpc.getAccountInfo.cash-mint.json` | CASH mint, jsonParsed |
| `solana-rpc.getAccountInfo.market-account.json` | one live Market account + locally decoded fields |
| `solana-rpc.getTransaction.buy-outcome-v1.json` | a real CASH→outcome buy (v1 tx, Lander co-signed) |
| `solana-rpc.getTransaction.error-version-unsupported.json` | RPC error when v1 is not allowed |
| `jupiter.quote.usdc-to-cash.json` | 100 USDC → CASH quote |
| `jupiter.tokens-search.cash.json` | Jupiter token record for CASH |
| `world-api.unauthenticated-probes.json` | record of the 403s (not an API payload) |

**Missing and needed once a key exists:** real `/events?withNestedMarkets=true`, `/market/{ticker}/orderbook`, `/order` (quote-only and with `userPublicKey`), `/positions`, `/trades/by-market`, `/tokens`.

## Spec corrections

| Spec says | Actually |
| - | - |
| "Order/Metadata API + **TS SDK**" (SPEC.md lines 51 and 194: "official SDKs … World … all have a TS version") | No SDK exists publicly. Tooling page is a stub. Integration is raw HTTP + `@solana/kit`. |
| "the app swaps USDC↔CASH (**Jupiter**) by itself in the same transaction" (SPEC.md line 14) | `/order` takes any SPL input and routes `input → CASH → outcome` atomically itself. A separate Jupiter leg would be a second transaction, or would require rebuilding World's Lander-co-signed transaction. Prefer World's own routing; Jupiter remains a working fallback for a standalone USDC↔CASH swap. USDC as a supported input is unconfirmed until `/tokens` is called with a key. |
| World grouped with "RFQ/API … get quotes directly" (SPEC.md line 104) | Correct in spirit: it is quote → unsigned tx. But there is no order object, status endpoint or cancel; the executor state machine for World is `quoted → signed → submitted(Lander) → confirmed/expired`. |
| "no claim step" (CLAUDE.md rule 9) | Compatible: auto-redemption is on by default and pays CASH to the holder's ATA. Payout arrives after `finalized` (dispute window 0–1800 s in sample), not instantly at event end. |
| Implied open API access | Gated by API key via Google Form, 2–5 day turnaround. This is the critical-path item — request it now via the form and the hackathon channel. |
| "Resolved by Chainlink" | Confirmed for all five market variants. Sports/Chainlink-market types are two-phase with a dispute window; Up/Down is single-step. |
| CASH treated as a plain SPL stablecoin | Token-2022 with permanent delegate, freeze authority and a transfer-hook extension slot. Issued via Bridge (Stripe) for Phantom per reporting. Allowlist logic (SPEC.md line 77) must cover Token-2022 and the router program `DF1ow4tsp…`, not only the World program. |
| Backend signs via Privy session signer and sends | Must be **sign-only**, then your backend posts to Lander with the API key. Verify Privy's Solana signer can partially sign a v1 (or v0) transaction with a foreign empty signer slot. **`TODO(world-live): verify`.** |
| Builder programme "TODO-verify" (SPEC.md lines 248, 274) | Per-order `platformFeeScale` + `feeAccount` (CASH ATA). No registration step documented beyond the API key. |
| Region rules unstated | World requires builders to geo-block the US and ~34 other jurisdictions (incl. Singapore, Thailand, Taiwan, UK, Germany, France, Japan, Australia). |
