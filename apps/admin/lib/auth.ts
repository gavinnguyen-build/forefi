import { createHash, timingSafeEqual } from "node:crypto";

export type AuthResult =
  | { ok: true; name: string }
  | { ok: false; status: 401 | 503; message: string };

const NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * HTTP Basic with one shared password. The username is free-form and becomes
 * the admin name in audit_log. With no ADMIN_PASSWORD configured nothing is
 * served at all — the admin never runs open.
 */
export function checkBasicAuth(header: string | null | undefined, password: string | undefined): AuthResult {
  if (!password) {
    return { ok: false, status: 503, message: "Forefi admin is disabled: ADMIN_PASSWORD is not set. Set it in the repo-root .env and restart." };
  }
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
  if (!m) return { ok: false, status: 401, message: "Authentication required." };
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 0) return { ok: false, status: 401, message: "Authentication required." };
  const name = decoded.slice(0, i).trim();
  const pass = decoded.slice(i + 1);
  if (!safeEqual(pass, password)) return { ok: false, status: 401, message: "Wrong password." };
  if (!NAME_RE.test(name)) {
    return { ok: false, status: 401, message: "Use your name as the username (letters, digits, . _ -, max 40) — it is recorded in the audit log." };
  }
  return { ok: true, name };
}

export function actorFor(name: string): string {
  return `admin:${name}`;
}
