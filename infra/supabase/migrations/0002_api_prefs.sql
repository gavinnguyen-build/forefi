-- Additive, idempotent. Columns the client contract (packages/shared-types/src/api.ts)
-- needs but 0001_init.sql has no place for:
--   Me.slippageBps, Me.notifications, CopyRule.stopLoss, CopyRule.copySells
-- Belongs in infra/supabase/migrations once reviewed; the API detects whether it
-- is applied and falls back to defaults when it is not.
alter table users add column if not exists slippage_bps int not null default 200
  check (slippage_bps between 10 and 5000);
alter table users add column if not exists notifications_pref text not null default 'all'
  check (notifications_pref in ('all', 'important', 'off'));
alter table copy_rules add column if not exists stop_loss_micros bigint not null default 0;
alter table copy_rules add column if not exists copy_sells boolean not null default false;
