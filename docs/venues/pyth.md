# Pyth (Hermes): verified notes for settling price-feed crew markets

Checked on 2026-12-07 against docs.pyth.network, the published `@pythnetwork/hermes-client@3.1.0` source, and live calls. Code: `services/keepers/src/pyth.ts`.

## Access
- Base URL: `https://hermes.pyth.network` (env `PYTH_HERMES_URL`).
- **An API key is required** (since 2026-08-26). Send `Authorization: Bearer <PYTH_API_KEY>`. Without it Hermes answers **401** (we saw this on a live call). Get a key from Pyth; keep it in env and never log it.
- Alternative endpoint listed by Pyth, same API: `https://pyth.dourolabs.app/hermes`.

## Endpoints used
| What | Request | Response |
|---|---|---|
| Feed id for a symbol | `GET /v2/price_feeds?query=BTC&asset_type=crypto` | `[{ id, attributes: { symbol: "Crypto.BTC/USD", base, quote_currency, ... } }]` |
| Price at a time | `GET /v2/updates/price/{publish_time}?ids[]=<id>&parsed=true` | `{ binary: {...}, parsed: [{ id, price: { price, conf, expo, publish_time }, ema_price, metadata }] }` |

- `price` and `conf` are **int64 decimal strings**, `expo` is an int (for example -8), and `publish_time` is unix seconds.
- The real value is `price × 10^expo`. We parse into `bigint` and compare in integers (`comparePrice`). Floats are never used.
- The timestamp endpoint returns the update published **at or after** the requested time. We accept it only when `|publish_time − t| ≤ 60 s`; otherwise the market waits and then expires (D2).
- 404 means no update for that time; the code treats it as "no price yet".

## Feed ids (no `0x`), checked with `/v2/price_feeds`
| Symbol | Feed id |
|---|---|
| Crypto.BTC/USD | `e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43` |
| Crypto.ETH/USD | `ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace` |
| Crypto.SOL/USD | `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d` |

Other USD crypto symbols are looked up by name with the first endpoint. Only `*/USD` feeds are accepted.

## Settlement rule (what the market text promises)
"Resolves YES if the Pyth X/USD price published for <time> is strictly above $L." We use the aggregate price, not the EMA. A price equal to the level resolves NO. With no usable price by `resultBy` + 24h, the market resolves NO (expiry). The evidence is stored in `pm_amm_markets.settle_detail`.

## Curated feeds for crew markets (D6, checked 2026-12-07)
The create flow offers only the feeds in `apps/api/forefi_api/services/crew_data/prices.py`: BTC, ETH, SOL, XRP, DOGE, BNB (`Crypto.*/USD`), AAPL, TSLA, NVDA, MSFT, AMZN, GOOGL, META, SPY, QQQ (`Equity.US.*/USD`), XAU, XAG (`Metal.*/USD`), EUR/USD, GBP/USD, USD/JPY (`FX.*`). Every id was read live from `GET /v2/price_feeds?query=<SYM>&asset_type=<crypto|equity|metal|fx>`. That metadata call **answers without a key**.
- Each feed carries `attributes.schedule`, e.g. `America/New_York;0930-1600,0930-1600,0930-1600,0930-1600,0930-1600,C,C;1225/C,1127/0930-1300`. The fields are the zone, then Mon…Sun hours (`O` open all day, `C` closed, `HHMM-HHMM&…`), then `MMDD/<hours>` holiday overrides. The API refuses a read time outside the schedule, with a 2-minute margin, because Hermes would have no price within 60 s and the market could only expire.
- Fixtures: `apps/api/tests/fixtures/pyth/pf_equity_AAPL.json`, `pf_metal_XAU.json`, `pf_fx_EUR.json`.
- New specs store `feedId` and `at`. The keeper reads that feed at `at`; older rows fall back to a symbol lookup at close.
