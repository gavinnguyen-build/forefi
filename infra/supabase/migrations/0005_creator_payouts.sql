-- 0005: creator earnings payouts (docs/DECISIONS.md D5). Additive and idempotent.
--
-- Creator fees of Forefi crew markets land in Forefi's authority wallet (D1). The app keeps the
-- ledger: what each creator earned (pm_amm_markets.creator_fees_micros, written by the keeper) and
-- what was paid out (creator_payouts). "Withdraw earnings" inserts a row here (apps/api) and the
-- executor sends the USDC from Forefi's wallet to the creator's own wallet
-- (POST /internal/creator-payouts/:id/send). Every state change is written BEFORE the broadcast.
--
--   requested → sending (signature + signed bytes stored, then broadcast) → sent | failed
--
-- A failed payout gives the amount back to "available" (nothing left Forefi's wallet).

create table if not exists creator_payouts (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  amount_micros   bigint not null check (amount_micros > 0),
  state           text not null default 'requested' check (state in ('requested', 'sending', 'sent', 'failed')),
  idempotency_key text not null,
  -- Set together with state = 'sending', before the broadcast. signed_tx = the exact bytes that were
  -- signed, so a resend after a crash re-broadcasts the SAME transaction (same signature), never a new one.
  signature       text,
  signed_tx       text,
  error           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  sent_at         timestamptz,
  unique (user_id, idempotency_key)
);
create index if not exists creator_payouts_user on creator_payouts(user_id);
create index if not exists creator_payouts_open on creator_payouts(created_at) where state in ('requested', 'sending');

-- The one definition of the ledger, used by the API (available to withdraw) and re-checked by the
-- executor before it signs. Earned counts only markets whose on-chain authority is NOT the creator's
-- own wallet: on older markets (authority = creator, or unknown) the fees already went to the creator.
create or replace view creator_ledger as
select u.id as user_id,
       coalesce((select sum(pm.creator_fees_micros) from pm_amm_markets pm
                  where pm.creator_id = u.id and pm.authority is not null
                    and not exists (select 1 from wallets w where w.user_id = u.id and w.address = pm.authority)),
                0)::bigint as earned_micros,
       coalesce((select sum(p.amount_micros) from creator_payouts p
                  where p.user_id = u.id and p.state <> 'failed'), 0)::bigint as paid_micros
  from users u;
