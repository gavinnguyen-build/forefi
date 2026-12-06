/** Display helpers. All inputs are integer base-unit strings (see @forefi/shared-types money). */
type Num = string | bigint | null | undefined;
const big = (s: Num) => (s == null || s === "" ? 0n : typeof s === "bigint" ? s : BigInt(s));

function group(n: bigint): string {
  const s = n.toString();
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ",";
    out += s[i];
  }
  return out;
}

/** "1284500000" → "$1,284.50". `dp: 0` → "$1,284". `sign` adds "+". Negative uses "−". */
export function usd(m: Num, opts: { dp?: 0 | 2; sign?: boolean; trimZero?: boolean } = {}): string {
  const v = big(m);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const dp = opts.dp ?? 2;
  let body: string;
  if (dp === 0) body = group((abs + 500_000n) / 1_000_000n);
  else {
    const c = (abs + 5_000n) / 10_000n;
    const frac = (c % 100n).toString().padStart(2, "0");
    body = group(c / 100n) + (opts.trimZero && frac === "00" ? "" : "." + frac);
  }
  const s = neg ? "−" : opts.sign ? "+" : "";
  return `${s}$${body}`;
}

/** Compact for stats: "+$4.2k", "$980". */
export function usdCompact(m: Num, sign = false): string {
  const v = big(m);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const dollars = abs / 1_000_000n;
  const s = neg ? "−" : sign ? "+" : "";
  const one = (n: bigint) => {
    const t = (Number(n) / 10).toFixed(1);
    return t.endsWith(".0") ? t.slice(0, -2) : t;
  };
  if (dollars >= 1_000_000n) return `${s}$${one(dollars / 100_000n)}m`;
  if (dollars >= 1_000n) return `${s}$${one(dollars / 100n)}k`;
  return `${s}$${group(dollars)}`;
}

/** price micros → "64¢" */
export function cents(p: Num): string {
  if (p == null) return "—";
  return `${(big(p) + 5_000n) / 10_000n}¢`;
}

/** signed price delta → "▲ 2¢" / "▼ 3¢"; `bare` drops the ¢ ("▲ 6"). */
export function delta(p: Num, bare = false): { text: string; up: boolean; zero: boolean } {
  const v = big(p);
  const up = v >= 0n;
  const abs = v < 0n ? -v : v;
  const c = (abs + 5_000n) / 10_000n;
  return { text: `${up ? "▲" : "▼"} ${c}${bare ? "" : "¢"}`, up, zero: c === 0n };
}

/** share micros → "161" (whole shares, floor); under one share → "0.5". */
export function shares(s: Num): string {
  const v = big(s);
  const whole = v / 1_000_000n;
  if (whole >= 1n) return group(whole);
  const tenth = (v * 10n) / 1_000_000n;
  return tenth > 0n ? `0.${tenth}` : "0";
}

export function pct(n: number, opts: { sign?: boolean; dp?: number } = {}): string {
  const s = n < 0 ? "−" : opts.sign ? "+" : "";
  return `${s}${Math.abs(n).toFixed(opts.dp ?? 0)}%`;
}

/** "2m", "14m", "1h", "1d" */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Dec 31" (adds the year when it is not the current one). */
export function day(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const y = d.getFullYear() !== new Date().getFullYear() ? `, ${d.getFullYear()}` : "";
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${y}`;
}
/** "Dec 31, 17:00" */
export function dayTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** "Today" / "Yesterday" / "Dec 4" */
export function relDay(iso: string): string {
  const d = new Date(iso);
  const t = new Date();
  const d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const t0 = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const diff = Math.round((t0 - d0) / 86400000);
  return diff === 0 ? "Today" : diff === 1 ? "Yesterday" : day(iso);
}
/** "18h left" / "12m left" */
export function left(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.floor((new Date(iso).getTime() - now) / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}d left`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h left`;
  return `${Math.floor(s / 60)}m left`;
}

/** Keypad string ("12.5") → micros string. "" or "." → "0". */
export function toMicros(amount: string): string {
  const [w = "0", f = ""] = (amount || "0").split(".");
  return (BigInt(w || "0") * 1_000_000n + BigInt((f + "000000").slice(0, 6))).toString();
}
/** micros string → keypad string ("1284.50", "25"). */
export function fromMicros(m: string): string {
  const v = BigInt(m);
  const w = v / 1_000_000n;
  const f = ((v % 1_000_000n) / 10_000n).toString().padStart(2, "0");
  return f === "00" ? w.toString() : `${w}.${f}`;
}

/** Number with thousands separators: 46900 → "46,900". */
export function count(n: number): string {
  return group(BigInt(Math.max(0, Math.round(n))));
}
