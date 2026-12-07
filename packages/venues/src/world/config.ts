/**
 * Which World the registry talks to. The adapter itself never knows: it gets
 * base URLs, a key and fee settings, nothing else (docs/venues/world.md).
 *
 *   WORLD_MODE=live   real hosts (needs WORLD_API_KEY, else disabled)
 *   WORLD_MODE=mock   every base URL points at services/world-mock (demo data)
 *   unset             live when WORLD_API_KEY is set, otherwise disabled
 *
 * Any WORLD_*_URL set explicitly wins in both modes.
 */
import { DEFAULT_SOLANA_RPC_URL, WORLD_LANDER_URL, WORLD_METADATA_URL, WORLD_ORDER_URL, WORLD_WS_URL } from "./types.js";

export interface WorldConfigEnv {
  WORLD_MODE?: string;
  WORLD_API_KEY?: string;
  WORLD_METADATA_URL?: string;
  WORLD_ORDER_URL?: string;
  WORLD_WS_URL?: string;
  WORLD_LANDER_URL?: string;
  WORLD_MOCK_URL?: string;
  WORLD_MOCK_PORT?: string;
  WORLD_PLATFORM_FEE_SCALE?: string;
  WORLD_FEE_ACCOUNT?: string;
  SOLANA_RPC_URL?: string;
}

export type WorldMode = "live" | "mock" | "disabled";

export interface WorldConfig {
  mode: WorldMode;
  /** Why the venue is off (mode = disabled). */
  reason?: string;
  apiKey?: string;
  metadataUrl: string;
  orderUrl: string;
  wsUrl: string;
  landerUrl: string;
  /** Confirmation reads (getSignatureStatuses / getTransaction). */
  rpcUrl: string;
  /** Builder fee k in [0, 999] (3 implied decimals: 10 = 0.010). 0 = off. */
  platformFeeScale: number;
  /** Existing CASH token account that receives the builder fee. Required by World when the scale is non-zero. */
  feeAccount?: string;
}

/** Default builder fee: k = 0.010 → at most 0.25¢ per share (p = 0.5). */
export const DEFAULT_PLATFORM_FEE_SCALE = 10;
export const DEFAULT_MOCK_PORT = 8797;
/** The mock accepts any key; it only checks that one is sent, like the real hosts. */
const MOCK_API_KEY = "world-mock-demo-key";
/** The mock does not have token accounts; any non-empty string stands in for the CASH fee account. */
const MOCK_FEE_ACCOUNT = "mock-forefi-fee-account";

const clean = (v: string | undefined) => v?.trim() || undefined;

export function parseFeeScale(v: string | undefined): number {
  if (v === undefined || v.trim() === "") return DEFAULT_PLATFORM_FEE_SCALE;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 999 ? n : DEFAULT_PLATFORM_FEE_SCALE;
}

export function resolveWorldConfig(env: WorldConfigEnv): WorldConfig {
  const requested = clean(env.WORLD_MODE)?.toLowerCase();
  const key = clean(env.WORLD_API_KEY);
  const scale = parseFeeScale(env.WORLD_PLATFORM_FEE_SCALE);

  if (requested === "mock") {
    const base = (clean(env.WORLD_MOCK_URL) ?? `http://127.0.0.1:${clean(env.WORLD_MOCK_PORT) ?? DEFAULT_MOCK_PORT}`).replace(/\/+$/, "");
    return {
      mode: "mock",
      apiKey: key ?? MOCK_API_KEY,
      metadataUrl: clean(env.WORLD_METADATA_URL) ?? base,
      orderUrl: clean(env.WORLD_ORDER_URL) ?? base,
      wsUrl: clean(env.WORLD_WS_URL) ?? `${base.replace(/^http/, "ws")}/api/v1/ws`,
      landerUrl: clean(env.WORLD_LANDER_URL) ?? `${base}/lander`,
      // The mock answers getSignatureStatuses/getTransaction for its own `mock-…` ids only.
      rpcUrl: `${base}/rpc`,
      platformFeeScale: scale,
      feeAccount: clean(env.WORLD_FEE_ACCOUNT) ?? MOCK_FEE_ACCOUNT,
    };
  }

  const live = {
    metadataUrl: clean(env.WORLD_METADATA_URL) ?? WORLD_METADATA_URL,
    orderUrl: clean(env.WORLD_ORDER_URL) ?? WORLD_ORDER_URL,
    wsUrl: clean(env.WORLD_WS_URL) ?? WORLD_WS_URL,
    landerUrl: clean(env.WORLD_LANDER_URL) ?? WORLD_LANDER_URL,
    rpcUrl: clean(env.SOLANA_RPC_URL) ?? DEFAULT_SOLANA_RPC_URL,
  };
  const feeAccount = clean(env.WORLD_FEE_ACCOUNT);
  // World rejects a non-zero scale without a CASH fee account
  // (`platform_fee_account_not_specified_for_platform_fee_scale`), so no account = no fee.
  const fee = feeAccount ? { platformFeeScale: scale, feeAccount } : { platformFeeScale: 0 };

  if (requested && requested !== "live") return { mode: "disabled", reason: `unknown WORLD_MODE "${requested}"`, ...live, ...fee };
  if (!key) return { mode: "disabled", reason: "WORLD_API_KEY is not set", ...live, ...fee };
  return { mode: "live", apiKey: key, ...live, ...fee };
}
