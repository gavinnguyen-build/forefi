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
1. **Creator fees go to Forefi's wallet.** The program pays the creator half of the 2% swap fee to `market.authority`'s USDC account inside each swap. We count the exact amount per market (`pm_amm_markets.creator_fees_micros`, read from chain by the keeper) and show it as the creator's earnings. A **pass-through payout to creators is not built yet.**
2. **Rent is paid by the authority.** `initialize_*` makes the authority pay rent: about **0.0145 SOL per market** (market 2,900,680 + 2 mints × 1,066,800 + vault 1,488,440 + 2 metadata ≈ 3.7–4.1M lamports, measured with `getMinimumBalanceForRentExemption` on mainnet) and about **0.0092 SOL per group** account (1,188 bytes). The authority wallet must be funded with SOL. Rent is not reclaimed today.
3. **Cancel is not a refund.** A group cancel resolves every answer NO: holders of NO get paid, holders of YES do not. A Yes/No "cancel" is `resolve(no)`. The rules shown to users say this before they trade.
4. **An LP can gain on default-NO.** When a market expires, the creator's LP position is settled like anyone else's. A creator who never proposes an answer can, in some states, benefit from the default NO. The rules make this visible, and the admin can resolve early from a dispute.
5. **Older markets** (created before this change, with the creator as authority) keep the creator-signed resolve path. The keeper never tries to expire them (`authority` null or equal to the creator's wallet).

**Unaudited program.** pm-AMM (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) has no public audit and a single-key upgrade authority. Mainnet use is limited to **small amounts**: the seed script defaults to 5 USDC per featured market (`SEED_USDC_MICROS`).

---

## D2 — How crew markets settle (2026-12-07)

The resolver keeper (`services/keepers/src/resolver.ts`, pure decision in `decideCrew`) handles three cases:
- **`price_feed`** (resolution_mode `oracle`): when trading stops, the keeper reads the **Pyth** price for the declared symbol at the market's close time (`/v2/updates/price/{t}`). The price must be within 60 s of that time. It compares `price × 10^expo` with the declared level **in integers**. Strictly above (or below, for `<`) is YES; equal is NO. The evidence (feed id, price, expo, conf, publish time) is saved in `pm_amm_markets.settle_detail`. See `docs/venues/pyth.md`.
- **`source`**: the creator proposes an answer, then a **24h dispute window** runs. With no open dispute after the deadline, the keeper resolves. An open dispute goes to an admin (`apps/admin`). An upheld dispute rewrites the proposal and the keeper picks it up. A disputed market never expires while the dispute is open.
- **Expiry**: with no proposal and nothing settled by `resultBy` (or close, if `resultBy` is missing) + `CREW_RESULT_GRACE_HOURS` (default 24), the keeper **cancels**: a group becomes every answer NO, a Yes/No becomes NO. One executor call per group. `settle_kind` is `cancelled` (group) or `expired` (Yes/No).

Kalshi data is never used to settle anything.

Every settle goes through the executor (`POST /internal/crew/markets/:id/resolve` with `outcome: yes|no|cancel`). The executor signs with the authority after the allowlist check, appends the signature to `pm_amm_markets.settle_sigs` and writes an audit row **before** sending, and returns the last signature if the market is already resolved, so retries are idempotent.

---

## D3 — Featured markets (2026-12-07)

The questions and rules are ours (`services/keepers/src/featured.ts`): crypto prices settled by Pyth, plus the Fed's December decision (federalreserve.gov) and the Premier League leader on New Year's Day (premierleague.com). `pnpm seed:featured --dry-run` prints the plan, reads mainnet and simulates. Sending on mainnet needs `--yes-mainnet`. The on-chain ids come from each market's key (sha256 → u48), so a re-run finds the existing PDAs and never creates a market twice. DB rows (`featured_key`) are written before every send.

---

## D4 — Crew = Forefi markets only (2026-12-07)

The pm-AMM program is open: anyone can create markets on it. The indexer keeps a pm_amm event only if its authority is one of Forefi's (`PM_AMM_AUTHORITY_PUBKEY`, `PM_AMM_FOREFI_AUTHORITIES`) or it is already registered here (`events.creator_user_id` or a `pm_amm_markets` row). The API only shows pm_amm events that are registered. Migration `0004_forefi_crew.sql` removed the stranger devnet events that were already indexed (8,099 on the dev DB) unless someone holds a position or order on them.
