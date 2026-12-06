import pg from "pg";

// int8 → bigint. Money never passes through a JS number (CLAUDE.md #5).
pg.types.setTypeParser(20, (v: string) => BigInt(v));

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
/** Anything that can run a query: the pool or a transaction client. */
export type Queryable = Pick<pg.Pool, "query">;

export function createPool(connectionString: string, max = 8): Db {
  return new pg.Pool({ connectionString, max });
}

export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("begin");
    const out = await fn(tx);
    await tx.query("commit");
    return out;
  } catch (e) {
    await tx.query("rollback").catch(() => {});
    throw e;
  } finally {
    tx.release();
  }
}

/** JSON for jsonb parameters: bigint travels as a decimal string. */
export function toJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
}
