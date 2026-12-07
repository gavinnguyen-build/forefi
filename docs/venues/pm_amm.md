# pm_amm — PREDICT pm-AMM (Solana) — verified venue notes

Venue id in this repo: `pm_amm` (never abbreviate to `predict`).
Verified 2026-12-07 against the live docs, the GitHub repo at commit `d5b407b6` (2026-10-15), the npm tarball `@pm-amm/sdk@0.2.0`, and public RPC reads on devnet and mainnet-beta.
Anything not confirmed from a real source is marked **UNVERIFIED**.

## Forefi target (2026-12-07): mainnet, Forefi authority

- **Cluster: mainnet-beta** (`PM_AMM_CLUSTER=mainnet`, collateral Circle USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, RPC `SOLANA_RPC_URL`). Devnet is still selectable with `PM_AMM_CLUSTER=devnet` (`SOLANA_DEVNET_RPC_URL`, mock USDC).
- **The program is unaudited** and has a single-key upgrade authority. Use small amounts only.
- **Authority model (docs/DECISIONS.md D1):** `market.authority` = Forefi's key (`PM_AMM_RESOLVER_KEY`, executor only). The user or seed wallet funds the seed and owns the LP. The "creator resolves manually" note below describes the program; in Forefi the keeper settles (D2), and cancel works through groups.
- Crew shows Forefi markets only (D4).

## Summary

- One Anchor program, 34 instructions, same program id on devnet and mainnet-beta. Implements the Paradigm pm-AMM (Moallemi & Robinson 2024) with `L_eff = L_0 * sqrt(T - t)`.
- TypeScript SDK `@pm-amm/sdk@0.2.0` is published on npm. It is built on **`@solana/web3.js` v1 + `@anchor-lang/core` v1 + `@solana/spl-token` 0.4** (not `@solana/kit`).
- Market creation is **permissionless**. Resolution is **manual, by `market.authority` (the creator)**; there is no oracle, no dispute window, no timelock.
- YES/NO are **classic SPL Token** mints (not Token-2022), one pair per market, PDA-derived, with the same decimals as the collateral (6 for USDC).
- Fee: 2% on the USDC leg of USDC<->YES/NO swaps, 50% protocol DAO / 50% market creator, YES<->NO free. SPEC claim confirmed.
- There **is** a claim step after resolution (`claim_winnings`), and it must be signed by the token holder. See "Resolve & redeem flow" for what this means for CLAUDE.md rule 9.
- The program is unaudited, single-key upgrade authority, live on mainnet with real USDC. The hackathon kit targets **devnet**.

## Program & mints

| | Devnet | Mainnet-beta |
|---|---|---|
| Program id | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Executable on chain (RPC `getAccountInfo`, 2026-12-07) | yes | yes |
| ProgramData account | `4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF` | `4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF` |
| Upgrade authority (read from chain) | `ETGKSFc7KMu32foPegEGiqFiDX3B2bPXhiFhvm8K7R6Y` | `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7` |
| Collateral used by the reference app | mock USDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (6 dp) | Circle USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (6 dp) |
| Market accounts of current layout (`dataSize: 443`, counted 2026-12-07) | 10,793 | 19 |

- Protocol DAO (fee receiver, compiled into the program): `4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph`.
- Metaplex Token Metadata program: `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` (YES/NO mints get metadata, symbol `YES` / `NO`).
- **Collateral is per market and can be ANY SPL mint.** `initialize_market` accepts any `collateral_mint`; the YES/NO mints copy its decimals. The adapter must filter on `market.collateralMint == USDC` and must not assume 6 decimals for foreign markets.

### Devnet faucet (test USDC)

```
POST https://pm-amm-devnet.vercel.app/api/faucet   {"wallet":"<base58 pubkey>"}
 -> 200 {"ok":true,"signature","amount":1000,"sol":number}
 -> 400 bad wallet | 429 {"error"} + Retry-After | 503 mainnet/unconfigured
```

- 1,000 mUSDC per claim, 1 claim per wallet per hour, creates the token account. During events it also drips devnet SOL.
- `role: "player"` in the body gives 1,000 mUSDC + 0.02 SOL (burner wallet kit); the faucet allows CORS.
- `pnpm devnet:fund` claims for both dev wallets (dev user + authority) in one run, one call each (`--dry-run` makes no call; `--wait` asks once more after Retry-After, max 5 h). The faucet also has a **daily cap** (429 "hit its daily cap", seen 2026-12-07).

### Devnet TEST collateral (when the faucet is dry)

`initialize_market` accepts any SPL mint, so Forefi can run crew markets on its own test mint. One switch: `PM_AMM_DEVNET_COLLATERAL_MINT=<mint>` in `.env` (unset = mUSDC, the default). `pnpm devnet:test-mint [--dollars=N]` creates a 6-dp mint whose mint authority is the devnet authority keypair (first run, writes the variable) and mints N test dollars to the dev user.
- Honoured only when `PM_AMM_CLUSTER=devnet`: the adapter ignores it on mainnet; the executor counts it as the user's dollars only on devnet outside production and **refuses to start** with it set in production; the script refuses unless devnet and non-production.
- Test mint used on 2026-12-07: `7XtT1AzQCUsAQLftxHWBTSv3ePZHUSrGRbvK1q9D64QK`. Markets made on it are not visible in PREDICT's reference app (it filters on mUSDC). Remove the variable and re-run `pnpm devnet:fund` when the faucet reopens. **Switched back to mUSDC on 2026-12-08** (variable removed; both dev wallets funded with 1,000 mUSDC).
- Every process reads the variable at start (adapter in executor, keepers, positions, indexer; API too): after changing it, restart the whole stack (`pnpm demo:run --replace`), never one service.
- The executor records the collateral in `markets.meta.collateralMint` when it opens a crew market (the indexer also writes it). The API hides crew markets whose recorded collateral is not the current one (`markets.collateral_market_sql` / `collateral_event_sql`): portfolio, activity, made-by-me, feed, event pages, and creator earnings. They stay in the DB.
- Devnet SOL otherwise: `solana airdrop 1 <pubkey> --url devnet` or https://faucet.solana.com (rate-limited per IP).
- Reference app (devnet): https://pm-amm-devnet.vercel.app, market page `/market/<marketId>` (numeric id, not the PDA).

## SDK install & setup

```
pnpm add @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token
```

- npm: `@pm-amm/sdk` versions `0.1.0` (2026-06-02) and `0.2.0` (2026-09-24, latest). MIT. No runtime deps.
- Peer deps (exact, from the published package.json): `@anchor-lang/core ^1.0.1`, `@solana/spl-token ^0.4.14`, `@solana/web3.js ^1.98.4`.
- `0.1.0` is stale: it points at the old protocol DAO and its swaps fail since the 2026-09-23 program upgrade. Use `0.2.0` (tarball verified to contain the new DAO key and all 34 instructions in the bundled IDL).
- Entry points: `@pm-amm/sdk` (client), `@pm-amm/sdk/math` (pure float64 math, no chain deps), `@pm-amm/sdk/idl/pm_amm.json`.
- `BN` comes from `@anchor-lang/core`.
- Node ESM caveat: `@anchor-lang/core` is CJS; importing the SDK's ESM build under raw Node fails on the named `BN` import. Use `require()` / the CJS build, or a bundler.
- Keep a single copy of `@solana/web3.js` (two copies break `PublicKey instanceof`). Browser/React Native needs a `Buffer` polyfill.

```ts
import { PmAmmClient } from "@pm-amm/sdk";

PmAmmClient.readOnly(connection, programId, collateralMint, opts?)   // reads, PDAs, ix.* builders
PmAmmClient.fromProvider(provider, programId, collateralMint, opts?) // adds send.* and flows.*
```

Signing client in Node (copied from the docs):

```js
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const provider = new AnchorProvider(connection, new Wallet(keypair), { commitment: "confirmed" });
const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
```

Three layers:

| Layer | Needs provider | Amount units | Compute budget + ATAs |
|---|---|---|---|
| `client.ix.*` | no | always RAW base units (`BN \| number \| bigint`) | NOT added; caller composes them |
| `client.send.*` | yes | HUMAN units, except `send.swap` and `send.redeemPair` which are RAW | auto |
| `client.flows.*` | yes | human | auto, multi-transaction |

For Forefi (backend signs through a Privy session signer, not an `AnchorProvider` wallet): build with `client.ix.*` from a read-only client and compose the transaction ourselves. UNVERIFIED whether a Privy signer can be wrapped as an Anchor `Wallet` to use `send.*`; nothing in the pm-AMM docs covers it.

## Instructions table

Types: `Side = "yes" | "no"`, `SwapDirection = "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes"`.

### PDAs (seeds verified in `packages/sdk/src/pda.ts` and the Rust account structs)

| Account | Seeds (program = pm-AMM unless noted) | SDK helper |
|---|---|---|
| Market | `["market", u64 LE marketId]` | `client.marketPda(id)` / `deriveMarketPda(programId, id)` |
| YES mint | `["yes_mint", market]` | `client.yesMint(market)` |
| NO mint | `["no_mint", market]` | `client.noMint(market)` |
| Market collateral vault (token account) | `["vault", market]` | `client.marketVault(market)` |
| LP position | `["lp", market, owner]` | `client.lpPosition(market, owner)` |
| Group market | `["group", u64 LE groupId]` | `client.groupPda(id)` |
| Commitment vault | `["vault", u64 LE vaultId]` | `client.vaultPda(id)` |
| Bet vault | `["bet_vault", u64 LE vaultId]` | `client.betVaultPda(id)` |
| Token metadata | `["metadata", metaplexProgram, mint]` under Metaplex | `client.metadataPda(mint)` |

User token accounts are plain ATAs under the classic Token program.

### Binary market

| Purpose | On-chain ix | `ix.*` builder (raw units) | `send.*` helper | Who may call / rules |
|---|---|---|---|---|
| Create market | `initialize_market(market_id u64, end_ts i64, name String, initial_price_bps u16)` | `ix.initializeMarket({ authority, marketId, endTs, name, initialPriceBps, collateralMint? })` | `send.createMarket({ name, durationSecs, initialPriceBps?, depositUsdc?, collateralMint? })` -> `{ marketId, marketPda, signature }` | Anyone. Signer becomes `market.authority`. `send.createMarket` picks a random u48 id and, if `depositUsdc > 0`, adds the first deposit in the same tx. |
| Add liquidity | `deposit_liquidity(amount u64)` | `ix.depositLiquidity({ signer, market, amount, collateralMint? })` | `send.depositLiquidity(market, amountUsdc)` | Anyone, before `end_ts`, not resolved. Min 1,000 raw units. First deposit sets `L_0` at `initial_price_bps`. |
| Remove liquidity | `withdraw_liquidity(shares_to_burn u128)` | `ix.withdrawLiquidity({ signer, market, sharesToBurn, collateralMint? })` | `send.withdrawLiquidity(market, sharesToBurn)` | LP only. Shares are Q64.64. Rejected once the market is resolved. Pays out YES + NO tokens (accounts in the struct are YES/NO ATAs, no collateral account). |
| Buy / sell / YES<->NO | `swap(direction, amount_in u64, min_output u64)` | `ix.swap({ signer, market, direction, amountIn, minOutput, creatorAuthority?, collateralMint? })` | `send.swap(market, direction, amountInMicro, minOutputMicro)` | Anyone while `now < end_ts`, not resolved, `l_zero > 0`. One instruction covers all 6 directions. |
| Accrue | `accrue()` | `ix.accrue({ market })` | `send.accrue(market)` | Permissionless, only account is the market. Every swap/deposit/withdraw already accrues first. |
| LP residuals | `claim_lp_residuals()` | `ix.claimLpResiduals({ signer, market })` | `send.claimLpResiduals(market)` | LP only. Mints accrued YES/NO to the LP. |
| Redeem a pair | `redeem_pair(amount u64)` | `ix.redeemPair({ signer, market, amount, collateralMint? })` | `send.redeemPair(market, amountMicro)` | Anyone, any time (before or after resolution). Burns `amount` YES + `amount` NO, pays `amount` collateral. No fee. |
| Resolve | `resolve_market(winning_side Side)` | `ix.resolveMarket({ signer, market, side })` | `send.resolveMarket(market, side)` | `market.authority` only, `now >= end_ts`, not already resolved, not a group leg. |
| Claim after resolution | `claim_winnings(_amount u64)` | `ix.claimWinnings({ signer, market, amount?, collateralMint? })` | `send.claimWinnings(market)` | The holder. `amount` is ignored on chain; settles the whole position. |
| L_0 suggestion | `suggest_l_zero(budget_usdc, sigma_bps)` | `ix.suggestLZero({ market, budgetUsdc, sigmaBps })` | none | View only, emits an event. |

Units: USDC amounts are 6-dp raw integers; YES/NO amounts are raw integers with the collateral's decimals (1 winning token = 1 collateral unit); `initialPriceBps` is bps of YES price, range 100..9900, `0` means 50/50; `durationSecs` / `endTs` are unix seconds; LP shares are Q64.64 `u128`.

`swap` accounts (order from the Rust struct): `signer`, `market`, `collateral_mint`, `yes_mint`, `no_mint`, `vault`, `user_collateral`, `user_yes`, `user_no`, `dao_usdc`, `creator_usdc` (optional), `token_program`.

- `user_yes` AND `user_no` must both exist for every direction, else `AccountNotInitialized (3012)`.
- `dao_usdc` = ATA of `PROTOCOL_DAO` for the market's collateral (owner is off-curve, use `allowOwnerOffCurve`).
- `creator_usdc` = ATA of `market.authority` for the collateral. Pass `null` only when the signer IS the creator; any other signer omitting it fails with `Unauthorized`.
- With `ix.swap`, omit `creatorAuthority` and the builder does an extra RPC fetch of the market; pass it to skip that.

### Multi-outcome ("group") — exists

A group is N independent binary markets ("legs", 2..32) tied to a `GroupMarket` account. Each leg is seeded at `10_000 / N` bps. Sum of probabilities = 1 is enforced only at seed and at resolution; between trades it is left to arbitrage.

| Purpose | Builder | Rules |
|---|---|---|
| Create group | `ix.initializeGroupMarket({ authority, groupId, endTs, name, legCount })` | `legCount` 2..32 |
| Attach a leg | `ix.attachLegToGroup({ authority, group, market, legIndex })` | Same authority for group and leg; leg `end_ts` must equal group `end_ts`; write-once, a market can never be detached |
| Resolve group | `ix.resolveGroup({ authority, group, winningLeg })` | Group authority, after `end_ts`, all legs attached |
| Cascade to a leg | `ix.resolveGroupLeg({ group, market, legIndex })` | Permissionless, once per leg |
| Cancel | `ix.cancelGroupMarket({ authority, group })` | Group authority, after expiry; all legs resolve NO |

Orchestrations: `flows.createGroup({ name, legNames, durationSecs, budgetPerLegUsdc }, onProgress?)` -> `{ groupId, groupPda, legMarketIds }`, `flows.resolveGroup({ group, legMarkets, winningLeg, onProgress? })`, `flows.findClaimableLegs(legMarkets, owner?)`, `flows.claimAllGroupWinnings({ legMarkets, onProgress? })`.

Trading a leg is an ordinary `swap` on that leg's market. `resolve_market` is rejected on an attached leg (`LegMustCascadeResolve`).

### Other primitives (not needed for a trading adapter)

Commitment vaults (`initializeVault`, `vaultCommit`, `launchVaultMarket`, `claimCommitter`, `refundCommit`), multi-outcome vaults (2..8 legs), and Bet Vault v2 (`createBetVault`, `betCommit`, `launchBetVault`, `resolveBetVault`, `settleBetVault`, `voidBetVault`, `claimBet`, `refundBet`). Signatures are in `llms.txt`. Markets launched from a vault have `market.authority = vault.authority` (commitment vault, since the 2026-10-15 upgrade) or the bet-vault PDA (bet vault; only `resolveBetVault` by the vault's `resolver` can resolve it).

## Quote math

Curve (from the helper file and `pm_math.rs`), with `u = (y - x) / L_eff`, `x` = YES reserve, `y` = NO reserve:

```
x = L_eff * (u*Phi(u) + phi(u) - u)
y = L_eff * (u*Phi(u) + phi(u))
YES price P = Phi((y - x) / L_eff)
L_eff = L_0 * sqrt(max(end_ts - now, 1))        // L_0 = market.lZero (Q64.64)
```

Note the docs write `L_eff = L0*sqrt(T-t)`, i.e. proportional to sqrt of time REMAINING in seconds, not `sqrt(1 - t/T)`.

**Stored reserves are stale.** `reserveYes` / `reserveNo` are as of `lastAccrualTs`, and every swap accrues first. They must be rescaled to `now` before quoting, otherwise the quote over-promises (docs: +15–80% on a market idle for a day) and the swap fails with `SlippageExceeded (6007)`:

```ts
const lZero = i80f48ToNumber(m.lZero), endTs = m.endTs.toNumber();
const lEff  = lZero * Math.sqrt(Math.max(endTs - nowSecs, 1));
const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
const x = i80f48ToNumber(m.reserveYes) * (lEff / lLast), y = i80f48ToNumber(m.reserveNo) * (lEff / lLast);
const price = priceFromReserves(x, y, lEff);
```

Helpers and where they live:

| Helper | Location | Notes |
|---|---|---|
| `i80f48ToNumber`, `priceFromReserves`, `phi`, `capitalPhi`, `phiInv`, `poolValue` | `@pm-amm/sdk/math` | float64 |
| `estimateSwapOutput(reserveYes, reserveNo, lEff, amountIn, side)` -> `{ output, priceAfter, priceImpact }` | `@pm-amm/sdk/math` | **Buys only, fee-unaware, does not rescale reserves** |
| `marketState(m, now?)`, `quoteSwap(m, direction, amountInRaw, now?)` -> `{ out, fee, avgPrice }`, `minOutput(quote, slippageBps = 100)`, `fetchMarkets(client, pdas)` | **NOT in the npm package.** Standalone file to copy: https://predict-pm-amm.dev/helpers/pm-amm-helpers.ts | All 6 directions, 2% fee included; docs claim it matches `simulateTransaction` to <0.01% |

The helper file is served only from the docs site. The path the docs link to in the repo (`examples/helpers/pm-amm-helpers.ts`) returns 404 at `main`.

Quote algorithm for the adapter (mirrors `swap.rs` exactly, integer fee):

- Buy (USDC in): `feeIn = floor(amountIn * 200 / 10_000)`; `net = amountIn - feeIn`; shares out = `floor(net + (x - xFromY(y + net)))` for YES, `floor(net + (y - yFromX(x + net)))` for NO.
- Sell (USDC out): `gross = floor(curve output)`; YES: `y - L*base(clamp((y - x - dIn)/L))`, NO: `x - L*(base(z) - z)` with `z = clamp((y - x + dIn)/L)`, clamp to ±5.9, `base(u) = u*Phi(u) + phi(u)`; `feeOut = floor(gross * 200 / 10_000)`; user receives `gross - feeOut`.
- YES<->NO: no fee; `yesToNo = y - yFromX(x + dIn)`, `noToYes = x - xFromY(y + dIn)`.
- On chain, `min_output` is compared against the amount the user receives net of the fee.

All off-chain math in the SDK and the helper is float64 (display/estimation). Per CLAUDE.md rule 5, treat the quote as an estimate and carry only the integer `amountIn` / `minOutput` as money; the authoritative number is the on-chain result (or `simulateTransaction`).

## Market enumeration & positions

- **No indexer or REST API for markets is documented.** Enumeration is `getProgramAccounts`: `client.fetchAllMarkets(443)` (an Anchor `.all()` with a `dataSize: 443` filter; 443 = current `Market` account size, which skips old-layout accounts). Returns `{ publicKey, account }[]`.
- Fetch one: `client.fetchMarket(pda)` -> `MarketAccount | null`. Fetch many in one RPC call: `client.program.account.market.fetchMultiple(pdas)` (what the helper's `fetchMarkets` does).
- Also: `fetchAllGroups`, `fetchGroup`, `fetchLpPosition(market, owner)`, `fetchAllVaults`, `fetchAllBetVaults`.
- The reference app has `/api/price-history` and `/api/price-snap` routes in its source; their contract is UNVERIFIED and they are not documented as a public API.
- Devnet holds thousands of test and expired markets; filter on `endTs`, `resolved`, `lZero > 0` and `collateralMint`.

`Market` account layout (443 bytes, after the 8-byte discriminator, in order): `authority` Pubkey, `market_id` u64, `collateral_mint`, `yes_mint`, `no_mint`, `vault` Pubkeys, `start_ts` i64, `end_ts` i64, `l_zero` u128 (Q64.64), `reserve_yes` u128, `reserve_no` u128, `last_accrual_ts` i64, `cum_yes_per_share` u128, `cum_no_per_share` u128, `total_yes_distributed` u64, `total_no_distributed` u64, `total_lp_shares` u128, `resolved` bool, `winning_side` u8 (0 unresolved, 1 YES, 2 NO), `bump` u8, `name` [u8; 64] zero-padded UTF-8, `initial_price_bps` u16, `group` Pubkey (default = standalone), `unclaimed_excess_yes` u64, `unclaimed_excess_no` u64, 14 bytes padding.

There is no description, category, image or resolution-rule field on chain; only the 64-byte name.

Wallet positions:

- YES and NO are classic SPL tokens. Position = balance of the user's ATA for `client.yesMint(market)` / `client.noMint(market)`. Read in bulk with `getMultipleParsedAccounts`, or list all the wallet's token accounts and match mints against known markets.
- There is no per-user position account and no entry-price record on chain; cost basis must be tracked by us.
- `claim_winnings` closes the YES/NO ATAs when they reach zero (rent goes back to the signer).
- LP positions are a separate `LpPosition` account (`owner, market, shares, collateralDeposited, yesPerShareCheckpoint, noPerShareCheckpoint, bump`).
- Public devnet RPC is rate-limited (429): batch reads, poll at >= 15 s.

## Fees

Confirmed in `swap.rs` (`SWAP_FEE_BPS = 200`) and the SDK constants:

- 2% on the USDC leg: taken off the input on a buy, off the curve output on a sell. YES<->NO swaps are free. `redeem_pair` and `claim_winnings` are free.
- Split: `dao_cut = total_fee / 2` (integer division), `creator_cut = total_fee - dao_cut` (creator gets the odd unit).
- **There is no "collect fees" instruction.** The creator's half is transferred to the creator's collateral ATA inside every swap. If the swapper is the creator, they simply keep that half.
- The fee does not go to LPs.
- The swapper pays rent for the DAO ATA and the creator ATA if they do not exist yet (`send.swap` adds the idempotent create instructions; with `ix.swap` we must add them).
- A buy of N USDC trades about `0.98 * N` on the curve.

## Resolve & redeem flow

1. Trading stops at `end_ts`: `swap` fails with `MarketExpired`, `deposit_liquidity` too. Between `end_ts` and resolution a holder cannot sell; only `redeem_pair` still works.
2. `market.authority` calls `resolve_market(side)` once `now >= end_ts`. Who that is: the creator for `send.createMarket`; the vault authority for vault-launched markets; group legs resolve via `resolve_group` (group authority) + permissionless `resolve_group_leg`; bet-vault markets via `resolveBetVault` (the vault's `resolver`).
3. Each holder calls `claim_winnings`. It burns the signer's whole YES and NO balance, pays 1 collateral unit per winning token, and closes the emptied ATAs. It reverts with `InsufficientBalance` if both balances are zero, and with `InsufficientVault` if the vault cannot pay in full. Both YES and NO ATAs must exist when calling it through `ix.*`.
4. There is no deadline on claiming and no way to un-resolve or dispute.

`claim_winnings` requires the **holder's signature** (the holder is the burn authority). There is no permissionless "claim on behalf of". For Forefi's "no claim step" rule, a keeper has to submit the claim through the user's session signer; this is our design consequence, not something the venue provides.

Snippets copied from the docs / SDK:

```ts
// create + seed (human units)
await client.send.createMarket({ name: "Will X ship?", durationSecs: 86_400, initialPriceBps: 5000, depositUsdc: 100 });

// buy YES with 10 USDC (RAW units), minOut computed off-chain
await client.send.swap(market, "usdcToYes", 10_000_000, minOutMicro);

// sell: same call, other direction; amountIn is RAW YES tokens
await client.send.swap(market, "yesToUsdc", amountInRaw, minOutMicro);

// resolve (authority only, after endTs)
await client.send.resolveMarket(market, "yes");   // or "no"

// settle a resolved position / redeem a YES+NO pair
await client.send.claimWinnings(market);
await client.send.redeemPair(market, amountMicro);
```

Composing from raw builders (no auto compute budget, no auto ATAs):

```ts
import { ComputeBudgetProgram, Transaction } from "@solana/web3.js";
const ix = await client.ix.swap({ signer, market, direction: "usdcToYes", amountIn: 10_000_000, minOutput: minOut });
const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix);
await provider.sendAndConfirm(tx, []);
```

## Who can create markets, limits

- Permissionless: `initialize_market` only requires a signer, who pays rent and becomes the authority. Docs quote about 0.04–0.05 SOL per market.
- Duration: `end_ts > now + 300 s` and `end_ts <= now + 50 years`.
- Name: 1..64 bytes.
- `initial_price_bps`: 0 or 100..9900.
- Minimum seed: there is no minimum to create a market, but it is untradeable until the first deposit (`l_zero > 0`). Minimum deposit is 1,000 raw units (0.001 USDC).
- Vault commit window >= 60 s, min commit 1 USDC, group legs 2..32, vault-group legs 2..8.

## Hackathon bounty requirements

From https://predict-pm-amm.dev/hackathon.md (identical in substance to `HACKATHON.md` in the repo):

- **Cluster: devnet.** "Everything here targets Solana devnet". The kit warns that the same program id runs on mainnet with real USDC and tells builders to pass the devnet mUSDC mint and a devnet RPC.
- **What to ship:** "a working app anyone can open and use (a deployed URL on devnet, ideally with burner wallets so the jury can trade in one tap), plus its repo. A demo video is a bonus, not a substitute."
- **Judging:** "at the jury's discretion. What they look for: a real, usable application and an interesting use case for prediction markets."
- Jury members will not install a wallet; the burner wallet kit (https://predict-pm-amm.dev/burner/) is the suggested way to let them trade.
- Markets should be created from the builder's own wallet, not from users' burner wallets.
- Contact: Telegram `mathis_btc`, or GitHub issues on the repo.
- **Deadline: UNVERIFIED** (not stated in hackathon.md, llms.txt or the repo).
- **Prize amounts / bounty tracks: UNVERIFIED** (not stated).
- **"Traction": UNVERIFIED.** The word does not appear in hackathon.md or the repo docs. No volume, user-count or mainnet requirement is stated. If the SPEC relies on a traction criterion, it comes from a source I was not given.

## Gotchas

- **Unaudited, trust-based.** `MAINNET.md` lists accepted risks: centralized resolution (the resolver picks the winner, no oracle/timelock/dispute), single-key upgrade authority that "can replace the program and drain every vault", no third-party audit, no bug bounty.
- The program was upgraded twice on mainnet in autumn 2026 (2026-09-23 and 2026-10-15). The first changed the compiled-in DAO address and broke older clients. Pin the SDK version and expect breaking upgrades.
- No on-chain IDL on mainnet (deferred); use the IDL bundled in the SDK.
- Any market creator can resolve their own market dishonestly. Markets are unvetted user content: CLAUDE.md rule 7 (no grouping without verified resolution rules) applies fully, and there is no rule text on chain to verify against.
- Collateral can be any SPL mint: filter markets by `collateralMint`.
- Compute units: SDK uses `CU.HEAVY = 1_400_000` for create, swap, deposit, withdraw, claimWinnings, claimLpResiduals and `CU.DEFAULT = 400_000` for resolve, accrue, redeemPair. The SDK notes that 400k can fail with "Program failed to complete" on the residual path.
- `ix.*` adds no compute budget and creates no ATAs. A swap needs up to 5 ATAs to exist: user collateral, user YES, user NO, DAO collateral, creator collateral.
- Units trap: `send.swap` and `send.redeemPair` take raw units; every other `send.*` takes human units.
- `estimateSwapOutput` is buys-only, fee-unaware and uses stale reserves. The quickstart example itself quotes this way; use the helper file's `quoteSwap` logic instead.
- Positions are locked between `end_ts` and resolution (no sell).
- `withdraw_liquidity` is rejected after resolution.
- Solvency guard: every swap checks `vault >= max(YES supply + reserve + unclaimed excess, NO ...)` and can revert with `InsufficientVault`.
- Sell-side `z` is clamped to ±5.9 on chain; extreme prices saturate.
- Market ids from `send.createMarket` are random u48; the reference app URL uses the numeric id, not the PDA.
- `send.*` computes `endTs` from the local clock (`Date.now()`), so clock skew matters near the 300 s minimum.
- Error codes seen in the docs: `SlippageExceeded (6007)`, Anchor `AccountNotInitialized (3012)`. `mapAnchorError(err)` and `PM_AMM_ERRORS` are exported for decoding.
- Mainnet activity is small: 19 market accounts of the current layout on 2026-12-07.

## Sources

- https://predict-pm-amm.dev/llms.txt
- https://predict-pm-amm.dev/hackathon.md
- https://predict-pm-amm.dev/helpers/pm-amm-helpers.ts
- https://predict-pm-amm.dev/quickstart/index.cjs (same as `examples/quickstart-devnet/index.cjs`)
- https://github.com/sparkfun-labs/pm-amm at commit `d5b407b6dbb83272e7dcd5b767270d5fd64786f1`:
  - `packages/sdk/package.json`, `src/pda.ts`, `src/constants.ts`, `src/ix/market.ts`, `src/send.ts`, `src/client.ts`, `src/math.ts`
  - `anchor/programs/pm_amm/src/state.rs`, `errors.rs`, `instructions/{initialize_market,swap,deposit_liquidity,withdraw_liquidity,accrue,resolve_market,claim_winnings,redeem_pair}.rs`, `instructions/group/*.rs`
  - `MAINNET.md`, `DEVNET.md`, `SECURITY.md`, `README.md` (Known Limitations), `HACKATHON.md`
  - Not read in full: `doc/api-reference.md`, `doc/bet-vault-v2.md`, vault and bet-vault instruction sources
- npm registry: `npm view @pm-amm/sdk` and the tarball https://registry.npmjs.org/@pm-amm/sdk/-/sdk-0.2.0.tgz
- Public RPC reads (`getAccountInfo`, `getProgramAccounts` with `dataSize: 443`) on `api.devnet.solana.com` and `api.mainnet-beta.solana.com`, 2026-12-07
