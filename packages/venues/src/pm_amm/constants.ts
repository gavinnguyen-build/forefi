/** pm_amm = PREDICT pm-AMM on Solana. Facts verified in docs/venues/pm_amm.md. */
export type PmAmmCluster = "devnet" | "mainnet";

export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const PROTOCOL_DAO = "4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

export const USDC_MINT: Record<PmAmmCluster, string> = {
  devnet: "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
  mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
};
export const DEFAULT_RPC: Record<PmAmmCluster, string> = {
  devnet: "https://api.devnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};
export const DEVNET_FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

/** Account sizes of the current layouts (older layouts are skipped by size). */
export const MARKET_ACCOUNT_SIZE = 443;
export const GROUP_ACCOUNT_SIZE = 1188;
export const MARKET_COLLATERAL_OFFSET = 48;
export const MAX_GROUP_LEGS = 32;

/** The SDK's budgets: create / swap / deposit / claim are heavy, the rest default. */
export const CU_HEAVY = 1_400_000;
export const CU_DEFAULT = 400_000;

/** Program limits (initialize_market.rs / deposit_liquidity.rs). */
export const MIN_DEPOSIT = 1_000n;
export const MIN_DURATION_SECS = 300;
/** Our own floor for swaps (raw units of the input): 0.01 USDC / 0.01 share. */
export const MIN_ORDER = 10_000n;
export const MAX_NAME_BYTES = 64;

/** Quote `QUOTE_LEAD_SECS` into the future: depth decays with time, so a transaction
 *  landing within the lead receives at least the quoted amount. */
export const QUOTE_LEAD_SECS = 10;
export const QUOTE_TTL_MS = 30_000;
/** No new orders this close to end_ts — they would race expiry. */
export const CLOSE_GUARD_SECS = 30;
