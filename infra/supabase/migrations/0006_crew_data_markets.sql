-- 0006: crew markets settle from data only (docs/DECISIONS.md D6). Additive and idempotent.
--
-- New crew markets store their settlement spec in pm_amm_markets.resolution_detail->'settledBy' with
-- kind price_feed | weather | econ | sports, and resolution_mode = 'oracle'. Legacy 'source' rows (a public link +
-- creator proposal + 24h dispute) keep working unchanged; nothing new can be created that way (apps/api refuses it).
--
-- The resolver keeper selects open data markets by kind every minute: index that lookup.
create index if not exists pm_amm_markets_open_data_kind
  on pm_amm_markets ((resolution_detail->'settledBy'->>'kind'))
  where outcome is null and resolution_mode = 'oracle';

comment on column pm_amm_markets.resolution_detail is
  'settledBy (price_feed | weather | econ | sports; legacy: source), yesIf (generated rule text), resultBy, visibility. '
  'For data markets the API derives yesIf/resultBy from settledBy (D6); settle_detail holds the evidence the keeper read.';
