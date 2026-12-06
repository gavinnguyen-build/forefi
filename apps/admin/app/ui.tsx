import type { ReactNode } from "react";

export type Search = Promise<Record<string, string | string[] | undefined>>;

export function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export function many(v: string | string[] | undefined): string[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

export function Flash({ ok, error }: { ok?: string; error?: string }) {
  if (error) return <div className="flash err" role="alert">{error}</div>;
  if (ok) return <div className="flash ok" role="status">{ok}</div>;
  return null;
}

export function Pill({ tone, children }: { tone?: "good" | "bad" | "busy" | "idle"; children: ReactNode }) {
  return <span className={`pill ${tone && tone !== "idle" ? tone : ""}`}>{children}</span>;
}

export function Bar({ bps, goalBps }: { bps: number | null; goalBps?: number }) {
  const pct = bps === null ? 0 : Math.max(0, Math.min(100, bps / 100));
  const tone = bps === null || goalBps === undefined ? "" : bps >= goalBps ? "good" : "bad";
  return (
    <div className={`bar ${tone}`} aria-hidden>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}
