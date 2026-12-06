# DFlow Prediction Markets API (tokenized Kalshi) — verification notes

Verified: 2026-12-06/07 (UTC). Method: read DFlow's live docs index, pulled their OpenAPI specs, read DFlow's own GitHub history, ran keyless `curl` against every documented host, and read accounts on Solana mainnet.

Evidence labels used below:

- **LIVE** — confirmed today by a real call or by the current docs.
- **LEGACY** — documented by DFlow before the July 2026 removal (git history, orphaned spec, QuickNode guide). Was true; cannot be re-confirmed against a running service today.
- **UNVERIFIED** — no source found. Do not code against it.

---

## Summary

**The Kalshi prediction-market product on DFlow appears to have been sunset in July 2026. There is no keyless endpoint left to build or test an adapter against.** Do not write `packages/venues/dflow` as a Kalshi adapter until DFlow confirms in writing that the product is still offered and issues a key.

What supports that:

| Evidence | Detail |
| - | - |
| Current docs have zero prediction-market content | `https://pond.dflow.net/llms.txt` and `llms-full.txt` (235 KB) contain no match for "prediction" or "kalshi". The landing page reads "trade spot crypto and tokenized equities". All `/prediction-markets/*` doc pages return 404. |
| DFlow's own repo says "Sunset" | `DFlowProtocol/dflow-skills` commit `1c54620`, 2026-07-11: "Sunset Kalshi and Proof; spot-only skill set" — removes the four Kalshi skills. `DFlowProtocol/dflow_phantom-connect-skill` commit `b68478b`, 2026-07-22: "Spot-only cleanup: rip prediction-market/Proof". |
| Keyless dev Metadata host is gone | `dev-prediction-markets-api.dflow.net` returns NXDOMAIN on 1.1.1.1 and 8.8.8.8. |
| Prod Metadata host refuses keyless calls | `https://prediction-markets-api.dflow.net/api/v1/events` returns HTTP 403 with an empty body. The host still resolves, so a service may exist behind a key; this could not be tested. |
| Trading API no longer routes Kalshi mints | `GET dev-quote-api.dflow.net/order` USDC → a known Kalshi YES mint returns `400 route_not_found` (that market expired in Feb 2026, so this alone is weak). `GET /prediction-market-init` returns 404. `/venues` lists no Kalshi/CLP venue. |
| TVL collapsed | DefiLlama "DFlow Prediction Market": about $1.45M on 2026-06-27, $4.1K on 2026-07-19, $56 on 2026-12-06. |
| Largest integrator left | Press (2026-07-01): Phantom had used DFlow's Kalshi integration since December 2025 and moved positions opened on or after June 1 to World. |

No public sunset announcement from DFlow or Kalshi was found; the cause and whether existing key-holders retain access are UNVERIFIED.

What still exists on DFlow and matters to Forefi:

- The Trading API (`/order`, `/order-status`) is LIVE and keyless on the dev host. Its current OpenAPI spec still carries prediction-market parameters, now described in terms of **"World prediction market"** outcome mints settling in CASH. DFlow may therefore be a routing path for the `World` venue. This was not tested (no World outcome mint in hand) and is outside this document's scope.
- Proof (KYC) is LIVE: `GET https://proof.dflow.net/verify/{address}` returned `{"verified":false}`.

Everything below the "Base URLs" section describes the LEGACY Kalshi product unless marked LIVE, so that the adapter can be written quickly if access is restored.

---

## Base URLs & auth

| Service | Dev (keyless) | Prod (`x-api-key`) | Status today |
| - | - | - | - |
| Metadata API (events, markets, orderbook, trades) | `https://dev-prediction-markets-api.dflow.net` | `https://prediction-markets-api.dflow.net` | Dev: NXDOMAIN. Prod: 403 without key. Removed from docs. |
| Metadata WebSocket | `wss://dev-prediction-markets-api.dflow.net/api/v1/ws` | `wss://prediction-markets-api.dflow.net/api/v1/ws` | Same hosts as above. Not tested. |
| Trading API (`/order`, `/order-status`) | `https://dev-quote-api.dflow.net` | `https://quote-api.dflow.net` | Dev: LIVE, 200. Prod: 403 without key. |
| Trading WebSocket | `wss://dev-quote-api.dflow.net` | `wss://quote-api.dflow.net` | Documented (LIVE docs). Paths: `/quote-stream`, `/book-stream`, `/priority-fees/stream`. Stream access is a separate per-key permission. |
| Proof | `https://proof.dflow.net/verify/{address}` | same | LIVE, public, no auth. |

- **Auth**: header `x-api-key` on every request (and on the WS upgrade). One key covered both Metadata and Trading APIs (LEGACY).
- **Getting a key**: Google form linked from `https://pond.dflow.net/get-started/api-key` (`https://forms.gle/eX3cghbMF8VBB9qa9`); stated turnaround 2–5 days. The orphaned Metadata spec says "Contact hello@dflow.net". Whether a new key can be enabled for Kalshi markets now is UNVERIFIED — ask explicitly.
- **Rate limits**: dev endpoints are "rate limited and not suitable for production". No numeric limits are published: UNVERIFIED. 429 means back off; some endpoints send `retry-after`.
- **CORS**: the Trading API sets no CORS headers. Call it from the backend (matches the Forefi executor design).
- **"dev" is mainnet**: dev hosts traded real USDC on Solana mainnet; "dev" means the unauthenticated tier (LEGACY, QuickNode).

---

## Data model (LEGACY)

Kalshi hierarchy passed through: **series → events → markets**.

- **Series**: `ticker`, `title`, `category`, `tags[]`, `frequency`, `feeType` (e.g. `quadratic_with_maker_fees`), `feeMultiplier`, `settlementSources[]`, `contractUrl`, `contractTermsUrl`, `additionalProhibitions[]`.
- **Event**: `ticker`, `seriesTicker`, `title`, `subtitle`, `imageUrl`, `strikeDate`, `strikePeriod`, `competition`, `volume`, `volume24h`, `volumeFp`, `volume24hFp`, `openInterest`, `openInterestFp`, `liquidity`, `settlementSources`, `markets[]` (only with `withNestedMarkets=true`).
- **Market** (one binary YES/NO contract): `ticker`, `eventTicker`, `marketType`, `title`, `subtitle`, `yesSubTitle`, `noSubTitle`, `rulesPrimary`, `rulesSecondary`, `openTime`, `closeTime`, `expirationTime` (unix seconds), `status`, `result`, `canCloseEarly`, `earlyCloseCondition`, `fractionalTradingEnabled`, `yesBid`, `yesAsk`, `noBid`, `noAsk`, `volume`, `volumeFp`, `volume24hFp`, `openInterest`, `openInterestFp`, `accounts`.
- **`market.accounts`**: object keyed by **settlement mint**. Each value: `marketLedger`, `yesMint`, `noMint`, `isInitialized`, `redemptionStatus` (nullable string; `"open"` when redeemable), `scalarOutcomePct` (nullable int).
- **Two rails per market**: USDC and CASH, each with its own `marketLedger` / `yesMint` / `noMint`. Same orderbook and prices; tokens on different rails are different mints and not fungible. There is no top-level `market.settlementMint`.
- **Multi-outcome events**: one event holds several binary markets (one per candidate / bucket). `market.title` is often the event title; the outcome wording is in `yesSubTitle`. There is **no `mutuallyExclusive` flag** — whether outcomes partition one future is a judgment from rules text. (Relevant to CLAUDE.md rule 7.)
- **Status values** (filter enum): `initialized`, `active`, `inactive`, `closed`, `determined`. `finalized` also appears as a market status in the trading docs.
- **Price formats**: market and orderbook prices are 4-decimal probability strings (`"0.4200"`). Trade prices are integers 0–10000 with `yesPriceDollars` / `noPriceDollars` string companions. `*Fp` volume and open-interest fields are dollar-equivalent strings; there is no market-level `volume24h` integer.
- **Decimals**: USDC, CASH and every outcome token are 6 decimals. (Outcome mint decimals confirmed LIVE on-chain.)
- **Pagination**: `/markets` and `/events` return `{ markets|events: [...], cursor: <int> }`; `cursor` is an offset to pass back; stop when the page is shorter than `limit`. `limit` max 255 (a `u8`; 256 returns HTTP 400). `/trades` and `/onchain-trades` use a string cursor (trade ID).
- **Search / categories**: `GET /api/v1/search?q=`, `GET /api/v1/tags_by_categories`, `GET /api/v1/filters_by_sports`, `GET /api/v1/series?category=&tags=`.

---

## Endpoints table

### Metadata API (LEGACY — from the orphaned OpenAPI spec, last modified 2026-05-17; trimmed copy in fixtures)

| Method | Path | Notes |
| - | - | - |
| GET | `/api/v1/events` | `limit`, `cursor`, `withNestedMarkets`, `seriesTickers` (max 25), `isInitialized`, `status`, `sort` (`volume`, `volume24h`, `liquidity`, `openInterest`, `startDate`), `order` |
| GET | `/api/v1/event/{event_id}` | `withNestedMarkets` |
| GET | `/api/v1/markets` | `limit`, `cursor`, `isInitialized`, `status`, `sort`, `order` |
| GET | `/api/v1/market/{market_id}` | by ticker |
| GET | `/api/v1/market/by-mint/{mint_address}` | mint → market; 404 means not an outcome mint |
| POST | `/api/v1/markets/batch` | body `{ tickers?: string[], mints?: string[] }` |
| POST | `/api/v1/filter_outcome_mints` | body: address list; returns only outcome mints |
| GET | `/api/v1/outcome_mints` | `minCloseTs` |
| GET | `/api/v1/orderbook/{market_ticker}` and `/orderbook/by-mint/{mint}` | bid ladders only: `yes_bids`, `no_bids`, plus `sequence` |
| GET | `/api/v1/trades` and `/trades/by-mint/{mint}` | full Kalshi tape. `limit` 1–1000, `cursor`, `ticker`, `minTs`, `maxTs` |
| GET | `/api/v1/onchain-trades`, `/onchain-trades/by-market/{ticker}`, `/onchain-trades/by-event/{ticker}` | DFlow on-chain fills. `limit` 1–250, `cursor`, `wallet`, `mint`, `ticker`, `sortBy`, `sortOrder`, `minAmount`, `maxAmount` |
| GET | `/api/v1/market/{ticker}/candlesticks`, `/market/by-mint/{mint}/candlesticks`, `/event/{ticker}/candlesticks` | `startTs`, `endTs` (unix seconds), `periodInterval` in minutes (1, 60, 1440). Hard 400 above 5,000 candles |
| GET | `/api/v1/event/{series}/{event}/forecast_percentile_history` | also by mint |
| GET | `/api/v1/live_data`, `/live_data/by-event/{ticker}`, `/live_data/by-mint/{mint}` | Kalshi in-game data |
| GET | `/api/v1/series`, `/series/{ticker}`, `/search`, `/tags_by_categories`, `/filters_by_sports` | discovery |
| WS | `/api/v1/ws` | send `{ "type": "subscribe", "channel": "prices" \| "trades" \| "orderbook", "all": true }` or `"tickers": [...]`. Subscriptions are lost on reconnect |

Best YES ask is derived from the book: `1 - max(no_bids price)`. Top of book is already on the market object.

### Trading API (LIVE spec at `https://pond.dflow.net/resources/trading-api/openapi.json`)

| Method | Path | Status today |
| - | - | - |
| GET | `/order` | LIVE (200 for spot). Quote plus optional transaction |
| GET | `/order-status?signature=&lastValidBlockHeight=` | LIVE (400 `invalid_signature` for a junk signature). Spec: "Prediction market orders and equity escrow fills are supported" |
| GET | `/prediction-market-init` | 404 — removed |
| GET | `/quote`, POST `/swap`, POST `/swap-instructions` | LIVE, spot only; `/order` preferred |
| GET | `/venues`, `/tokens`, `/tokens-with-decimals`, `/priority-fees` | LIVE |

---

## Trading flow step by step (LEGACY for Kalshi mints; request/response shape is LIVE for `/order`)

Buy, sell and redeem are all the same call: `GET /order` with the two mints in the right direction. The response carries a base64 transaction that the user's wallet signs; the app submits it through its own RPC.

### 1. Buy YES or NO

```
GET {TRADE_API}/order
  ?userPublicKey=<wallet>
  &inputMint=<settlement mint: USDC or CASH>
  &outputMint=<market.accounts[settlementMint].yesMint | .noMint>
  &amount=<atomic settlement units; 1000000 = $1>
  &predictionMarketSlippageBps=auto        # or a u16, must be >= slippageBps
  &prioritizationFeeLamports=auto
  &dynamicComputeUnitLimit=true
```

Response fields (current `OrderResponse` schema): `inputMint`, `inAmount`, `outputMint`, `outAmount`, `otherAmountThreshold`, `minOutAmount`, `slippageBps`, `predictionMarketSlippageBps`, `priceImpactPct`, `platformFee`, `contextSlot`, `executionMode` (`sync` | `async`), `transactionVersion` (`v0` default, `v1` optional), and — only when `userPublicKey` was sent — `transaction` (base64), `lastValidBlockHeight`, `computeUnitLimit`, `prioritizationFeeLamports`. Also `revertMint`, `initPredictionMarketCost` (lamports, only if the tx will initialize the market), `predictionMarketInitPayerMustSign`.

Real quote-only response captured today (spot pair, same endpoint):

```json
{"inputMint":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","inAmount":"1000000",
 "outputMint":"So11111111111111111111111111111111111111112","outAmount":"16220237",
 "otherAmountThreshold":"16187797","minOutAmount":"16187797","slippageBps":20,
 "platformFee":null,"priceImpactPct":"0","routePlan":[{"venue":"Meteora DLMM", "...": "..."}],
 "contextSlot":478294927,"executionMode":"sync","transactionVersion":"v0"}
```

Then:

1. Decode base64, sign with the user wallet (and `predictionMarketInitPayer` / `sponsor` if set), send via own RPC.
2. **Kalshi orders were always `executionMode: "async"`**: the landed transaction only opens the order. Poll `GET /order-status?signature=<sig>&lastValidBlockHeight=<n>` (about every 2 s) until a terminal status.
3. Statuses: `pending`, `open`, `pendingClose`, `closed`, `expired`, `failed`. Terminal: `closed`, `expired`, `failed`. Response: `status`, `inAmount`, `outAmount`, `fills[] {signature, inputMint, inAmount, outputMint, outAmount}`, `reverts[] {signature, mint, amount}`.
4. `closed` with fills is success. Unfilled input comes back as a revert in `revertMint`.

Rules:

- **Whole contracts only.** The amount buys as many whole contracts as it covers; the remainder is refunded. Per-order floor 0.01 USDC; practical floor is one contract at the current price.
- **Quote before wallet / before KYC**: omit `userPublicKey` to get prices without a transaction.
- **Other input tokens**: a non-USDC/CASH input was routed through a spot leg first (`slippageBps` governs that leg; `predictionMarketSlippageBps` governs the outcome leg).
- **Market initialization**: a market with `accounts[mint].isInitialized == false` is not yet tokenized. The first buy can initialize it in the same transaction; the payer is the user, or `predictionMarketInitPayer=<wallet>` (must co-sign; cannot be combined with `sponsor`). The lamport cost is returned as `initPredictionMarketCost`. The separate `GET /prediction-market-init` pre-init endpoint is now 404.
- **Gasless**: `sponsor=<wallet>` pays tx fee, ATA creation and market init; both sponsor and user sign.

### 2. Sell

Same call with mints flipped: `inputMint=<outcome mint>`, `outputMint=<settlement mint>`, `amount=<atomic outcome tokens>`. Async, poll `/order-status`. `outcomeAccountRentRecipient` chooses who receives rent when the emptied outcome token account is closed (default: user).

### 3. Redeem after settlement

No dedicated endpoint. Redemption is a sell of the winning side. A position is redeemable only when all three hold:

1. market `status` is `determined` or `finalized`;
2. `accounts[settlementMint].redemptionStatus == "open"`;
3. the held mint is the winning side (`result == "yes"` → `yesMint`, `"no"` → `noMint`).

Scalar markets: `result` empty and `scalarOutcomePct` set; both sides redeem pro rata. Winning tokens pay $1.00; losers pay nothing. No platform fee at redemption under the dynamic fee model.

Redemption needs a user-signed transaction, so it does not by itself satisfy "no claim step" (CLAUDE.md rule 9); a keeper would have to trigger it through the session signer.

### Settlement mints

- USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (classic SPL Token).
- CASH `CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH` (Token-2022; confirmed LIVE on-chain to carry `permanentDelegate`, `transferHook` and confidential-transfer extensions).

---

## Positions

- **No positions endpoint.** Build from wallet balances (LEGACY).
- **Outcome tokens are Token-2022** (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`), 6 decimals. Confirmed LIVE on-chain for mint `EahtAm7FJfTrGdEFvsQbztsadM6ohMqyPcLk1Q6YCRDx`: extensions `mintCloseAuthority`, `metadataPointer`, `tokenMetadata` (URI `https://c.dflow.net/<mint>`); mint and freeze authority are the market's `marketLedger` account. Note the freeze authority.
- **Pipeline**: `getParsedTokenAccountsByOwner(wallet, Token-2022)` → `POST /api/v1/filter_outcome_mints` → `POST /api/v1/markets/batch` → match the held mint against `accounts[*].yesMint` / `noMint` to get market, side and rail.
- **Mint → market**: `GET /api/v1/market/by-mint/{mint}`.
- **Mark to market** at the bid on the held side (`yesBid` / `noBid`).
- **Without the Metadata API** (today's situation) there is no off-chain way to map a mint to a Kalshi ticker; only the on-chain `marketLedger` account is available and its layout is UNVERIFIED.

---

## Public activity (LEGACY)

- `GET /api/v1/onchain-trades?wallet=<pubkey>&sortBy=createdAt&sortOrder=desc&limit=<1..250>` — per-wallet DFlow fills. Fields: `id`, `createdAt`, `wallet`, `marketTicker`, `side`, `eventType`, `inputMint`, `inputAmount`, `outputMint`, `outputAmount`, `contracts`, `usdPricePerContract`, `feeAmount`, `feeMint`, `orderAccount`, `fillRecipient`, `refundRecipient`, `transactionSignature`.
- `minAmount` / `maxAmount` (raw 6-decimal units) on the same endpoint gave a "large trades" feed without a wallet list.
- `GET /api/v1/trades` — whole Kalshi tape (off-chain plus DFlow fills), no wallet field.
- No WebSocket for on-chain trades. Real-time alternative was parsing program events; that doc page (`/prediction-markets/onchain-trade-parsing`) is gone and the event layout is UNVERIFIED.
- **Today**: the only working source for wallet tracking is Solana itself — watch program `pReDicTmksnPfkfiz33ndSdbe2dY43KYPg4U2dbvHvb` (e.g. Helius webhooks). With TVL near zero there is little to track.

---

## Fees & builder

- **Kalshi exchange fee**: per series, `feeType` + `feeMultiplier` (example seen: `quadratic_with_maker_fees`, `1.0`). The exact formula and whether it is included in `outAmount` are UNVERIFIED.
- **DFlow protocol fee** on prediction trades: UNVERIFIED (docs state no protocol fee for spot only).
- **Builder fee** (`/order` params, still in the LIVE spec):
  - `platformFeeScale` — prediction-market dynamic fee, 3 decimals, `0 <= k < 1000` (50 = 0.050). LEGACY formula: `fee = k * p * (1 - p) * contracts`, so zero at redemption. Always paid in the settlement mint. The LIVE spec now words this as applying to "World prediction market swaps and async prediction market swaps".
  - `platformFeeBps` — flat bps; applies to spot, and per LEGACY skill also to PM trades.
  - `feeAccount` — builder token account for the fee mint; must already exist. For prediction trades it must be a USDC or CASH account.
  - `platformFeeMode` is ignored for async prediction orders.
  - Do not set a fee you do not collect; it widens slippage tolerance.
- **Kalshi builder code**: none in any DFlow source. UNVERIFIED / not applicable.
- **Min size**: 0.01 USDC per order; one whole contract in practice.
- **Slippage**: `predictionMarketSlippageBps` (`auto` or u16).

---

## Region & KYC rules

- **KYC (LEGACY)**: buying Kalshi outcome tokens required the wallet to be verified with **DFlow Proof** (Stripe Identity; free). The newest DFlow source (dflow-skills, pre-removal) says buys only — sells and redemptions were not gated; older sources say buys and sells. An unverified buy failed at `/order` with `unverified_wallet_not_allowed` and a `details.deepLink`.
- **Proof check (LIVE)**: `GET https://proof.dflow.net/verify/{address}` → `{ "verified": boolean }`, public.
- **Proof flow (LIVE docs)**: send the user to `https://dflow.net/proof?wallet=&signature=&timestamp=&redirect_uri=`; the wallet signs `Proof KYC verification: {timestamp}` (unix ms). Redirects only to `https:` URLs — custom schemes fail silently, so the Expo app needs universal links / app links. Works with Privy embedded wallets.
- **Proof binds identity to a wallet** — a Privy session signer cannot bypass it; each user wallet must be verified.
- **Geo (LEGACY)**: builders were required to geoblock restricted jurisdictions themselves, in addition to KYC. The API did not do it for API integrators.
- **Blocked jurisdiction list: UNVERIFIED.** The policy page (`pond.dflow.net/legal/prediction-market-compliance`) is 404 and the archive copy could not be retrieved (web.archive.org rate-limited every attempt). Which countries Proof accepts, and whether Vietnam is permitted, are UNVERIFIED. Get this from DFlow in writing before any launch.
- **Maintenance (LEGACY)**: Kalshi offline Thursdays 03:00–05:00 ET; `/order` returned `route_not_found`.

---

## Program IDs

| Program | Address | Evidence |
| - | - | - |
| DFlow prediction market program (owns `marketLedger` accounts; ledger is mint + freeze authority of outcome mints) | `pReDicTmksnPfkfiz33ndSdbe2dY43KYPg4U2dbvHvb` | LIVE on-chain: owner of `ERm2CMDxUJduckmBkZU28SBzzGycZzcdUbiRmzqRaoA` (fixture saved). DFlow's label for it is inferred, not quoted from docs. |
| Token-2022 (outcome tokens, CASH) | `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` | LIVE on-chain |
| SPL Token (USDC) | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | standard |
| DFlow RFQ order program (equities, not prediction markets) | `DF1owRfqRoL3MrMETrzP7dxFKcQUwB15NGZ2HAggQFfA` | LIVE docs |
| DFlow aggregator / swap program invoked by `/order` transactions | UNVERIFIED | Not stated in current docs. Derive it by decoding a real `/order` transaction before adding to the session-signer allowlist. |

A full allowlist for prediction orders cannot be finalized without decoding a real prediction-market transaction, which is not obtainable today.

---

## Gotchas

1. **The product looks dead.** Treat DFlow-Kalshi as unavailable until DFlow confirms otherwise. Any adapter written now cannot have `@live` contract tests or real fixtures, which CLAUDE.md requires.
2. Much third-party material (QuickNode guide, Solana.com launch post) still describes the keyless dev host as working. It does not resolve.
3. An orphaned spec still sits at `https://pond.dflow.net/resources/metadata-api/openapi.json`; its `servers` entry is the dead dev host.
4. 403 with an empty body is what DFlow prod hosts return for a missing key (same on `quote-api.dflow.net`); it is not proof the Metadata service is running.
5. `route_not_found` is a catch-all: wrong mint, amount below one contract, no liquidity, maintenance window — or product removed.
6. Async by design: a confirmed transaction is not a fill. Persist the signature and `lastValidBlockHeight` before sending (CLAUDE.md rule 6) and resume polling `/order-status` after a crash.
7. Two rails per market: USDC-rail and CASH-rail tokens of the same market are separate positions.
8. Two price scales (probability strings vs 0–10000 integers) and string-typed `*Fp` money fields; parse to integers, never floats (CLAUDE.md rule 5).
9. `limit` over 255 on list endpoints returns 400.
10. Outcome mints have a freeze authority (the market ledger), and CASH has a permanent delegate and transfer hook.
11. Legacy outcome tokens still exist on-chain (the sampled mint has supply 919.0). Whether holders can still redeem through DFlow is UNVERIFIED.
12. "Prediction market" wording in the current Trading spec refers to **World** native markets (`isNativePredictionMarketOutput`, WS op `subscribe_all_prediction_markets`, "BisonFi Predictions" venue), not Kalshi.

### Questions to put to DFlow before any build

- Is the Kalshi Prediction Markets API still offered to new integrators? If so, which hosts, and can a key be issued?
- Current restricted-jurisdiction list and Proof country coverage.
- Aggregator program ID(s) and whether prediction orders can be signed by a delegated (session) signer.
- Is `/order` the supported way to trade World outcome mints, and where is the market metadata for them?

---

## Fixtures

Saved in `packages/venues/fixtures/dflow/` (all captured 2026-12-06 UTC, no auth, each wrapped as `{ _fixture: {request, httpStatus, headers, note}, body }`):

| File | What it is |
| - | - |
| `metadata-events.prod.403.json` | Prod Metadata `/api/v1/events` → 403, empty body |
| `metadata-events.dev.nxdomain.json` | Dev Metadata host → DNS failure |
| `metadata-openapi.orphaned.trimmed.json` | Paths, params and schemas from the orphaned Metadata spec (a spec, not a live response) |
| `trade-order.usdc-sol.dev.quote-only.json` | Real `OrderResponse` from `/order` (spot) |
| `trade-order.legacy-kalshi-yes-mint.dev.route_not_found.json` | `/order` USDC → legacy Kalshi YES mint → 400 `route_not_found` |
| `trade-prediction-market-init.dev.404.json` | Removed endpoint |
| `trade-venues.dev.json` | Current venue list |
| `proof-verify.unverified.json` | Proof verify response |
| `onchain.legacy-yes-mint.getAccountInfo.json` | Outcome mint: Token-2022, 6 decimals, authorities |
| `onchain.legacy-market-ledger.getAccountInfo.json` | Market ledger account, owner = prediction program |

No events / markets / orderbook / trades responses could be captured: no reachable keyless endpoint serves them.

---

## Sources

Current DFlow docs (fetched 2026-12-06):

- https://pond.dflow.net/llms.txt and https://pond.dflow.net/llms-full.txt
- https://pond.dflow.net/get-started/endpoints
- https://pond.dflow.net/get-started/api-key
- https://pond.dflow.net/resources/faqs
- https://pond.dflow.net/resources/changelog (earliest entry 2026-11-06; no mention of prediction markets)
- https://pond.dflow.net/proof/introduction and https://pond.dflow.net/proof/partner-integration
- https://pond.dflow.net/resources/trading-api/openapi.json (current Trading API spec)
- https://pond.dflow.net/skill.md

Legacy / removed material:

- https://pond.dflow.net/resources/metadata-api/openapi.json (orphaned Metadata spec, Last-Modified 2026-05-17; also at `/build/metadata-api/openapi.json`)
- https://github.com/DFlowProtocol/dflow-skills — commit `1c546209699c5aab57a798044320dbc440035178` (2026-07-11) and the deleted files at its parent: `skills/dflow-kalshi-trading/SKILL.md`, `dflow-kalshi-market-data`, `dflow-kalshi-market-scanner`, `dflow-kalshi-portfolio`, `dflow-proof-kyc`, `dflow-platform-fees`
- https://github.com/DFlowProtocol/dflow_phantom-connect-skill — commit `b68478b` (2026-07-22) and deleted `skill/references/dflow-prediction-markets.md`
- https://www.quicknode.com/guides/solana-development/3rd-party-integrations/kalshi-prediction-markets-with-dflow (example mints, buy and redeem code)
- https://solana.com/news/dflow-prediction-markets-api (launch, 2025-12-01)
- 404 today: https://pond.dflow.net/prediction-markets/introduction , https://pond.dflow.net/legal/prediction-market-compliance , https://pond.dflow.net/prediction-markets/onchain-trade-parsing

Third-party status signals:

- https://api.llama.fi/protocol/dflow-prediction-market (TVL history) / https://defillama.com/protocol/dflow-prediction-market
- https://www.kucoin.com/news/flash/solana-native-prediction-market-world-launches-in-phantom-s-20m-user-wallet (2026-07-01; Phantom moved from DFlow/Kalshi to World)

Live calls:

- `https://dev-quote-api.dflow.net/{order,order-status,venues,prediction-market-init}`
- `https://prediction-markets-api.dflow.net/api/v1/events`, `https://dev-prediction-markets-api.dflow.net` (DNS)
- `https://quote-api.dflow.net/order` (403 without key)
- `https://proof.dflow.net/verify/{address}`
- Solana mainnet RPC `getAccountInfo` (`https://api.mainnet-beta.solana.com`)

Not reachable during this check: web.archive.org (HTTP 429 on every attempt), so archived copies of the removed doc pages were not read.
