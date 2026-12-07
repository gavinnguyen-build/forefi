# FRED (St. Louis Fed): verified notes for settling macro-data markets

Checked on 2026-12-07 against fred.stlouisfed.org/docs/api (series_observations, series, series_release, release_dates, realtime_period, errors, api_key, terms_of_use), the FRED series pages, the FRED/ALFRED public CSV downloads, the FRED release calendar, and federalreserve.gov/monetarypolicy/fomccalendars.htm (last update November 18, 2026). We had **no API key**, so no keyed API call was made. Every value below comes from the public CSV files. No code exists yet.

## Access
- Base URL: `https://api.stlouisfed.org/fred/` (env `FRED_API_URL`).
- **Every request needs `api_key`.** It is "a 32 character lower-cased alpha-numeric string". Without it the API answers **HTTP 400** with JSON (live call, saved as `error_no_api_key.json`):
  `{"error_code":400,"error_message":"Bad Request.  Variable api_key is not set.  Read https:\/\/fred.stlouisfed.org\/docs\/api\/api_key.html for more information."}`
- Get a key: log in at `https://fredaccount.stlouisfed.org`, then request one (docs page `https://fred.stlouisfed.org/docs/api/api_key.html`). The docs say to use a distinct key per application. Keep it in env (`FRED_API_KEY`) and never log it (it is a URL query param, so scrub URLs in logs).
- Rate limit (errors page): "Up to 120 requests per minute are allowed before being served a 429 error code. Not complying with the throttling can result in a temporary block." Other codes: 400, 404, 423, 429, 500.
- Default `file_type` is `xml`. Always send `file_type=json`.
- No-key fallback for tests and spot checks only: `https://fred.stlouisfed.org/graph/fredgraph.csv?id=<ID>&cosd=YYYY-MM-DD` (latest values) and `https://alfred.stlouisfed.org/graph/alfredgraph.csv?id=<ID>&cosd=...&coed=...&vintage_date=YYYY-MM-DD` (values as known on a date; the column is named `<ID>_YYYYMMDD`). These are website download links, not the documented API. In these CSVs a missing value is an **empty field**. `fredgraph.csv` ignores `vintage_date`; use the ALFRED host for vintages.

## Endpoints used
| What | Request | Response |
|---|---|---|
| Value(s) | `GET /fred/series/observations?series_id=DFEDTARU&api_key=…&file_type=json&observation_start=2026-12-10&observation_end=2026-12-10` | `{ realtime_start, realtime_end, observation_start, observation_end, units, output_type, file_type, order_by, sort_order, count, offset, limit, observations: [{ realtime_start, realtime_end, date, value }] }` |
| First release only | same + `output_type=4` (or `realtime_start=realtime_end=<release date>`) | same shape |
| Metadata | `GET /fred/series?series_id=…&api_key=…&file_type=json` | `{ realtime_start, realtime_end, seriess: [{ id, title, observation_start, observation_end, frequency, frequency_short, units, units_short, seasonal_adjustment, seasonal_adjustment_short, last_updated, popularity, notes }] }` (`last_updated` looks like `"2013-07-31 09:26:16-05"`; `notes` is optional) |
| Which release a series is in | `GET /fred/series/release?series_id=…&api_key=…&file_type=json` | `{ realtime_start, realtime_end, releases: [{ id, realtime_start, realtime_end, name, press_release, link }] }` |
| Release schedule | `GET /fred/release/dates?release_id=10&api_key=…&file_type=json&include_release_dates_with_no_data=true&realtime_start=2026-12-01` | `{ realtime_start, realtime_end, order_by, sort_order, count, offset, limit, release_dates: [{ release_id, date }] }` |

Observation parameters (from the docs page): `series_id` (required), `api_key` (required), `file_type` (`xml` default, `json`, `xlsx`, `csv`; csv is a zip), `realtime_start` / `realtime_end` (YYYY-MM-DD, default today; a closed-closed period), `limit` (1–100000, default 100000), `offset`, `sort_order` (`asc` default, `desc`; by observation date), `observation_start` (default 1776-07-04), `observation_end` (default 9999-12-31), `units` (`lin` default, `chg`, `ch1`, `pch`, `pc1` = percent change from year ago, `pca`, `cch`, `cca`, `log`), `frequency` (`d`,`w`,`bw`,`m`,`q`,`sa`,`a`, plus `wef`…; error if higher than native), `aggregation_method` (`avg` default, `sum`, `eop`; only with `frequency`), `output_type` (1 = by real-time period, default; 2 = by vintage, all; 3 = by vintage, new/revised only; 4 = **initial release only**), `vintage_dates` (comma list, instead of a real-time period).

- **`value` is a string** (docs example: `"value": "1065.9"`). `count`, `offset`, `limit`, `output_type` are numbers. The docs JSON example is saved as `docs_example_observations.json`.
- Missing value marker in the API: `"."`. **UNVERIFIED** – not stated on the docs pages we read. Treat both `"."` and `""` as "no value".
- `release/dates`: the docs say the default `include_release_dates_with_no_data=false` "excludes future release dates". So `true` should return future dates. They also warn that release dates "do not necessarily represent when data will be available on the FRED or ALFRED websites". **UNVERIFIED** live (no key).
- Release ids (from series pages): FOMC Press Release = 101, Consumer Price Index = 10, Employment Situation = 50, Gross Domestic Product = 53.

## Series we offer
Current values as of the 2026-12-07 CSV pull. Timing comes from the FRED release calendar ("All times are US Central Time").

| id | title | units | frequency (obs `date`) | release timing | decimals | latest |
|---|---|---|---|---|---|---|
| `DFEDTARU` | Federal Funds Target Range - Upper Limit | Percent, NSA | Daily, 7-Day (every calendar day, weekends too) | Updated daily. The page showed "Updated: Dec 6, 2026 7:01 AM CST" for obs 2026-12-06 (a Sunday). New level appears on **meeting day + 1** (see below) | 2 | 2026-12-06: **4.00** |
| `DFEDTARL` | Federal Funds Target Range - Lower Limit | Percent, NSA | Daily, 7-Day | same | 2 | 2026-12-06: **3.75** |
| `CPIAUCSL` | CPI-U: All Items in U.S. City Average | Index 1982-1984=100, **SA** | Monthly (`date` = first of month) | ~10th–14th of next month, 7:30 am CT. Next: 2026-12-10 (Nov data) | 3 | 2026-10-01: 337.476 |
| `CPIAUCNS` | CPI-U, not seasonally adjusted | Index 1982-1984=100, NSA | Monthly | same release | 3 | 2026-10-01: 337.511 |
| `UNRATE` | Unemployment Rate | Percent, SA | Monthly (first of month) | Employment Situation, 7:30 am CT. Usually the first Friday, but not always (2026: Wed Feb 11, Thu Jul 2) | 1 | 2026-11-01: 4.0 (released 2026-12-04) |
| `PAYEMS` | All Employees, Total Nonfarm | Thousands of Persons, SA | Monthly | Employment Situation | 0 | 2026-11-01: 159209 |
| `A191RL1Q225SBEA` | Real Gross Domestic Product | % change from preceding period, SAAR | Quarterly (`date` = first day of quarter) | GDP release. Next: 2026-12-23 | 1 | 2026-07-01 (Q3): 4.3 |
| `GDP` | Gross Domestic Product (nominal) | Billions of $, SAAR | Quarterly | same | 3 | 2026-07-01: 33056.203 |

- **October 2025 is missing** for CPIAUCSL, CPIAUCNS, UNRATE (empty in the CSV). Because the base month is missing, the FRED `pc1` value for **2026-10-01 is also missing**. Never list a market whose value or base month has no data.
- Upcoming: CPI on 2026-12-10. Employment Situation on 2026-12-04 was the last one listed for 2026; the series page says "Next Release Date: Not Available".

### CPI YoY: do not use `units=pc1` as is
- The graph CSV `pc1` gives **5 decimals**, e.g. CPIAUCSL 2026-09-01 = `3.71725` (= 336.298 / 324.245 − 1, rounded). The API's `pc1` precision is **UNVERIFIED** (no key).
- The BLS headline "CPI YoY" uses the **NSA** index and is quoted to **1 decimal**. CPIAUCNS 2026-09-01: 336.940 / 324.800 − 1 = 3.7377% → **3.7**.
- CPIAUCSL (SA) is **revised**: in the 2026-01-13 vintage, 2025-09 was 324.368; today it is 324.245. CPIAUCNS was **not revised** in the same check (all of 2025-06..12 identical).
- **Recommendation:** read the two **index levels** of `CPIAUCNS` (`units=lin`, first release), parse them as integers in thousandths, and compute YoY ourselves. Use integer math and an explicit rounding rule written in the market text, for example "round half up to 1 decimal". Then compare the result as a decimal string with the threshold.

## Reading the value for a date
**Fed funds target (DFEDTARU / DFEDTARL).** Notes: "The data updated each day is the data effective as of that day." The new range takes effect the day **after** the FOMC decision. Evidence from the CSV and FOMC calendar:

| FOMC meeting | last old value | first new value (upper) |
|---|---|---|
| 2025-09-16/17 | 2025-09-17: 4.50 | **2025-09-18: 4.25** |
| 2025-10-28/29 | 2025-10-29: 4.25 | **2025-10-30: 4.00** |
| 2025-12-09/10 | 2025-12-10: 4.00 | **2025-12-11: 3.75** |
| 2026-09-15/16 | 2026-09-16: 3.75 | **2026-09-17: 4.00** (a hike) |

There were no changes at the other 2026 meetings. The ALFRED vintages show when FRED published each value. In vintage 2025-12-10 the 12-10 value is still 4.00. In vintage 2025-12-11 the 12-11 value is 3.75. The same pattern holds for 2026-09-16 and 2026-09-17. So the new level is **published on day D+1**, together with the D+1 observation (around 7 am CT, going by the one "Updated" time we saw). **UNVERIFIED:** the exact time of day. Unscheduled (emergency) moves would show up the same way.

Rule: for "after the FOMC meeting ending on D", read the observation dated **D+1**. Read it no earlier than D+1 at 12:00 UTC. Retry until it exists.

**FOMC dates** (federalreserve.gov; "Each meeting date is tentative until confirmed at the meeting immediately preceding it"):
- 2026: Dec **8–9** (SEP meeting). The decision is on 2026-12-09, so read DFEDTARU for **2026-12-10**. Current range: 3.75–4.00.
- 2027: Jan 26–27, Mar 16–17, Apr 27–28, Jun 8–9, Jul 27–28, Sep 14–15, Oct 26–27 (labelled "Monetary Policy Strategy Meeting"), Nov 16–17. The page lists **no December 2027 meeting**. The next one listed is Jan 25–26, 2028.

**Monthly and quarterly series.** FRED's default is "today's" vintage, so revisions change old values. UNRATE first-release vs latest differ: in vintage 2025-07-03, Feb 2025 was 4.1 and May 2025 was 4.2; today they are 4.2 and 4.3. Settle on the **first release**:
- `output_type=4` ("initial release only"), with `observation_start=observation_end=<period>`. Or
- `realtime_start=realtime_end=<scheduled release date>` and check that the returned observation's `realtime_start` equals that date.
- Store the returned `realtime_start` as evidence. **UNVERIFIED** live (no key). We confirmed the vintage behaviour only through the ALFRED CSV.

## Terms
From the FRED API Terms of Use (`https://fred.stlouisfed.org/docs/api/terms_of_use.html`):
- **Prohibition, read before launch:** "You may not … Use FRED® API for any application, product, service, or material that constitutes, promotes or is used in connection with: … **gambling** …". A prediction-market settlement keeper may fall under this. **This needs legal review before we use the API in production.** A fallback is to read the primary public-domain sources directly: BLS for CPI and jobs, federalreserve.gov for the target range.
- Required notice: "This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis." Place it prominently.
- Apps for other users must show users the link to the Terms of Use. Our own terms must say that users agree to be bound by them.
- Do not use "FRED", "ALFRED" or "Federal Reserve Bank" in a hostname. Do not use their logo. Do not imply endorsement. Do not replicate the FRED user experience.
- Third-party data: "Copyrighted series contain the word 'Copyright' in their notes." None of our series has it. Every series page above shows "**Public Domain: Citation Requested**". The sources are the Board of Governors for DFEDTAR*, BLS for CPI/UNRATE/PAYEMS, and BEA for GDP.
- Limits: the bank "may impose or adjust the limit … at any time". The documented limit is 120 requests/min. The bank may also end the license at any time.

## Settlement rule we use
"Resolves YES if FRED series S, first release for period X, is [above | below | equal to] T." The keeper reads the observation for date X. For DFEDTARU it reads date D+1 after a meeting ending on D. It uses the first-release value. It rejects `"."` and `""`. It compares the value string with T as exact decimals: parse both into integers scaled to the series' decimals, never use floats, and an equal value is NO for above/below. CPI YoY markets compute the value from CPIAUCNS index levels as described above. If there is no value by the scheduled release + 7 days (for DFEDTARU, D+1 + 3 days), the market waits; then it expires under the standard rule. **UNVERIFIED** policy choice. The evidence goes in `pm_amm_markets.settle_detail`: URL without the key, `realtime_start`, `date`, `value`.

## Fixtures
`services/keepers/test/fixtures/fred/`. All files are the exact bytes served on 2026-12-07. CSV files are trimmed by the request's `cosd`/`coed`, not by editing. "to_latest" means up to the latest observation on 2026-12-07.
- `error_no_api_key.json`: live API response with no key (HTTP 400).
- `docs_example_observations.json`: the JSON example copied **from the docs page** (GNPCA, realtime 2013-08-14). It is not a live call.
- `fredgraph_DFEDTARU_2025-09-01_to_latest.csv`, `fredgraph_DFEDTARL_2025-09-01_to_latest.csv`
- `fredgraph_CPIAUCSL_2024-09-01_to_latest.csv`, `fredgraph_CPIAUCSL_pc1_2025-09-01_to_latest.csv`
- `fredgraph_CPIAUCNS_2024-09-01_to_latest.csv`, `fredgraph_CPIAUCNS_pc1_2025-09-01_to_latest.csv`
- `fredgraph_UNRATE_2025-01-01_to_latest.csv`, `fredgraph_PAYEMS_2025-01-01_to_latest.csv`, `fredgraph_A191RL1Q225SBEA_2024-01-01_to_latest.csv`
- `alfredgraph_DFEDTARU_vintage_{2025-12-10,2025-12-11,2026-09-16,2026-09-17}_from_*.csv`: the D / D+1 publication evidence.
- `alfredgraph_UNRATE_vintage_2025-07-03_2025H1.csv`, `alfredgraph_CPIAUCSL_vintage_2026-01-13_2025H2.csv`, `alfredgraph_CPIAUCNS_vintage_2026-01-13_2025H2.csv`: the revision evidence.
- Still needed once a key exists: real JSON for `series/observations` (lin, `pc1`, `output_type=4`), `series`, `series/release`, and `release/dates` with future dates.
