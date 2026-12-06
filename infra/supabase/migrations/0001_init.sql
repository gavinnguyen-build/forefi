-- Forefi schema (SPEC §13, adjusted by §0: Solana only, events 1—n markets).
-- Money rule (CLAUDE.md #5): every amount is an integer.
--   *_micros  = USDC base units (6 decimals, 1_000_000 = $1)
--   shares_*  = share base units (6 decimals, 1_000_000 = 1 share)
--   price_*   = micros per 1 share (640_000 = 64¢)

create extension if not exists "pgcrypto";
create extension if not exists vector;

-- ───────────────────────── users & auth ─────────────────────────
create table users (
  id               uuid primary key default gen_random_uuid(),
  privy_id         text unique,                       -- null for tracked wallets
  handle           text unique not null,
  display_name     text,
  avatar_color     text not null default '#14F195',
  avatar_url       text,
  bio              text,
  kind             text not null default 'user' check (kind in ('user','tracked')),
  region           text,
  topics           text[] not null default '{}',
  positions_public boolean not null default true,
  onboarded_at     timestamptz,
  created_at       timestamptz not null default now()
);

create table wallets (
  user_id         uuid not null references users(id) on delete cascade,
  chain           text not null default 'solana' check (chain = 'solana'),
  address         text not null unique,
  privy_wallet_id text,
  kind            text not null default 'embedded' check (kind in ('embedded','tracked')),
  created_at      timestamptz not null default now(),
  primary key (user_id, chain)
);

-- One-tap trading grant. Limits are enforced by the executor BEFORE signing;
-- the Privy policy enforces the program allowlist + "no transfers out".
create table session_grants (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references users(id) on delete cascade,
  signer_id            text not null,
  policy               jsonb not null default '{}',
  per_trade_micros     bigint not null default 250000000,
  per_day_micros       bigint not null default 1000000000,
  expires_at           timestamptz not null,
  revoked_at           timestamptz,
  created_at           timestamptz not null default now()
);
create index session_grants_user on session_grants(user_id) where revoked_at is null;

create table push_tokens (
  user_id    uuid not null references users(id) on delete cascade,
  token      text not null,
  platform   text,
  created_at timestamptz not null default now(),
  primary key (user_id, token)
);

-- ───────────────────────── venues & markets ─────────────────────────
create table venues (
  id         text primary key,          -- jupiter | dflow | world | pm_amm
  name       text not null,
  chain      text not null default 'solana',
  collateral text not null,
  enabled    boolean not null default true
);
insert into venues (id, name, collateral) values
  ('jupiter', 'Jupiter Prediction', 'USDC'),
  ('dflow',   'DFlow (Kalshi)',     'USDC'),
  ('world',   'World',              'CASH'),
  ('pm_amm',  'PREDICT pm-AMM',     'USDC');

create table events (
  id                uuid primary key default gen_random_uuid(),
  venue_id          text not null references venues(id),
  venue_event_id    text not null,
  title             text not null,
  category          text not null default 'other',
  image_url         text,
  rules             text,
  resolution_source text,
  close_time        timestamptz,
  status            text not null default 'open' check (status in ('open','closed','resolved','cancelled')),
  is_multi          boolean not null default false,
  volume_24h_micros bigint not null default 0,
  volume_micros     bigint not null default 0,
  creator_user_id   uuid references users(id),
  meta              jsonb not null default '{}',
  embedding         vector(1536),
  search            tsvector generated always as (to_tsvector('english', title)) stored,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (venue_id, venue_event_id)
);
create index events_search on events using gin(search);
create index events_cat on events(category, status);
create index events_vol on events(volume_24h_micros desc) where status = 'open';
create index events_close on events(close_time) where status = 'open';

create table markets (
  id                uuid primary key default gen_random_uuid(),
  event_id          uuid not null references events(id) on delete cascade,
  venue_id          text not null references venues(id),
  venue_market_id   text not null,
  title             text not null,          -- for multi events: the answer label ("Arsenal")
  resolution_rules  text,
  resolution_source text,
  close_time        timestamptz,
  status            text not null default 'open' check (status in ('open','closed','resolved','cancelled')),
  result            text check (result in ('yes','no')),
  yes_price_micros  bigint,                 -- price to BUY yes (ask)
  no_price_micros   bigint,                 -- price to BUY no  (ask)
  yes_bid_micros    bigint,                 -- price received when SELLING yes
  no_bid_micros     bigint,
  prev_yes_price_micros bigint,             -- 24h ago, for ▲/▼
  depth             jsonb,
  volume_24h_micros bigint not null default 0,
  volume_micros     bigint not null default 0,
  liquidity_micros  bigint,
  sort_order        int not null default 0,
  meta              jsonb not null default '{}',   -- venue specifics (mints, tickers, provider)
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (venue_id, venue_market_id)
);
create index markets_event on markets(event_id);
create index markets_status on markets(status);

create table price_points (
  market_id        uuid not null references markets(id) on delete cascade,
  ts               timestamptz not null,
  yes_price_micros bigint not null,
  primary key (market_id, ts)
);

-- Markets that resolve identically across venues (CLAUDE.md #7: only route
-- inside a group whose verdict is 'same' and verified).
create table market_groups (
  id              uuid primary key default gen_random_uuid(),
  canonical_title text not null,
  category        text,
  close_time      timestamptz,
  created_at      timestamptz not null default now()
);
create table market_group_members (
  group_id    uuid not null references market_groups(id) on delete cascade,
  market_id   uuid not null references markets(id) on delete cascade unique,
  match_score numeric,
  verdict     text not null check (verdict in ('same','different','unsure')),
  reason      text,
  verified_by text,                 -- 'auto' | admin user id | null (pending)
  created_at  timestamptz not null default now(),
  primary key (group_id, market_id)
);

create table watchlist (
  user_id    uuid not null references users(id) on delete cascade,
  event_id   uuid not null references events(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, event_id)
);

-- ───────────────────────── trading ─────────────────────────
create table quotes (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references users(id) on delete cascade,
  market_id        uuid not null references markets(id),
  outcome          text not null check (outcome in ('yes','no')),
  side             text not null check (side in ('buy','sell')),
  usd_micros       bigint not null,      -- buy: all-in spend; sell: all-in proceeds
  shares           bigint not null,
  avg_price_micros bigint not null,
  fee_micros       bigint not null default 0,
  venue_id         text not null references venues(id),
  candidates       jsonb not null default '[]',   -- every venue quote considered
  payload          jsonb not null default '{}',   -- venue quote, opaque to the client
  expires_at       timestamptz not null,
  created_at       timestamptz not null default now()
);

-- State machine (SPEC §8, minus bridge legs):
-- QUOTED → ACCEPTED → PLACING → FILLED | PARTIAL → RECONCILED
--                       ↘ FAILED → REFUNDING → REFUNDED
create table orders (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references users(id) on delete cascade,
  market_id        uuid not null references markets(id),
  quote_id         uuid references quotes(id),
  idempotency_key  text not null,
  outcome          text not null check (outcome in ('yes','no')),
  side             text not null check (side in ('buy','sell')),
  usd_micros       bigint not null,
  shares_est       bigint not null,
  shares_filled    bigint not null default 0,
  usd_filled_micros bigint not null default 0,
  avg_price_micros bigint,
  venue_id         text not null references venues(id),
  state            text not null default 'ACCEPTED' check (state in
                     ('QUOTED','ACCEPTED','NEEDS_SIGNATURE','PLACING','FILLED','PARTIAL','RECONCILED','FAILED','REFUNDING','REFUNDED')),
  quote            jsonb not null default '{}',
  legs             jsonb not null default '[]',   -- [{step, tx, signature, venue_order_id, at}]
  error            text,
  copied_from_user_id uuid references users(id),
  attempts         int not null default 0,
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (user_id, idempotency_key)
);
create index orders_user on orders(user_id, created_at desc);
create index orders_work on orders(state, locked_until) where state in ('ACCEPTED','PLACING','PARTIAL','FILLED','FAILED','REFUNDING');

create table order_events (
  id        bigserial primary key,
  order_id  uuid not null references orders(id) on delete cascade,
  state     text not null,
  detail    jsonb not null default '{}',
  ts        timestamptz not null default now()
);
create index order_events_order on order_events(order_id, id);

create table positions (
  user_id             uuid not null references users(id) on delete cascade,
  market_id           uuid not null references markets(id),
  outcome             text not null check (outcome in ('yes','no')),
  venue_id            text not null references venues(id),   -- sells always go back here
  shares              bigint not null default 0,
  cost_micros         bigint not null default 0,
  realized_pnl_micros bigint not null default 0,
  updated_at          timestamptz not null default now(),
  primary key (user_id, market_id, outcome)
);

-- A resolved position. Winnings are redeemed by the keeper and land in the
-- balance by themselves — there is no claim step for the user.
create table settlements (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  market_id     uuid not null references markets(id),
  outcome       text not null,
  shares        bigint not null,
  cost_micros   bigint not null,
  payout_micros bigint not null,
  won           boolean not null,
  redeem_state  text not null default 'pending' check (redeem_state in ('pending','sent','done','failed')),
  redeem_tx     text,
  seen_at       timestamptz,
  created_at    timestamptz not null default now(),
  unique (user_id, market_id, outcome)
);

create table deposits (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  method        text not null check (method in ('apple_pay','card','crypto')),
  provider      text not null,
  amount_micros bigint not null,
  status        text not null default 'pending' check (status in ('pending','processing','done','failed','expired')),
  payload       jsonb not null default '{}',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table withdrawals (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  to_address    text not null,
  amount_micros bigint not null,
  status        text not null default 'awaiting_signature' check (status in ('awaiting_signature','sent','done','failed')),
  tx            text,
  created_at    timestamptz not null default now()
);

-- ───────────────────────── social ─────────────────────────
create table follows (
  follower_id uuid not null references users(id) on delete cascade,
  followee_id uuid not null references users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (follower_id, followee_id),
  check (follower_id <> followee_id)
);
create index follows_followee on follows(followee_id);

create table copy_rules (
  user_id          uuid not null references users(id) on delete cascade,
  target_id        uuid not null references users(id) on delete cascade,
  per_trade_micros bigint not null,
  per_day_micros   bigint not null,
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  primary key (user_id, target_id)
);

create table posts (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references users(id) on delete cascade,   -- null for system "hot" cards
  kind          text not null check (kind in ('trade','market_created','hot','won')),
  market_id     uuid references markets(id) on delete cascade,
  order_id      uuid references orders(id) on delete set null,
  outcome       text,
  side          text,
  usd_micros    bigint,
  price_micros  bigint,
  body          text,
  source_ref    text unique,          -- dedupe key for tracked-wallet trades (tx signature)
  created_at    timestamptz not null default now()
);
create index posts_recent on posts(created_at desc);
create index posts_user on posts(user_id, created_at desc);

create table comments (
  id         uuid primary key default gen_random_uuid(),
  event_id   uuid not null references events(id) on delete cascade,
  post_id    uuid references posts(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  body       text not null check (length(body) between 1 and 500),
  created_at timestamptz not null default now()
);
create index comments_event on comments(event_id, created_at);

create table reactions (
  post_id    uuid not null references posts(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  emoji      text not null default '🔥',
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

create table notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  kind       text not null,   -- follow_trade | price_move | closing | won | lost | copied | order | market
  title      text not null,
  body       text,
  data       jsonb not null default '{}',
  read_at    timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user on notifications(user_id, created_at desc);

-- Rolling stats used by profile, pick-sharps and leaderboard.
create table user_stats (
  user_id        uuid not null references users(id) on delete cascade,
  period         text not null check (period in ('day','week','season','all')),
  pnl_micros     bigint not null default 0,
  volume_micros  bigint not null default 0,
  wins           int not null default 0,
  losses         int not null default 0,
  roi_bps        int not null default 0,
  top_category   text,
  updated_at     timestamptz not null default now(),
  primary key (user_id, period)
);

-- ───────────────────────── pm-AMM (crew markets) ─────────────────────────
create table pm_amm_markets (
  market_id          uuid primary key references markets(id) on delete cascade,
  creator_id         uuid not null references users(id),
  onchain_address    text unique,
  seed_micros        bigint not null,
  initial_price_bps  int not null,
  resolution_mode    text not null check (resolution_mode in ('oracle','source','manual')),
  resolution_detail  jsonb not null default '{}',
  bond_micros        bigint not null default 0,
  invited            uuid[] not null default '{}',
  proposed_outcome   text check (proposed_outcome in ('yes','no')),
  proposed_evidence  text,
  proposed_at        timestamptz,
  dispute_deadline   timestamptz,
  outcome            text check (outcome in ('yes','no')),
  resolved_tx        text,
  creator_fees_micros bigint not null default 0,
  last_accrue_at     timestamptz,
  create_tx          text,
  created_at         timestamptz not null default now()
);

create table liquidity_positions (
  user_id       uuid not null references users(id) on delete cascade,
  market_id     uuid not null references markets(id) on delete cascade,
  amount_micros bigint not null default 0,
  lp_shares     numeric not null default 0,
  earned_micros bigint not null default 0,
  updated_at    timestamptz not null default now(),
  primary key (user_id, market_id)
);

create table disputes (
  id          uuid primary key default gen_random_uuid(),
  market_id   uuid not null references markets(id) on delete cascade,
  reporter_id uuid not null references users(id),
  bond_micros bigint not null,
  claim       text not null check (claim in ('yes','no')),
  evidence    text,
  status      text not null default 'open' check (status in ('open','upheld','rejected')),
  decided_by  text,
  created_at  timestamptz not null default now()
);

-- ───────────────────────── coverage ─────────────────────────
create table coverage_snapshots (
  id                    bigserial primary key,
  venue_id              text not null references venues(id),
  total_active          int not null,
  indexed               int not null,
  volume_total_micros   bigint not null default 0,
  volume_indexed_micros bigint not null default 0,
  ts                    timestamptz not null default now()
);
create index coverage_recent on coverage_snapshots(venue_id, ts desc);

create table audit_log (
  id       bigserial primary key,
  user_id  uuid,
  actor    text not null,     -- 'executor' | 'keeper' | 'api' | 'admin:<id>'
  action   text not null,
  detail   jsonb not null default '{}',
  ts       timestamptz not null default now()
);
