# Security review — signing path

Date: 2026-12-07. Scope: `services/executor/src/**` (all of it, read from the code, not from its tests) and the
auth / ownership surface of `apps/api`. Out of scope and **not** reviewed in depth: `packages/venues` (adapters),
`services/keepers|indexer|positions`, `apps/mobile`, the on-chain programs themselves.

Threat model: the backend holds a Privy signer (key quorum) that can sign with a user's embedded wallet after a
one-time consent. Anything that makes that signer sign the wrong bytes moves user funds. A venue's or swap
provider's API response is **untrusted input**.

Regression tests: `services/executor/test/security.test.ts` (real `@solana/web3.js` transactions, nothing is ever
sent to a cluster) and `apps/api/tests/test_api.py` / `test_unit.py`.

## Verdict

- Rule 1 (no user key stored, logged, transmitted): holds. Three log-hygiene defects fixed (F9, F10).
- Rule 2 (no backend signature that moves funds to a non-allowlisted address): two layers now sit in front of
  every backend signature, at one choke point (`GuardedSigner`, `signer/types.ts`): the instruction inspection
  (F2–F4) and a pre-sign **simulation guard** (F13) that bounds what the transaction takes from the user's own
  accounts per kind of action. What it cannot prove is listed under "Remaining risks" (R1).
- Limits, idempotency, internal API: sound in design; gaps fixed in F5–F8, F11.

## Findings fixed

Line numbers are post-fix.

| # | Sev | Where | Exploit | Fix |
|---|---|---|---|---|
| F1 | High | `sweep.ts:120-126` | The sweep signs a transaction taken from the swap API's JSON. Both the transaction and the `outAmount` used for the "within 1 %" check came from the same response. A compromised API returns a swap whose output account is the attacker's, with an honest-looking `outAmount`; the backend signer signs it and the user's whole JupUSD balance is gone. | Covered by the simulation guard (F13) with the rule "the user's dollar tokens, in accounts the user owns, may shrink by at most 1 %; nothing else may leave". |
| F2 | Medium | `signer/inspect.ts:169`, `:251-266` | A transaction made only of ComputeBudget (or only base-program) instructions passed inspection. With the user as fee payer, `SetComputeUnitPrice` at an absurd value burns the wallet's SOL as priority fee; the same works when padded onto a real trade. | A transaction must contain at least one venue-program instruction. When the user is the fee payer the priority fee (price × unit limit, 1.4M units assumed when unset) is capped at 0.01 SOL. Unknown / deprecated ComputeBudget instructions are refused. |
| F3 | Medium | `signer/inspect.ts:222` | `AdvanceNonceAccount` was allowed. A durable-nonce transaction never expires, but the state machine treats "blockhash no longer valid + not found" as "can never land" and rebuilds and signs a second transaction (`orders.ts` `rebuild`). Whoever holds the first signed transaction (the venue, for `submitVia: "venue"`) can land it later: the user pays twice. `Allocate` was also allowed: allocating data on the wallet's own system account stops it from ever paying fees or sending SOL again. | Both refused (everything in the System program except Transfer / CreateAccount / CreateAccountWithSeed / TransferWithSeed to an allowed destination is refused). |
| F4 | Medium | `signer/inspect.ts:242-249` | Associated Token program instructions were not inspected at all. A transaction could create token accounts for a stranger with the user as payer (about 0.002 SOL of rent each, reclaimable by the stranger), or use `RecoverNested`. | Create / CreateIdempotent only for the user, or for an account / owner that a venue instruction in the same transaction uses; every other ATA instruction is refused. |
| F5 | Medium | `orders.ts:355-366`, `:452`; `signer/privy.ts:54` | Per-trade and rolling-24h limits were evaluated once, when the order left `ACCEPTED`. Signing happens later (immediately in the happy path, but after any retry, backoff, rebuild or restart otherwise) and only re-checked "is there a grant". A user who lowers their limits, or a grant replaced by a stricter one, was not honoured for orders already in `PLACING`. `PrivySigner.sign` itself did not check the grant; it relied on every caller having called `canSign` first. | `whoSigns` (signer available + limits) now runs again right before every backend signature; `PrivySigner.sign` re-reads the grant (revoked / expired → `SignerUnavailable`, Privy is not called). |
| F6 | Medium | `config.ts:95-102` | The executor decided "production" with `ENV === "production"` (exact, case-sensitive) while the API accepts `production` / `prod` in any case. With `ENV=prod` the API is in production mode and the executor is not: `FOREFI_DEV_SIGNER_KEYPAIR`, if present in the environment, enables the dev keypair signer. | Same spelling rules as the API (`production`, `prod`, any case, or `NODE_ENV=production`). |
| F7 | Low | `config.ts:100` | `INTERNAL_KEY=dev-internal-key` (the value in `.env.example`) was accepted in production. Anyone who can reach `:8790` could create orders for any user within their one-tap limits, redeem, sweep, resolve crew markets. | In production the dev key and any key shorter than 32 characters stop the process at start-up. |
| F8 | Low | `server.ts:132-146`, `orders.ts:177,209`, `withdraw.ts:80`; `apps/api/forefi_api/executor_client.py`, `routers/trading.py:61,74`, `routers/money.py:55` | `/internal/orders/:id/signed`, `GET /internal/orders/:id` and `/internal/withdraw/:id/signed` took no user id; ownership was enforced only in the API (which does check it — no cross-user exploit was found, and a signed transaction must carry the owner's signature over the exact bytes the executor built). One layer only. | The API now sends `userId`; the executor answers 404 when the resource is not that user's. The field is optional so a caller that does not send it behaves as before. |
| F9 | Low | `apps/api/forefi_api/ws.py:212`, `main.py:33-51` | `/v1/ws?token=<Privy access token>`: uvicorn logs the WebSocket path with its query string, so bearer tokens were written to the API logs. | A logging filter on `uvicorn`, `uvicorn.error`, `uvicorn.access` redacts `token=` / `access_token=`. See R6 for what this does not cover. |
| F10 | Low | `signer/dev.ts:50-55`, `server.ts:185`, `signer/privy.ts:62` | (a) A malformed dev keypair file made `JSON.parse` throw a message quoting the start of the file, which `main()` prints. (b) The HTTP layer logged whole error objects; SDK / HTTP errors can carry request headers. (c) Privy's error text went unbounded into `order_events` / `orders.quote`. | (a) parse error swallowed, fixed message; (b) stack / message only; (c) message only, 300 characters. |
| F11 | Low | `db.ts:524` | The hash of a built withdrawal is looked up in `audit_log` by action name only. Every service writes to `audit_log`; a row with action `withdraw_built` from another writer would be accepted as "what the executor built". | Lookup restricted to `actor = 'executor'`. |
| F12 | Low | `signer/inspect.ts:116` | Bytes that decode but do not re-serialize to themselves (trailing data, non-canonical encodings) were inspected as one thing and handed to the signer as another. Not exploitable today because `verifySigned` rejects a signature over a different message, but the signature would already exist. | Refused before signing. |

| F13 | High | `signer/guard.ts`, `signer/types.ts` (`GuardedSigner`), `chain.ts` (`simulate`), `orders.ts` (`spendRule`), `direct.ts`, `redeem.ts`, `crew.ts` | **Venue-built transactions were trusted as built.** Inspection cannot see what an allowlisted venue program does with its accounts. A compromised venue API could return a valid venue instruction that spends the whole balance on a "$5" buy (the per-trade limit compared `orders.usd_micros`, not the transaction), drains dollars during a sell or a claim, or hides an `Approve` / `SetAuthority` in a CPI. | Before any backend signature the exact transaction is simulated (never broadcast; `sigVerify: false`, `replaceRecentBlockhash: true`) and every account of the transaction is compared before / after. Rules, integer units, zero tolerance: **buy / crew create / add liquidity** — the user's dollar tokens (USDC, devnet test USDC, payout tokens; net over all token accounts the user owns) shrink by at most `orders.usd_micros`, no other token shrinks; **sell** — dollars do not shrink, at most `shares_est` of one other token leaves; **redeem** — dollars do not shrink, at most the position's shares of one other token leave; **resolve** — nothing leaves; **sweep** — see F1. Always: no token account of the user changes owner, gains or widens a delegate, changes close authority, or is closed with a balance; a token account that becomes the user's must arrive without delegate / close authority; the wallet stays a plain system account and its SOL drops by at most 5 000 lamports × signatures + 0.01 SOL + rent of accounts the transaction creates (≤ 0.02 SOL each, new plain system accounts excluded). A rule violation **fails the order** (`SpendViolation`) — it is not handed to the device. A simulation that errors or cannot run refuses the backend signature (orders fall back to on-device signing; redeem / sweep / resolve answer `unavailable`). Every refusal is in `audit_log` (`sign_refused`, with the action). |
| F14 | Medium | `signer/types.ts` (`SignerSet.pick` → `GuardedSigner`) | The guard lived inside each `Signer` implementation; a signer that forgot it signed anything (the tests' `MockSigner` did). | `SignerSet` only hands out `GuardedSigner`, which runs inspection + simulation before the inner signer; `orders.ts` and `direct.ts` have no other way to a signer. The Privy and dev signers still run the inspection themselves as a second layer. |
| F15 | Medium | `db.ts` `applyFillToPosition` | Not a signing bug, found while testing: two first fills of the same position, booked concurrently, both started from "no row" (`FOR UPDATE` locks nothing then) and the second upsert overwrote the first — shares the user owns on chain were missing from `positions` (seen as an intermittent failure of the worker-loop test). | Advisory transaction lock per (user, market, outcome). |
| F16 | High | `signer/fees.ts`, `signer/guard.ts`, `signer/inspect.ts` | (a) The buy rule bounded only *how much* left the user, not *where to*: a compromised venue API could route a whole buy's spend (e.g. the JUP6 swap leg's output account) to an attacker's wallet. (b) Zero tolerance had no room for a venue fee legitimately pulled at signing time. (c) Rent was counted at up to 0.02 SOL for *any number* of new accounts, and the priority-fee cap (0.01 SOL) was allowed even when the transaction set none. | **Per-venue, per-kind fee table** (`fees.ts`, integer bps + micros, sources cited): Jupiter buy = accepted amount, no extra (fee is inside the deposit); Jupiter sell = 5 % + 1¢ of the order amount extra (documented fee, ≤ 5.0 % observed); Jupiter claim = 0 (no fee); pm-AMM buy/sell = no extra, creator's fee half (≤ 1 % + 1 micro on buys, 1.1 % + 1¢ on sells) may reach the creator's wallet (since F18: only the market's actual fee recipients); everything else 0. **Unknown recipients**: a token account of an ordinary (on-curve) wallet that is not the user may receive dollars only within that wallet band and never the token leaving the user; an ordinary wallet's SOL account may receive nothing — regardless of size or budget. Program-owned custody (off-curve owners) may receive within the budget. **SOL**: base fee × signatures + the priority fee the transaction actually sets (still capped) + rent of new accounts, each capped at the pre-2026 rent of its size (6 960 lamports/byte), at most `maxNewAccounts` and `maxRentLamports` per venue/kind (Jupiter sizes measured on mainnet). Withdrawals are unchanged: never backend-signed. Tests: `test/fees.test.ts`. |
| F17 | High | `config.ts`, `signer/select.ts`, `signer/privy.ts`, `main.ts` | One-tap with real money was on whenever Privy credentials were configured. | `ONE_TAP_REAL_MONEY` (default off, same spelling rules as the API). Off: the Privy signer is not created, and `PrivySigner` itself refuses (`canSign` false, `sign` throws) unless constructed with `realMoney: true` — every user order goes to `NEEDS_SIGNATURE`. The dev keypair signer (never in production) is unaffected. Stays off until `scripts/smoke` passes. Tests: `test/onetap.test.ts`. |
| F18 | High | `signer/fees.ts`, `signer/guard.ts`, `orders.ts` (`feeRecipients`), `sweep.ts` | F16's wallet band was **not tied to a recipient**. (a) pm-AMM buy / sell allowed ≤ 1 % + 1 micro / 1.1 % + 1¢ of the order to *any* ordinary wallet, so a tampered swap could route the creator's fee half (or that much of the user's money) to an attacker on every one-tap trade. (b) The sweep built its own rule whose wallet band was the whole slippage budget (1 % of the swept balance) — up to that much could land in any third party's wallet. | **Fee bands pay named recipients only.** `SpendRule.feeRecipients` lists the ordinary wallets the `toWallets` band may pay; a dollar to any other ordinary wallet is an unknown recipient and refused whatever the amount (also when the rule lists nobody). pm-AMM trades get `pmAmmFeeRecipients`: the market's stored on-chain authority (`markets.meta.authority` from the indexer's chain read, `pm_amm_markets.authority`), Forefi's market authority (D1) and the protocol DAO `4qXy…8QEph` (`docs/venues/pm_amm.md`; off-curve, so its account is program custody anyway). The sweep now uses `spendRuleFor("jupiter", "sweep")`: no wallet band, no recipients — slippage can only reduce what the user gets back and stay in the route's program-owned accounts. Verified live (2026-12-07): a keyless `/swap/v2/order` JupUSD→USDC build for a public on-curve holder (7 JupUSD, Metis via Manifest, `feeBps` 0, `platformFee` 0), simulated on mainnet and never signed, moves tokens only between the taker's accounts and two off-curve (program-owned) accounts, and passes the new rule. Tests: `test/fees.test.ts` (attacker within the old band refused; DAO / authority accepted; sweep slippage to a third-party wallet refused) and `test/security.test.ts` (pm-AMM order paying the stored authority reconciles, the same fee to an attacker fails the order; sweep case 5). |

## What was checked and found sound

- **No key material**: the executor only ever holds the Privy authorization key and app secret (its own
  credentials), passed to the SDK and never logged; `audit_log` payloads carry reasons, program ids, wallet
  addresses, signatures, amounts. `DevKeypairSigner` is created only when not in production, signs only when the
  user's wallet equals its own public key, and runs the same inspection.
- **Inspection** (`signer/inspect.ts`): address lookup tables are resolved before anything is read and an
  unloadable table refuses; unknown message versions fail to decode and refuse; legacy and v0 both handled; every
  instruction is walked (nothing hides behind an allowed one); SPL `Transfer`, `TransferChecked`, `Approve`,
  `ApproveChecked`, `CloseAccount`, Token-2022 `TransferCheckedWithFee` need an allowed destination;
  `SetAuthority`, multisig, all other Token-2022 extensions, System `Assign` / `*WithSeed` variants refuse; extra
  signers are tolerated but the user's wallet must be a required signer.
- **Withdraw**: no code path gives a withdrawal to a signer; it is only returned as `toSign`; the signed bytes must
  hash to what was built and carry a valid wallet signature; status is compare-and-set before the broadcast.
- **Signed bytes**: `verifySigned` requires the exact message the executor built plus a valid ed25519 signature
  from the wallet, both for device signatures and for what Privy returns.
- **Rolling 24 h race**: orders still in `ACCEPTED` count as one-tap spend, and the check excludes only the order
  itself, so concurrent orders over-count each other (some fall back to the device) rather than under-count.
  Sells, redeems and sweeps are not counted; device-signed orders are not counted. Integer math throughout.
- **Idempotency / resume**: unique `(user_id, idempotency_key)`; every transition is a compare-and-set on state
  written before the side effect; signed bytes are stored before the first broadcast and only the same bytes are
  re-broadcast; a new transaction is built only after the blockhash expired and a second lookup found nothing.
- **Internal API**: `x-internal-key` compared with `timingSafeEqual`; required on every route except health; SQL is
  parameterised everywhere; no outbound request is built from user input (the executor only calls the configured
  RPC and `api.jup.ag`; the API only calls Privy, Relay and Expo push).
- **apps/api**: order and withdrawal routes check the row belongs to the caller; `Bearer dev:` is refused when
  `ENV` is `production` / `prod`; nothing logs a token or a header.

## Remaining risks — not fixed

| # | Sev | What | Why not fixed here |
|---|---|---|---|
| R1 | Medium | **What the simulation guard does not prove.** (a) *Buy*: only the spend is bounded. Where the dollars go and whether shares arrive is not checked (Jupiter fills asynchronously from an escrow), so a compromised venue API can still misdirect up to the order amount — never more — per signed transaction. (b) An order with several transactions gets the full budget for each one. (c) *Sell / redeem*: a position token leaving is allowed up to the order's / position's shares, and "burnt by the venue" cannot be told from "sent elsewhere"; proceeds are not required to arrive (a claim that pays a stranger without touching the user's balances passes). Positions that are venue program accounts, not SPL tokens, are outside the comparison. (d) Simulation is not execution: a program whose behaviour depends on state that changes in between can act differently, and the before / after snapshots are two RPC calls. The RPC provider is trusted. (e) When the simulation is unavailable the order goes to the device, where the user confirms a transaction the guard did not vet. | (a)–(c) need per-venue knowledge (instruction decoding or IDL-pinned accounts in the Privy policy), which lives in `packages/venues`. |
| R2 | Low | A top-level System / SPL transfer is allowed to **any account a venue instruction references** (`inspect.ts:206`). Now bounded by F13 (dollars ≤ order amount, SOL ≤ fee + rent), so it adds nothing beyond R1(a). | Could be dropped per venue once real fixtures for every flow exist. |
| R4 | Low | The executor listens on all interfaces and `/internal/health` is open (lists adapters, signers, env). | Deployment decision (Coolify network); bind to the private network. |
| R5 | Low | `session_grants.signer_id` and limits come from the client (`POST /v1/me/one-tap`); there is no upper bound and no check that the signer is our key quorum. Privy only signs if the user really added our signer, so this cannot grant more than the user did. | Product decision on a maximum. |
| R6 | Low | The access token is still in the WebSocket URL: proxies in front of the API (Cloudflare Tunnel, Coolify) may log it. | Needs a client change (`apps/mobile`, out of scope): send the token in the first message or a subprotocol. |
| R7 | Low | Copy-trade orders are created by the API for followers and signed by the follower's one-tap signer within their limits. By design; noted because it is a backend-initiated spend. | — |

## Not verified

- Anything Privy's server does: that a removed signer stops signing immediately, that the policy below is
  evaluated as written, behaviour on v0 transactions with lookup tables, error shapes.
- `RpcChain.simulate` against a real cluster (`getMultipleAccountsInfo` + `simulateTransaction` with
  `sigVerify: false`, `replaceRecentBlockhash: true`, `accounts` = every account of the transaction). Tests use a
  fake chain whose "programs" do what the test scripts. If the real call misbehaves, backend signing stops and
  orders fall back to the device (fail closed).
- **Whether real venue transactions fit the rules.** The per-venue bands in `signer/fees.ts` come from the venue
  docs and measured mainnet transactions. One real Jupiter **buy** build (2026-12-07, JUP6 swap + CreateOrder2) was
  run through the guard against mainnet (smoke 1 `--dry-run`) and passes; sells, claims and pm-AMM mainnet swaps
  have not been simulated yet. If a real transaction pays an ordinary wallet (e.g. a swap fee to an on-curve fee
  account), creates more accounts than the table allows, or a sell / claim moves outcome tokens from two mints, the
  order **fails** instead of being signed. `scripts/smoke` runs one real buy, sell and claim per venue before
  one-tap is turned on; adjust the table entry for that venue if needed.
- Real venue responses. If a venue's real transaction uses a durable nonce, a priority fee above 0.01 SOL, creates
  token accounts for an owner that no venue instruction references, or carries an unknown ComputeBudget
  instruction, it is now refused by the backend signer and the order falls back to on-device signing. Only one
  Jupiter buy transaction has been decoded so far (`docs/venues/jupiter.md`); sell, claim, World and pm-AMM
  mainnet transactions have not.
- The swap API's real `/order` transaction shape: one keyless JupUSD→USDC build (no co-signer, taker pays the fee,
  ComputeBudget + JUP6 only, classic SPL accounts) was simulated on mainnet on 2026-12-07 and passes (F18). Other
  routes (another AMM, a route with a platform fee, the swap API with a key) have not been simulated; one that
  pays an ordinary wallet is refused and the sweep retries later.
- pm-AMM fee recipients on chain: the guard trusts the stored authority (`markets.meta.authority` written by the
  indexer from the market account). A market whose stored authority is missing or stale gets only Forefi's
  authority and the DAO as recipients, so its trades fail closed (refused) rather than paying a stranger.
- No DFlow adapter exists in `packages/venues`; nothing about it was reviewed.

## Recommended Privy policy for the signer

Program allowlist = union of the adapters' `programIds` plus the sweep's swap program, **minus** System, SPL Token
and Token-2022. Those three are left out on purpose: the policy is default-deny, so any top-level System or SPL
instruction (transfer, approve, close, set-authority) makes Privy refuse and the order falls back to the device.
The explicit DENY rule keeps that true if someone later widens the allowlist.

| Program | From |
|---|---|
| `ComputeBudget111111111111111111111111111111` | all adapters |
| `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` | all adapters |
| `3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp` | jupiter (prediction program) |
| `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` | jupiter (USDC → JupUSD leg) and the sweep |
| `DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH` | world (router) |
| `prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM` | world |
| `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` | pm_amm |

```json
{
  "version": "1.0",
  "name": "forefi-trading-signer",
  "chain_type": "solana",
  "rules": [
    {
      "name": "Venue programs only",
      "method": "signTransaction",
      "conditions": [
        {
          "field_source": "solana_program_instruction",
          "field": "programId",
          "operator": "in",
          "value": [
            "ComputeBudget111111111111111111111111111111",
            "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
            "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp",
            "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH",
            "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM",
            "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
          ]
        }
      ],
      "action": "ALLOW"
    },
    {
      "name": "Never a top-level System or SPL instruction (transfers, approvals, closes)",
      "method": "signTransaction",
      "conditions": [
        {
          "field_source": "solana_program_instruction",
          "field": "programId",
          "operator": "in",
          "value": [
            "11111111111111111111111111111111",
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
          ]
        }
      ],
      "action": "DENY"
    },
    {
      "name": "Signer expires",
      "method": "*",
      "conditions": [
        { "field_source": "system", "field": "current_unix_timestamp", "operator": "gte", "value": "<UNIX_EXPIRY>" }
      ],
      "action": "DENY"
    },
    {
      "name": "Never export the key",
      "method": "exportPrivateKey",
      "conditions": [],
      "action": "DENY"
    }
  ]
}
```

`signAndSendTransaction` and `signMessage` have no rule on purpose: a method without a rule is denied, and the
executor only calls `signTransaction`. Pass the policy id in `addSigners({ signers: [{ signerId, policyIds }] })` —
an empty `policyIds` means no policy at all.

Known gaps of this policy:

1. **Top-level only** (UNVERIFIED whether CPIs are evaluated; assume not). It does not restrict where an allowed
   program sends funds — the same gap as R1. Closing it needs `solana_instruction_data` rules with each venue's
   Anchor IDL pinning the user's own accounts as source / destination; Jupiter's and World's IDLs have not been
   obtained, and the 32 KB per-IDL limit may not fit pm-AMM's.
2. **No daily or rolling caps, no USD caps** on Solana; they exist only in the executor (`limits.ts`).
3. **No lookup-table resolution**: a rule that must read an address stored in a table rejects the transaction.
   The rules above only read `programId`. UNVERIFIED: whether a program id can come from a table at all, and if so
   whether Privy then rejects (fine) or cannot evaluate (also a rejection).
4. The ATA program is allowlisted by program id only, so "pay rent for someone else's token account" is stopped by
   the executor (F4), not by Privy.
5. ComputeBudget is allowlisted without a fee cap; the cap is the executor's (F2).
6. If a venue's real transaction has a top-level System or SPL instruction (wrapping SOL, funding an escrow), this
   policy rejects it and that venue only works with on-device signing until a pinned rule is added.
7. One policy per signer and one expiry for everyone: `<UNIX_EXPIRY>` cannot follow each user's
   `session_grants.expires_at`. Per-user expiry and revocation are the executor's check (F5) plus the user
   removing the signer on the device.
8. UNVERIFIED: how a `*` DENY combines with method-specific ALLOW rules (`docs/venues/privy.md`). Test on devnet
   before relying on the expiry rule.

## Verification

```
pnpm --filter @forefi/executor typecheck && pnpm --filter @forefi/executor test
cd apps/api && uv run pytest -q && uv run ruff check . && uv run mypy .
```

Two notes from running them repeatedly:

- `apps/api` — the suite hung (100 % CPU) in two of about fourteen runs, in the test fixture's call to
  `Notifier.drain()` (`apps/api/forefi_api/services/notifier.py:64-70`): `asyncio.gather()` over tasks that have
  already finished returns without yielding, so the loop never let the tasks' done-callbacks empty the set. Not a
  security defect and outside the review's scope, but it made "all green" unreliable, so the loop now yields
  once per pass. This is the only change in `apps/api` that is not an ownership / auth fix.
- `services/executor` — one run out of 33 failed while several other suites were creating and dropping databases
  on the same Postgres; its output was not captured. It was most likely F15 (the worker-loop test), which
  reproduced later and is fixed; 12 consecutive runs are green since.
