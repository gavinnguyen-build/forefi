import type { VenueAdapter, VenueId } from "@forefi/shared-types";

export type Adapters = Partial<Record<VenueId, VenueAdapter>>;

/**
 * The only door to a venue (CLAUDE.md #3). Loaded lazily so that this service
 * typechecks and its tests run (with mock adapters) while `@forefi/venues` is
 * still being written by another team.
 */
export async function loadAdapters(env: NodeJS.ProcessEnv = process.env): Promise<Adapters> {
  const spec = "@forefi/venues";
  const mod = (await import(spec)) as { createAdapters: (env?: Record<string, string | undefined>) => Adapters };
  return mod.createAdapters(env);
}
