/** 1-tap limit presets (whole dollars). Rows cycle through these; the canvas shows $250 / $1,000. */
export const PER_BET = [50, 100, 250, 500] as const;
export const PER_DAY = [250, 500, 1000, 2500] as const;
export const DEFAULT_PER_BET = 250;
export const DEFAULT_PER_DAY = 1000;

const MICROS = 1_000_000n;
export const dollarsToMicros = (d: number): string => (BigInt(d) * MICROS).toString();

/** Stored micros → the preset it matches, else the default. */
export function presetFrom(micros: string | null | undefined, presets: readonly number[], fallback: number): number {
  if (!micros) return fallback;
  let v: bigint;
  try {
    v = BigInt(micros);
  } catch {
    return fallback;
  }
  const hit = presets.find((p) => BigInt(p) * MICROS === v);
  return hit ?? fallback;
}

const next = (v: number, presets: readonly number[]): number => presets[(presets.indexOf(v) + 1) % presets.length]!;

/** Next per-bet preset; the daily limit is lifted when it would fall under one bet. */
export function cycleBet(bet: number, day: number): { bet: number; day: number } {
  const b = next(bet, PER_BET);
  return { bet: b, day: day < b ? (PER_DAY.find((d) => d >= b) ?? PER_DAY[PER_DAY.length - 1]!) : day };
}
/** Next per-day preset that still covers one bet. */
export function cycleDay(bet: number, day: number): { bet: number; day: number } {
  let d = next(day, PER_DAY);
  for (let i = 0; i < PER_DAY.length && d < bet; i++) d = next(d, PER_DAY);
  return { bet, day: d };
}
