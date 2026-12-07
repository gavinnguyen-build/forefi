-- 0003: market source (provider) per event, Jupiter Forecast rounds, DFlow/Kalshi removed.

-- Which book an event comes from, inside its venue:
--   jupiter → 'polymarket' | 'bisonfi' (Jupiter Forecast)   pm_amm → 'crew'   world → 'world'
alter table events add column if not exists provider text not null default '';
create index if not exists events_provider_status on events(provider, status);

-- Jupiter Forecast round (provider = 'bisonfi'). Null for every other event.
-- {asset: "BTC"|"SPCX", durationMin: 5|15, opensAt, closesAt (ISO),
--  up:   {venueMarketId, outcome: "yes"|"no"},
--  down: {venueMarketId, outcome: "yes"|"no"}}
alter table events add column if not exists round jsonb;
create index if not exists events_round_close on events(close_time) where round is not null;

-- Coverage is now a count of tradable markets per source (no industry %).
alter table coverage_snapshots add column if not exists by_source jsonb not null default '{}';

-- Kalshi data may not be used in any form (terms of use). DFlow has no prediction product.
delete from markets where venue_id = 'dflow';
delete from events where venue_id = 'dflow';
delete from markets where meta->>'provider' = 'kalshi';
delete from events where meta->>'provider' = 'kalshi';
delete from coverage_snapshots where venue_id = 'dflow';
delete from venues where id = 'dflow';

update events set provider = 'crew' where venue_id = 'pm_amm' and provider = '';
update events set provider = 'world' where venue_id = 'world' and provider = '';
update events set provider = 'polymarket' where venue_id = 'jupiter' and provider = '';
