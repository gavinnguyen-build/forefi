import { type Db, type Tx, toJson, withTx } from "./db.js";

/** Redis-shaped publisher; ioredis satisfies it. */
export interface Publisher {
  publish(channel: string, message: string): Promise<unknown>;
}

export const userChannel = (userId: string): string => `forefi:user:${userId}`;

export interface NewNotification {
  userId: string;
  kind: "won" | "lost" | "closing" | "price_move" | "resolve_needed";
  title: string;
  body?: string | null;
  /** camelCase extras the API maps onto its Notification shape (eventId, marketId, usd, delta…). */
  data?: Record<string, unknown>;
}

export interface StoredNotification extends NewNotification {
  id: string;
  createdAt: Date;
}

/** Inserts inside the caller's transaction. Publish after commit with `publishNotification`. */
export async function insertNotification(tx: Tx | Db, n: NewNotification, now: Date): Promise<StoredNotification> {
  const r = await tx.query<{ id: string }>(
    `insert into notifications (user_id, kind, title, body, data, created_at) values ($1, $2, $3, $4, $5::jsonb, $6) returning id`,
    [n.userId, n.kind, n.title, n.body ?? null, toJson(n.data ?? {}), now],
  );
  return { ...n, id: r.rows[0]!.id, createdAt: now };
}

/**
 * Insert-once: `dedupeKey` is unique per (user, kind) — optionally only inside
 * the last `windowMs`. An advisory lock makes two keepers running at the same
 * time produce one row.
 */
export async function notifyOnce(
  db: Db,
  n: NewNotification,
  dedupeKey: string,
  now: Date,
  windowMs?: number,
): Promise<StoredNotification | null> {
  return withTx(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`notif:${n.userId}:${n.kind}:${dedupeKey}`]);
    const seen = await tx.query(
      `select 1 from notifications
        where user_id = $1 and kind = $2 and data->>'dedupe' = $3
          and ($4::timestamptz is null or created_at > $4::timestamptz) limit 1`,
      [n.userId, n.kind, dedupeKey, windowMs === undefined ? null : new Date(now.getTime() - windowMs)],
    );
    if (seen.rowCount) return null;
    return insertNotification(tx, { ...n, data: { ...n.data, dedupe: dedupeKey } }, now);
  });
}

/** Best effort: the row is already stored, the socket push is a bonus. */
export async function publishNotification(pub: Publisher | null, n: StoredNotification): Promise<void> {
  if (!pub) return;
  const { dedupe: _dedupe, ...data } = (n.data ?? {}) as Record<string, unknown>;
  const message = toJson({
    type: "notification",
    notification: { id: n.id, kind: n.kind, title: n.title, body: n.body ?? null, ...data, read: false, at: n.createdAt.toISOString() },
  });
  await pub.publish(userChannel(n.userId), message).catch(() => {});
}

/** $128 / $12.50 — whole dollars lose the cents. Integer math only. */
export function usdLabel(micros: bigint): string {
  const abs = micros < 0n ? -micros : micros;
  const cents = (abs + 5_000n) / 10_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = cents % 100n;
  return frac === 0n ? `$${whole}` : `$${whole}.${frac.toString().padStart(2, "0")}`;
}

/** Runs `fn` while holding a session advisory lock; returns null when somebody else holds it. */
export async function withAdvisoryLock<T>(db: Db, key: string, fn: () => Promise<T>): Promise<T | null> {
  const c = await db.connect();
  try {
    const got = await c.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext($1)) as ok", [key]);
    if (!got.rows[0]?.ok) return null;
    try {
      return await fn();
    } finally {
      await c.query("select pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    c.release();
  }
}
