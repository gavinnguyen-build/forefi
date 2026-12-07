# pm-AMM Bet Vault v2: can it refund everyone when no result comes?

Verified 2026-12-07 against:
- [S1] Repo `sparkfun-labs/pm-amm` at `d5b407b6` (main, 2026-10-15): `anchor/programs/pm_amm/src/instructions/bet/*.rs`, `state.rs` (`BetVault`, `BetPosition`, constants, `bet_payout`)
- [S2] `doc/bet-vault-v2.md` (same commit)
- [S3] `doc/api-reference.md` §3 (it sends the reader to [S2] and the SDK `llms.txt` for bet vaults)
- [S4] `https://predict-pm-amm.dev/llms.txt` (fetched 2026-12-07), lines 194–202, 244–250, 270–276
- [S5] `@pm-amm/sdk@0.2.0` in `packages/venues/node_modules`: `src/idl/pm_amm.json`, `dist/index.d.ts` (`CreateBetVaultInput`, `buildInitializeBetVault`…, `send.createBetVault`…), `dist/math.d.ts` (`betOddsBps`, `betEffectiveLpBps`, `betKeptCollateral`, `betPayout`)
- [S6] `MAINNET.md` upgrade log (same commit)
- [S7] Read-only `getProgramAccounts` on public mainnet-beta and devnet RPC, 2026-12-07

Labels: **[CODE]** read in program source; **[DOC]** stated in the docs; **[CHAIN]** measured on chain; **[DERIVED]** my reasoning from the code (checked against chain data where noted).

## Short answer

Bet Vault v2 does **not** give the owner's rule ("every wallet gets its money back, creator pays 10%") for markets that people can trade:
- A void refunds **only the people who committed before launch**, and pays them a pro-rata share of what the vault holds at void time. That equals their stake only if nobody traded after launch. Outside traders who bought YES or NO in the launched pool get **nothing** from a void.
- There is **no on-chain penalty** for anyone. The creator's own commit is refunded like everyone else's.
- It is **binary only**. A multi-outcome bet vault is listed as "deferred".
- Committers **cannot sell or withdraw** between their commit and the payout.

There is one setup that refunds exactly: a bet vault with `lp_bps = 0`. That is a pure pot bet (parimutuel): no pool liquidity, so no outside trading and no moving price. On void it refunds every committer 1:1. It is still binary only and still has no sell.

## 1. Lifecycle

Program flow [CODE `bet/mod.rs`]: `initialize_bet_vault` → `bet_commit`* → `launch_bet_vault` → trading on the launched market → `resolve_bet_vault` → `settle_bet_vault` → `claim_bet` per committer. Fallbacks: `refund_bet` (the vault can never launch) and `void_bet_vault` (no result).

| Phase | Time window | Who | What |
|---|---|---|---|
| Create | t0 | anyone; the signer becomes `authority` and pays rent | `initialize_bet_vault(vault_id, name, commit_duration_secs, market_duration_secs, min_total, lp_bps, resolver, allowlist, void_grace_secs)`. Sets `commit_end_ts = now + commit_duration`, `market_end_ts = commit_end_ts + market_duration`; both are fixed at creation [CODE `initialize_bet_vault.rs`] |
| Commit | `now < commit_end_ts`, not launched | any wallet, or only the up to 8 allowlisted keys | `bet_commit(side, amount)`, with `amount ≥ 1_000_000` raw (1 USDC). A wallet can commit several times and on both sides. Stakes go into the vault's ATA. A per-user `BetPosition` PDA records `yes_amount`/`no_amount` [CODE `bet_commit.rs`]. **No price curve here.** The odds are simply `yes_total / total` |
| Launch | `now ≥ commit_end_ts` and `market_end_ts > now + 300` | **only `authority` or `resolver`**; the signer pays the market rent | Needs `total ≥ min_total`, both sides > 0 and odds in [100, 9900] bps. Creates a normal binary pm-AMM `Market` at price = stake odds, with `market.authority = bet-vault PDA`. Deposits `total × effective_lp_bps` as pool liquidity owned by the vault PDA, where `effective_lp_bps = min(lp_bps, favourite's share)`. The rest stays in the vault as USDC [CODE `launch_bet_vault.rs`, `state.rs::effective_lp_bps`] |
| Trading | launch .. `market_end_ts` | anyone | Ordinary `swap` on the launched market: buy/sell YES/NO at moving prices, 2% fee. **Only outsiders' YES/NO tokens trade.** A committer's `BetPosition` is not a token: it cannot be sold, moved or withdrawn (no such instruction exists) [CODE]. A committer can hedge only by buying the other side in the pool like an outsider |
| Resolve | `now ≥ market.end_ts`, market not resolved | **only `bet_vault.resolver`** | `resolve_bet_vault(side)`. `resolve_market` cannot work, because the authority is a PDA that no key can sign for [CODE `resolve_bet_vault.rs`] |
| Settle | after resolve | anyone (permissionless) | `settle_bet_vault`: collects the vault LP's winning-side claims as USDC and freezes `payout_pool` = the vault's whole USDC balance (kept USDC + creator fees + LP payout) [CODE `settle_bet_vault.rs`] |
| Claim | after settle or void | **the position owner must sign** | `claim_bet`. A winner gets `payout_pool × stake / winning_total`, losers get 0. The last claim also sweeps the rounding dust. Closes `BetPosition` and returns its rent to the owner [CODE `claim_bet.rs`, `state.rs::bet_payout`] |
| Outsiders after resolve | — | holder | Plain `claim_winnings` on the launched market, as in any pool market |

Duration limits [CODE `state.rs`]: commit window 60 s .. 7 days. Market 300 s .. 30 days after the commit window ends. Void grace 300 s .. 30 days (0 means the 7-day default). So **a bet-vault market lasts at most 7 + 30 days**, and the end date is set when the vault is created.

## 2. Void and refund

### `void_bet_vault`: no result was given

- **Permissionless.** Any signer can call it once the vault is launched and not settled, the market is still unresolved, and `now ≥ market.end_ts + void_grace_secs` [CODE `void_bet_vault.rs`].
- It accrues, then turns the vault LP position's claims into USDC as **complete pairs**: `min(yes_owed, no_owed)` from residuals plus the entry-side surplus. The larger side's leftover claim is dropped. It sets `voided = settled = true` and `payout_pool = vault USDC balance` [CODE].
- Each committer then calls **`claim_bet`** (owner signs) and receives `payout_pool × position.total() / vault.total()`: pro-rata to their total stake on both sides [CODE `state.rs::payout_basis`].

**What a committer gets back:**
- **Nobody traded after launch:** the full stake. The two LP claims are equal, so `min` recovers the whole deposit [DOC S2 "refunding both sides in full"]. Devnet confirms it: 13 of 14 voided vaults have `payout_pool / total stake = 1.0000` (to 1 micro) [CHAIN S7].
- **Outsiders traded:** **less than the stake.** Outsiders' YES/NO tokens are backed by the market vault, so the vault LP's claims become unequal, and `min` gives back less than the LP slice. The creator half of the fees adds back only a little. Devnet vault `HLnU6ez5Ltzzm5DQHDn7j88uT5i9P8ofr8dp3ZbuUot2` (`effective_lp_bps = 5000`, voided) holds a refund pool of **3.268197 for 4.0 staked, i.e. 81.7%** [CHAIN S7]. [DERIVED] The worst case is bounded by the kept share: a committer always gets at least `(1 − effective_lp) × stake`, so 50% at the default `lp_bps = 5000`.
- **`lp_bps = 0`:** no liquidity and no outside trading, so the refund is exactly 1:1. Devnet: every voided vault with `effective_lp_bps = 0` has ratio 1.0000 [CHAIN S7].

**Who is not covered:** wallets that bought in the launched pool after launch. "Outside traders holding a single side get nothing from a void… Inherent, and the UI must say so." [DOC S2; CODE comment in `void_bet_vault.rs`]. They can only `redeem_pair` matched YES+NO.
- [CODE] `resolve_bet_vault` does not check `voided`. So the resolver can still resolve the market after a void, and outsiders can then `claim_winnings`. Otherwise their USDC stays in the market vault for good.

### `refund_bet`: the vault never launched

1:1 refund of the position's `yes_amount + no_amount`, owner signs, closes the position. Allowed only after `commit_end_ts`, while not launched, and when the vault can never launch: `total < min_total`, one side empty, odds outside 1–99%, `now + 300 ≥ market_end_ts`, or a refund has already started. The first refund locks launch [CODE `refund_bet.rs`]. If the authority or resolver never launches a healthy vault, refunds open at `market_end_ts − 300`.

### Can Forefi's keeper do the claims for users?

- `void_bet_vault`, `settle_bet_vault`: yes, any key.
- `claim_bet`, `refund_bet`, `bet_commit`: the **position owner must sign**. The constraints are `position.owner == signer` and `user_collateral.owner == signer` [CODE, IDL S5]. The program has no "claim on behalf of".
- So the keeper can auto-claim only through the user's **Privy session signer**. That is the same pattern as `claim_winnings` today (`services/keepers/src/redeem.ts`). The signer guard would need new rules for `bet_commit` (USDC out to the vault ATA) and `claim_bet`/`refund_bet` (USDC in, position closes, rent back).

## 3. Resolution, roles and who pays

- `resolver` is set at creation. Pubkey default means `resolver = authority` [CODE]. **It can be Forefi's key while the creator is `authority` and pays for the vault.** Only the resolver can resolve. Authority **or** resolver can launch.
- Rent, using Solana's formula `(bytes + 128) × 6960` lamports:
  - **Create** (the authority pays): `BetVault` 607 B ≈ 5,115,600, plus the vault ATA ≈ 2,039,280. About **0.0072 SOL**. No instruction closes either account, so this rent is never reclaimed [CODE].
  - **Launch** (the signer pays, authority or resolver): Market, 2 mints, market vault and 2 metadata accounts ≈ 3.7–4.1M (measured in D1), plus `LpPosition` 145 B ≈ 1,900,080. About **0.006 SOL**. If Forefi's keeper launches as resolver, **Forefi pays this**.
  - **Commit** (each committer pays): `BetPosition` 105 B ≈ 1,621,680 (0.0016 SOL). It comes back when `claim_bet`/`refund_bet` closes the position.
- Seed: none separate. **The committers' stakes are the liquidity.** The creator does not seed unless they commit.

## 4. Creator penalty on chain?

**Not possible with this program.** No instruction slashes, redirects or holds back any stake. A void refunds every committer on the same pro-rata basis, the creator included [CODE `payout_basis`]. `authority` gets no special treatment after launch. The 10% penalty has to live **off chain**: a bond taken from the creator's Forefi balance at creation. Moving the creator's funds to a Forefi treasury needs a transfer the creator signed on the device, or a treasury address on the allowlist (CLAUDE.md rule 2). Forefi then keeps the bond on void. This applies equally to pool markets; it is not something bet vaults add.

## 5. Multi-answer

**Binary only.** "Multi-outcome bet vault — same pattern for a group" is item 2 under "Open / deferred" [DOC S2]. `initialize_bet_vault` has no leg count, and launch creates one binary market [CODE].
- The older multi-outcome *commitment* vault (2..8 legs) does something else: committers become LPs, not bettors.
- It also has a known open bug: "`claim_committer_group` still mints leg YES 1:1… a losing leg's USDC has no token to claim it" [DOC S2 item 4].
- And it has no void path: `refund_commit_group` only works before launch.

So multi-answer crew markets would stay on groups, with no refund.

## 6. Fees and minimums

- Commit, launch, settle, void, claim, refund: **no fee** [CODE].
- Swaps on the launched market: 2%, half to the DAO (`4qXy…QEph` since 2026-09-23 [S6]). **The creator half goes into the pot**, because the vault PDA is `market.authority`. It goes to committers, not to the creator or Forefi [DOC S2, CODE `initialize_bet_vault.rs` header]. Today Forefi's authority key receives the creator half (D1). With bet vaults that income moves to bettors.
- Minimums [CODE `state.rs`]:
  - `MIN_COMMIT_USDC = 1_000_000` raw per commit (1 USDC; hard-coded raw, whatever the mint's decimals)
  - `min_total > 0` (chosen per vault)
  - commit window ≥ 60 s; market ≥ 300 s; void grace ≥ 300 s
  - launch odds 1–99%; both sides staked
  - allowlist ≤ 8 keys
  - name 1–64 bytes
- Payout math helpers (float, for display only): `betOddsBps`, `betEffectiveLpBps`, `betKeptCollateral`, `betPayout` [S5].

## 7. Mainnet status

- Deployed on mainnet in the **2026-09-23 upgrade** (slot 449755892, `.so` identical to devnet), together with the `void` fallback. The void commit `8261864` was merged before the deploy record [S6, git log]. The 2026-10-15 upgrade (slot 457158853) only changed `launch_vault_market` authority and kept bet vaults [S6].
- **No one uses it on mainnet** [CHAIN S7]: `getProgramAccounts` with the `BetVault` discriminator `[103,78,21,234,18,250,230,209]` and `dataSize 607` returns **0** accounts. `BetPosition` (105 B) also returns **0**. As a check that the query works, the same RPC returns 40 `Market` accounts (443 B).
- Devnet: 464 bet vaults (221 launched, 165 settled, 14 voided), 295 positions.
- "No UI: the app has no bet-vault page; the flow is SDK-only so far" [DOC S2]. The program is unaudited and has a single-key upgrade authority (D1).
- SDK: `client.send.*` and `client.ix.*` builders exist for all 8 instructions [S5]. `send.*` signs with the client wallet, so Forefi would use the `ix` builders plus the session signer, as it does for swaps.

## 8. What switching crew markets would take

### UX changes against "enter $ → see shares → swipe"

- **No shares and no fixed price.** A commit buys a share of a pot. Its payout depends on how much the *other* side stakes until `commit_end_ts`. The app can show only an estimate ("about $X if YES wins, now"), and it moves.
- **Two phases.** First betting (nothing trades). Then a live market whose price moves, but committers can no longer act.
- **No sell.** A commit is locked until the payout. This breaks the "sell → auto-credit balance" half of CLAUDE.md rule 9 and the core swipe-to-trade loop.
- **It can fail to start.** If one side is empty, or the pot is below `min_total`, the vault never launches and everyone gets a refund. That is likely for small friend markets.
- The 37-day maximum length and a fixed end date set at creation.
- Two refund levels for the same market: committers get pro-rata, people who bought after launch get nothing on void. The rules screen must say this (CLAUDE.md rule 10 keeps it out of the main screens).
- Binary only. Multi-answer markets keep the group design, so "money back if no result" cannot be one promise across all crew markets.

### The "no claim step" rule

It can be kept, at the same level as today. The user never presses claim, because a keeper sends `claim_bet` or `refund_bet` through each user's Privy session signer. `void` and `settle` are permissionless, so the keeper sends them from its own key. This needs a session-signer policy and guard rules for the new instructions. Sell does not exist for committers, so that half of rule 9 is lost.

### Estimated work (one engineer, existing patterns)

| Area | Work | Est. |
|---|---|---|
| `packages/venues/pm_amm` | bet-vault module: decode `BetVault`/`BetPosition`, integer payout estimate (rule 5), the 8 instruction wrappers through `ix.*`, fixtures, `@live` devnet lifecycle test | 3–4 d |
| `services/executor` | new flows: create (creator signs, Forefi = resolver), commit, launch (authority allowlist + keeper pays rent), resolve or void, settle, claim/refund. Authority allowlist in `signer/authority.ts`; user guard rules in `signer/guard.ts`/`fees.ts`; idempotent state rows before every send (rule 6) | 4–5 d |
| `services/keepers` | launcher at `commit_end_ts`; refund sweeper for never-launchable vaults; resolver chooses resolve vs void, with void grace set later than `resultBy` + dispute window + admin time; settle; auto-claim per position | 3–4 d |
| DB / positions / indexer / API | bet-vault tables, per-user stake (no tokens to read), pot odds, pending-payout states | 2–3 d |
| `apps/mobile` | commit screen (pot odds, estimated payout, "locked until result"), betting-closed and launch states, refund/void states, rules text | 3–5 d |
| Off-chain creator bond (10%) | bond hold at create, release or keep on result/void, admin view; needs a signed bond transfer or allowlisted treasury | 2–3 d |
| **Total** | | **~3.5–5 weeks** |

## Recommendation

**Don't switch crew markets to bet vaults.** At most, consider a **hybrid**: a separate, optional binary "pot" mode with `lp_bps = 0`.

Why not switch:
- It does not do what the owner asked for traded markets. Post-launch buyers get nothing on void, and committers lose value when outsiders traded (devnet: 81.7%).
- It has no on-chain creator penalty.
- It is binary only.
- It removes sell and fixed-price shares, which are the core UX.
- No one has used it on mainnet (0 accounts), in an unaudited program.
- It moves the creator fee away from Forefi.

The only exact form of the owner's rule is the hybrid pot mode:
- `lp_bps = 0`, Forefi key as `resolver`, the creator as `authority` paying the vault rent. Void grace is set later than the result deadline + 24h dispute window.
- Users commit, with no trading and no sell, until a fixed close. The keeper launches, then resolves, or lets it void and the keeper calls `void`.
- On void every committer gets exactly 1:1, auto-claimed through the session signer.
- The 10% creator penalty is an off-chain bond that Forefi keeps on void.
- The on-chain void path also protects users if Forefi itself disappears.

Do this only if the owner accepts "Yes/No pot bets, no selling, odds set by the pot" for that mode. Pool and group markets keep the current D1/D2 rules: expiry resolves NO / every answer NO, with no refund. The rules screen says so before anyone trades.
