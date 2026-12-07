/**
 * Venue registry. Every venue is reached through VenueAdapter and nowhere else
 * (CLAUDE.md #3). Kalshi data may not be used in any form (SPEC §0.12).
 */
import type { VenueAdapter, VenueId } from "@forefi/shared-types";
import { createJupiterAdapter } from "./jupiter/index.js";
import { createPmAmmAdapter } from "./pm_amm/index.js";
import { createWorldAdapter } from "./world/index.js";

export interface VenueEnv {
  SOLANA_RPC_URL?: string;
  SOLANA_DEVNET_RPC_URL?: string;
  PM_AMM_CLUSTER?: string;
  JUP_API_KEY?: string;
  /** Older name of JUP_API_KEY. */
  JUPITER_API_KEY?: string;
  JUP_RPS?: string;
  WORLD_API_KEY?: string;
}

/** Adapters that can actually trade with the given configuration. */
export function createAdapters(env: VenueEnv = process.env as VenueEnv): Partial<Record<VenueId, VenueAdapter>> {
  const out: Partial<Record<VenueId, VenueAdapter>> = {};
  out.jupiter = createJupiterAdapter(env);
  out.pm_amm = createPmAmmAdapter(env);
  // World refuses every call without a key (SPEC §19.5).
  if (env.WORLD_API_KEY) out.world = createWorldAdapter(env);
  return out;
}

export { createJupiterAdapter, createPmAmmAdapter, createWorldAdapter };
