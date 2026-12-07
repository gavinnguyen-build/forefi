# Open-Meteo: verified notes for settling weather markets

Checked on 2026-12-07 against open-meteo.com pages (source read from the `open-meteo/open-meteo-website` repo: `docs/historical-weather-api`, `docs/historical-forecast-api`, `docs/geocoding-api`, `terms`, `pricing`, `licence`, `lib/components/docs/api-parameters.svelte`), the `open-meteo/open-meteo` repo (`README.md`, `Sources/App/Era5/DownloadEra5Command.swift`), and live calls made at about 04:10 UTC. No keeper code exists yet.

## Access
- Free hosts, no key: `https://geocoding-api.open-meteo.com`, `https://archive-api.open-meteo.com`, `https://historical-forecast-api.open-meteo.com`, `https://api.open-meteo.com`.
- Paid hosts add the prefix `customer-` and the URL parameter `apikey`. Docs: "The server URL requires the prefix `customer-`" and "requests include `&apikey=abc123`". All other parameters and responses are the same.
  - `https://customer-archive-api.open-meteo.com/v1/archive` (live: no key gives 401 `"API key required. Please add &apikey= to the URL."`; a bad key gives 400 `"The supplied API key is invalid."`).
  - `https://customer-historical-forecast-api.open-meteo.com/v1/forecast` (live: 401 without key).
  - `https://customer-api.open-meteo.com/v1/forecast` (named on the pricing page).
  - `https://customer-geocoding-api.open-meteo.com/v1/search` answered **200 without a key** on a live call. Whether geocoding needs a key on paid plans is **UNVERIFIED**.
- Live: sending `apikey=` to the free archive host gives a **303 redirect** to `customer-archive-api…`. Call the customer host directly.
- Env vars we use: `OPEN_METEO_API_KEY` (empty = free host), `OPEN_METEO_ARCHIVE_URL` (default `https://archive-api.open-meteo.com`, paid `https://customer-archive-api.open-meteo.com`), `OPEN_METEO_GEOCODING_URL` (default `https://geocoding-api.open-meteo.com`). Never log the key; it is in the query string, so strip it from logged URLs.
- Free tier rate-limit headers seen live: `X-RateLimit-Limit: 600.0`, `X-RateLimit-Window: 60`, `X-RateLimit-Remaining`, `X-RateLimit-Cost: 1.0`, `X-RateLimit-Reset`.

## Endpoints used
| What | Request | Response |
|---|---|---|
| City → lat/lon/tz | `GET /v1/search?name=Hanoi&count=5&language=en&format=json` (geocoding host). Optional `countryCode=VN`. | `{ results: [{ id, name, latitude, longitude, elevation, feature_code, country_code, country, admin1, admin2?, timezone, population?, ... }], generationtime_ms }` |
| Daily value | `GET /v1/archive?latitude=..&longitude=..&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&daily=temperature_2m_max,precipitation_sum&timezone=<tz>&models=ecmwf_ifs` (archive host) | `{ latitude, longitude, utc_offset_seconds, timezone, timezone_abbreviation, elevation, daily_units: { time: "iso8601", temperature_2m_max: "°C", precipitation_sum: "mm" }, daily: { time: [...], temperature_2m_max: [...], precipitation_sum: [...] } }` |

Geocoding notes:
- `name` is required. `count` default 10, range 1–100 (`count=0` gives 400 `"Parameter count must be between 1 and 100."`). `language` default `en`, lower-case.
- `name` may be `"<place>, <country or admin1>"`, e.g. `Los Angeles, California`.
- No match: HTTP 200 and **no `results` key at all** (`{"generationtime_ms":...}`).
- `population` and `admin2/3` can be missing. Pick by `feature_code` (`PPLC` = capital) and population, and store the chosen `id`, lat/lon and `timezone` on the market at creation.
- Hanoi returned `timezone: "Asia/Bangkok"` (same UTC+7, no DST as `Asia/Ho_Chi_Minh`). Fine for daily boundaries, odd for display.

Archive notes:
- `start_date`/`end_date` are required ISO dates. Docs: "If daily weather variables are specified, parameter `timezone` is required." Live: without it the API still answers, using GMT.
- The response lat/lon is the snapped grid cell (Hanoi 21.0245,105.84117 → 21.05448,105.807106 for IFS; 21.0,105.75 for ERA5). Store it as evidence.
- `models` is not in the archive parameter table on the docs page, but the model list in the page options (`best_match`, `ecmwf_ifs`, `era5`, `era5_land`, `era5_seamless`, `ecmwf_ifs_analysis_long_window`, `era5_ensemble`) works live.
- Daily definitions (docs): `temperature_2m_max` = "Maximum and minimum daily air temperature at 2 meters above ground"; `precipitation_sum` = "Sum of daily precipitation (including rain, showers and snowfall)". "Aggregations are a simple 24 hour aggregation from hourly values."
- **ERA5-Land has no precipitation** (docs table; live `era5_land` gives all-null `precipitation_sum`). Do not use it.

### Time zone trap (DST)
Docs: "The requested timezone's UTC offset at request time is returned as `utc_offset_seconds` and used for ISO 8601 timestamps and daily boundaries throughout the response. Daylight saving time (DST) changes within the requested range are ignored."
- Live: London 2026-07-01 asked in December with `timezone=Europe/London` came back with `utc_offset_seconds: 0` (GMT, not BST). The "day" was shifted by one hour.
- Fix: the keeper computes the city's UTC offset **on the market date** and sends a fixed-offset zone when it differs from today's offset. `Etc/GMT-1` works live (`utc_offset_seconds: 3600`). Note the POSIX sign flip: `Etc/GMT-1` = UTC+1. Half-hour zones have no `Etc/` name (**UNVERIFIED** whether `timezone` accepts other fixed-offset forms); India and similar zones have no DST, so request-time offset is already right for them.
- Always check `utc_offset_seconds` in the response equals the offset we expect; otherwise do not settle.

## Data delay & revisions
Sources behind `/v1/archive` (docs table, "Update frequency"):
| Dataset | Resolution | Delay (docs) |
|---|---|---|
| ECMWF IFS (`ecmwf_ifs`) | 9 km, 2017– | "Every 6 hours with no delay" |
| ERA5 (`era5`) | 0.25° | "Daily with 5 days delay" |
| ERA5-Land (`era5_land`) | 0.1° | "Daily with 5 days delay" (no precip) |
| IFS Assimilation Long-Window | 9 km, 6-hourly | "Daily with 2 days delay" (no precip) |

- Docs: "The default Best Match combines IFS HRES, ERA5 and ERA5-Land seamlessly."
- Code (`DownloadEra5Command.swift`): "6 days delay for ERA5, 2 days for ECMWF IFS". Files already downloaded are skipped unless `--force`, so a day is not re-fetched by the normal job. Whether Open-Meteo later replaces preliminary ERA5 (ERA5T) with final ERA5 is **UNVERIFIED**; their docs never mention ERA5T.

Live test, Hanoi, 2026-11-27 … 2026-12-07, asked on 2026-12-07 ~11:10 local:
- `best_match` (default) and `ecmwf_ifs`: **every day filled, including today (12-07)**. Today's value is partial/forecast data, not a final day. Do not trust it.
- `era5`: filled to 12-01, **null from 12-02** (HTTP 200, `null` in the array). So ERA5 lags about 6 days.
- `best_match` and `ecmwf_ifs` differ by 0.1 °C on some days (11-28: 25.8 vs 25.9; 12-07: 31.2 vs 31.3). Why is **UNVERIFIED**. Pin `models=ecmwf_ifs` so the source is fixed.
- `end_date` after today → **HTTP 400** `"Parameter 'end_date' is out of allowed range from 1940-01-01 to 2026-12-07"`. Which time zone "today" uses is **UNVERIFIED**.

Alternatives (live, same city):
- Historical Forecast API (`historical-forecast-api…/v1/forecast`, same params): same numbers as `ecmwf_ifs`, but it **returns forecast values for future dates** (12-08 filled). Unsafe as a settlement source.
- Forecast API with `past_days=10&forecast_days=1`: same numbers. Docs point to it "for weather information from the previous day". Also mixes forecast; not used.

Recommendation:
- Source: `archive-api` `/v1/archive`, `models=ecmwf_ifs`, one day (`start_date = end_date = market date`).
- Read no earlier than **3 full days after the local date ends** (date D in city time → first read at D+4 00:00 local, about 72 h after the day closes). Reason: the code shows the IFS archive job runs 2 days behind, and the 6-hourly live runs only cover the last hours of D after D+1. 3 days gives one day of margin. The "no delay" claim covers the live runs, not a final value.
- Settle only if the value is non-null and two reads at least 6 h apart give the same number. Store the raw JSON as evidence. Once settled, later changes do not matter.
- If the value is still null at D+10, fall back to `models=era5` (25 km, ~6 days). If both are null by D+14, the market expires (resolve per the generic expiry rule). The ERA5 fallback being equal in spirit is a product call: the grid differs, so values differ (live 11-27: IFS 24.0 vs ERA5 25.1).

## JSON number format
- Temperature: one decimal (`24.0`, `25.8`). Docs: unit `°C`.
- Precipitation: printed with **two decimals** (`0.00`, `0.10`, `1.10`), but docs say "Data is stored with a 0.1 mm precision". So the second decimal is always 0 in practice.
- Missing data is JSON `null`.
- Parse to integer tenths (`round(x * 10)`) or parse the raw token as a decimal string. Compare in integers. "Did it rain" = `precip_tenths >= 1`.

## Errors
Always JSON `{"error": true, "reason": "<text>"}` with HTTP 400 (401 for a missing key on customer hosts). Key order varies (`reason` first on some hosts). Seen live:
- `start_date=2026-13-01` → 400 `"Invalid date"`.
- end before start → 400 `"End-date must be larger or equals than start-date"`.
- future `end_date` → 400 `"Parameter 'end_date' is out of allowed range from 1940-01-01 to 2026-12-07"`.
- `daily=foo` → 400 `"Invalid value: Cannot initialize ForecastVariableDaily from invalid String value foo"`.

## Licensing / commercial use
Forefi is commercial, so **the free API is not allowed in production**.
- Terms, "Non-Commercial Use": "Less than 10'000 API calls per day, 5'000 per hour and 600 per minute." "You may only use the free API services for non-commercial purposes." Table also says "300.000 calls / month".
- Terms, examples of commercial use: "Websites or apps that have subscriptions or display advertisements." "Commercial products or promotional activities."
- Pricing: "A subscription grants a commercial use licence and an API key for the dedicated customer endpoint at customer-api.open-meteo.com." Plans: "Standard: 1M calls/month. Professional: 5M calls/month. Enterprise: 50M+ calls/month."
- Pricing FAQ: "**Historical, climate, ensemble, and satellite radiation APIs require the Professional API Plan or higher.**" So the archive API needs Professional at least.
- Call counting: "Requests for data covering more than 10 weather variables or extending over a period of more than 2 weeks for a single location are considered multiple API calls." One day, two variables = 1 call.
- Plan prices are not in the page source (loaded from Stripe). **UNVERIFIED**.
- Data licence: "API data are offered under Attribution 4.0 International (CC BY 4.0)". "You must include a link next to any location Open-Meteo data are displayed", example: `<a href="https://open-meteo.com/">Weather data by Open-Meteo.com</a>`. The paid terms keep CC BY 4.0 for the data.
- Licence page also credits upstream sources, including "Weather reanalysis ... from Copernicus Climate Change Service C3S", ECMWF (CC-BY) and "Location database from GeoNames (CC-BY)".
- Terms: no warranty on accuracy or availability; liability capped at 12 months of fees (paid). Governing law Switzerland.

## Settlement rule we use
"Resolves YES if Open-Meteo's ECMWF IFS (9 km) daily <max temperature in °C | total precipitation in mm> for <city> (<lat>, <lon>) on <date>, local time (<UTC offset>), is <at or above | strictly above> <threshold>." "Did it rain" = daily precipitation ≥ 0.1 mm. Read at D+3 days after the day ends, as above. Show "Weather data by Open-Meteo.com" with a link next to the market and the result.

## Fixtures
In `services/keepers/test/fixtures/weather/` (raw bytes, captured 2026-12-07):
- `geocoding_hanoi.json`, `geocoding_london.json`: `count=2&language=en`.
- `geocoding_no_results.json`: 200 with no `results` key.
- `archive_hanoi_2026-11-27_2026-12-06.json`: default model, all filled.
- `archive_hanoi_default_includes_today.json`: default model returns a value for today (partial day).
- `archive_hanoi_ecmwf_ifs.json`: `models=ecmwf_ifs`, 11-27 … 12-07.
- `archive_hanoi_era5_null_recent.json`: `models=era5`, null from 12-02.
- `archive_london_2026-07-01_dst_ignored.json`: `Europe/London` gives offset 0 in summer.
- `archive_london_2026-07-01_fixed_offset.json`: `Etc/GMT-1` gives offset 3600.
- `historical_forecast_hanoi.json`: Historical Forecast API, includes a future day.
- `forecast_past_days_hanoi.json`: Forecast API `past_days=10`.
- `error_invalid_date.json`, `error_end_before_start.json`, `error_future_end_date.json`, `error_invalid_variable.json`, `error_geocoding_count.json`, `error_customer_no_apikey.json`.
