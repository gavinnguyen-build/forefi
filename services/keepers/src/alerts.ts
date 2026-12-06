import type { Db } from "./db.js";
import { notifyOnce, publishNotification, type Publisher } from "./notify.js";

export interface AlertDeps {
  db: Db;
  pub?: Publisher | null;
  now?: () => Date;
  /** Yes-price move that triggers a notification (default 5¢). */
  moveMicros?: bigint;
  /** One price-move notification per user and market inside this window (default 6h). */
  moveCooldownMs?: number;
}

const question = (isMulti: boolean, eventTitle: string, marketTitle: string): string =>
  isMulti ? `${eventTitle} — ${marketTitle}` : eventTitle;

/** Holders of a market that closes within 24h are told once. */
export async function notifyClosingSoon(deps: AlertDeps): Promise<{ notified: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const r = await deps.db.query<{ user_id: string; market_id: string; event_id: string; title: string; event_title: string; is_multi: boolean; close_time: Date }>(
    `select distinct on (p.user_id, p.market_id) p.user_id, p.market_id, e.id as event_id, m.title, e.title as event_title, e.is_multi,
            coalesce(m.close_time, e.close_time) as close_time
       from positions p
       join markets m on m.id = p.market_id
       join events e on e.id = m.event_id
      where p.shares > 0 and m.status = 'open'
        and coalesce(m.close_time, e.close_time) > $1
        and coalesce(m.close_time, e.close_time) <= $1::timestamptz + interval '24 hours'
        and not exists (select 1 from notifications n
                         where n.user_id = p.user_id and n.kind = 'closing' and n.data->>'dedupe' = p.market_id::text)
      limit 1000`,
    [now],
  );
  let notified = 0;
  for (const x of r.rows) {
    const n = await notifyOnce(
      deps.db,
      {
        userId: x.user_id,
        kind: "closing",
        title: "Closing soon",
        body: question(x.is_multi, x.event_title, x.title),
        data: { eventId: x.event_id, marketId: x.market_id, closeTime: x.close_time.toISOString(), action: "view" },
      },
      x.market_id,
      now,
    );
    if (n) {
      notified++;
      await publishNotification(deps.pub ?? null, n);
    }
  }
  return { notified };
}

/** "+9¢" / "-6¢" from a micros delta (whole cents, rounded half away from zero). */
export function centsDelta(deltaMicros: bigint): string {
  const abs = deltaMicros < 0n ? -deltaMicros : deltaMicros;
  const cents = (abs + 5_000n) / 10_000n;
  return `${deltaMicros < 0n ? "-" : "+"}${cents}¢`;
}

/**
 * Held or watched markets whose yes price moved ≥ 5¢ against the price an hour
 * ago (the last price point at or before now−1h, not older than 6h). At most
 * one notification per user and market per cooldown window.
 */
export async function notifyPriceMoves(deps: AlertDeps): Promise<{ notified: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const move = deps.moveMicros ?? 50_000n;
  const cooldown = deps.moveCooldownMs ?? 6 * 3_600_000;
  const r = await deps.db.query<{ user_id: string; market_id: string; event_id: string; title: string; event_title: string; is_multi: boolean; price: bigint; was: bigint }>(
    `with moved as (
       select m.id as market_id, m.event_id, m.title, m.yes_price_micros as price, h.yes_price_micros as was
         from markets m
         join lateral (select pp.yes_price_micros from price_points pp
                        where pp.market_id = m.id
                          and pp.ts <= $1::timestamptz - interval '1 hour'
                          and pp.ts >  $1::timestamptz - interval '6 hours'
                        order by pp.ts desc limit 1) h on true
        where m.status = 'open' and m.yes_price_micros is not null
          and abs(m.yes_price_micros - h.yes_price_micros) >= $2::bigint
     ), audience as (
       select p.user_id, p.market_id from positions p where p.shares > 0
       union
       select w.user_id, m.id from watchlist w join markets m on m.event_id = w.event_id
     )
     select a.user_id, mv.market_id, mv.event_id, mv.title, e.title as event_title, e.is_multi, mv.price, mv.was
       from moved mv
       join audience a on a.market_id = mv.market_id
       join events e on e.id = mv.event_id
      where not exists (select 1 from notifications n
                         where n.user_id = a.user_id and n.kind = 'price_move' and n.data->>'dedupe' = mv.market_id::text
                           and n.created_at > $1::timestamptz - ($3::bigint * interval '1 millisecond'))
      limit 1000`,
    [now, move.toString(), String(cooldown)],
  );
  let notified = 0;
  for (const x of r.rows) {
    const n = await notifyOnce(
      deps.db,
      {
        userId: x.user_id,
        kind: "price_move",
        title: question(x.is_multi, x.event_title, x.title),
        body: null,
        data: {
          eventId: x.event_id, marketId: x.market_id, delta: centsDelta(x.price - x.was),
          yesPrice: x.price.toString(), action: "view",
        },
      },
      x.market_id,
      now,
      cooldown,
    );
    if (n) {
      notified++;
      await publishNotification(deps.pub ?? null, n);
    }
  }
  return { notified };
}
