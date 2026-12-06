/**
 * JSON helpers. Money is bigint in memory and a decimal string on the wire.
 * Inside jsonb columns (venue quotes, build payloads — opaque, may hold bigint
 * anywhere) a bigint is stored as {"$bigint":"123"} so it survives a round trip.
 */
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? { $bigint: v.toString() } : v));
}

export function reviveJson<T>(value: unknown): T {
  if (Array.isArray(value)) return value.map((v) => reviveJson(v)) as T;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === "$bigint" && typeof obj.$bigint === "string") return BigInt(obj.$bigint) as T;
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = reviveJson(obj[k]);
    return out as T;
  }
  return value as T;
}

function camel(s: string): string {
  return s.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/** Wire format: bigint → decimal string, Date → ISO, top-level snake_case → camelCase. */
export function wire(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = wire(v);
    }
    return out;
  }
  return value;
}

export function rowToWire(row: Record<string, unknown>, omit: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (omit.includes(k)) continue;
    out[camel(k)] = wire(v);
  }
  return out;
}

/** Parses a wire amount ("12500000") into bigint; rejects anything else. */
export function parseMicros(v: unknown, field: string): bigint {
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  throw new TypeError(`${field} must be a non-negative integer string`);
}
