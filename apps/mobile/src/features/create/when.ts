/** Time logic of the "Price at" sheet (24 Open a market): presets, custom day + time, and a readable summary.
 *  Everything is in the device's time zone; the server re-checks the lead time (pm-AMM needs ≥ 300 s). */

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MIN = 60_000;
const p2 = (n: number) => String(n).padStart(2, "0");

export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const atTime = (d: Date, h: number, m = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0);
/** Up to the next multiple of `step` minutes (seconds dropped). */
export function ceilTo(t: number, stepMin: number): Date {
  const step = stepMin * MIN;
  return new Date(Math.ceil(t / step) * step);
}

export interface WhenPreset {
  key: string;
  label: string;
  at: Date;
}

/** The earliest time the server accepts: `leadMinutes` from now (and after `min`, when given). */
export function earliest(now: Date, leadMinutes: number, min?: Date | null): number {
  return Math.max(now.getTime() + leadMinutes * MIN, min ? min.getTime() + MIN : 0);
}

/**
 * Up to six big presets. Minutes-away ones only when the server allows them (demo mode: lead < 60 min).
 * Each preset keeps a margin past the lead so the creator has time to finish the next steps.
 */
export function presets(now: Date, leadMinutes: number, min?: Date | null): WhenPreset[] {
  const floor = earliest(now, leadMinutes, min);
  const out: WhenPreset[] = [];
  const add = (key: string, label: string, at: Date) => {
    if (at.getTime() >= floor && !out.some((p) => p.at.getTime() === at.getTime())) out.push({ key, label, at });
  };
  if (leadMinutes < 60) {
    add("soon", `In ${leadMinutes + 1} min`, ceilTo(now.getTime() + (leadMinutes + 1) * MIN, 1));
    if (leadMinutes + 1 < 15) add("15m", "In 15 min", ceilTo(now.getTime() + 15 * MIN, 1));
    add("1h", "In 1 hour", ceilTo(now.getTime() + 60 * MIN, 5));
  } else {
    add("2h", "In 2 hours", ceilTo(now.getTime() + 120 * MIN, 5));
  }
  const today = startOfDay(now);
  add("tonight", "Tonight", atTime(today, 21));
  const tomorrow = addDays(today, 1);
  add("tomorrow", "Tomorrow", atTime(tomorrow, 12));
  // The coming Friday, after tomorrow (Thursday → the Friday of next week would be "Next Friday").
  let ahead = (5 - today.getDay() + 7) % 7;
  if (ahead <= 1) ahead += 7;
  add("friday", ahead < 7 ? "This Friday" : "Next Friday", atTime(addDays(today, ahead), 17));
  add("week", "In a week", atTime(addDays(today, 7), 12));
  return out.slice(0, 6);
}

/** "Today" / "Tomorrow" / "Wed" for day chips. */
export function dayName(d: Date, now: Date): string {
  const diff = Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / 86_400_000);
  return diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : WEEKDAYS[d.getDay()]!;
}

export const hhmm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
export const monthDay = (d: Date) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;

/** Short line under a preset: "21:00", "Wed 12:00", "Dec 18, 12:00". */
export function presetSub(at: Date, now: Date): string {
  const diff = Math.round((startOfDay(at).getTime() - startOfDay(now).getTime()) / 86_400_000);
  if (diff === 0) return `Today ${hhmm(at)}`;
  if (diff === 1) return `Tomorrow ${hhmm(at)}`;
  if (diff < 7) return `${WEEKDAYS[at.getDay()]} ${hhmm(at)}`;
  return `${monthDay(at)}, ${hhmm(at)}`;
}

/** "in 8 min", "in 1 h 5 min", "in 3 days". */
export function fromNow(at: Date, now: Date): string {
  const mins = Math.max(0, Math.round((at.getTime() - now.getTime()) / MIN));
  if (mins < 60) return `in ${mins} min`;
  const days = Math.round((startOfDay(at).getTime() - startOfDay(now).getTime()) / 86_400_000);
  if (days <= 1) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h >= 10) return `in ${Math.round(mins / 60)} h`;
    return m ? `in ${h} h ${m} min` : `in ${h} h`;
  }
  return `in ${days} days`;
}

/** The summary card: "Wed, Dec 9 · 12:00" + "Tomorrow · in 14 h". */
export function summary(at: Date, now: Date): { main: string; sub: string } {
  const name = dayName(at, now);
  const main = `${WEEKDAYS[at.getDay()]}, ${monthDay(at)} · ${hhmm(at)}`;
  const rel = fromNow(at, now);
  return { main, sub: name === "Today" || name === "Tomorrow" ? `${name} · ${rel}` : rel };
}

/** "Pick a time at least 7 min from now." / "… at least an hour from now." */
export function leadLine(leadMinutes: number): string {
  return leadMinutes >= 60 ? "Pick a time at least an hour from now." : `Pick a time at least ${leadMinutes} min from now.`;
}

/** Same day, another clock time. */
export function withTime(day: Date, h: number, m: number): Date {
  return atTime(day, h, m);
}
/** Another day, same clock time. */
export function withDay(at: Date, day: Date): Date {
  return atTime(day, at.getHours(), at.getMinutes());
}
export function days(now: Date, n: number): Date[] {
  const t = startOfDay(now);
  return Array.from({ length: n }, (_, i) => addDays(t, i));
}
