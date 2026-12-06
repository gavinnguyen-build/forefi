/** Base64 ⇄ bytes without Buffer (not available on device) — used for serialized transactions. */
const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const LOOKUP: Record<string, number> = {};
for (let i = 0; i < ABC.length; i++) LOOKUP[ABC[i]!] = i;

export function base64ToBytes(b64: string): Uint8Array {
  const s = b64.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i + 1 < s.length; i += 4) {
    const a = LOOKUP[s[i]!]!;
    const b = LOOKUP[s[i + 1]!]!;
    const c = i + 2 < s.length ? LOOKUP[s[i + 2]!]! : -1;
    const d = i + 3 < s.length ? LOOKUP[s[i + 3]!]! : -1;
    out[o++] = (a << 2) | (b >> 4);
    if (c >= 0) out[o++] = ((b & 15) << 4) | (c >> 2);
    if (d >= 0) out[o++] = ((c & 3) << 6) | d;
  }
  return out.subarray(0, o);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += ABC[a >> 2]! + ABC[((a & 3) << 4) | (b >> 4)]!;
    out += i + 1 < bytes.length ? ABC[((b & 15) << 2) | (c >> 6)]! : "=";
    out += i + 2 < bytes.length ? ABC[c & 63]! : "=";
  }
  return out;
}
