import { NextResponse, type NextRequest } from "next/server";
import { checkBasicAuth } from "./lib/auth";

export function proxy(req: NextRequest): NextResponse {
  const r = checkBasicAuth(req.headers.get("authorization"), process.env.ADMIN_PASSWORD);
  if (r.ok) return NextResponse.next();
  const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (r.status === 401) headers["www-authenticate"] = 'Basic realm="Forefi admin", charset="UTF-8"';
  return new NextResponse(`${r.status} — ${r.message}\n`, { status: r.status, headers });
}

// Everything, static assets included.
export const config = { matcher: ["/:path*"] };
