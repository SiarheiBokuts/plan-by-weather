# Open-Meteo findings

Checked against the live API on 2026-11-10 while planning. Raw responses are the recorded fixtures in `test/fixtures/`.

## Limits (free tier)

600 calls/min, 5,000/hour, 10,000/day, 300,000/month; non-commercial use only; no uptime guarantee. Source: open-meteo.com/en/pricing. Responses include `X-RateLimit-Limit`, `-Remaining`, `-Cost`, `-Window` (the window seen was 60 s).

## What a request costs

Measured through the `X-RateLimit-Cost` header on the forecast API:

| Request | Cost |
|---|---|
| 1 location, 4 daily variables | 1.0 |
| 1 location, 4 daily variables + hourly `snow_depth` | 1.0 |
| 3 locations in one request | 3.0 |
| 10 locations in one request | 10.0 |
| 1 location, 16 forecast days (one variable) | 1.0 |
| 1 location, 12 daily variables + 2 hourly variables | 1.4 |

**Cost is per location, not per request.** Batching cities into one request saves HTTP round trips, not quota. Cost grows with the number of variables, so request only what the scorers use. On 2026-11-10 the marine API returned no rate-limit headers; it does now (see the check of 2026-11-30 below). Open-Meteo's terms say limits are applied "by IP addresses and application" and its pricing FAQ says one API call "typically corresponds to one HTTP API request"; nothing exempts the marine API. **We assume marine calls count against the same allowance** (the cautious reading), which is why inland cities skip them after the first check.

Version one makes one call per location. Batching is listed as a future improvement (useful for a background refresh job).

### What one request costs us (checked 2026-11-30)

**How it was checked:** the calls were made **by the service's own client** (`open-meteo.client.ts`), so the URLs and parameters are exactly the ones the service sends, with **7 forecast days**. Only the response headers were recorded.
`X-RateLimit-Cost` is the price of that request; `X-RateLimit-Remaining` is what is left of the 600 per minute.

**The three requests we send** (Innsbruck; Biarritz for waves):

```
geocoding  https://geocoding-api.open-meteo.com/v1/search?name=Innsbruck&count=5&language=en

forecast   https://api.open-meteo.com/v1/forecast?latitude=47.26266&longitude=11.39454
           &daily=temperature_2m_max,temperature_2m_min,apparent_temperature_max,precipitation_sum,precipitation_probability_max,
                  snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,weather_code,sunshine_duration,uv_index_max,cloud_cover_mean
           &hourly=snow_depth&forecast_days=7&timezone=auto

marine     https://marine-api.open-meteo.com/v1/marine?latitude=43.48012&longitude=-1.55558
           &daily=wave_height_max,wave_period_max&forecast_days=7&timezone=auto
```

**Result**, six calls in a row:

| # | Request | HTTP | Cost | Remaining |
|---|---|---|---|---|
| 1 | geocoding | 200 | **not reported** | not reported |
| 2 | forecast | 200 | **1.3** | 598.7 |
| 3 | marine | 200 | **1.0** | 599.0 |
| 4 | marine | 200 | **1.0** | 598.0 |
| 5 | marine | 200 | **1.0** | 597.0 |
| 6 | forecast | 200 | **1.3** | 597.4 |

**What it means:**

- A forecast request costs **1.3**, a marine request **1.0**. Geocoding does not say; we assume **1**.
- So the first request for a new city (all three) costs about **3.3**; a later refresh costs **1.3** inland and **2.3** on the coast.
- Forecast and marine have **separate per-minute counters**: between calls 2 and 6 the forecast counter dropped by exactly its own 1.3 (598.7 to 597.4), although three marine calls were made in between.
- **Not checked:** whether the **daily** allowance (10,000) is shared; the headers do not show it. We assume it is.

## Geocoding

- Results are relevance-ranked (population-weighted). "Paris" returns France first, then Texas and Tennessee.
- `countryCode` (ISO alpha-2) narrows results; "Paris" + `US` returns Texas first.
- **The geocoder matches names in the language it is asked to answer in.** "Минск" with `language=ru` finds Minsk, Belarus first; with `language=en` it finds only a village called Minskoye in Russia (samples: `geocoding-minsk-ru.json`, `geocoding-minsk-en.json`). "Москва", "Гродно" and "Париж" behave the same. Ukrainian ("Київ") and Belarusian-only ("Мінск") spellings are not found in either language.
- Local and alternate spellings work ("Минск" gives Minsk BY, "Munchen" gives Munich). Matching is by prefix ("Lond" gives London).
- One character or gibberish returns `{"generationtime_ms": ...}` with **no `results` field**, not an error.
- Results include non-city features (an airport next to Zermatt, tiny hamlets); filter on feature code `PPL*`.
- Each result has id, coordinates, elevation, time zone, country code, region, population.

## Forecast

- `daily` block has temperature, apparent temperature, precipitation (sum and probability), snowfall, wind and gusts, weather code, sunshine duration (seconds), UV, cloud cover mean. Wind is km/h.
- `snow_depth` exists only as `hourly` (168 values for 7 days); aggregate it ourselves.
- `timezone=auto` makes `daily.time` local dates of the location.

## Marine

- Separate host (`marine-api.open-meteo.com`).
- Inland points answer **HTTP 200 with all-null arrays** (see `test/fixtures/marine/munich-inland.json`), not an error.
- Coastal requests are snapped to the nearest sea point (Biarritz 43.48 became 43.54).
