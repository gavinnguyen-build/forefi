-- 0007: price samples of the Pyth feeds crew price markets settle on. Additive and idempotent.
--
-- Hermes needs an API key and the on-chain price account holds only the latest update, so the keepers
-- (services/keepers/src/oracle-points.ts) sample the feeds of open price markets and keep them here. The API
-- serves them as the "underlying price" chart (GET /v1/events/{id}/underlying). Value = price × 10^expo.
create table if not exists oracle_points (
  feed_id text not null,          -- Pyth feed id, lowercase hex, no 0x
  ts      timestamptz not null,   -- the update's publish_time
  price   bigint not null,        -- int64 as published
  expo    int not null,
  primary key (feed_id, ts)
);
