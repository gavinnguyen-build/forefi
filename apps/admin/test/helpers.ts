import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { getPool } from "@/lib/db";

/** `next/navigation` redirect() throws; tests catch it and read the target. */
export class Redirected extends Error {
  constructor(public readonly to: string) {
    super(`redirect:${to}`);
  }
}

export const nextMocks = {
  authorization: `Basic ${Buffer.from("thuy:test-password").toString("base64")}` as string | null,
  revalidated: [] as string[],
};

export function mockNext(): void {
  vi.mock("next/headers", () => ({
    headers: async () => new Headers(nextMocks.authorization ? { authorization: nextMocks.authorization } : {}),
  }));
  vi.mock("next/cache", () => ({ revalidatePath: (p: string) => void nextMocks.revalidated.push(p) }));
  vi.mock("next/navigation", () => ({
    redirect: (to: string) => {
      throw new Redirected(to);
    },
  }));
}

export async function runAction(action: (fd: FormData) => Promise<void>, fields: Record<string, string | string[]>): Promise<URL> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  try {
    await action(fd);
  } catch (e) {
    if (e instanceof Redirected) return new URL(e.to, "http://admin.test");
    throw e;
  }
  throw new Error("action did not redirect");
}

export async function q<R extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await getPool().query(sql, params)).rows as R[];
}

export async function seedUser(handle = `u_${randomUUID().slice(0, 8)}`): Promise<string> {
  return (await q<{ id: string }>("insert into users (handle) values ($1) returning id", [handle]))[0]!.id;
}

export async function seedMarket(o: { venue?: string; title?: string; rules?: string | null; eventRules?: string | null } = {}): Promise<string> {
  const venue = o.venue ?? "jupiter";
  const title = o.title ?? "Will BTC close above $100k on Dec 31?";
  const ev = await q<{ id: string }>(
    "insert into events (venue_id, venue_event_id, title, category, rules, close_time) values ($1, $2, $3, 'crypto', $4, now() + interval '7 days') returning id",
    [venue, randomUUID(), title, o.eventRules ?? null],
  );
  const m = await q<{ id: string }>(
    "insert into markets (event_id, venue_id, venue_market_id, title, resolution_rules, close_time) values ($1, $2, $3, $4, $5, now() + interval '7 days') returning id",
    [ev[0]!.id, venue, randomUUID(), title, o.rules === undefined ? "Resolves YES if the Binance BTC/USDT 23:59 UTC close is above 100000." : o.rules],
  );
  return m[0]!.id;
}

export async function seedGroup(members: { marketId: string; verdict?: string; verifiedBy?: string | null }[]): Promise<string> {
  const g = await q<{ id: string }>("insert into market_groups (canonical_title, category) values ('BTC above 100k', 'crypto') returning id");
  for (const m of members) {
    await q("insert into market_group_members (group_id, market_id, match_score, verdict, reason, verified_by) values ($1, $2, 0.82, $3, 'Same question; sources differ slightly.', $4)", [
      g[0]!.id,
      m.marketId,
      m.verdict ?? "unsure",
      m.verifiedBy ?? null,
    ]);
  }
  return g[0]!.id;
}

export async function seedDispute(o: { proposed?: "yes" | "no"; claim?: "yes" | "no"; resolved?: "yes" | "no" } = {}): Promise<{ disputeId: string; marketId: string; creatorId: string; reporterId: string }> {
  const creatorId = await seedUser();
  const reporterId = await seedUser();
  const marketId = await seedMarket({ venue: "pm_amm", title: "Will Minh finish the marathon?" });
  await q(
    `insert into pm_amm_markets (market_id, creator_id, seed_micros, initial_price_bps, resolution_mode, bond_micros, proposed_outcome, proposed_evidence, proposed_at, dispute_deadline, outcome)
     values ($1, $2, 20000000, 5000, 'manual', 5000000, $3, 'Finisher list, row 212', now() - interval '2 hours', now() + interval '22 hours', $4)`,
    [marketId, creatorId, o.proposed ?? "yes", o.resolved ?? null],
  );
  const d = await q<{ id: string }>("insert into disputes (market_id, reporter_id, bond_micros, claim, evidence) values ($1, $2, 5000000, $3, 'He stopped at 30km — photo') returning id", [
    marketId,
    reporterId,
    o.claim ?? "no",
  ]);
  return { disputeId: d[0]!.id, marketId, creatorId, reporterId };
}
