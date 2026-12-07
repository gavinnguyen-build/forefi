/**
 * Simulated clock. `sim = epoch + (real − epoch) × scale` (seconds), so with
 * DEMO_TIME_SCALE=60 one real minute is one simulated hour and markets that
 * close "in 2 hours" resolve after 2 real minutes. Same seed + same epoch +
 * same real time ⇒ same catalogue, prices and results.
 */
export interface MockClock {
  /** Unix seconds where real and simulated time coincide. */
  readonly epoch: number;
  readonly scale: number;
  /** Simulated unix seconds (may be fractional). */
  sim(realMs?: number): number;
  realMs(): number;
}

export function createClock(opts: { epoch: number; scale: number; now?: () => number }): MockClock {
  const now = opts.now ?? Date.now;
  const scale = Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
  return {
    epoch: opts.epoch,
    scale,
    realMs: () => now(),
    sim: (realMs = now()) => opts.epoch + (realMs / 1000 - opts.epoch) * scale,
  };
}
