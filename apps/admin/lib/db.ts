import { Pool, type PoolClient, type QueryResultRow } from "pg";

// pg returns int8 / numeric as strings by default, which is what we want:
// money stays a decimal string until format.ts turns it into BigInt.

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

const g = globalThis as unknown as { __forefiAdminPool?: Pool };

export function getPool(): Pool {
  if (!g.__forefiAdminPool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set (repo-root .env)");
    g.__forefiAdminPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 5_000 });
  }
  return g.__forefiAdminPool;
}

export async function closePool(): Promise<void> {
  const p = g.__forefiAdminPool;
  g.__forefiAdminPool = undefined;
  if (p) await p.end();
}

export async function withTx<T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function writeAudit(
  tx: Queryable,
  a: { actor: string; action: string; detail: Record<string, unknown>; userId?: string | null },
): Promise<void> {
  await tx.query("insert into audit_log (user_id, actor, action, detail) values ($1, $2, $3, $4::jsonb)", [
    a.userId ?? null,
    a.actor,
    a.action,
    JSON.stringify(a.detail),
  ]);
}

/** A refusal the admin should read (wrong state, rule not met) — not a crash. */
export class ActionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
