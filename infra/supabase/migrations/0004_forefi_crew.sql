-- 0004: Forefi crew markets on pm-AMM (docs/DECISIONS.md D1–D4). Additive and idempotent.
--
-- 1. pm_amm_markets learns who the on-chain authority is (Forefi's resolver key for every market
--    opened since D1; the creator for older ones), how it was settled, the signatures sent for that
--    settlement (written BEFORE the broadcast, CLAUDE.md #6), and the cursor of the creator-fee reader.
-- 2. Crew = markets created through Forefi only. Markets other people opened on the pm-AMM
--    program (≈8,000 devnet test markets) are purged; the indexer no longer lists them.

alter table pm_amm_markets add column if not exists authority      text;
alter table pm_amm_markets add column if not exists settle_kind    text;
alter table pm_amm_markets add column if not exists settle_detail  jsonb not null default '{}';
alter table pm_amm_markets add column if not exists settle_sigs    text[] not null default '{}';
alter table pm_amm_markets add column if not exists fees_cursor    text;
alter table pm_amm_markets add column if not exists fees_synced_at timestamptz;
-- Seeded featured markets (scripts/seed-featured.ts): stable key → idempotent re-runs.
alter table pm_amm_markets add column if not exists featured_key   text;
create unique index if not exists pm_amm_markets_featured_key on pm_amm_markets(featured_key) where featured_key is not null;

do $$ begin
  alter table pm_amm_markets add constraint pm_amm_markets_settle_kind_check
    check (settle_kind is null or settle_kind in ('resolved', 'cancelled', 'expired'));
exception when duplicate_object then null; end $$;

create index if not exists pm_amm_markets_unsettled on pm_amm_markets(market_id) where outcome is null;

-- ── Crew = Forefi only ────────────────────────────────────────────────────────────────
-- A pm_amm event is Forefi's when the app created it (events.creator_user_id) or one of its
-- markets is registered in pm_amm_markets. Anything else came from the program-wide listing.
-- Quotes are short-lived; orders / positions / settlements are real history and are never
-- deleted here: an event that has any keeps its rows (the API hides unregistered pm_amm events).
delete from quotes q
 using markets m join events e on e.id = m.event_id
 where q.market_id = m.id
   and e.venue_id = 'pm_amm'
   and e.creator_user_id is null
   and not exists (select 1 from markets m2 join pm_amm_markets pm on pm.market_id = m2.id where m2.event_id = e.id);

delete from events e
 where e.venue_id = 'pm_amm'
   and e.creator_user_id is null
   and not exists (select 1 from markets m2 join pm_amm_markets pm on pm.market_id = m2.id where m2.event_id = e.id)
   and not exists (select 1 from markets m3 where m3.event_id = e.id and (
         exists (select 1 from orders o where o.market_id = m3.id)
      or exists (select 1 from positions p where p.market_id = m3.id)
      or exists (select 1 from settlements st where st.market_id = m3.id)));
