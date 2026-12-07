import { MICROS_PER_USD, type Outcome, SHARE_UNIT } from "@forefi/shared-types";
import { type Db, withTx } from "./db.js";
import { Backoff, type ExecutorClient } from "./executor.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { insertNotification, publishNotification, type Publisher, type StoredNotification, usdLabel, withAdvisoryLock } from "./notify.js";

export interface RedeemDeps {
  db: Db;
  executor: ExecutorClient;
  pub?: Publisher | null;
  now?: () => Date;
  log?: Logger;
  backoff?: Backoff;
  /** After this many failed executor calls a settlement is parked as `failed`. */
  maxAttempts?: number;
}

/**
 * Step 1 — settle. Every open position in a resolved market becomes one
 * `settlements` row; the position is zeroed and the user is told. Winning
 * shares pay $1 each. One transaction per position, guarded by the unique key
 * (user, market, outcome) and a row lock, so running it twice settles once.
 */
export async function settleResolved(deps: RedeemDeps): Promise<{ settled: number; won: number; lost: number }> {
  const now = deps.now ?? (() => new Date());
  const out = { settled: 0, won: 0, lost: 0 };
  const open = await deps.db.query<{ user_id: string; market_id: string; outcome: Outcome }>(
    `select p.user_id, p.market_id, p.outcome
       from positions p join markets m on m.id = p.market_id
      where m.status = 'resolved' and m.result is not null and p.shares > 0
      order by p.updated_at limit 500`,
  );

  for (const o of open.rows) {
    const note = await withTx(deps.db, async (tx): Promise<StoredNotification | null> => {
      const r = await tx.query<{
        shares: bigint; cost_micros: bigint; result: Outcome; title: string; event_title: string; event_id: string; is_multi: boolean; demo: boolean;
      }>(
        `select p.shares, p.cost_micros, m.result, m.title, e.title as event_title, e.id as event_id, e.is_multi,
                -- DEMO_MODE: a demo market or a paper trade (orders with a demo leg) — labelled, paid into the paper ledger
                (coalesce(e.meta->>'demo', '') = 'true'
                 or exists (select 1 from orders o where o.user_id = p.user_id and o.market_id = p.market_id
                              and o.legs @> '[{"demo":true}]'::jsonb)) as demo
           from positions p join markets m on m.id = p.market_id join events e on e.id = m.event_id
          where p.user_id = $1 and p.market_id = $2 and p.outcome = $3
            and m.status = 'resolved' and m.result is not null and p.shares > 0
          for update of p`,
        [o.user_id, o.market_id, o.outcome],
      );
      const p = r.rows[0];
      if (!p) return null; // another run got here first

      const won = p.result === o.outcome;
      const payout = won ? (p.shares * MICROS_PER_USD) / SHARE_UNIT : 0n;
      const ins = await tx.query<{ id: string }>(
        `insert into settlements (user_id, market_id, outcome, shares, cost_micros, payout_micros, won, redeem_state, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (user_id, market_id, outcome) do nothing returning id`,
        [o.user_id, o.market_id, o.outcome, p.shares.toString(), p.cost_micros.toString(), payout.toString(), won,
         won ? "pending" : "done", now()],
      );
      // Zero the position either way; a settlement that already exists is never paid twice.
      await tx.query(
        `update positions set shares = 0, cost_micros = 0,
                realized_pnl_micros = realized_pnl_micros + $4::bigint, updated_at = $5
          where user_id = $1 and market_id = $2 and outcome = $3`,
        [o.user_id, o.market_id, o.outcome, ins.rows[0] ? (payout - p.cost_micros).toString() : "0", now()],
      );
      const settlementId = ins.rows[0]?.id;
      if (!settlementId) return null;

      const question = p.is_multi ? `${p.event_title} — ${p.title}` : p.event_title;
      out.settled++;
      if (won) out.won++;
      else out.lost++;
      return insertNotification(
        tx,
        {
          userId: o.user_id,
          kind: won ? "won" : "lost",
          title: (won ? `You won ${usdLabel(payout)}` : `You lost ${usdLabel(p.cost_micros)}`) + (p.demo ? " · Demo" : ""),
          body: `on ${question}`,
          data: {
            eventId: p.event_id, marketId: o.market_id, settlementId, outcome: o.outcome,
            usd: (won ? payout : p.cost_micros).toString(), action: "view", ...(p.demo ? { demo: true } : {}),
          },
        },
        now(),
      );
    });
    if (note) await publishNotification(deps.pub ?? null, note);
  }
  return out;
}

/**
 * Step 2 — redeem winners through the executor (it signs the claim with the
 * user's signer; the user never sees a claim step). `sent` is written before
 * the call; a session advisory lock keeps two keepers off the same settlement;
 * a crash in between leaves `sent`, which the next run simply retries — the
 * executor answers `{tx: null}` when there is nothing left to claim.
 */
export async function redeemWinners(deps: RedeemDeps): Promise<{ done: number; failed: number; retry: number }> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? silentLogger;
  const backoff = deps.backoff ?? new Backoff();
  const maxAttempts = deps.maxAttempts ?? 8;
  const out = { done: 0, failed: 0, retry: 0 };

  const due = await deps.db.query<{ id: string; user_id: string; market_id: string; outcome: Outcome }>(
    `select id, user_id, market_id, outcome from settlements
      where won and redeem_state in ('pending','sent') order by created_at limit 200`,
  );
  for (const s of due.rows) {
    if (!backoff.ready(s.id, now().getTime())) continue;
    await withAdvisoryLock(deps.db, `redeem:${s.id}`, async () => {
      const claim = await deps.db.query(
        `update settlements set redeem_state = 'sent' where id = $1 and redeem_state in ('pending','sent') returning id`,
        [s.id],
      );
      if (!claim.rowCount) return; // finished by another keeper while we waited
      try {
        const r = await deps.executor.redeem(s.user_id, s.market_id, s.outcome);
        await withTx(deps.db, async (tx) => {
          await tx.query(`update settlements set redeem_state = 'done', redeem_tx = coalesce($2, redeem_tx) where id = $1`, [s.id, r.tx]);
          // The sweeper's signal: winnings may have arrived as JupUSD.
          await tx.query(`insert into audit_log (user_id, actor, action, detail, ts) values ($1, 'keeper', 'redeem_done', $2::jsonb, $3)`, [
            s.user_id, JSON.stringify({ settlementId: s.id, marketId: s.market_id, outcome: s.outcome, tx: r.tx }), now(),
          ]);
        });
        backoff.clear(s.id);
        out.done++;
        await deps.pub?.publish(`forefi:user:${s.user_id}`, JSON.stringify({ type: "balance" })).catch(() => {});
      } catch (e) {
        const attempts = backoff.fail(s.id, now().getTime());
        if (attempts >= maxAttempts) {
          await withTx(deps.db, async (tx) => {
            await tx.query(`update settlements set redeem_state = 'failed' where id = $1`, [s.id]);
            await tx.query(`insert into audit_log (user_id, actor, action, detail, ts) values ($1, 'keeper', 'redeem_failed', $2::jsonb, $3)`, [
              s.user_id, JSON.stringify({ settlementId: s.id, marketId: s.market_id, attempts, error: errMsg(e) }), now(),
            ]);
          });
          backoff.clear(s.id);
          out.failed++;
          log.error("redeem gave up", { settlementId: s.id, attempts, error: errMsg(e) });
        } else {
          out.retry++;
          log.warn("redeem failed; will retry", { settlementId: s.id, attempts, error: errMsg(e) });
        }
      }
    });
  }
  return out;
}

export async function runRedeemKeeper(deps: RedeemDeps): Promise<{ settled: number; won: number; lost: number; done: number; failed: number; retry: number }> {
  const a = await settleResolved(deps);
  const b = await redeemWinners(deps);
  return { ...a, ...b };
}
