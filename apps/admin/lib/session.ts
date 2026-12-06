import { headers } from "next/headers";
import { checkBasicAuth } from "./auth";

/** Re-checks the Basic header inside server components/actions (proxy.ts already gates every request). */
export async function requireAdmin(): Promise<string> {
  const h = await headers();
  const r = checkBasicAuth(h.get("authorization"), process.env.ADMIN_PASSWORD);
  if (!r.ok) throw new Error(`unauthorized: ${r.message}`);
  return r.name;
}
