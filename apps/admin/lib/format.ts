// Pure formatting helpers. Money never touches a float (CLAUDE.md #5): amounts
// arrive from Postgres as bigint strings and are formatted with BigInt math.

const MICROS = 1_000_000n;

export function toBigInt(v: string | number | bigint | null | undefined): bigint | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`not a safe integer: ${v}`);
    return BigInt(v);
  }
  const s = v.trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`not an integer string: ${v}`);
  return BigInt(s);
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** USDC micros → "$1,234.56" (rounded half-up to cents). */
export function formatUsd(micros: string | number | bigint | null | undefined): string {
  const v = toBigInt(micros);
  if (v === null) return "—";
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const cents = (abs + 5_000n) / 10_000n;
  const s = `$${group((cents / 100n).toString())}.${(cents % 100n).toString().padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}

/** Share micros → "12.5" (up to 6 dp, trailing zeros dropped). */
export function formatShares(micros: string | number | bigint | null | undefined): string {
  const v = toBigInt(micros);
  if (v === null) return "—";
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % MICROS).toString().padStart(6, "0").replace(/0+$/, "");
  const s = group((abs / MICROS).toString()) + (frac ? `.${frac}` : "");
  return neg ? `-${s}` : s;
}

/** Price micros per share → "64¢" / "64.5¢". */
export function formatPriceCents(micros: string | number | bigint | null | undefined): string {
  const v = toBigInt(micros);
  if (v === null) return "—";
  const tenths = (v + 500n) / 1_000n; // tenths of a cent
  const frac = tenths % 10n;
  return `${tenths / 10n}${frac ? `.${frac}` : ""}¢`;
}

/** part/total in basis points, floored; null when total is 0. */
export function ratioBps(part: string | number | bigint, total: string | number | bigint): number | null {
  const p = toBigInt(part)!;
  const t = toBigInt(total)!;
  if (t <= 0n) return null;
  return Number((p * 10_000n) / t);
}

export function formatBps(bps: number | null): string {
  if (bps === null) return "—";
  return `${Math.trunc(bps / 100)}.${(Math.abs(bps) % 100).toString().padStart(2, "0")}%`;
}

export function formatDuration(ms: number): string {
  const total = Math.floor(Math.abs(ms) / 1000);
  const d = Math.floor(total / 86_400);
  const h = Math.floor((total % 86_400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** "3h 2m left" / "ended 5m ago" / "—". */
export function timeLeft(deadline: Date | null, now: Date): string {
  if (!deadline) return "—";
  const diff = deadline.getTime() - now.getTime();
  return diff >= 0 ? `${formatDuration(diff)} left` : `ended ${formatDuration(diff)} ago`;
}

export function age(ts: Date | null, now: Date): string {
  if (!ts) return "—";
  return formatDuration(now.getTime() - ts.getTime());
}

export function formatTs(ts: Date | null): string {
  if (!ts) return "—";
  return `${ts.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}
