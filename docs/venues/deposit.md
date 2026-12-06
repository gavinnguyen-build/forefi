# Deposit providers — verification notes

Verified 2026-12-07 against live docs and live public endpoints. Scope: one-way deposit
(card / Apple Pay, or any token from any chain) that lands as **USDC on Solana**
(mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) in the user's embedded wallet.
Anything not confirmed from a doc page or a live call is marked **UNVERIFIED**.

Fixtures (real responses, pretty-printed, untrimmed, all < 13 KB):
`packages/venues/fixtures/deposit/`

| File | What it is |
|---|---|
| `relay.quote.base-usdc-to-sol-usdc.calldata.json` | `POST /quote`, wallet-signing flow (approve + deposit calldata) |
| `relay.quote-v2.base-usdc-to-sol-usdc.deposit-address.json` | `POST /quote/v2` with `useDepositAddress: true` |
| `relay.quote-v2.tron-usdt-to-sol-usdc.deposit-address.json` | Same, Tron USDT origin (typical exchange withdrawal) |
| `relay.quote-v3.no-api-key.401.json` | `POST /quote/v3` without a key |
| `relay.intents-status-v3.waiting.json` | `GET /intents/status/v3` for an unfunded quote |
| `debridge.create-tx.estimation-only.json` | `create-tx` without addresses (quote only) |
| `debridge.create-tx.base-usdc-to-sol-usdc.json` | `create-tx` with addresses (returns `tx` + `orderId`) |
| `debridge.create-tx.compliance-blocked.400.json` | `create-tx` with a burn address as sender |
| `debridge.order-status.unknown-order.400.json` | status of a non-existent order |

Placeholder addresses used in the calls: EVM `0x…dEaD`, Solana incinerator
`1nc1nerator11111111111111111111111111111111`, and for deBridge a freshly generated random
EVM/Solana pair (nobody holds the keys). The deposit addresses inside the Relay fixtures are
real Relay addresses bound to the incinerator as recipient: **never send funds to them**.

---

## Summary & recommendation

| | Relay | deBridge DLN | Unifold | Privy crypto deposits (found during research) |
|---|---|---|---|---|
| "Send to this address + QR", no wallet | **Yes** (`useDepositAddress`) | **No** (user must sign a source-chain tx) | Claimed (per-user addresses) | **Yes** |
| Public docs / API | Yes | Yes | **No** (docs behind an access code) | Yes |
| Access | Self-serve API key (dashboard) | No key needed (50 rpm); key via form | Contact / waitlist | Existing Privy app + app-pays gas sponsorship + credits |
| Live-tested here | Yes | Yes | No | No (needs app secret) |
| Solana USDC destination | **Confirmed live** | **Confirmed live** | UNVERIFIED | UNVERIFIED (docs: "any chain", no explicit Solana USDC example) |
| Origins | 59 chains incl. Bitcoin, Tron, Solana, TON, XRP | 18 chains | UNVERIFIED | 12 chains |
| 10 USDC Base → Solana, live | 9.9745 USDC out (deposit address), est. 1 s | 9.992 out but user pays 10.548 in + 0.001 ETH | — | — |

**Primary crypto deposit provider: Relay (deposit addresses).**
- Only candidate with a documented, live-verified deposit-address flow to Solana USDC.
- One HTTP call returns an address; user sends from any wallet or exchange; no wallet connection, no EVM signing code in the app (keeps us inside the "Solana only" rule).
- Open (reusable) addresses with `EXACT_INPUT` tolerate wrong amounts and other supported tokens.
- Self-serve API key (create an App in the dashboard); KYB is only needed for revenue share. Integration is one adapter with three HTTP calls: well under a day.

**Fallback: Privy crypto deposit addresses** — same UX (address + QR), no new vendor since
Privy is already our wallet provider, REST + `@privy-io/expo` hook. Conditions before
relying on it: (1) confirm a Solana-USDC destination with the quote endpoint using our app
secret (UNVERIFIED), (2) enable app-pays gas sponsorship on every source chain, (3) fund
the credit balance. The React Native hook is marked experimental; the REST API is stable.

**deBridge is not a like-for-like fallback**: it has no deposit-address flow. It only works
for users who connect an external wallet and sign a source-chain transaction (plus pay a
flat native-token fee). Keep it as an optional "connect wallet" path later, not for MVP.

**Unifold**: cannot be evaluated or integrated today (docs gated). Park until they grant access.

**Fiat onramp: Privy funding in Expo (`useFundSolanaWallet` from `@privy-io/expo/ui`)**,
which opens MoonPay or Coinbase for card / Apple Pay and delivers USDC on Solana straight
to the embedded wallet. One hook call, a dashboard toggle, sandbox via
`moonpay.useSandbox: true`. No direct MoonPay/Coinbase/Stripe contract is described as a
prerequisite in Privy's docs (whether Privy requires anything beyond the dashboard toggle
for production is UNVERIFIED — check the dashboard Account Funding page).
Direct MoonPay, Coinbase Headless Onramp and Stripe all carry an approval step (see below).

### Exact endpoints of the recommended providers

Relay (base `https://api.relay.link`, header `x-api-key: <key>`):
- `POST /quote/v3` — body includes `useDepositAddress: true`, `refundTo`
- `GET /requests/v3?depositAddress=<addr>` — find fills for an address (key required)
- `GET /intents/status/v3?requestId=<id>` — status of one fill (key optional)
- `POST /transactions/deposit-address/reindex` — nudge detection of a stuck deposit
- `POST /currencies/v2` with `{"depositAddressOnly": true}` — tokens accepted at deposit addresses
- `GET /chains` — chain list with `depositAddressEnabled`

Privy crypto deposits (base `https://api.privy.io`, Basic auth `appId:appSecret`, header `privy-app-id`):
- `POST /v1/deposit_accounts/crypto/quote`
- `POST /v1/wallets/{wallet_id}/deposit_accounts/crypto` (also needs `privy-authorization-signature`)
- `GET /v1/wallets/{wallet_id}/deposit_accounts/crypto/orders/{order_id}`
- `GET /v1/wallets/{wallet_id}/deposit_accounts/crypto/next_order?after=<ISO8601Z>`

Privy fiat (client only): `useFundSolanaWallet()` → `fundWallet({ address, asset: 'USDC', amount, ... })`.

---

## Relay

Docs: https://docs.relay.link (index: https://docs.relay.link/llms.txt)

### Base URL and auth
- Mainnet `https://api.relay.link`, testnet `https://api.testnets.relay.link`.
- `POST /quote/v3` **requires** `x-api-key` (or `authorization` bearer access token). Without it: `401 {"message":"Unauthorized: Check API Key or API session","errorCode":"UNAUTHORIZED_QUOTE"}` (live-confirmed, fixture).
- Key: sign in at https://dashboard.relay.link → Apps → Create an App → copy key. Requires org admin role. No KYB mentioned for a key.
- Legacy `POST /quote` and `POST /quote/v2` still answered **without a key** on 2026-12-07 (that is how the fixtures were captured), but every response carries a `deprecation` object: throttled from **2027-01-09**, retired **2027-02-23**. The docs say v2 needs auth from 2026-10-02; live behaviour differs. Build against v3 only.
- `GET /requests/v3` requires `x-api-key` (live: `400 headers must have required property 'x-api-key'`).
- `GET /intents/status/v3`, `GET /chains`, `POST /currencies/v2` worked without a key.
- Rate limits per App (self-serve): `/quote` 50/min, `/requests` 100/min, `/requests/v3` 200/min, `/transactions/status` 200/min, others 200/min. Elevated limits on request.

### Chain and token ids
- Solana chain id `792703809`. Base `8453`. Tron `728126428`. Bitcoin `8253038`.
- Solana token "addresses" are mints; native SOL is `11111111111111111111111111111111`.
- `recipient` must be a wallet address. A mint is rejected: `400 INVALID_RECIPIENT "... is a token contract and cannot receive funds"` (live).

### 1. Quote + deposit instructions (one call)

Request (as sent for the fixture; on v3 add `x-api-key`):

```http
POST https://api.relay.link/quote/v3
Content-Type: application/json
x-api-key: <RELAY_API_KEY>

{
  "user": "0x000000000000000000000000000000000000dEaD",
  "originChainId": 8453,
  "originCurrency": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "destinationChainId": 792703809,
  "destinationCurrency": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "recipient": "<user's Solana wallet>",
  "amount": "10000000",
  "tradeType": "EXACT_INPUT",
  "useDepositAddress": true,
  "refundTo": "<origin-chain address>"
}
```

Field notes (docs):
- `refundTo` is **required** with `useDepositAddress` (400 if omitted). Setting it to the origin chain's native-currency address means "refund the original sender" (EVM, Bitcoin, Solana, TON; **not Tron**, which needs an explicit address).
- `recoveryAddress` (optional): origin-chain wallet we control that can withdraw funds Relay cannot auto-refund.
- `strict: true` = single-use address; default is `open` (reusable; every deposit fills to the same recipient/currency).
- `tradeType`: `EXACT_INPUT` or `EXACT_OUTPUT` (`EXPECTED_OUTPUT` unsupported with deposit addresses).
- `ttl` (seconds): quote lifetime; unfilled requests are refunded after it expires.
- `appFees: [{recipient, fee}]` (bps), `slippageTolerance` (bps), `subsidizeFees` — optional.
- `user` for a deposit-address quote does not need to be the real sender (a burn address was accepted live).

Response (real, `POST /quote/v2`, trimmed; full file in fixtures):

```json
{
  "requestId": "0x1796583908dc226c55ace2b42f7a23c5910375416530cc45e13aea0dd1080e44",
  "steps": [{
    "id": "deposit",
    "kind": "transaction",
    "items": [{
      "status": "incomplete",
      "data": { "to": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "data": "0xa9059cbb…", "chainId": 8453 },
      "check": { "endpoint": "/intents/status/v3?requestId=0x1796…0e44", "method": "GET" }
    }],
    "depositAddress": "0xa376ee4e91f27a86f738d6eab768d8d5703ef798"
  }],
  "fees": {
    "relayer":        { "amount": "25485", "amountUsd": "0.025480" },
    "relayerGas":     { "amount": "2482",  "amountUsd": "0.002482" },
    "relayerService": { "amount": "23003", "amountUsd": "0.022998" },
    "app":            { "amount": "0" }
  },
  "details": {
    "currencyIn":  { "amount": "10000000" },
    "currencyOut": { "amount": "9974515", "minimumAmount": "9775025" },
    "rate": "0.9974515",
    "timeEstimate": 1,
    "slippageTolerance": { "total": "200" }
  },
  "deprecation": { "sunsetAt": "2027-02-23T00:00:00Z", "successor": "https://api.relay.link/quote/v3" }
}
```

**Shape difference to handle:** in the live v2 response `steps[].depositAddress` is a
**string**; the v3 docs describe an **object** `{ address, type: "open"|"strict", depositor,
depositTxHash, recoveryAddress }` and a regrouped `fees` (`swap`, `execution`, `platform`,
`app`, `sponsored`). The v3 response could not be captured without a key — record a v3
fixture as the first step of the adapter work.

What the app shows the user: the `depositAddress`, the origin chain + token, QR of the
address. `steps[].items[].data` (the plain ERC-20 `transfer` calldata) can be ignored.

### 2. Status polling

Recommended by the docs: treat the **deposit address** as the stable id.

```http
GET https://api.relay.link/requests/v3?depositAddress=0xa376…f798
x-api-key: <RELAY_API_KEY>
```
then, per request found:

```http
GET https://api.relay.link/intents/status/v3?requestId=0x1796…0e44
```

Live response for an unfunded quote (fixture):
```json
{"status":"waiting","quoteCreatedAt":1796583908133,"revertReason":null}
```
Documented success shape:
```json
{"status":"success","inTxHashes":["0xe530…"],"txHashes":["0x9da7…"],"updatedAt":1713290386145,"originChainId":7777777,"destinationChainId":8453}
```

| status | meaning | final |
|---|---|---|
| `waiting` | waiting for origin deposit | no |
| `depositing` | origin deposit confirmed, fill not started | no |
| `pending` | fill in progress | no |
| `submitted` | fill tx submitted on destination | no |
| `success` | filled on destination | **yes** |
| `failure` | fill failed, no refund yet (may retry or refund) | no, unless `refundFailReason` is set |
| `refund` | refunded on origin chain | **yes** |

- Poll until `success` or `refund`. Settled only when `success` **and** `txHashes` contains the destination tx.
- The quote-time `requestId` may stay `waiting` forever because Relay can regenerate the request when the deposit arrives — hence look up by deposit address.
- Stuck deposit: `POST /transactions/deposit-address/reindex` with `chainId`, `depositAddress`, ideally `txHash` (idempotent, rate limited).
- Also available: websocket intent status and webhooks (docs: `references/websockets/intent-status`). Not tested.

### Fees (docs + live)
- Execution cost: **$0.02 flat** + destination gas. Deposit-address flow adds the sweep gas on the origin chain.
- Platform fee: bridge 0.00%, stablecoin swap 0.01%, major swap 0.06%, minor swap 0.15%.
- App fees: optional, ours, in bps.
- Live, 10 USDC Base → Solana USDC: deposit-address quote delivers **9.974515** (total cost ≈ $0.026); wallet-calldata quote delivers 9.976875.
- Live, 10 USDT **Tron** → Solana USDC via deposit address: delivers **8.235063** (relayer gas ≈ $1.73). Tron sweeps are expensive; enforce a per-chain minimum.

### ETA
`details.timeEstimate` = 1 (seconds) in both live quotes, after the origin tx is detected.
Bitcoin: detected in mempool, processed after on-chain confirmation (docs).

### Supported origins (live `GET /chains`, 59 chains)
- EVM (49): ethereum, optimism, bsc, polygon, base, arbitrum, avalanche, linea, zksync, scroll, mantle, unichain, monad, sonic, hyperevm, berachain, world-chain, abstract, ink, zora, and more.
- Non-EVM: solana (svm), bitcoin, tron, ton, xrp, hyperliquid, eclipse, lighter.
- `depositAddressEnabled` is true for all except: atlas, apechain, lighter, eclipse, robinhood-lighter.
- Tokens accepted **at deposit addresses** are a subset (solver currencies): live `POST /currencies/v2 {"depositAddressOnly":true}` returned e.g. ETH/USDC/USDT/WETH/DAI on Ethereum, ETH/USDC/USDT/cbBTC/WETH on Base, BNB/USDC/USDT on BSC, USDC/USDT on Polygon and Arbitrum, BTC on Bitcoin, SOL/USDC/USDT/PYUSD on Solana; Tron: USDT and TRX. Query this endpoint to build the picker; do not hardcode.
- "Any token" in the strict sense applies only to the wallet-signing flow (any Jupiter/DEX-routable token); the address flow is limited to the list above.

### Non-crypto user test
Passes. User picks "network + coin" from our list, sees an address + QR, sends from an
exchange or wallet. Underpaying, overpaying or sending another supported token still fills
(open address, `EXACT_INPUT`).

---

## deBridge (DLN API)

Docs: https://docs.debridge.com (index: https://docs.debridge.com/llms.txt)

### Base URL and auth
- `https://dln.debridge.finance/v1.0` (order creation), `https://dln-api.debridge.finance/api` (tracking; `https://stats-api.dln.trade/api` also answers).
- No auth needed: 50 requests/min unauthenticated, 300/min with a key. "Commercial integrations must authenticate" — key via a Google form (https://forms.gle/doWLQpr8oemphoaf9), passed as `accesstoken` query parameter. Optional `referralCode`.
- Solana chain id `7565164`. Supported chains (live `GET /v1.0/supported-chains-info`, 18): Ethereum, Optimism, BSC, Polygon, Tempo, Robinhood, Arc, Base, Arbitrum, Avalanche, Linea, Solana, Cronos, HyperEVM, Tron, Injective, Monad, MegaETH. No Bitcoin.

### No deposit-address flow
The docs list no deposit-address product; the onboarding page describes DLN + hooks for
"integrations where users are comfortable managing gas and submitting transactions
directly". The user (or an app-held wallet on the source chain) must **sign and send a
transaction** built by `create-tx`, hold the source token, and hold native gas for the
flat fee. A user who only has an exchange account cannot use it.

### 1. Quote / create tx

```http
GET https://dln.debridge.finance/v1.0/dln/order/create-tx
  ?srcChainId=8453
  &srcChainTokenIn=0x833589fcd6edb6e08f4c7c32d4f71b54bda02913
  &srcChainTokenInAmount=10000000
  &dstChainId=7565164
  &dstChainTokenOut=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  &dstChainTokenOutAmount=auto
  &prependOperatingExpenses=true
  &dstChainTokenOutRecipient=<Solana wallet>
  &senderAddress=<EVM sender>
  &srcChainOrderAuthorityAddress=<EVM sender>
  &dstChainOrderAuthorityAddress=<Solana wallet>
```

- Omit the four address params → estimation only (no `tx.data`, no `orderId`).
- `dstChainOrderAuthorityAddress` must be user-controlled (it can cancel; otherwise funds may be stuck).
- **Submit within 30 seconds** of fetching, otherwise refetch.

Response (real, trimmed; fixture has the full `tx.data`):

```json
{
  "estimation": {
    "srcChainTokenIn":  { "symbol": "USDC", "amount": "10548076", "approximateOperatingExpense": "548076" },
    "dstChainTokenOut": { "symbol": "USDC", "amount": "9992004", "recommendedAmount": "9992004" },
    "costsDetails": [
      { "type": "DlnProtocolFee", "payload": { "feeAmount": "4219", "feeBps": "4" } },
      { "type": "TakerMargin", "payload": { "feeAmount": "4217", "feeBps": "4" } },
      { "type": "EstimatedOperatingExpenses", "payload": { "feeAmount": "547636" } }
    ]
  },
  "tx": { "to": "0xeF4fB24aD0916217251F553c0596F8Edc630EB66", "data": "0xb9303701…", "value": "1000000000000000" },
  "order": { "approximateFulfillmentDelay": 1 },
  "orderId": "0x433a3060022ea2321a2fc91c5ff3117becb4329749fbed52af2380d1c6d7946a",
  "fixFee": "1000000000000000"
}
```

ERC-20 origin also needs an `approve` to `tx.to` for `estimation.srcChainTokenIn.amount`
(the estimation-only response exposes `tx.allowanceTarget` / `tx.allowanceValue`).

### 2. Status
- `GET https://dln.debridge.finance/v1.0/dln/order/{orderId}/status` (live: unknown id → `400 {"errorId":"UNKNOWN_ORDER"}`).
- `GET https://dln-api.debridge.finance/api/Transaction/{txHash}/orderIds` → `{"orderIds":["0x…"]}`
- `GET https://dln-api.debridge.finance/api/Orders/{orderId}` → `{"status":"ClaimedUnlock", …}`; `fulfilledDstEventMetadata.transactionHash` is the destination tx.
- States: `Created` → `Fulfilled` (**user has funds**) → `SentUnlock` → `ClaimedUnlock` (final); cancel path `OrderCancelled` → `SentOrderCancel` → `ClaimedOrderCancel` (final, funds back on source).

### Fees (docs + live)
- Flat fee in source native token: 0.001 ETH (Ethereum, Base, Arbitrum, Optimism, Linea), 0.005 BNB, 0.5 MATIC, 0.05 AVAX, 0.015 SOL, 4 TRX. Live: `fixFee` = 1e15 wei on Base.
- 4 bps protocol fee + 4 bps taker margin + operating expenses.
- Live, to receive ≈ 9.992 USDC on Solana the user pays **10.548 USDC + 0.001 ETH** on Base — roughly 8–9% total on a $10 deposit. Poor for small deposits.

### ETA
`order.approximateFulfillmentDelay` = 1 (seconds) live.

### Compliance screening
`create-tx` screens addresses: burn / system addresses returned
`400 COMPLIANCE_ADDRESS_BLOCKED` (fixture). Fresh random addresses passed.

### Non-crypto user test
Fails: requires a connected source-chain wallet, gas token, approval + transaction.

---

## Unifold

- What it is: YC-backed (W26) "universal deposit infrastructure" — per-user deposit addresses, routing, gas sponsorship, exchange connections; lists prediction markets as a target segment. Marketing claims an API + SDKs (blog mentions React, React Native, Swift, Kotlin — UNVERIFIED, no package names found).
- Public API/SDK: **not publicly documented.** `https://docs.unifold.io` returns an "Access Restricted" page asking for an access code. `https://unifold.io/llms.txt` lists products and a contact (`hello@unifold.io`) but no endpoints, keys, fees or token list.
- Access: by request (site says "get started" / waitlist). Timeline and any KYB: UNVERIFIED.
- Solana USDC destination, supported origins, fees, ETA, sandbox: all UNVERIFIED.
- Conclusion: cannot satisfy "read real docs before writing an adapter". Request access in parallel; revisit if granted.

---

## Privy crypto deposit addresses (additional candidate)

Found while reading Privy funding docs; relevant because Privy is already our wallet layer.

- How: create a "deposit account" for a destination wallet → get a reusable deposit address per chain family (EVM / Solana). Privy detects the deposit, swaps/bridges, delivers the target asset. "No KYC on the deposit path", "live for all Privy accounts" (blog).
- Source chains (docs): Tempo, Ethereum, Base, Polygon, Arbitrum, Optimism, BNB Smart Chain, Monad, Solana, Robinhood Chain, Plasma, MegaETH. No Bitcoin; TRX is listed as an asset alias but Tron is not in the chain list (UNVERIFIED).
- Destination USDC on Solana: docs say destination wallets "can be on any chain" and mention Solana ATA creation on Solana routes, but show no Solana-USDC example → **UNVERIFIED**; confirm with the quote call.
- Requirements: app-pays gas sponsorship enabled on every source chain (creation is rejected otherwise); usage billed against prepaid credits (postpaid on Enterprise). Fees/pricing numbers: UNVERIFIED.
- Underlying bridge provider: not named.

```http
POST https://api.privy.io/v1/deposit_accounts/crypto/quote
Authorization: Basic base64(appId:appSecret)
privy-app-id: <appId>

{"source":{"chain":"base","asset":"usdc"},"destination":{"chain":"solana","asset":"usdc"},"input_amount":"10"}
```
→ `{ input_amount, estimated_output_amount, created_at }` (indicative, not locked). The
`solana`/`usdc` destination values above follow the documented alias pattern but are UNVERIFIED.

```http
POST https://api.privy.io/v1/wallets/{wallet_id}/deposit_accounts/crypto
+ privy-authorization-signature: <destination wallet owner signature>

{"type":"inline_route","source":{"mode":"include","values":[{"asset":"usdc","chain":"base"}]},"destination":{"asset":"<asset>","chain":"<chain>"}}
```
→ `{"deposit_accounts":[{"wallet_id":"…","deposit_address":"0x…","source":{…},"destination":{…}}]}`

Status: `GET /v1/wallets/{wallet_id}/deposit_accounts/crypto/orders/{order_id}` and
`…/next_order?after=<ISO8601 Z>`; statuses `pending | succeeded | rejected | failed`;
webhooks `wallet_automation.submitted`, `wallet_action.swap.*`.

SDK: `useHeadlessCryptoDeposit()` in `@privy-io/expo` ≥ 0.75.0 (experimental);
`@privy-io/node` ≥ 0.32.0 (stable; quotes/orders ≥ 0.35.0).

---

## Fiat onramps

| | Opens from React Native how | Keys / accounts | Sandbox | Regions | Gate |
|---|---|---|---|---|---|
| **Privy funding** | `useFundSolanaWallet` from `@privy-io/expo/ui` (needs `<PrivyElements />` mounted). Providers in RN: **MoonPay and Coinbase only** | Existing Privy app id/client id; enable card funding in Dashboard → Account Funding | `moonpay: { useSandbox: true }` | Provider-dependent (see MoonPay/Coinbase rows) | Dashboard toggle. Anything further: UNVERIFIED |
| **MoonPay direct** | `@moonpay/react-native-moonpay-sdk` + `react-native-webview` + own in-app browser (`expo-web-browser`); or URL `https://buy.moonpay.com/?apiKey=pk_…` | Publishable `pk_test_/pk_live_` + secret key on backend for **mandatory URL signing** (required whenever `walletAddress` is passed; IP binding required to go live) | `https://buy-sandbox.moonpay.com`, `pk_test_` keys, test card `4242 4242 4242 4242` 12/2030 123 | Live API: buy allowed in 170 of 214 countries, incl. Vietnam, US (not USVI), UK, DE, SG. `usdc_sol`: min 5, max 30000, **not allowed in Canada** | Live keys require MoonPay onboarding (KYB details UNVERIFIED) |
| **Coinbase Onramp** | Hosted widget: session-token URL opened in an in-app browser (SFSafariViewController / Custom Tabs; **WebView not supported**). Headless: `POST /v2/onramp/orders` → `paymentLink` loaded in a WebView for Apple Pay / Google Pay | CDP API key (JWT) on backend; session token required | Headless: `partnerUserRef` prefixed `sandbox-`, `&useApplePaySandbox=true` | Hosted guest checkout (card/Apple Pay without Coinbase account) was scheduled for **deprecation 2026-06-30**. Headless guest checkout: **US only**, verified US phone, lifetime 15 tx until limits upgrade. Coinbase-account flow: all Coinbase countries except Japan | Headless needs app approval. Debit card fee 2.5% |
| **Stripe crypto onramp** | Hosted (`crypto.link.com`), embedded (web / mobile webview), or Embedded Components mobile SDK (`@stripe/stripe-react-native` private-beta build, Expo plugin `includeOnramp: true`; Privy has a recipe) | Stripe publishable + secret key, backend endpoints for sessions | Sandbox only **after** application approval; no testnets | US (excl. New York) and EU (per Privy docs) | **Onramp application required** (reviewed "within 48 hours"), public preview |

USDC on Solana:
- Privy RN hook: `asset: 'USDC'`, `cluster` default `mainnet-beta` — documented.
- MoonPay: currency code `usdc_sol` — live-confirmed via `GET https://api.moonpay.com/v3/currencies`.
- Stripe: USDC on Solana listed in Privy's onramp overview.
- Coinbase: "all assets/networks available on Coinbase.com"; Solana USDC specifically UNVERIFIED (check Buy Options API).

Privy React Native call (shape from docs; verify exact types against the installed SDK version):

```tsx
import { useFundSolanaWallet } from '@privy-io/expo/ui';

const { fundWallet } = useFundSolanaWallet();
await fundWallet({
  address: solanaWalletAddress,
  asset: 'USDC',
  amount: '25',
  defaultPaymentMethod: 'card',
  card: { preferredProvider: 'moonpay' },
  moonpay: { useSandbox: __DEV__ },
});
```

Apple Pay: available inside MoonPay's and Coinbase's hosted flows (provider-side). Native
Apple Pay sheet inside our own UI is only possible with Coinbase Headless (US only,
approval) or Stripe Embedded Components (approval, private beta SDK).

Fees for MoonPay/Stripe and Privy's own markup: UNVERIFIED (not in the pages read).

---

## Proposed DepositProvider interface

Amounts are integer strings in the token's smallest unit (no floats), per repo rule 5.
The interface models both "send to address" and "open URL" so crypto and fiat providers
share one shape; `pm_amm`/venue naming rules are unaffected.

```ts
export type DepositProviderId = 'relay' | 'privy_crypto' | 'privy_fiat' | 'debridge';

export interface DepositAsset {
  chain: string;          // provider-agnostic slug: 'base', 'tron', 'bitcoin', 'solana'
  token: string;          // contract / mint / native sentinel
  symbol: string;
  decimals: number;
}

export interface DepositQuoteRequest {
  origin: DepositAsset;
  amountIn: string;       // smallest unit of origin token
  recipient: string;      // user's Solana wallet (USDC-Solana destination is fixed)
}

export interface DepositQuote {
  provider: DepositProviderId;
  amountIn: string;
  amountOut: string;        // expected USDC (6 decimals)
  minAmountOut: string;
  feeUsdMicros: string;     // total cost in micro-USD
  etaSeconds: number;
  minAmountIn?: string;
  expiresAt?: number;       // epoch ms; undefined = indicative only
  raw: unknown;
}

export type DepositInstructions =
  | { kind: 'address'; address: string; chain: string; token: string;
      memo?: string;                 // none for Relay/Privy; reserved for memo chains
      reusable: boolean;
      expiresAt?: number }           // Relay open addresses: no documented expiry
  | { kind: 'url'; url: string; expiresAt?: number }           // hosted fiat onramp
  | { kind: 'sdk'; handler: 'privy_fund_solana_wallet'; params: Record<string, unknown> }
  | { kind: 'transaction'; chain: string; tx: unknown; approvals?: unknown[]; expiresAt: number }; // deBridge-style

export interface Deposit {
  id: string;               // our id, persisted before returning (rule 6)
  provider: DepositProviderId;
  providerRef: string;      // Relay: deposit address; Privy: source wallet id; deBridge: orderId
  instructions: DepositInstructions;
  quote?: DepositQuote;
}

export type DepositState =
  | 'awaiting_funds' | 'detected' | 'filling' | 'completed' | 'refunded' | 'failed';

export interface DepositStatus {
  state: DepositState;
  final: boolean;
  amountOut?: string;
  originTxHashes: string[];
  destinationTxHashes: string[];
  failureReason?: string;
  raw: unknown;
}

export interface DepositProvider {
  readonly id: DepositProviderId;
  supportedOrigins(): Promise<DepositAsset[]>;
  quote(req: DepositQuoteRequest): Promise<DepositQuote>;
  createDeposit(req: DepositQuoteRequest & { userId: string; refundTo?: string }): Promise<Deposit>;
  status(deposit: Pick<Deposit, 'provider' | 'providerRef'>): Promise<DepositStatus[]>; // reusable address → many fills
}
```

Relay mapping: `quote` and `createDeposit` are the same `POST /quote/v3` call
(`useDepositAddress: true`); `status` = `GET /requests/v3?depositAddress=` then
`GET /intents/status/v3` per request. State map: `waiting`→`awaiting_funds`,
`depositing`→`detected`, `pending|submitted`→`filling`, `success`→`completed`,
`refund`→`refunded`, `failure`+`refundFailReason`→`failed`.

Balance truth should still come from the Solana side (Helius webhook on the user's USDC
token account); provider status is for the progress UI and support.

---

## Gotchas

1. **Relay v3 needs an API key; unkeyed endpoints die 2027-02-23** (throttled from 2027-01-09). Keep the key server-side (`apps/api`), never in the mobile bundle.
2. **Relay v2 vs v3 response shapes differ** (`depositAddress` string vs object; fee keys). Our fixtures are v2/legacy; capture v3 fixtures once a key exists.
3. **Quote-time `requestId` is not a stable handle** for deposit addresses; track by address.
4. **`failure` is not final** on Relay; only `success` / `refund` (or `failure` with `refundFailReason`).
5. **Refund address for exchange senders**: "refund to sender" would refund the exchange's hot wallet. Use an app-controlled origin-chain address or a `recoveryAddress` — which means holding one EVM/Tron/Bitcoin ops address. Decide the policy before launch (and check it against hard rule 2: refunds must not route user funds to a non-allowlisted address).
6. **Unsupported token or wrong VM sent to a Relay address "may be unrecoverable".** The picker must list only `depositAddressOnly` currencies and state network + coin explicitly. An EVM address works across supported EVM chains for `EXACT_INPUT`, but not for Hyperliquid.
7. **Open addresses accept any amount** → enforce our own minimum. Tron USDT $10 lost ~18% to sweep gas in the live quote.
8. **Relay rejects a mint/program as `recipient`**; pass the wallet address (not the ATA — ATA handling is not documented; UNVERIFIED whether an ATA is accepted).
9. **Deposit-address expiry is not documented** by Relay. Treat open addresses as long-lived but re-quote to display rates; UNVERIFIED whether an old address can be retired.
10. **deBridge**: 30-second validity, flat native fee, `prependOperatingExpenses` raises the input amount (approval must match), compliance screening can 400 on certain addresses.
11. **Privy fiat in RN supports only MoonPay and Coinbase**; Stripe/Meld are web-only in the modal. Coinbase guest checkout is effectively US-only now.
12. **MoonPay direct requires signed URLs** when a wallet address is prefilled, so it needs a backend signer; going through Privy avoids owning that.
13. **Coinbase hosted widget does not work in WebView** (passkeys); use an in-app browser.
14. **UI rule 10**: the deposit screen necessarily shows a network and coin name. Keep it inside the deposit flow's "send crypto" sub-screen, not on the main screens.
15. Docs observed with dates in the future relative to some claims (e.g. Relay "v2 requires auth from 2026-10-02" while v2 still answered unauthenticated). Trust live behaviour and the `deprecation` payload.

---

## Sources

Relay
- https://docs.relay.link/llms.txt
- https://docs.relay.link/features/deposit-addresses.md
- https://docs.relay.link/references/api/get-quote-v3.md
- https://docs.relay.link/references/api/get-intents-status-v3.md
- https://docs.relay.link/references/api/api-keys.md
- https://docs.relay.link/references/api/api_core_concepts/fees.md
- https://docs.relay.link/references/api/api_guides/solana.md
- https://docs.relay.link/references/api/api_guides/migrating-to-quote-v3
- Live: `POST https://api.relay.link/quote`, `/quote/v2`, `/quote/v3`, `GET /intents/status/v3`, `GET /requests/v3`, `GET /chains`, `POST /currencies/v2`

deBridge
- https://docs.debridge.com/llms.txt
- https://docs.debridge.com/dln-details/integration-guidelines/order-creation/creating-order/api-parameters/api-parameters.md
- https://docs.debridge.com/dln-details/integration-guidelines/order-creation/authentication.md
- https://docs.debridge.com/dln-details/overview/fees-supported-chains.md
- https://docs.debridge.com/dln-details/integration-guidelines/order-creation/order-tracking-api/tracking-orders.md
- https://docs.debridge.com/dln-details/integration-guidelines/order-creation/order-tracking-api/order-states.md
- https://docs.debridge.com/home/use-cases/onboarding.md
- Live: `GET https://dln.debridge.finance/v1.0/dln/order/create-tx`, `/v1.0/dln/order/{id}/status`, `/v1.0/supported-chains-info`

Unifold
- https://unifold.io/llms.txt
- https://docs.unifold.io (access restricted)
- https://www.ycombinator.com/launches/PRe-unifold-universal-deposit-infrastructure-for-on-chain-apps
- https://unifold.io/blog/introducing-unifold-universal-deposit-infrastructure

Privy
- https://docs.privy.io/llms.txt
- https://docs.privy.io/wallets/funding/crypto-deposits/overview.md
- https://docs.privy.io/wallets/funding/crypto-deposits/create-deposit-account.md
- https://docs.privy.io/wallets/funding/crypto-deposits/setup.md
- https://docs.privy.io/wallets/funding/crypto-deposits/quotes.md
- https://docs.privy.io/wallets/funding/crypto-deposits/orders.md
- https://docs.privy.io/wallets/funding/consumer-onramp-modal/overview.md
- https://docs.privy.io/wallets/funding/consumer-onramp-modal/setup.md
- https://docs.privy.io/recipes/stripe-embedded-onramp.md
- https://privy.io/blog/introducing-universal-deposit-addresses

MoonPay
- https://dev.moonpay.com/llms.txt
- https://dev.moonpay.com/widget/on-ramp/integration-methods/sdks/react-native.md
- https://dev.moonpay.com/widget/sandbox-testing.md
- https://dev.moonpay.com/widget/on-ramp/customization/url-signing.md
- Live: `GET https://api.moonpay.com/v3/countries`, `GET https://api.moonpay.com/v3/currencies`

Coinbase
- https://docs.cdp.coinbase.com/onramp/headless-onramp/overview.md
- https://docs.cdp.coinbase.com/onramp/additional-resources/faq.md
- https://docs.cdp.coinbase.com/onramp/coinbase-hosted-onramp/generating-onramp-url.md

Stripe
- https://docs.stripe.com/crypto/onramp
