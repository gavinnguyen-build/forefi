import type { PmAmmAdapter, PmAmmCrew, RegionRule, VenueAdapter, VenueId } from "@forefi/shared-types";

/** Injected everywhere so tests can pass mocks (CLAUDE.md #3: venues only via VenueAdapter). */
export type Adapters = Partial<Record<VenueId, VenueAdapter>>;

export function crewOf(adapters: Adapters): { adapter: PmAmmAdapter; crew: PmAmmCrew } | null {
  const a = adapters.pm_amm as (VenueAdapter & { crew?: PmAmmCrew }) | undefined;
  if (!a?.crew) return null;
  return { adapter: a as PmAmmAdapter, crew: a.crew };
}

/** "US" blocks "US" and "US-NY"; "US-NY" blocks only "US-NY". Unknown region → not blocked. */
export function regionBlocked(rules: RegionRule[], region: string | null | undefined): RegionRule | null {
  if (!region) return null;
  const r = region.trim().toUpperCase();
  if (!r) return null;
  for (const rule of rules) {
    for (const b of rule.blocked) {
      const blocked = b.trim().toUpperCase();
      if (blocked === r || r.startsWith(`${blocked}-`)) return rule;
    }
  }
  return null;
}

/**
 * Loads `@forefi/venues` at runtime. The specifier is computed so this package
 * typechecks on its own while the adapters are still being written.
 */
export async function loadAdapters(env: NodeJS.ProcessEnv = process.env): Promise<{ adapters: Adapters; error?: string }> {
  const spec = "@forefi/venues";
  try {
    const mod = (await import(spec)) as { createAdapters: (env?: unknown) => Adapters };
    return { adapters: mod.createAdapters(env) };
  } catch (err) {
    return { adapters: {}, error: err instanceof Error ? err.message : String(err) };
  }
}
