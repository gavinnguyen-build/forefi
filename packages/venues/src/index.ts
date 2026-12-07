/**
 * Venue registry. Every venue is reached through VenueAdapter and nowhere else
 * (CLAUDE.md #3). Kalshi data may not be used in any form (SPEC §0.12).
 */
import type { VenueAdapter, VenueId } from "@forefi/shared-types";
import { createJupiterAdapter } from "./jupiter/index.js";
import { createPmAmmAdapter } from "./pm_amm/index.js";
import { resolveWorldConfig, type WorldConfig, type WorldConfigEnv } from "./world/config.js";
import { asDemoWorld, isDemoAdapter } from "./world/demo.js";
import { createWorldAdapter, type WorldAdapter } from "./world/index.js";

export interface VenueEnv extends WorldConfigEnv {
  SOLANA_RPC_URL?: string;
  SOLANA_DEVNET_RPC_URL?: string;
  PM_AMM_CLUSTER?: string;
  PM_AMM_DEVNET_COLLATERAL_MINT?: string;
  JUP_API_KEY?: string;
  /** Older name of JUP_API_KEY. */
  JUPITER_API_KEY?: string;
  JUP_RPS?: string;
}

/** Adapters that can actually trade with the given configuration. */
export function createAdapters(env: VenueEnv = process.env as VenueEnv): Partial<Record<VenueId, VenueAdapter>> {
  const out: Partial<Record<VenueId, VenueAdapter>> = {};
  out.jupiter = createJupiterAdapter(env);
  out.pm_amm = createPmAmmAdapter(env);
  // World: live with WORLD_API_KEY (SPEC §19.5), the local demo mock with WORLD_MODE=mock, else off.
  const world = worldFromConfig(resolveWorldConfig(env));
  if (world) out.world = world;
  return out;
}

/** The World adapter for a resolved config; null when disabled. Mock mode = same adapter, mock URLs, demo-marked. */
export function worldFromConfig(cfg: WorldConfig): WorldAdapter | null {
  if (cfg.mode === "disabled") return null;
  const adapter = createWorldAdapter(
    { WORLD_API_KEY: cfg.apiKey },
    {
      metadataUrl: cfg.metadataUrl,
      orderUrl: cfg.orderUrl,
      landerUrl: cfg.landerUrl,
      rpcUrl: cfg.rpcUrl,
      platformFeeScale: cfg.platformFeeScale,
      feeAccount: cfg.feeAccount,
    },
  );
  return cfg.mode === "mock" ? asDemoWorld(adapter) : adapter;
}

export { createJupiterAdapter, createPmAmmAdapter, createWorldAdapter, resolveWorldConfig, asDemoWorld, isDemoAdapter };
export type { WorldConfig, WorldConfigEnv };
