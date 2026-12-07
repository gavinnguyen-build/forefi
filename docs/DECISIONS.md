# Decisions

Short records of choices that the code depends on. Newest last. Each one says what we picked, why, and what it costs.

---

## D1 — Who holds `market.authority` on pm-AMM crew markets (2026-12-07)

**Picked:** Forefi's own key (`PM_AMM_RESOLVER_KEY`, held only by the executor) is the on-chain `authority` of every crew market made through the app and of every featured market. The user (or the seed wallet) stays the **creator**: it pays the seed (`deposit_liquidity`), owns the LP position and pays the network fee. Both sign the create transaction: the user on the device or through the Privy session signer, then the executor co-signs as authority.

**Market type:**
- **Multiple choice** uses a **group market** (`initialize_group_market` + legs + `attach_leg_to_group`). The group has a real cancel: `cancel_group_market` (authority only, after `end_ts`) resolves every leg NO. `resolve_group_leg` then cascades to each leg and needs no signer.
- **Yes/No** uses a **standalone market**. The program has no cancel for it, so the market rules say plainly that an expired market resolves **NO**, and the keeper's "cancel" sends `resolve_market(no)`.
- **Bet vault: rejected.** It holds user stakes in a separate vault with its own claim and refund flow, which means another account model, another adapter path and another claim step for the user (against CLAUDE.md #9). It also does not use the pm-AMM pool that powers the "enter $ → see shares" flow. Groups give us the cancel path we need with the same pool math.

**Verified in the IDL (`@pm-amm/sdk@0.2.0`, `idl/pm_amm.json`):**
| Instruction | Signers | Note |
|---|---|---|
| `initialize_market` | `authority` (also pays rent) | |
| `initialize_group_market` | `authority` (pays rent) | |
| `attach_leg_to_group` | `authority` | must equal the group's authority |
| `deposit_liquidity` | `signer` | any wallet; becomes the LP owner |
| `resolve_market` | `authority` | standalone only |
| `resolve_group` / `cancel_group_market` | `authority` | `cancel` only after `end_ts` |
| `resolve_group_leg` | none | permissionless cascade |

So the authority can be a different key from the wallet that funds the seed, which means **the keeper can resolve and cancel every market while the user pays the seed.** No open question remains on this point.

**Why:**
- Settlement must not depend on the creator coming back. With the creator as authority, a creator who vanishes freezes every trader's money, and a creator can resolve however they like on chain no matter what the app's dispute window says.
- Disputes become real: the 24h window and the admin's ruling are enforced because only Forefi's key can sign `resolve`.
- One key, one place: the key is loaded only in `services/executor/src/main.ts`, removed from `process.env` right after loading, and never logged (only the public key appears, in `/health` as `pmAmmAuthority`). Every signature goes through `checkAuthorityTx` (`services/executor/src/signer/authority.ts`). It is an allowlist, separate from the user-signing guard: only pm-AMM create/settle instructions, ComputeBudget and ATA-create are allowed, no lookup tables, the authority may appear only in the authority slot, and the authority never pays the fee for a create.

**Costs / trade-offs (owner to confirm):**
1. **Creator fees go to Forefi's wallet.** The program pays the creator half of the 2% swap fee to `market.authority`'s USDC account inside each swap. We count the exact amount per market (`pm_amm_markets.creator_fees_micros`, read from chain by the keeper) and show it as the creator's earnings. Creators withdraw them on request: see D5.
2. **Rent is paid by the authority.** `initialize_*` makes the authority pay rent: about **0.0145 SOL per market** (market 2,900,680 + 2 mints × 1,066,800 + vault 1,488,440 + 2 metadata ≈ 3.7–4.1M lamports, measured with `getMinimumBalanceForRentExemption` on mainnet) and about **0.0092 SOL per group** account (1,188 bytes). The authority wallet must be funded with SOL. Rent is not reclaimed today.
3. **Cancel is not a refund.** A group cancel resolves every answer NO: holders of NO get paid, holders of YES do not. A Yes/No "cancel" is `resolve(no)`. The rules shown to users say this before they trade.
4. **An LP can gain on default-NO.** When a market expires, the creator's LP position is settled like anyone else's. A creator who never proposes an answer can, in some states, benefit from the default NO. The rules make this visible, and the admin can resolve early from a dispute.
5. **Older markets** (created before this change, with the creator as authority) keep the creator-signed resolve path. The keeper never tries to expire them (`authority` null or equal to the creator's wallet).

**Unaudited program.** pm-AMM (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) has no public audit and a single-key upgrade authority. Mainnet use is limited to **small amounts**: the seed script defaults to 5 USDC per featured market (`SEED_USDC_MICROS`).

---

## D2 — How crew markets settle (2026-12-07)

The resolver keeper (`services/keepers/src/resolver.ts`, pure decision in `decideCrew`) handles three cases:
- **`price_feed`** (resolution_mode `oracle`): when trading stops, the keeper reads the **Pyth** price for the declared symbol at the market's close time (`/v2/updates/price/{t}`). The price must be within 60 s of that time. It compares `price × 10^expo` with the declared level **in integers**. Strictly above (or below, for `<`) is YES; equal is NO. The evidence (feed id, price, expo, conf, publish time) is saved in `pm_amm_markets.settle_detail`. See `docs/venues/pyth.md`.
- **`source`** (legacy only since D6 — no new ones can be created): the creator proposes an answer, then a **24h dispute window** runs. With no open dispute after the deadline, the keeper resolves. An open dispute goes to an admin (`apps/admin`). An upheld dispute rewrites the proposal and the keeper picks it up. A disputed market never expires while the dispute is open.
- **Expiry**: with no proposal and nothing settled by `resultBy` (or close, if `resultBy` is missing) + `CREW_RESULT_GRACE_HOURS` (default 24), the keeper **cancels**: a group becomes every answer NO, a Yes/No becomes NO. One executor call per group. `settle_kind` is `cancelled` (group) or `expired` (Yes/No).

Kalshi data is never used to settle anything.

Every settle goes through the executor (`POST /internal/crew/markets/:id/resolve` with `outcome: yes|no|cancel`). The executor signs with the authority after the allowlist check, appends the signature to `pm_amm_markets.settle_sigs` and writes an audit row **before** sending, and returns the last signature if the market is already resolved, so retries are idempotent.

---

## D3 — Featured markets (2026-12-07)

The questions and rules are ours (`services/keepers/src/featured.ts`): crypto prices settled by Pyth, plus (since D6) "Will the Fed cut on December 9?" (FRED `DFEDTARU`), Arsenal v Real Madrid (API-Sports, opened only after the fixture id is checked with `SPORTS_API_KEY`) and rain in Ho Chi Minh City on New Year's Eve (Open-Meteo). The earlier federalreserve.gov / premierleague.com "source" markets were dropped before seeding. `pnpm seed:featured --dry-run` prints the plan, reads mainnet and simulates. Sending on mainnet needs `--yes-mainnet`. The on-chain ids come from each market's key (sha256 → u48), so a re-run finds the existing PDAs and never creates a market twice. DB rows (`featured_key`) are written before every send.

---

## D4 — Crew = Forefi markets only (2026-12-07)

The pm-AMM program is open: anyone can create markets on it. The indexer keeps a pm_amm event only if its authority is one of Forefi's (`PM_AMM_AUTHORITY_PUBKEY`, `PM_AMM_FOREFI_AUTHORITIES`) or it is already registered here (`events.creator_user_id` or a `pm_amm_markets` row). The API only shows pm_amm events that are registered. Migration `0004_forefi_crew.sql` removed the stranger devnet events that were already indexed (8,099 on the dev DB) unless someone holds a position or order on them.

---

## D5 — Creator fees are held by Forefi and paid out on request (2026-12-07)

**Picked (owner decision):** the creator half of the swap fee stays in Forefi's authority wallet (D1). The app keeps a ledger of what each creator earned; when the creator taps **"Withdraw earnings"** (My profile → My markets), Forefi sends that USDC from its own wallet into the creator's Forefi wallet, i.e. their balance. This is Forefi's money moving out, so no user signature is involved.

**Ledger** (`infra/supabase/migrations/0005_creator_payouts.sql`):
- `creator_payouts` (id, user_id, amount_micros, state `requested|sending|sent|failed`, idempotency_key unique per user, signature, signed_tx, error, timestamps).
- View `creator_ledger`: **earned** = sum of `creator_fees_micros` on the creator's markets **whose on-chain authority is not the creator's own wallet** (on older markets the fees already went to the creator, and a null authority is treated the same way); **paid** = sum of payouts that did not fail. Available = earned − paid, in integer micros. A failed payout gives the amount back.

**Flow:**
1. `POST /v1/me/creator-earnings/withdraw {idempotencyKey}` (apps/api): takes a per-user advisory lock, returns the existing payout for that key if there is one, otherwise refuses under $1 (`invalid`, "Nothing to withdraw yet") and books the **full available amount** as a `requested` row. Double taps can't over-withdraw. `Profile.creatorAvailable` (own profile only) shows the amount.
2. The API then calls the executor's `POST /internal/creator-payouts/:id/send`. If the executor can't be reached, the row stays booked and the executor's worker picks up `requested` rows older than 15 s.
3. Executor (`services/executor/src/creator-payouts.ts`): under a row lock, re-checks the ledger (earned ≥ paid, this row included), reads the recipient **only** from `wallets`, builds ATA-create-idempotent + one `transferChecked` from the authority's USDC account, signs with the authority's narrow **`creator_payout`** allowlist (`checkCreatorPayoutTx` in `signer/authority.ts`: authority = fee payer and only signer, ComputeBudget, one ATA create for that recipient, exactly one transferChecked of exactly the ledger amount, USDC mint, source = authority's ATA, destination = recipient's ATA, nothing else). It stores the signature and signed bytes (`sending`) **before** broadcasting. On restart, a `sending` row is looked up on chain. If the chain hasn't seen it and the blockhash is still valid, the **same bytes** are rebroadcast (same signature, so it can land at most once). Once the blockhash has expired and the transaction was never seen, the row becomes `failed`.

**Safety switch:** `CREATOR_PAYOUTS` (executor). When it is empty, payouts are on only when `PM_AMM_CLUSTER=mainnet`. Creator fees earned on devnet are test money and must never be paid out in real USDC. When payouts are off, or the authority key is missing, a request fails cleanly (nothing is sent and the amount stays available).

**Costs:** the authority wallet must hold enough USDC to cover the fees it has received (it does, unless that USDC is moved elsewhere) and SOL for network fees plus about 0.002 SOL rent for each creator token account it creates. If the wallet is short, the broadcast is rejected and the payout is marked `failed`, and the creator can try again later.

---

## D6 — Crew markets are settled from data only (2026-12-07)

**Picked:** a crew market can be opened only when Forefi can settle it automatically from machine-readable data. The "public link + creator proposes + 24h dispute" kind can no longer be created (the contract `CreateMarketReq.settledBy` has no `source` variant; old rows keep working). Sources:

| Kind | Source | What is checked | Notes |
|---|---|---|---|
| `price_feed` | Pyth Hermes | aggregate price at `at` (= trading stops), integer compare | curated feeds: crypto, US stocks, metals, FX (`apps/api/forefi_api/services/crew_data/prices.py`); stocks/FX/metals must be read inside Pyth's trading `schedule` |
| `weather` | Open-Meteo historical API, `models=ecmwf_ifs` | daily max °C / daily precipitation mm / "rain" = ≥ 0.1 mm, for the place's local day | read from 3 local days after the day; fixed-offset zone when DST differs (Open-Meteo ignores DST). `docs/venues/weather.md` |
| `econ` | FRED | `DFEDTARU` on D+1 after an FOMC day; `UNRATE` first release; CPI YoY from `CPIAUCNS`, half up to 1 decimal | periods are a fixed list; trading stops before the value can exist. `docs/venues/fred.md` |
| `sports` | API-Sports (football, basketball, american-football) | final status + score by fixture id; football = 90 min + stoppage (AET/PEN = draw); NBA/NFL include OT | postponed / cancelled / abandoned / awarded / moved kick-off → NO (group: every answer NO). `docs/venues/sports.md` |

How it fits together:
- **One rule, generated:** `POST /v1/crew/data/preview` turns a data choice into the rule text (`yesIf`), answers, category, times and a suggested question (`crew_data/spec.py`). `/crew/check` and `/crew/markets` re-derive all of it from `settledBy`, so what the client sends for those fields is ignored; the creator may reword only the question.
- **Times:** trading always stops before the value can be known (price: at the read minute; weather: when the local day starts; Fed: 00:00 New York on the decision day; monthly series: when the month ends; sports: kick-off).
- **Keeper:** `resolveDataDue` (`services/keepers/src/resolver.ts`) with pure deciders per kind in `services/keepers/src/data/` (unit tests in `test/data.test.ts`). Equal to the threshold is always NO. Values are compared as exact decimal strings (JSON numbers keep their source text). Evidence (raw value, source URL without key, fetched-at, status) goes to `pm_amm_markets.settle_detail`.
- **No data:** the existing expiry still applies: nothing by `resultBy` + `CREW_RESULT_GRACE_HOURS` → Yes/No NO, group every answer NO. The generated rules say this sentence with the exact deadline.
- **Creators can't resolve or dispute data markets:** `canResolve` is false for `resolution_mode = 'oracle'`, the propose endpoint refuses them, so the Resolve / Dispute entry points never show for new markets (the screens stay for legacy ones).

**Bet vault: rejected** (again). Its void refunds only pre-launch committers pro-rata, has no creator penalty, is binary only and committers can't sell — see `docs/venues/pm_amm_bet_vault.md`. Data settlement removes the need for a refund path: every market has a deterministic answer or a stated default.

**Open items for the owner:**
1. **FRED terms:** the API terms forbid use "in connection with … gambling". Legal review needed before production; fallback is reading BLS / federalreserve.gov directly (same market spec).
2. **Open-Meteo:** the free API is non-commercial; production needs a paid key (historical API = Professional plan or higher) and the "Weather data by Open-Meteo.com" attribution (it is in every weather rule).
3. **API-Sports:** pick the plans (football + basketball + american-football; the free plan has no current season), confirm one key works on all three hosts, read their commercial terms. LaLiga/Serie A/Bundesliga league ids (140/135/78) and the NBA season format are UNVERIFIED until a keyed call.
4. Keys to create: `FRED_API_KEY`, `SPORTS_API_KEY`, `OPEN_METEO_API_KEY` (and the existing `PYTH_API_KEY`).
