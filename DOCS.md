# Sri Lanka Water Levels — data & architecture

This doc explains the two things this repo sits on top of:

1. The Sri Lanka Department of Irrigation's public ArcGIS feature services.
2. The Next.js app + MCP server that surface them.

---

## 1. The ArcGIS dataset

The SL Dept of Irrigation publishes its hydrology data as a set of
[ArcGIS feature services](https://services3.arcgis.com/J7ZFXmR8rSmQ3FGf/arcgis/rest/services).
There is no API key, no documentation page, and no rate-limit guarantee —
but the endpoints are fully open and CORS-enabled, which is enough.

### Layers this app reads

| Service                                 | What it holds                                                |
|-----------------------------------------|--------------------------------------------------------------|
| `hydrostations/FeatureServer/0`         | Station catalogue: `station`, `basin`, `latitude`, `longitude`. |
| `gauges_2_view/FeatureServer/0`         | Every reading from every gauge: `gauge`, `basin`, `water_level`, `rain_fall`, `CreationDate`, `alertpull`, `minorpull`, `majorpull`. |

| `Flood_Map/FeatureServer` (build time only) | Official maps of 17 past floods, one layer group per event (`Flooding_area` = "Kelani Ganga Flood 2016 Major", "Kalu Ganga Flood 2017" ...): River_Basin, Flood Inundation Area, Flood_Inundation_DSD, Flood_Inundation_GND (`gnd_name`, `dsd_name`, `district_n`). SR 5234, query with `outSR=4326`. |

**Official flood map (`Flood_Map`).** Static (last edited Dec 2025), so it is read once by
`node scripts/build-flood-map.mjs` into `lib/model/flood-map.json` (170 KB: event list with DSD names and mapped km²,
plus every GN division any event's extent touches, as name / DSD / district / centroid / equal-area radius; no polygons).
The script finds layers by their `Flooding_area` value, not by id (layer 85 is a combined DSD layer for all events, and
names a "Kelani Ganag Flood 2016 Minor" with no extent: dropped). Kelani has three events: 1989 critical, 2012 minor,
2016 major. `lib/floodMap.ts` serves it to `app/flood/OfficialFloodMap.tsx`: town pages list the GN divisions around the
town (centroid within 2 km, or within the division's own radius + 0.5 km) with the flood years; river pages list each
event with its DSD areas. Wording: "where a past flood reached, not a flood now", credited "Flood maps: Irrigation
Department of Sri Lanka". It never sets a verdict. Re-run the script only if the service changes.

A bunch of *other* layers exist on the same server (`24hr_rainfall`,
`river_basins`, reservoirs, sluices, canals, soil maps, admin boundaries) — we don't
use them yet but they're available under the same query pattern.

### How a query looks

Every layer follows the same `/query` pattern. The interesting params:

```
…/<service>/FeatureServer/<layerId>/query
  ?where=<SQL-ish predicate>
  &outFields=<comma list, or *>
  &orderByFields=<field ASC|DESC>
  &resultRecordCount=<n, default 2000, hard cap ~32000>
  &returnGeometry=false
  &f=json|geojson|csv|pbf
```

Examples we actually use:

```
# Every Kelani Ganga gauge with coords
hydrostations/FeatureServer/0/query
  ?where=basin LIKE 'Kelani Ganga%'
  &outFields=station,basin,latitude,longitude
  &f=json

# Last few days of readings for one station
gauges_2_view/FeatureServer/0/query
  ?where=gauge='Nagalagam Street'
  &outFields=*
  &orderByFields=CreationDate DESC
  &resultRecordCount=2000
  &f=json

# Bulk pull readings for every station in a basin in one shot
gauges_2_view/FeatureServer/0/query
  ?where=gauge IN ('Norwood','Kithulgala','Holombuwa', …)
  &outFields=*
  &orderByFields=CreationDate DESC
  &resultRecordCount=4000
  &f=json
```

### Gotchas

These cost real debugging time. Worth writing down:

- **No unit metadata anywhere.** Neither the service definition nor the
  field aliases name a unit. Locals know that Kelani Ganga gauges report
  in **feet** while many others are in **metres**. We strip the explicit
  "m" suffix from the UI to avoid lying. If you need a unit, ask a human.

- **Trailing whitespace in basin names.** `hydrostations` returns
  `"Kelani Ganga     "` (with trailing spaces). Always `LIKE 'Kelani Ganga%'`
  rather than `= 'Kelani Ganga'`, or `.trim()` before comparing.

- **`CreationDate` is epoch milliseconds.** Not ISO, not seconds. Pass to
  `new Date(ms)` and convert to `Asia/Colombo` for display.

- **`rain_fall` is often `null`.** Many gauges don't have a rain sensor.
  Null means *not measured here*, not zero.

- **Rate limits exist but aren't documented.** Repeated queries (≥1/s)
  start returning `{"error": {"message": "Unable to perform query. Too
  many requests."}}`. Cache hard.

- **Identity quirks.** Some "stations" in `hydrostations` don't appear in
  `gauges_2_view` (or only do so intermittently). If you want a "live
  stations" list, filter to those with at least one recent reading.

- **Date filters in `where=`** use ArcGIS's odd SQL dialect:
  `CreationDate BETWEEN CURRENT_TIMESTAMP - 4 AND CURRENT_TIMESTAMP`
  works (the "- 4" is interpreted as days). For explicit bounds:
  `timestamp '2026-05-17 18:30:00'`.

- **Result paging.** A single query caps at `resultRecordCount` features
  (max ~32000). For more, paginate with `&resultOffset=` and watch
  `exceededTransferLimit` in the response.

---

## 2. The app

### Stack

- **Next.js 16** (App Router, Turbopack, React Server Components).
- **Tailwind v4** for styling, **lucide-react** for icons, **Recharts** for
  the main time-series chart. Basin-flow sparklines are hand-rolled SVG.
- **mcp-handler** for the `/mcp` MCP server route.
- No DB, no auth, no env vars. The ArcGIS endpoints are the source of truth.
- Deployed on Vercel; production at <https://waterlevels.lk>.

### File layout

```
app/
  page.tsx              Server entry: cookies + station list + Suspense fan-out
  layout.tsx            Metadata + fonts + html shell
  error.tsx             Route-level error UI (retry button)
  StationPicker.tsx     Client: <select> + useTransition + cookie write
  StationCard.tsx       Server: status pill, threshold stat grid, chart
  StationCardSkeleton.tsx
  LevelChart.tsx        Client: Recharts line + threshold reference lines
  BasinFlow.tsx         Server: upstream→downstream strip + sparklines
  mcp/route.ts          MCP server (Streamable HTTP, mounted at /mcp)
lib/
  arcgis.ts             All HTTP to ArcGIS. Typed. ISR-cached at 60s.
  basinOrder.ts         Canonical station ordering per known basin.
```

### What the page does in one request

```
URL: /?station=Hanwella
                │
                ▼
app/page.tsx (RSC)
  ├─ cookies()                        → last-seen station
  ├─ fetchStations()                  → station list (cached 60s)
  └─ <Suspense key="Hanwella">
       └─ <StationCard stationName="Hanwella" />
            └─ fetchStationData(...)  → readings + thresholds
     <Suspense key="flow-Hanwella">
       └─ <BasinFlow basin="Kelani Ganga" selectedStation="Hanwella" />
            └─ fetchBasinSnapshot(...) → all Kelani gauges in 1 bulk query
```

When the picker changes the station:

```
StationPicker.onChange
  ├─ document.cookie = sl_station=…    (so refresh / direct-load remembers)
  └─ startTransition(() => router.push(`/?station=…`))
       ↓
  Suspense keys change
  → StationCardSkeleton + BasinFlow re-mount
  → server re-renders, new RSC HTML streams in
```

### Why Suspense + a key

`useTransition` alone keeps the old UI on screen during the navigation.
A `key={station}` on `<Suspense>` makes React tear down the subtree as
soon as the URL changes, showing the skeleton during the round-trip.
Cheap pattern, big perceived-speed win.

### Remembering the last station

There's no DB and no localStorage flash. The picker writes a one-year
cookie (`sl_station=…`) on change. The server reads that cookie on the
next request, and if `?station=` is absent it falls back to the cookie
value, then to a hardcoded `DEFAULT_STATION`. Result: refresh / direct
URL load returns to wherever you left off, with no client-side hop.

### Caching

Every ArcGIS call goes through `fetch(url, { next: { revalidate: 60 } })`,
so the Next ISR layer collapses concurrent users hitting the same station
into one upstream request per minute. This is what keeps us under the
ArcGIS rate limit at zero ops cost.

### `lib/arcgis.ts` API

```ts
fetchStations(): Promise<Station[]>
fetchStationData(stationName: string, days = 4): Promise<StationData>
fetchBasinSnapshot(basinName: string): Promise<BasinStation[]>
statusFor(level, thresholds): { label, tone }
```

Shapes:

```ts
Station        = { basin, station }
StationData    = { station, basin, thresholds, readings, latest }
BasinStation   = { station, basin, latitude, longitude,
                   latest, prior, thresholds, trend24h }
thresholds     = { alert, minor, major }   // any may be null
Reading        = { ts, water_level, rain_fall }
```

### Upstream → downstream ordering

`lib/basinOrder.ts` holds a small table of canonical orderings:

```ts
BASIN_ORDER = {
  "Kelani Ganga": [
    "Norwood", "Kithulgala", "Holombuwa", "Deraniyagala",
    "Glencourse", "Hanwella", "Nagalagam Street",
  ],
}
```

For basins not in the table we fall back to **longitude descending**
(east first), which works because most SL rivers flow east-to-west off
the central highlands to the sea. It's a rough heuristic — fine for a
UI hint, not for analytics.

### The "wave incoming" insight

In `BasinFlow.buildWaveInsight`:

1. Compute `ratePerHour` (level / hour) for every station from
   `latest` vs `prior` (~3h ago) reading.
2. If any upstream station is rising at > 0.05 unit/h **and** the
   selected station's rate is < 60% of that, surface a banner.

It's a heuristic flag, not a forecast. The thresholds were picked by
eye and would need per-basin tuning to be more than a hint.

### Status thresholds

Each reading row carries three numbers — `alertpull`, `minorpull`,
`majorpull` — published by Irrigation per gauge. `statusFor()` maps
the latest level against them:

```
level ≥ majorpull   → "Major flood"   (red)
level ≥ minorpull   → "Minor flood"   (orange)
level ≥ alertpull   → "Alert"         (yellow)
otherwise           → "Normal"        (green)
```

The same logic powers the colour dots in `BasinFlow` and the status
pill on `StationCard`.

### The forecast (`lib/forecast.ts`, `lib/weather.ts`, `lib/model/`)

Every gauge with a rain grid (18 basins) and a fitted model that beat
"level stays put" in leave-one-day-out testing gets a 1/3/6/12/24 h forecast (30 gauges as of 2026-10-22; the rest are
labelled "trend only" and the note names the measured reason, e.g. "no more accurate than 'level stays put' at any
horizon", or "too few readings"). Horizons without skill ship as persistence with the observed change distribution as the
band, so every fitted gauge has a 24 h range. Catchment rain is the area average over the grid cells of the sub-catchment
upstream of the gauge (`lib/model/catchments.json`, built by `scripts/build-catchments.mjs` from the Irrigation Department
`river_basins` polygons: a 0.075-0.15 deg lattice, "upstream" = not nearer the river mouth than the gauge; approximate).
For topmost gauges it is the only upstream signal. Leaders and lags per gauge come from
`scripts/derive-configs.mjs` (lagged cross-correlation) into `scripts/station-configs.json`. For each
station and horizon a ridge regression predicts the change in level from the gauge's own 3 h change,
lagged changes at upstream "leader" gauges (Glencourse leads Hanwella by ~3 h, Deraniyagala/Kithulgala by
8-9 h) and catchment rain in a window that mostly lies in the future (so it is fed Open-Meteo forecast
rain, with ECMWF ensemble members at the 10th/50th/90th percentile of 24 h rain as scenarios). The
band is a split-normal built from leave-one-day-out residual quantiles, inflated while the archive is
short, widened for model disagreement and a floor that grows with horizon, mixed over the rain scenarios;
threshold-crossing probabilities come from the same mixture. GloFAS (6 h cache) only ever raises an
"elevated outlook" flag when its 7-day ensemble maximum passes the p95 for the main-stem cell. Coefficients
live in `lib/model/coefficients.json`, produced by `node scripts/fit-forecast.mjs` from the `data` branch
(refit weekly and commit); `node scripts/backtest-forecast.mjs` scores them against "level stays put".
Rules enforced in code (see the header of `lib/forecast.ts`): forecasts are "experimental" with probabilities
capped at 90% until the archive spans a monsoon season (150 days); "likely" needs >= 50%, "possible"
20-50%; an arrival time needs two adjacent horizons to agree; a stale gauge gives no forecast, and a stale
leader or failed rain fetch is named on the page, widens the band and drops the arrival time.
**Sensor-glitch filter for forecast inputs (added 2026-10-29; `lib/readingQc.mjs`, `qcSnapshot` in `lib/forecast.ts`, `node --experimental-strip-types --no-warnings scripts/reading-qc.test.mts`).**
Scoring the forecasts of 28 Oct showed gauge glitches feeding the models: Ellagawa read 21.78 ft for one hour between about 34.3 ft, one-reading spikes at Hanwella, Wellawaya and Katharagama, a two-reading
spike at Pitabeddara, and stuck sensors (Ampara 35 h, Mapitigama 29 h, Baddegama 13 h). `makeForecast` now cleans every gauge's `trend24h` once, before the models, the trend forecast and the rain helpers read it:
one or two consecutive readings more than 2 ft from both neighbours (which agree within 1 ft, within ~1.6 h a step) and an identical value held 12 h or more (first reading kept; only if the gauge was moving, range >= 0.15 ft over the 12 h before, after spikes are removed, or the run lasts 36 h or more, so calm low-flow rivers are not starved) have their LEVEL set to null (rain is kept).
The newest reading is never removed (a real flash rise must show); if it jumps more than 3 ft from a settled river (`latestLooksOdd`) the gauge's own forecast adds a note and widens 20%; status, wording and headline are unchanged
(a real flash rise must keep its warning). Forecast inputs only: the level shown, the official step, verdicts, the sticky bar and push still use the readings as reported. Replay on the 22-29 Oct archive: 416 readings flagged on 59 gauges (18 spikes, 6 stuck runs), all the 28 Oct cases found except Mullamunai Bridge (calm before it froze for 13 h: no range rule can tell it from calm water).

**Limits:** the first fit used 8 days, one rain event and no flood, so it under-predicts sharp rises (the
event start by ~1 m), has no skill beyond ~12 h (24 h ships as persistence blended with the 12 h outlook),
and knows nothing about dam releases or tides (Nagalagam Street is tidal). Treat it as a heads-up, not a warning;
official flood warnings come from the Department of Irrigation and the Disaster Management Centre.
**Gauge-only 1 / 3 / 6 h model (added 2026-10-24; `lib/model/gaugeModel.mjs`, `lib/model/gauge-model.json`,
`node scripts/fit-gauge-model.mjs`, `node --experimental-strip-types scripts/gauge-model.test.mts`).** The first live
check (516 forecasts, 22-24 Oct) showed the rain-ridge next hour barely beat "no change" (0.10 vs 0.12 ft) and the
trend-only gauges were worse (0.38 vs 0.32 ft). The fix was more history, not more inputs: the fit script merges our
archive with the hourly feed scraped by github.com/nuuuwan/lk_irrigation (MIT; 2025-11-23 on, ~8,000 readings per gauge,
metres, converted back to feet for ft gauges) = 11 months including the Nov-Dec 2025 floods. Per gauge and horizon it
fits a least-absolute-deviation (IRLS ridge) regression of the level change on the gauge's own 1/2/3/6/12 h changes, its
level against the last-12-h mean, the 1/3/6 h changes at the other gauges on the river, and (only where it wins by 5% in
CV: Nagalagam Street, Peradeniya, Putupaula, Thalgahagoda) a harmonic tide term (M2 S2 N2 K1 O1, fixed periods). The
80% range is the empirical 10/90% quantile of the cross-validated residuals in three volatility bins (recent hourly
movement), widened 15% in `lib/forecast.ts` (`GM_WIDEN`). Horizons that do not beat "level stays put" by 3% in BOTH the
blocked CV and the holdout ship as persistence with the empirical range (never an extrapolated trend). Trend-only gauges
now use it too (1 h, with a range). It replaces the rain-ridge point and range at 1/3/6 h where it is skilled (or where
the rain-ridge horizon was already persistence). Since 2026-10-26 the storm-aware version (below) also replaces the rain-ridge at 12/24 h.
*Backtest, not live results (the last 60 days held out, never used to fit or choose; mean over gauges of MAE in each
gauge's own unit, 36 gauges, 30 of them the previously fitted ones):* next hour error 0.027 vs 0.040 for "no change" (-32%;
the old model structure re-scored the same way: -10%), 3 h -25%, 6 h -21%; 80% range covers 79% (83% with the 15% widening)
and is about 0.07 m wide at 1 h (was ~0.25 m); rising / falling called right in 54% of the hours that really moved at 1 h
(always saying "steady" scores 0% there). 31 of 36 gauges are skilled at 1 h, 23 at 3 h, 21 at 6 h; Hanwella -69%,
Nagalagam Street -61% (tide), Glencourse -47%. Not skilled: Horowpothana, Katharagama, Kuda Oya, Thaldena, Yaka Wewa and
the sparse gauges Weraganthota, Thanthirimale, Galgamuwa. Catchment rain (Open-Meteo historical forecasts) was tested as an extra
feature: it changed the 1 h error by < 1% and 6 h by ~1%, so it is not in this model; satellite (GSMaP) rain has only
3 days of archive and was not testable. Live accuracy is now automatic: `.github/workflows/accuracy-snapshot.yml` (every 3 h) runs `scripts/accuracy-snapshot.mjs`, which scores the
D1 prediction log (per horizon 1/3/6/12/24 h, all gauges and per gauge, last 30 days and since launch, split into `model` = issued since the
gauge-only model went live 24 Oct, `model-early` and `trend`, with the "no change" baseline) into `accuracy/latest.json` on the `data` branch.
`lib/accuracy.ts` reads it (1 h cache, 1.5 s time box, fails soft) for About #next-hour, /data, llms.txt, llms-full.txt, the MCP
`get_next_hour_forecast` and the small line under each gauge chart (hidden below 10 checks). Refit: `git fetch origin data`, then the script (about a minute), commit the JSON.
`snapshot.mjs` also archives hourly catchment rain and daily GloFAS discharge to `rain/` and `glofas/` on
the `data` branch so later refits can use real history.

#### Storm-aware forecast (v3, added 2026-10-26)

*Owner's question: "weather is the most important factor. A storm like Ditwah forms more rain. Does the prediction take that into
account?"* Honest state before this: the 1/3/6 h model did not use rain (it added < 1% on average, because most hours are calm) and the
12/24 h model (8-day rain ridge, one rain event) was worse than "no change" live (12 h 0.99 vs 0.72 ft, 24 h 1.43 vs 1.13 ft).

**What changed.** (1) `lib/model/storm-model.json` (fitted by `node scripts/fit-storm-model.mjs --rain rain-history.json`, rain from
`node scripts/fetch-rain-history.mjs`, tests `node --experimental-strip-types scripts/storm-model.test.mts`) gives every gauge with a rain grid a
gauge-only 12 h and 24 h model (same recipe as 1/3/6 h) that replaces the old ridge at all horizons it covers. (2) On **storm hours only**
(catchment rain over the last 24 h or forecast for the next 24 h reaches 50 mm) a rain correction is added to the gauge-only answer,
for the gauge/horizons where the leave-one-storm-out test said it helps (7 of 36 gauges at 1 h, 7 at 3 h, 12 at 6 h, 13 at 12 h, 17 at 24 h). It is
one non-negative linear model per horizon shared by all gauges (each gauge's size set by its own typical 24 h swing), on four numbers: rain in the
gauge's routing window (lag from `scripts/station-configs.json`), the same on wet ground (72 h antecedent rain), rain forecast before the horizon,
and the same on wet ground. Calm hours are the gauge-only answer exactly, so they cannot get worse. (3) The storm range is the gauge's own
held-out storm residuals, stretched by one factor per horizon (1.55 / 1.60 / 1.75 / 1.90 / 2.00) until coverage over all storm hours reached 78%, and
its upper end is at least the answer under the heavier ECMWF ensemble rain (p90). (4) The "Heavy rain forecast upstream" warning (below).
Rain for the past 72 h now comes from the same Open-Meteo call (`past_days=4`).

**Backtest (not live results).** 11 months of hourly gauge history (36 gauges with a rain grid, 23 Nov 2025 - 25 Oct 2026). Rain: Open-Meteo Previous
Runs API, observed hourly rain and the forecast made ONE DAY EARLIER for future hours (no hindsight, and a little older than what the site sees live,
so skill is on the cautious side). Gauge-only baseline: blocked 7-fold CV. Storm correction: **leave one storm out** (15 storms at 50 mm: Ditwah 26-29 Nov
2025, 9 Dec, 17 Dec, 5 Jan, 31 Jan, 20 Feb, 7 May, 11 May, 22 May, 27 Jun, 30 Jul (9 days), 20 Sep (5 days), 3 Oct, 12 Oct, 20 Oct), 48 h purged around
the held-out storm. Bands are nested (computed only from the other storms). Mean miss in feet over all gauge-hours (gauges kept in their own unit, then
converted), storm hours = rain over the last or next 24 h >= 50 mm:

| Storm hours, all 36 gauges | 1 h | 3 h | 6 h | 12 h | 24 h |
|---|---|---|---|---|---|
| "No change" miss (ft) | 0.31 | 0.84 | 1.46 | 2.31 | 3.51 |
| Gauge-only model | 0.21 | 0.66 | 1.24 | 2.14 | 3.40 |
| + rain on every gauge (no selection, honest) | 0.21 | 0.66 | 1.25 | 2.03 | 2.93 |
| Shipped (rain only where it won; slightly flattered by that choice) | 0.20 | 0.65 | 1.18 | 1.94 | 2.85 |
| Old 80% range covered (gauge-only, storms) | 68% | 64% | 59% | 52% | 46% |
| Storm range covered (nested) | 79% | 78% | 79% | 78% | 78% |
| Storm range width (ft) vs old | 0.64 vs 0.32 | 2.2 vs 0.9 | 4.9 vs 1.6 | 9.6 vs 2.6 | 14 vs 3.6 |

| **Ditwah only** (26-29 Nov 2025, held out), 36 gauges | 1 h | 3 h | 6 h | 12 h | 24 h |
|---|---|---|---|---|---|
| "No change" miss (ft) | 0.40 | 1.12 | 1.99 | 3.26 | 5.50 |
| Gauge-only | 0.26 | 0.89 | 1.75 | 3.14 | 5.34 |
| + rain everywhere | 0.26 | 0.88 | 1.80 | 2.92 | 4.31 |
| Shipped | 0.26 | 0.85 | 1.61 | 2.65 | 4.04 |
| Shipped gauges only (7 / 7 / 12 / 13 / 17 gauges): gauge-only -> shipped | 0.17 -> 0.14 | 0.78 -> 0.59 | 2.08 -> 1.68 | 4.24 -> 2.96 | 7.14 -> 4.80 |
| Storm range covered (old range) | 66% (59%) | 66% (53%) | 63% (46%) | 65% (37%) | 60% (32%) |

By how heavy the rain is (all 36 gauges, shipped, 24 h): 50-100 mm hours miss 2.45 ft vs 2.60 gauge-only (-6%); 100 mm or more 4.12 vs 5.91 (-30%);
the gain is almost all in the biggest storms. Calm hours (279,000 gauge-hours, rain < 50 mm either way): unchanged by construction, gauge-only vs "no change"
0.072 vs 0.096 ft at 1 h, 0.33 vs 0.39 at 6 h, 0.67 vs 0.69 at 24 h. At 24 h the old ridge did not exist in this backtest (it was fitted on 8 days),
so "replaces where the new one beats it" rests on the live miss of the ridge being worse than "no change" and the new model being at least "no change" everywhere
(unskilled horizons ship persistence with an empirical range).

**Peaks and flood-mark crossings (the weak spot).** At storm hours when the river was about to rise 0.5 ft or more within 24 h (2,681 cases), the forecast's
highest point over the five horizons saw 19% of the coming rise with the gauge-only model and 40% with the storm correction (peak height miss 4.4 -> 3.7 ft,
peak timing miss 10.4 -> 6.8 h, forecast peaks still too low by a median 1.7 ft). Flood marks reached from below in storm hours (47 alert, 29 minor, 18 major crossings at
gauges with published marks), point forecast crossing the mark by at least N hours before it happened:

| Alert crossings (47) | >= 1 h | >= 3 h | >= 6 h | >= 12 h |
|---|---|---|---|---|
| Gauge-only, line | 28 | 9 | 3 | 1 |
| Storm-aware, line | 34 | 18 | 12 | 8 |
| Gauge-only, top of range | 36 | 24 | 16 | 4 |
| Storm-aware, top of range | 43 | 29 | 24 | 15 |

(minor: 20 / 11 / 6 / 5 of 29 by the line, 23 / 16 / 13 / 11 by the top of the range; major: 11 / 6 / 5 / 5 of 18 by the line, 14 / 8 / 7 / 7 by the top of the range.)
The price is false alarms: of storm hours within 3 ft below a mark where the top of the range reached it, the river really got there within 24 h 35% of the time
(alert; 49% for the gauge-only range), 41% minor, 52% major. Median lead time (top of range, alert) 6 h, was 3 h. In plain words: a big storm is still
hard to forecast; the model sees more of it, earlier, with a wide honest range, and the rain warning exists because the line alone still under-reads.

**Rain warning thresholds** (`lib/rainRisk.ts`, from the same data: forecast catchment rain for the next 24 h against how far the river rose in those 24 h,
all gauges, hours): under 10 mm 13% rose 1 ft or more (mean rise 0.4 ft); 10-25 mm 34% (1.2 ft); 25-50 mm 50% (2.2 ft); **50-100 mm 65% (3.7 ft; 31% rose 4 ft or more)**;
**100 mm or more 85% (6.6 ft; 61% rose 4 ft or more)**. So the line "Heavy rain forecast upstream in the next 24 hours (about N mm). The river may rise faster than the
line shows." shows at >= 50 mm forecast (deterministic, area average above the gauge), or when the heavier ensemble member (p90) reaches 100 mm ("Very heavy rain is possible ...").
Shown under the chart (`app/StationCard.tsx`), appended to the next-hour sentence (`lib/answers.ts`), in `/api/levels` `nextHour.rainRisk`, MCP, llms.txt (How it is made) and the push text when
a river alert fires (`pn.rainRisk`; `Glance.rainRisk`, looked up only for places that are not calm). si/ta wording is a DRAFT, flagged on the page.
**Not done / limits:** no archived ensemble exists, so the p90 widening could only be checked with a stand-in (forecast rain x1.6, which changed nothing: the storm range was already wider);
GSMaP satellite rain was not backfilled (no need: Open-Meteo observed rain was available for the whole period; GSMaP stays a live display only); the correction is pooled across gauges, so
it is weaker at gauges with their own quirks (dam releases, tides); storm ranges are very wide (24 h about 14 ft on average) because that is what the errors were.
Live accuracy for this version is its own segment (`model-v3` in `accuracy/latest.json`, `stormModelSince`); compare it with `model` (gauge-only, 24 Oct to 26 Oct) as checks accumulate.

**Measured heavy rain (added 26 Oct 2026, `lib/measuredRain.ts`).** The line above only reads FORECAST rain. On 26 Oct 2026 Holombuwa's own rain sensor read 31.9 mm (08:03 to 09:10)
and 34.7 mm (09:10 to 10:06) and the river went 4.4 ft to 15.3 ft in 5 hours, past minor flood (13.1 ft), while `nextHour.rainRisk` stayed null: the forecast missed a local cloudburst.
So the gauges' own rain now trips the same warning. `gauges_2_view.rain_fall` is mm since the gauge's PREVIOUS reading (blank = not measured, never zero), so a window sum prorates each
reading over the interval it covers (previous reading to this one); exact duplicate timestamps count once, blanks add nothing, an interval over 3 h is not attributed to any hour,
and a gauge whose newest reading is over 2 h old says nothing. Windows end at the gauge's newest reading. Gauges used: the station itself and every gauge before it in
`BASIN_ORDER` (lib/basinOrder.ts) for its river; a river not listed there only has its own gauge; one gauge with data is enough. **Trips at 25 mm in 1 h or 40 mm in 3 h** at any of them.
Line: "Very heavy rain was measured at {gauge} in the last {N} hours ({mm} mm). The river may rise fast." (with both: that sentence, then the forecast sentence, one closing).
`rainRisk.kind` is `forecast`, `measured` or `both` (`/api/levels` `nextHour.rainRisk`: `kind`, `level` and `mm_24h` are null for `measured`, `measured: {gauge, upstream, hours, mm}`, `line`).
Shown in the same places as the forecast warning: under the chart, next-hour sentence, API, MCP, llms.txt, push text (`pn.rainMeasured`, `Glance.rainRisk = "measured"`, no network call),
and X storm mode (a gauge off the calm tier with measured rain starts storm mode; the storm post names the rain; `GaugeFact.measuredRain`). si/ta wording is a DRAFT.

*Backtest (`node scripts/measured-rain-backtest.mts <data-branch export> --live`).* The rain archive only exists from 15 Oct 2026 (the 11-month level history has no `rain_fall`), so this is
14 days and a handful of storms, NOT 11 months: 6,594 station-hours on the gauges in `BASIN_ORDER`, base rate of a rise of 1 ft or more in the next 6 h = 6.6%. Rain at the gauge or upstream of it:
15 mm/1 h or 25 mm/3 h: 306 hours fired, 23% followed by a 1 ft rise (3.5 times the base rate), 16% of all such rises caught; **25 / 40 (shipped): 116 hours, 18% (2.7x), 5% caught, 6 rises of 3 ft or more**;
25 / 50: 23%; 30 / 50: 18%; 40 / 60: 28%, 3% caught. Precision is modest because big downstream rivers (Hanwella, Nagalagam Street, Putupaula) often get less than 1 ft from the same rain
that lifts a small tributary 8 ft (Holombuwa: 3 of 3 firing hours, rise up to 7.7 ft; Glencourse 6 of 10); it is a "check the river" flag, like the forecast one. 25 / 40 was kept as the starting
point; revisit when more events are archived. Holombuwa on the day: the warning is ON at 09:10 (40 mm in 3 h; level 5.9 ft) and at 10:06 (67 mm; 9.7 ft), while the river reached 13.1 ft about an hour later and 15.3 ft by 13:00.

*Storm model.* The storm gate (`gaugeSteps`) also switches on when measured heavy rain trips (for gauges that have a storm entry and a catchment rain series): the storm range replaces the calm one.
The correction itself still reads the catchment rain series, and for Holombuwa only the 6, 12 and 24 h steps have a storm model, so the 1 and 3 h steps are unchanged.
*Refit with measured-rain features: tried, not shipped.* `node scripts/measured-rain-experiment.mts <export> --live` fits a non-negative correction on the shipped gauge-only model's residuals on
storm hours from measured rain at the gauge and upstream (3 h and 6 h), leaving one day out: error as a share of the gauge's typical swing, 1 h: shipped 0.158, with measured rain 0.158; 3 h 0.304 vs 0.307; 6 h 0.308 vs 0.313
(93 to 105 held-out storm hours each). No gain, so no model change, no "v4", and no change to calm hours. What the shipped model said at Holombuwa: at 09:10 (5.9 ft) it said 6.4 ft in 1 h and 6.7 ft in 3 h; the river read
10.0 ft and 15.3 ft. At 10:06 (9.7 ft): 11.2 ft and 11.8 ft; actual 13.1 and 15.3 ft. The model cannot know a cloudburst is under way from level changes alone; 12 days is too short to fit rain features that do better.
Revisit when a monsoon season of `rain_fall` is archived (the data branch keeps it: `.github/workflows/snapshot.yml`). GSMaP satellite rain was not used here (too short to backtest); the 11-month GSMaP history was built afterwards and is used by v4, the next section.

### "Get ready" from a forecast: one shared rule (`lib/verdictLift.ts`, 26 Oct 2026)

*What happened.* 26 Oct, ~12:30: Nagalagam Street read 2.6 ft (alert 4.0, minor 5.0), tier normal, yet the station page and every town on it
said "Get ready" ("River could reach alert level in about 9 h"). The forecast crossing was "possible" (45%, ETA ~9 h) and the old rule was "likely,
or possible while the river is rising". The "rising" was the twice-daily TIDE (the gauge follows the sea at Mutwal with 0-2 h lag, +-0.6-0.8 ft),
and the "possible" came from the wide storm band (rain p90) whose top touches alert; the central forecast peaked at 3.19 ft. The backtest had also
found only ~35% of storm-mode alert flags followed by a real crossing.

*The rule* (a crossing of alert or higher, gauge currently normal or watch; the gauge's own tier always wins, nothing here lifts into Flooding now):
- **Get ready** when the crossing probability is 0.6 or more, OR it is 0.4 or more AND the central forecast (not the band) at some horizon up to 12 h
  is within 15% of the gap to the mark AND the river is rising on a de-tided basis.
- Otherwise a "possible" crossing gives the calm **Keep an eye on it** tone with "Small chance it reaches the alert level in about 9 hours (if the
  heavier rain comes)" and no "Move valuables up" action (the town page says "Small chance the river reaches alert level in about 9 h").
- **De-tided "rising"**: for gauges whose fitted model has a tide term (`TIDAL_STATIONS`: Nagalagam Street, Peradeniya, Putupaula, Thalgahagoda;
  `scripts/verdict-lift.test.mts` fails if `lib/model/gauge-model.json` disagrees) the level is compared with the reading one tide cycle (12.4 h) earlier,
  and counts as rising only if 0.3 ft (0.09 m) higher; no comparable reading means not rising. Nagalagam Street instead subtracts the predicted tide (`lib/tide.ts`) from both readings and compares now with 6 h earlier (same 0.3 ft). Other gauges keep the 3 h rate above 0.006 m/h. A
  tide-only rise reads "Rising with the tide (about the same once the tide is allowed for)" in the next-hour line, and `/api/levels` `trend` says "steady".
- Probabilities show as words in Details ("about 4 in 10", rounded down), never as percentages. (The one-line forecast headline in Details,
  built in `lib/forecast.ts`, still quotes a percentage.)

*Where it lives.* `liftVerdict()` / `riverRising()` are used by `app/Forecast.tsx` (station verdict, share text), `app/api/forecasts/route.ts`
(`verdict`, which the hourly store job logs), `lib/townRisk.ts` (town pages, My places, push, share cards; via `lib/townData.ts`) and `lib/apiData.ts`
(trend). The town's personal-level and canal-backwater rules keep the raw 3 h rate on purpose (a street floods from the tide's water too).
X posts and answers read the API `trend`, so they inherit the de-tided word.

*Thresholds are chosen, not fitted.* The D1 log (`forecast_crossings` joined to `observations`, alert mark, 26 Oct 2026) has only about 60 candidate
rows in ~29 half-day episodes: p 0.2-0.4 hit 1 of 21 (rivers) and 0 of 9 (tidal gauges); p 0.4-0.6 hit 1 of 22; p 0.6 and over hit 1 of 7. Far too
few to fit, so 0.6 / 0.4 / 15% / 12 h are set stricter than the old rule and must be re-checked when more storm events are archived.

### Rain words, rain sources and the rain audit (26 Oct 2026, `research/rain-audit.md`)

**One vocabulary (`lib/rainWords.ts`).** The page, push, X and the API take rain words and numbers from here (si/ta are drafts). Two layers:
the WORDS are national and simple; the flood TRIGGERS can be per gauge.

| Window | light | moderate | heavy | very heavy | where the edge comes from |
|---|---|---|---|---|---|
| 1 h (measured) | trace to 2.5 mm | 2.5 | 10 | **25** | 25 = `MEASURED_1H_MM`, the measured heavy-rain warning |
| 3 h (measured) | trace to 7.5 | 7.5 | 20 | **40** | 40 = `MEASURED_3H_MM` |
| 24 h (fallen or forecast, catchment mean) | trace to 10 | 10 | **50** | **100** | 50 / 100 = `RAIN_RISK_MM` / `RAIN_RISK_VERY_MM`, the "heavy rain forecast" line |

`scripts/rain-words.test.mts` fails if these drift from `measuredRain.ts` and `rainRisk.ts`. Other thresholds still around, deliberately: the **town verdict** step (50 mm in 6 h or 100 mm in 24 h
at the town's point; one step, capped, `lib/townRisk.ts`), the **low-spot** panel (60 / 100 mm clipped satellite, opt-in, never public), and the **public X rain-watch** (`heavyRainMm: 100`, a
bar for posting to everyone, not a statement of what "heavy" means; the X summaries say "Heavy rain" only from 50 mm). **Per-gauge triggers:** `lib/model/rain-thresholds.json`
(`{gauges: {"<gauge>": {mm1h?, mm3h?, mm24h?}}}`, produced by the forecast-model work; empty = national numbers) is read by `lib/rainTriggers.ts`. A gauge with its own number trips the measured
warning at that number and its sentence says "Rain that is heavy for this river" (`MeasuredRain.local`); "heavy for this river" is never said on the national numbers. Needs attention and the station card
use the same lookup. **Satellite caveat is regional:** GSMaP over-reads in the dry zone (24 h satellite 76-112 mm against 3-12 mm at the gauge in Siyambalanduwa, Nakkala, Thanthirimale, Katharagama on 26 Oct), so
`satelliteCaveat(basin)` says "treat it as an upper figure" for the dry-zone basins (`DRY_ZONE_BASINS`: Heda, Kumbukkan, Malwathu, Menik measured; Gal, Kala, Kirindi, Maduru, Yan by geography) and the
plain "estimate" elsewhere.

**Three sources, never mixed (`lib/stationRain.ts`).** *Measured* = the gauge's own sensor (and gauges upstream); *satellite* = JAXA GSMaP over the catchment above the gauge; *forecast* = Open-Meteo over the
same catchment, whose "past" hours are a model estimate (about 0.4x of what was measured on 26 Oct) and are never shown as what fell (notes in `lib/forecast.ts` say "modelled"). Station card: one
"Rain that fell" row (the gauge's 3 h and 24 h with the shared word; "no rain sensor" and the nearest upstream gauge when it has none), the satellite line with its caveat, and one "Rain forecast" row
("forecast model estimate"). River pages: a compact table per gauge (`app/RiverRain.tsx`, hidden under 10 mm). Needs attention: a "Heavy rain measured" badge on a flagged river. Reservoir pages: forecast rain at the
dam from 10 mm (`app/ReservoirRain.tsx`). Towns: measured heavy rain at the town's gauge adds a reason line and the "keep an eye" tone at most (`TownRiskInput.measured`). `/api/levels` gets a `rain` block per
station (`fallen_1h/3h/24h_mm`, `satellite_6h/24h_mm`, `forecast_6h/24h_mm`, `forecast_24h_heavier_mm`, `*_word`, `sources`, documented at `/data`). The "Today" line counts pinned gauges.

**Dead rain sensors (`lib/rainSensors.ts`).** `NO_RAIN_SENSOR` (Nagalagam Street: 0 mm in all 243 readings of 12 days while neighbours measured 50-270 mm) is turned into `rain_fall: null` once, in `lib/arcgis.ts`
`toReading`, so the station card, the release detector, the forecast's rain features, the measured trigger, the API and the D1 log all see "not measured" rather than "dry". The archive scripts keep the raw
feed. `/status` ("Rain sensors on the river gauges", read at most every 6 h) flags any gauge whose 7-day rain is under 0.5 mm while the median of its nearest three reporting gauges within 60 km is 50 mm or more;
add it to `NO_RAIN_SENSOR` if it is not a dry spell. Katharagama was reviewed and left alone (16.3 mm in 7 days, like Wellawaya 37 and Thanamalwila 63: a dry catchment, not a dead sensor).

**Rain archive (so a backtest can use it).** `scripts/gsmap-snapshot.mjs` also writes `gsmap/hourly/YYYY/YYYY-MM-DD.jsonl` on the data branch ({t: hour start, end, mm: {"Basin/Station" or "zone:id": catchment-mean mm in that
hour | null}}). `scripts/rain-forecast-snapshot.mjs` (a best-effort step of `gsmap-snapshot.yml`, reading the site's `/api/rain`) appends `rain-forecast/YYYY/YYYY-MM-DD.jsonl` once per forecast hour:
`{t: issuedAt, at, s: {"Basin/Station": {f: [next6h, next6h_p90, next24h, next24h_p90, modelPast6h, modelPast24h] | null, m: [measured mm1h, mm3h, mm24h] | null}}}`. p90 is the heavier ECMWF
ensemble scenario (members ranked by their next-24 h total, so its 6 h figure is that member's 6 h).
**D1 `forecast_runs`** (`d1/0009_forecast_rain.sql`, applied once by `scripts/d1-ensure-forecast-rain.mjs` in `store-forecasts.yml`, since SQLite has no ADD COLUMN IF NOT EXISTS): `rain_next6h_mm`,
`rain_next6h_p90_mm`, `rain_next24h_p90_mm`, `rain_risk_kind`, `rain_risk_level`, `storm_horizons`, `storm` (1 = a heavy-rain warning showing or a storm-horizon step in use), `measured_mm1h/3h/24h`, `sat_mm6h/24h`
(all NULL = unknown on older rows). `accuracy/latest.json` gains `rainSplit` (storm vs calm, fitted-model forecasts, per horizon); `lib/accuracy.ts` quotes it in the accuracy line once both sides have 10 checks.

**Official bulletins.** Met "Advisory for Heavy Rain" has no basin, only districts: `warningsForBasin(result, basin, stations?)` also matches it on the districts of the river's gauges
(`DISTRICT_BY_STATION`), for river and station pages; Irrigation/DMC flood warnings stay basin-only (their district lists overlap between rivers). `SKIP_TITLE` no longer drops "rainfall" / "forecast" titles
that carry a warning word (`wantTitle`); `/api/warnings` lists `districts`.

**Not done on purpose.** A "heavy rain measured upstream" push to followers of a gauge (the owner decides); satellite in any warning or in the storm model's inputs; the rain strip under the chart; a Slack ping
when a measured trip happens; extra health checks for OGIMET freshness.

**Measured-rain storm model (v4, added 26 Oct 2026; `lib/model/storm-model-v4.json`, `scripts/fit-storm-model-v4.mjs`).** v3 reads Open-Meteo's own estimate of rain that already fell, which the rain audit
(`research/rain-audit.md`) found far from the rain gauges and the satellite in a storm (about 0.4 times in the 26 Oct event) and, over 11 months, 2.2 times the satellite in total but only 0.43 correlated with it hour by hour (6 h sums).
v4 reads rain that was MEASURED instead, for the past. All numbers below are BACKTEST numbers, not live results.

*Measured rain history.* JAXA GSMaP hourly rain per catchment for 1 Nov 2025 to 26 Oct 2026 (8,640 hours; 0.2% of hours missing, all of them today's not-yet-published ones), the same cells as the forecast
(each `lib/model/catchments.json` cell to its nearest 0.1 degree pixel, plain mean), for three products: GSMaP_NRT, Gauge_NRT (gauge-calibrated) and GSMaP_NOW (the :00 file, hour started at the file stamp).
`scripts/gsmap-history/` has the downloader (`fetch_gsmap.py`, streams, crops to Sri Lanka, deletes the raw file; run on the Mac mini) and `aggregate.py` (per-catchment series, plus the "near" and "up" parts below).
Against NRT, over 23 Nov to 20 Oct and the 39 catchments: **NOW totals 1.08 times NRT (median; 0.87 to 1.49)**, hourly (6 h sums) correlation 0.78; Gauge_NRT 1.19 times (1.13 to 1.31), correlation 0.97 (it is NRT rescaled by gauges, same timing);
Open-Meteo's own past hours 2.19 times NRT (1.3 to 3.0), correlation 0.43. ERA5-Land from the Open-Meteo archive returned no values for these cells, so it was not used.
A pixel is not a point: the satellite catchment mean read 13.8 mm in 3 h at Holombuwa at 09:30 on 26 Oct while the gauge itself read 67 mm. Small cloudbursts are under-read, which no model can fix from the satellite.

*Bias and clip.* One factor per catchment, gauge rain divided by satellite rain over 15 to 26 Oct (gauge readings spread over the hours they cover; satellite hours capped at 40 mm/h for the sum), shrunk to the zone value
(wet zone 0.92, dry zone 0.81) with 60 mm of prior, limited to 0.25 to 1.5. Every hour of a catchment mean is then capped at 15 mm/h (the street-flood clip; 30 mm/h scored slightly better, 24 h storm miss 2.18 against 2.21 ft, within noise).
Nagalagam Street's rain sensor (always 0) is left out of the factors. The factors are in `stations.<gauge>.bias` of the model file; the app applies them to the raw satellite hours.

*Up-channels.* `lib/model/subcatchments.json` (`scripts/build-subcatchments.mjs`) splits each gauge's catchment into **near** (cells in no upstream gauge's catchment) and **up** (the cells of the gauges above it). The model gets rain beside the gauge
and rain on the up-channels as separate inputs, each timed by a travel time learned per gauge (the lag, 0 to 36 h, at which hourly rain best matches the next rise; a correlation under 0.15 is not trusted), e.g. Hanwella 7 h from beside it and 7 h from the Glencourse / Holombuwa side.
Features per horizon (10): near rain and up-channel rain arriving in the 7 hours around the travel time, those times wet ground (72 h of measured rain), forecast rain before the horizon (Open-Meteo, as v3) and that times wet ground, and measured rain of the last 1, 3, 6, 12, 24 hours.
Same fit as v3: non-negative L1 ridge pooled over gauges (scaled per gauge), storm hours only, leave one storm out with 48 h purged, nested bands. Storm hour = measured rain of the last 24 h or forecast of the next 24 h reaches 40 mm, or 25 mm fell in 3 h
(23 storm events in the 11 months). One forecast-time rule to keep it live-consistent: the newest satellite hour is not out yet at the forecast time, so measured rain is used up to the hour ending an hour earlier and the weather model's own hour fills the gap.

*Where it ships.* A gauge/horizon uses v4 only if, over the storm hours of EITHER rule, "v4 where its gate is on, else v3" beat v3 by 3% or more, over 60 hours or more and 3 events or more, winning in at least half the events: **29 of 180 gauge/horizons**
(Dunamale 6/12/24 h, Ellagawa 24, Hanwella 12/24, Horowpothana all five, Kalawellawa 24, Magura 6/12/24, Manampitiya all five, Moragaswewa 6/12/24, Nagalagam Street 12/24, Nawalapitiya 24, Peradeniya 12, Putupaula 6/24 h). Everywhere else v3 or the gauge-only model runs unchanged,
so **calm hours are identical to before by construction** (the 275,000 calm gauge-hours are untouched; v4's gate adds 4,300 storm hours per horizon where v3 was calm, and there v4 is 0.1 to 3% better, never worse).
It runs live only when the satellite file is under 3 h old and the hour ending an hour before the forecast time is in it; otherwise v3. `Forecast.stormHorizonsMeasured` lists the steps that used it.

Mean miss in feet, storm hours (either rule), all 36 gauges, leave one storm out; "v4 shipped" is flattered a little by choosing where it ships, "v4 everywhere" is not:

| | 1 h | 3 h | 6 h | 12 h | 24 h |
|---|---|---|---|---|---|
| "No change" | 0.244 | 0.660 | 1.145 | 1.807 | 2.644 |
| Gauge-only | 0.166 | 0.512 | 0.955 | 1.658 | 2.576 |
| v3 (shipped before) | 0.164 | 0.503 | 0.926 | 1.559 | 2.305 |
| v4 shipped | 0.164 | 0.503 | 0.917 | 1.532 | 2.213 |
| v4 on every gauge | 0.165 | 0.505 | 0.927 | 1.552 | 2.287 |
| 80% range covered, v3 / v4 | 73 / 73% | 71 / 71% | 70 / 72% | 67 / 70% | 68 / 72% |
| Range width ft, v3 / v4 | 0.31 / 0.31 | 0.95 / 0.96 | 2.2 / 2.4 | 4.1 / 4.6 | 7.1 / 7.9 |

Ditwah (24 Nov to 4 Dec, held out): v3 / v4 shipped / v4 everywhere, 6 h 1.63 / 1.60 / 1.63 ft, 12 h 2.69 / 2.57 / 2.71, 24 h 4.04 / 3.72 / 4.29 (range covered 56% to 61% at 24 h). Hours with 100 mm or more: 24 h 3.81 / 3.34 ft (v3 / v4), 12 h 2.57 / 2.40.
Wet-zone gauges 24 h 2.39 / 2.28; dry-zone gauges 1.86 / 1.86 (no gain, and their ranges cover only 52% to 56%: the satellite over-reads there, see the rain audit). Alert crossings seen by the top of the range at least 1 / 3 / 6 / 12 h ahead (43 crossings): v3 42 / 29 / 24 / 17, v4 42 / 30 / 24 / 17;
minor (30): v3 24 / 17 / 15 / 12, v4 25 / 18 / 16 / 13; major (17): both 14 / 8 / 7 / 7. Honest summary: the satellite's measured rain gives a modest, real gain at 12 and 24 h on big, slow rivers in big storms (about 4% overall, 8% in Ditwah) and nothing at 1 to 3 h.
**The 26 Oct Holombuwa cloudburst is not helped**: at 09:30 (7.3 ft) both v3 and v4 say 8.0 ft in 1 h, 8.2 ft in 3 h (it read 11.1 and 15.3 ft), because the catchment-mean satellite saw 14 mm in 3 h; v4 does not ship at Holombuwa. The rain gauge warning (`lib/measuredRain.ts`) remains the signal for that kind of storm.
Rows for 26 Oct are held out (the fit left that event out); the 14 days of gauge `rain_fall` are too few to fit with, as before. Variants tried (24 h storm miss v3 / v4 shipped): NRT 2.29 / 2.21, Gauge_NRT 2.15 / 2.09, no bias correction 2.26 / 2.18, clip 30 2.27 / 2.18, gate 60 mm 2.58 / 2.64 (worse: fewer storms); the shipped file is NOW, the product the site reads.

*Live.* `scripts/gsmap-snapshot.mjs` (every 30 min) now also writes, for every gauge, `hourly`, `hourlyNear`, `hourlyUp`: the last 96 whole hours of raw satellite rain from the :00 files (and `hourlyEnd`); `latest.json` is written compact. JAXA's "latest" directory holds only 24 h, so a fresh data branch
has 24 h of hours until the series fills (about 3 days for the 72 h wet-ground input, which counts as dry until then). `lib/forecast.ts` reads it through `loadForecast` (`getGsmap`, cached 10 min, one extra fetch) and the live path was replayed against the Ditwah hours: v4 used at 12 and 24 h at Hanwella, v3 identical when the file is stale.
`lib/weather.ts` also returns the near and up series (`nearRain`, `upRain`) from the same Open-Meteo response, and retries the rain request once. Accuracy: forecasts issued from `V4_SINCE` (`scripts/accuracy-snapshot.mjs`) form the `model-v4` segment.

*Per-gauge rain thresholds and how each river reacts* (`scripts/river-rain-response.mjs`, `lib/model/rain-thresholds.json`, `lib/model/river-response.json`, `research/river-rain-response.md`). For each gauge: the catchment rain over 1 / 3 / 6 / 12 / 24 h that was followed, at least half the time and at least 3 times the gauge's own base rate, by a rise of 1 ft or more within 24 h (and by crossing the alert mark),
the window that separated rise from no rise best (shortest within 0.03 of the best AUC), the lag, the rise per 10 mm and time to peak. The relationship is weaker than hoped (AUC 0.4 to 0.8): published only where confident (medium or high: at least 3 separate events and AUC 0.6 or more), 10 of 36 gauges, e.g. Hanwella 35 mm in 24 h (alert 40), Moragaswewa 35 (50), Badalgama 30, Giriulla 30, Dunamale 50, Horowpothana 20, Manampitiya 30, Magura 40, Moraketiya 35, Padiyathalawa 70.
They are AREA averages (a point gauge in a cloudburst reads more) and the other gauges keep the national numbers (`lib/rainWords.ts`). The station page shows "How this river reacts to rain" only for those gauges (`app/RiverReaction.tsx`, si/ta drafts).
*Not done:* the Mutwal Inlet observed sea level for Nagalagam Street (only about 4 days of history exist to validate a surge term; the tide term of the gauge model is unchanged).

### MCP server at `/mcp`

`app/mcp/route.ts` mounts an MCP Streamable-HTTP server using
[`mcp-handler`](https://www.npmjs.com/package/mcp-handler). Tools:

- `list_basins`
- `list_stations(basin?)`
- `get_station_readings(station, days?)`
- `get_basin_snapshot(basin)`

Internally they call the same `lib/arcgis.ts` functions the UI uses, so
data semantics stay in lockstep. Register in Claude Code with:

```bash
claude mcp add --transport http sl-water-levels \
  https://waterlevels.lk/mcp
```

---

## 3. Reproducing locally

```bash
git clone https://github.com/shakee93/sl-water-levels
cd sl-water-levels
npm install
npm run dev
```

No env vars. No database. Append `?station=Hanwella` to the URL to
deep-link a specific station.

**Tests on every push (11 Nov 2026).** `.github/workflows/tests.yml` runs every `scripts/*.test.mts` on each push to `main` (no install, no network, no secrets in the test step), runs them all even after one fails, and reports a failure through the notification log. Three tests had been failing on a clean checkout since 23 Oct - 5 Nov without anyone noticing; they are fixed (`lib/releaseAlert.ts` now imports the shared steady rate, `gate-story` uses the resolve hook the other TypeScript tests use, `wms-weekly` skips its saved-PDF part when no sample PDF is given). Locally: `for f in scripts/*.test.mts; do node --experimental-strip-types --no-warnings "$f"; done`.

## Official warnings and plain-language advisory (OpenAI)

Both need `OPENAI_API_KEY` (server env only, never `NEXT_PUBLIC_`); without it the page renders a deterministic
English advisory and no official warnings.

- `lib/warnings.ts`: scrapes the DMC report listings (River Water Level and Flood Warning, Weather Reports). Each row has a
  title, date and 24h Colombo time, so `issuedAt` and "current (<24h)" are parsed, not guessed. Routine "Water level & Rainfall"
  tables, sea/lightning notices and translations are skipped. PDF text is extracted with `unpdf`, hashed, and analysed once per
  bulletin (Decisions API, `gpt-6-luna`: a predicate per basin plus a severity choice; Responses API for one summary sentence,
  rejected if it contains a number not in the bulletin). Results are cached by content, listings for 30 min.
- `lib/advisory.ts`: the model only rewords a fact sheet built from the computed forecast, in English, Sinhala and Tamil
  (the latter two machine-translated). Output is rejected if it contains a number not in the fact sheet, lacks "117" at tier
  alert or above, or is not in the right script; the deterministic template is the fallback. Cached per station, forecast hour, tier.
- `lib/openai.ts`: plain-fetch client and the cost guard (`AI_MAX_CALLS_PER_HOUR`, default 60 per server instance; counts, never content, are logged).

## Colombo canals (tide, CUrW canal levels, drainage basins)

- **Tide** (`lib/tide.ts`): five harmonic constituents (M2 S2 N2 K1 O1) fitted by `scripts/fit-tide.mjs` to ~11 months of hourly
  Nagalagam Street readings, using only dry, steady hours. Out of sample: 78% of the swing, high-tide time within 60 min for 80%
  of tides. It is the tide at the gauge (already delayed from the open sea by about 45 min). Gives the next 48 h of highs and
  lows for the plain line "High tide around 2:36 pm today and 3:06 am tomorrow. Canals drain slowly near high tide."
- **Canal levels**: CUrW / SLLDC (Center for Urban Water, pub.curwsl.org) publish canal gauges as chart images. We digitise them
  every 15 min into D1 (`curw_levels`), and the site shows them with the credit "Canal levels: CUrW / SLLDC (pub.curwsl.org)"
  and a link to their homepage. Data (c) CUrW / SLLDC, shown with attribution; we wrote to them on 23 Oct 2026 and will change
  this if they ask. The browser never calls their host: server components use `lib/curw.ts`, clients use `GET /api/canals`
  (`?group=North Canal|Kolonnawa|Parliament Lake|Wellawatta Canal|...`; cached 5 min at the CDN; fields: `state`, `level_m`,
  `observedAt`, `last24h`, `sea`, `predictedTide`). "Usual" is each gauge's own recent range (judged by low-tide floor for tidal
  canals); states: offline, learning, normal, rising, higher, lower.
- **Basins** (`lib/colombo.ts`): Kolonnawa canal basin, Parliament Lake and Kotte canals, North canals, Wellawatta and Dehiwala.
  Each has a plain "how water drains here" note, its CUrW gauges, and its town pages. Wellawatta, Dehiwala and Kirulapone drain
  to the sea: they have no river gauge (the page says so) and read official warnings only.
- **What canal and tide data do and do not do**: context only. They add a reason line on canal-area town pages, a tide-timing note
  and "the canal is already high" for visitors who opted in to the low-spot note, and the tide line on X storm posts for the
  Kelani. They never set a town verdict and never make a town-wide flood claim.
- Page: `/colombo-canals` (en/si/ta) with the interactive canal map, tide table, live canal levels per basin and the low spots that got
  water first. Internal research: `research/colombo-canal-dynamics.md`.
- **Canal map** (`app/colombo/CanalMap.tsx` lazy wrapper -> `CanalMapLeaflet.tsx`, Leaflet + react-leaflet like the home map, no new
  library; chunk loads when the map is near the screen). Base map: OpenStreetMap tiles (CARTO's now need an API key), dark mode by a CSS
  filter. Layers (toggles): canals, areas (basins), gauges, pumps and tunnels, past flood (2016). Tap a basin (zooms, dims the rest),
  a canal (name, area, outfall, nearest gauge), a gauge (feet, state, 24 h sparkline) or a work; "Find my area" asks for the location
  once on tap, finds the basin in the browser and stores/sends nothing; a town picker does the same without location. Moving dots show flow
  towards the outfall (CSS dash animation, static dots under `prefers-reduced-motion`); drawn only for canals longer than 0.7 km in the
  Kolonnawa, North and Wellawatta basins and turned to point at the basin outfall (OSM way direction is not trusted); none for
  Parliament Lake (two outlets).
  Data files (all committed, none fetched at run time except tiles):
  - `lib/geo/colombo-canals.json` (about 43 KB): OpenStreetMap waterways (canal, drain, river, stream; unnamed ditches and tiny
    streams dropped) and lakes/marshes inside 6.84-6.99 N, 79.84-79.95 E, one Overpass fetch (osm base 2026-10-26 11:14 UTC), simplified
    (about 7 m), delta-encoded in 1e-5 degrees. Rebuild: `node scripts/build-colombo-map.mjs` (Overpass; `--from raw.json` reuses an answer).
    Each line carries the basin its midpoint falls in. (c) OpenStreetMap contributors, ODbL, credited on the map.
  - `lib/geo/colombo-basins.json` (about 30 KB): **approximate** basin areas, smooth, no gaps and no overlaps. Built by
    `node scripts/build-colombo-basins.mjs`: each 100 m cell that is inside the hand-drawn envelope (`colombo-basins-seed.json`, drawn
    along the OSM canals and ridges between town centres), on land (`colombo-coast.json`, OSM coastline from
    `scripts/build-colombo-coast.mjs`, simplified by hand through the port) and within 1 km of a canal or lake takes the basin of its
    nearest canal; the divide between two basins therefore falls half way between their canals. Shared edges are traced once,
    simplified and Chaikin-smoothed, so neighbours fit exactly. No official catchment boundary was found (OSM has only Colombo ward
    boundaries; the Irrigation Department / SLLDC publish none), so the map and legend say "approximate".
  - `lib/geo/colombo-gauges.json`: **approximate** CUrW gauge positions. CUrW publishes no coordinates, but its public "all locations"
    gauge map (pub.curwsl.org node/58) names every gauge on a basemap: positions were read off it (affine fit to seven landmarks,
    about 100 m), cross-checked against Google Maps / OSM (Mutwal tunnel inlet, Kalu Palama gates, Ambatale, Ingurukade, Orugodawatta,
    Kimbulawala Bridge, Diyasaru Park, Lanka Hospital, Janakala Kendraya) and snapped to the nearest OSM canal within 200 m. Not
    surveyed; the gauge panel says so. Kalupalama US/DS are the two sides of the Kalu Palama gates (US = canal side, DS = Kelani side);
    "Mutwal Inlet" is the New Mutwal tunnel inlet on the Main Drain (a tidal canal gauge, not open sea). Sedawatta Bridge DS and
    Aluthkade are the two dots the CUrW map leaves unlabelled (inferred). Ranwala N, Kaduwela N and Awerihena Tank are outside the
    map and not drawn. Audit of 27 Oct 2026: 27 of 30 positions were 0.5 to 7.8 km off (the first version placed them from the names).
  - `lib/geo/colombo-works.json`: Ambathale pumps 20 m3/s, St Sebastian South pumps 10, Torrington tunnel 28 (43 m3/s for both
    tunnels), New Mutwal tunnel 15, North Lock gates and pumps 30 (the Kelani outfall of the St Sebastian North canal at Nagalagam
    Street) and the Kalu Palama and Gothatuwa gates. Positions from Google Maps place records and the CUrW gauge map. Design figures,
    never "live status". (SLLDC runs a status page, colomboifms.lk, that lists these stations as offline; nothing is read from it.)
  - `lib/geo/colombo-floods.json`: one circle per village division in the Irrigation Department's mapped May 2016 Kelani flood
    (from `lib/model/flood-map.json`); size of the division, not the flood edge. Shown only when the layer is on, labelled as past.
  Levels: server (`app/[lang]/colombo-canals/page.tsx`) converts our own `getCanals()` data to feet and passes it as props; the
  browser never calls pub.curwsl.org. Basin colour comes from `basinState()` in `lib/colombo.ts` (higher when 2 or more of its gauges
  are rising or higher; context only, never a flood verdict).

## SEO (titles, headings, structured data; set up 27 Oct 2026)

Why: Search Console (old domain, 90 days) showed people type "<river> river water level (today / live)", "<river> ganga water level
today", "<gauge town> water level", "<town> flood level", "real time water levels", and never "basin". 88% mobile, 98% Sri Lanka. So
every page's title, H1 and meta description lead with those words. Nothing is hand-written per page: strings are templates filled from
live data and from alias tables.

**Where things live (change them here, not in pages)**
- `lib/seoNames.ts`: the spellings. `RIVER_NAMES` (lead name, other everyday name, extra spellings, romanised Sinhala), `DAM_EXTRA`
  (dam spellings, on top of `lib/reservoirs.ts` aliases), `GAUGE_PRIORITY` (gauges named first in a river's meta description), town aliases
  from `lib/places.ts`. A new spelling people search = one line here and every page of that kind has it.
- `lib/i18n/seo.ts`: every title / H1 / meta description template in en, si, ta (si/ta are drafts that need native review).
- `lib/seoMeta.ts`: `riverMeta`, `gaugeMeta`, `reservoirMeta`, `shortList`, `ogBase`. Pages call these; they never build a title themselves.
- River / gauge snippets (5 Nov 2026): river titles lead with "Live Status & Flood Level" (Kalu Ganga adds "(Kaluganga)"); the river description leads with a real level from the page's own snapshot (`riverFacts`, quoted gauge from `representativeGauge` in `lib/seoNames.ts`, capped at `DESC_MAX` 155); the gauge description reads `getNational()` (same cache as the body) and its marks straight from the gauge's thresholds. Hanwella keeps its old title. One-gauge rivers 308 to their gauge in `proxy.ts` (list = `single` in `/api/slugs`). Test: `node --experimental-strip-types --no-warnings scripts/seo-meta.test.mts`.
- `lib/seo.ts`: JSON-LD builders (WebPage, BreadcrumbList, FAQPage, Place, Dataset). `lib/i18n/config.ts` `pageAlternates()`: canonical + hreflang.

**Templates (English)**

| Page | Title | H1 |
|---|---|---|
| Home | Sri Lanka River Water Levels Today (Live) | Sri Lanka river water levels, live |
| /rivers | River Water Levels in Sri Lanka Today (Live) | same as H1 |
| River | {Lead} Water Level Today (Live, Map), e.g. Kalu Ganga Water Level Today (Live, Map) | {Lead} ({Other name}) water level today, plus an "Also called ..." line (the other name is in the H1 and description) |
| Gauge | {Gauge} Water Level Today ({River}, Live) | {Gauge} water level today, plus a link up to the river and an "Also searched as" line (Glencorse, Nagalam Street) |
| Gauge of a one-gauge river | {River} Water Level Today ({Gauge}, Live) | {River} water level today at {Gauge} |
| Town | {Town} Flood Today – Situation, Level & Map | Is {Town} flooding now? |
| Reservoir | {Name} Reservoir Water Level Today (Sri Lanka) | {Name} Reservoir water level today, "Also searched as ...", and an H2 "Spill gates and release now" |
| Index pages | Sri Lanka Reservoir Water Levels Today (Live); Sri Lanka Flood Today – Which Towns Are Flooding; Sri Lanka Rain Map Today – Live Satellite Rainfall; Flood News Sri Lanka Today – Rivers, Rain, Dams; Flood Help Sri Lanka – 117 Hotline & What To Do; Colombo Canal Water Levels Today (Live); Reservoir Spill Gates Open Today – Sri Lanka (/reservoirs/spilling); Sri Lanka Flood Map Today – Live River Levels (/flood-map, gauges + spilling dams + towns to watch + official past-flood list, never a map of flooded streets) | matching H1 |

**Rules**
- Titles are `title: { absolute }` (the layout's " — site name" suffix would push them past about 60 characters; phones cut at 55-60).
  No live number in a title (it goes stale in snippets).
- "River", "water level", "today", "live", "flood level" are the words; never "basin" in a title, H1, meta or nav label (the data still
  says basin internally; the public label is "Rivers" / "All rivers").
- Meta descriptions: about 160 characters, the live status first ("Now: minor flood level"), official steps only (Normal, Alert, Minor
  flood, Major flood; near alert reads Normal, as everywhere on the site). Never a forecast number or a verdict claim the page does not show.
- Sinhala / Tamil: "අද" / "இன்று" (today) first, then the everyday words (ගඟේ ජල මට්ටම, ගංවතුර / ஆற்றின் நீர் மட்டம், வெள்ளம்), the river name
  in its own script and the English name after the dash. Romanised Sinhala people type ("kalu gage jala mattama") goes in the Sinhala meta
  description only. Slugs stay English in every locale. Mark new si/ta strings as drafts.
- A page's own `openGraph` REPLACES the layout's (Next does not deep-merge), so every `openGraph` spreads `ogBase(lang)` for og:site_name and og:locale.
- Every indexable page sets `alternates: pageAlternates(lang, path)` (self-canonical per locale, hreflang en/si/ta/x-default). Only
  `/status` (noindex) and the 404 are excluded. A one-gauge river redirects (308) to its gauge page, so it is not in the sitemap.
- Exactly one H1 per page, headings in order. Internal links use the words people search: "{River} water level", "{Gauge} water level",
  "Is {Town} flooding?". River, gauge, towns on that gauge and reservoirs above it all link to each other.
- JSON-LD per type: home WebSite + Dataset; river CollectionPage + BreadcrumbList (+ FAQPage); gauge WebPage + BreadcrumbList + Place + Dataset (+ FAQPage);
  town WebPage + BreadcrumbList + Place (+ FAQPage); reservoir Reservoir + Dataset + WebPage (+ FAQPage); /rivers CollectionPage + ItemList. FAQPage only
  for the visible "Common questions" block (same text). Never NewsArticle.
- New page checklist: title/H1/description entries in `lib/i18n/seo.ts` (three languages), `pageAlternates`, `ogBase`, one H1, a sitemap entry in
  `app/sitemap.ts` (with lastmod), a nav/footer link if it is a section (`lib/navGroups.ts`), a line in `lib/llms.ts`.
- `/rivers` is server-rendered from the already-cached `getNational()`: no extra ArcGIS call.

**Measuring** (Search Console, property https://waterlevels.lk/, compare 4 weeks after 27 Oct 2026): CTR and average position for "kalu ganga water level (today)"
(was 36K impressions, 0.3% CTR), "kelani river water level today", "hanwella water level / flood level", "real time water levels", "river water level sri lanka";
impressions and clicks of `/rivers`; the Sinhala and Tamil script queries; Pages report for `/si` and `/ta` indexing.

## Cloudflare D1 write rules (27 Oct 2026 incident)

- **Never `wrangler d1 execute --file` (or a multi-statement `--command`) in a scheduled job.** Wrangler sends those through D1's
  import path ("your D1 database will be unavailable to serve queries"), which held the 200 MB database for minutes at a time; every
  other client then timed out (`The operation was aborted due to timeout`, `D1 DB storage operation exceeded timeout`, code 7429).
  Use `lib/d1Sql.mjs` (`node lib/d1Sql.mjs file.sql [--soft]`, or `splitSql` + `runStatements` in a script): HTTP `/query`, at
  most 50 statements / 100 KB per request, 2 retries with backoff. Statements must be idempotent (INSERT OR IGNORE, ON CONFLICT,
  DELETE by condition). Single-statement `wrangler ... --command` reads are fine.
- **Reads in scheduled jobs** (`lib/d1.ts`): 2 retries (1.5 s, 5 s). A read that still times out is a "blip" (`isD1ReadBlip`): the X
  jobs and the street-rain log log a warning and exit 0, because the next run does the same work. Plain writes are never retried.
- **Slack "Workflow failed"** (x-post, x-replies, x-reposts, gsmap-snapshot, store-forecasts): only on the 3rd failed run in a row,
  then every 12th. The rule is the inline step at the end of each of those workflows (it reads the run history with `gh run list`).
- **Heavy writers** (curw-snapshot, store-forecasts, gsmap-snapshot) share the job-level concurrency group `d1-writes`
  (`cancel-in-progress: false`; GitHub keeps one waiting run per group, so a third queued run replaces the older waiting one).
- **A dead JAXA server must not hold the `snapshot` lock**: every data-branch job shares that group, so a slow failing run gets the jobs
  queued behind it cancelled. `gsmap-snapshot.mjs` gives each of its 3 tries 30 s to connect and log in (about 1.5 min in all, was ~7);
  the run still fails. Test: `node --experimental-strip-types --no-warnings scripts/gsmap-connect-timeout.test.mts`.
- **Size**: `dbstat` is not available on D1. `curw_raw` (base64 chart PNGs, 48 KB per row) was ~95% of the 214 MB file. It is now
  kept 3 days, captured at most once an hour (daily 06:00 Colombo; "high level" only every 3rd hour), and trimmed by
  `DELETE ... WHERE rowid IN (SELECT rowid ... LIMIT 60)` slices (index `idx_curw_raw_stored`). D1 does not return freed pages to the
  file size quickly; expect the reported size to plateau, not drop at once, while new data reuses the freed pages.

## Monitoring (data-source health)

Sources break silently (a sheet layout change, a moved endpoint, stale data, an exhausted quota), so
the site watches itself and tells the owner.

- **`GET /api/health`** (`lib/health.ts`): JSON `{ ok, checkedAt, deep, checks: [{ id, name, ok,
  severity: "critical" | "warn", detail, userImpact, lastGoodAt?, ageMinutes? }] }`. Always HTTP 200;
  read `ok` per check. Plain mode reuses the cached fetchers; `?deep=1` bypasses the caches so a stale
  cache can't hide a dead source (only the monitor uses it). Checks:
  - gauges (critical): >= 35 of the 42 stations have a reading under 3 h old and the newest is under 2 h.
  - Irrigation reservoir sheet: >= 100 rows, newest row dated today, yesterday or tomorrow (Colombo; the sheet is typed by hand and is often dated a day ahead, which raised a false alarm on 8 Nov 2026; rule in `lib/sheetFreshness.mjs`, test `scripts/sheet-freshness.test.mts`), expected
    columns present. Warn; **critical** when 0 rows parse or the columns changed.
  - Mahaweli WMS PDF (reachable, >= 30 rows, Last-Modified under 48 h), DMC bulletin list, OpenAI key
    (a free `GET /v1/models`, cached 24 h, so at most one call a day), Open-Meteo rain / ensemble /
    GloFAS, the two news RSS feeds. All warn.
    A refused Open-Meteo request reports the reason Open-Meteo sends with it (minute, hour or day limit), not only `HTTP 429`: `lib/openMeteoError.mjs`, test
    `scripts/open-meteo-error.test.mts`.
  - Our pipelines via the public GitHub API (cached 10 min; 60 requests/hour unauthenticated, and a
    rate-limited answer counts as "not checked", never a failure): newest gauge-archive commit on
    `data` under 14 h (in this Colombo year's folder, or last year's while the new one is still empty: `newestYearCommit` in `lib/archiveFreshness.mjs`); last successful `releases-snapshot.yml` run under 2 h (3 h overnight; the
    run is used instead of a `releases/*.jsonl` commit because the snapshot only commits when
    something changed); last successful `store-forecasts.yml` run under 2 h; the last run of
    `snapshot.yml` / `export-predictions.yml` must not have failed; last successful
    `gsmap-snapshot.yml` run under 75 min; and the **scheduler** check (`pipe-scheduler`): the newest
    completed `health-check.yml` run must have started under 70 min ago (it runs every 30 min, started
    by the Cloudflare worker and GitHub's cron; the run asking is still running, so it is ignored).
    All warn.
- **`/status`** (all locales, `noindex`, linked from the footer as "Data status"): each source as OK /
  Delayed (a warn check failing) / Down (a critical one), with "updated 12 min ago". Strings in
  `lib/i18n/status.ts`. Stale gauges already show the "Data delayed" line on station and home pages
  (`nat.delayedNone`, `river.delayed`), so nothing else on those pages changes.
- **`.github/workflows/health-check.yml`** runs every 30 min: fetch `/api/health?deep=1` (retry once),
  then `scripts/health-alert.mjs`:
  - A check must fail on 2 consecutive runs before anything happens (single blips are ignored).
  - Then ONE GitHub issue labelled `data-health`, titled "Data source down: <name>", with the
    problem, since-when, and what visitors see; never a second one while it is open. It comments
    (and re-posts to Slack) every 6 h while failing and closes itself with a comment when the check
    recovers.
  - State between runs is one issue labelled `data-health-state` (JSON in its body): do not close it.
  - A confirmed critical failure also fails the workflow run, which makes GitHub email the owner.
    A missing or invalid health response counts as a critical "Website" failure.
  - Dry run: `node scripts/health-alert.mjs health.json --dry-run --state /tmp/state.json` prints
    the issues and Slack messages it would send and touches nothing; run it twice to see an open.
- **Slack**: the repository secret `SLACK_WEBHOOK_URL` (an incoming webhook) gets a message when a
  check opens (red), every 6 h while still failing, and when it recovers (green, with how long it
  was down). The four scheduled workflows (`snapshot`, `releases-snapshot`, `store-forecasts`,
  `export-predictions`) each end with an `if: failure()` step that posts "Workflow failed: <name> -
  <run url>". Everything is skipped silently when the secret is empty, and the URL is never printed.
  Manual runs of the health workflow (`gh workflow run health-check.yml`) first send one test message
  (untick `slack_test` to skip).
- **HMIS / RiverNet archive freshness (11 Nov 2026).** The workflow-success checks (`pipe-hmis`, `pipe-rivernet`) only prove a run finished. On 7-9 Nov 2026
  hmis.gov.lk was unreachable from both the GitHub runner and Vercel for 37.5 h (and 7.5 h on 4 Nov): `scripts/hmis-snapshot.mjs` logged "fetch failed" on both
  endpoints in 73 consecutive runs, found nothing to commit and ended green. Two checks now read the archive itself (`lib/health.ts`, pure logic in
  `lib/archiveFreshness.mjs`, test `node --experimental-strip-types --no-warnings scripts/archive-freshness.test.mts`): **`pipe-hmis-fresh`** fails when the
  newest record in `data:hmis/rain-live.json` or in today's `data:hmis/levels` file is over 3 h old; **`pipe-rivernet-fresh`** when the newest point in
  `data:rivernet/` is over 4 h old (that job runs every 2 h). Both are `warn`: after two failing health runs in a row the alert script opens a `data-health`
  issue and posts to Slack. What stalls when HMIS is down: the 10 HMIS-fed gauges (east-coast bridges, Karawanella, Mahiyangana, Galodaya) have no forecast
  runs, ground-rain notes and the gauge-first forecast rain fall back to satellite rain, the rain-correction log stops, and `hmis/rain` gets a hole that never
  heals (HMIS rain is a rolling 24 h sum; levels heal from the 24 h endpoint). The snapshot script now retries transient fetch errors 3 times, logs the real
  error cause (the 7-9 Nov cause could not be established afterwards) and writes `::warning` annotations; the workflow retries a rejected data-branch push
  with a rebase. It still exits 0 when HMIS is down (a red run every 30 min would bury the signal). The Irrigation Department rain gauges that are also river
  gauges can be rebuilt afterwards from ArcGIS `rain_fall` (24 h sum to each reading, mean error 0.34 mm against the real archive); other institutes cannot.
- **Optional Telegram** (not wired up): to add it, create a bot with @BotFather, add secrets
  `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, and POST to
  `https://api.telegram.org/bot<token>/sendMessage` from the `slack()` helper in
  `scripts/health-alert.mjs`.

## Ops loop (in-house notification log)

Slack is a stream nobody triages (X "paused" every 6 h for four days, "Data source down: HMIS" for 37 h, 7-11 Nov 2026). The loop turns the
log of everything the jobs say (next section, "Notification log") into a short list of tracked problems: **open GitHub issues labelled
`ops-loop` are the to-do list.**

- **What is logged**: every Slack message, as a row of D1 table `notifications` (`ts, source, kind, severity, text, fingerprint, run_url, slack_ok,
  meta`), by `lib/notify.mjs`. The `fingerprint` names the PROBLEM (source + kind + the words, with times, numbers, ids, URLs and quoted lines removed),
  so repeats of one problem share it. Triage state is `ops_issues` (`fingerprint` primary key, `title, source, kind, severity, first_ts, last_ts, count,
  status open | resolved | ignored, github_issue, opened_ts, resolved_ts, note`); rows whose fingerprint starts with `_state:` are the job's own
  bookkeeping (last full pass, last daily summary). Both tables are created on first use; `d1/0021_notifications.sql` is the record.
- **Pure rules**: `lib/opsTriage.mjs` (`triage({notifications, issues, now})` returns actions and the next state; thresholds in `RULES`,
  tests `node --experimental-strip-types --no-warnings scripts/ops-triage.test.mts`). A problem is only raised while it is CURRENT (its newest
  message is under 48 h old and is not a recovery). OPEN when any of:
  1. **repeat**: the same fingerprint 3 times within 24 h (a single blip never opens an issue);
  2. **two days**: on 2 consecutive Sri Lanka days (00:00 +05:30, not UTC);
  3. **persists**: an error / critical still repeated 3 h or more after it first appeared, no recovery message between, and no gap over 12 h between
     messages (reminders come every 6 h; two failures of a workflow two days apart stay two blips). A "Still down" reminder 6 h after "Data source down"
     therefore opens it;
  4. **workflow**: a workflow failed twice in 24 h (a "failed N runs in a row" line, which the frequent jobs send only from the 3rd failure on,
     counts as 3);
  5. **paused**: a "paused" state announced twice in 24 h;
  6. **flaky**: 3 separate outages (each with a recovery message) within 7 days. This issue is not closed by a recovery (it would flap) but after 7 days
     without a new outage.
  UPDATE (count, last seen; silent) while an open issue keeps getting messages; a COMMENT only when it comes back after 24 h of quiet. RESOLVE
  (comment + close) when a recovery message for the same problem arrives or it has not been seen for 48 h. A resolved problem reopens the SAME
  GitHub issue, but only on fresh messages (after the resolve) that satisfy a rule again. NEVER raised: severity `info`, digests, summaries,
  dry-run samples, held-by-limit notes, street-water and shadow notes, visitor feedback, reply reports, and the loop's own messages (source
  `ops-triage`, kind `ops-loop`); one-off warnings. **Silence** is EXPLICIT: only a (source, kind) named in the small `HEARTBEATS` table of
  `lib/opsTriage.mjs` can ever be "quiet" (the truly scheduled daily messages, each with its expected gap: `push-notify/digest`, `learn-all/digest`,
  `feedback-digest/digest`, 24 h each), only after twice that gap, and only once the log holds that pair on at least 5 different days; then an issue
  "<source> has gone quiet" opens and closes when it speaks again. Everything else (rain-driven street-water and shadow notes, held / dropped / budget
  lines, feedback and reply reports) is event-driven: not speaking is normal, and good news after a fix, so it is never "quiet" (the first build
  derived heartbeats from the data and raised "has gone quiet" for a rain streak followed by a dry spell). Add a pair to `HEARTBEATS` only after
  checking in the code that the job sends it on every run.
- **Failed workflow runs** (the canal job `curw-snapshot.yml` failed every 15 min for hours on 11 Nov 2026; it has no Slack step, so the only signal
  was one GitHub e-mail per run). The triage job now reads the runs itself: with the built-in token (`actions: read` in `ops-triage.yml`, the repo is
  public) it lists runs that completed with `failure` or `timed_out` in the last 48 h for EVERY workflow (`GET /actions/runs?status=failure`), then
  the last 40 completed runs of each failing workflow (`/actions/workflows/<id>/runs`, at most 25 workflows). `workflowRunRows()` turns them into
  synthetic notifications: source `workflow:<name>`, kind `run-failed`, severity error, `run_url`, the SAME fingerprint as the workflow's own
  "Tell Slack the workflow failed" row (so one issue per workflow); a failed run whose id is already in a logged `workflow-failed` row's `run_url`
  is skipped (one failed run counts once); a later successful run is a `run-recovered` row, so it closes the issue. **Nothing about runs is stored**:
  the GitHub API is the record (a run older than 48 h is forgotten, as are runs when the API is down; the log alone is then used with the old
  rule "2 failure alerts in 24 h"). For a workflow WITH run data, its logged `workflow-failed` rows older than 48 h are ignored (no recovery row can end their episode, so an isolated failure days ago would merge with a new one into a false streak). **What opens an issue**, by the workflow's own cadence (median gap between the starts of its recent runs):
  a **frequent** job (at most 6 h apart): 3 failed runs within 2 h with no success between, OR at least 2 failures with no success for 1 h;
  a **daily** job (more than 6 h apart, or fewer than 3 runs known): 2 failed runs in a row. A single failure never opens one. For these workflows
  this rule alone decides (the generic repeat rules above are skipped). Because the pass gate is 3 h, a NEW failed run inside the gate (one cheap
  `status=failure&created>=<last pass>` call) earns an early pass, at most every 25 min, so a canal job failing every 15 min gets its issue at the next
  half-hourly trigger instead of up to 3 h later. A failure of the workflow whose file did not even parse shows up named by its path
  (`.github/workflows/...yml`); it is treated like any other.
- **Related health issue**: when the problem is a data source and `health-alert` already has an open `data-health` issue naming the same source, the
  ops-loop issue links it ("the live status issue #N already tracks this data source") instead of repeating the diagnosis.
- **Visible failures of the loop itself**: after 3 passes in a row in which a GitHub call failed (listing issues, creating or updating one, listing
  runs; state `_state:gh-trouble`), ONE Slack line per Sri Lanka day goes through `notify` (source `ops-triage`); a good pass resets the count.
  The daily summary is only sent when something is open, was opened or resolved in the last 24 h, or a heartbeat is quiet (no "0 open problems" line).
  Issue titles and the summary keep the workflow name (`Workflow: X replies keeps failing ...`).
- **The job**: `scripts/ops-triage.mjs` reads the last 14 days (info rows without their text) and `ops_issues` (reads retried, `lib/d1Sql.mjs`), applies the
  rules, writes `ops_issues` (one idempotent upsert per change), and uses GITHUB_TOKEN with the REST API: one issue per problem, label `ops-loop`
  (created if missing), body = what it is, since when, how often, the latest sanitised sample, up to 5 run links, the likely source file, and a checklist
  (diagnosis / fix / verified). A hidden marker `<!-- ops-loop:<fingerprint> -->` in the body lets a later pass adopt an issue whose D1 row was lost
  (no duplicate). Then ONE Slack line per newly opened (or reopened) issue and one short summary per Sri Lanka day (first pass after 08:00), sent
  through `notify` with source `ops-triage`, kind `ops-loop`, so they are logged but never triaged. Retention: notifications older than 180 days are
  deleted in slices of 500 (at most 10 slices a pass).
  **Cap per pass** (`RULES.maxOpenPerPass` = 5): opens and reopens are ordered by severity, then count, then last seen; only the first 5 go through, plus
  ONE extra Slack line "N more problems waiting". The deferred ones are not saved, so the next pass (3 h gate) picks them up: a mass event (15 workflows
  failing in an outage) cannot open 15 issues at once.
- **The repository is public**: `sanitise()` removes URLs (any link can carry a token or a query), emails, @handles, quoted lines and quoted spans
  (post text, visitor words), everything after "They wrote:", emoji codes, long numbers and secrets; only Actions run URLs without a query go in as
  links; issue titles are built from the family, never from one message. Names written in free text cannot be detected, which is why only the system's own
  problem messages are ever sampled (visitor feedback and replies are informational and never sampled).
- **Schedule**: `.github/workflows/ops-triage.yml` runs after each "Data health check" run and on manual dispatch, plus a cron every 3 hours; the script
  does a full pass at most once every 2 h 50 min (state `_state:last-run`), so extra triggers cost one small read. D1 or GitHub down: a `::warning::`
  and a green run. It ends with the standard "Tell Slack the workflow failed" step. The data-source rules overlap with `health-alert`'s own `data-health`
  issues on purpose: that one is the live status of one source, this one is the pattern ("keeps going down", "still down 6 h later").
- **Ignore / resolve by hand**: put the label `ops-ignore` on the issue (it is read on the next pass and the problem is ignored for ever), or in D1
  `UPDATE ops_issues SET status = 'ignored' WHERE fingerprint = '<fp>'` (the fingerprint is in the issue body marker). Closing the issue yourself marks it
  resolved; the same problem reopens it only on fresh messages. To resolve a silence issue for a source you switched off, ignore it.
- **Dry run**: `node scripts/ops-triage.mjs --dry-run` (needs CLOUDFLARE_API_TOKEN to read D1; or `--input file.json` with
  `{"notifications": [...], "issues": {...}}` for no services at all) prints the issues it would open, update or close and touches nothing. `--force`
  skips the 3-hour gate. In Actions: run "Ops triage" with `dry_run`.
- **Owner must set**: nothing new if `CLOUDFLARE_API_TOKEN` and `SLACK_WEBHOOK_URL` already exist (the workflow uses `github.token` for issues). Push to
  main. The first useful pass comes after the log has rows (jobs write them as they run); silence detection needs 5 days of rows.
- **Replay on the real history** (23 Oct - 11 Nov 2026, rebuilt from `research/ops/slack-history-2026-11-11.md`; counts of the chattiest families are
  approximate): the loop raises 11 issues, 9 of them real problems (precision 82%): the X pause loop (opened 8 Nov 19:00, the second pause message) and
  the 280-character refusal (11 Nov 14:30), the 26 Oct workflow storm (X replies / account / reposts / GSMaP, each at its second message, about an hour
  in, not 16 h later), HMIS (4 Nov 20:00, closed by recovery 21:30, reopened 8 Nov 02:30, closed 9 Nov 09:30), RiverNet flaky (4 Nov 09:30), the
  Irrigation-sheet false alarm that was our bug (9 Nov 03:00). The two it should not have: the Mahaweli weekend staleness (25 Oct 20:00, a publication
  gap, not a fault) and ArcGIS rate limits (3 one-hour outages in 3 days, 26 Oct 21:30; arguably worth one issue). Nothing informational, no one-off
  warning and none of the single workflow failures was raised; a second run changes nothing.

## Notification log (11 Nov 2026)

Slack is a stream nobody triages: on 7-11 Nov 2026 "X post failed ... Posting is paused" reached Slack every 6 h for four days and
"Data source down: HMIS" for 37 h, and nobody acted. So every message a job sends to Slack is also written to a log we own, and a
triage job reads the log and raises ONE tracked issue per recurring problem (the loop that fixes issues).

- **`lib/notify.mjs`**: `notify(text, { source, kind, severity, meta, env, doFetch, now, webhook, blocks, timeoutMs, key })` posts to Slack
  exactly as each sender always did (same JSON body, webhook choice, timeout, errors swallowed) and then writes ONE row to D1 table
  `notifications` (`d1/0021_notifications.sql`; also created on first use when the INSERT says "no such table").
  Columns: `ts` (epoch ms), `source` (x-post, x-replies, x-reposts, x-series, ig-post, health-alert, push-notify, feedback-digest,
  feedback-route, learn-all, feedback-learn, street-rain-log, ground-rain-shadow, `workflow:<name>` for a failed run), `kind`
  (post-failed, paused is carried by post-failed + text, data-source-down, data-source-recovered, workflow-failed, held, budget,
  digest, dry-run, ...), `severity` (info | warn | error | critical), `text` (as sent, secrets scrubbed, <= 4,000 chars),
  `fingerprint`, `run_url`, `slack_ok` (1 / 0 / NULL when nothing was posted), `meta`. `ops_issues` (one row per fingerprint:
  status open / resolved / ignored, github_issue, counts) is the triage job's state.
- **`fingerprint(text, source, kind, key?)`** identifies the PROBLEM: a hash of source + kind + the text with times, dates, numbers,
  ids, URLs, @names, :emoji: codes, quoted lines (other people's words, post text) and "quoted" spans removed. `key` names the problem
  outright (kind then left out): health-alert uses `health:<check id>` so "down", "still down" and "recovered" share one fingerprint;
  workflow failures use the source, so "failed" and "failed 3 runs in a row" do too.
- **Fail soft, time-boxed.** One small INSERT through the D1 HTTP /query endpoint (never wrangler), 5 s for the id lookup and the
  insert together (one AbortSignal), not retried (a retry of a write that timed out could land twice), a console warning on any
  failure, skipped (warned once) without `CLOUDFLARE_API_TOKEN`. Slack is posted first and never waits for the log.
- **Workflows**: the "Tell Slack the workflow failed" steps call `node scripts/notify-cli.mjs --source "workflow:<name>" --kind
  workflow-failed --severity error "<text>"` when the checkout exists and fall back to the old curl when it does not (a failed
  checkout still reaches Slack). The "3 in a row" rule is unchanged. Jobs that notify pass `CLOUDFLARE_API_TOKEN` (optional).
- **Not logged**: `--dry-run` runs of the scripts (nothing is sent), and the feedback route's ping when no webhook is set on Vercel
  (feedback-digest sends and logs it later).
- **Tests**: `node --experimental-strip-types --no-warnings scripts/notify.test.mts` (fingerprints from the real message shapes,
  classifier, scrubber, fake D1 server down / slow / erroring, per-sender proof that the Slack request is byte-identical to the
  old helper's).

## Gauge-corrected satellite rain (27 Oct 2026)

**What.** The satellite (GSMaP_NOW) reads far from the ground gauges in places: on 27 Oct 2026 it read 169 mm in 24 h at Baddegama against
63 mm on the gauge, and the dry zone over-reads (24 h satellite 76-112 mm against 3-12 mm). About 280 HMIS rain gauges (NBRO, Met,
Irrigation, ACCIMT) report live, so each hour the satellite is checked against them and corrected. **A view and a note only**: the official
steps, the street-water-likely rule, the heavy-rain warning and push alerts still read the RAW satellite, because their thresholds were
backtested on raw GSMaP.

**Pipeline (no new request-time calls, no D1).** `scripts/hmis-snapshot.mjs` (every 30 min) keeps `hmis/rain-live.json` on the `data`
branch: every live gauge (record under 3 h old, zeros included) with its last 4.5 h of 24 h sums. `scripts/rain-correct.mjs`
(`.github/workflows/rain-correct.yml`, started at :17/:47 by the Cloudflare scheduler, GitHub cron :19/:49 as backup) reads that and
`gsmap/grid.json` only, and writes `rain-correction/latest.json` plus one line per satellite hour to `rain-correction/log/YYYY/YYYY-MM-DD.jsonl`.
The site reads `latest.json` through `lib/rainCorrected.ts` (cached 10 min, fails soft, ignored when older than 3 h).

**Method (`lib/rainCorrection.ts`, constants at the top, tests `scripts/rain-correction.test.mts`).**
1. Pairs: each gauge's 24 h sum nearest the end of the satellite window (median lag is recorded; ~0 min once the state has history) against the
   24 whole :00 satellite hours in the 0.1 degree pixel it sits in. HMIS publishes only a 24 h sum, so the fit is 24 h; there is no 1 h / 6 h gauge truth.
   (HMIS rain times are real UTC; the SLT-labelled-Z quirk is for water levels only.)
2. Factor = median of gauge / satellite over pairs with satellite >= 1 mm, per class of the SATELLITE value (light < 10 mm, moderate 10-50, heavy >= 50;
   never classed by the gauge, which would bias it) and per region (Colombo metro, wet, intermediate, dry: a coarse box rule `regionOf`).
3. Shrinkage toward 1.0: national class factor = 1 + w(median - 1), region-class factor = national + w(median - national), w = n / (n + 8);
   fewer than 3 pairs uses the parent. Capped 0.1..3. (The cap was 0.3 in the first draft; every class hit it on 27 Oct, when heavy-class medians were 0.09.)
4. Residual interpolation (24 h only): gauge - factor x satellite, Shepard weights within 10 km, divided by (sum of weights + 0.005) so it fades to the
   factor-only field (about 0.97 of the nearest residual at 2 km, 0.67 at 5 km, 0.1 at 8 km, 0 beyond 10 km).
5. 1 / 3 / 6 h and hourly frames: satellite x the pixel factor only (a multiplicative bias carries to shorter windows, a residual in mm does not).

**Where it shows.** The ground-rain note on gauge pages and town pages (`app/GroundRainLine.tsx`: "Satellite rain, corrected with 12 nearby rain gauges:
about 64 mm in 24 h (raw satellite 169 mm)", shown when either figure is >= 10 mm; "nearby" = gauges within 10 km, else "N rain gauges across the country");
the /rain map has a Satellite / Corrected switch (1 h, 3 h, 24 h, the play-back and the river card use it); `latest.json` has corrected and raw 6 h / 24 h per
catchment (`stations`) and street-rain zone (`zones`).

**Validation** is in `latest.json` under `validation` and refreshed every run: leave one out (hide a gauge, refit everything from the others, predict it),
MAE in mm of raw satellite, factor only and factor + residuals, by region and by class, over pairs where either reads >= 1 mm. `validation.flags` states the
two known failure modes as sum(gauge)/sum(satellite): dry-zone over-reading (under 1) and heavy-burst under-reading (over 1 in the heavy class would mean
the satellite under-reads). Caveat: a gauge is a point, a pixel is 11 km, so part of the "error" is representativeness, and a day with one big event fits one event.

**Switching the rules to the corrected field (NOT done).** The log holds raw and corrected 24 h / 6 h per zone and catchment every hour, plus the nonzero
gauge/satellite pairs. To switch: backtest the street-water-likely thresholds (60 / 100 mm clipped 24 h) and the heavy-rain thresholds on the logged corrected
series against reported floods once the archive has a few events (the corrected series is a 24 h total, so the 15 mm/h hourly clip cannot be applied to it as is;
decide how to clip first), compare hit and false-alarm rates with the raw series, and only then change `scripts/street-rain-log.mjs` / `lib/townRisk.ts`.

## Ground-gauge street rain (27 Oct 2026)

Why: Irrigation Department officials say local rain drives flooding in Kelaniya / Kolonnawa / Wellampitiya, and on 27 Oct the satellite over-read the ground
gauges 3-10 times and arrives 1-4 h late, while HMIS ground gauges report every 5-60 minutes. So the site now prefers a live ground gauge near the
town, as a NOTE on the town page and as a SHADOW rule. Official steps, town tones, the amber street-water card and push alerts are unchanged.

**Source hierarchy** (`pickRain` in `lib/groundRain.ts`, always reports which one it used):
1. ground: HMIS rain gauges within 5 km whose newest record is at most 60 minutes old; the nearest one, or the inverse-distance mean
   (weight 1/d^2, d floored at 0.5 km) when two or more are in range;
2. gauge-corrected satellite (`lib/rainCorrected.ts`, at most 3 h old);
3. raw GSMaP.

Coverage on 27 Oct: only two live gauges are near Colombo, the Met Dept head office "DOM HEAD OFFICE" (Colombo 7) and NBRO "Colombo - 5". Within 5 km: Colombo,
Kolonnawa (3.5 km), Wellampitiya (4.1), Orugodawatta (4.0), Dematagoda (4.2), Grandpass (4.9), Kotikawatta (4.8), Meethotamulla (4.9), Sedawatta, Rajagiriya, Nawala,
Borella, Maradana and the south Colombo canal towns. Outside 5 km (they fall back to the corrected satellite): Kelaniya (7.9 km), Angoda (6.5), Mulleriyawa (7.3),
Gothatuwa (5.4), Wattala, Kaduwela, Biyagama, Malabe and every Puttalam / Maha Oya zone town (Ja-Ela 13 km). A gauge that goes offline simply drops out.

**Deriving 1 h / 3 h / peak from HMIS.** `sum_diffval_in_period` is a ROLLING 24 h sum (record_count: NBRO 96, Met about 107, Irrigation 24); `latest_record_time` is real UTC.
`last_value` / `second_last_value` are raw sensor readings (some gauges send running totals), so they are not used. `scripts/hmis-snapshot.mjs`
keeps [epoch minute, 24 h sum] for every new record for 4.5 h (`hmis/rain-live.json`). S(t2) - S(t1) = rain in (t1, t2] minus the rain that left the window
(t1-24h, t2-24h], so `max(0, S(t2) - S(t1))` is a LOWER BOUND of the rain in the interval: it can only miss rain that also fell at the same hour yesterday,
never invent any. A window uses the older point nearest the span inside 0.75x-1.25x (shorter gaps scaled up, longer ones not scaled down); none in range =
null (unknown, never 0). The 24 h figure is exact. Since 27 Oct the daily archive (`hmis/rain/`) also keeps the zero readings of gauges within 30 km of a
rain-zone town, so a dry gauge can be told from a missing one.

**Ground rule thresholds** (`GROUND_RULE` in `lib/groundRain.ts`, own marks, not the satellite 60 / 100; any one trigger is enough):

| | 1 h | 3 h | 24 h |
|---|---|---|---|
| possible | 30 mm | 50 mm | 50 mm |
| likely | 50 mm | 75 mm | 75 mm |

Modifiers as in the live rule: the Kelani at its minor level (Nagalagam 5 ft / Hanwella's own mark) alone = likely; a wet week by gauges (antecedent index >= 96 mm)
lowers the possible 3 h and 24 h marks to 75 %. No hourly clip (it exists to remove satellite spikes). Unknown is never "none": no figure at all, or a calm
reading with a short total unknown (`partial`), gives null.

Sources: Colombo storm drains are designed for the 10-year storm ("an accepted norm in Sri Lanka", ENGINEER, Univ. of Moratuwa); the MCUDP / SLLDC micro-drainage
design storm is 1 h, 100.68 mm for 10 years, and 24 h rain for Metro Colombo is 144 / 197 / 256 mm for 2 / 5 / 10 years (CUrW/SLLDC completion report,
pub.curwsl.org/dyn/PCR-2023_03-04_19_00_00.pdf, ch. 6); JICA Greater Colombo basin 24 h: 117 / 176 / 214 mm (supporting report 1, 3.3.3). The drains are
"full" near 100 mm/h, but streets flood well below that (blocked outlets, full canals), so the marks come from the evidence: the 16-flood backtest
(`research/wellampitiya-flood-rule-backtest.md`, V2: gauge-day mean >= 50 mm caught 12 of 16 at 4.4 unmatched a year, >= 75 mm 9 of 16 at 1.7 a year; the satellite's
60 / 100 mm equal a gauge 42 / 76 mm day), peak 1 h AUC 0.83 for separating floods from other heavy days, and a 30-40 mm/h working figure. A single gauge is noisier than
the 3-gauge mean, so expect more unmatched alarms than those figures until the shadow run says otherwise.

**Public note** (`app/GroundRainLine.tsx`, `lib/groundRainLive.ts`, en/si/ta in `lib/i18n/hmis.ts`; si/ta are drafts): with a ground gauge in range and an hour figure:
"Measured at Kolonnawa rain gauge (Met Department), 3.5 km away: about 18 mm in the last hour, 42 mm in 24 h" (several gauges: "Measured at 2 rain gauges within 5 km (nearest: ...)").
Otherwise the older 24 h gauge line and the corrected-satellite line as before. It reads `hmis/rain-live.json` from the data branch (5 min cache) plus the existing `lib/hmis.ts` cache: no new request to HMIS.

**Shadow run** (`scripts/ground-rain-shadow.mjs`, called at the end of every `scripts/street-rain-log.mjs` run, also when the satellite file is stale):
per rain zone, each town's pick and verdict, zone = worst town. The rule is applied to the ground and corrected tiers (gauge-scale mm); raw-satellite zones log a source but no ground state.
D1 (`d1/0011_street_ground_shadow.sql`): `street_rain_ground_log` (one row per zone per HMIS snapshot: source, gauge, km, 1 h / 3 h / 24 h / peak, state, live satellite state, corrected and raw 24 h)
and `street_rain_ground_changes` (every state change). Slack, once per rise and per clear (same 3 h flap guard as the live pings):
"Shadow (ground gauges): Wellampitiya and nearby street water likely — Kolonnawa Met gauge (3.5 km): 42 mm in 1 h (...). Live satellite rule: none. Not shown to anyone."
Dry run: `node --experimental-strip-types scripts/street-rain-log.mjs <dataDir> --dry-run --prev none --prev-ground none --river 0`.

**Backtest** (`scripts/ground-rain-backtest.mts <dataDir> --reports <csv>`): replays the archived HMIS rain and the rain-correction log against reported floods and prints hits, misses
and unmatched alarm episodes for the raw-satellite, corrected-satellite and ground rules, possible and likely. Reports are private (never commit them or the output). Tests: `scripts/ground-rain.test.mts`.

**Switch criteria** (shadow -> shown): at least 5 heavy-rain days (any rule at possible) with resident answers or reports covering the zone, and over those days the ground
rule (a) catches at least as many reported floods as the live rule and (b) has fewer unmatched alarm episodes per heavy-rain day, with a fresh gauge within 5 km
on at least 80 % of the steps; and the 1 h / 3 h lower bounds checked against a day that has both a gauge and a Met SYNOP total. Then: use the ground state for the card and
push in towns with a gauge within 5 km, keep the satellite rule elsewhere, and leave the river steps alone.

## Street-flood validation (is the satellite-rain rule right?)

**Status since 26 Oct 2026: the rain rule is a personal opt-in for low-lying spots, not a town warning.** The owner (who lives in
the lowest spot of Wellampitiya) pointed out that about 98% of a town's streets stay dry when the rule fires, and that the rule is
often wrong. So heavy satellite rain no longer changes any public output: not the town verdict or tone, the "Why" list, the
next-24-hours line, the index rows, the social image, the answer sentences / llms.txt, the APIs, or X posts (X never posts it).
What remains:
- `assessTown().lowSpot` (`lib/townRisk.ts`): `{level: possible|likely, mm}` from the clipped 24 h sum (60 / 100 mm, unchanged).
  It never touches `tone`. The Kelani at its minor flood level (below) is a river reading: it still lifts the town to "Flooding
  likely" for everyone and is part of `baseTone`.
- Town pages of canal towns (`rainZone`) show a small neutral panel "Low ground near the canals" below the rain chart
  (`app/flood/LowSpot.tsx`; no verdict, badge or colour): at 60 mm or more it states the rain as a fact and how past events went
  (only a few low spots beside the canals got water), with a "My spot is low - tell me" button; below 60 mm one muted invite line.
- The choice is stored on the device (`localStorage sl_low_spots`, `lib/lowSpots.ts`) and, when alerts are on, in the push prefs
  (`lowSpots: ["t:wellampitiya"]`, `lib/pushPrefs.ts`; also a per-town switch in Alert settings). Default off for everyone.
- Only for people who opted in: the Your places row (`app/MyPlaces.tsx`) shows the river verdict as the main word and a quiet
  second line ("Heavy rain: your low spot may get water" at 60 mm, "Very heavy rain: your low spot is likely to get water" at
  100 mm), and one push at 100 mm ("Heavy rain near X: your low spot is likely to get water") plus the all-clear. No push at
  60 mm; the push waits through quiet hours. `Glance.street` carries the rain level to the card and the sender; `levelOf` ignores it.
- The owner Slack ping (`scripts/street-rain-log.mjs`) is labelled "low-spot rain heads-up". D1 logging, the shadow test and
  the research page are unchanged (the page's "What the site does" paragraph says the above). "How our warnings did" and
  `/api/town-outcome` were removed. Wording everywhere: no "Water on the streets likely"; the honest line "an early heads-up from
  rain totals; it is often wrong and does not mean the area is flooding" is shown with the panel and in the push body.

**Rain-flooding towns beyond Colombo (26 Oct 2026).** A visitor at Katuneriya (Wennappuwa DS, Puttalam) reported water on roads and in
homes with 139 mm of satellite rain in 24 h (Wellampitiya: 121 mm), while the nearest gauge (Badalgama, Maha Oya, ~18 km inland) stayed
below alert: a river gauge cannot see this. `lib/places.ts` `RAIN_ZONE_OF` gives a `rainZone` to Katuneriya, Wennappuwa, Marawila,
Dankotuwa, Kochchikade, Negombo, Ja-Ela and Chilaw (zones `wennappuwa`, `marawila`, `negombo`, `ja-ela`, `chilaw`; their 0.1 degree
pixels are in `STREET_RAIN_ZONES` in `scripts/gsmap-snapshot.mjs`, a few more cell sums on the grid it already downloads; steps recorded
before a zone existed are re-read once, so the data appears after the next snapshot, and until then the card says rain data is not
available). The same 60 / 100 mm marks apply but are NOT backtested outside `colombo-east`. These towns get the same card, push switch
and street report, worded without canals (`streetCardKind` -> `LowSpot kind="coast"`: "Low roads and homes here often get water at this
much rain"; no tide note, no Colombo research link). The Kelani river trigger (Nagalagam / Hanwella) applies to `colombo-east` only,
in `lib/townData.ts` and `scripts/street-rain-log.mjs`. Still no verdict step from street rain.

The rest of this section describes the rule itself, as validated.

The rule in `lib/townRisk.ts` step 6 was backtested on 14 documented floods (16 with the merged ledger) and then
validated on every day of the GSMaP_NOW archive, 2017-2026 (`research/wellampitiya-flood-rule-backtest.md`, section
"Validation (complete)"; public write-up at `/research/wellampitiya-street-flooding`). The validated rule:

- **Rain number** = the 24 h sum of hourly GSMaP_NOW means over the 4-pixel box (6.85/6.95 N x 79.85/79.95 E) with
  **each hour clipped at 15 mm before summing** (cuts impossible NOW spikes such as 118 mm in one hour).
  `scripts/gsmap-snapshot.mjs` (via `lib/streetRainWindow.mjs`) writes it as `zones.colombo-east.mm24hClipped`
  in `gsmap/latest.json`; hour = mean of the :00 and :30 files, window = the last 24 clock hours. The raw total stays in
  `mm24h` (display and logging only; the rule never reads it). Files from before the clip have no `mm24hClipped`: the
  rain half of the rule is then off until the next snapshot.
- **Likely** (now: the personal "very heavy rain" note at 100 mm; the Kelani-at-minor part is a river level, tone minor): clipped 24 h rain >= 100 mm, **or the Kelani at its minor
  flood level**: Nagalagam Street >= 5 ft, or Hanwella at/above the minor mark the gauge itself publishes (24.6 ft = 7.5 m
  in 2026; never hardcoded). Only readings under 3 h old count. `riverTrigger()` in `lib/streetRainLog.ts`; the site reads
  the gauges in `lib/townData.ts`, the logging job reads `/api/levels`.
- **Possible** (now: the personal "heavy rain" note at 60 mm): clipped 24 h rain >= 60 mm. A quiet
  heads-up, often wrong (about 8 alarm episodes a year with no flood on record): never a verdict, **never sends
  a push alert**. Only "likely" (and its all-clear) pushes, and only to people who marked a low spot.
- No burst (1 / 6 / 12 h) term and no season thresholds: neither beat the plain 24 h sum.
- Expected scores (16 floods, 8.65 years): likely = 11 of 16 floods caught (69%, 95% CI 44-86%), about 1.3 alarm episodes a
  year with no documented flood; possible = 12 of 16, about 8.4 a year. "No documented flood" is not "no flood": the
  unmatched counts are an upper bound. The panel note (`low.honest`, en/si/ta; si/ta are drafts for native
  review) states these in plain words. Re-test after the next wet season: the 15 mm cap was chosen from 4 caps on the same
  floods.

This is how it is checked live. Everything lands in the Cloudflare D1 database `sl-water-levels` (the prediction
log's database) and is **private**: nothing public reads it and nothing about other people's answers is shown.
Tables are in `d1/0003_street_flood.sql`.

- **Rain log** (`street_rain_log`): `scripts/street-rain-log.mjs`, a step in `gsmap-snapshot.yml` after the data push,
  stores per run (about every 30 min) the zone's 1 / 3 / 6 / 24 h rain, **`mm24h_clipped`** (the rule's number),
  **`river_trigger`** (1 = Kelani at minor level, 0 = no, NULL = gauges unreadable) and the rule state (`none` /
  `possible` / `likely`). **State changes** go to `street_rain_changes` (same two columns). The script applies the
  migration itself every run: the CREATE TABLEs, then `ALTER TABLE ... ADD COLUMN` for `mm24h_clipped` and `river_trigger`
  only when `PRAGMA table_info` does not list them (idempotent). Rows before 24 Oct 2026 have NULL there and were judged
  on the old unclipped 60 / 100 mm rule. If the gauges cannot be read in a run, a `likely` is not cleared by that
  (state stays unknown). State logic: `lib/streetRainLog.ts`.
- **Owner ping**: on a rise (none to possible or likely, possible to likely) and when it clears, one Slack message
  via `SLACK_WEBHOOK_URL`, labelled "low-spot rain heads-up (early)" or "(higher level)", with the counted and uncapped rain numbers, why
  (rain and/or river), the Wellampitiya page link and "Did your street flood?". Only residents who marked a low spot are pinged, and only for "likely". A rise within
  3 h of the previous rise message is held back; likely to possible is silent. A message that failed is retried for 6 h.
  Dry run: `node --experimental-strip-types scripts/street-rain-log.mjs <dir containing gsmap/latest.json> --dry-run --prev none [--river 0|1]`.
- **Resident answers** (`street_flood_reports`): the "Did the streets near you get water today?" control
  (`app/flood/FloodReport.tsx`) on every town page posts to `POST /api/flood-report`. Stored: town slug, answer
  (`deep` ankle or more / `little` / `dry`), optional `now` / `earlier`, page language, time, and a per-day salted
  HMAC of the IP address (rate limiting only; rotates daily; the address is never stored). One answer per browser
  per town per day (cookie `sl_fr_<town>`), caps per address, a hidden honeypot field and a minimum time on the page
  (bots get a quiet "thanks", nothing stored). The Vercel site has no D1 binding, so the route uses the D1 HTTP API
  (`lib/d1.ts`) and needs **`CLOUDFLARE_API_TOKEN`** (token with D1 Edit) in the Vercel environment variables;
  optional `FLOOD_REPORT_SALT`. Without the token the route answers 503 and the page says "try again later".
- **Monthly review**: `scripts/export-street-flood.sh YYYY-MM <outDir>` (wrangler logged in) writes `rain_log.json`
  (incl. `mm24h_clipped`, `river_trigger`), `changes.json`, `reports.json` and `reports_by_day.json` (answers per town and
  day next to that day's highest clipped 24 h rain `max_mm24h_clipped` and rule state). Keep the output private. Handy ad-hoc SQL (`npx wrangler d1 execute sl-water-levels --remote --command "..."`):

  ```sql
  -- state changes, newest first
  SELECT datetime((changed_ms+19800000)/1000,'unixepoch') AS colombo, from_state, to_state, mm1h, mm6h, mm24h, notified
    FROM street_rain_changes ORDER BY changed_ms DESC LIMIT 20;
  -- answers vs the rule, per day (hits = "deep"/"little" answers on days the rule said possible/likely)
  SELECT r.day, r.town, SUM(r.answer='deep') deep, SUM(r.answer='little') little, SUM(r.answer='dry') dry,
         (SELECT MAX(mm24h_clipped) FROM street_rain_log WHERE date((data_end_ms+19800000)/1000,'unixepoch') = r.day) max_clipped_mm24h,
         (SELECT MAX(river_trigger) FROM street_rain_log WHERE date((data_end_ms+19800000)/1000,'unixepoch') = r.day) river_at_minor
    FROM street_flood_reports r GROUP BY r.day, r.town ORDER BY r.day DESC;
  ```
  How to read it: days with `deep` answers and no `possible` / `likely` state are misses; `possible` / `likely` days
  with only `dry` answers are false alarms. Answers are self-selected (people who flooded answer more), so count
  towns and days, not people.

### Shadow test of a candidate rule (since 24 Oct 2026)

Nothing users see changes. Every logging run also computes what a candidate "possible" tier WOULD have said and stores it
next to the live state. Evidence and why: `research/wellampitiya-flood-rule-backtest.md`, "Antecedent wetness and upstream
rain" (G1 to G5): floods follow wetter weeks when wetness is measured by rain gauges (AUC 0.72), not by the satellite (0.50).

- **Candidate** (`shadowStreetState()` in `lib/streetRainLog.ts`): river at minor level = likely; clipped 24 h rain >= 100 mm =
  likely; **possible from 45 mm when the week was wet by gauges (index >= 96 mm), otherwise from 60 mm**; below 45 mm none.
  Backtest (fixed thresholds, chosen on the same 16 floods, so optimistic): 14 of 16 floods, about 5.3 unmatched alarms a
  year, against 12 of 16 and 8.4 for today's possible. Out of sample: 12 to 14 of 16 at 4.6 to 8.4 a year against 10 to 11.
- **Gauge wetness** (`lib/gaugeRain.mjs`, exactly the backtest's definition): daily area rain = mean of the gauges that
  reported; index = sum of k^i x rain(day - 2 - i) with **k = 0.9 a day and a 2-day lag** (so none of the event's own rain
  is in it), a missing day adds 0, and **at least 5 of the 7 days ending 2 days before must have a value or the index is
  unknown**. Wet = 96 mm or more. Check: the code gives 151 mm for 22 Oct 2026 and 60 mm for 12 Oct 2026, the report's 152 and 60.
- **Which gauges.** Backtest: Met Dept SYNOP Colombo 43466, Katunayake 43450, Ratmalana 43467 (03 UTC report, 24 h to
  08:30 Colombo, from OGIMET). Live, preferred: the same three from OGIMET. Fallback when OGIMET gave too few days:
  Irrigation Dept ArcGIS `gauges_2_view.rain_fall` (hourly mm, summed per Colombo calendar day) for **Hanwella, Glencourse,
  Dunamale and Badalgama**, the rain-reporting gauges nearest Colombo (18 to 37 km; Hanwella/Glencourse on the Kelani
  stand in for Kaduwela/Avissawella, Badalgama for Katunayake). Nagalagam Street (4 km away) is not used: its rain column
  is always 0, which would bias the index down. A gauge-day needs 16+ hourly readings, a day needs 2+ gauges. **The ArcGIS
  network is a different network (inland, calendar-day windows), so its index is not the number the 96 mm was set on:**
  `gauge_source` says which was used, and both indexes are stored (`api_ogimet_mm`, `api_arcgis_mm`) so the review can
  compare them (September and October 2026 overlap).
- **Archive** (`scripts/rain-gauges-snapshot.mjs`, a step of `gsmap-snapshot.yml`, before the data push): `rain-gauges/YYYY.jsonl`
  on the `data` branch, one line per Colombo day `{"d","og":{station:mm},"ag":{gauge:{mm,n}}}`, plus `state.json`. OGIMET is
  asked at most every 3 h (4 s between stations; the first run backfills 45 days, later runs 14) and the ArcGIS feed's 7 days are re-read every run, keeping the more
  complete count. Both are best effort and never fail the run. This archive is useful on its own (Colombo-area gauge rain
  history the satellite under-reads).
- **D1** (`d1/0005_street_shadow.sql`; the logging script applies it every run, columns via `PRAGMA table_info`):
  `street_rain_log.shadow_state` (`none` / `possible` / `likely` / **NULL = unknown**), `api_gauge_mm`, `gauge_source`
  (`ogimet` / `arcgis`), `api_ogimet_mm`, `api_arcgis_mm`; and `street_rain_shadow_changes` (every change of the shadow
  state with the live state of the same run). **Missing gauge data gives NULL, never `none`**: NULL only arises when the
  clipped rain is 45 to 60 mm (the only band the gauges decide) or when there is no rain total and no river trigger.
  No Slack or push of its own; the only trace is a "(Shadow rule: x.)" tail on a Slack ping the live rule already sends, when
  they disagree.
- **Export**: `scripts/export-street-flood.sh YYYY-MM <dir>` now also writes `shadow_changes.json` and `shadow_by_day.json`
  (every day of the month: runs, highest clipped rain, highest live state, highest shadow state, runs with unknown shadow,
  gauge index, residents' deep / little / dry answers for the day), and the shadow columns in `rain_log.json`; `reports_by_day.json`
  gains `max_shadow_state_0none_1possible_2likely`, `shadow_unknown_runs` and `api_gauge_mm`.
- **How to judge it** (monthly, and in December over the whole north-east monsoon): states are 0 none, 1 possible, 2 likely.
  1. List the days where `max_shadow` > `max_live`: those are the days the candidate would have said "possible" earlier. For
     each, count residents' answers that day (`deep` / `little` against `dry`; count towns and days, not people, and answers are
     self-selected). Candidate wins if these days have more `deep` / `little` than the days where live said possible and the
     candidate did not.
  2. List days with live >= 1 and shadow 0: false alarms the candidate would have removed. Any `deep` answers on them are floods
     the candidate would have missed (the backtest misses were E02 and N07).
  3. Count `shadow_unknown_runs`: unknown is not dry. Do not score those days either way.
  4. Compare `api_ogimet_mm` and `api_arcgis_mm` on days both exist. If ArcGIS runs much lower or higher, decide the fallback
     threshold separately or drop the fallback.
  5. Only a handful of events happen in a season (16 floods in 8.65 years): one more or fewer matters more than any threshold.
     Do not change the live rule on fewer than about 5 heavy-rain days with residents' answers; leave "likely" alone either way.

---

## User feedback ("Is this right?")

Added 26 Oct 2026 so the models can learn from the people who look at the ground. A small block under the verdict on every
station page and every town page (`app/feedback/AccuracyFeedback.tsx`, inserted by one line in each page; hidden when
`CLOUDFLARE_API_TOKEN` is not set, like the flood report).

**What people see.** Question "Is this right?" and the line "Each answer helps us improve the forecast for your area." One tap:
Yes, matches what I see / No, it's worse / No, it's better / Not sure. Then the thank-you ("Thank you. Your feedback helps improve the
forecast for thousands of people across Sri Lanka."; owner's wording) and, if the week has 3 or more answers for that gauge or town,
"12 people near Hanwella told us this week; 9 said it matched." Below it an optional second step, always open after the first tap:
what the river or canal near them is doing (normal / high / over its banks / flooding roads or homes), rain now (none / light /
heavy), a free-text box (up to 500 characters, any language, placeholder "What do you see? e.g. water on the road near the junction"),
and "Share my location to help improve the forecast" with the line "Your rough location (about 1 km) helps us see where the gauge reading
doesn't match the ground." Every part can be skipped; the location is only requested when the button is tapped.

**Storage.** Cloudflare D1 table `forecast_feedback` (`d1/0008_feedback.sql`; the route also creates it when missing, so no manual
migration; all statements idempotent). One row per answer: page type, gauge and/or town, the answer, observations, note (+ rule tags),
rounded location and distance to the gauge, language, device (mobile/desktop only), and what was shown:
verdict tier, gauge level (ft), next-hour forecast with its range and direction, forecast method, rain-risk kind, and
`shown_issued_at` = the reading time the forecast started from. `(station, shown_issued_at)` is the same key as
`forecast_runs (station, issued_at)`, so a feedback row joins to the run id, `model_version`, and the stored points and their
verification (`forecast_verification`, horizon 1). What was shown is **read on the server** (gauge snapshot and the 5-minute next-hour
cache), not taken from the browser; only the town page's verdict tone comes from the page (a fixed list of words).
Not merged with `street_flood_reports` on purpose: that table asks "did water reach the street" (ground truth, one canal zone, three
answers); this one asks "was our verdict right" for any gauge. They answer different questions, the old rows stay untouched, and the
learning report can read both by town and day.

**Privacy.** The phone's position is rounded to 0.01 degree (about 1 km) in the browser before it is sent and again on the server; only
the rounded point and its distance to the gauge are stored (points outside Sri Lanka are dropped). The IP address is never stored: a
per-day salted hash (`FLOOD_REPORT_SALT`, same as the flood report) is used for rate limits. Notes: URLs, e-mails and phone numbers
are stripped before saving, rude words and obvious spam (one letter repeated, one word repeated) reject the note only (the answer is
kept and the page says so). Notes are private: read by the owner, in the Slack digest and in the export, never shown on the site. The
About page (`app/feedback/FeedbackPrivacy.tsx`) and the form say this in plain words.
Decision on free text: the owner asked for it ("allow them to type, so we can collect"), so it is always visible after the first tap
instead of behind a toggle. Tags (water, rain, road_home, place, complaint, praise) come from a small keyword rule
(`noteTags` in `lib/feedback.ts`, English + common Sinhala/Tamil words), not from a model call: free, offline, no note leaves our servers.
A gpt-6-luna classifier (capped, `lib/openai.ts`) is a possible later step if the rules miss too much.

**Abuse limits** (same shape as the flood report): one answer per browser per page per day (cookie `sl_fb_<s|t>_<name>`), per-day
IP-hash caps (6 per page, 40 a day, 12 in 10 minutes; a 429 shows "That is enough for now"), a hidden honeypot field and a minimum of
1.2 s on the page (bots get a quiet "thanks", nothing stored). The details step needs the random token the first step returned, works
once, and only within two hours.

**API.** `POST /api/feedback`: `{op:"answer", page, station?, town?, answer, tone, lang, hp, ms}` returns `{token, impact}`;
`{op:"details", token, river?, rain?, note?, lat?, lon?, hp}` adds the second step. Nothing is public and there is no GET.

**Learning loop** (`lib/feedbackLearn.mjs`, pure; used by the scripts and `scripts/feedback.test.mts`):
- `scripts/accuracy-snapshot.mjs` (every 3 h) adds `feedback` to `accuracy/latest.json`: the last 30 days, overall and per gauge,
  `{n, agreePct, worsePct, betterPct}`, **only where 3 or more people answered** (a gauge with fewer is absent). No notes, places or
  distances in the public file. `lib/accuracy.ts` has the type; nothing on the site reads it yet.
- `summary()` per gauge or area (monthly export and digest): agreement rate; "worse than shown" rate; observation vs verdict (people
  saw more / the same / less than our tier said); agreement by distance from the gauge (under 1 km, 1-3, 3-10, over 10; a gauge whose
  distant answers disagree does not represent that area, e.g. low canal spots); and the forecast error of the 1 h point that was shown
  (actual minus predicted, feet), so "worse" can be checked against "the river ended above our forecast".
- Monthly export: `scripts/export-street-flood.sh YYYY-MM <dir>` also writes `feedback.json` (each answer with its forecast point, model
  version, note and rounded location: PRIVATE, do not commit) and `feedback_summary.json`.
- Slack: `.github/workflows/feedback-digest.yml` runs `scripts/feedback-digest.mjs` twice an hour: the daily digest from 08:00 Sri
  Lanka time (yesterday's counts, gauges with the most "worse", agreement by distance, the notes; a day with no answers says nothing),
  and a catch-up for urgent rows. The **immediate ping** for "No, it's worse" + "flooding roads or homes" is sent by the route itself
  when `SLACK_WEBHOOK_URL` is set in Vercel; if it is not, the row is marked `notified = 2` and the digest job sends it within 30 minutes
  (`1` = sent). `--dry-run` and `--rows file.json` print the message without sending.
- Umami events: `feedback_answer` (page, answer, tone, target), `feedback_details` (river, rain, location yes/no, note yes/no),
  `feedback_location` (granted / denied). No coordinates or text.

**Languages.** `lib/i18n/feedback.ts` (en, si, ta). Sinhala and Tamil are drafts for native review; the pages already carry the site's
"machine-translated" note. A test checks that all three have the same keys.

**Testing without production.** Point `CF_API_BASE` at a fake D1 over HTTP and set `CLOUDFLARE_API_TOKEN=test` (the 26 Oct run used a
20-line node:sqlite server) and run `next dev`; nothing reaches Cloudflare or Slack. `node --experimental-strip-types
scripts/feedback.test.mts` covers validation, rounding, note cleaning, caps, the table definition and the join / aggregate maths.

## Flood survey ("pin your spot, how deep did it get")

Owner idea (28 Oct 2026): ask people who were flooded, mainly in Cyclone Ditwah (Nov-Dec 2025), to pin their spot and say how deep the water got, and use the answers to improve the 3D flood map.

- **Where**: the map's "Tell us how deep it got" button (full map, `app/[lang]/lab/flood-3d/SurveyPanel.tsx`), a link under the map on the 22 town pages, and the shareable page `/[lang]/flood-survey` (opens straight into the survey; not in the sitemap, indexable).
- **Questions**: pin (GPS "I'm here now", tap, drag, or search), which flood, did water reach here (yes / no); if yes: deepest water on the street outside (ankle, knee, waist, chest, above head, plus an optional number in feet), did water enter the house and how deep (same scale, optional), floor N steps above the road (optional), when it was deepest (day and part of day, optional). No free text, no names, no phone numbers.
- **Store**: the existing `flood3d_reports` table, so consent, honeypot, the 10-per-person-per-day and 5-per-10-minutes limits, private precise position and public area counts of 3 or more all apply unchanged. Survey rows are `past_wet` / `past_dry` with `survey = 1` and the extra columns of `d1/0014_flood3d_survey.sql` (added on first use by `app/api/flood3d/report/route.ts`, safe for existing rows). `depth` is filled with the old scale (chest and above head count as `above_waist`) so `prep.py` and `learn-all.mjs` keep working. Test with `?f3dtest=1` (status `test`, never counted); `scripts/flood3d.test.mts` covers the validation.
- **Anywhere in Sri Lanka (28 Oct 2026)**: owner: "on other areas, all towns, we should start collecting the location, so with that feedback we can build a map and find patterns." The "Flooded where you are? Tell us" pill (`SpotNudge`) and the "Mark your spot" mini survey (`MarkSpot`, inside the "Is this right?" card, or on its own as `SpotCard` on a town page with no gauge) now show on **every** town page and **every** gauge page (only when `d1Configured()`). `validateReport` accepts a survey answer (now / past) from the Sri Lanka box `SL_BOUNDS` (5.85-9.9 N, 79.5-81.95 E); the map's own reports (`map_check`, "Report here") still need the Kelani corridor `BOUNDS` (named `CORRIDOR_BOUNDS`), and a point outside Sri Lanka answers "outside". Outside the corridor the thank-you has no flood-map link (nothing to link to). `/flood-survey` opens the flood map as before; with `?ll=lon,lat` outside the corridor it opens the small survey there instead (`SurveyEntry.tsx`), and its copy says "estimate of river flooding, not an official flood map" only in map mode. A GPS position outside the corridor is accepted too ("I'm here now", "Use my location"; outside Sri Lanka it is refused).
- **Context stamped on every row** (`d1/0017_report_context.sql`, added on first use by the route; all nullable): `page` (town | station | survey | lab) and `target` (town slug or gauge name; only a strict pattern is kept, anything else is dropped and the report is kept), `district` (of the nearest gazetteer town within 30 km), the **nearest river gauge with a reading** within 80 km (`gauge_name, gauge_km, gauge_level` in `gauge_unit` (ft | m | NULL when unknown), `gauge_tier` (official step from the level alone), `gauge_ts` (reading time), `gauge_rate3h`, `gauge_rain6h`) and the **nearest ground rain gauge** with a record under 3 h old within 5 km (HMIS: `rain_gauge, rain_km, rain_mm24`). The Nagalagam / Hanwella stamps stay. Cost: nothing new upstream. `lib/reportContext.ts` (pure, `scripts/report-context.test.mts`) picks them from `getNational()` (the 60 s ArcGIS cache every page uses) and `getHmisRain()` (its 10 min cache), time-boxed to 1.5 s in parallel with the existing live-level read; when slow the row is stored without them. A warm report measured about 10 ms for the stamp; a cold national read is the same one call a page view makes. GSMaP rain is not stamped (its grid is not in a cache the route can read cheaply).
- **Public counts**: besides the named Kelani areas, `GET /api/flood3d/report` returns `districts: [{ name, n }]` (reports per district, only when n >= 3, one GROUP BY, cached 5 min) and the POST reply's `area` falls back to the report's district, so the thank-you says "N reports so far around Galle". Never a position. District counts start from the day the column existed (older rows have no district).
- **Owner export for patterns**: `node scripts/reports-export-all.mjs <out.csv|out.json>` writes every row (all of Sri Lanka, exact positions) with the context columns, `in_corridor`, `street_m`, `inside_m` (columns listed in its header). Private: keep it in the scratchpad or your own folder, never commit it, never copy it to the `data` branch.
- **Corridor only for the 3D map**: `scripts/flood3d/reports-export.mjs` (the `REPORTS=` file for `prep.py`) selects only rows inside `BOUNDS`, `prep.py` skips anything else, and `scripts/learn-all.mjs` filters its 3D-map reports with `corridorOnly()`, so reports from Galle or Jaffna never become map evidence, trust scores, street-level evidence or refit triggers.
- **How answers improve the map**: `node scripts/flood3d/reports-export.mjs <out.json>` adds `street_m`, `inside_m`, `steps`, `peak_day` and the evidence gate `usable` (at least 2 independent reports at the same ~100 m spot and flood). The header comment of the script says what `prep.py` should read. Wet / dry answers already become bounds in `prep.py` (REPORTS=); the depth numbers are for checking the fitted ground level at a spot (flood level at the named stage minus street depth). Nothing from the survey reaches the live map automatically: a fit run, the usual false-alarm check and the owner's review come first. The map stays an illustration, never an official step or a verdict input.

## Learning from feedback (the loop that tunes notes and heads-ups)

Added 27 Oct 2026 ("so our prediction and alert system improves"). **Hard rule: the verdict step (Normal, Alert, Minor flood, Major flood)
stays official. Nothing learned is read by the step, pill, sticky bar, tone or push levels.** Learned numbers tune only notes, quiet
heads-ups and (if a backtest ever shows it helps) the forecast.

**The job.** `scripts/feedback-learn.mjs` (`.github/workflows/feedback-learn.yml`, daily 00:50 Sri Lanka time, group `snapshot`; manual run with
`dry_run = true` prints the JSON and writes nothing). It joins each `forecast_feedback` answer and `street_flood_reports` row with what really
happened: the gauge level and direction shown, the next-hour forecast shown and the reading an hour later (`err1h`), the shown step (rows
from station pages before commit 961440f stored the raw tier; those are left out of the "saw vs shown" counts only), the gauge reading
nearest a street report (`observations`), the zone's satellite rain nearest a report (`street_rain_log`, 24 h clipped), and the official minor
mark (`forecast_crossings`, last 12 h). The maths is `lib/learnedParams.mjs` (pure, `scripts/feedback-learn.test.mts`). D1 cost about 30k rows
a day: the two answer tables, `observations` once (~5k rows), crossings of the last 12 h, 21 days of points for 1/3/6 h, a few `street_rain_log`
primary-key windows. It never reads `curw_levels` or the `forecast_verification` view (that view read ~700k rows for 3.6k points; the job
matches readings itself).

**Output.** `learned/town-params.json` on the `data` branch (version 1): `totals`, `stations[gauge]` (`answers`, `seen` higher/same/lower, `rising`
/ `falling` yes/worse/better + mean next-hour miss, `streetLevel`, `momentum`), `zones[zone].streetRain`, `towns[slug]` report counts, `pending`
(how far each candidate is from the minimum), `forecast` (backtest). Counts and numbers only: no notes, places, coordinates, tokens or hashes
(the per-day IP hash tells people apart inside the job and is dropped). A test checks this.

**Two additions (28 Oct 2026).** (1) After "No, it's worse" the card asks "Where is the water now?" (Road / Garden or yard / Inside the house / No water,
just higher river), saved as `forecast_feedback.water_at` (`road|yard|inside|none`, op `water` of `/api/feedback`). The job reads road, yard and inside as
"water on streets" at the shown gauge level and `none` as dry, both stronger than the older river observation (`feedbackWetness` in
`lib/learnedParams.mjs`; a person's strong answer wins over their weaker one). A bare "worse" gives no street evidence. (2) `person_day` (`lib/personDay.ts`):
one salted per-day code, the same in `forecast_feedback` and `street_flood_reports`, so someone who answers both forms counts once per day per target.
Rows from before it keep NULL and fall back to their own form's `ip_hash` (not linkable across forms). Neither code is ever exported or shown; rate limits still use `ip_hash`.
Both columns are added by the routes on the first "no such column" (`lib/d1Migrate.ts`, statements recorded in `d1/0009_feedback_person_water.sql`); the learn and export
scripts fall back to the old column list until then.

**Location on "worse" and the cross-check (28 Oct 2026).** After "No, it's worse" the same follow-up asks "Where are you?": a "Use my location" button
(browser geolocation, only on tap, rounded to 0.01 degree on the phone and again on the server) or a searchable town/area picker (`lib/places.ts`, loaded only when
the search opens) for people who decline. Op `where` of `/api/feedback` stores `lat_r`, `lon_r`, `place_pick` (town slug when picked), `dist_km` (to the gauge the
page showed, server-side) and `rain_3h_mm` / `rain_24h_mm` (satellite rain over that 0.1 degree pixel, read from the rain map's cached `gsmap/grid.json`, no new
request; `lib/pointRain.mjs`). Optional and skippable; the answer is kept either way. The older location button in the "add more" form is hidden for "worse" so people
are asked once. Columns are added by the route (`lib/d1Migrate.ts`, `d1/0010_feedback_where.sql`). `lib/feedbackCheck.mjs` (pure, `scripts/feedback-check.test.mts`)
gives every located "worse" answer a verdict: **far from gauge / wrong gauge** (more than 5 km from the gauge shown, or another gauge is at least 2 km and twice as close, or the nearest gauge is on another river and nearer),
else **river confirms** (the shown gauge rose 0.2 ft or more in the next 3 h, or reached its alert mark), else **local rain likely** (10 mm in 3 h or 60 mm in 24 h over the pixel),
else **unexplained** (**pending** while the answer is under 3 h old and the gauge has not been heard from). The learning job leaves answers marked "far from gauge / wrong gauge" out of that gauge's
street-level evidence only (they still count everywhere else); it prints the counts per verdict to stderr and writes none of it to the data branch. The owner's export
(`scripts/feedback-export.mjs`, one indexed `(station, ts)` range query per located answer) adds the columns `place_pick, lat_r, lon_r, nearest_gauge, nearest_km, rain_3h_mm,
rain_24h_mm, gauge_next3h_dir, gauge_next3h_max, gauge_next_mark, gauge_to_mark_ft, check, check_reasons` (`check` is "no location" for a "worse" answer without one); `dist_km` was already there.
Coordinates never go beyond the 0.01 degree rounding, never to the public repo or the `data` branch. Notes and this check never change the verdict step.

**Evidence rules.** A number appears only with at least `K_MIN` = 3 independent answers (one per person per day per target) on at least
`MIN_DAYS` = 2 separate days; otherwise `pending` shows the progress and the default stays. Every value is clamped near its default:
- `streetLevel` (feet): the second-lowest gauge level at which independent people reported water on roads or in homes ("flooding roads or
  homes" in the feedback form, or "deep" / "little" in the street-flood report), so one early report cannot set it; clamped to
  [0.6 x official minor mark, minor mark]; dropped as "contested" if fewer than half of the answers at or above it say water.
- `streetRain.possibleMm` (per rain zone): same estimator on the zone's 24 h clipped satellite rain at the report; clamped to [45, 60] mm, 60 = the live rule.
- `rising` / `falling`: evidence only (do people say "worse" while rising, "better" while falling); no parameter is wired to it.
- `momentum`: forecast factor `p' = c + k (p - c)` per gauge and horizon (1/3/6 h), shrunk to 1 with n/(n+30), k in [0.8, 1.5]. Emitted only
  if the walk-forward backtest (fit on earlier days, score on the next day, per gauge) beats "no factor" by 5% at every horizon pooled.

**Where it is used (and where it is not).**
- Town pages, "Set your street's flood level" (`app/flood/MyStreetLevel.tsx`): the learned `streetLevel` is the suggestion ("People near
  Nagalagam Street have reported water on roads from about 3.1 ft (3 reports on 2 days)", a "Use 3.1 ft" button, the placeholder) and, when
  the gauge is at or above it, the line "water on low streets is possible". Browser-only saved levels still win.
- The rain-based street-water note and My places `street` field (`lib/placeGlance.ts`, `app/[lang]/flood/[town]/page.tsx` via
  `streetRainLevel`): a learned rain mark can add a "possible" below 60 mm. It never removes one and never makes "likely", the level
  that sends the opt-in push, so **no learned number can send a new push**. `lib/townRisk.ts` is untouched (its `lowSpot` still feeds its own
  tone exactly as before).
- About, "What visitors taught us" (`app/learned/LearnedCard.tsx`, en/si/ta, si/ta drafts): the learned figures, counts only, and whether the forecast test helped.
- Slack: `scripts/feedback-digest.mjs` appends "Learned: ..." / "Building up: ..." lines to the daily digest (from the data-branch file, no D1 reads); the learn job posts when a street level or rain mark first appears or moves by 0.5 ft / 5 mm.
- Forecast (`lib/forecast.ts`): NOT wired. `forecast.wired` is always false in the file; see the backtest below.

**Backtest, 27 Oct 2026** (3 days of fitted-model forecasts, 22-27 Oct, 3,659 points, one big storm): per-gauge momentum factor, walk-forward,
average miss before -> after: 1 h 0.16 -> 0.16 ft, 3 h 0.41 -> 0.41, 6 h 0.77 -> 0.77 (gain 1% / 0% / 0%). One factor for all gauges is worse (-3% / 0% / -1%).
Per-gauge training needs 30 points on earlier days, which the archive does not yet have. Re-run daily by the job; wire it only when `useful` is true.

**Reading the file.** `lib/learned.ts` (`getLearned`: cached 1 h, 1.5 s time-box, fails soft to null = defaults; `LEARNED_URL` overrides),
re-validating every number against the same bounds (`streetLevelOf`, `rainPossibleMm`).

**Known limits.** One person who answers on the site and in the street report counts twice (the two tables use different salts). A gauge
level learned from rain-caused street water (Nagalagam Street, ~3 ft) is a level at which water WAS seen, not proof the river caused it.

## Gauge-first rain for the river forecast (2 Nov 2026)

Owner decision: "prioritize the live rain gauges and fall back to satellite if not available", for the rain the river-level forecast reads
(`lib/forecast.ts` `gaugeSteps`). Why: on 31 Oct - 1 Nov the HMIS ground gauges inside the Kelani catchment measured 55-77 mm in 24 h
(Kithulgala, Kalupahana, Deraniyagala) while JAXA GSMaP read about 1 mm, so the storm models never switched on.

- **Code**: `lib/model/gaugeRain.mjs` (pure, tested by `scripts/gauge-first-rain.test.mts`), read by `v4Rain` in `lib/model/stormModel.mjs`; the live gauges come from
  `lib/groundRainLive.ts getGroundGauges()` (the data branch's `hmis/rain-live.json` plus the site's own HMIS cache: no new upstream request), loaded in `loadForecast`
  with a 2.5 s budget. Any failure or no gauge = the satellite, byte for byte as before.
- **Rule**: per zone (full catchment, "near" beside the gauge, "up" up-channels; the cells of `catchments.json` / `subcatchments.json`) and per hour `k = -24 ... 0`: if at
  least one live HMIS gauge inside the zone has the hour, the zone's rain is the MEAN of those gauges (no satellite bias factor, same 15 mm/h clip); otherwise the satellite
  hour with its bias factor, as before. The v3 storm gate also fires when the gauges' past-24 h catchment mean reaches `STORM.gate` (it still needs the weather model's `rain` for its features).
- **Hourly rain from a rolling 24 h sum** (the state keeps 4.5 h of `[minute, S]`; the exact recursion needs the rain of 24 h earlier): the 24 hours before the forecast hour add up
  to the gauge's own 24 h figure at the hour mark (so the storm-gate total is exact); hours the kept points cover get `S(e) - S(e - 1 h)` (a lower bound, floored at 0); the rest
  of the total is spread over the uncovered hours in the satellite's shape (70% shape + 30% uniform; uniform when the satellite shows < 2 mm there). A gauge older than ~1.75 h at the
  hour mark or reading > 500 mm in 24 h is skipped.
- **Shown**: the forecast basis names "the rain gauges inside it (HMIS - Irrigation Department (hmis.gov.lk), NBRO / Met Department / ACCIMT)" for the steps whose rain came from gauges
  (`Forecast.stormHorizonsGround`, `Forecast.rainGauges`), "the satellite" otherwise. Official steps alone still drive verdicts and push; HMIS gauges are rain inputs here, never "upstream" level gauges.
- **Backtest**: `scripts/gauge-first-rain-backtest.mts <archiveDir>` replays the forecast archive (exact live gauge state from the `hmis/rain-live.json` commits). Its header lists the assumptions.
  27 Oct - 1 Nov (4,697 runs, 36 gauges): calm rows identical by construction; storm-affected rows (157) MAE 0.427 -> 0.407 m, 80% band coverage 88% -> 94% (ranges wider: 2.39 -> 3.04 m);
  the Kelani gauges are unchanged in the level (no switch-on). Limit: a gauge MEAN dilutes a storm concentrated in a few cells (Hanwella 1 Nov 14:00Z: core gauges 60-77 mm, catchment mean 17 mm, under the 40 mm gate;
  even forcing the gate on moves the 12 h step by 0.04 m), so this does not by itself fix that miss.

### Shadow: `wet-core` (2 Nov 2026)

HIDDEN, logged beside the live forecast (`shadows` in `/api/forecasts?shadow=1`, D1 `forecast_shadow_points`, scored nightly in `kpi/latest.json` `variants`); visitors see nothing, the live forecast, verdicts and push are unchanged.
Why: on 1 Nov the Hanwella catchment MEAN rain was 17 mm (46 gauges) while the wet core read 46-60 mm; the 14:35Z 12 h forecast was 2.82 m vs 3.19 m actual (the gauge-first change above did not fix it).
- **What it is** (`lib/model/wetCore.mjs`, tests `scripts/wet-core.test.mts`): `core24` = mean of the wettest fifth (min 3) of the live gauges' 24 h totals inside the full catchment (`GroundRainSeries.used`).
  ACTIVE only when `core24 >= 40 mm`, the k-th wettest gauge alone `>= 20 mm`, at least 6 gauges, AND the same k gauges averaged `>= 25 mm` in the last 3 h (`mm3`, the hours the 4.5 h of points cover: the core is raining now;
  without this, 28 Oct's leftover 24 h totals of 41-48 mm over a falling Kelani switched it on). Then `rise = min(1.5, BETA x (core24 - 20)) x scale`, `BETA = 0.03` (metres per mm per unit of the gauge's own v4 storm `scale`),
  and the shadow level at horizon h is `max(live, base0 + rise x min(1, h / 12))`, `base0` = lowest reading of the last 24 h; the 80% range moves up with it. Never lowers. Only for gauges whose v4 storm model is skilled at some horizon
  (`wetCoreScale`: Hanwella, Nagalagam Street, Magura, Ellagawa, Kalawellawa, Putupaula, Dunamale, Horowpothana, Manampitiya, Moragaswewa, Nawalapitiya, Peradeniya); everywhere else, and whenever the core is not active, it is a plain copy of live.
- **Tried and rejected: scaling the rain.** Multiplying the gauge-first rain up to the core (effective rain = mean + lambda x (core - mean), which also lets the storm gate fire) did not move the Hanwella 12 h step (+-0.03 m even with lambda = 1: the 12 h weights of the v4 model sit on forecast rain and the last hour,
  not on the past 24 h) and at lambda = 0.5 switched storm models on in 35 runs, 25 of them false (river rose < 10 cm). So the shadow does not touch the storm model.
- **Backtest** (`node --experimental-strip-types --no-warnings scripts/wet-core-backtest.mts <archiveDir> --sweep`; same archive and replay as the gauge-first backtest, 27 Oct - 1 Nov, 4,697 runs, 19,291 rows): active on 6 runs (Hanwella 3, Nagalagam Street 3, all 1 Nov), 11 rows changed (all Hanwella).
  Hanwella 1 Nov 11:00-19:00Z, 28 rows: MAE 0.256 -> 0.180 m (12 h 0.573 -> 0.359 m, bias -0.21 -> +0.01); the 14:35Z run: 12 h 3.18 vs 3.19 m actual (live 2.82). 15:30Z onward unchanged (live already follows the rise). Glencourse is not eligible (its storm model is not skilled): unchanged, 12 h MAE 0.695.
  Calm days (27, 29-31 Oct) and 28 Oct: identical to live by construction, 0 false raises. Without the eligibility and "raining now" gates the same rule raised 56 rows on 9 gauge-days, 41 of them farther from the outcome.
- **Limits.** The only fitted number, `BETA`, is fitted on ONE storm and effectively one gauge (Hanwella): leave-one-gauge-out and leave-one-day-out have nothing to validate on. Cross-check: the observed total rise per `scale x (core24 - 20)` on 1 Nov
  was 0.015-0.07 (median ~0.03) across nine Kelani / Ratnapura gauges (not all eligible) that responded. The active window is the first 3-5 h of a cloudburst (the live state keeps 4.5 h); the model then relies on the live forecast once the river itself rises. `base0` is the 24 h minimum, so a gauge that is
  already high from an earlier flood is floored from its pre-event trough: guarded by the "raining now" test, not eliminated.
- **Promotion** (KPI cycle): at least 7 days in shadow including a rain event, KPIs 4-6 better than live for the variant and KPI 1 / KPI 2 not worse, Ditwah gate; then a `versions.json` entry with si/ta strings. Until then re-run the backtest after every storm and refit `BETA`.

## Forecast KPIs (29 Oct 2026)

Ten targets the owner approved, scored every night over a rolling 30 days and per day, for the live forecast and each shadow candidate, and per forecast version. Public page: `/forecast-accuracy` (en/si/ta), plain language, "Forecasts met N of 10 targets". MEASURES ONLY: nothing here changes a forecast, a verdict, an alert or a push.

*Where.* `lib/forecastKpi.mjs` (pure maths, tests `node --experimental-strip-types --no-warnings scripts/forecast-kpi.test.mts`), `scripts/forecast-kpi.mjs <archiveDir>` (writes `kpi/latest.json`, `kpi/days/YYYY-MM-DD.json`, `kpi/history.csv` on the `data` branch; run by `forecast-scoreboard.yml` after the scoreboard step, started by the Cloudflare scheduler at 20:10 UTC), `lib/model/versions.json` (forecast versions), `lib/forecastKpiData.ts` + `app/[lang]/forecast-accuracy/page.tsx` (page, cached 1 h, fails soft), `lib/i18n/forecastKpi.ts` (strings; si/ta are DRAFTS).
*Archive format.* `scripts/forecast-archive.mjs` now also writes `forecasts/YYYY/YYYY-MM-DD.readings.json` (every gauge's readings from 36 h before the day to 25 h after it, whole seconds, own unit; 30-60 KB) and `rain_risk` on each run line. The KPI script cleans the readings with `lib/readingQc.mjs` (`cleanSeries`) and finds crossings, rates and outcomes from them; a day without a readings file falls back to the stored `y` and has no crossings. D1 keeps readings 7 days, so older days cannot gain the file. One-off backfill: `gh workflow run forecast-scoreboard.yml -f days=7` (re-archives, re-scores and recomputes KPIs for the seven days before today); or `-f from=2026-10-23 -f to=2026-10-28`.

| # | Plain name | Target |
|---|---|---|
| 1 | Floods warned in time | >= 80% of real step crossings had a shown chance >= 20% in EVERY fitted-model run for the lead time: 6 h (alert) / 12 h (minor, major) on big rivers, 2 h on fast rivers |
| 2 | Warnings that did not happen | of alarmed gauge-step-days, "possible" (20-50%) <= 60% and "likely" (>= 50%) <= 25% did not reach the step within 24 h |
| 3 | Honest chances | shown chance vs observed frequency per bin within +-10 points, bins with >= 10 cases |
| 4 | Better than "no change" | skill >= 30% at 1-6 h, >= 20% at 12 h, >= 10% at 24 h; no phase (rising / slow rise / calm / slow fall / falling by the 3 h rate) below 0 |
| 5 | Bias at 12 h | within +-0.25 ft in every phase |
| 6 | 80% range coverage | 75-85% at every horizon |
| 7 | Fast rises called | >= 95% of next-reading rises >= 10 cm had "Next hour" = Rising |
| 8 | "Rising" right | >= 75% of Rising calls followed by a rise >= 1 cm |
| 9 | Inputs | forecast runs in 24 of 24 hours a day (also reported: median gauges per hour, share of runs flagged by the glitch filter) |
| 10 | People agree | yes / (yes + worse + better) >= 70% |

Definitions that matter: levels in feet, readings cleaned first, a run issued from a flagged reading (spike, stuck repeat, or a latest reading that jumped like a glitch) is dropped from everything except KPI 9; fitted-model runs only (`method = model`); gauges with no forecast and, beyond 6 h, the short-forecast gauges are not scored. A crossing EVENT is the first clean reading at or above the step after one below it (a second crossing of the same gauge and step within 6 h counts as the same event); events count once however many runs saw them, and a gap of more than 3 h between runs breaks the "every run" stretch. KPI 7 and 8 leave out the four tidal gauges (the site judges those against a tide-corrected level). "Next hour" direction = `nextHourRateM` (model 1 h change, else the 3 h rate) above `STEADY_M_PER_H`. Shown chances use `shownChance` (minor <= 30%, major <= 10%). A target is judged only with enough cases (`TARGETS[..].min` in `lib/forecastKpi.mjs`); otherwise it shows "Too early to say" and is left out of "met N of M". Storm days (any run that day with `storm = 1` or a heavy-rain warning showing) are reported as a separate set and are also inside the total. "People agree": with `CLOUDFLARE_API_TOKEN` the answers come from D1 `forecast_feedback` (per day and per version); without it the 30-day aggregate in `accuracy/latest.json` is used.

*Versions.* `lib/model/versions.json`: `{id, name, from, what, modelVersion?}`. Every stored run carries the same `model_version` (the coefficient fit date), so a run belongs to the latest version whose `from` is not after its issue time. Seeded: launch (22 Oct), gauge-only model (24 Oct), storm v3 and v4 (26 Oct), sensor-glitch filter (29 Oct, 8877014). The KPI script writes the ten KPIs for each version too. Version names and sentences for si/ta are keyed by id in `lib/i18n/forecastKpi.ts`.

*The improvement cycle.* One change at a time: (1) write the candidate as a shadow variant (`lib/shadowForecast.ts`, logged beside the live forecast, never shown); (2) it is scored every night next to live on KPIs 4-8 (`kpi/latest.json` `variants`); (3) before promoting, replay the archive and the Ditwah gate (leave-one-storm-out, Ditwah included) and require no KPI to get worse; (4) at least 7 days live in shadow with a better KPI 4-8 and nothing worse; (5) promote it, and add a `versions.json` entry (id, deploy time in UTC, one plain sentence) plus its si/ta strings in the same commit, so the page and the per-version table start counting from the deploy.

*Complete logging and scoring spec 2 (11 Nov 2026, after the KPI audit in the private `research/forecast-lab/notes/02-kpi-audit.md`).* The nightly (`scripts/forecast-kpi.mjs`) still writes `latest.json`, `days/*.json` and `history.csv` under **spec 1**, the published definition: the page reads only these and every value is unchanged (checked byte for byte against the published files). It now also writes, each in its own try/catch so a failure is a `::warning::` and never a failed night:
- **Provenance** in `latest.json` and each day file: `kpiSpec`, `generatedAt`, `nowUsed`, `codeSha`, `versionsHash`, `daysRequested / daysFound / daysMissing`, `outcomesFinal` (a day's 24 h outcomes can no longer change), and per day `coverage` (stations with runs / readings / steps, share of gauge-hours present, duplicate station-hour runs).
- **`published/YYYY-MM-DD.json`**: that night's `latest.json` as published. History is recomputed every night with the current code, so this is the only record of a number as it was shown.
- **`history-wide.csv`** (long format, both specs): `day, scope, spec, kpi, part, value, target, met, n, n_runs, clusters, baseline_value, baseline_n`. Scopes `all`, `storm`, `calm` (run-level storm flag), `variant:<name>`, `version:<id>`, `system:<name>`. `clusters` = distinct events (KPI 1), gauge-step-days (KPI 2-3) or gauge-days (KPI 4-8) behind a number, because hourly runs repeat the same river; `baseline_*` = live on exactly the same runs.
- **`events/YYYY-MM.jsonl`**: the permanent event ledger, one line per crossing, upserted by `station|step|ts`: needH, leadH, caught, caughtTol, firstShownAt, minShown, runsInWindow, shown and raw chance at the last run, and the reason for a miss: `jitter` (within 0.25 h of the need), `never-warned`, `dip` (a run below 20% inside the window after one above), `run-gap`, `late-start`, `unscored`. The look-back runs through ALL runs (across midnight and version switches).
- **`gauges/YYYY-MM-DD.csv`**: per gauge and day: runs, events, caught, MAE and "no change" MAE and coverage per horizon, bias at 12 h, the KPI 7 / 8 counts. **`archive-health.json`**: days missing in the last 30 for `forecasts`, `hmis/rain`, `hmis/levels`, `rain-forecast`, `gsmap/archive`, `rivernet`, `rain`.
- **Full-system variants** (`systemSet` in `lib/forecastKpi.mjs`): a variant name that carries shadow levels AND warning-candidate chances (and optionally its own next-hour rate per line, `shadow_nh: { variant: m/h }`) is scored as ONE system on KPIs 1-8 against live on the same runs (key `systems`, scope `system:<name>`). A variant that copies live scores exactly like live (tested).
- **Spec 2** (`v2/latest.json` and spec-2 rows in `history-wide.csv`; NOT shown on the page until the owner switches): (A1) a "did not reach" outcome counts when the readings bracket the 24 h window (a reading beyond 24 h exists and the last one inside is at or after run + 22 h), instead of needing a reading at run + 23 h, which dropped 17% of cases, nearly all negatives; (A2) KPI 1 caught = lead >= need - 0.25 h, because runs are issued from readings spaced 1 h plus or minus minutes (a 2 h lead measures 1.93-2.05 h); (A3) KPI 1 looks back through all runs and the scope only attributes events; (A8) unrounded comparisons; (C9) one run per station-hour before KPIs 7-9. On 22 Oct - 10 Nov: KPI 1 56.7% -> 66.7%, KPI 2 "possible" did-not-happen 84.0% -> 86.0%, "likely" 40.9% -> 45.1%, KPI 3 observed rates 2-5 points lower, KPIs 4-8 unchanged; no target changes status.
- **Window edge**: the oldest two days of the window have no runs before them, so their permanent rows (history-wide, ledger, gauge table) are written only if absent and a cut-short ledger record never replaces a full one.
- Growth on the data branch: roughly 60-70 KB compressed per night. Tests: `scripts/forecast-kpi.test.mts` (jittered leads, bracketed negatives, a midnight-straddling event, ledger reasons and upsert, the system invariant).

*Recession-v2: LIVE since 5 Nov 2026 (owner decision after the shadow week; `recession-v2-slow` dropped).* Applied in `lib/forecast.ts` fromModel before the crossing chances, with the same gates (rain gate from the forecast's own weather: storm steps, measured heavy rain or a rain risk = storm; deterministic next 6 h; 24 h p90); the shifted distribution gives the chances, so a lowered level also lowers the chance of a mark. Shadow week 22 Oct - 3 Nov vs live: fast rises called 74 -> 77%, Rising right 67.5 -> 69%, skill 18.6 -> 19%, 12 h error 0.19 ft. Below: the shadow as it was.

*Shadow: recession-v2 (29 Oct 2026).* Two logged-only variants beside `copy` and `recession-v1` in `lib/shadowForecast.ts`: **`recession-v2`** (`lib/recessionV2.mjs`, parameters `lib/model/recession-params.json`) and **`recession-v2-slow`** (same law, applied from a 3 h rate of -0.03 ft/h instead of -0.1). Why: on a FALLING river (3 h rate below -0.1 ft/h) the live model holds the level too high (live week 23-29 Oct, 4,218 forecasts: bias +0.60 ft at 6 h, +1.38 ft at 12 h, +2.25 ft at 24 h, barely better than "no change"; the storm flag switches off after the rain stops). What it is: a per-gauge recession law, `level(t+h) = L + w_h x (B + (L-B) x exp(-h/tau) - L)` (tau fixed, or read from the current fall rate; or a fall rate that shrinks every hour), B a fixed base level, w_h about 0.35-0.5, chosen per gauge or pooled (Kelani main stem / fast tributaries / river / all) by blocked cross-validation on 11 months of hourly readings (lk_irrigation feed + our archive). It only LOWERS the 3 / 6 / 12 / 24 h level (and the 80% range with it, the low edge a bit more), never raises, never touches the 1 h step. Gates (all must hold, else the live forecast is copied): live method = model; the gauge has a law and is not on the guard list (law worse than "no change" on Ditwah or on the last 60 days: Padiyathalawa, Pitabeddara, Thaldena, Norwood, Urawa, Putupaula, Holombuwa, Peradeniya, Nawalapitiya; no law at all for Nagalagam Street, Kithulgala, Thalgahagoda, Weraganthota); readings pass `lib/readingQc.mjs` and the latest does not look odd; 3 h rate at or below the trigger and the last hour not rising; rain KNOWN and calm (no storm flag, next 6 h < 10 mm, 24 h p90 < 40 mm): unknown rain means no correction (with the gate off, 26 Oct, a storm not yet forecast, got worse and one real crossing was warned 3 h late). The shadow rows carry levels and bands only; crossing chances are not recomputed (KPIs 4-8 score shadows on levels and bands). `app/api/forecasts/route.ts` passes the run's rain inputs (`stormHorizons` / `rainRisk`, `next6h`, `next24hMm.p90`) to `shadowVariants`; `scripts/store-forecasts.mjs` stores whatever variants it is given. The base level is fixed because the live feed keeps only 26 h of readings (a trailing 7-day base was tested and is only slightly better).

*Gate results* (law vs "no change", mean absolute error in feet, fitted WITHOUT the test period; 3 / 6 / 12 / 24 h): **Cyclone Ditwah** (24 Nov to 8 Dec 2025, held out): all gauges 0.39 vs 0.69, 0.75 vs 1.21, 1.35 vs 1.90, 1.98 vs 2.93; Kelani main stem (Glencourse, Hanwella) 0.23 vs 0.60, 0.50 vs 1.11, 0.95 vs 1.89, 1.63 vs 3.12; Kalu 0.25 vs 0.59, 0.61 vs 1.15, 1.34 vs 2.02, 2.17 vs 3.07; Glencourse 12 h 1.40 vs 2.69, Hanwella 0.78 vs 1.97. No sign that the recession is slower in a big flood (parameters with and without Ditwah are close; a level-dependent ramp gave no gain). **Last 60 days** (30 Aug to 29 Oct 2026, held out): 0.38 vs 0.57, 0.77 vs 1.02, 1.38 vs 1.54, 1.49 vs 1.62 (still biased about 0.9 ft low in that wet spell: a 6-17% gain, not a full fix). **Live week** (23-29 Oct, falling rows, fitted before 21 Oct): 12 h 1.83 -> 1.43 ft, 24 h 2.71 -> 1.97 ft; on the rows where it applies 1.75 -> 0.74 and 3.18 -> 1.04; the 80% range holds 72% -> 81% at 12 h. 26 Oct storm day unchanged; false-alarm runs 279 -> 262 (Dunamale and Rathnapura minor 27-28 Oct, Moragaswewa alert 27 Oct), correct warnings 167 -> 167, 26 real step crossings with none later or hidden. Calm-phase "use no change at 12 / 24 h" gives no gain and is not built. The slow variant: live slow-fall 12 h 0.76 -> 0.70 ft, 24 h 1.21 -> 1.10 ft, history no harm (gain 5-8%). Caveats: the live week was an easy case (a big storm falling away), expect the history gain; the archive logged rain inputs only from midday 26 Oct; Ditwah is one event (2-6 falling limbs per gauge), and the guard list is chosen on the same samples it is reported on.

*Promotion rule for recession-v2 (and -slow).* Promote only after at least 7 live days in shadow that include a rain event, with KPIs 4, 5 and 6 better than live for the variant and KPI 1 and KPI 2 not worse; then the cycle above (versions.json entry, si/ta strings). Ellagawa-type false alarms (a slow rise to a plateau) are NOT addressed by this variant.

*Warning-rule candidates (hidden log, 29 Oct 2026).* Rules that change the CHANCE shown of reaching alert / minor / major run hidden beside the live forecast, so KPIs 1-3 can be scored for them before promotion (the level candidates above only cover KPIs 4-8). Pure module `lib/warningCandidates.mjs` (parameters `lib/model/warning-candidates.json`, constants `DRY_HOLD` in `lib/forecastRules.mjs`, tests `node scripts/warning-candidates.test.mts`). Each variant returns, per step, the shown chance it would have given (0..1 after `shownChance`) and an ETA, and a row exists ONLY where that differs from the live shown chance ("no row" = same as live):
- **`dry-hold`** (**RETIRED 11 Nov 2026**: it failed the improvement gate on 5 Nov and 10 Nov, and a fix that fails twice is dropped; no longer computed or logged, `RETIRED_VARIANTS` in `lib/warningCandidates.mjs`; archived days keep their rows and the nightly still scores them by name; `dryHold()` stays only to re-score old days) (removes): catchment rain of the last 6 h under 1 mm (the run's `rain_past6h_mm`) AND the 3 h rate at or below `STEADY_M_PER_H` AND no heavy rain coming (next-24 h forecast under 25 mm, 24 h p90 under 50 mm, no heavy-rain warning, storm flag off) -> any shown chance of a step the gauge is below becomes `min(shown, 0.15)`, under the 20% "possible" mark. Any unknown input (rain, rate, storm flag) means no hold. Evidence 22-29 Oct: 18 such warning-runs, 0 came true; at 3 mm it would have held back Panadugama's real minor warning, so 1 mm is the limit. Never raises.
- **`rain-onset`** (**RETIRED 11 Nov 2026**, same rule: it added no crossing in 14 days; no longer logged; the `params.rainOnset` block stays because the ground-rain rules read its gauge lists and marks) (adds; port of the fitted rule in the research folder): fast rule on Kithulgala, Holombuwa, Urawa, Nawalapitiya, Peradeniya, Panadugama, Thawalama: forecast rain >= 15 mm in the next 6 h, river within 75% of its usual distance to the alert step and already rising (3 h rise >= 5% of that distance) -> 45% alert, arrival typically 2 h (1-5 h); slow rule on 25 other gauges: >= 25 mm in the next 12 h and within 25% of the distance -> 43%, typically 8 h. Held 3 h after the condition last held. Alert only (no minor rule survived). Shown = max(live, rule). Never lowers. Norwood, Pitabeddara, Deraniyagala (0 of 9, 0 of 5, 2 of 7 followed), Thalgahagoda and Dunamale have no rule.
- **`upstream`** (adds): Nawalapitiya crosses its alert (11.5 ft) -> Peradeniya reaches its alert within 12 h, 45%, typically 5 h (as early as 3 h), held 7 h or until Peradeniya reaches it. Shown = max(live, rule). Never lowers. The three watch-list pairs (Thaldena -> Manampitiya, Panadugama -> Thalgahagoda, Hanwella -> Nagalagam Street) are not logged.
- **`ground-rain`** (adds, 1 Nov 2026; for the local cloudbursts the satellite and forecast miss: 35 of 46 missed fast-river crossings had under 2 mm of satellite rain): HMIS ground rain gauges (NBRO, Met, Irrigation, ACCIMT; `lib/groundRain.ts` `gaugeTotals`, fed by `lib/groundRainLive.ts`, i.e. the data branch's 4.5 h `rain-live.json` state plus the site's own HMIS cache, never a new fetch, never the browser) INSIDE the gauge's catchment measured at least **25 mm in 1 h or 40 mm in 3 h** (the measured-rain warning's marks, not tuned), the gauge's newest record at most 3 h old, AND the river is below the alert step and within 75% (fast list) / 25% (slow list) of its usual distance to it. The gauge lists, steps and usual levels are `rain-onset`'s (`gaugesFrom`); chance and lag are borrowed too (45%, typically 2 h; 43%, typically 8 h), minus the hours since the rain was recorded. No "already rising" test (the point is to warn before the river answers; `rise: true` is a sensitivity run). Held 3 h like `rain-onset` (the trigger counts if it held at the run hour or 1-3 h earlier, from the same 4.5 h state, so the 3 h total is unknown at the 3 h hold). Alert only. Shown = max(live, rule). Never lowers. **Catchment** = the gauge's rain-grid cells in `lib/model/catchments.json` (`catchmentContains`: a rain gauge inside one of the 0.15 degree squares round those cells; a gauge with no entry gets no rule). The cells are the model's, so they also include neighbouring areas that are not truly upstream of a tributary gauge (see `scripts/build-catchments.mjs`): expect some false triggers on the small fast rivers. **1 h / 3 h totals are lower bounds** (HMIS gives only a rolling 24 h sum, `lib/groundRain.ts` section 2); the rule can miss rain, not invent it. Needs the cloud: `/api/forecasts?shadow=1` passes the gauges inside each catchment as `run.ground` (the totals at the run hour and 1-3 h before, relative to the READING time so the log replays); HMIS or the state file unavailable = no row.
- **`ground-rain-wide`** (adds, 10 Nov 2026, KPI cycle round 2; hidden): exactly `ground-rain` (same marks, gauges, catchments, chances, lags, 3 h hold; parameter block `groundRainWide` in `lib/model/warning-candidates.json`) except that the FAST-river rule drops the "within 75% of the usual distance to the step" test and only asks that the river is at or above its usual level and below the step. Why: on 9-10 Nov ground rain fell 3-9 h before Kithulgala, Nawalapitiya and Peradeniya crossed alert, but a flashy river is still far below the step when the rain starts (Kithulgala was at 5% of the distance 6 h before and 23% 2 h before), so the gate kept the rule silent until about 1-2 h ahead (Kithulgala 0 h, Nawalapitiya 1.9 h, both of 2 h needed). The slow-river rule is unchanged (opening it too added 3x the warnings for 2 more crossings). Backtest 27 Oct - 10 Nov (`scripts/ground-rain-warning-backtest.mjs`, both variants side by side): warned in time live 14 -> ground-rain 17 -> wide 19 of 34 (KPI 1 41.2% -> 50% -> 55.9% on the backtest's runs); false-alarm groups 96 -> 108 -> 113; KPI 2 "possible" did-not-happen 88.4 -> 88.9 -> 89.4. Both gains over ground-rain come from one afternoon (9 Nov), no Ditwah check is possible (the HMIS rain archive starts 27 Oct 2026), so this is a shadow to judge on the next storms, not a fit. Promotion rule as for the other adding rules.
  *Backtest 27-31 Oct 2026* (`scripts/ground-rain-warning-backtest.mjs <archiveDir>`: rebuilds the inputs from `forecasts/` + `hmis/rain/` on the `data` branch, scores with the KPI 1 / KPI 2 code, same runs as live; it also compares the existing measured-rain trigger, approximated with the HMIS copies of the Irrigation sensors at the gauge and above it). **Too few events to judge**: 8 gauge-step crossings in the window (7 had a model run within 3 h; 2 on fast rivers), because the 26 Oct storm (22 of the 31 crossings in the archive) fell before the HMIS archive began (27 Oct) and the 31 Oct - 1 Nov storm is not in the forecast archive yet. Live warned in time 2 of 7. `ground-rain` (25 / 40): fired on 27 runs (7 gauge-days: Thawalama, Holombuwa, Magura, Ellagawa, Urawa), added 0 catches, +2 false-alarm gauge-days (26 -> 28, none of the 6 judgeable triggers reached alert in 24 h). Sensitivity (NOT adopted): 20 / 30 and 15 / 25 each add 1 catch (Urawa alert 28 Oct, lead 1.0 -> 2.1 h) for +4 / +5 false-alarm gauge-days; 30 / 50 and the "also rising" test add nothing. Measured-rain (Irrigation sensors only): 8 runs, all Thawalama, 0 added. Re-run after the 31 Oct - 1 Nov storm and every few days: the script picks every day that has both archives. Promotion rule as above.
Inputs available at forecast time: all of them, with two approximations. (1) The fit used Open-Meteo's previous-day forecast; live uses the current forecast (`getForecastRainAll`, now also `next12h`), which is better informed, so the live hit rate may differ from the fitted one. (2) The 3 h hold needs the forecast as it stood 1-3 h ago, which the route does not keep: it is read from the SAME model run's hourly series (`ForecastRain.back`), i.e. the model's current view of those hours, and the hold simply does not apply when those hours are missing.
*Storage.* `/api/forecasts?shadow=1` adds `warningShadows: { variant: [{ threshold, shown, etaHours }] }` to a run only when a variant differs from live (nothing changes without `?shadow=1`). `scripts/store-forecasts.mjs` writes them to D1 `forecast_warning_shadow` (`d1/0019_warning_shadow.sql`: station, issued_at, variant, threshold, shown, eta_h) in the same failure-tolerant `.shadow.sql` step that writes `forecast_shadow_points`; the table is created on first use (CREATE IF NOT EXISTS), no manual migration. `scripts/forecast-archive.mjs` adds `candidates: { variant: [{ threshold, shown, eta }] }` to each archived run line (key present, maybe `{}`, once the table is readable; absent = not logged, so earlier days are never counted as "same as live").
*Scoring.* `lib/forecastKpi.mjs` scores KPIs 1, 2 and 3 for each variant exactly like live with the run's shown chance replaced (`crossingsFor`; a step the live run did not list is added from the gauge's known step), over the runs whose day was logged. `kpi/latest.json` and `kpi/days/*.json` carry them under `variants.<name>` (three KPIs), each with `baseline` = live on exactly the same runs, so they are comparable. The public page does not show them.
*Promotion rule.* At least 7 live days in shadow that include a rain event; for an adding rule KPI 1 better than its baseline with KPI 2 ("possible" and "likely" did not-happen shares) and KPI 3 no worse; for `dry-hold` KPI 2 better with KPI 1 not worse (no event it held back). Then the cycle above (Ditwah gate, `versions.json` entry, si/ta strings).

## Forecast KPIs, spec 3 (owner-approved 13 Nov 2026)

New warning rules, computed every night SIDE BY SIDE with spec 1 (`kpi/latest.json`, what `/forecast-accuracy` reads) and spec 2 (`kpi/v2/latest.json`). The public page is NOT changed by this; nothing here touches a forecast, a verdict, an alert or a push.
Owner decisions of 13 Nov 2026: the new targets are **Notice, big rivers, 12 h >= 45** and **Notice, fast rivers, 6 h >= 37**; the old next-hour pair (KPI 7 "fast rises called" 95%, KPI 8 "Rising right" 75%) is retired as targets and kept as records, replaced by ONE number;
the Minor 30% / Major 10% display limits stay until an honest chance model is promoted (no change now).

*Where.* `lib/forecastKpi.mjs` (the `v3*` functions at the end of the file, pure), `scripts/forecast-kpi.mjs` (the last step, "spec 3": a failure there is a warning, never a failed night), tests `node --experimental-strip-types --no-warnings scripts/forecast-kpi-v3.test.mts`.
Output: `kpi/v3/latest.json` (`window` = the final days of this run, exact from the runs; `rolling` = the day files of the last 365 days) and `kpi/v3/days/YYYY-MM-DD.json` (one day's sums and small histograms, about 40 KB; summed for the rolling window so the archive is not re-read).
Spec 1 and spec 2 files are byte for byte unchanged (proved by running the old and the new script on the same archive and diffing every file).
A day is **final** when its 24 h outcomes can no longer change (two days after it ends, readings present). Only final days are summed. The first loaded day of a run is an **edge** day (its previous day is not loaded, early floods may lack their lead runs): never summed, and a complete file written earlier is never replaced by an edge one.

**Two layers, never mixed in one sentence.**

*Lab yardstick, "Notice"* (a comparison scale, not "the share of rises we warned"). A flood = a crossing of a step from below (the same events as KPI 1). Its **lead run** = the latest run of that gauge issued at or before the flood time minus the lead (+ 0.25 h), accepted if issued no more than lead + 1.5 h before it; lead = 12 h big rivers, 6 h fast rivers (the short-forecast gauges, Peradeniya included).
No run in the 3 h before the flood, or no lead run: **missed** (counts as not warned). The lead run's river already at or above the step: **already at the step** (not scored, counted beside). Else the flood is scored with the lead run's **model chance** (`p_model`, the unrounded chance; before 12 Nov 2026 the 5%-rounded `probability`).
Per gauge and step a **bar** is set so that warnings may be on in false-alarm hours for at most 2% of the window's calendar hours (24 x days): false-alarm hour = a run below the step, with a chance of at least 5% (the floor), whose 24 h outcome is known and "did not reach the step"; each run stands for the hours to the next run of that gauge, at most 3 (cadence weight).
Hours above the bar warn, hours at the bar warn in proportion; a warning needs at least 5%. **Notice = floods warned / (scored + missed)**, per river type. Inflating or deflating every chance cannot raise it: the bar moves with them. A forecaster that knows nothing scores low; a perfect one scores 100. Compare only inside one window.
Every false-alarm hour and flood is also kept in the day file in 1% bins, so the rolling number is within about half a point of the exact one.

*Targets* (`targets[]` in the file): Notice big 12 h >= 45, Notice fast 6 h >= 37. `met` is **null (not judged)** unless the window is a rolling 12 months (365 days) with at least 30 scored floods from at least 8 storms (storms = floods linked by gaps of 72 h or less). When one storm holds more than 15% of the floods the number must reach the target with AND without that storm.
The paired interval against river height alone needs the lab's bootstrap and is not computed here: a judged `met: true` reads "the lab confirms the interval". A short window prints the point and `pointAtOrAboveTarget`, never "met".

*Public records* (what the page showed; "a warning showing" = a shown chance of 20% or more, "about 2 in 10"). The shown chance is the archived `p_shown` where the line has it (from 12 Nov 2026, see "Level-model hidden trial"); otherwise it is recomputed as `shownChance(probability)` and counted as **recomputed** (`sources` in the file):
exact for big gauges, an UPPER BOUND for fast gauges (their 12 h and 24 h horizons are hidden on the page). Records have no target and no pass/fail except P3.
- **P1 Notice at fixed leads**: of the times a river rose to a level, the share with a warning already showing at the lead (big rivers 12 / 6 / 3 h, fast and tidal rivers 6 / 3 / 1 h), per level. Rises already at the level at the lead run are left out and counted beside; a rise with no lead run counts as "no warning showing" and is counted beside; judgeable only when 90% have a lead run. The tidal gauges (Nagalagam Street, Peradeniya, Thalgahagoda) are one line apart.
- **P2 Warning hours that did not come true**: hours per gauge per 30 days showing a warning for a level the river then did not reach within 24 h. One run per station-hour, "any level" counts an hour once, unknown outcomes left out and printed. A 2-in-10 statement is expected to fail 8 times in 10: read it only beside P1.
- **P3 Came true**: per printed tier ("under 1 in 10", "about 1 in 10", "about 2 to 4 in 10", "about 5 or more in 10") and level, the share of hours that came true within 24 h. The only pass/fail: a tier with at least 300 hours fails when it is more than 5 points (under 2 in 10) or 10 points (from 2 in 10) off the stated chance. Hours at the display limit (Minor 30%, Major 10%) are a separate line, "at the limit", never judged. Pass/fail is meant for a 12-month window (`judgedAsPassFail`); a shorter window is a record.
- **P4 Surprises**: of the rises, the share with no warning showing even 1 h before.

*Next hour.* One lab number, **rise catch at 10% of false hours**: per river, sort its hours by the Next hour rate (m/h); the bar leaves 10% of that river's false hours (rise under 1 cm) above it, ties split; the number = share of all fast rises (10 cm or more in an hour) whose rate is above their river's bar. Chance = 10, perfect = 100. No target was set for it (the owner retired the old pair as targets; it is a record and a comparison number).
Hours = one run per Colombo station-hour of a scored non-tidal gauge. The rate and the word are the archived `nh_rate_m_h` / `nh_word` where the line has them (from 12 Nov 2026), otherwise rebuilt by the rules of the day (`wordSource` in the file). Records: **R1** share of hours with a rise of 10 cm or more where the tile said Rising, **R2** share of Rising calls followed by a rise of 1 cm or more, **R3** share of hours showing Rising (and the share of hours without a rise that said Rising).

*Not computed nightly.* The free chance score, the honest-words interval gate, every paired interval and the accepting rule for a new model need the leave-one-block-out fit and the bootstrap over the whole archive: they stay in the lab. A model version change should start a new window: day files carry `versionsHash`, but the nightly sum does not separate versions, so judge a promoted model on a replay or on day files of one version only.

## Learning pipeline (nightly observations -> models, 27 Oct 2026)

Owner: "we need to use all that data to improve our forecasting." One job, `scripts/learn-all.mjs` (maths in `lib/learnAll.mjs` + `lib/learnedParams.mjs`; tests
`scripts/learn-all.test.mts`, `scripts/feedback-learn.test.mts`), started by the Cloudflare scheduler at 18:50 UTC (00:20 Sri Lanka) via
`.github/workflows/learn-all.yml` (GitHub cron 18:55 as backup; the old `feedback-learn.yml` is manual-only now: learn-all contains its job). **Deploy the worker after editing
`workers/scheduler`** (`wrangler deploy`). Dry run: Actions -> Learn all -> `dry_run`, or locally
`node --experimental-strip-types --no-warnings scripts/learn-all.mjs <data-branch checkout> --dry-run` (reads D1, writes and sends nothing).

```
D1: forecast_feedback, street_flood_reports, flood3d_reports, observations (7 d), forecast_runs/points (21 d), street_rain_ground_log (45 d), street_rain_log
data branch: hmis/rain/, rain-correction/log/, stations.json, previous learned/*
        |
        v   one gather (feedback-learn.mjs gather() + flood3d + ground log), one join
 [1] unified observation table ----------------------> learned/observations.jsonl   (public-safe, cumulative, one row per answer / report)
        |                                                gauge level + 3 h rise (nearest gauge and the town's gauge), rain at the spot (ground gauge <= 5 km, else
        |                                                gauge-corrected satellite), the forecast that was showing, flags (cross-check, contradicted, pin, accuracy, photo, EXIF)
        +--> [2a] street-water level per gauge ---------> learned/town-params.json    (now also from 3D-map reports, weighted by trust)
        +--> [2b] ground-rain mark proposals per zone --> learned/learned.json        groundRain  (proposed = true, wired = false, + backtest)
        +--> [2c] forecast correction + "worse while rising" feature test --> learned.json  forecast  (wired = false)
        +--> [2d] 3D-map re-fit trigger ----------------> learned.json mapRefit + GitHub issue "3D flood map: re-fit due" (label map-refit); prep.py stays manual
        v
 [3] owner: Slack digest "What we learned" block (scripts/feedback-digest.mjs reads learned.json), dashboard export `learned.json` (scripts/feedback-export.mjs),
     the town-params Slack line (new street level / rain mark), About card (counts only, unchanged)
```

**Rules.** No learned value changes an official step, a verdict, a push level or a live rule. Values are bounded and evidence-gated (3 independent answers on 2 days); proposals
carry `proposed: true, wired: false`; switching a rule live is the owner's decision (the switch criteria are in "Ground-gauge street rain").

**1. Observation table** (`learned/observations.jsonl`, version 1). One row per answer ("Is this right?"), street-flood report and 3D-map report, joined once its next 3 h of gauge data
exist (rows younger than 3 h wait a day) and then kept (`observations` holds only 7 days, so the file is the long-term record). Public-safe: an allowlist (`PUBLIC_KEYS`), a 3-hour
Sri Lanka time bucket, an area NAME (town, gauge or 3D-map reach) and NO coordinates, hashes, person codes, notes or photos; `assertPublicSafe` fails the job rather than write anything else.
Exact positions (3D-map pins) are used inside the run to join rain / gauges and find neighbours and are dropped. Flags: `check` (the "worse" cross-check, lib/feedbackCheck.mjs),
`contradicted` (two or more other people within 400 m and 6 h, or the same named flood, said the opposite and outnumber agreement 2:1), `pin`, `lowAccuracy` (GPS > 150 m), `photo`,
`exif` (the photo's EXIF time and place agree: true / false), `outlier` (owner-marked in D1).
Photo columns: the 3D-map work is adding them; `photoInfo` reads `photo_key | photo | has_photo | photo_id | photo_ok` and `exif_ok | exif_agree | photo_exif_ok`. Until they exist every report counts as "no photo".

**2a. Street-water level.** The 3D-map reports join the street-level evidence at the live level of the nearer of Nagalagam Street / Hanwella: "water here now" at the level stored with the report
(Hanwella: the 10-minute sensor when present), "flooded last time" at the named flood's peak at Nagalagam (Ditwah 8.4 ft, May 2016 7.64 ft). "Stayed dry" and map checks say where, not when: not used.
`reportStrength`: a bare answer 1.0; depth +0.10; GPS <= 50 m +0.15 (<= 150 m +0.05); dragged pin -0.10; photo +0.15, photo with agreeing EXIF +0.25; recalled past flood -0.20; capped at 1.5.
Excluded (0): test / outlier / contradicted, GPS worse than 500 m, a photo whose EXIF disagrees. The estimator is the lowest level where the cumulative weight of wet reports reaches 2, so with every weight under 2
at least two reports are always needed and weak evidence (weights below 1) needs more; everything else (3 independent answers on 2 days, clamp to [0.6 x minor mark, minor mark], contested check) is unchanged.

**2b. Ground-rain marks.** `fitGroundRain`: per rain zone and per trigger (1 h incl. peak, 3 h, 24 h) from the shadow log (`street_rain_ground_log`, ground and corrected tiers) and independent wet reports
(street reports deep/little, "water on road / yard / inside" answers not marked far from the gauge, trusted 3D-map "water now"): the highest mark that still catches 75 % of the reported floods = proposed
"possible", 50 % = "likely" (not below possible), clamped to 0.5-1.5 x the live shadow mark, scored like `scripts/ground-rain-backtest.mts` (hit within 12 h before / 3 h after the report; unmatched alarm episodes).
Gates: 3 independent reports on 2 days, 2 days of shadow steps. Output per zone: current marks, proposed marks, and the backtest of both on the same steps. Nothing switches automatically.

**2c. Forecast.** The per-gauge momentum factor walk-forward test of `lib/learnedParams.mjs` is re-run every night (result in `learned.json forecast.momentum`; unchanged `useful` / `wired = false` rules).
`worseFeatureTest` adds: does "worse while rising" at a gauge in the 3 h before a forecast was issued predict that forecast being too low? Leave-one-day-out least squares, shrunk, 0 to 0.8 ft per report (up to 3),
scored only on rows that have such a report; `useful` needs at least 8 held-out points on 2 days and a 5 % lower miss. Even then it is not wired.

**2d. Map re-fit.** `mapRefitStatus`: a reach (the `AREAS` boxes of `lib/flood3dReports.ts`) is due when at least 10 new (status `new`) reports of strength > 0 came from at least 3 people. The workflow then opens one
GitHub issue (label `map-refit`) with the counts; running `scripts/flood3d/prep.py` (heavy) stays manual or a later Mac-mini workflow.

**D1 cost.** The learn job's ~30k rows, `flood3d_reports` (<= 5000, small), `street_rain_ground_log` 45 days (indexed on `obs_ms`, about 6 zones x 48 a day). Nothing scans `curw_levels` or the verification view.

**Known limits (27 Oct).** The shadow log holds one day, so ground-rain proposals are "waiting" until two days and three reports per zone exist; the first 3D-map reports are only now arriving; the forecast tests have a few
held-out points. All of that is shown as counts in `learned.json` rather than hidden.

## Reasons to come back (return-visit features)

Design rule: every loop must be useful, honest and optional. No streaks, no counters that shame, no fake urgency, nothing that
makes a calm day look alarming or a dangerous day look fun. No account anywhere; what is remembered lives in the visitor's
browser, except an opted-in push subscription. Strings: `lib/i18n/return.ts` (Sinhala and Tamil are drafts needing native review).

1. **Your places (personal glance).** The star on a gauge or town page already saved a place in `localStorage` (`sl_favourites`);
   the home page now opens on "Your places": one plain line answering "are my places OK?" ("All 3 of your places are calm" or
   "Wellampitiya: Get ready. 2 other places are calm"), then a row per place with verdict, trend and rain. The instant, personal
   answer is the reward, and it is the thing worth returning for. Missing data is never shown as calm. The visitor's own street level
   (`sl_my_levels`) is applied, so it matches their town page. Code: `app/MyPlaces.tsx`, `lib/placeGlance.ts` (same
   `loadTown`/`assessTown` as the pages), `GET /api/places-state`, `lib/myPlaces.ts`.
2. **Alerts at the right time (Web Push) + installable app.** "Tell me when it changes" sends ONE push when a pinned place rises to
   "Get ready" or worse (for someone who marked their spot as low ground, very heavy rain at 100 mm counts too; nothing else about rain pings), and ONE all-clear after two calm checks in a row (closure matters). Never for
   a plain "keep an eye", never twice for a wobble (3 h flap guard, `pushStep` in `lib/myPlaces.ts`). Optional short morning summary at a time they choose,
   skipped when a person's places cannot be read. Each subscriber's own settings decide which of these they hear (see "Alert settings" below). Subscriptions: D1 `push_subscriptions` (endpoint + two public keys + place keys +
   language; nothing else; "Turn off alerts" deletes the row; dead endpoints are deleted). PWA: `app/manifest.ts`, `public/sw.js`
   (network first, last-known page offline, push handler), a quiet dismissible install card after a second-day visit or a pinned place
   (`app/ReturnShell.tsx`). Sender: `scripts/push-notify.mjs`, run at the end of `gsmap-snapshot.yml` (every 30 min) and by
   `push-notify.yml` (morning, stats, manual test and broadcast). Telegram channel option for later: a bot posting the same rise/all-clear text from
   `pushText` to a public channel needs only a bot token and a call in the sender.
3. **Closure and trust: removed.** The town-page "How our warnings did" section (what we said about street water, neighbours' answers, a score) and `GET /api/town-outcome` were removed on 26 Oct 2026 with the public rain warning; the answers are still collected (`street_flood_reports`) and reviewed monthly.
4. **Contribution reward.** After "Did the streets near you get water today?" the thank-you says what the answer joined ("joins 14 from
   Wellampitiya this month") and, for rule towns, that answers tune the 100 mm warning, and invites a return tomorrow to see how the
   warning did. Counts below 3 are never shown (k-anonymity: `K_MIN`, `shownCount`); the API returns totals only.
5. **Daily anticipation without alarm.** One "Today" line (rain expected over the next day: dry / some / about N mm) and a calm season
   line (monsoon context from the month) on the Your places card; optional morning push (above). The season line is hidden when
   something needs attention.
6. **Send to family.** "Send to family" shares the first pinned place's page (its OG card already shows the town verdict) through the
   phone's share sheet or WhatsApp.

### What the owner must set (nothing breaks until then: the buttons simply stay hidden)

```
# 1. Generate a VAPID pair once (keep the private key out of git)
cd sl-water-levels && node -e 'const k=require("web-push").generateVAPIDKeys();console.log(k)'
# 2. Public key: Vercel (production), then redeploy
vercel env add VAPID_PUBLIC_KEY production
# 3. Both keys: GitHub Actions secrets
gh secret set VAPID_PUBLIC_KEY
gh secret set VAPID_PRIVATE_KEY
# 4. Check delivery: subscribe on the site, then (manual runs are dry runs unless dry_run=false)
gh workflow run push-notify.yml -f mode=test -f dry_run=false
```

#### Alert settings (what each subscriber chose)

"Alert settings" (Your places card, next to the alerts switch; and More on phones) lets each browser choose, per subscription:
which of its pinned places to hear about (all by default); the lowest river level that should send an alert (**Get ready**
= Alert level, the default and what everyone had before; **Flooding likely** = Minor level; **Move to safety** = Major flood);
"my spot floods in heavy rain" per canal town (default off for everyone: one push at 100 mm of satellite rain and its all-clear, only
for the places they marked; see the Street-flood validation section); a reservoir upstream starts releasing water (default off); all-clear (default on); a morning summary at a
chosen half hour from 05:00 to 09:00 Colombo (default off); quiet hours in Colombo time (default off; **Major flood always comes through**, everything else waits and is sent when quiet hours end, if still true); occasional
announcements from the site (default on); and a "Send me a test alert" button.

- **Stored** in D1 `push_prefs` (`d1/0004_push.sql`, created idempotently like the other push tables): one JSON text of choices and, in a second column, the
  sender's memory of what that person was told per place. No row means the defaults. Deleted with the subscription. Edited through `POST /api/push/prefs`
  (the push endpoint is the key, like turning alerts off), without subscribing again. Rules and sanitising: `lib/pushPrefs.ts`.
- **Applied** by `scripts/push-eval.mjs` inside `scripts/push-notify.mjs`: the shared rise / flap / all-clear state machine (`pushStep`) now runs per subscriber on
  the level they asked for; a rise below their chosen level advances silently; an all-clear goes only to someone who was actually told, and only if they want it.
  A subscriber is seeded from the shared `push_place_state` the first time, so nobody is told twice about a flood already announced.
- **The test button** shows a notification on this phone through its own service worker, at most once a minute. It proves permission and display; it does
  not travel through the push service, because the site deliberately never holds the private VAPID key (only GitHub Actions does).
  For a true end-to-end check use `gh workflow run push-notify.yml -f mode=test -f dry_run=false` (newest subscription only).
- Tests: `node --experimental-strip-types --no-warnings scripts/push-prefs.test.mts` (defaults, filtering, levels, quiet hours, all-clear, broadcast, stats)
  and `scripts/push.test.mts` (the whole sender).

#### Flood news board: cover thumbnails

Owner decision, 15 Nov 2026: every row of the Flood news list (home card, `/news`, "In the news" on river and reservoir pages, all one `NewsRow`) shows a
small cover image beside the headline, linked to the article. This widens the earlier rule ("headline + link + 20-word first sentence"); we still keep no article text.
- Source, from data already fetched: Newswire feed (`<img>` in the description, else `content:encoded`) and its WordPress backfill (`_embed=wp:featuredmedia`, the
  medium file); Daily Mirror feed (`<image><url>`); Ada Derana's feed has no picture, so the story page's `og:image` is read for at most 12 stories per refresh
  and cached 30 days per story.
- `lib/newsImage.ts` accepts only https, no query, jpg/png/webp, on `www.newswire.lk`, the Daily Mirror object-storage host and `media.adaderanaenglish.lk`
  (exact hosts and paths, also in `next.config.ts` `images.remotePatterns`; the test checks they agree), and drops tracking pixels, logos and anything declared under 100 px.
- `app/NewsThumb.tsx`: `next/image`, 96x64, lazy, empty alt, never hotlinked raw. With no image, or if it fails to load, nothing is rendered and the row looks as before.
- `/api/news` (push sender) does not carry the image. Tests: `node scripts/news.test.mts`.
- If a new outlet host appears, add it in both places; an unlisted host simply gives no thumbnail.

#### Flood news alert (opt-in, off by default)

A switch in Alert settings, "Flood news: a notification when a new flood or water-release story is reported", with a choice of
"All of Sri Lanka" (default) or "Only my places and their rivers". Prefs `news` / `newsScope` (`lib/pushPrefs.ts`); the same
"places and settings you chose" on the privacy card, nothing new stored about the person. A news report, never an official
warning: the notification says "News: <headline>" and "Reported by <outlet>. A news report, not an official warning."; tapping opens
`/news#<item id>` (each row has that id and a soft highlight). Rules, all in `scripts/push-news.mjs` (pure) and run inside the
30-minute check of `scripts/push-notify.mjs`:
- Items come from `GET /api/news?hours=6`, which reads the same 10-minute cached `getNews()` as the /news page (no new news-site request). Only
  items the keyword rules said "yes" to by themselves (`NewsItem.sure`): never a model-confirmed borderline one. A bare "rain" story needs a
  heavy / flood / warning word, a Cyclone tag needs cyclone / depression / storm, exam-schedule and dengue stories are dropped.
- One alert per story: the board already merges identical headlines; the sender also merges re-worded copies (headline word overlap >= 0.6)
  within a batch and against what that person was already sent. Never sent twice to a person.
- Never older than 3 h at send time, and never published before the person switched the alert on (no backlog).
- **Ranked by urgency** (`newsTier()` in `lib/newsClassify.ts`, headline keywords, no AI). Tier A = official warnings and orders: Irrigation Dept
  flood warnings (minor / major / amber / red), NBRO / DMC landslide and evacuation warnings, spill-gate / sluice / reservoir release reports,
  evacuations, deaths / missing. Tier B = everything else (weather outlooks, cyclone tracking, rain forecasts, disruption). Tier A does NOT count
  toward the 4/day cap: it has its own safety cap of 6 a day (`na`) and is chosen first within a check; it still dedupes and keeps the 3 h freshness.
  Tier B: at most 4 a day (Colombo day) and 2 per check per person. (On 26 Oct the 4/day cap was spent on cyclone and rain stories by 11:00 and
  blocked the later Kalu Ganga / Mahaweli warnings, NBRO landslide warnings and the Kelani amber warning.)
- Quiet hours 22:00-06:00 Colombo (plus their own quiet hours): news is DROPPED, not queued; a story from the night is still sent after 06:00 only
  while it is under 3 h old. Exception: tier A evacuation, major-flood, red-alert and landslide-evacuation orders (`newsNightOk()`) may pass the
  22:00-06:00 window; spill-gate reports, minor flood and amber warnings wait for the morning. The person's own quiet hours are always respected.
- "Mine": the story must name one of the person's pinned towns (`NewsItem.towns`) or the river basin of one of their places (`Glance.basin`,
  `NewsItem.rivers`, which also holds the basin of a named reservoir). Names are matched by `namesIn()` in `lib/news.ts`; when a story names
  nothing we know it is not sent to "mine" people. No readable place = nothing, never everything.
- Memory: `push_prefs.state.nw` = `{ since, d, n, na, s: [{ i, t, m }] }` (switch-on time, today's tier B count, tier A count, ids + word keys of the last 12 sent); dropped when the
  switch is turned off. No new table, lookups by endpoint only. If /api/news cannot be read nothing is sent and the memory is kept; if nobody has the
  switch on the news is not requested at all.
- Tests: `scripts/push-news.test.mts` (rules) and the Flood news block of `scripts/push-prefs.test.mts` (through the sender).
  Replay on the live board without sending anything or touching the database:
  `SITE_URL=https://waterlevels.lk node --experimental-strip-types --no-warnings scripts/push-notify.mjs --news-preview --hours 48`.

#### Owner broadcast (manual only)

One message from the owner to every subscriber who has not turned off "Occasional announcements from the site". It never runs by itself: it exists only as a
manual `workflow_dispatch` run, and the job refuses to start a broadcast from any other trigger. `dry_run` defaults to **true**, which prints only the recipient
count (never an endpoint) and sends nothing. The url must be on `https://waterlevels.lk` (empty = the home page); title up to 80 and body up to 240
characters; `language` is all, en, si or ta (by the language the person uses the site in; the text is sent as you wrote it). Announcements ignore quiet hours:
send them in the daytime (Colombo). The dry run says how many recipients are in their quiet hours right now.

```
# 1. count only (nothing is sent)
gh workflow run push-notify.yml -f mode=broadcast -f title="New: choose your alerts" -f body="Open Alert settings to pick what you hear about." -f url="https://waterlevels.lk/en" -f language=all
# 2. send for real
gh workflow run push-notify.yml -f mode=broadcast -f title="New: choose your alerts" -f body="Open Alert settings to pick what you hear about." -f url="https://waterlevels.lk/en" -f language=all -f dry_run=false
gh run list --workflow push-notify.yml --limit 3     # then: gh run view <id> --log
```

#### Subscriber stats for the owner

The 06:10 Colombo run posts one line to Slack (`SLACK_WEBHOOK_URL`): subscribers, new in 24 h, by push service (apple / google / mozilla), by language, top five
followed places, how many chose their own settings, messages sent in 24 h. Counts only, no endpoints. Run it any time: `gh workflow run push-notify.yml -f mode=stats -f dry_run=false`
(with `dry_run=true`, the default, the line is only printed in the run log).

### What to measure

Umami events (already on the site): `alerts_on`, `alerts_off`, `share_places`, `pwa_prompt`, `pwa_installed`. Push opt-in rate =
`alerts_on` / visitors with a pinned place. Push volume and failures: `SELECT kind, SUM(sent), SUM(gone), SUM(failed) FROM push_log GROUP BY kind`
(counts only). Active subscriptions: `SELECT COUNT(*) FROM push_subscriptions`. Return visits: Umami returning-visitor share on `/`
before and after. Answers per month per town: `street_flood_reports`. Watch for: all-clear pushes outnumbering rises (hysteresis too loose),
`gone` rising (people muting).

## X account

**Post less, only what matters (owner decision 4 Nov 2026).** The account had 4 followers and ~20 posts a day, many of them low-interest ("X reservoir has stopped
letting water out", "Nalanda (668 cusecs) is letting water out"). The test for every post kind is "would a person in that area care right now?":

| Post kind | Now |
|---|---|
| Gauge rises to Alert / Minor / Major (and step-ups), several rivers at once ("rivers rising") | Own post, never held by the routine cap, hashtags |
| All-clears (only for what we posted about) | Own post, never held by the routine cap, no hashtags |
| New official DMC / Irrigation bulletins | Own post, urgent, hashtags |
| Morning summary (evening one only with `X_EVENING=on`) | Own post, exempt from caps, no hashtags |
| Reservoir "started / stopped letting water out" | **No per-reservoir posts.** ONE daily **reservoir digest** instead |
| Storm update (hourly river update) | Only when a gauge of that river is at Alert or above (a river merely "rising towards" a mark is no longer posted: the Alert rise itself is). Routine: counts against the daily cap |
| Heavy-rain heads-up (100 mm forecast) | Kept, routine: counts against the daily cap |
| "How to use the site" series post (`scripts/x-series.mjs`, 19:30) | Unchanged (one a day, its own budget line); judge after a month |

- **Reservoir digest:** `reservoirDigest()` in `scripts/x-engine.mjs` (not part of `evaluate()`, which Instagram shares and which still reports reservoir starts/stops; `x-post` drops those two types with `keepWorthPosting()`). Once per Colombo day, run between 10:30 am and 3:00 pm (after the Irrigation sheet's daily reading is in), it lists the reservoirs letting water out in today's or yesterday's reading (spill >= 300 cusecs, gate release >= 2,000), biggest first: "5 reservoirs are letting water out (26 Oct readings): Nalanda 668 cusecs, Ukuwela 400 cusecs, Kotmale 350 cusecs and 2 more. Daily agency readings, not live." (`composeReservoirDigest` in `lib/xCompose.ts`; template wording, no model, no hashtags). Nothing releasing, or the sheet unreadable: no post (unreadable leaves the day open for a later run in the window). Exempt from caps (it is once a day by construction); it shares a combined post when a summary or alert is due in the same run (`reservoir_digest` group in `lib/xAggregate.ts`). Memory: `x_state.main.rd` = the day it was decided.
- **Daily cap for routine posts:** `X_DAILY_MAX` (default **4**, was 15 for everything non-urgent) counts routine posts (storm updates, rain heads-ups: D1 `x_posts.kind = 'storm'`) per Colombo day. `capBatch` in `lib/xAggregate.ts`: a batch with any priority event (`isPriority`: Alert+ rise, rivers rising, all-clear, bulletin, summary, digest) is never held by it, only by the overall `urgentMax` (40). Held posts are logged in D1 as `held` and Slack is told.
- **Hashtags (`lib/xCompose.ts alertTags / withTags`):** only on Alert-and-above rises and relayed bulletins, on a last line, at most 3: `#lka`, the river in CamelCase (`#KaluGanga`), and the district (`lib/districts.ts`, e.g. `#Kalutara`) or, when the gauge has no district, the gauge's town (`#Ratnapura`). Bulletins: `#lka` + the first basin. Combined posts take them from their most important rise or bulletin. When the post is too long the town/district tag is dropped first, then the river, then (never over 280) all of them; `composeCombined` reserves room for `#lka` before cutting content. The language model is never offered hashtags (it must not write them; the code appends the post's own after the checks), so routine posts (digest, summaries, storm updates, all-clears) carry none. Sinhala/Tamil drafts are unchanged (they are thread replies built from push strings, no hashtags). Tags are English/ASCII only, so X's length count (1 per Latin character) is exact.
- **Site link:** the gauge page's "Getting ready" card (`app/StationHelpCard.tsx`, shown only at Alert or above) ends with a small "Follow on X for alerts" link (`common.followX` in en / si / ta; si and ta are drafts needing native review) to https://x.com/waterlevelslk, new tab, `rel="noopener noreferrer"`.
- Tests: `scripts/x-post.test.mts` (digest, `keepWorthPosting`, hashtags, cap end to end), `scripts/x-aggregate.test.mts` (combined digest and tags, `capBatch`), `scripts/x-luna.test.mts` (model never writes tags; code appends them).

**One post per run (aggregation, 27 Oct 2026).** The owner did not want a stream of small posts. Each `x-post` run collects every event that
would post (river rises, storm updates, reservoirs, warnings, all-clears, the summary) and sends ONE combined post (`lib/xAggregate.ts`): a
short plain sentences, most severe first ("6:16 am: The Kelani is in minor flood at Hanwella (10.4 ft) and still rising. The Maha Oya at Holombuwa (8.6 ft) and the Attanagalu Oya at Dunamale (8.3 ft) have reached alert level."), rivers at the same step share a sentence, one action line ("Near these rivers? Move valuables up.") when something is Alert or worse, "Emergency: 117." when it is Minor/Major or a warning, and the site link once (only when `X_LINKS` allows, it costs more).
A lone event keeps its own wording (and the gpt-6-luna writer); combined posts are template-only and every number is checked against the facts.
- **Hold window:** if a post went out less than `X_MIN_GAP_MIN` minutes ago (default 45) routine updates are kept in the memory (`x_state.main.deferred`,
  dropped after 3 h) and join the next combined post. Urgent ones (a gauge reaching Minor/Major, any official warning) go at once, together with what is waiting.
  A post that fails (403/429) keeps its events the same way; the pause-on-401/403/429 rule is unchanged.
- **Daily cap, budget, dedupe** count the combined post once (key = the event's own, or `combo:<half-hour>:<hash>`).
- **Length:** 280 weighted characters (links 23). If the lines do not fit, the most severe are kept and it ends "+N more on waterlevels.lk"; never a thread.
  `X_LONG_POSTS=1` (repository variable; X Premium accounts only) writes the same sentences as short paragraphs (flood / alerts / action), aims for 400-700 characters, names at most 10 rivers and then says "...and N more rivers at alert level or higher, see waterlevels.lk" (hard limit 25,000):
  `gh variable set X_LONG_POSTS --body 1`. Off by default; a non-Premium account gets an API error for text over 280.
  **A refused long post no longer pauses posting (11 Nov 2026).** With the switch on and no Premium, X answered 403 ("This account cannot create Posts longer than
  280 characters"; on 6-10 Nov the generic "You are not permitted to perform this action") and every 403 paused posts, replies and reposts for 6 h, then the same long
  text was tried again: in the 8-11 Nov flood week posting was paused in 22 of 26 sampled runs and held updates expired after 3 h. Now a post over 280 that gets either
  403 is rebuilt from the SAME events in the short form and sent once (picture reused); if X takes it the post is recorded with the text and cost really sent, nothing is
  paused, Slack is told once per Sri Lanka day (with `gh variable set X_LONG_POSTS --body 0`), and `meta.shortUntil` keeps runs short for 24 h (then one long attempt is
  made again). If the short post is refused too (not as a duplicate) the usual pause applies. A 403 on a text of 280 or fewer, a duplicate, 429 and 401 behave as before.
  A 403 pause stored before this change is cleared once on the first live run (`meta.pauseFixDone`). Held updates are stored as events, never text. Tests: `scripts/x-post.test.mts`.
- Preview without posting: `node --experimental-strip-types --no-warnings scripts/x-post.mjs --mode preview --events events.json`; tests: `scripts/x-aggregate.test.mts`.


An automated X (Twitter) account that posts river alerts, all-clears, storm updates and a morning summary. Everything is
built and runs in **dry-run**: each post is sent to the owner's Slack marked `DRY RUN`, nothing goes to X, until the owner
creates the account, adds the keys and flips one switch.

### How it works

| Piece | Where |
|---|---|
| Decides what changed (gauges, reservoirs, official bulletins, storm mode, morning/evening summary) | `scripts/x-engine.mjs` (reuses `pushStep` from `lib/myPlaces.ts`, so X and push alerts agree on rise / all-clear / flap) |
| Writes the posts (gpt-6-luna with the voice guide and checker; templates as the fallback) | `lib/xCompose.ts` |
| Gate (off / dry / live), OAuth 1.0a signing, `POST /2/tweets` | `lib/xClient.ts` |
| One run: read the site, decide, compose, send, remember | `scripts/x-post.mjs` |
| Schedule | `.github/workflows/x-post.yml`: started after every satellite-rain snapshot (every 30 min), plus a 06:30 Colombo cron; one run at a time (`concurrency: x-post`) |
| Memory | D1 tables `x_posts` (every post, status, estimated cost) and `x_state` (what was last said per gauge / reservoir / street zone / bulletin); `d1/0006_x_posts.sql`, created idempotently by each run |
| Tests | `node --experimental-strip-types --no-warnings scripts/x-post.test.mts` |

Data read: `/api/levels` (levels, status, next-hour forecast), `/api/reservoirs` (spill / release), `/api/warnings`
(current DMC / Irrigation bulletins, new), and `/api/places-state` (rain expected). Heavy rain over a canal town's low spots is never posted. A source that cannot be read leaves its memory unchanged: unknown is never "calm".

Post types: **alert** (a gauge rising to Alert / Minor flood / Major flood; gauges of one river rising together are one post; when 3 or more rivers rise to Alert (or are rising towards it in storm mode) in the same run they become ONE national "rivers rising" post naming the worst 3, while Minor / Major crossings keep their own posts),
**all-clear** (after 2 calm checks, only for something we posted about), **reservoir digest** (one post a day listing the reservoirs letting water out: spill from 300 cusecs, gate release from 2,000; there are no per-reservoir start / stop posts any more), **official warning** (a new bulletin
issued in the last 6 h, passed on once), **storm mode** (3+ gauges at Alert, any Minor/Major, 3+ rising towards a mark, or 100 mm
forecast: hourly update per affected river, at most 3 rivers, an unchanged update waits 3 h; with its next-hour forecast and range, called
a forecast) and the **morning summary** (06:30 to 11:00 Colombo, once a day; `X_EVENING=on` adds one at 18:00 to 21:00).
Limit: 4 routine posts a day (`X_DAILY_MAX`: storm updates and rain heads-ups); Alert+ rises, all-clears, bulletins, summaries and the digest are not held by it, up to 40 posts a day in all.

Words: **gpt-6-luna writes every post** (all kinds, official-warning relays included) in a calm, caring, local human voice, with the
deterministic template as the fallback. The model (Responses API, same conventions as `lib/openai.ts`: plain fetch, JSON-schema output,
`store: false`, per-run call cap `AI_MAX_CALLS_PER_HOUR`, default 60) is given a compact JSON of the facts (river, station, level in ft, mark,
trend, next-hour forecast and range, time in Sri Lanka, rain mm, reservoir cusecs, warning summary, post kind) plus the last 5 posts so it
varies its wording, and a voice guide with a few made-up example posts per kind (`LUNA_INSTRUCTIONS` in `lib/xCompose.ts`). It never writes
links (the code adds one when `X_LINKS` allows). Its text is accepted only if `validateLlmText()` passes: every number is in the facts
(formats like 22.0 vs 22 and "4.10pm" are fine; 117 aside), at most 280 characters the way X counts them, no disclaimer on routine posts (the bio and pinned post say "Not official · 117"; summaries, Alert-level rises, all-clears, reservoirs, calm storm updates), the short closing "Emergency: 117." / "Unofficial · 117." only on serious ones (Minor / Major reached, or a forecast that could reach one), "we are only passing it on, not the source" plus 117 on a relayed bulletin, no links, no @mentions, no hashtag written by the model (the code appends the post's own, Alert-and-above posts and bulletins only), at most one of the emoji 🌧️ / ⚠️ (alerts, storms, rain only), no "official" / "emergency" in a routine post, no "reaching minor flood level" (a crossing is only ever "could reach" / "may reach"), no "major"/"minor",
"rising"/"falling" or evacuation the facts do not support, no talk of low ground, canals or street flooding, an opening that differs from
the last posts, no sentence and no run of 6 or more words (names and number lists aside, closing line excluded) shared with any of the last 5 posts, and no certain
forecast ("expected to reach", "will reach", "will flood"; the model says "could reach" / "may reach"). The model is told the limit is 260 characters (the hard limit stays 280). If it fails, the model gets the list of problems and up to two more tries (at most 3 calls per post; a too-long answer is asked to be shorter); after that the plain template is posted. Which path was
used is recorded in D1 (`x_posts.ai`: 1 = written by the model, 0 = template) and every Slack preview says "written by gpt-6-luna, every
number checked" or "plain template (why)". `X_AI_POLISH=off` switches the writer off; `X_AI_TEMPERATURE` (unset by default, because reasoning
models may reject it) adds a temperature. Cost: 1 to 3 calls per post at gpt-6-luna prices ($0.10 / $0.50 per million tokens), a fraction of a
cent a day. `OPENAI_API_KEY` is **not** in GitHub today (only in Vercel): until `gh secret set OPENAI_API_KEY` is run the templates are used,
the Slack previews say so, and nothing else changes. Thread replies and the Sinhala / Tamil drafts stay template text (`gh variable set X_LANGS
--body en,si,ta` adds the drafts; needs `X_REPLIES=on`; off by default). Tests: `node --experimental-strip-types --no-warnings scripts/x-luna.test.mts`.

**Enable the AI writer (owner):** the key that was pasted in chat earlier should be treated as exposed: create a NEW key at
platform.openai.com/api-keys, revoke the old one, then put the new key in both places (you type it at the prompt, it is never printed):
`gh secret set OPENAI_API_KEY` (GitHub, used by the X workflow) and `vercel env add OPENAI_API_KEY production` followed by a redeploy
(Vercel, used by the site's advisories). Check with `gh workflow run x-post.yml -f mode=sample`: the previews should say "written by gpt-6-luna".

### Cost controls (the X API is pay-per-use)

Third-party reports of the 2026 pay-per-use prices: about $0.015 per post but about $0.20 per post containing a link, and no free tier
for new developers except approved public-utility apps. **Verify the current prices on X's developer pricing page**, and first
**apply for X's free public-utility access** (flood warnings should qualify). So, by default:

- **Links are off.** Posts name the river / station / town; the site address lives in the bio and a pinned post. `gh variable set X_LINKS --body alerts` adds the page link to Major-flood rises, major official warnings and street-flood "likely" only; `all` adds it everywhere.
- **No thread replies** (each reply is a paid post). `gh variable set X_REPLIES --body on` enables the detail reply.
- **Monthly budget guard:** `X_MONTHLY_BUDGET_USD` (default 10) with estimates `X_COST_POST` (0.015) and `X_COST_LINK_POST` (0.20). At 80% of the budget routine posts (summaries, storm updates, reservoirs, minor rises) stop and Slack is told; Major-flood rises and all-clears always go out. The estimated cost of every post is stored in `x_posts.cost_usd` (dry runs too, so the dry-run Slack shows the estimate):
  `npx wrangler d1 execute sl-water-levels --remote --command "SELECT substr(day,1,7) m, mode, COUNT(*) posts, ROUND(SUM(cost_usd),2) usd FROM x_posts WHERE status IN ('posted','dry') GROUP BY 1,2"`

### Pictures on posts (`X_MEDIA`, 28 Oct 2026)

Posts carry the site's share image (`/api/story/<kind>/<slug>.png?format=square`, 1080x1080, fetched from the live site, CDN-cached 5 min) with alt text
(plain status, e.g. "Ratnapura, Kalu Ganga: 19.0 ft, Alert, falling, 8:10 pm"). Square because X shows a single 1:1 image whole on phone and web; the 1200x630
card is smaller in the feed and 9:16 is cropped. Code: `scripts/x-media.mjs` (selection, fetch, upload, alt text), used by `scripts/x-post.mjs`.
- `X_MEDIA=off|alerts|all` (repository variable, default **alerts**). `alerts`: Alert / Minor / Major rises (gauge picture) and the morning summary (home "right now" picture).
  `all` adds all-clears (gauge), storm updates and official warnings (river picture), national "rivers rising" and the evening summary (home). A combined post uses the picture of its most important event that wants one.
- Upload: `lib/xClient.ts uploadMedia` = `POST https://api.x.com/2/media/upload` (falls back to v1.1 `upload.twitter.com/1.1/media/upload.json`), same OAuth 1.0a user keys as the posts; alt text via `POST /2/media/metadata` (v1.1 `media/metadata/create.json` fallback); then `media.media_ids` on `POST /2/tweets`.
- **Never blocks a post:** if the image cannot be fetched (not a PNG, under 2 KB, over 5 MB, HTTP error), uploaded, or described, the post goes out text-only, Slack says so, and the picture's cost comes off the estimate. A failed alt text still posts the picture.
- **Cost:** X's public pay-per-use list (docs.x.com pricing, checked 28 Oct 2026) shows no price for the upload itself and $0.005 per "Media Metadata" request. Estimate per post: $0.015 text, $0.020 with picture (0.015 + 0.005), $0.200 with a link, $0.205 with link and picture. `X_COST_MEDIA` (default 0) and `X_COST_MEDIA_ALT` (default 0.005) tune it; the estimate counts toward the monthly budget guard. Verify against the Developer Console after the first live week.
- **Dry run:** the Slack message shows the image address, the alt text, and whether the image could be fetched ("Image check"). Tests: `scripts/x-media.test.mts` (mocked fetch, no real posts).

### What the owner must do

1. **Create the X account** (a new profile, e.g. "Sri Lanka Water Levels"). Suggested bio (143 characters):
   `Automated Sri Lanka river & flood updates from Dept. of Irrigation data. Not official. Emergency: 117. By @shakeeb_x · waterlevels.lk`
   Avatar: the site icon (`app/icon.svg`) on a blue background. Pinned post: "Automated river-level alerts for Sri Lanka from Department of Irrigation gauges. Not an official warning service. Emergency: 117. Live levels: https://waterlevels.lk".
2. **Label it automated:** Settings and privacy, Your account, Account information, Automation: choose "Managing account" = your personal @shakeeb_x. (The "Automated" label then shows on the profile.)
3. **Apply for developer access** at developer.x.com: first the free public-utility programme if offered, otherwise pay-per-use with a small credit. Use case text: "Automated public-safety river level and flood-status updates for Sri Lanka, from public government data; no replies, no mass mentions."
4. **Create a project and app** in the developer console (console.x.com; sign in with your personal account, that is fine). In the app's **User authentication settings** choose permissions **Read and write**, enable **OAuth 1.0a** (pick the app type that supports OAuth 1.0a user context, e.g. "Web App, Automated App or Bot") and allow the **PIN-based (oob) callback** (a callback URL such as `https://waterlevels.lk` and website URL are required by the form but are not used). Copy the **API Key** and **API Key Secret**. Do **not** use the console's own Access Token: it belongs to the account that owns the app (your personal one).
5. **Authorise the BOT account (one time):** `node scripts/x-authorize.mjs` (`scripts/x-authorize.mjs`). It asks for the API Key and Secret (typing is hidden), prints a link; open the link in a browser **logged in as the bot account**, press Authorize, paste the PIN back. It prints only the account name (check it is the bot) and stores `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_SECRET` straight into GitHub secrets with `gh secret set`, never on screen or in a file. (By hand instead: `gh secret set X_API_KEY` etc.) Optional: `gh secret set OPENAI_API_KEY` so gpt-6-luna writes the posts (see Words above).
6. **Review in dry-run first:** run `gh workflow run x-post.yml -f mode=sample` (3 sample posts from today's data to Slack), and watch the `DRY RUN` posts that arrive when something changes.
7. **Buy API credits first** (console, Billing: pay-per-use credits; with $0 credits every post would fail). The pipeline stays in dry-run until you set the variable, so nothing is spent before you are ready. Then **go live:** `gh variable set X_POSTING --body live`. Optional: `gh variable set X_LINKS --body alerts`, `X_MONTHLY_BUDGET_USD`, `X_EVENING --body on`.
8. **Show the account on the site:** add the handle (no `@`) as the Vercel environment variable `X_HANDLE` (Production) and redeploy: `vercel env add X_HANDLE production`. The footer and About page then show "Automated updates: @handle". Until it is set nothing is shown.

### How to pause

- **Kill switch:** `gh variable set X_POSTING --body off` (the job does nothing: no X, no Slack). Back to review mode: `gh variable set X_POSTING --body dry`.
- After an X error (429 rate limit, 401/403) the job pauses itself (until the reset time, or 1 h / 6 h), tells Slack once, queues the post for one retry within 2 h, and never retries in a loop. `X_POSTING=live` with a missing key stays in dry-run and tells Slack which key is missing.
- To stop the schedule entirely: `gh workflow disable x-post.yml`.

### X automation rules (compliance notes)

- Label the account as automated and tie it to a human managing account (step 2); the bio says so.
- No duplicate or near-duplicate spam: every post is deduplicated (D1 `x_posts.dedupe_key`, claimed before sending), grouped (several gauges of one river = one post), flap-guarded (3 h) and limited per day; X also rejects exact duplicate text (403), which is skipped and reported.
- No misleading claims: only data from the Department of Irrigation, Mahaweli Authority, DMC and the satellite rain rule, every number checked against the data, forecasts called forecasts, "Not an official warning. Emergency: 117." on every post (relayed bulletins say we are not the source).
- Replies are the one exception to "own updates only", and only to people who mention us or reply to our posts (see "X replies" below); never unprompted mentions, follows or likes. Reposts only of the listed official accounts (see "X reposts"). No trending-hashtag piggybacking (only `#lka`, the river and its district/town, and only on Alert-and-above rises and bulletins).
- Respect rate limits: one request per post, 429 and 403 pause the pipeline. Check X's current Automation rules and Developer Agreement when applying.

## X replies

The account answers people who write to it: @-mentions and replies to our posts, and (behind a flag) direct messages. Everything is built and runs in **dry** mode: each draft goes to the owner's Slack marked `DRY RUN REPLY`, nothing is posted, until the owner sets `X_REPLIES_MODE=live`.

| Piece | Where |
|---|---|
| Intent, place resolution, facts, templates, checks, limits | `lib/xReply.ts` (pure) |
| Reading mentions / DMs, sending a DM, search, repost (OAuth 1.0a) | `lib/xRead.ts` |
| One run: poll, decide, send or draft, mirror to Slack, remember | `scripts/x-replies.mjs` |
| Schedule | `.github/workflows/x-replies.yml`, started every 5 minutes by `workers/scheduler` (a 20-minute GitHub cron is the backup; **the Worker must be redeployed** once: `cd workers/scheduler && npx wrangler deploy`) |
| Memory | D1 `x_replies` (one row per message: intent, status, draft or sent text, cost) and `x_state` keys `replies_since` (the `since_id`), `replies_me`, `replies_reads`; `d1/0007_x_replies.sql`, created idempotently by each run |
| Tests | `node --experimental-strip-types --no-warnings scripts/x-replies.test.mts` |

**Modes.** `X_REPLIES_MODE=dry` (default) | `live` | `off`. `live` also needs `X_POSTING=live` and the four keys, otherwise it stays dry and says why; `X_POSTING=off` (the kill switch) or `X_REPLIES_MODE=off` stops the job before it reads anything. Reading costs money even in dry mode (the X API bills per post read), so dry mode with real keys reads real mentions.

**What it does with a message** (the classifier is plain rules, not a model, because it decides whether we speak at all; English, Singlish, Sinhala, Tamil):

| Intent | Reply |
|---|---|
| question about a town, river, gauge or reservoir | looks the place up (same fuzzy search as the site, Sinhala and Tamil names too), reads live `/api/levels` + `/api/reservoirs`, and gpt-6-luna writes 1 to 3 short sentences from compact facts; plain template if the model's text fails the checks. Replies are in English (the si/ta wording is still a draft); it names the gauge and the reading time; it says it is the river gauge and never says whether a street or house is flooded or safe; a doubtful match starts "Assuming you mean ..."; no place found or data unreadable gets an honest fixed reply |
| report ("water in my street") | fixed thank-you that does **not** confirm anything, asks them to tap "Did the streets near you get water?" on the town page (search the name on our site), plus a Slack ping |
| correction ("your reading is wrong") | fixed thank-you, passed to the owner in Slack |
| emergency ("help", "trapped", "rescue", Sinhala / Tamil too) | fixed reply with 117, police 119, ambulance 1990, fire and rescue 110, and a **HIGH PRIORITY** Slack ping with `@channel` (also when the reply is held back by a rule, and when sending fails) |
| thanks, abuse, spam, other chatter, weather and so on | no reply (still shown in the Slack feed) |

**Checks on model text** (the posts' own `validateLlmText` plus reply rules): every number is in the facts (the person's own words are never part of the facts and may not add numbers), 280 characters, no links, no @mentions (the reply is attached to their post), no certain-sounding forecasts ("could reach", never "will"), no invented minor / major / rising / falling, no talk of streets, canals or low ground, it must name the place or gauge, and it ends with "not an official warning" and 117. One retry with the problems fed back, then the template. Links are never added to replies (the site address is in the bio): the wording is "search Wellampitiya on our site".

**Rules** (`mayReply`): only to messages addressed to us (a reply to our post, or our handle opens the text); never to ourselves, accounts that look like bots (name, handle or bio), protected accounts, `X_REPLY_BLOCK` handles; not older than `X_REPLY_MAX_AGE_MIN` (360); never twice to the same person within 10 minutes; at most 2 replies per conversation per day (1 for DMs); at most `X_REPLY_DAILY_CAP` (30) a day; emergencies skip the daily cap, the conversation limit and the budget (hard ceiling 10 over the cap) but never the bot, block, age or 10-minute rules. Identical text is rejected by X, so fixed replies have two wordings and a duplicate rejection tries the other once. A 429 or 401 pauses posting and replies together (shared `meta.pauseUntil`).

**Cost.** Each reply is estimated at `X_COST_POST` (0.015); each post read at `X_COST_READ` (0.005). `X_REPLY_READ_CAP` (150 posts a day) stops reading for the day (one Slack note). Replies and reads are summed with the posts against `X_MONTHLY_BUDGET_USD`: at 80% only emergencies are answered, at 100% nothing is read. (`x-post.mjs` still adds only its own posts to its own guard.) Quote posts that do not @-mention us are not seen; plain quotes would need one paid call per post.

**Slack feed.** Every message read becomes one Slack block: who, what they wrote, a link, the class, and the draft / sent reply or why there is none. It goes to `SLACK_X_WEBHOOK_URL` if that secret is set (a dedicated channel), else to `SLACK_WEBHOOK_URL`: `gh secret set SLACK_X_WEBHOOK_URL`. Reposts appear in the same feed.

**Direct messages (`X_DM=off` by default).** The X app is "Read and write" and has no DM permission, so nothing DM-related is called until the owner: (1) in the developer console, User authentication settings, sets permissions to **Read and write and Direct message**; (2) **regenerates the Access Token and Secret** (the old token keeps the old permissions) with `node scripts/x-authorize.mjs`; (3) `gh variable set X_DM --body on`. Then each run reads recent DM events; the first look only marks existing messages as seen; after that each new message gets one answer per conversation per day (an answer to a question, the report / correction / emergency wording, or a short welcome for anything else). If X refuses (403) the job tells Slack once a day and keeps answering mentions.

**Go live (owner).** Watch the Slack feed in dry mode for a few days; then `gh variable set X_REPLIES_MODE --body live`. Back to review mode: `gh variable set X_REPLIES_MODE --body dry`. Off: `--body off`.

## X reposts

`scripts/x-reposts.mjs` (`.github/workflows/x-reposts.yml`, every 30 minutes from the scheduler Worker) passes on official flood, rain, cyclone and landslide posts. Candidates come from recent search over **listed official accounts only** (`X_REPOST_ACCOUNTS`, default `dmc_lk,SLMetDept`; add news accounts only on purpose): `(from:a OR from:b) (flood OR rain OR warning OR cyclone OR landslide ...) -is:retweet -is:reply`, so X bills only matching posts; `X_REPOST_READ_CAP` (40 posts a day) caps it. Each new candidate (at most 6 hours old, not a reply) is judged by the OpenAI **Decisions API** (`decide()` in `lib/openai.ts`, gpt-6-luna): five yes/no probabilities, and it reposts only on a confident yes on all of them (worth reposting 85%, Sri Lanka 85%, a warning or update 80%, duplicate of what we shared recently at most 30%, promotional or unrelated at most 20%). The candidate's text is data and the model can only answer probabilities. At most `X_REPOST_DAILY_MAX` (3) a day, never the same post twice (D1 `x_reposts`), budget-guarded like replies. A failed model call means no repost.

`X_REPOST_MODE=dry` (default) shows `DRY RUN REPOST` in Slack with the decision and the reason (including declined ones); `live` needs `X_POSTING=live`; `off` stops it. The handles `dmc_lk` and `SLMetDept` are the defaults from the owner and are not verified: check them on X and set `X_REPOST_ACCOUNTS`. Reposting needs the existing "Read and write" permission.

## A big confirmed release is Alert (26 Oct 2026)

Moragaswewa (Deduru Oya) read Normal at 14.9 ft while the Deduru Oya reservoir spilled 10,400 cusecs through 8 gates and people
downstream reported water in homes. `lib/releaseAlert.ts` is the one rule: the Irrigation Department's OWN figure (the daily
Reservoir Water Level sheet or its flood-warning bulletin; never news, never the Mahaweli PDF, whose discharge includes
power-station flow) of 5,000 cusecs or more for the reservoir directly above a gauge (a hand-curated link in `lib/reservoirs.ts`, not
"further down the same river") makes that gauge, and the towns resting on it, at least **Alert**. Never more than Alert from the release
alone (Minor and Major stay with the gauge and official warnings); upland towns are excluded; it applies from the day of the reading
(the sheet keeps today's and yesterday's rows), not only once the gauge rises. Reason line: "Deduru Oya reservoir is releasing 10,400
cusecs through 8 gates". Used by `app/Forecast.tsx` (gauge page), `lib/stationVerdict.ts` (home, My places, push, rain map),
`app/api/forecasts/route.ts` (`verdict`, plus `releaseAlert`), `lib/townRisk.ts` (town page, glance, index via `loadTownStates`) and the
home "Needs attention" list (`ReleaseAlerts`). The 5,000 cusecs mark is chosen from one event, not fitted: revisit with `releases/` on
the `data` branch. Tests: `scripts/release-alert.test.mts`, `scripts/town-risk.test.mts`.

## RiverNet gauges (28 Oct 2026)

RiverNet (rivernet.lk, Leecom SCADA Systems for the Disaster Management Centre) is a second public sensor network. The site adds the river gauges it
does not already have and uses RiverNet's 1-minute sensors only as a "Latest" note. Credit everywhere: "RiverNet – DMC / Leecom SCADA (rivernet.lk)" with a plain
link. Never called from the browser.

- **Fetch** (`lib/rivernet.ts`, `lib/rivernetCalc.ts`): per device a small `title` (newest reading time, whether it is communicating, coordinates) and a `chart`
  (24 h at 1 min, kept as 10-minute points) every 10 minutes, at most 3 requests at once, 2.5 s soft budget, fails soft. Chart times are Sri Lanka time labelled UTC
  (subtract 5.5 h); a silent device's chart is flat padding, so points after the title's newest reading are dropped and a silent device is "Not reporting".
- **New gauges** (10): Kuru Ganga (Kuruvita), Galathura Oya (Ayagama), Denawaka Ganga (Pelmadulla), Kukule Ganga (Kalawana), Wey Ganga (Kahawaththa), Niriella Ganga
  (Elapatha) under Kalu Ganga; Mapitigama and Pugoda under Kelani Ganga (RiverNet publishes marks 6/7/8.5 m and 8/10/11.5 m, shown as official steps from RiverNet);
  Miriswatta (Uruwal Oya) and Wattala (Wattala Kalu Ela) in Gampaha. A gauge with no published marks shows the level and trend, "No flood levels", and no step.
  They get gauge pages, river pages, the map, search, the nearest-gauge logic and the embeds (all read `getNational`). They are never an upstream signal in forecasts,
  the anomaly detector or the "rise upstream" note (no travel time has been measured).
- **Duplicates** (9): Ratnapura (= ArcGIS Rathnapura, same value the same minute) and the eight east-coast bridges and anicuts (= HMIS, identical values). One rule: the
  official source's number stays the headline, the pill and the step; RiverNet adds one line "Latest: X at hh:mm (1-minute sensor)" only when it is at least 10 minutes newer
  and tracks the official reading (median offset over 24 h, spread under 0.12 m).
- **Skipped**: tanks, lagoons, and 18 devices RiverNet gives no coordinates for. Add `lat`/`lon` to their `RIVERNET_CATALOG` row (decision "new") and they appear.
- **Archive** (`scripts/rivernet-snapshot.mjs`, `.github/workflows/rivernet-snapshot.yml`, every 2 h): 5-minute points of every river device to `data:rivernet/YYYY/YYYY-MM-DD.json`,
  plus the device lists once a night, for fitting tributary travel times later. Health: `rivernet` (warn) and `pipe-rivernet`; tests `node --experimental-strip-types scripts/rivernet.test.mts`.
- **Removal**: make `getRivernetLevels()` return null; callers show nothing.

## Instagram (@waterlevels.lk, built 28 Oct 2026)

Automatic posting to the site's Instagram Business account through the Instagram Graph API (Facebook Login, `graph.facebook.com`). It is the X
account's sibling: same event detection, same dry-run-first habit, same Slack. **Until the two GitHub secrets exist it only runs in dry-run**
(every post is shown in Slack as "DRY RUN" with its picture and caption; nothing is sent). Plan and owner rules: `research/instagram-plan.md` (private).

| Piece | Where |
|---|---|
| Mode decision, selection, caps, quiet hours, all-clear hold, keep-alive rotation (pure) | `scripts/ig-engine.mjs` (rises and new bulletins come from `scripts/x-engine.mjs evaluate`, so Instagram and X agree; Instagram keeps its own copy of that memory) |
| Captions (English first, Sinhala, Tamil, address line, place hashtags on feed posts) | `lib/igCompose.ts` |
| Gate (off / dry / live), container -> wait -> `media_publish`, error classes | `lib/igClient.ts` |
| One run: snapshot (x-post's `buildSnapshot`), plan, claim, send, remember; `--mode sample` | `scripts/ig-post.mjs` |
| Pictures: JPEG variants of the share pictures, plus the new `rain` and `reservoirs` pictures | `app/api/story/[kind]/[slug]/route.tsx`, `lib/story/{model,render,url}.ts(x)` |
| Schedule | `.github/workflows/ig-post.yml`: started after every satellite-rain snapshot (like `x-post.yml`, via `gsmap-snapshot.yml`), plus crons 07:00 and 09:30 Colombo; one run at a time (`concurrency: ig-post`) |
| Memory | D1 `ig_posts` (every post and its status) and `ig_state` (per gauge: told level and since when below Alert; the day's morning post; pause-until after an error); `d1/0018_ig_posts.sql`, created idempotently by each run (`IG_SCHEMA`) |
| Tests | `node --experimental-strip-types --no-warnings scripts/ig-post.test.mts` (fake D1, Slack and Graph API; nothing can reach graph.facebook.com) |

### Pictures

`/api/story/<gauge|town|river|home|rain|reservoirs>/<slug>.jpg?format=story|square` (or `.png` with `ext=jpg`). Same renderer, same 5-minute CDN cache; the JPEG is
the PNG flattened on white and re-encoded with `sharp` (quality 90, about 150-260 KB; Instagram takes JPEG only, at a public URL, up to 8 MB). A JPEG request that
cannot be built returns 503 (never the placeholder card), so a failed picture can never be posted. Story = 1080x1920 for stories, square = 1080x1080 for feed posts.
- `rain/now`: the heaviest river areas by rain in the last 24 h (the gauge-corrected satellite field when the correction file is fresh, otherwise raw GSMaP; mean over each
  official river area, `lib/rainMapCalc.ts`), bars, a small map of Sri Lanka coloured by the same field, the heaviest HMIS ground gauge, the satellite credit. `lib/story/model.ts rainStoryFrom`.
- `reservoirs/now`: official spilling / releasing reservoirs with the cusec figure and the reading's day (the same rows as the site's embed widget; reports from the news are left out). Sinhala / Tamil headings are drafts.

### Modes (decided every run; official steps decide, a forecast never does)

| Mode | When | What goes out |
|---|---|---|
| **Disaster** | any gauge at Alert or above, or an official DMC / Irrigation flood bulletin in force, or a gauge we told about is still waiting for its all-clear | **Stories**: one per gauge reaching Alert / Minor / Major (the X engine's rise rules), one more when it steps up, an all-clear after **3 h continuously below Alert** (a bounce resets the hold), one river story per new official bulletin, the morning "Rivers right now" (06:30-11:00). **Feed posts**: the morning "Rivers right now" also as a feed post, once a day (owner, 3 Nov 2026: stories vanish after 24 h and the grid sat still through a flood), and one river picture when a gauge reaches Minor or Major: the worst river. Caps: 20 stories + 3 feed posts a day (`IG_STORIES_MAX`, `IG_FEED_MAX`). |
| **Weather** | no gauge at Alert, but a Met Department advisory is in force (or 100 mm forecast in 24 h) | **One feed post** a day, morning: "Rivers right now" + the rain outlook. No stories. |
| **Calm** | nothing active | **Keep-alive feed posts**, at most 3 in any 7 days, at least 30 h apart, 09:00-20:00 only, rotating rain (a gauge measured 15 mm or more), reservoirs spilling (reading at most 2 days old), river of the week (a river with 2+ gauges, by week), flood-survey call, embed call. |
| none | levels or bulletins unreadable | nothing: unknown is never calm |

Weather and calm posts never go out 22:00-06:00; disaster stories do. Weather and calm modes make **one post a day in total** (a disaster story earlier the same day counts). Dry runs count like real posts (separately from live ones). A story we never told about gets no all-clear; a gauge already at Alert when the account starts is silent until it steps up (the morning story covers it), exactly like X and push.

### Captions

Line 1 English, then a Sinhala line and a Tamil line (`IG_LANGS=en,si,ta`; Sinhala and Tamil are **drafts** reused from the push messages and the story strings, to be read by a native speaker), then `Live levels: waterlevels.lk` (always), then on **feed posts only** up to 5 place hashtags (`#KaluGanga #Ratnapura #SriLankaFloods`). No links (not clickable). Minor / Major and bulletins add "Emergency: 117.". A story's caption is not shown by Instagram (API stories take none): it is composed, checked and logged, and the picture carries the address. `validateCaption` rejects links, a missing address line, hashtags on a story, over 5 tags, @mentions, over 2200 characters; a post that fails is not sent and Slack says why.

### Safety

- **Never retried**: any failure (picture not fetched, container error, API error) skips that post, marks it `failed` in `ig_posts`, and tells Slack. An account-wide error (expired token 190, missing permission, rate limit, 5xx) also pauses posting for 6 h / 6 h / 1 h / 15 min; nothing is called while paused.
- **Dedupe**: each post claims a unique key in D1 before it is sent, so two runs never post the same thing.
- **API limit**: about 50 API posts per account per 24 h. Before a live run posts, `content_publishing_limit` is read; at 45 or more nothing is posted. Our own caps stay far below it.
- **Secrets**: the token travels only in an `Authorization` header, never in a URL, the log or Slack.
- **Missing secrets**: `IG_MODE=live` without both secrets stays dry and says so in Slack **once a day**, not every run. `IG_MODE=off` is the kill switch (nothing is composed or sent).
- The Graph API version is `IG_GRAPH_VERSION` in `lib/igClient.ts` (v24.0 when written); Meta retires versions after about two years, so check [the changelog](https://developers.facebook.com/docs/graph-api/changelog) when you set this up and override with the repository variable `IG_GRAPH_VERSION` if needed.

### Setup checklist for the owner's team (about half a day)

1. **Instagram account**: `@waterlevels.lk` as a **Business** (or Creator) account. Put `https://waterlevels.lk` in the profile link (captions have no links).
2. **Facebook Page** linked to that Instagram account (Instagram app: Settings, Account centre / Linked accounts; or Page settings, Linked accounts). The Page needs to be managed by the same Facebook user or Business Manager that will own the app.
3. **Meta developer app** (developers.facebook.com, type Business): add the **Instagram Graph API** product with Facebook Login. Permissions needed: `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement` (and `business_management` if the Page sits in a Business Manager). While the app is in development mode only app roles can use them, which is enough for posting to the team's own account; go through App Review only if Meta asks.
4. **Token that does not expire after 60 days**: in **Business Manager** (business.facebook.com, Business settings): add the app and the Page and the Instagram account to the Business, create a **System User** (Admin), assign it the Page and Instagram account with full control and the app, then **Generate token** for the app with the four permissions above and "Never" expiry. That long-lived token is `IG_ACCESS_TOKEN`. (A user token from the Graph API Explorer expires in an hour; exchanging it gives 60 days only. Use the System User.)
5. **Instagram user id** (`IG_USER_ID`, a number): `GET https://graph.facebook.com/v24.0/<page-id>?fields=instagram_business_account&access_token=<token>` returns `instagram_business_account.id`; or Graph API Explorer: `me/accounts` then the Page's `instagram_business_account`.
6. **Add the two GitHub secrets** (repository Settings, Secrets and variables, Actions, or `gh secret set IG_ACCESS_TOKEN` and `gh secret set IG_USER_ID`). With only these set the account **still runs dry**.
7. **Dry run for a week**: `gh workflow run ig-post.yml -f mode=sample` sends four sample posts to Slack; the real runs show each post that would go out. Review pictures, wording and the Sinhala / Tamil lines.
8. **Go live**: `gh variable set IG_MODE --body live`. To stop at any time: `gh variable set IG_MODE --body off` (nothing runs) or `--body dry`.
9. After the first real event, check reach and consider fewer update stories (`IG_STORIES_MAX`).

Open owner decisions (from the plan): whether captions keep all three languages (`IG_LANGS`). Feed posts to the Facebook Page are built since 12 Nov 2026 and switched off until the owner turns them on: see "Facebook Page posting" below.

## Facebook Page posting (built 12 Nov 2026, OFF by default)

The site's Facebook Page gets **the same feed posts as the Instagram account**: same rules for when a post goes out, same pictures, same
three-language caption. Never stories. One difference: a Facebook post can carry a link, so each caption ends with the link of the page that
matches the picture instead of the bare address. **Nothing happens until the owner sets the repository variable `FB_MODE`.**

| Piece | Where |
|---|---|
| Switch (off / dry / live), the two Pages API calls, error classes | `lib/fbClient.ts` |
| The page link and the caption (Instagram's caption with the address line replaced by the link) | `lib/fbCompose.ts` |
| One run: gate, memory, plan, claim, preview or publish; `--mode sample` | `scripts/fb-post.mjs` |
| When and what to post | `scripts/ig-engine.mjs` `planIg`, unchanged: the Page keeps only its feed posts |
| Schedule | `.github/workflows/fb-post.yml`: started after every satellite-rain snapshot (`gsmap-snapshot.yml`, only while `FB_MODE` is `dry` or `live`), plus crons 07:05 and 09:35 Colombo; one run at a time (`concurrency: fb-post`) |
| Memory | D1 `fb_posts` (every post and its status) and `fb_state` (the Page's own copy of the engine memory; pause-until after an error; once-a-day notes), `d1/0022_fb_posts.sql`, created by the job through `lib/d1Sql.mjs` the first time a dry or live run finds them missing |
| Tests | `node --experimental-strip-types --no-warnings scripts/fb-post.test.mts` (fake D1 built from the SQL file, fake Slack, fake Graph API; the real `fetch` is replaced by a trap, so nothing can reach graph.facebook.com) |

### The switch

| `FB_MODE` (repository variable) | What happens |
|---|---|
| not set, `off`, or anything else | **Nothing.** The rain snapshot does not start the job, the crons are skipped, and a run started by hand reads nothing, creates no table, sends nothing to Slack and says so in its log. |
| `dry` | Each post is shown in the owner's Slack as `DRY RUN: not posted to Facebook`, with the picture address, a check that the picture can be fetched, and the caption. Nothing goes to Facebook. Works without the secrets. |
| `live` | Posts go to the Page, only when the secrets `FB_PAGE_ID` and `FB_PAGE_TOKEN` both exist. A missing secret (or an `FB_PAGE_ID` that is not a number, or an `IG_GRAPH_VERSION` that is not like `v24.0`) always means dry run, and Slack says so, with what to do, **once a day**. These are checked before a post claims its key, so a setting that could not have worked never uses a post up. |

Kill switch: `gh variable set FB_MODE --body off` (or `gh variable delete FB_MODE`). It takes effect at the next run; a run already in progress finishes.

### What goes out, and with which link

| Post (rule in "Instagram", Modes) | Picture | Link line |
|---|---|---|
| Flood morning "Rivers right now" (disaster, once a day) and the weather-day morning post | `/api/story/home/now.jpg?format=portrait` | `Live levels: https://waterlevels.lk` |
| A gauge reaches Minor or Major: the worst river | `/api/story/river/<river>.jpg?format=portrait` | `Live levels: https://waterlevels.lk/<river>` |
| Calm-day keep-alive: rain | `/api/story/rain/now.jpg` | `Rain map: https://waterlevels.lk/rain` |
| Calm-day keep-alive: reservoirs spilling | `/api/story/reservoirs/now.jpg` | `Reservoirs: https://waterlevels.lk/reservoirs/spilling` |
| Calm-day keep-alive: river of the week | `/api/story/river/<river>.jpg` | `Live levels: https://waterlevels.lk/<river>` |
| Calm-day keep-alive: flood-survey call, embed call | `/api/story/home/now.jpg` | `Add your spot: https://waterlevels.lk/flood-survey`, `Get the widget: https://waterlevels.lk/embed` |

Each is a photo post (`POST /{page-id}/photos`, the picture by its public address, the caption under it). Caps are Instagram's: 3 feed posts a
day in a flood, 1 a day otherwise, keep-alive posts at most 3 in 7 days and 30 h apart, nothing 22:00-06:00 outside a flood. `FB_FEED_MAX`,
`FB_KEEPALIVE_WEEK` and `FB_LANGS` override them for the Page only; unset, the Page follows `IG_FEED_MAX`, `IG_KEEPALIVE_WEEK` and `IG_LANGS`.
A caption that fails its own checks (no link, a second link, a link that is not a plain `https` page of our site, an @mention, over 5
hashtags) is not sent and Slack says why. The test fails if a link in the table stops being a real route.

### How it differs from Instagram, and why it is separate

- **Its own workflow and its own memory.** The Page runs in `fb-post.yml`, not as a step of `ig-post.yml`, and keeps its own copy of the engine
  memory (as Instagram keeps its own copy of the X engine's). A step inside the Instagram job would be skipped when the Instagram step fails
  and killed when it hangs, and one failure count would cover both; reading Instagram's post log would silence the Page whenever Instagram is
  paused, failing or switched off. This way neither platform can block the other: `IG_MODE=off` leaves Facebook running and the reverse.
- **Same rules, not the same clock.** Flood and weather posts fall on the same day on both, because the same river data drives them. Calm-day
  keep-alive posts follow the same limits but each account counts its own posts, so the Page may show "rain" on a day Instagram shows
  "river of the week".
- **The day's limit counts the Page's own posts.** Instagram's "one post a day outside a flood" also counts stories; the Page has none.
- **A post that worked says nothing in Slack** (as on Instagram). Failures, held posts and dry runs do.

### Safety

- **Claim before publish.** Each post inserts its key in `fb_posts` (unique) with the id of the run, reads it back, and sends only if the row
  carries its own id. Two runs at once cannot both send; a run that died after claiming leaves the row `claimed` and nobody sends it later.
  An hour on, the next run closes that row and tells Slack once that the post may or may not be on the Page.
- **One key, one request, ever.** A publish is a single request and is never retried: not after an error, not after a timeout (the post may
  already be on the Page; Slack then says to look), not by a later run. Unlike Instagram, a failed key is not freed again.
- **Every attempt uses its slot.** Posted, shown, failed and still-in-flight rows all count towards the day's limit and the keep-alive
  rotation. So a post that may be on the Page without our knowing still counts, and a calm-day post that failed makes the rules move on to
  the next kind 30 h later instead of being picked again on every run. A post that fails its own caption checks is recorded the same way and said once.
- **Pause.** An expired token (190) or a missing permission (200-299) pauses posting 6 h; a rate limit (4, 17, 32, 613, 80001) or a
  temporary block (368) 1 h; a 5xx or no answer 15 min. Nothing is called while paused, and the memory is left as it was from the run in
  which the pause started: the posts behind the one that failed, and what happens meanwhile, still go out afterwards if they still apply
  (a morning post only inside its morning window). The post that failed is not among them.
- **Only graph.facebook.com.** The client builds one address, `https://graph.facebook.com/<version>/<numeric page id>/<photos|feed>`, refuses
  anything else (a Page id that is not digits, a version that is not like `v24.0`), refuses redirects, and has no default `fetch`.
- **Secrets.** The token travels only in the `Authorization` header: never in an address, a body, a log, Slack or D1 (`lib/notify.mjs` also
  removes it from any message). The job is handed no Instagram or X secret.
- **Picture missing.** If our own picture cannot be fetched the post is skipped and Slack is told, like Instagram. `FB_NO_PICTURE=link` sends
  it as a link post instead (text + link, Facebook draws the preview card): an owner choice, off by default.
- The Graph API version is Instagram's (`IG_GRAPH_VERSION`, v24.0, available until 18 Feb 2028; the newest is v27.0).

### What Meta requires (read 12 Nov 2026)

- **Permissions and token.** Publishing to a Page needs a **Page access token** asked for by someone who can do the `CREATE_CONTENT` task on
  the Page, with `pages_manage_posts`, `pages_read_engagement` and `pages_show_list`
  ([Page Feed](https://developers.facebook.com/docs/graph-api/reference/page/feed/), [Page Photos](https://developers.facebook.com/docs/graph-api/reference/page/photos/),
  [Pages API posts](https://developers.facebook.com/docs/pages-api/posts)). The Instagram token already has the last two; `pages_manage_posts` is new.
- **The existing System User can be used, with a new token.** `pages_manage_posts` is in the list of permissions a system user token can carry
  ([install apps and generate tokens](https://developers.facebook.com/docs/marketing-api/businessmanager/systemuser/install-apps-and-generate-tokens)),
  and system-user tokens can be non-expiring. A token's permissions are picked when it is generated, so the owner generates a new one with the
  extra permission. The references ask for a *Page* token, so the job is given the Page's own token, read with the system-user token from
  `me/accounts` ([Pages API getting started](https://developers.facebook.com/docs/pages-api/getting-started/)). **Not confirmed by the pages
  read**: whether the publish calls would also take the system-user token directly, and whether a Page token made from a never-expiring
  system-user token itself never expires (Meta says so for one made from a long-lived user token:
  [long-lived tokens](https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived/)). The Access Token Debugger shows both for the real token.
- **Photo post**: `url` (jpeg, png, gif, bmp or tiff, at most 10 MB) and `caption`; `message` and `name` are deprecated on that call. Answer
  `{ id, post_id }`. **Link or text post**: `message` and / or `link`; answer `{ id }`.
- **App mode: the one likely blocker.** Anything made by an app in Development mode can be seen only by people with a role on the app
  ([App modes](https://developers.facebook.com/docs/development/build-and-test/app-modes/)). If the Meta app is not in Live mode, the Page
  posts will look fine to the team and be invisible to everyone else.
- **App Review**: not needed here. Standard Access covers people with a role on the app, which is the case for the team's own system user and
  Page; Advanced Access (App Review plus Business Verification) is only for serving other people's Pages
  ([Access levels](https://developers.facebook.com/docs/graph-api/overview/access-levels/)).
- **Page role**: the system user must have the Page assigned with content rights (it has full control from the Instagram setup).
- **Rate limit**: with a Page or system-user token, 4,800 calls per engaged user per 24 h, error 80001 when reached
  ([Rate limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting/)). We make a handful of calls a day. No per-day cap on
  posts is documented; error 368 means Facebook judged the activity abusive.
- **Unused permissions lapse**: a permission an app has not used for 90 days must be granted again
  ([Permissions](https://developers.facebook.com/docs/permissions/)). Do not generate the token months before going live.

### Go live (owner, in this order)

1. **Meta app** (developers.facebook.com, the app used for Instagram): add the permission `pages_manage_posts`. Check the app is in **Live** mode.
2. **New token**: Business settings, System users, the existing system user, Generate token for the app: tick the four Instagram permissions
   **and `pages_manage_posts`**, expiry Never. Meta's pages do not say whether a new system-user token cancels the older one that Instagram
   uses ("Revoke tokens" does cancel all of them: do not press it). Right after generating, check the old token in the Access Token Debugger; if it is no
   longer valid, or Slack shows "Instagram post failed ... code 190", save the new token as `IG_ACCESS_TOKEN` too (it carries the Instagram permissions).
3. **The Page's own token**: in the Graph API Explorer paste that token and ask for `me/accounts?fields=id,name,access_token`. The entry for the
   Page gives the Page id and the Page token. An empty list means the system user does not have the Page assigned. In the
   [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/) the Page token should show type Page, expiry Never and `pages_manage_posts`.
4. **Two GitHub secrets**: `gh secret set FB_PAGE_ID` and `gh secret set FB_PAGE_TOKEN` (each asks for the value; never paste a token into chat, an issue or a commit).
5. **Previews first**: `gh variable set FB_MODE --body dry`, then `gh workflow run fb-post.yml -f mode=sample` for a few sample posts in Slack
   straight away. Real previews follow as the rules fire (on a calm day the first one comes between 09:00 and 20:00). Read them for a few days.
6. **Live**: `gh variable set FB_MODE --body live`. What was already shown in Slack that day is not sent again; the first live post is the next new one. Open it in a private browser window: if it cannot be seen there, the Meta app is still in Development mode (step 1).
7. **Stop**: `gh variable set FB_MODE --body off`, or `--body dry` to go back to previews.

Open owner decisions: whether a post whose picture is missing is skipped (now) or sent as a link post (`FB_NO_PICTURE=link`), and whether the Page should get its own limits (`FB_FEED_MAX`, `FB_KEEPALIVE_WEEK`) or languages (`FB_LANGS`).

## Level-model hidden trial (lvl-lin-d4, built 12 Nov 2026)

A new river-level model from the private forecast lab runs BESIDE the live forecast: computed and scored every night, never shown to a visitor, never a verdict, alert or push input.
Why: out of fold on 11 months it beat today's forecast at every horizon (skill against "no change" 27.7 / 30.0 / 30.4 / 23.5 / 17.6% at 1 / 3 / 6 / 12 / 24 h, against 21.9 / 22.2 / 20.0 / 15.5 / 10.1),
on the last 20 days 35.4 / 34.7 / 32.9 / 27.6 / 20.6 against 27.5 / 24.5 / 19.7 / 14.3 / 8.2, and it was not worse in Cyclone Ditwah. The owner's cycle asks for a hidden trial of at least 7 days
including rain before anything replaces the live forecast.

Design, inputs first: the hourly forecast route does NOT run the model (it has a 60 s limit and its log was starved on 11 Nov). It only saves, for every gauge with a rain grid, the rain exactly as it
stood at that run. A nightly job rebuilds each run's inputs from that record and the stored readings, runs the model and writes its forecast where the existing hidden-trial machinery looks. Because the
inputs are kept as they stood (400 days), a later model can be tested on the same record without waiting a week each time.

### The pure part (model, predictor, record, rebuild)

The lab's verified level model `lvl-lin-d4` runs as a hidden trial: computed and scored, never shown to a visitor, never a verdict, alert or push input. Inputs first: the hourly forecast route only LOGS
the rain inputs of each gauge run (`lib/levelTrial/record.mjs`); a nightly job rebuilds the model inputs from that record and the stored readings (`lib/levelTrial/rebuild.mjs`), calls the predictor
(`lib/levelTrial/predict.mjs`, model `lib/model/lvl-lin-d4.json`, sha256 bd4752a7...) and writes the forecast where the existing hidden-trial machinery looks.

Files: `lib/model/lvl-lin-d4.json` (818 kB, 29 gauges, schema `slwl-port/lvl-lin-d4@2`), `lib/levelTrial/predict.mjs` (pure, never throws, never returns a number for a refused call, no options argument),
`record.mjs` (codec, `buildRecord`, `inputsOf`), `rebuild.mjs` (`rebuild`, `glitchFlags`, `minimalGrid`, `toFeet`), `conformal.mjs` (dependency-free range helper for the later online range layer), type files `*.d.mts`.
Test `node --experimental-strip-types --no-warnings scripts/level-trial.test.mts` (37 checks; fixture `scripts/fixtures/lvl-lin-d4-cases.json.gz`, 240 cases, 350 kB, written lab-side from the Python candidate).

Rules the code keeps:
- Units: the model's unit of the gauge and of every partner must equal the site's own unit table (`UNIT_BY_STATION`), else the rebuild skips with `unit_table_mismatch`. There is NO ratio guard (it would have refused
  1,548 real flood readings: Badalgama 4.39 -> 13.46 m in Cyclone Ditwah). The predictor's range guard (training range in feet +-10% of the range) stays. Every OTHER reading of the own history and of each partner
  that is outside that gauge's feet range counts as missing and is flagged `history_out_of_range` (a sentinel or a wrong-unit value in the middle of a history no longer passes). `unitRefFt` = newest level converted with the site's table.
- Glitch flags are those of `lib/readingQc.mjs` run on the stored readings up to t (spikes and stuck sensors), as known at issue time; a flagged reading carries `bad = t`.
- The rain grid sent to the predictor is exactly the minimal one (96 hour ends, floor_hour(t) - 71 h ... + 24 h; observed values only up to floor_hour(t), forecast values only after it), so a shifted grid shows as a missing edge window.
- The record is ONE series per zone: hours up to N (the weather code's `nowHour`) are what the weather service reported, later hours its forecast at the time of the run. Hours between floor_hour(t) and N (0-4 h) are read as reported.
- 12 of the 29 gauges have no up-zone cells (`rain.up_cells = 0`): legitimate, verdict unaffected. The test pins the 12 and the cell counts of all 29 against `catchments.json` / `subcatchments.json`.

Numbers: parity of the shipped predictor against the lab's UNROUNDED Python truth, all 8 blocks with their fold models: 228,195 lines compared (2,950,293 values), largest difference 1.17e-14 ft, 0 values above 1e-9 ft, every
line equal to the lab's written 4-decimal line; the 1,054 lines the predictor refuses (860 `own_history_missing`, 194 `rain_missing`) carry no numbers any more (the old test switch is gone); verdicts over 229,249 lab times:
ok 188,635, degraded 39,560, refused 1,054 (the earlier 189,037 / 39,158 / 1,054 plus 402 lines now degraded by `history_out_of_range`, all of them a PARTNER reading outside its range that no lag reads: numbers did not move).
Hostile list (275 cases) on the shipped file: 275 of 275. Fixture through rebuild + predict: 2,790 values, largest difference 2.8e-13 ft (tolerance 1e-6 ft; it holds for DEQUANTISED inputs, rain in 0.1 mm).

### The hourly path (the route logs, the store job writes)

The hourly forecast route only LOGS. Under `?shadow=1` (the hourly store job's request; the default payload is byte for byte unchanged) every run gets two new fields, attached AFTER the run is in the route's list, each in its own
try/catch and only while the route has used less than 35 s of its 60 s (`GUARD_MS` in `lib/levelTrial/routeInputs.mjs`):

- `run.inputs`: the rain inputs of the gauge as they stood, `{ fmt: 1, blob, gridMs, ageMin, nCells }` (blob = the base64 record of `lib/levelTrial/record.mjs`), or `{ skip: reason }`. No model is computed, no D1 is read, no upstream request is made: the
  per-cell Open-Meteo answer the forecast already fetched (`lib/weather.ts` keeps it in a WeakMap beside the `BasinWeather`, not on it; `rawWeatherOf(data)`) is encoded as it is. Every gauge that has a rain grid is logged, not only the model's 29 (12 of the 29 have no up zone).
  `ageMin` = minutes between the weather answer's own `Date` header (`getJson` now keeps it as `fetchedMs`) and the run; null when the header is missing.
- `run.ruleFields`, for the warning rule: `{ horizonLimitH, experimentalOn, nhRateMh, nhWord, steps: [{ threshold, pModel, pModelSeen, pShown, wordingShown }] }`. `pModel` = the model's UNROUNDED chance over all fitted horizons before capP / 5% rounding / the
  experimental ceiling; `pModelSeen` = the same over the horizons the page may show (a fast gauge: 1-6 h); `pShown` = the number the page passes to `chanceWords` (= today's shown `crossings[].probability`); `wordingShown` = the shown wording. A step the gauge is already at
  or above has 1 / 1 / 1 and "already". `nhRateMh` / `nhWord` = the rate behind the Next hour tile (m/h) and its word (the same rule as `lib/nextHour.ts`, mirrored in `nextHourRate` because `nextHourOf` does not return it and is the public API's shape). Only
  gauges the model path forecast have rule fields (trend-only, empty and no-forecast runs have none).
  The side channel is a WeakMap in `lib/forecast.ts` (`ruleFieldsOf(f)`, `trialWeatherOf(f)`), keyed by the Forecast object and carried through the two copies `makeForecast` makes; the Forecast object itself has no new key.

`scripts/store-forecasts.mjs` turns them into rows of three NEW tables (`CREATE TABLE IF NOT EXISTS`, no ALTER of a live table; `d1/0023_forecast_inputs.sql`, `d1/0024_forecast_rule_fields.sql`), written ONLY to the failure-tolerant `<out>.shadow.sql`, appended after every
existing shadow statement (so a problem there cannot starve the shadow points above it), built inside try/catch and validated value by value (`lib/levelTrial/storeRows.mjs`: a malformed `inputs` / `ruleFields` becomes a `skip = 'error'` row or nothing; raw text never
reaches SQL). The live SQL file is byte for byte what it was. A feed without the new fields (the site before this change) gives byte-identical live AND shadow files. The same shadow file deletes `forecast_inputs` rows older than 400 days.

Tables:
- `forecast_inputs (station, issued_at, fmt, grid_ms, weather_age_min, made_ms, n_cells, blob, skip)`, PK (station, issued_at) like `forecast_runs`; upsert `ON CONFLICT DO UPDATE ... WHERE forecast_inputs.blob IS NULL`: the first logged record wins, a skip is upgraded by a later run on the
  same reading. `skip` = NULL when logged, else `no_points | no_times | bad_now_hour | no_data | encode | too_large | no_grid | weather | deadline | error`.
- `forecast_crossings_x (station, issued_at, threshold, p_model, p_model_seen, p_shown, wording_shown)`, PK (station, issued_at, threshold); `forecast_runs_x (station, issued_at, horizon_limit_h, experimental_on, nh_rate_m_h, nh_word)`, PK (station, issued_at). Insert-or-ignore (first wins).
- `forecast_trial_log` is stage 3's (`d1/0025_level_trial_log.sql`), not created here.

`scripts/forecast-archive.mjs` reads the two rule tables for the day (a failed read, e.g. "no such table", gives null and changes nothing) and `buildArchiveLines` (`lib/forecastScoreboard.mjs`, new optional arguments `crossingsX`, `runsX`) adds to a step
`p_model, p_model_seen, p_shown, wording_shown` and to a run `horizon_limit_h, experimental_on, nh_rate_m_h, nh_word`, only where a row exists. `probability` keeps its meaning (the model's own 5% chance, before the display limits). With the tables absent, empty or
without a matching row the day file is byte for byte what it was. `p_model` is archived at full precision (not rounded again).
The route is explicit about the Node runtime (`export const runtime = "nodejs"`): the record codec uses `node:zlib`.

Test: `node --experimental-strip-types --no-warnings scripts/forecast-inputs.test.mts` (23 checks). The proofs of "nothing changed" load the HEAD version of `lib/weather.ts`, `lib/forecast.ts`, `app/api/forecasts/route.ts`, `scripts/store-forecasts.mjs`,
`scripts/forecast-archive.mjs` and `lib/forecastScoreboard.mjs` with `git show HEAD:<path>` and run old and new on the same inputs (the route with the real forecast chain, a faked data layer and a frozen clock; the SQL on a real SQLite via `node:sqlite`; the archive against
a fake D1 HTTP endpoint backed by SQLite). They were run before the change was committed (HEAD = the old code); since that commit the "before" side of those tests is the committed new code and the equality checks become self-comparisons (still valid, no longer a proof of
change); the new-field checks keep their force.

### The nightly side (runner, report, review)

Nothing here is in the site's request path and nothing reaches a visitor, a verdict, an alert or a push.

**Runner** `scripts/level-trial-run.mjs`, workflow `.github/workflows/level-trial.yml` (own concurrency group `level-trial`). Cron 19:30 UTC (01:00 Colombo, one hour after the Sri Lanka day ends at 18:30 UTC) and a repeat at 19:50 UTC; the nightly archive is 20:10 UTC. For the two Colombo days before today
(manual: `from` / `to` or `days` = N, `dry` = true reads and computes, writes nothing) it takes every live run of a model gauge (`forecast_runs`) that has no final trial row, reads the logged rain record (`forecast_inputs`) and the gauge's and its
partners' readings (`observations`, 120 h before the first run of the day, one query per station), rebuilds the predictor input (`lib/levelTrial/rebuild.mjs`), calls the predictor and writes
- `forecast_shadow_points`: variant `lvl-lin-d4` for verdict ok, `lvl-lin-d4-deg` for degraded (ts = t + h x 1 h, level / low / high in the gauge's own unit); the nightly archive and `lib/forecastKpi.mjs` read them as they read any hidden variant, unchanged;
- `forecast_trial_log` (new table, `d1/0025_level_trial_log.sql`, created by the runner with CREATE TABLE IF NOT EXISTS): one row per run, variant `lvl-lin-d4`, verdict ok | degraded | refused | skipped, reason (the predictor's code, the rebuild's skip reason,
  `inputs_skip:<why>` or `no_inputs`), flags (degraded codes), n_hist, gap_h, lag_h, weather_age_min, runner (`gha:<run id>`), ran_ms. Refused and skipped runs have a log row and no points.
Idempotent: a run with a final log row is not recomputed; a run logged `no_inputs` / `inputs_skip:*` is looked at again (the hourly route may have stored the record later) and written only if its outcome changed; INSERT OR REPLACE of deterministic rows, points before the log row,
so a run cut half-way is simply redone. A second run sends nothing. Own wall-clock budget 6 min (`--budget-min`): it stops cleanly, prints what is left and exits 0 (the step has 9 min, the job 12). A transient D1 failure is `::warning::` and exit 0; anything else exits 1 and the
failure step tells Slack through `scripts/notify-cli.mjs`. After the writes (and not after a budget stop) it prunes `forecast_inputs`, `forecast_crossings_x` and `forecast_runs_x` older than 400 days and `forecast_trial_log` older than 120 days (a missing table is a warning). 400 days is also the hourly store job's own limit for `forecast_inputs`.
If `forecast_inputs` cannot be read (table not created yet) the runner writes nothing for that day and says so.

**Where its writes go, and why (R4).** Through `lib/d1Sql.mjs` (HTTP `/query`, batches of at most 50 statements / 100 KB, no import lock), from a workflow of its own group. Not in `d1-writes` (store-forecasts, curw-snapshot, gsmap-snapshot): a group keeps one pending run and cancels an older pending one, which is how the
hourly store was cancelled twice on 11 Nov 2026. Not in `snapshot` (archive, KPIs, other `data` pushes): a pending trial run could replace the pending archive run. It pushes nothing to the `data` branch, so it needs no `snapshot` slot. Its writes are 40 runs per request at most, about 7,000 statements a night.
Its failure can only lose trial rows (the next night's two-day window redoes them); it cannot delay or cancel the hourly store, the archive or the KPIs.

**Report** `lib/levelTrial/report.mjs` (pure) + `scripts/level-trial-report.mjs`, the LAST step of `forecast-scoreboard.yml` ("Level-model trial report"): `continue-on-error`, step timeout 3 min, `timeout 100`, an internal 90 s timer, every error caught, always exit 0. It reads the archive lines of the last 30 days and (with the token) D1 for the last 2 days, and writes
`kpi/level-trial/latest.json` and `kpi/level-trial/days/YYYY-MM-DD.json` (committed by the existing `git add kpi`). Rows are (live run x horizon) with a trial point AND a live point AND a reading: trial and live are scored on identical rows, skill = 100 x (1 - MAE / MAE of "no change"), in feet.
The range replay (`lib/levelTrial/conformal.mjs`, a copy of the lab's `conformal.mjs`): one state per horizon pooled over gauges, target 0.8, gamma 0.02, window 200, 20 outcomes before it learns (q = 0 until then), additive q on both ends in feet; lines in (issued_at, station) order; the outcome of (run, h) enters the state only when a line
issued at or after issued_at + h + 40 min is processed. Differences from the lab: no glitch flag on outcomes (an outcome is the archive's reading near the target), feet with scale 1, recomputed from the archive every night and not stored.

### First-night checklist

Stage 2 must have been live for at least one full Colombo day, or the first night has nothing to read. Before that, run the workflow by hand with `dry` = true to check the plumbing.
1. Actions > "Level trial": the run is green; the summary shows `level trial: N live runs, M already done, K judged now ({...}), P points, 0 left` and no `::warning::`. Expect N about 700 per day (29 gauges x 24), K near N on the first night, `stopped` absent. If it says `forecast_inputs not readable`, the hourly route has not created the table yet.
2. In D1: `SELECT verdict, count(*) FROM forecast_trial_log GROUP BY 1` shows mostly ok, some degraded, few refused; `SELECT reason, count(*) FROM forecast_trial_log WHERE verdict IN ('skipped','refused') GROUP BY 1 ORDER BY 2 DESC`: the top reason decides what to fix first (`no_inputs` = the route did not log: check stage 2's `inputs_skip` rows; `grid_misaligned`; `t_not_newest` = a D1 hole in `observations`; `unit_table_mismatch` must be 0).
3. `SELECT variant, count(*), count(DISTINCT station) FROM forecast_shadow_points WHERE variant LIKE 'lvl-lin-d4%' GROUP BY 1`: about 5 rows per ok run (3 for the fast gauges).
4. Second slot (19:50) of the same night: green, `0 judged now` (idempotence in production).
5. After the 20:10 UTC scoreboard run: its new step "Level-model trial report" is green (a `::warning::` there is allowed to happen and must be read); the `data` branch has `kpi/level-trial/latest.json` and `days/<yesterday>.json`; `forecasts/2026/<day>.jsonl` lines carry `shadows["lvl-lin-d4"]`; `kpi/latest.json` lists the variant `lvl-lin-d4` (the existing KPI code picked it up without a change).
6. In `latest.json` read, in this order: `coverage.sharePct` (>= 90 is the promotion bar, the first night may be lower), `log.reasons`, `log.history.completePct` (D1 holds about 7 days of readings: if low, the history rule is the cause, not the model), `log.lagHours` and `log.ageMin` (the inputs' lag and age), then `pooled.h1..h24.diffPts`: one night is noise, the sign is only a plausibility check (the lab says about +6 to +10 points at 1 to 24 h).
7. Nothing else changed: the hourly store run of that hour took its usual time and was not cancelled; `forecast_runs` of the night match the day before in count.

### Promotion check (owner signs off)

At least 7 days including at least 2 rain days; the trial present on at least 90% of live runs; pooled skill above live at 3 / 6 / 12 / 24 h with the paired day-block interval above 0 (the lab's review script);
every gauge-horizon with 100 or more runs where the trial is more than 5 points below live listed and explained. Degraded trial forecasts are scored apart (`lvl-lin-d4-deg`); refused ones are only logged.

### Promotion review, 11 Dec 2026 (signed off by the owner the same day: see "Switched 11 Dec 2026")

Run with `trial_review.mjs` on the archive from 13 Nov (the first full day; 11-12 Nov were start-up, 22 Nov has no archive) to 10 Dec: 27 days, 18 rain days.
- Skill against "no change", trial vs live (95% day-block interval of the difference): 1 h 25.2 vs 20.0 [3.8, 6.3]; 3 h 28.5 vs 20.8 [5.7, 9.6]; 6 h 27.5 vs 17.9 [6.7, 12.1];
  12 h 22.8 vs 10.5 [7.5, 16.2]; 24 h 19.0 vs 5.3 [6.5, 20.7]. Passed at every horizon.
- Presence: full trial on 85.9% of live model runs, degraded on 13.6% (together 99.5%). The 90% bar is NOT met by the full trial alone. The gap is the gauges' own missing hourly
  readings (`own_lags_missing`, worst Panadugama, Urawa, Pitabeddara), not the pipeline. The degraded variant also beats live (3 h +7.8, 6 h +14.0, 24 h +18.6 points), so the owner
  decides whether degraded counts as present.
- Below live by more than 5 points (n >= 100):
  - **Peradeniya 3 h (-7.7) and 6 h (-12.5).** The river there goes up and down every day: it rises in the afternoon and evening (about 2 pm to 8 pm) and falls overnight. The trial loses on
    forecasts issued from 6 pm to midnight and around 9 am, worst on 1 and 7 Dec, and on steady hours it forecasts too high (6 h bias +0.08 m against live -0.05 m). Likely cause: the power stations
    upstream (Kotmale, Upper Kotmale) or afternoon thunderstorms; the model has no time-of-day or release input. **Decision for the switch: Peradeniya keeps the live forecast.** The real fix is a
    lab refit with a time-of-day input (and releases when they are archived), then a new hidden trial; `predict.mjs` is never edited by hand.
  - **Thalgahagoda 3 h (-5.9).** Both models are worse than "no change" there (-18 vs -12). Keeps the live forecast too.
  - **Moraketiya 6 h (-5.3).** Only appears in the window from 13 Nov; at its other horizons the trial is ahead. Watch; no exception.

### Switched 11 Dec 2026

**Owner decision (11 Dec 2026):** the model becomes the live forecast on the big-river gauges, with both trial verdicts ("ok" and "degraded") used. Gauges = the model's 29
minus every `SHORT_FORECAST_GAUGES` gauge (the 10 fast tributaries, `lib/forecastRules.mjs`) minus `KEEP_LIVE` (Peradeniya, Thalgahagoda): **18 gauges**, derived in code
(`SWITCH_GAUGES` in `lib/levelSwitch.ts`) and pinned in `scripts/level-switch.test.mts`: Badalgama, Baddegama, Dunamale, Ellagawa, Glencourse, Hanwella, Horowpothana, Kuda Oya, Magura,
Manampitiya, Moragaswewa, Moraketiya, Nagalagam Street, Padiyathalawa, Rathnapura, Thaldena, Thanamalwila, Wellawaya.

**What was scored** (`trialreview/warn/score_warn.mjs` on the Mac mini, config `sys-trial-fastlive`, the same 27 days, KPI spec 1 = `SPEC1` in `lib/forecastKpi.mjs`):
- live: warned in time 38.1% (16/42), false "possible" 86.9%, false "likely" 54.9%, honest 4/7, skill 18.6, 1,148 warning run-steps;
- switch: warned in time 42.9% (18/42), alert 14/33, false "possible" 85.3%, false "likely" 51.1%, honest 4/7, skill 24.2, 1,039 warning run-steps (-10%);
- spec 2 (`SPEC2`: bracketed outcomes, 15 min lead tolerance, looks back through all runs): warned in time 47.6% vs 40.5%.
- level errors (trial review skill, error against "no change"): about a tenth smaller than live, 6% at 1 h to 15% at 24 h.

**How it runs** (`lib/levelSwitch.ts`, called lazily from `loadForecast` in `lib/forecast.ts`, server only):
- inputs exactly as at night: the rain record = `inputsField` on the weather answer the forecast already fetched (its encoded blob); readings = D1 `observations` 120 h for the gauge and
  its partners (ONE cached read per river, 5 min, 1.5 s budget) merged with the snapshot's own raw `trend24h` (D1 is filled hourly, so the newest reading comes from the snapshot);
  `rebuild()` unchanged. No ArcGIS query is added; the 818 kB model is read once per server instance and never reaches the browser.
- the scored rule: after the gauge-step override, the persistence blend and recession-v2, each horizon becomes one component `{w:1, mu: level, sd: max(level-low, 0.003 m)/1.2816,
  su: max(high-level, 0.003 m)/1.2816}`. Crossings, wording, the display caps (Minor <= 30%, Major <= 10%), NO_FORECAST, fast-gauge limits, readingQc and the verdict lifts are unchanged;
  official steps alone still drive verdicts and push.
- any failure = today's forecast, unchanged. `engine` on the Forecast and every `/api/forecasts` run: `lvl-lin-d4`, `lvl-lin-d4-deg` or `live`; `engineFallback` gives the reason on a switch
  gauge (`no_d1`, `d1_timeout`, `d1_error`, `inputs:<skip>`, `skipped:<reason>`, `refused:<reason>`, `horizons_incomplete`, `no_reading`, `model`, `error`), null otherwise.
- the archive: switch runs are stored with `model_version = <fittedAt>+lvl-lin-d4` (or `+lvl-lin-d4-deg`), so `versionAt` and the KPIs split by engine (`versions.json` entry `level-model`);
  today's model horizons for the same run are kept as shadow variant `live-v3` (switch runs only), so live vs switch stays comparable every night. The nightly trial report (`lib/levelTrial/report.mjs` `pairedRows`) uses `live-v3` as the baseline on those runs (the reading `y` still from the run's horizons), so `kpi/level-trial/latest.json` keeps comparing the model with the forecast it replaced, not with itself; `kpi/latest.json` lists `live-v3` as a variant of its own.
- **Kill switch / rollback:** set `LEVEL_SWITCH_ON = false` in `lib/levelSwitch.ts` and deploy: every gauge is on today's forecast, identical to before apart from the two engine fields, which say "live" (tested). The hidden trial keeps
  running at night either way. To drop or add one gauge, edit `KEEP_LIVE` and the pinned list in the test.

### Peradeniya daily-cycle variant (lvl-lin-d4-tod, hidden trial since 13 Dec 2026)

The forecast lab's answer to the Peradeniya deficit above (lvl-lin-d4-tod-rx7, private research repo `forecast-lab/notes/60-peradeniya-tod.md`): on calm hours (24 h catchment rain observed and forecast under 50 mm) Peradeniya gets a refit with one extra input, `tod_rcyc`, the gauge's own average change per Sri Lanka hour over the last 6 days, summed over the hours ahead; on storm hours it is lvl-lin-d4 unchanged. `lib/model/lvl-lin-d4-tod.json` (the calm model, lab export) + `lib/levelTrial/predictTod.mjs` (GENERATED from `predict.mjs` by the lab's `port/lvl-lin-d4-tod/gen.mjs`: never edit it, regenerate after any change to `predict.mjs`; the test checks its source sha) + `lib/levelTrial/todVariant.mjs` (the choice; site-only guard: fewer than 12 hour slots with 3 or more changes = lvl-lin-d4). The nightly runner reads 6 days of Peradeniya's readings in its own query and writes variants `lvl-lin-d4-tod` / `lvl-lin-d4-tod-deg` plus its own log rows (variant `lvl-lin-d4-tod`, flags `row:calm|storm|thin|calm_refused`); every lvl-lin-d4 row is byte for byte what it was. The report adds `latest.json` `tod`: vs live, vs lvl-lin-d4 on the same runs, by issue hour. Glitch flags differ from the lab: the site's rebuild knows only that a reading is flagged by the issue time (flag time = t), not when it was flagged, so the profile keeps changes the lab leaves out (a change touching a reading flagged by the later reading's time); each change is still clipped to 1 ft. Measured on the lab's lines with site-style flags: 280 of 7,902 lines differ, level p50 0, p99 0.04 ft, max 0.21 ft (`parity-site-flags.json` in the lab). Fix if it matters: hand over per-reading flag times (the glitch filter re-run as of each reading). Parity (lab, 13 Dec 2026): all 7,902 Peradeniya lines of B1-B8 the site predicts (100 storm, 7,802 calm) equal the lab's Python within 9e-15 ft and its 4-decimal lines exactly, storm flag identical; 20 lines the site refuses on missing data write nothing, as for lvl-lin-d4; the 12-slot guard would have fallen back to lvl-lin-d4 on 59 calm rows (0.8%). The test fixture (`scripts/fixtures/lvl-lin-d4-tod-cases.json.gz`, 60 cases, 8 storm) holds the production models' Python output. Hidden: never shown, never a verdict, alert or push input; Peradeniya stays in `KEEP_LIVE`. **Promotion needs at least 7 days including rain and the owner's sign-off** (the tables to read: `tod.vsD4` and `tod.byIssueHour` at 3 h and 6 h, where lvl-lin-d4 lost). Tests: `scripts/level-trial-tod.test.mts`, `scripts/level-trial-run.test.mts`.

### Scheduler

`workers/scheduler` starts `level-trial.yml` at 19:30 UTC (GitHub's own cron has skipped runs; the workflow keeps its two GitHub slots as a fallback). The worker must be redeployed once for the new cron
(`wrangler deploy` in `workers/scheduler`, the owner's step). Until then only GitHub's slots start it.
