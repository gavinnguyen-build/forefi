/**
 * @live — the same contract against the real World API. Runs with
 * `pnpm --filter @forefi/venues test:live` only when WORLD_API_KEY is set;
 * read-only (quotes, no transactions). Skipped otherwise.
 */
import { describe } from "vitest";
import { resolveWorldConfig } from "./config.js";
import { worldContract } from "./contract.js";
import { createWorldAdapter } from "./index.js";

const cfg = resolveWorldConfig({ ...process.env, WORLD_MODE: "live" });
const live = () =>
  createWorldAdapter(
    { WORLD_API_KEY: cfg.apiKey },
    { metadataUrl: cfg.metadataUrl, orderUrl: cfg.orderUrl, landerUrl: cfg.landerUrl, rpcUrl: cfg.rpcUrl },
  );

describe.skipIf(cfg.mode !== "live")("@live world adapter ↔ api.world.xyz", () => {
  worldContract({
    adapter: live,
    keyless: () => createWorldAdapter({}, {}),
    ...(cfg.feeAccount && cfg.platformFeeScale > 0
      ? { feeAdapter: () => createWorldAdapter({ WORLD_API_KEY: cfg.apiKey }, { metadataUrl: cfg.metadataUrl, orderUrl: cfg.orderUrl, platformFeeScale: cfg.platformFeeScale, feeAccount: cfg.feeAccount }) }
      : {}),
  });
});
