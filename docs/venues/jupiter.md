# Jupiter Prediction API — verified venue notes

Verified 2026-12-07 against the official docs, the OpenAPI spec, live keyless calls to `api.jup.ag`, and Solana mainnet RPC.
Legend: **[DOC]** = stated in Jupiter docs / OpenAPI. **[LIVE]** = observed in a real response on 2026-12-07. **UNVERIFIED** = could not be confirmed; do not code against it.
The API is flagged **BETA, subject to breaking changes** [DOC].

Fixtures (real responses, arrays trimmed): `packages/venues/fixtures/jupiter/`.

## Summary

- REST only, base `https://api.jup.ag/prediction/v1`. No websocket/stream is documented.
- **No API key is required**: keyless calls work (0.5 RPS). A free key (`x-api-key`) gives 1 RPS. [DOC + LIVE]
- Markets are binary YES/NO, grouped into events. Two providers are used: **Polymarket** (`provider=polymarket`, default) and **Jupiter Forecast** (`provider=bisonfi`, 5/15-minute BTC and SPCX up/down rounds — see [Forecast](#forecast-providerbisonfi)). The API also still serves a legacy Kalshi provider: **Kalshi data may not be used in any form** (SPEC §0.12), so it is never requested and any market carrying it is dropped by the adapter and again by the indexer.
- Trading is non-custodial: `POST /orders` returns an unsigned v0 transaction; the user signs; submit via `POST /execute` or own RPC; a **keeper fills the order asynchronously** on the underlying venue; poll `GET /orders/status/{orderPubkey}`.
- Minimum order **$5** [DOC + LIVE]. Collateral: USDC or JupUSD. **Payouts were observed on-chain in JupUSD**, not USDC (see Gotchas).
- Other wallets' positions, history, profile, a global trade feed and leaderboards are all public without auth [LIVE].
- No builder/integrator fee program is documented. Response fields `estimatedIntegratorFeeUsd` / `integratorFeeUsd` exist [LIVE] but how to set them is UNVERIFIED.

## Base URL & auth

| Item | Value | Source |
| :- | :- | :- |
| Base URL | `https://api.jup.ag/prediction/v1` | DOC + LIVE |
| Alt host | `https://lite-api.jup.ag/prediction/v1/events` answered 200 | LIVE. Lite API is being phased out per the portal migration page; do not use |
| Auth header | `x-api-key: jup_...` (optional) | DOC |
| Key source | https://developers.jup.ag/portal (free tier, one key covers all Jupiter APIs) | DOC |
| No header | treated as keyless, not 401. 401 only for an invalid/unknown key | DOC |
| Key restricted to other products | 403 `API key does not have access to this endpoint` | DOC |

Rate limits (60-second sliding window, **per organisation, not per key**) [DOC]:

| Tier | RPS | Req/min | Price |
| :- | :- | :- | :- |
| Keyless | 0.5 | 30 | free |
| Free | 1 | 60 | free |
| Developer | 10 | 600 | $25/mo |
| Launch | 50 | 3,000 | $100/mo |
| Pro | 150 | 9,000 | $500/mo |

- Over limit: HTTP 429. Headers `x-ratelimit-remaining`, `x-ratelimit-current`, `x-ratelimit-reset` (unix seconds) on 200 and 429 [DOC + LIVE].
- [LIVE] keyless responses showed `x-ratelimit-remaining: 99` after one request, which does not match the documented 30/min. Treat the documented number as the contract.
- **Forefi implementation**: one token bucket per adapter instance for every Jupiter call (`JUP_RPS`, default 1 with `JUP_API_KEY`, 0.5 keyless; rate runs 5% under, burst 2, so burst + 60 × rate stays inside the 60 s window). On every response, `x-ratelimit-remaining ≤ 0` pauses the bucket until `x-ratelimit-reset`; a 429 pauses it for `Retry-After` (or until reset) and retries with exponential backoff. Trading calls jump the queue (high priority); in the indexer the Forecast rounds lane is high priority too. The budget is per organisation, so split `JUP_RPS` between processes (indexer, executor, keepers, positions).
- **Indexer freshness at 1 RPS**: the API has no "updated since" filter (only `sortBy` volume/beginAt and `filter` new/live/trending/upcoming), so freshness comes from lanes: rounds (`provider=bisonfi&filter=live`) every 15 s; hot (`sortBy=volume desc`, 2 × 25) and new (`filter=new`, 25) every 60 s; the full catalogue every `INDEXER_FULL_SYNC_MINUTES`; the price loop covers top-volume, closing-within-6h, held and watched markets. An event listed again unchanged (same digest) only gets `updated_at` bumped. `coverage_snapshots.by_source` is written every ≤30 s while passes run.
- Prediction endpoints cost 1 credit each; execute endpoints 0 credits; Free tier has unlimited credits (rate-limited only) [DOC]. The credit table in the plans page lists stale paths (`/trading/place-order` etc.) that are not in the OpenAPI spec.

Error envelope [DOC + LIVE]: `{ "type": "invalid_request_error", "message": "...", "code": "...", "param": "...", "request_id": "..." }`. See `fixtures/jupiter/errors.json`.

## Data model

**Event** (`GET /events`) — top-level container. Fields [LIVE]: `eventId` (`POLY-89502`; Forecast `BISON-<marketPda>`), `isActive`, `isLive`, `category`, `subcategory`, `tags[]`, `metadata{ title, subtitle, slug, series, imageUrl, closeTime (ISO string), isLive }`, `volumeUsd` (string, micro USD), `volume24hr` (string, micro USD), `beginAt` (string unix seconds, may have decimals, nullable), `closeCondition`, `rulesPdf` (usually empty), `sportsMarketGroups[]`, `markets[]`.

**Market** — one binary YES/NO question. Multi-outcome events = N markets in one event (one per candidate/price level/team). Fields [LIVE]: `marketId` (`POLY-1339768`; sports sub-markets carry a suffix such as `POLY-7543613-0`), `eventId` (only on `GET /markets/{id}`), `provider` (`polymarket` | `bisonfi`; anything else is dropped), `title` (the outcome label, e.g. `"↓ 40,000"`), `status` (`open` | `closed` | `cancelled`), `result` (`null` | `"yes"` | `"no"`; a resolved market stays `closed` with `result` set), `openTime`, `closeTime` (unix seconds, numbers), `resolveAt`, `marketResultPubkey`, `rulesPrimary` (full resolution rules incl. resolution source, free text), `rulesSecondary`, `imageUrl` (often null; use the event image), `outcomes` (`["Yes","No"]`), `marketOptions[{label, buyYes}]`, `clobTokenIds[2]` and `conditionId` (Polymarket identifiers), `isTeamMarket`, `team`, `sportsLine`, `sportsMarketType`, `pricing`.

**Pricing** [DOC + LIVE]: `pricing{ buyYesPriceUsd, sellYesPriceUsd, buyNoPriceUsd, sellNoPriceUsd, volume }`. Prices are **integers in micro USD** (`517000` = $0.517 = 51.7%). They are JSON numbers and nullable. `pricing.volume` is a number (unit UNVERIFIED — looks like contracts or whole USD, not micro USD).

**Units**
- USD amounts: micro USD, mostly as **strings** (`u64`/`u128`); some are numbers (`pricing.*`, `Position.realizedPnlUsd`). Parse with BigInt.
- Contracts are fractional. Use `contractsMicro` (string, 1,000,000 = 1 contract) for math, `contractsDecimal` for display. The legacy `contracts` field is floored — never use it. Fills round down to 0.01 contract. [DOC + LIVE]
- There is **no liquidity field** on events or markets [LIVE]. Derive depth from the orderbook.

**Categories** [DOC]: `all, crypto, sports, politics, esports, culture, economics, tech, finance, climate & science, weather, mentions`.

**Pagination** [DOC + LIVE]: `start` / `end` indexes (not page/limit). `end - start` max 100 (`Range cannot exceed 100 items`). Response `pagination{ start, end, total?, hasNext }` — `/events` omits `total`; `/positions`, `/history`, `/orders`, `/events/search` include it.

## Endpoints

All paths are relative to the base URL. All confirmed 200 keyless unless noted.

| Method | Path | Params | Response | Notes |
| :- | :- | :- | :- | :- |
| GET | `/events` | `provider` (polymarket default, bisonfi; we never send the legacy third value), `category`, `subcategory`, `tags`, `filter` (new, live, trending, upcoming), `sortBy` (volume, beginAt), `sortDirection` (asc, desc), `includeMarkets`, `includeAllMarkets`, `start`, `end` | `{ data: Event[], pagination }` | [LIVE] markets came back nested even without `includeMarkets=true`; 3 events = 190 KB, so page small |
| GET | `/events/search` | `query` (required, 1–200 chars), `provider`, `limit` (1–20) | `{ data: Event[], pagination }` | [LIVE] `limit=2` and `limit=3` both returned 10 results; markets only present with `includeMarkets=true` (undocumented param) |
| GET | `/events/{eventId}` | `includeMarkets`, `includeAllMarkets` | Event | [LIVE] returns markets regardless (80 KB for a 46-market event) |
| GET | `/events/{eventId}/markets` | `start`, `end` | `{ data: Market[], pagination }` | |
| GET | `/events/{eventId}/markets/{marketId}` | — | Market | not called live |
| GET | `/events/suggested/{pubkey}` | `provider` | `{ data: Event[] }` | [LIVE] **404 `404 Not Found`** (plain text) for a real wallet |
| GET | `/events/scores` | `eventIds` (comma list) | live sports scores | not called live |
| GET | `/events/{eventId}/score` | — | `GameScore` or null | not called live |
| GET | `/markets/{marketId}` | — | Market incl. `pricing` | 404 `market_not_found` for bad id |
| GET | `/orderbook/{marketId}` | — | `{ yes, no, yes_dollars, no_dollars }` | see Pricing below |
| GET | `/forecast` | `marketId` (required) | `{ forecast_history: [...] }` | price history, see below |
| GET | `/trading-status` | — | `{ trading_active: boolean }` | |
| POST | `/orders` | body: see Trading flow | build response with unsigned tx | 1 quantity field only |
| POST | `/execute` | `{ signedTransaction, context?, requestId? }` | `{ status: "Success" \| "Failed", signature, error, requestId }` | 400 `execute_failed` on garbage |
| GET | `/orders` | `ownerPubkey`, `start`, `end` | `{ data: Order[], pagination }` | Order.status: `pending` \| `filled` \| `failed` |
| GET | `/orders/{orderPubkey}` | — | Order | returns 400 once the order account is closed [DOC] |
| GET | `/orders/status/{orderPubkey}` | — | `{ orderPubkey, status, latestEventType, latestSignature, externalOrderId, clientOrderId, orderId, history[] }` | status: `created` \| `partiallyfilled` \| `filled` \| `failed`; works after close |
| GET | `/positions` | `ownerPubkey` (**required in practice**), `marketPubkey`, `marketId`, `isYes`, `start`, `end` | `{ data: Position[], pagination, summary }` | |
| GET | `/positions/{positionPubkey}` | — | Position | 404 `position_not_found` |
| DELETE | `/positions/{positionPubkey}` | body `{ ownerPubkey }` | same shape as `POST /orders` | sells the whole position |
| DELETE | `/positions` | body `{ ownerPubkey, minSellPriceSlippageBps }` (required) | `{ data: [build response per position] }` | |
| POST | `/positions/{positionPubkey}/claim` | body `{ ownerPubkey }` | `{ transaction, txMeta, position{...payoutAmountUsd} }` | 400 `Market not settled yet` before resolution [DOC] |
| GET | `/history` | `ownerPubkey` (**required** unless `id`), `positionPubkey`, `id`, `start`, `end` | `{ data: HistoryEvent[], pagination }` | |
| GET | `/profiles/{ownerPubkey}` | — | profile stats | |
| GET | `/profiles/{ownerPubkey}/pnl-history` | `interval` (24h, 1w, 1m), `count` | `{ ownerPubkey, history[{timestamp, realizedPnlUsd}] }` | [LIVE] **404 `404 Not Found`** for a top-leaderboard wallet, with and without params |
| GET | `/trades` | none documented | `{ data: Trade[] }` | global feed, last 20 fills; `ownerPubkey` and `limit` query params are ignored [LIVE] |
| GET | `/leaderboards` | `period` (all_time, weekly, monthly), `metric` (pnl, volume, win_rate), `limit` (default 100, **max 100**) | `{ data: Entry[], summary }` | [LIVE] `period=daily` → 400 `invalid_value`; `limit=500` → 400 `too_big`. See Leaderboards below |
| GET | `/vault-info` | — | `{ pubkey, data{...}, vaultBalance }` | |

### Pricing, depth, charts

- **Current price**: `GET /markets/{marketId}` → `pricing`. Buy YES at `buyYesPriceUsd`, sell YES at `sellYesPriceUsd`, likewise NO. Re-fetch right before building an order [DOC].
- **Orderbook** [LIVE, fixture `orderbook.json`]: `yes` and `no` are arrays of `[price_cents, size]`; `yes_dollars` / `no_dollars` are `[ "0.5160", size ]` (use these — the cents arrays round sub-cent levels to 0). Sorted by price ascending; size is in contracts and can be fractional. Both arrays are **bids** on both sides: in the captured book the top YES level 0.516 equals `sellYesPriceUsd` and the top NO level 0.483 equals `sellNoPriceUsd`, while `buyYesPriceUsd` 0.517 = 1 − best NO bid. So to walk depth for a YES buy, walk the `no_dollars` bids from the top and convert price to `1 − p`.
- **Price history**: `GET /forecast?marketId=` [LIVE] returned 1,875 points for a Polymarket market covering about 7 days at ~5-minute spacing (363 KB, no range/interval params documented). Point shape: `{ market_ticker, event_ticker, raw_numerical_forecast, numerical_forecast (percent, e.g. 52.7), formatted_forecast ("52.70%"), end_period_ts (unix s), period_interval (5) }`. There are **no OHLC candles**. Longer history or other intervals: UNVERIFIED.
- **Websocket / streaming**: none documented. Polling only.

## Trading flow

Step by step. Every money value below is real output from 2026-12-07 unless marked.

1. `GET /trading-status` → `{"trading_active":true}`. Also require `market.status === "open"`.
2. `GET /markets/{marketId}` for a fresh price.
3. **Build the buy** — `POST /orders`:

```json
{
  "ownerPubkey": "<user wallet>",
  "marketId": "POLY-1339768",
  "isYes": true,
  "isBuy": true,
  "depositAmount": "5000000",
  "depositMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
}
```

`depositAmount` is in native units of `depositMint` (6 decimals). `depositMint` defaults to USDC; JupUSD is `JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD`. Buys are sized by USD deposit; the quantity fields (`contractsMicro` etc.) are for sells [DOC].

Response [LIVE, full copy in `order_build_buy_usdc.json`]:

```json
{
  "transaction": "<base64 v0 transaction>",
  "txMeta": { "blockhash": "GLMz...", "lastValidBlockHeight": 456303323 },
  "externalOrderId": "56c1181f319149c59f31af387695461f",
  "requiredSigners": ["<user wallet>"],
  "isGasless": false,
  "order": {
    "orderPubkey": "FiGS9uUW...", "orderAtaPubkey": "FmM61MBY...",
    "positionPubkey": "Auiqqo15...", "marketIdHash": "3ad4e8c7e959d19fdf105ba99fd0fe3b",
    "isBuy": true, "isYes": true,
    "contractsMicro": "9410000", "contractsDecimal": "9.41",
    "maxBuyPriceUsd": "517000", "minSellPriceUsd": null,
    "slippageBps": 0, "maxSlippageBps": null,
    "orderCostUsd": "4995349", "newAvgPriceUsd": "517000", "newSizeUsd": "4864970",
    "payoutUsd": "9410000",
    "estimatedProtocolFeeUsd": "0", "estimatedVenueFeeUsd": "120799",
    "estimatedIntegratorFeeUsd": "0", "estimatedTotalFeeUsd": "120799"
  },
  "clientOrderId": "56c1181f319149c59f31af387695461f",
  "execution": { "endpoint": "/api/v1/execute", "context": { "type": "create_order" } }
}
```

   So $5 in → 9.41 YES contracts at max price $0.517, of which $0.1208 is fee. This is the "enter $ → see shares" quote: there is no separate quote endpoint, the build call is the quote.

4. **What the transaction is** (decoded from the response above):
   - Versioned (v0) transaction, 855 bytes, uses 2 address lookup tables.
   - **2 required signatures.** Index 0 = the user wallet = **fee payer** (user pays SOL network fee + rent). Index 1 = `AJooF3xRkSx1PUC5Y9dNZHy9LMHcx5xKhPxj4iW4jepf`, a Jupiter-side system account whose signature is **already filled in** by the API. The client adds only the user signature. Do not rebuild or modify the message, or the co-signature breaks.
   - Instructions: 2× ComputeBudget; Associated Token program (create user's JupUSD token account, idempotent); Jupiter Aggregator v6 `JUP6Lkb...` (swap USDC → JupUSD — present because the deposit mint was USDC); prediction program `3ZZuTbwC...` (create order).
   - `isGasless: false`. How/when a gasless build is offered: UNVERIFIED.
   - The API checks balance at build time: a JupUSD build for a wallet with 0 JupUSD returned 400 `INSUFFICIENT_FUNDS`.
5. **Sign** with the user wallet (`VersionedTransaction.deserialize` → sign → serialize).
6. **Submit**, either:
   - `POST /execute` `{ "signedTransaction": "<base64>", "context": <execution.context unchanged> }` → `{ "status": "Success", "signature": "...", "error": null }` [DOC; only the failure path was exercised live]. `execution.endpoint` says `/api/v1/execute` but resolves to `https://api.jup.ag/prediction/v1/execute` [DOC].
   - or `sendRawTransaction` on your own RPC [DOC].
7. **Fill is asynchronous** (keeper model) [DOC + on-chain]: the user tx only creates an order account and escrows funds. A Jupiter keeper then sends `FillBuyOrder` (keeper is fee payer), then the order account is closed. In sampled history the gap created → failed/closed was 7–10 s. The order can fail after the user tx lands (`order_failed`), in which case the escrow is returned on `order_closed` (`transferAmountToken` populated).
   Jupiter Forecast (`bisonfi`) differs: `executionModel: "atomic_swap"`, fills immediately inside `/execute`, no polling.
8. **Poll** `GET /orders/status/{orderPubkey}` until `filled` or `failed` (fixture `order_status_failed.json`). Polling immediately can return `pending` or `no order history found`; wait a few slots [DOC]. Then read `GET /positions?ownerPubkey=`.
9. **Sell / close** before resolution:
   - Whole position: `DELETE /positions/{positionPubkey}` with body `{ "ownerPubkey": "..." }`.
   - Partial: `POST /orders` with `{ "isBuy": false, "ownerPubkey", "positionPubkey", "contractsMicro": "..." }` [DOC spec; live call with a closed position returned 400 `Position not found`].
   - Everything: `DELETE /positions` with `minSellPriceSlippageBps` (docs example uses 2500).
   - Response shape = buy build. Sign, submit via `/execute`, poll status the same way. Sells are also keeper-filled and pay the trading fee.
10. **Claim** after resolution: positions show `claimable: true`, `claimed: false`. `POST /positions/{positionPubkey}/claim` `{ "ownerPubkey" }` → `{ transaction, txMeta, position{ contractsMicro, payoutAmountUsd } }`. Sign and send through **your own RPC** (docs: "a claim transaction is signed and sent to Solana directly"; no `execution.context` is returned). $1 per winning contract, no fee.
    - **Auto-claim**: if not claimed within 24 h the keeper claims on the user's behalf, to the user's wallet, no fee [DOC]. Some markets settle automatically; then the endpoint returns a "no claim required" message [DOC].
    - Losing positions need no action (`position_lost` in history). Cancelled markets are refunded automatically [DOC].

**Slippage**: there is no slippage field on `POST /orders` in the spec. The build response returns the protection the server chose (`maxBuyPriceUsd` / `minSellPriceUsd`, `slippageBps`, `maxSlippageBps`). A live position showed `maxSlippageBps: 2500`. Only close-all takes `minSellPriceSlippageBps`. Whether a per-order slippage/limit price can be passed: UNVERIFIED.

**Limits**: minimum $5 (`400 Minimum order is $5`, code `create_order_failed`) [LIVE]. Forecast orders 5–1,000 USDC [DOC]. `vault-info` reports `positionMaxContracts: 50000000000` (50,000 contracts if micro units) and `positionMaxOrders: 1` — i.e. apparently one open order per position at a time (interpretation UNVERIFIED).

**Idempotency**: `externalOrderId` / `clientOrderId` are generated by the server per build [LIVE]. Supplying your own client id: UNVERIFIED. For the executor, persist `orderPubkey` + `externalOrderId` + `txMeta.lastValidBlockHeight` before sending; a build that is never submitted simply expires with its blockhash.

## Positions & history

`GET /positions?ownerPubkey=` [LIVE, fixture `positions.json`]. Position fields: `pubkey`, `owner`/`ownerPubkey`, `market`, `marketId`, `marketIdHash`, `eventId`, `isYes`, `contractsMicro`, `contractsDecimal`, `totalCostUsd` (= `sizeUsd`), `avgPriceUsd`, `markPriceUsd`, `sellPriceUsd`, `valueUsd`, `pnlUsd`, `pnlUsdPercent`, `pnlUsdAfterFees`, `pnlUsdAfterFeesPercent`, `feesPaidUsd`, `integratorFeeUsd`, `realizedPnlUsd` (number), `openOrders`, `maxSlippageBps`, `payoutUsd`, `claimable`, `claimableAt`, `claimed`, `claimedUsd`, `settlementDate`, `openedAt`, `updatedAt`, `source`, plus embedded `eventMetadata` and `marketMetadata` (title, status, result, sportsLine, ...). Mark/value/PnL fields become `null` once the market is closed [DOC]. Response also has `summary{ activePositionsCount, liveEventsCount, nextEventStartTime, nextEvent }` (undocumented).

A fully closed/claimed position disappears: `GET /positions/{pubkey}` → 404 `position_not_found` [LIVE].

`GET /history?ownerPubkey=` [LIVE, fixture `history.json`]. `eventType`: `order_created`, `order_filled`, `order_failed`, `order_closed`, `position_updated`, `position_lost`, `payout_claimed` (wins appear as `payout_claimed`; there is no `position_won`). Each event has `signature`, `slot`, `timestamp`, `orderPubkey`, `positionPubkey`, `marketId`, `eventId`, `keeperPubkey`, `isBuy`, `isYes`, contract quantities (`*Micro`/`*Decimal`), `avgFillPriceUsd`, `totalCostUsd`, `feeUsd`, `grossProceedsUsd`, `netProceedsUsd`, `realizedPnl`, `realizedPnlBeforeFees`, `payoutAmountUsd`, `transferAmountToken`, and embedded market/event metadata. Sells are `order_filled` with `isBuy: false`.

`GET /orders?ownerPubkey=` lists only live order accounts (empty for wallets with nothing in flight) [LIVE].

## Public wallet activity & leaderboard

All of the following worked **keyless, for wallets that are not ours** [LIVE]:

| Need | Endpoint | Notes |
| :- | :- | :- |
| Find big wallets | `GET /leaderboards?period=weekly&metric=pnl&limit=N` | entry: `ownerPubkey, realizedPnlUsd, totalVolumeUsd, predictionsCount, correctPredictions, wrongPredictions, winRatePct, period, periodStart, periodEnd`; plus `summary` with exchange-wide volume and prediction counts per period. Fixture `leaderboards_weekly.json` |
| Wallet stats | `GET /profiles/{ownerPubkey}` | `realizedPnlUsd, totalVolumeUsd, predictionsCount, correctPredictions, wrongPredictions, trades, wins, totalActiveContracts(+Micro/Decimal), totalPositionsValueUsd` — counts come back as **strings** here but numbers in the leaderboard |
| Wallet open positions | `GET /positions?ownerPubkey={any wallet}` | full Position objects with PnL |
| Wallet trade history | `GET /history?ownerPubkey={any wallet}&start=&end=` | `total` was 4,015 for one wallet; page 100 at a time |
| Global live feed | `GET /trades` | last 20 fills only, no filters, no cursor. Entry: `id ("order-5273386"), ownerPubkey, marketId, eventId, action (buy/sell), side (yes/no), amountUsd, priceUsd, timestamp, eventTitle, marketTitle, eventImageUrl, message, isTeamMarket, marketOptions`. 20 trades spanned ~10 minutes, so poll every ~1–2 min and dedupe on `id` |
| Wallet PnL chart | `GET /profiles/{ownerPubkey}/pnl-history` | documented, but returned 404 live |

### Leaderboards [LIVE 2026-12-07]

- Periods are exactly `all_time`, `weekly`, `monthly`. There is **no daily board** (`period=daily` → 400 `Invalid option: expected one of "all_time"|"weekly"|"monthly"`). `limit` ≤ 100 (`Too big: expected number to be <=100`).
- `weekly` is a calendar week (`periodStart` Monday 00:00 UTC, `periodEnd` +7 days); `monthly` a calendar month; `all_time` has `periodStart`/`periodEnd` = null.
- Rows are sorted by the requested `metric`. USD fields are micro-USD strings; counts are numbers. No display name or avatar.
- Quirks seen: a row with `realizedPnlUsd` > 0 and `totalVolumeUsd` = "0" (payout claimed this week on an older position); a row with 0 correct / 3 wrong predictions and positive PnL (sold at a profit before resolution). So `correctPredictions`/`wrongPredictions` count resolved predictions, not profitable trades.
- Adapter: `listTopWallets({ period, limit })` uses `metric=pnl` and maps **week → `weekly`, season → `monthly`, all → `all_time`, day → `[]` (no request)**. `wins` = `correctPredictions`, `losses` = `wrongPredictions`. The indexer fills the tracked-wallet set (SPEC §0.8) from these boards and takes `user_stats` from them; `day` and periods where a wallet is not on the board are replayed from its trade posts.
- Fixtures: `leaderboards_weekly.json`, `leaderboards_monthly.json`, `leaderboards_all_time.json`.

No wallet-labels/usernames/avatars endpoint exists in the spec. No global (all-wallet) positions or history listing: both require `ownerPubkey` (400 `ownerPubkey or userPubkey is required`).
On-chain alternative for a real-time feed: watch program `3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp` logs (`FillBuyOrder`, `ClaimPayout` instruction names seen). The IDL / account layouts are UNVERIFIED (not published in the docs read).

## Sports events → one event per market type

[LIVE, fixture `event_sports_multi_type.json` = `GET /events/POLY-1512992?includeMarkets=true`, untrimmed]

A Jupiter sports event bundles unrelated questions under one `eventId`. The tennis match in the fixture has 16 markets of 5 `sportsMarketType`s (`moneyline`, `tennis_set_totals`, `tennis_match_totals`, `tennis_game_handicap`, `handicap`); a La Liga match had 615 markets (exact score, team totals, corners, player props…). About 50 distinct types were seen, e.g. `spreads`, `totals`, `first_half_totals`, `soccer_exact_score`, `both_teams_to_score`, `f1_race_winner`.

Facts about the data:
- Each two-sided question is **two markets** with ids `POLY-<n>-0` / `POLY-<n>-1` (the two sides of one Polymarket condition: same `conditionId`, `outcomes` lists both sides). "Jaguars vs. Bears" moneyline = `POLY-7247813-0` "Jaguars" + `POLY-7247813-1` "Bears"; buying Yes on one equals buying No on the other.
- `title` is the side only (`"Over"`, `"Gabriel Debru"`); the line is in `sportsLine` (`"21.5"`, `"-5.5"`) and the readable answer in `marketOptions[buyYes].label` (`"Over 21.5"`, `"Gabriel Debru -5.5"`, `"Andrej Martin +5.5"`). The API gives no label for the type itself.
- A market resolved 50-50 comes back `status: "closed"`, `result: "draw"` (not yes/no) — we keep it `closed`.
- `sportsMarketGroups[]` (`{ key: "set-1", label: "Set 1", marketTypes[{ sportsMarketType: "tennis_set_winner", label: "Winner", markets[] }] }`) holds per-period markets that are **not in `markets[]`**. They are **not indexed yet** (TODO: needs an id scheme that includes the group key).

Mapping (`normalizeEvents` in `packages/venues/src/jupiter/normalize.ts`), applied when any market of the event has `sportsMarketType`:

| Markets | Become | `venueEventId` | Title | Answers |
| :- | :- | :- | :- | :- |
| `moneyline` (and markets without a type) | the event itself | `POLY-1512992` (unchanged) | event title | the sides (`"Andrej Martin"`) |
| every other type | its own event | `POLY-1512992:tennis_match_totals` | `"<event title> · Match totals"` | the lines (`"Over 21.5"`), from `marketOptions[].label` |

- Type label = `Spread` / `Total` / `Handicap` for `spreads` / `totals` / `handicap`; otherwise the type key made readable (sport prefix dropped, underscores → spaces: `soccer_exact_score` → "Exact score").
- Sub-events share category, image, close time and `meta.jupiterEventId`; `meta.sportsMarketType` names the type. Event volume is reported per Jupiter event only and stays on the main event (sub-events carry none).
- `isMulti` (all events, not only sports) = more than one **open** market. Closed/resolved markets are still emitted with their status so they can be settled, but an event with one open market left is Yes/No. Market titles do not change when that happens.
- An event with typed markets but no moneyline (e.g. F1: `f1_race_winner`, `f1_race_podium`) has no main event: only suffixed events are emitted and `getEvent("<plain id>")` returns null.
- `getEvent` accepts suffixed ids (it calls `/events/<part before ":">`); `streamPrices` and every trading call use `market.meta.eventId` / `marketId`, which are always Jupiter's own ids.
- Indexer: market rows keep their `venue_market_id` and row id and move to the new event on upsert (`event_id = excluded.event_id`); a main event left without markets stops being listed and is closed by the next complete sync.

## Fees & builder program

- Fees are charged on executed buys and sells only; none on resting/failed orders, none on claims; charged in the deposit mint; rounded up to the cent [DOC].
- The docs fee table (e.g. 100 contracts @ $0.25 → $1.32, @ $0.40 → $1.68) matches `ceil(0.07 × contracts × p × (1 − p))` — my own fit to the table, not a formula Jupiter states.
- **Live Polymarket numbers do not follow that table** [LIVE]:
  - Build quote, crypto market, p = 0.517: fee $0.1208 on $4.865 size (2.5%).
  - Filled buy, sports totals, p = 0.44: fee $0.9398 on $19.58 (4.8%).
  - Filled buy, p = 0.41: fee $1.3202 on $26.67 (5.0%).
  - Filled sell, p = 0.99: fee $1.0149 on $49.51 gross (2.1%).
  The exact formula is **UNVERIFIED**. Always take the fee from `order.estimatedTotalFeeUsd` in the build response and `feeUsd` in history; never compute it locally.
- Fee split fields: `estimatedProtocolFeeUsd` (0 in the live quote; `vault-info.protocolFeeBps` is `"0"`), `estimatedVenueFeeUsd` (the whole fee), `estimatedIntegratorFeeUsd` (0).
- **Builder / integrator / referral program for the Prediction API: none documented.** The `estimatedIntegratorFeeUsd` and `integratorFeeUsd` fields suggest one exists or is planned, but no request parameter, account, or sign-up is described in the docs or OpenAPI spec. UNVERIFIED — ask Jupiter (Discord) before promising integrator revenue.
- **All-in quote in Forefi** (SPEC §19.3):
  - With a wallet the quote is the `POST /orders` build. `order.contractsMicro` is already net of the fee (live: $5 → 9.41 contracts at max price 0.517 plus $0.1208 fee; 9.41 × 0.517 + 0.1208 = 4.986 ≤ 5). As a guard the adapter also caps shares at `floor((deposit − fee) / maxBuyPriceUsd)` to 0.01, where fee = max(`estimatedTotalFeeUsd`, protocol + venue + integrator parts). Shown payout = shares × $1, so it is net of fees too. Sell proceeds = contracts × position `sellPriceUsd` − fee.
  - Without a wallet (no build possible) the reference quote walks the orderbook (Forecast: the market's price) after taking an **estimated fee of 5% of notional, rounded up to the cent** off the deposit (sells: off gross proceeds). 5% is the highest rate seen in live fills above, so the reference never shows more shares than the real build (e.g. $5 → 9.18 vs 9.41 real). The quote carries `payload.feeEstimated = true` and the executor labels the breakdown line "Trading fee (estimated)".
- Network costs: user is fee payer on create-order and claim transactions; first trade also pays rent for the JupUSD token account and the order/position accounts (amounts not measured).

## Region rules

- [DOC] Buy orders from **United States, South Korea and Australia** IP addresses are rejected with error code `unsupported_region`, message "Trading is not available in your region". The check is on the **IP of the caller of `POST /orders`**.
- Read endpoints are not described as restricted. From this machine (not in a blocked region) read calls and an order build both succeeded [LIVE]. The actual `unsupported_region` response was not reproduced.
- **Error shape** (re-checked 2026-12-07 against `prediction/index.md` "Geographical Restrictions" + FAQ, and the OpenAPI spec):
  - body = the standard `ErrorResponse` envelope [DOC spec]: `{ "type": "<one of invalid_request_error | authentication_error | permission_error | idempotency_error | rate_limit_error | api_error>", "message": "Trading is not available in your region", "code": "unsupported_region", "request_id": "…" }` — `code` and `message` are [DOC]; which `type` is used is UNVERIFIED.
  - HTTP status: UNVERIFIED. `POST /orders` documents only `400` as its error response, so 400 is the likeliest, but 403/451 are possible.
  - Forefi mapping (`mapJupiterError`): `code === "unsupported_region"` **or** the message matches `/not available in your region/i`, at any HTTP status → `VenueError("region_blocked")` → executor `ApiErrorBody { code: "region_blocked", message: "Not open in your region" }` (HTTP 403 from the executor). Covered by `normalize.test.ts` "maps region, settlement and transport failures".
  - Applies to Forecast too: forecast.md links the same Geographical Restrictions section.
- Implication for Forefi: if the backend builds orders, it is the **server's** IP that is checked, not the user's phone. Whether Jupiter expects integrators to geo-gate their own users, and any wallet-level screening, is UNVERIFIED.

## Forecast (`provider=bisonfi`)

Sources: https://developers.jup.ag/docs/prediction/forecast.md, the OpenAPI spec (`Market.outcomeSide/tradable/lifecycleStatus/outcomeMint/marketPda`, `CreateOrderResponse.executionModel/settlement/jupiterSwapRequestId`, `Execution.context.type`), live keyless calls 2026-12-07.

**What it is** [DOC]: Jupiter's own binary market on Solana. 5- and 15-minute up/down rounds on BTC (Chainlink BTC/USD data stream, observed around the clock) and SPCX (Pyth Pro `Equity.US.SPCX/USD`, observed during US market hours). The schedule is not part of the API contract.

**Live state on 2026-12-07** [LIVE]: `GET /events?provider=bisonfi&filter=live` returned **no rounds** (also empty with `filter=upcoming|new|trending`, `category=finance`, `tags=5m`). Without a filter the API returned exactly 3 events, all BTC 15m rounds from 2026-06-10/11, still `status: "closed"`, `lifecycleStatus: "resolving"`, `result: null` six months later. So no open round, price, build, fill or settlement could be observed. Fixtures: `forecast_events_live.json`, `forecast_events_all.json`, `forecast_market.json`.

**Event** [LIVE]: `eventId` `BISON-<marketPda>`, `category` `crypto`, `subcategory` `btc`, `tags` `["crypto","15m"]` (docs: SPCX = `finance` / `stocks`, tags `spcx` + `5m|15m`), `metadata.title` "Bitcoin Up/Down (15m)", `metadata.series` "btc", `metadata.closeTime` ISO, `beginAt` = open (unix s string), `volumeUsd`/`volume24hr` "0", `rulesPdf` "", two markets.

**Market** [LIVE + spec]: `marketId` `BISON-<marketPda>-UP` / `-DOWN` (UP wins if close ≥ open, else DOWN [DOC]), `provider` "bisonfi", `title`/`sideLabel` "Up"/"Down", `outcomeSide` "up"/"down", `status` "open"/"closed", `lifecycleStatus` `open` | `resolving` (after close) | `settled` (after issuer resolution) — only `open` trades, `tradable` boolean, `openTime`/`closeTime` unix s, `result` (null in every capture; expected "yes"/"no" like other markets — UNVERIFIED), `outcomeMint` (Token-2022), `outcomeTokenProgram`, `marketPda`, `isTeamMarket: true`, `marketOptions [{label, buyYes: true}]`, `rulesPrimary` "". **No `pricing` object** on any captured Forecast market (all closed) — whether live ones carry it is UNVERIFIED. `GET /orderbook/BISON-…` → 404 `orderbook_not_available`.

**Flow** [DOC]:
1. Discover: `GET /events?provider=bisonfi&filter=live&includeMarkets=true`, keep markets with `tradable`.
2. Buy: `POST /orders { ownerPubkey, marketId: "BISON-…-UP|DOWN", isBuy: true, isYes: true (always — the market id selects the side), depositAmount, depositMint: USDC }`. **Deposits are USDC only.** Size 5–1,000 USDC, enforced at build time (not on the direct Swap API path).
3. Sign, then `POST /execute { signedTransaction, context: build.execution.context }`; `context.type` is `bisonfi_swap` and carries `jupiterSwapRequestId` + `ownerPubkey`. `executionModel: "atomic_swap"`, `settlement: "auto"`: the order is one USDC → outcome-token swap that **fills inside /execute**; no keeper, no order account (`orderPubkey` null — UNVERIFIED but implied), no `/orders/status` polling. The position shows in `GET /positions` (filter `marketId` starting `BISON-`) as soon as /execute returns.
4. Sell: `DELETE /positions/{positionPubkey} { ownerPubkey }`, same build shape, same /execute. **Only while the round is tradable**; minimum 0.01 token (`bisonfi_position_too_small`). Partial sells via `POST /orders isBuy=false contractsMicro` are documented for the API in general, not shown for Forecast (UNVERIFIED).
5. Settlement: **no claim step** — winning tokens settle automatically and are redeemed issuer-side; deposit/settlement mint USDC [DOC].

**Errors** [DOC]: closed round → `bisonfi_market_not_tradable`; open round without routable liquidity → `no_route`; dust sell → `bisonfi_position_too_small`. [LIVE] a `POST /orders` on a captured (closed, resolving) round returned the generic `400 {"type":"invalid_request_error","code":"invalid_request_error","message":"Something went wrong. Please try again"}`, not `bisonfi_market_not_tradable` (`errors.json` → `order_forecast_closed_round`).

**Programs** [DOC]: issuer `2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3`, config PDA `8LczfBkVZJhGnTYH8nQke2YC3b83GFZ8qZtfuMRe6AN6`, outcome tokens on Token-2022 `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`. The full program set of a Forecast transaction is UNVERIFIED (no build could be made); the adapter adds issuer + Token-2022 to its allowlist and anything else is refused by the signer (falls back to on-device signing).

**How Forefi maps it** (`normalizeForecastEvent`, `packages/venues/src/jupiter/normalize.ts`):
- One round → one event, `provider = "bisonfi"`, `category = "crypto"` (BTC and SPCX alike: the Quick rounds tab), `isMulti = true`, markets ordered UP, DOWN, titles "Up"/"Down".
- `events.round` (migration 0003 shape, unchanged): `{ asset: "BTC"|"SPCX", durationMin: 5|15, opensAt, closesAt (ISO, from the markets' openTime/closeTime), up: { venueMarketId: "BISON-…-UP", outcome: "yes" }, down: { venueMarketId: "BISON-…-DOWN", outcome: "yes" } }`. Both sides are `outcome: "yes"` because each side is its own market bought with `isYes: true`. `asset` from tag `spcx` / `metadata.series`; `durationMin` from the `5m`/`15m` tag, else `(closeTime − openTime) / 60`.
- Market status: `open` only if `status == "open"` AND `tradable != false` AND `lifecycleStatus == "open"` AND `closeTime` is in the future (so a round never looks tradable after close, even before the next refresh); a result → `resolved`; otherwise `closed`. A result on one side settles the other (exactly one side wins). A result given as "up"/"down" is also understood (form UNVERIFIED).
- Market meta: `provider`, `outcomeSide`, `buyOutcome: "yes"`, `outcomeMint`, `marketPda`, `tradable`, `lifecycleStatus`, `depositMint`/`payoutMint` = USDC, `minUsdMicros` "5000000", `maxUsdMicros` "1000000000".
- Rules text from the docs ("Up wins if the price at the close is at or above its price at the open…"); `resolutionSource` = the oracle.
- Trading: same `VenueAdapter` (venue id `jupiter`). Buying "no" on a Forecast market is refused (`invalid`, reason `forecast_side`). Reference quote without a wallet uses `GET /markets/{id}` pricing (no orderbook) and errors `no_liquidity` when there is none. `getFill` for `executionModel: "atomic_swap"` = filled as soon as the signature exists, amounts from the wallet's `order_filled` history row for that signature, else from the build; `buildRedeem` → null (no claim).
- Indexer: own rounds loop every 15 s (high priority): list live rounds, mark every open round past `close_time` closed without a request, re-read held rounds still without a result (≤3 per cycle). A round the API leaves "resolving" forever (as the captured ones) keeps `closed`; the positions reconciler zeroes the position once the tokens are gone from `GET /positions`.

## Program IDs

Confirmed by decoding a live `POST /orders` transaction and by `getAccountInfo` / `getTransaction` on mainnet.

| Address | What | Evidence |
| :- | :- | :- |
| `3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp` | **Jupiter prediction market program** (upgradeable; create order, `FillBuyOrder`, `ClaimPayout`) | executable; owner of the vault account; invoked in order, fill and claim txs |
| `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` | Jupiter Aggregator v6 — USDC → JupUSD leg inside a USDC buy | top-level instruction in the built tx |
| `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` | Associated Token program | top-level instruction (buy and claim) |
| `ComputeBudget111111111111111111111111111111` | Compute budget | top-level instruction |
| `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | SPL Token (inner transfers) | token accounts' owner |
| `BrTCoKzZoh7waCM3h2MuJKan8fX2A574gedorgPRC3HJ` | Vault state account (not a program) | `GET /vault-info`, owned by `3ZZu...` |
| `AJooF3xRkSx1PUC5Y9dNZHy9LMHcx5xKhPxj4iW4jepf` | Jupiter co-signer on create-order txs (system account) | 2nd signer, pre-signed |
| `8jhWXEL7xbfVhmmTUsJVfKn7o74jDy3uPARPA9TjsZd2` | A keeper (fee payer of fill txs) | `keeperPubkey` in history + on-chain |
| `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | USDC mint | docs + spec default |
| `JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD` | JupUSD mint | docs + on-chain |
| `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` | Token-2022 — Forecast outcome mints only | DOC |

Allowlist notes:
- The Jupiter v6 swap leg CPIs into whichever DEX programs the route picks (loaded through lookup tables), so those vary per trade. A policy that only inspects top-level program IDs needs the first four rows; a policy that inspects inner programs cannot be made static for USDC buys. Paying in JupUSD should avoid the swap leg (UNVERIFIED — the JupUSD build failed on balance before a tx was returned).
- Sell and Forecast (`bisonfi`) transactions were not decoded; their program set is UNVERIFIED. Forecast uses a swap flow, so expect different programs.
- The co-signer and keeper addresses are single observations and may rotate.

## Gotchas

1. **Payout mint is JupUSD, not USDC** (as observed): an on-chain `ClaimPayout` (2026-05-03) paid 98,000,000 units of JupUSD to the user, and `FillBuyOrder` moves JupUSD from the order escrow. Yet `GET /vault-info` reports `settlementMint` = USDC. So a USDC-denominated balance needs a JupUSD → USDC swap after sells/claims, or the app must treat JupUSD as dollars. Which mint sell proceeds arrive in today, and whether a payout mint can be chosen: UNVERIFIED — confirm with one real $5 round trip before designing the balance logic. This directly affects SPEC rule 9 (no claim step, winnings auto-credit).
2. **Fill is not atomic.** A landed user transaction ≠ a filled order. The executor needs states: built → signed → submitted → order_created → filled | partially filled | failed (+ refund on close).
3. Auto-claim only kicks in after **24 h**. For "no claim step" UX, a keeper must call `/claim` and get it signed (needs a user/session signature; the user is fee payer), or wait for Jupiter's auto-claim.
4. The pre-signed co-signature means the transaction cannot be altered (no added instructions, no fee-payer swap). Session signer must sign the message as given.
5. Build responses are large-ish v0 transactions tied to a recent blockhash; build right before signing.
6. `/events` and `/events/{id}` always return nested markets with full rules text — responses are huge (60–80 KB per big event). Use small pages and cache.
7. `/events/search` ignores `limit` (always 10) and returns no markets unless `includeMarkets=true`.
8. Type inconsistencies: `beginAt` is a string of unix seconds with decimals; `closeTime` is a number on markets but an ISO string in `event.metadata`; `marketMetadata.closeTime` is a number; profile counts are strings; `Position.realizedPnlUsd` is a number.
9. In history, `marketMetadata.status` came back as `"yes"` for a resolved market (not `closed`) — do not rely on that field; use `result`.
10. `marketId` for sports sub-markets has a `-0` / `-1` suffix and `title` is just `"Over"` / `"Down"`; build display names from `eventMetadata.title` + `marketOptions[].label`.
11. Orderbook arrays are bids on both sides, ascending; cents arrays lose sub-cent precision.
12. Two documented endpoints returned plain-text 404 live: `/profiles/{pubkey}/pnl-history` and `/events/suggested/{pubkey}`.
13. Keyless/free limits are tiny (0.5–1 RPS, shared by the whole org across all Jupiter APIs). An indexer polling many markets needs a paid tier or heavy caching; `/execute` for the Swap API has its own bucket, but no separate bucket is documented for `/prediction/v1/execute`.
14. Polymarket `clobTokenIds` / `conditionId` are exposed, which allows cross-referencing Polymarket's own data — but any direct Polymarket call would be outside this adapter and outside the Solana-only scope.
15. Rule-equivalence (CLAUDE.md rule 7): `rulesPrimary` is free text copied from the provider; no structured resolution-source field exists.

## Sources

- Docs index: https://dev.jup.ag/docs/llms.txt (redirects to developers.jup.ag)
- Overview, fees, regions, FAQ: https://developers.jup.ag/docs/prediction/index.md
- Trading lifecycle: https://developers.jup.ag/docs/prediction/trading-lifecycle.md
- Events & markets: https://developers.jup.ag/docs/prediction/events-and-markets.md
- Open positions: https://developers.jup.ag/docs/prediction/open-positions.md
- Manage positions: https://developers.jup.ag/docs/prediction/manage-positions.md
- Claim payouts: https://developers.jup.ag/docs/prediction/claim-payouts.md
- Position data & history: https://developers.jup.ag/docs/prediction/position-data.md
- Social features: https://developers.jup.ag/docs/prediction/social-features.md
- Jupiter Forecast: https://developers.jup.ag/docs/prediction/forecast.md
- Guide: https://developers.jup.ag/docs/guides/how-to-build-a-prediction-market-app-on-solana.md
- OpenAPI spec (27 endpoints): https://developers.jup.ag/docs/openapi-spec/prediction/prediction.yaml
- API keys: https://developers.jup.ag/docs/portal/api-keys.md
- Rate limits: https://developers.jup.ag/docs/portal/rate-limits.md
- Plans: https://developers.jup.ag/docs/portal/plans.md
- Live calls: `https://api.jup.ag/prediction/v1/*`, keyless, 2026-12-07 (fixtures in `packages/venues/fixtures/jupiter/`)
- On-chain checks: `https://api.mainnet-beta.solana.com` `getAccountInfo` / `getTransaction` (claim tx `5Z7MqWEn...NEXLH`, fill tx `QbhzKVjb...AXByctjX`)

### Fixture index (`packages/venues/fixtures/jupiter/`)

| File | Call | Trimmed |
| :- | :- | :- |
| `events_list_trending.json` | `GET /events?filter=trending&includeMarkets=true&start=0&end=3` | markets cut to 3 per event |
| `event_multi_market.json` | `GET /events/POLY-89502?includeMarkets=true` | 46 markets cut to 6 |
| `event_markets_page.json` | `GET /events/POLY-89502/markets?start=0&end=3` | no |
| `market.json` | `GET /markets/POLY-1339768` | no |
| `orderbook.json` | `GET /orderbook/POLY-1339768` | first 3 + last 20 levels per array |
| `price_history_forecast.json` | `GET /forecast?marketId=POLY-1339768` | last 60 of 1,875 points |
| `events_search.json` | `GET /events/search?query=election&limit=2&includeMarkets=true` | 2 events, 2 markets each |
| `forecast_events_live.json` | `GET /events?provider=bisonfi&filter=live&includeMarkets=true` | no (empty: no live round at capture) |
| `forecast_events_all.json` | `GET /events?provider=bisonfi&includeMarkets=true&start=0&end=10` | no (the only 3 Forecast events returned) |
| `forecast_market.json` | `GET /markets/BISON-…-UP` | no |
| `positions.json` | `GET /positions?ownerPubkey=<public wallet>&start=0&end=3` | no |
| `history.json` | `GET /history?ownerPubkey=<public wallet>` | one sample per event type / side, from two wallets |
| `trades.json` | `GET /trades` | first 6 of 20 |
| `leaderboards_weekly.json` | `GET /leaderboards?period=weekly&metric=pnl&limit=5` | no |
| `leaderboards_monthly.json`, `leaderboards_all_time.json` | same with `period=monthly` / `period=all_time` | no |
| `event_sports_multi_type.json` | `GET /events/POLY-1512992?includeMarkets=true` (tennis match, 16 markets, 5 market types) | no |
| `profile.json` | `GET /profiles/<public wallet>` | no |
| `order_build_buy_usdc.json` | `POST /orders` ($5 USDC buy, built for a public wallet, never signed or submitted) | no |
| `order_status_failed.json` | `GET /orders/status/<orderPubkey>` | no |
| `vault_info.json`, `trading_status.json` | `GET /vault-info`, `GET /trading-status` | no |
| `errors.json` | real error responses with the request that caused each (incl. Forecast closed-round order and Forecast orderbook 404) | no |
