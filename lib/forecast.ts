// River-level forecast.
//
// Stations with a fitted model (lib/model/coefficients.json, see DOCS.md) get a
// multi-horizon forecast (1/3/6/12/24 h) from a lagged ridge regression on upstream
// gauges + catchment rain, with an 80% band and threshold-crossing probabilities.
// Every other station falls back to the older one-hour trend extrapolation
// (`trendForecast` below), clearly labelled as trend-only.
//
// SAFETY RULES (these are deliberate; do not loosen them casually):
//  1. EXPERIMENTAL cap. While the training archive spans less than MIN_TRAIN_DAYS
//     (roughly one monsoon season) the forecast is flagged `experimental`: residual
//     spreads are inflated 25%, no probability above MAX_PROB_EXPERIMENTAL is ever
//     shown, and the notes say so. The first fit had 8 days, one rain event and no flood.
//  2. WORDING. "likely" needs probability >= 50%, "possible" 20-50%; below 20% the
//     crossing is "unlikely" and never headlined. Probabilities are rounded to 5%.
//     DISPLAY CAPS (28 Oct 2026, lib/forecastRules.mjs): the chance SHOWN for Minor is at most 30% and for Major at most 10%, and neither
//     is ever "likely" (audit: stated ~0.49 at p >= 0.2, came true 0.18 for minor; major 0 of 1,180). `crossings` holds what is shown;
//     `rawCrossings` holds the model's own figures for the log. Alert is not capped (well calibrated).
//  3. PERSISTENCE. An ETA is only stated when the crossing probability clears the
//     bar at two ADJACENT fitted horizons (e.g. both 6h and 12h), so a one-horizon
//     blip cannot produce a "9 pm" claim.
//  4. NEVER SILENT. A stale station is "unavailable" (no forecast at all). A stale or
//     absent upstream leader, or a failed rain fetch, is named in `notes`, widens the
//     band, caps wording at "possible" and (for the main leader / rain) suppresses the
//     ETA. We never quietly fall back to "no rain".
//  5. GloFAS is an outlook flag ("elevated") only. It never produces or adjusts a level.
//  6. Horizons whose out-of-sample error was no better than "level stays put" (24h so
//     far) ship as persistence with the observed change distribution as the band.
//  7. SENSOR GLITCHES (29 Oct 2026, lib/readingQc.mjs). Forecast INPUTS only: one- or two-reading spikes and stuck repeats are dropped from every
//     gauge's trend24h in `qcSnapshot` (levels set to null, rain kept). The displayed level, official step, verdicts and push are never touched. The
//     latest reading is never removed; if it jumps like a glitch (`latestLooksOdd`) the forecast only adds a note and widens the range 20%: status, wording ("likely"), headline stay
//     as they were, because a real flash rise is exactly when a warning must not be weakened.

import { cache } from "react";
import type { BasinStation } from "./arcgis";
import type { Engine, TrialOutcome } from "./levelSwitch";
import { BASIN_ORDER, normaliseBasin, orderStations, isRn } from "./basinOrder";
import { gaugeRainNow, measuredRainFor, type GaugeRain, type MeasuredRain } from "./measuredRain";
import { stationDisplayName } from "./displayName";
import { ageMinutes, HOUR_MS, isStale, rainTotal, rate, STALE_MINUTES } from "./readings";
import { formatDelta, formatLevel, type Unit } from "./units";
import { getBasinWeather, getGlofas, hasCatchment, type BasinWeather, type Fetched, type Glofas, type RainSeries } from "./weather";
import coefficientsJson from "./model/coefficients.json";
import gaugeModelJson from "./model/gauge-model.json";
import stormModelJson from "./model/storm-model.json";
import stormV4Json from "./model/storm-model-v4.json";
import type { GsmapFile, GsmapGauge } from "./gsmap";
import { rainRiskOf, withMeasured, type RainRisk } from "./rainRisk";
import { STEADY_M_PER_H, fallingOutlook, hasNoForecast, maxForecastHours, shownChance, shownWording } from "./forecastRules.mjs";
import { recessionV2, type RV2Params } from "./recessionV2.mjs";
import recessionParamsJson from "./model/recession-params.json" with { type: "json" };
import { cleanReadings } from "./readingQc.mjs";
import { isTidalStation } from "./verdictLift";
import { rainTriggersFor } from "./rainTriggers";
import { bandFor, gaugeFeatures, predictGauge, type GaugeStationModel } from "./model/gaugeModel.mjs";
import { isStormHour4, rainTotals, stormFeatures, stormFeatures4, tier4Bin, v4Rain } from "./model/stormModel.mjs";
import { groundRainSeries, switchOnAllowed, zonesFrom, type GroundGauge, type GroundRainSeries } from "./model/gaugeRain.mjs";
import { wetCore, wetCoreRise, wetCoreScale } from "./model/wetCore.mjs";
import catchmentsJson from "./model/catchments.json";
import subcatchmentsJson from "./model/subcatchments.json";
import {
  evalStation,
  floorSigmaM,
  mixCdf,
  mixQuantile,
  type Comp,
  type StationCfg,
  type StationCoef,
} from "./model/core.mjs";

const COEF_FILE = coefficientsJson as unknown as {
  stations: Record<string, StationCoef>;
  /** Gauges tried by scripts/fit-forecast.mjs that did not ship a model, with the measured reason. */
  unfitted?: Record<string, string>;
};
const COEFFS = COEF_FILE.stations;
/** Gauge-only 1/3/6 h models (lib/model/gaugeModel.mjs, fitted by scripts/fit-gauge-model.mjs on ~11 months of hourly readings). */
/**
 * The ranges are the 10% / 90% residual quantiles of the cross-validated backtest, widened 15% because live
 * coverage in the busy week 17-24 Oct (rain events) was 66-74% against 79% over the 60-day holdout.
 */
const GM_WIDEN = 1.15;
const GAUGE_MODEL = gaugeModelJson as unknown as { stations: Record<string, GaugeStationModel> };
const UNFITTED = COEF_FILE.unfitted ?? {};
/**
 * Storm-aware model (lib/model/storm-model.json, scripts/fit-storm-model.mjs): gauge-only 12 / 24 h bases and a pooled rain
 * correction that is added ONLY on storm hours (rain over the last 24 h, or forecast for the next 24 h, reaches `gate` mm) and
 * only for the gauge/horizons where the leave-one-storm-out backtest showed it beat the gauge-only model.
 */
const STORM = stormModelJson as unknown as {
  gate: number;
  pooled: Record<string, { b0: number; w: number[]; q10: number[]; q90: number[] }>;
  /** Per horizon: factor the held-out residual quantiles were stretched by so that storm-hour coverage reaches ~78%. */
  bandFactor: Record<string, number>;
  stations: Record<string, { up: string[]; win: { from: number; to: number }; scale: number; horizons: Record<string, { base: GaugeStationModel["horizons"][string] | null; use: boolean; band?: { q10: number[]; q90: number[] } }> }>;
};
/**
 * v4 (lib/model/storm-model-v4.json, scripts/fit-storm-model-v4.mjs): the same idea read from MEASURED rain. The past comes from the
 * satellite (JAXA GSMaP_NOW per catchment, bias-corrected per catchment, hourly cap), split into rain beside the gauge and rain on the
 * up-channels, each with its own travel time. Used only per gauge/horizon where the leave-one-storm-out backtest beat v3 on storm hours,
 * and only when the satellite hours it needs are there (file under 3 h old, hour ending at the forecast time present); otherwise v3.
 */
const STORM4 = stormV4Json as unknown as {
  gate: number;
  burstMm3h: number;
  clipMmPerHour: number;
  pooled: Record<string, { b0: number; w: number[]; q10: number[]; q90: number[] }>;
  bandFactor: Record<string, number>;
  stations: Record<string, { scale: number; lags: { near: number; up: number }; bias: { k: number }; horizons: Record<string, { use: boolean; band?: { q10: number[]; q90: number[] } }> }>;
};
/** The storm correction is never allowed to move a forecast by more than this many "typical 24 h swings" of the gauge. */
const STORM_MAX_CORR = 2;

/** One monsoon season of archive before we drop the "experimental" label. */
export const MIN_TRAIN_DAYS = 150;
export const MAX_PROB_EXPERIMENTAL = 0.9;
const LIKELY = 0.5;
const POSSIBLE = 0.2;
const COLOMBO_MS = 5.5 * HOUR_MS;
/** Scenario weights for the ensemble rain members at the 10th / 50th / 90th percentile of 24h total. */
const SCEN_W = { p10: 0.3, p50: 0.4, p90: 0.3 };
const Z80 = 1.2816;
/** Below this the level is treated as steady: 0.018 m over 3h = STEADY_M_PER_H (lib/forecastRules.mjs) times 3. */
const STEADY_3H_M = STEADY_M_PER_H * 3;

export type ThresholdName = "alert" | "minor" | "major";
export type Wording = "likely" | "possible" | "unlikely" | "already";

export type HeadlineParts =
  | { k: "unclear" }
  | { k: "trend"; dir: "rising" | "falling" | "steady"; level: string; pred: string; rate: string | null }
  | { k: "above"; mark: ThresholdName; then: "falling" | "keeps" | "stay" | "ease"; spanH: number; reach?: HeadlineReach }
  | { k: "reach"; r: HeadlineReach }
  | { k: "below"; mark: ThresholdName; hedge: boolean; spanH: number }
  | { k: "about"; level: string; spanH: number }
  | { k: "none"; why: "unreliable" | "stale" | "other" };
/** A crossing in the headline: how sure, which mark, hours from the forecast start (null = "within the next span") and the chance in percent. */
export type HeadlineReach = { likely: boolean; mark: ThresholdName; etaH: number | null; spanH: number; pct: number };

export type Forecast = {
  station: string;
  unit: Unit;
  /** Level at the latest reading, in the station's unit. */
  currentLevel: number | null;
  /** Timestamp of that reading; horizons and ETAs count from here. */
  asOfTs: number | null;
  /** "model" = fitted lagged regression; "trend" = one-hour trend extrapolation only. */
  method: "model" | "trend" | "none";
  /** "unavailable" = no forecast; "degraded" = produced with missing inputs (see notes). */
  status: "ok" | "degraded" | "unavailable";
  direction: "rising" | "falling" | "steady" | "unknown";
  /** True while the training archive is shorter than one monsoon season. */
  experimental: boolean;
  /** Plain-English list of what this forecast is based on. */
  basis: string[];
  /** low/high = 80% band; null for trend-only forecasts, which have no calibrated band. */
  horizons: { h: number; ts: number; level: number; low: number | null; high: number | null }[];
  crossings: {
    threshold: ThresholdName;
    /** Threshold value in station units. */
    level: number;
    /** Peak probability over the next 24h (0..1, rounded to 5%); 1 when already crossed. */
    probability: number;
    /** Earliest likely time; null when not stated (see rule 3 and 4 above). */
    etaTs: number | null;
    wording: Wording;
  }[];
  /**
   * What the model said before the display rules of lib/forecastRules.mjs (chance caps, fast-gauge horizon limit): same shape as
   * `crossings`, over every fitted horizon, with the uncapped probability and the uncapped wording. For the forecast log only
   * (/api/forecasts), so calibration can be refitted; never shown. Absent on trend-only and empty forecasts.
   */
  rawCrossings?: Forecast["crossings"];
  /** True for a gauge that shows no forecast because its data is unusable (lib/forecastRules.mjs NO_FORECAST_GAUGES): level and official step only. */
  noForecast?: boolean;
  /** Longest horizon (hours) this gauge's forecast is allowed to show (fast tributaries: 6); null/absent = no limit. `horizons`, `crossings` and the headline obey it. */
  horizonLimitH?: number | null;
  /** Every fitted horizon before the limit above (same shape as `horizons`), for the forecast log only; absent when nothing was cut. */
  rawHorizons?: Forecast["horizons"];
  /**
   * HIDDEN SHADOW input (lib/model/wetCore.mjs, variant `wet-core` in lib/shadowForecast.ts): the live gauges' wet core and the rise it implies. For the forecast log
   * only (/api/forecasts?shadow=1); never shown, never read by a verdict. Present only when the core is active at a gauge whose storm model is skilled.
   */
  wetCore?: { rise: number; base0: number; core24: number; mean24: number; recent3: number | null; k: number; n: number };
  /** GloFAS flag. null = no GloFAS for this basin or the feed failed. */
  outlook: "normal" | "elevated" | null;
  headline: string;
  /** The headline as plain data, so si / ta pages can say it in their own language (lib/forecastText.ts); absent on older cached runs. */
  headlineParts?: HeadlineParts;
  notes: string[];
  /** Raw signals behind the forecast (all stations; what the old panel displayed). */
  signals: {
    localRatePerH: number | null;
    upstreamRatePerH: number | null;
    upstreamLeader: { station: string; ratePerH: number } | null;
    upstreamCount: number;
    rainAtStation6h: number | null;
    rainUpstream6h: number | null;
    rainContributors: string[];
    trendConfidence: "high" | "medium" | "low" | "none";
  };
  /**
   * Area-average rain over the sub-catchment upstream of this gauge (mm), null when the weather fetch failed.
   * `cells` = number of 0.075-0.15 degree grid cells averaged (lib/model/catchments.json).
   */
  rain: {
    cells: number;
    past6hMm: number | null;
    past24hMm: number | null;
    next24hMm: { det: number | null; p10: number | null; p50: number | null; p90: number | null };
  } | null;
  /** "Heavy rain upstream" warning (lib/rainRisk.ts); null when no heavy rain is forecast or the rain forecast failed. */
  rainRisk: RainRisk | null;
  /** Horizons (hours) whose level and range include the storm rain adjustment; empty on calm hours. */
  stormHorizons: number[];
  /** Of `stormHorizons`, the steps that read MEASURED (satellite) rain with up-channel timing (model v4); the rest read the weather model's rain (v3). */
  stormHorizonsMeasured: number[];
  /** Of the storm steps, the ones whose rain came from live rain gauges in the catchment (HMIS, lib/model/gaugeRain.mjs) rather than the satellite. Absent when none did. */
  stormHorizonsGround?: number[];
  /** The gauges behind `stormHorizonsGround` (name and institute, for the credit). Absent when none were used. */
  rainGauges?: { name: string; institute: string }[];
  /**
   * Which model made the levels (lib/levelSwitch.ts, 11 Dec 2026): "lvl-lin-d4" / "lvl-lin-d4-deg" = the level model (full / with some inputs missing) on the
   * big-river gauges, "live" = today's model. Set by loadForecast; absent on forecasts built directly with makeForecast.
   */
  engine?: Engine;
  /** Why a switch gauge is on today's model this run (e.g. "d1_timeout", "refused:rain_missing"); null when on the level model or not a switch gauge. */
  engineFallback?: string | null;
};

export type ForecastInput = {
  basin: string;
  /** Snapshot of the whole basin (leaders are looked up here). */
  snapshot: BasinStation[];
  station: string;
  /** Result of getBasinWeather(basin, station); null/undefined = not fetched (no rain grid for this gauge) or failed. */
  weather: Fetched<BasinWeather> | null | undefined;
  /** Result of getGlofas; null = basin has no cell. */
  glofas?: Fetched<Glofas> | null;
  /** gsmap/latest.json (lib/gsmap.ts getGsmap: null when missing or older than 3 h); feeds the measured-rain storm model (v4). */
  gsmap?: GsmapFile | null;
  /**
   * Live HMIS rain gauges (lib/groundRainLive.ts getGroundGauges: [epoch minute, rolling 24 h sum] points). The rain the storm models read is
   * GAUGE FIRST: where a gauge inside the catchment has the hour, its mean is used; the satellite only fills the hours and zones without one
   * (lib/model/gaugeRain.mjs). null/empty = satellite only, exactly as before.
   */
  ground?: GroundGauge[] | null;
  now?: number;
  /** The level model's horizons for a switch gauge (lib/levelSwitch.ts levelSwitchFor), applied in fromModel; null/absent or a fallback = today's forecast. */
  trial?: TrialOutcome | null;
};

/** Never wait long for the gauge state: it is a cached read, and a slow one must not hold up a forecast (fails soft to the satellite). */
const GROUND_BUDGET_MS = 2500;
async function loadGround(): Promise<GroundGauge[]> {
  try {
    const { getGroundGauges } = await import("./groundRainLive");
    const g = await Promise.race([getGroundGauges(), new Promise<never[]>((r) => setTimeout(() => r([]), GROUND_BUDGET_MS))]);
    return g as GroundGauge[];
  } catch {
    return [];
  }
}

/** Fetch weather + GloFAS (both fail soft) and build the forecast. */
// Forecast and StationCard (the chart) both ask for the same forecast in one render: compute it once.
export const loadForecast = cache(async function loadForecast(basin: string, snapshot: BasinStation[], station: string): Promise<Forecast> {
  const key = normaliseBasin(basin);
  // a gauge that shows no forecast needs no weather fetch
  if (hasNoForecast(station)) return trialWeather(makeForecast({ basin, snapshot, station, weather: null, glofas: null, gsmap: null }), null);
  const covered = COEFFS[station] && normaliseBasin(COEFFS[station].basin) === key;
  // Rain is fetched for every gauge that has a grid (trend-only gauges show it too); GloFAS only matters to fitted models.
  const [weather, glofas, gsmap, ground] = hasCatchment(key, station)
    ? await Promise.all([getBasinWeather(key, station), covered ? getGlofas(key) : null, STORM4.stations[station] ? import("./gsmap").then((m) => m.getGsmap()) : null, STORM4.stations[station] ? loadGround() : null])
    : [null, null, null, null];
  // Level model on the big-river gauges (lib/levelSwitch.ts, owner decision 11 Dec 2026): its horizons replace today's in fromModel; any failure = today's forecast.
  const sw = await import("./levelSwitch");
  const trial = sw.isSwitchGauge(station) ? await sw.levelSwitchFor({ snapshot, station, weather }) : null;
  const f = makeForecast({ basin, snapshot, station, weather, glofas, gsmap, ground, trial });
  return trialWeather(withEngine(f, trial), weather);
});

/** The forecast with `engine` / `engineFallback` set: the level model only when fromModel really used its horizons. Keeps the side-channel entries. */
function withEngine(f: Forecast, trial: TrialOutcome | null): Forecast {
  const used = trial && trial.engine !== "live" && TRIAL_APPLIED.has(f);
  const out: Forecast = {
    ...f,
    engine: used ? trial.engine : "live",
    engineFallback: !trial ? null : used ? null : trial.engine === "live" ? trial.fallback : "not_model_path",
  };
  const rules = RULES.get(f);
  if (rules) RULES.set(out, rules);
  const v3 = LIVE_V3.get(f);
  if (v3) LIVE_V3.set(out, v3);
  if (TRIAL_APPLIED.has(f)) TRIAL_APPLIED.add(out);
  return out;
}

// ---- HIDDEN TRIAL side channels (lib/levelTrial/, the hourly route's ?shadow=1 branch only) -------------------------------------------------
// Two WeakMaps keyed by the Forecast object the page receives: the weather answer the forecast was built from (so the route can log the rain
// inputs without a second request) and the unrounded chances behind the display rules. Nothing is added to the Forecast object itself, so every
// field a page, the log or the API reads is exactly what it was; a map entry that is missing just means "not logged".
export type RuleFields = {
  horizonLimitH: number | null;
  /** True when capP's experimental 90% ceiling was active for this run. */
  experimentalOn: boolean;
  /** Per step (the marks above the gauge's level; a mark already crossed has pModel = pShown = 1, wording "already"): pModel = unrounded chance over ALL fitted
   *  horizons before capP / r5 / the ceiling; pModelSeen = the same over the horizons the page may show; pShown = the number the page passes to chanceWords
   *  (= today's shown crossings[].probability); wordingShown = the wording the page shows. */
  steps: { threshold: ThresholdName; pModel: number; pModelSeen: number; pShown: number; wordingShown: Wording }[];
};
const RULES = new WeakMap<object, RuleFields>();
const TRIAL_WEATHER = new WeakMap<object, Fetched<BasinWeather> | null>();
// Level switch (lib/levelSwitch.ts): today's model's own horizons on a run where the level model replaced them (shadow variant "live-v3", the
// comparison and rollback basis), and whether the replacement happened at all (the model path ran; a trend-only or empty forecast ignores it).
const LIVE_V3 = new WeakMap<object, Forecast["horizons"]>();
const TRIAL_APPLIED = new WeakSet<object>();
/** Today's model's horizons (all fitted ones) on a run the level model took over; null otherwise. For the forecast log only (shadow "live-v3"). */
export const liveV3Of = (f: Forecast): Forecast["horizons"] | null => LIVE_V3.get(f) ?? null;
function trialWeather(f: Forecast, w: Fetched<BasinWeather> | null | undefined): Forecast {
  try { TRIAL_WEATHER.set(f, w ?? null); } catch {}
  return f;
}
/** The rule fields of a forecast built by `fromModel` (not trend-only or empty ones), else null. */
export const ruleFieldsOf = (f: Forecast): RuleFields | null => RULES.get(f) ?? null;
/** The weather answer a forecast came from: `undefined` = the forecast did not come from loadForecast, `null` = no weather was fetched (no rain grid / no forecast gauge). */
export const trialWeatherOf = (f: Forecast): Fetched<BasinWeather> | null | undefined => (TRIAL_WEATHER.has(f) ? TRIAL_WEATHER.get(f) : undefined);

const r5 = (p: number) => Math.round(p * 20) / 20;
const nameOf: Record<ThresholdName, string> = { alert: "alert level", minor: "minor flood level", major: "major flood level" };
const SEVERITY: ThresholdName[] = ["alert", "minor", "major"];

function whenPhrase(ts: number, now: number): string {
  // Always pair the clock time with "in about N hours": a bare "8 am today" read
  // just after midnight looks like it already passed. Part of day instead of
  // "today", which is ambiguous late at night.
  const c = new Date(ts + COLOMBO_MS);
  const hr = c.getUTCHours();
  const clock = `${hr % 12 || 12} ${hr < 12 ? "am" : "pm"}`;
  const dd = Math.floor((ts + COLOMBO_MS) / 864e5) - Math.floor((now + COLOMBO_MS) / 864e5);
  const part = hr < 5 ? "tonight" : hr < 12 ? "morning" : hr < 18 ? "afternoon" : "evening";
  const day =
    dd <= 0
      ? part === "tonight" ? "tonight" : `this ${part}`
      : dd === 1
        ? part === "tonight" ? "tonight" : `tomorrow ${part}`
        : "the day after tomorrow";
  const h = Math.max(1, Math.round((ts - now) / 3_600_000));
  return `around ${clock} ${day} (in about ${h} hour${h === 1 ? "" : "s"})`;
}

function emptyResult(station: string, unit: Unit, headline: string, notes: string[], trend: TrendResult | null, level: number | null, asOfTs: number | null): Forecast {
  return {
    station, unit, currentLevel: level, asOfTs,
    method: "none", status: "unavailable", direction: "unknown", experimental: true,
    basis: [], horizons: [], crossings: [], outlook: null, headline, notes,
    headlineParts: { k: "none", why: headline.startsWith("No forecast for this gauge") ? "unreliable" : /hours old|not reporting/.test(headline) ? "stale" : "other" },
    signals: signalsOf(trend), rain: null, rainRisk: null, stormHorizons: [], stormHorizonsMeasured: [],
  };
}

function signalsOf(t: TrendResult | null, catchment6h: number | null = null): Forecast["signals"] {
  return {
    localRatePerH: t?.localRatePerH ?? null,
    upstreamRatePerH: t?.upstreamRatePerH ?? null,
    upstreamLeader: t?.upstreamLeader ?? null,
    upstreamCount: t?.upstreamCount ?? 0,
    rainAtStation6h: t?.rainAtStation6h ?? null,
    // area average over the sub-catchment above this gauge when the weather fetch worked, else the upstream gauges' own rain
    rainUpstream6h: catchment6h ?? t?.rainUpstream6h ?? null,
    rainContributors: t?.rainContributors ?? [],
    trendConfidence: t?.confidence ?? "none",
  };
}

/**
 * Sensor-glitch filter (lib/readingQc.mjs) for the forecast INPUTS only: every gauge's trend24h goes through it here, once, so the
 * models, the trend forecast and the rain helpers all read the cleaned series. Glitched LEVELS become null (rain is kept); `latest`,
 * the displayed level and the official step are never touched. `odd` = the gauge's own latest reading jumped like a glitch (flag only).
 */
export function qcSnapshot(snapshot: BasinStation[], station: string): { snapshot: BasinStation[]; ownOdd: boolean; ownStuckH: number | null } {
  let ownOdd = false;
  let ownStuckH: number | null = null;
  const out = snapshot.map((s) => {
    const c = cleanReadings(s.trend24h, { unit: s.unit });
    if (s.station === station) {
      ownOdd = c.odd;
      const last = s.trend24h.length ? s.trend24h[s.trend24h.length - 1].ts : null;
      const run = c.flags.filter((f: { kind: string }) => f.kind === "stuck") as { ts: number; hours: number }[];
      if (run.length && last != null && run[run.length - 1].ts === last) ownStuckH = run[run.length - 1].hours;
    }
    return c.flags.length ? { ...s, trend24h: c.readings } : s;
  });
  return { snapshot: out, ownOdd, ownStuckH };
}

export function makeForecast(raw: ForecastInput): Forecast {
  const { station } = raw;
  const qc = qcSnapshot(raw.snapshot, station);
  const input: ForecastInput = { ...raw, snapshot: qc.snapshot };
  const { basin, snapshot } = input;
  const now = input.now ?? Date.now();
  const me = snapshot.find((s) => s.station === station);
  const w0 = input.weather && input.weather.ok ? input.weather.data : null;
  const trend = trendForecast(basin, snapshot, station, w0?.past6hMm ?? null);
  if (!me) return emptyResult(station, null, "No forecast: this station is not in the basin snapshot.", [], trend, null, null);
  const unit = me.unit;
  if (!me.latest || me.latest.water_level == null) {
    return emptyResult(station, unit, "No forecast: this gauge is not reporting.", ["This gauge is not reporting."], trend, null, null);
  }
  const L0 = me.latest.water_level;
  const anchor = me.latest.ts;
  // Ampara (stuck 0.00), Katharagama and Weraganthota (negative datum values): the level and the official step are shown, never a forecast.
  if (hasNoForecast(station)) {
    return {
      ...emptyResult(station, unit, "No forecast for this gauge.", ["No forecast for this gauge: its readings are not reliable enough to predict from (data quality). The level and the official step are shown as reported."], trend, L0, anchor),
      noForecast: true,
    };
  }
  if (isStale(me.latest, now)) {
    const hrs = Math.round((ageMinutes(me.latest, now) ?? 0) / 60);
    return emptyResult(station, unit, `No forecast: the latest reading is ${hrs} hours old.`, [`Latest reading is ${hrs}h old (limit ${STALE_MINUTES / 60}h), too stale to forecast.`], trend, L0, anchor);
  }

  // Rain the gauges measured (this one and the ones upstream): a second storm warning that does not wait for the forecast,
  // and a second way to switch the storm model on. Own readings only, so it works when the weather fetch failed.
  const measured = measuredAt(snapshot, basin, station, now);
  const coef = COEFFS[station];
  const f0 = !coef || normaliseBasin(coef.basin) !== normaliseBasin(basin)
    ? fromTrend(station, me, trend, L0, anchor, input.weather, gaugeSteps(snapshot, station, anchor, now, null, !!measured, v4InputOf(input)))
    : fromModel(input, me, coef, trend, L0, anchor, now, !!measured, qc.ownOdd);
  // Own latest reading looks like a glitch (a jump of more than JUMP_FT from a settled river): named, never silent. Note only (the model path also
  // widens its range 20% inside fromModel); status, wording and headline are unchanged so a real flash rise keeps its warning.
  const notes = [...f0.notes];
  if (qc.ownOdd) notes.unshift(`The latest reading at ${station} jumped sharply from a steady level and may be a sensor glitch. The forecast is less certain than usual; the level and the official step are shown as reported.`);
  if (qc.ownStuckH != null) notes.unshift(`The reading at ${station} has not changed for ${Math.round(qc.ownStuckH)} hours, so the sensor may be stuck. The repeats were ignored and the forecast is less reliable.`);
  const f = qc.ownOdd || qc.ownStuckH != null ? { ...f0, notes } : f0;
  const out = measured ? { ...f, rainRisk: withMeasured(f.rainRisk, measured) } : f;
  const rules = RULES.get(f0);
  if (rules && out !== f0) RULES.set(out, rules); // the copies above keep the side-channel entry
  const v3 = LIVE_V3.get(f0);
  if (v3 && out !== f0) LIVE_V3.set(out, v3);
  if (TRIAL_APPLIED.has(f0) && out !== f0) TRIAL_APPLIED.add(out);
  return out;
}

/** The satellite catchment rain for this gauge plus the weather series the v4 model times it against; null when either is missing. */
function v4InputOf(input: ForecastInput): V4In | null {
  const w = input.weather && input.weather.ok ? input.weather.data : null;
  const key = `${normaliseBasin(input.basin)}/${input.station}`;
  const sat = input.gsmap?.stations?.[key] ?? null;
  const gauges = input.ground ?? [];
  // satellite file missing or too old is fine when ground gauges can supply the past rain
  return w && (sat || gauges.length) ? { sat, w, gauges } : null;
}
type V4In = { sat: GsmapGauge | null; w: BasinWeather; gauges: GroundGauge[] };

/**
 * Measured heavy rain (lib/measuredRain.ts) at `station` or a gauge upstream of it on the same river (BASIN_ORDER; a river that
 * is not listed there only has its own gauge). null = nothing tripped, or no gauge had fresh rain data.
 */
export function measuredAt(snapshot: Pick<BasinStation, "station" | "trend24h">[], basin: string, station: string, now: number): (MeasuredRain & { gaugeName: string }) | null {
  const order = BASIN_ORDER[normaliseBasin(basin)] ?? [];
  const i = order.indexOf(station);
  const chain = i >= 0 ? order.slice(0, i + 1) : [station];
  const gauges: GaugeRain[] = [];
  for (const g of chain) {
    const s = snapshot.find((x) => x.station === g);
    if (!s) continue;
    const r = gaugeRainNow(g, s.trend24h, now);
    if (r) gauges.push(r);
  }
  const m = measuredRainFor(station, gauges, rainTriggersFor); // per-gauge thresholds when lib/model/rain-thresholds.json has them
  return m ? { ...m, gaugeName: stationDisplayName(m.gauge) } : null;
}

/** Why this gauge has no fitted model, in words that name what is missing (never a vague "inputs missing"). */
function noModelReason(station: string, hasGrid: boolean, hasMarks = false): string {
  const measured = UNFITTED[station];
  if (measured) return measured;
  // "no published flood levels" is only true for a gauge with no marks; Alert-status gauges have them (4 Nov 2026 sweep)
  if (!hasGrid) return hasMarks ? "this gauge has no catchment rain grid, so no model was fitted" : "this gauge has no published flood levels or catchment rain grid, so no model was fitted";
  return "no model has been fitted for this gauge yet";
}

const rainBits = (r: NonNullable<Forecast["rain"]>) =>
  `${r.past6hMm != null ? `${r.past6hMm.toFixed(1)} mm modelled for the last 6 hours, ` : ""}${r.past24hMm != null ? `${r.past24hMm.toFixed(0)} mm modelled for the last 24 hours` : ""}${r.next24hMm.det != null ? `, ${r.next24hMm.det.toFixed(0)} mm forecast for the next 24 hours` : ""}`.replace(/^, /, "");

/** Trend-only forecast for stations without a fitted model. */
function fromTrend(station: string, me: BasinStation, t: TrendResult, L0: number, anchor: number, weather: ForecastInput["weather"], steps: GaugeSteps | null): Forecast {
  // The next hour is the gauge-only model where it beat "level stays put" out of sample, and plain "level stays put"
  // (never an extrapolated trend: it was less accurate than no change) with an honest range everywhere else.
  const step = steps?.find((x) => x.h === 1) ?? null;
  const mpu = me.metresPerUnit;
  const pred = step ? L0 + step.delta : L0;
  const steadyBand = STEADY_3H_M / mpu / 3;
  // No gauge model: the number stays "level stays the same" (no extrapolation beat it), but the WORD follows the measured 3 h change,
  // like the Next hour tile (nextHourRateM). Before, these gauges said "Steady" while visibly falling (Denawaka Ganga, 4 Nov: -0.08 ft/h).
  const rate3h = t.localRatePerH != null && Number.isFinite(t.localRatePerH) ? t.localRatePerH : null; // gauge unit per hour
  const rate3hM = rate3h == null ? null : rate3h * mpu;
  // The measured 3 h change decides the word whenever there is one (the Next hour tile does the same, nextHourRateM); the gauge-only model's
  // own step is used only when there is no measured rate. Neither: "unknown", never "Steady" (no data is not a steady river).
  const dir: Forecast["direction"] = rate3hM != null
    ? (Math.abs(rate3hM) < STEADY_M_PER_H ? "steady" : rate3hM > 0 ? "rising" : "falling")
    : step
      ? (step.delta > steadyBand ? "rising" : step.delta < -steadyBand ? "falling" : "steady")
      : "unknown";
  const word = dir === "rising" ? "Rising" : dir === "falling" ? "Falling" : dir === "steady" ? "Steady" : "Unclear";
  const w = weather && weather.ok ? weather.data : null;
  const rain: Forecast["rain"] = w ? { cells: w.cells.det, past6hMm: w.past6hMm, past24hMm: w.past24hMm, next24hMm: w.next24hMm } : null;
  const grid = weather !== undefined && weather !== null;
  const reason = noModelReason(station, grid, me.thresholds.alert != null || me.thresholds.minor != null || me.thresholds.major != null);
  const headline = dir === "unknown"
    ? "Unclear: there are not enough recent readings to say which way the river is going."
    : dir === "steady" || rate3h == null
      ? `${word}: expected to be about ${formatLevel(pred, me.unit)} an hour from now.`
      : `${word}: about ${formatLevel(L0, me.unit)} now, ${dir === "rising" ? "up" : "down"} about ${formatDelta(Math.abs(rate3h), me.unit)} an hour over the last 3 hours.`; // the level, not the change ("about 16.7 ft in an hour" read as a 16.7 ft rise); formatDelta keeps 0.05 from printing as 0.0
  const headlineParts: HeadlineParts = dir === "unknown"
    ? { k: "unclear" }
    : { k: "trend", dir, level: formatLevel(L0, me.unit), pred: formatLevel(pred, me.unit), rate: dir === "steady" || rate3h == null ? null : formatDelta(Math.abs(rate3h), me.unit) };
  const infl = GM_WIDEN * (step && step.missing.length ? 1.3 : 1); // an upstream gauge that is not reporting widens the range
  const low = step ? pred + step.q10 * infl : null;
  const high = step ? pred + step.q90 * infl : null;
  // The headline is user-facing (and feeds the AI line); the method reason is in notes below.
  const notes = t.notes.filter((n) => !(w && n.startsWith("No rain data reported nearby")));
  if (w && rain) {
    notes.unshift(`Forecast model estimate of catchment rain (Open-Meteo, area average over ${rain.cells} grid cells above this gauge): ${rainBits(rain)}. The model's past hours often read lower than the gauges, so they are not what fell; this note is for context.`);
  } else if (weather && !weather.ok) {
    notes.unshift(`Catchment rain unavailable right now (${weather.reason}).`);
  }
  notes.unshift(`Trend only: ${reason}.`);
  return {
    station, unit: me.unit, currentLevel: L0, asOfTs: anchor,
    method: "trend", status: "degraded", direction: dir, experimental: true,
    basis: [
      (step?.skilled
        ? "This gauge's own recent changes and the other gauges on the river, fitted to about 11 months of hourly readings (one hour ahead only). In a backtest on the last 60 days it missed by less than 'no change'."
        : "'Level stays the same' with a range taken from how much this gauge has really changed in an hour. In a backtest no model beat 'no change' here (one hour ahead only).") +
        (t.upstreamCount === 0 ? " This is the topmost gauge on its river, so there is no upstream gauge; the catchment rain above is the only upstream signal." : ""),
    ],
    horizons: [{ h: 1, ts: anchor + HOUR_MS, level: pred, low, high }],
    crossings: [], outlook: null, headline, headlineParts,
    notes,
    signals: signalsOf(t, w?.past6hMm ?? null), rain, rainRisk: rainRiskOf(rain ? { det: rain.next24hMm.det, p90: rain.next24hMm.p90 } : null), stormHorizons: [], stormHorizonsMeasured: [],
  };
}

function fromModel(
  input: ForecastInput, me: BasinStation, coef: StationCoef, trend: TrendResult,
  L0: number, anchor: number, now: number, measuredHeavy = false, ownOdd = false,
): Forecast {
  const { snapshot, station } = input;
  const mpu = me.metresPerUnit;
  const unit = me.unit;
  const notes: string[] = [];
  const cfg: StationCfg = { target: station, terms: coef.terms };

  // ---- gauges: stale or absent leaders are dropped (never extrapolated) and named
  const needed = [...new Set(coef.terms.flatMap((t) => (t.k === "delta" ? t.g : [])))].filter((g) => g !== station);
  const byName = new Map(snapshot.map((s) => [s.station, s]));
  const series = new Map<string, { ts: number; wl: number }[]>();
  const missingGauges: string[] = [];
  for (const g of [station, ...needed]) {
    const s = byName.get(g);
    const ok = s && s.latest && !isStale(s.latest, now);
    if (!s || !ok) {
      if (g !== station) missingGauges.push(g);
      continue;
    }
    series.set(g, s.trend24h.filter((r) => r.water_level != null).map((r) => ({ ts: r.ts, wl: r.water_level as number })));
  }
  const mainLeaderMissing = coef.mainLeader != null && missingGauges.includes(coef.mainLeader);
  const otherLeadersMissing = missingGauges.filter((g) => g !== coef.mainLeader);
  for (const g of missingGauges) {
    const s = byName.get(g);
    const why = !s || !s.latest ? "is not reporting" : `last reported ${Math.round((ageMinutes(s.latest, now) ?? 0) / 60)}h ago`;
    notes.push(`${g} ${why}, so it was left out and the range is wider.`);
  }

  // ---- weather
  const w = input.weather && input.weather.ok ? input.weather.data : null;
  const weatherMissing = !w;
  if (!w) notes.push(`Rain forecast unavailable${input.weather && !input.weather.ok ? ` (${input.weather.reason})` : ""}: rain was treated as typical, the range is wider and no arrival time is given.`);
  const ensembleMissing = !!w && !w.scenarios;
  if (w && !w.scenarios) notes.push(`Rain uncertainty unknown (${w.ensembleReason ?? "no ensemble"}): range widened a little.`);

  const scenarioRain: Record<"p10" | "p50" | "p90", RainSeries | null> = {
    p10: w ? (w.scenarios?.p10 ?? w.rain) : null,
    p50: w ? (w.scenarios?.p50 ?? w.rain) : null,
    p90: w ? (w.scenarios?.p90 ?? w.rain) : null,
  };
  const ctxFor = (key: "p10" | "p50" | "p90") => {
    const rain = scenarioRain[key];
    return {
      level: (g: string, t: number) => {
        const s = series.get(g);
        return s ? interpSeries(s, t) : null;
      },
      rain: (T: number) => rain?.[T],
    };
  };
  const evals = {
    p10: evalStation(coef, cfg, ctxFor("p10"), anchor),
    p50: evalStation(coef, cfg, ctxFor("p50"), anchor),
    p90: evalStation(coef, cfg, ctxFor("p90"), anchor),
  };

  // ---- uncertainty
  const trainSpanDays = (coef.trainRange[1] - coef.trainRange[0]) / 864e5;
  const experimental = trainSpanDays < MIN_TRAIN_DAYS;
  let infl = experimental ? 1.25 : 1;
  if (weatherMissing) infl *= 1.5;
  if (mainLeaderMissing) infl *= 1.5;
  if (otherLeadersMissing.length) infl *= 1.2;
  if (ownOdd) infl *= 1.2;
  if (ensembleMissing) infl *= 1.15;
  const degraded = weatherMissing || mainLeaderMissing || otherLeadersMissing.length > 0; // (ownOdd widens the range below but never degrades: it must not weaken a warning)
  const hardDegraded = weatherMissing || mainLeaderMissing; // suppresses ETA
  const rising = (evals.p50[0]?.features[0] ?? 0) > 0; // own 3h change

  type H = { h: number; mix: Comp[]; level: number; low: number; high: number; persistence: boolean };
  const hs: H[] = evals.p50.map((e50, i) => {
    const m = coef.horizons[e50.h];
    const floor = floorSigmaM(e50.h) / mpu;
    const dis = 0.5 * Math.abs(e50.delta - e50.deltaLocal);
    let sd = Math.max(Math.abs(m.q10) / Z80, floor) * infl;
    let su = Math.max(m.q90 / Z80, floor) * infl;
    // The first fit under-predicted the start of the one rain event by ~1 m, so rising
    // rivers get a fatter upper tail.
    if (rising) su *= 1.2;
    sd = Math.hypot(sd, dis);
    su = Math.hypot(su, dis);
    const mk = (key: "p10" | "p50" | "p90", d: number): Comp => ({ w: SCEN_W[key], mu: L0 + d, sd, su });
    const mix = [mk("p10", evals.p10[i].delta), mk("p50", e50.delta), mk("p90", evals.p90[i].delta)];
    return {
      h: e50.h, mix, persistence: e50.persistence,
      level: mixQuantile(0.5, mix), low: mixQuantile(0.1, mix), high: mixQuantile(0.9, mix),
    };
  });
  // v3 (backtest on 11 months, scripts/fit-gauge-model.mjs + scripts/fit-storm-model.mjs): the gauge-only model for 1 / 3 / 6 h and
  // the gauge-only 12 / 24 h bases replace the old 8-day rain-ridge at every horizon they cover. Live, the old ridge's 12 h / 24 h
  // misses were larger than "level stays put" (0.99 vs 0.72 ft, 1.43 vs 1.13 ft), so a horizon that is not skilled ships
  // persistence with an empirical range. On storm hours the pooled rain correction is added (gauges/horizons where the
  // leave-one-storm-out backtest said it helps) and the upper end of the range allows for the heavier ensemble rain.
  const gsteps = gaugeSteps(snapshot, station, anchor, now, w ? { det: w.rain, p90: w.scenarios?.p90 ?? null } : null, measuredHeavy, v4InputOf(input));
  const v2h = new Set<number>();
  const stormH = new Set<number>();
  const stormM = new Set<number>();
  const stormG = new Set<number>(); // of the storm steps, the ones that read rain gauges in the catchment (lib/model/gaugeRain.mjs)
  for (const st of gsteps ?? []) {
    const j = hs.findIndex((x) => x.h === st.h);
    if (j < 0) continue;
    const gi = (st.storm ? 1 : GM_WIDEN) * (st.missing.length ? 1.3 : 1);
    const mu = L0 + st.delta;
    const tiny = 0.003 / mpu;
    const mix: Comp[] = [{ w: 1, mu, sd: Math.max(-st.q10 * gi, tiny) / Z80, su: Math.max(st.q90 * gi, tiny) / Z80 }];
    hs[j] = { h: st.h, mix, persistence: !st.skilled && !st.storm, level: mu, low: mu + st.q10 * gi, high: mu + st.q90 * gi };
    v2h.add(st.h);
    if (st.storm) stormH.add(st.h);
    if (st.measured) stormM.add(st.h);
    if (st.ground) stormG.add(st.h);
  }
  // A persistence horizon says "stays where it is", which is wrong right after a rain-driven
  // rise: a river that peaks at 12h is rarely back to normal by 24h. Blend 40% of the previous
  // horizon's distribution into it so a forecast flood does not vanish from the 24h column.
  for (let i = 1; i < hs.length; i++) {
    if (!hs[i].persistence || v2h.has(hs[i].h)) continue;
    const mix = [...hs[i].mix.map((c) => ({ ...c, w: c.w * 0.6 })), ...hs[i - 1].mix.map((c) => ({ ...c, w: c.w * 0.4 }))];
    hs[i] = { ...hs[i], mix, level: mixQuantile(0.5, mix), low: mixQuantile(0.1, mix), high: mixQuantile(0.9, mix) };
  }
  if (!hs.length) return emptyResult(station, me.unit, "No forecast: the model has no usable horizons.", [], trend, L0, anchor);

  // ---- falling river: recession law (recession-v2, a shadow from 30 Oct, LIVE since 5 Nov 2026 by owner decision; lib/recessionV2.mjs has the
  // evidence and the gates). On a river falling 0.1 ft/h or more with calm rain known ahead, the 3-24 h levels follow how this gauge has fallen
  // before (the model held a falling river too high: +1.4 ft at 12 h). Applied BEFORE the crossings, so the chances below are worked out from the
  // lowered levels; it only ever lowers, the 1 h step is never touched, and unknown rain / storm / a glitchy latest reading = no change.
  // Shadow week 22 Oct - 3 Nov vs live: fast rises called 74 -> 77%, Rising right 67.5 -> 69%, skill 18.6 -> 19%, 12 h error 0.19 ft.
  const recApplied = new Set<number>();
  if (!ownOdd && w) {
    const sumAhead = (r: RainSeries | undefined, hours: number): number | null => {
      if (!r) return null;
      let t = 0;
      for (let k = 1; k <= hours; k++) { const v = r[w.nowHour + k * HOUR_MS]; if (v == null) return null; t += v; }
      return t;
    };
    const rainGate = {
      storm: stormH.size > 0 || measuredHeavy || rainRiskOf({ det: w.next24hMm.det, p90: w.next24hMm.p90 }) != null,
      next6hMm: sumAhead(w.rain, 6),
      next24hP90Mm: w.next24hMm.p90,
    };
    const rec = recessionV2(
      { station, unit: me.unit, currentLevel: L0, asOfTs: anchor, method: "model", horizons: hs.map((x) => ({ h: x.h, ts: anchor + x.h * HOUR_MS, level: x.level, low: x.low, high: x.high })) },
      me.trend24h.map((r) => ({ ts: r.ts, level: r.water_level })),
      rainGate,
      recessionParamsJson as unknown as RV2Params,
    );
    if (rec.applied) {
      hs.forEach((x, j) => {
        const n = rec.horizons[j];
        const dn = x.level - n.level;
        if (!(dn > 0)) return;
        // the same shift on the distribution the chances are read from; its lower spread grows so the 10% edge lands on the law's (widened) low
        const below = x.level - x.low;
        const k = below > 0 && n.low != null ? (n.level - n.low) / below : 1;
        const mix = x.mix.map((c) => ({ ...c, mu: c.mu - dn, sd: c.sd * Math.max(1, k) }));
        hs[j] = { ...x, mix, level: n.level, low: n.low ?? x.low - dn, high: n.high ?? x.high - dn };
        recApplied.add(x.h);
      });
    }
  }

  // ---- level model on the big-river gauges (lib/levelSwitch.ts, owner decision 11 Dec 2026). Its horizons are FINAL: applied after the gauge steps,
  // the persistence blend and recession-v2, so none of those changes them. One two-piece normal per horizon from the model's 10-90% range, the same
  // component as a gauge step (and as the replay that scored it, sys-trial-fastlive: warned in time 18 of 42 vs 16, 13 Nov - 10 Dec). Only when the
  // model covers every horizon; the chances, wording, display limits and headline below read the new horizons like any other.
  const trialH = new Set<number>();
  const liveHs: Forecast["horizons"] = hs.map((x) => ({ h: x.h, ts: anchor + x.h * HOUR_MS, level: x.level, low: x.low, high: x.high }));
  const trialIn = input.trial && input.trial.engine !== "live" ? input.trial : null;
  if (trialIn) {
    const byH = new Map(trialIn.hz.map((p) => [p[0], p] as const));
    if (hs.every((x) => byH.has(x.h))) {
      const tiny = 0.003 / mpu;
      hs.forEach((x, j) => {
        const [, level, low, high] = byH.get(x.h)!;
        const mix: Comp[] = [{ w: 1, mu: level, sd: Math.max(level - low, tiny) / Z80, su: Math.max(high - level, tiny) / Z80 }];
        hs[j] = { h: x.h, mix, persistence: false, level, low, high };
        trialH.add(x.h);
      });
    }
  }
  /** The horizons of `set` today's model still made (the level model's are described by their own basis line). */
  const notTrial = (set: Set<number>) => new Set([...set].filter((h) => !trialH.has(h)));

  // ---- threshold crossings
  const th: Record<ThresholdName, number | null> = { alert: me.thresholds.alert, minor: me.thresholds.minor, major: me.thresholds.major };
  // Every horizon from the 11-month v3 fit: no longer "experimental" (that label was about the 8-day rain fit).
  const experimentalNow = experimental && hs.some((x) => !v2h.has(x.h) && !trialH.has(x.h));
  const capP = (p: number) => r5(experimentalNow ? Math.min(MAX_PROB_EXPERIMENTAL, p) : p);
  // Fast tributaries (lib/forecastRules.mjs SHORT_FORECAST_GAUGES): only the horizons up to FAST_MAX_H are shown, and every chance, ETA,
  // headline and tile below is worked out from those alone. The audit: 12 h skill -6%, real crossings got 1-2 h notice. The full set
  // goes to the log (`rawHorizons`, `rawCrossings`).
  const limitH = maxForecastHours(station) as number | null;
  const hsV = limitH != null ? hs.filter((x) => x.h <= limitH) : hs;
  if (!hsV.length) return emptyResult(station, me.unit, "No forecast: the model has no usable short horizons.", [], trend, L0, anchor);
  // One pass per mark: the model's own chance and wording (`raw`, logged, all horizons), then the chance and wording a page may show
  // (lib/forecastRules.mjs: minor capped at 30%, major at 10%, neither ever "likely"; limited horizons). Alert is untouched. ETAs follow the wording shown.
  const crossings: Forecast["crossings"] = [];
  const rawCrossings: Forecast["crossings"] = [];
  const ruleSteps: RuleFields["steps"] = [];
  type Assessed = { wording: Wording; p: number; maxP: number; etaFor: (w: Wording) => number | null };
  const assess = (X: H[], T: number): Assessed => {
    const P = X.map((x) => 1 - mixCdf(T, x.mix));
    const persists = (cut: number) => P.some((p, i) => i + 1 < P.length && p >= cut && P[i + 1] >= cut);
    const maxP = Math.max(...P);
    let wording: Wording = "unlikely";
    if (maxP >= LIKELY && persists(LIKELY)) wording = "likely";
    else if (maxP >= POSSIBLE && persists(POSSIBLE)) wording = "possible";
    if (degraded && wording === "likely") wording = "possible";
    // interpolate P hourly between fitted horizons (P at h=0 is 0: it is below T now); the cut is the chance the stated wording needs
    const etaFor = (w: Wording): number | null => {
      if (w === "unlikely" || w === "already" || hardDegraded) return null;
      const cut = w === "likely" ? LIKELY : POSSIBLE;
      for (let k = 1; k <= 24; k++) {
        let j = X.findIndex((x) => x.h >= k);
        if (j < 0) j = X.length - 1;
        const a = j === 0 ? { h: 0, p: 0 } : { h: X[j - 1].h, p: P[j - 1] };
        const b = { h: X[j].h, p: P[j] };
        const pk = b.h === a.h ? b.p : a.p + ((b.p - a.p) * (k - a.h)) / (b.h - a.h);
        if (pk >= cut) return anchor + k * HOUR_MS;
      }
      return null;
    };
    return { wording, p: capP(maxP), maxP, etaFor };
  };
  for (const name of SEVERITY) {
    const T = th[name];
    if (T == null || T <= 0) continue;
    if (L0 >= T) {
      const already = { threshold: name, level: T, probability: 1, etaTs: null, wording: "already" as Wording };
      crossings.push(already);
      rawCrossings.push(already);
      ruleSteps.push({ threshold: name, pModel: 1, pModelSeen: 1, pShown: 1, wordingShown: "already" });
      continue;
    }
    const raw = assess(hs, T);
    const seen = hsV === hs ? raw : assess(hsV, T);
    const shownP = r5(shownChance(name, seen.p));
    const wording = shownWording(name, seen.wording, shownP) as Wording;
    rawCrossings.push({ threshold: name, level: T, probability: raw.p, etaTs: raw.etaFor(raw.wording), wording: raw.wording });
    crossings.push({ threshold: name, level: T, probability: shownP, etaTs: seen.etaFor(wording), wording });
    ruleSteps.push({ threshold: name, pModel: raw.maxP, pModelSeen: seen.maxP, pShown: shownP, wordingShown: wording });
  }

  // ---- direction, outlook
  const h3 = hsV.find((x) => x.h === 3) ?? hsV[0];
  const d3 = h3.level - L0;
  const steady = (STEADY_3H_M / mpu) * (h3.h / 3);
  const direction: Forecast["direction"] = d3 > steady ? "rising" : d3 < -steady ? "falling" : "steady";

  let outlook: Forecast["outlook"] = null;
  if (input.glofas && input.glofas.ok) {
    const g = input.glofas.data;
    outlook = g.band === "normal" ? "normal" : "elevated";
    if (outlook === "elevated") {
      notes.push(
        `Outlook: the GloFAS global flood model has river flow at ${Math.round(g.max7d)} m3/s in its highest member within 7 days, above the 1-in-20 level (${g.p95} m3/s). This is a heads-up only; it does not change the levels above.`,
      );
    }
  } else if (input.glofas && !input.glofas.ok) {
    notes.push(`Week-ahead outlook unavailable (${input.glofas.reason}).`);
  }

  // ---- notes
  if (experimentalNow) {
    notes.push(
      `Experimental: fitted to ${Math.round(trainSpanDays)} days of gauge data, less than one monsoon season (${MIN_TRAIN_DAYS} days), with no major flood in it. Probabilities are capped at ${Math.round(MAX_PROB_EXPERIMENTAL * 100)}% and ranges are widened.`,
    );
  }
  if (Math.max(...hsV.map((x) => x.high)) > coef.levelMax) {
    notes.push(`Part of the range is above the highest level this model has seen (${formatLevel(coef.levelMax, unit)}); treat it as a rough guide.`);
  }
  const noSkill = hsV.filter((x) => x.persistence && !v2h.has(x.h)).map((x) => `${x.h} h`);
  if (noSkill.length) notes.push(`In testing the model was no better than 'level stays the same' at ${noSkill.join(", ")}, so those hours blend that with the earlier outlook and carry a wide range.`);
  const persV3 = hsV.filter((x) => x.persistence && v2h.has(x.h)).map((x) => `${x.h} h`);
  if (persV3.length) notes.push(`At ${persV3.join(", ")} nothing we tested beat 'level stays the same' for this gauge, so that is the line, with a range taken from how much the gauge has really changed over that time.`);
  if (w) {
    const n = w.next24hMm;
    const fmt = (v: number | null) => (v == null ? "n/a" : v.toFixed(0));
    // 50 mm and more is the "heavy rain upstream" warning (lib/rainRisk.ts), so this softer note covers only 20 to 50 mm and does not say "heavy".
    if (n.det != null && n.det >= 20 && n.det < 50) notes.push(`Some rain is forecast over the catchment: ${n.p10 != null ? `the main forecast run gives about ${fmt(n.det)} mm in the next 24 hours (the ensemble of runs ranges from ${fmt(n.p10)} to ${fmt(n.p90)} mm)` : `about ${fmt(n.det)} mm in the next 24 hours`}.`);
  }

  // ---- headline
  const lowestName = SEVERITY.find((n) => th[n] != null && (th[n] as number) > 0);
  const above = [...crossings].reverse().find((c) => c.wording === "already");
  const nextRank = (c: (typeof crossings)[number]) => (c.wording === "likely" ? 2 : c.wording === "possible" ? 1 : 0);
  const upcoming = crossings
    .filter((c) => c.wording === "likely" || c.wording === "possible")
    .sort((a, b) => nextRank(b) - nextRank(a) || SEVERITY.indexOf(b.threshold) - SEVERITY.indexOf(a.threshold))[0];
  const reach = (c: NonNullable<typeof upcoming>) =>
    `${c.wording === "likely" ? "likely to reach" : "could reach"} ${nameOf[c.threshold]}${c.etaTs ? ` ${whenPhrase(c.etaTs, now)}` : ` within the next ${spanTxt}`} (about ${Math.round(c.probability * 100)}% chance)`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const hLast = hsV[hsV.length - 1];
  const spanTxt = hLast.h >= 24 ? "24 hours" : `${hLast.h} hours`;
  const fmtL = (v: number) => formatLevel(v, unit);
  let headline: string;
  let headlineParts: HeadlineParts;
  const reachParts = (c: NonNullable<typeof upcoming>): HeadlineReach => ({ likely: c.wording === "likely", mark: c.threshold, etaH: c.etaTs ? Math.max(1, Math.round((c.etaTs - now) / HOUR_MS)) : null, spanH: hLast.h, pct: Math.round(c.probability * 100) });
  if (above && upcoming) { headline = `Above ${nameOf[above.threshold]} now and ${reach(upcoming)}.`; headlineParts = { k: "above", mark: above.threshold, then: "stay", spanH: hLast.h, reach: reachParts(upcoming) }; }
  else if (above) {
    const stay = 1 - mixCdf(above.level, hLast.mix);
    // Falling over the last 3 h: say so, never "expected to stay there" (audit 28 Oct 2026: the model held the river high for a day after a peak
    // while it fell; "stay" was wrong in 71 of 71 checkable runs). A tidal gauge's fall is partly the tide, so it only gets "falling now".
    const fall = fallingOutlook({ rate3hM: me.rate3hM, level: L0, horizons: isTidalStation(station) ? [] : hsV, mpu });
    headline = fall ? `Above ${nameOf[above.threshold]} now and falling${fall === "keeps" ? "; expected to keep dropping" : ""}.` : stay >= LIKELY ? `Above ${nameOf[above.threshold]} now and expected to stay there for the next ${spanTxt}.` : `Above ${nameOf[above.threshold]} now but expected to ease below it within ${spanTxt}.`;
    headlineParts = { k: "above", mark: above.threshold, then: fall ? (fall === "keeps" ? "keeps" : "falling") : stay >= LIKELY ? "stay" : "ease", spanH: hLast.h };
  } else if (upcoming) { headline = cap(reach(upcoming)) + "."; headlineParts = { k: "reach", r: reachParts(upcoming) }; }
  else if (lowestName) {
    // A crossing that is "unlikely" by the persistence rule can still carry real probability (>= 20% at one horizon): hedge the wording.
    const lowP = crossings.find((c) => c.threshold === lowestName)?.probability ?? 0;
    headline = `${degraded || lowP >= POSSIBLE ? "Probably staying" : "Expected to stay"} below ${nameOf[lowestName]} for the next ${spanTxt}.`;
    headlineParts = { k: "below", mark: lowestName, hedge: !!(degraded || lowP >= POSSIBLE), spanH: hLast.h };
  }
  else { headline = `Expected to be about ${fmtL(hLast.level)} in ${spanTxt}.`; headlineParts = { k: "about", level: fmtL(hLast.level), spanH: hLast.h }; }

  // ---- basis
  const basis: string[] = [];
  const leaders = [...new Set(coef.terms.flatMap((t) => (t.k === "delta" ? t.g : [])))].filter((g) => g !== station);
  basis.push(leaders.length ? `Latest level at ${station} and recent change, plus upstream gauges: ${leaders.join(", ")}.` : `Latest level at ${station} and recent change. No gauge sits upstream of it (or none reports in step with it), so the catchment rain is its upstream signal.`);
  if (w) {
    const past = w.past24hMm;
    basis.push(`Forecast model estimate of catchment rain (Open-Meteo, area average over ${w.cells.det} grid cells above ${station})${past != null ? `: ${past.toFixed(0)} mm modelled for the last 24 hours` : ""}${w.next24hMm.det != null ? `, ${w.next24hMm.det.toFixed(0)} mm forecast for the next 24 hours` : ""}${w.scenarios ? ", with ECMWF ensemble spread" : ""}.`);
  }
  if (trialH.size) basis.push(`The ${[...trialH].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b).join(", ")} hour steps come from a newer level model that reads ${station}'s recent readings, the gauges upstream of it and the rain over its catchment (fitted on 11 months of hourly readings, the Ditwah floods included). Run for a month beside the earlier forecast, its levels missed by about a tenth less (6% at 1 hour to 15% at 24 hours) and it warned of slightly more floods in time.`);
  const v2hB = notTrial(v2h);
  if (v2hB.size) basis.push(`The ${[...v2hB].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b).join(", ")} hour steps use this gauge's own recent changes and the other gauges on the river (fitted to about 11 months of hourly readings, including the November 2025 Ditwah floods); where this was tested against 'level stays the same' it missed by less.`);
  const shownH = (set: Set<number>) => [...set].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b);
  const recB = notTrial(recApplied);
  if (recB.size && shownH(recB).length) basis.push(`The river is falling and little rain is forecast, so the ${shownH(recB).join(", ")} hour steps follow how ${station} has fallen after past high water (fitted on 11 months of readings, the Ditwah floods included); the level is only ever lowered, never raised.`);
  const satM = notTrial(new Set([...stormM].filter((h) => !stormG.has(h))));
  const gaugeM = notTrial(new Set([...stormM].filter((h) => stormG.has(h))));
  const groundUsed = gsteps?.groundUsed ?? [];
  if (gaugeM.size && shownH(gaugeM).length) {
    const inst = [...new Set(groundUsed.map((g) => g.institute).filter(Boolean))];
    basis.push(`The ${shownH(gaugeM).join(", ")} hour steps read the rain measured over ${station}'s catchment, using the rain gauges inside it first (${groundUsed.length} gauge${groundUsed.length === 1 ? "" : "s"}: HMIS – Irrigation Department (hmis.gov.lk)${inst.length ? `, ${inst.join(", ")}` : ""}) and the satellite (JAXA GSMaP, corrected for how it reads here) only for the hours and parts of the catchment with no gauge. Rain beside the gauge and rain on the channels upstream are timed separately (about ${STORM4.stations[station]?.lags.near ?? "?"} h from beside the gauge${STORM4.stations[station]?.lags.up ? `, about ${STORM4.stations[station].lags.up} h from upstream` : ""}).`);
  }
  if (satM.size && shownH(satM).length) basis.push(`The ${shownH(satM).join(", ")} hour steps read the rain the satellite measured over ${station}'s catchment (JAXA GSMaP, corrected for how it reads here), with rain beside the gauge and rain on the channels upstream timed separately (about ${STORM4.stations[station]?.lags.near ?? "?"} h from beside the gauge${STORM4.stations[station]?.lags.up ? `, about ${STORM4.stations[station].lags.up} h from upstream` : ""}). Tested storm by storm it was closer than the version that reads the weather model's rain.`);
  const stormB = notTrial(stormH);
  if (stormB.size) basis.push(`Heavy rain upstream is part of the ${[...stormB].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b).join(", ")} hour steps: rain that has fallen or is forecast over the catchment above ${station} raises the level, and the top of the range allows for the heavier forecast rain. Tested storm by storm (leaving each storm out, Ditwah included) it was closer than the river's own trend alone.`);
  const old = hsV.filter((x) => !v2h.has(x.h) && !trialH.has(x.h));
  if (old.length) {
    const skilled = old.filter((x) => !x.persistence).map((x) => `${x.h} h`);
    const m6 = coef.horizons["6"];
    if (m6?.mae != null && !m6.persistence) basis.push(`The ${old.map((x) => x.h).join(", ")} hour steps are from a rain model fitted to ${coef.trainDays} days of readings; out-of-sample 6-hour error about ${formatDelta(m6.mae, unit)} (a 'no change' guess: ${m6.maePersistence.toFixed(2)}).`);
    else basis.push(`The ${old.map((x) => x.h).join(", ")} hour steps are from a rain model fitted to ${coef.trainDays} days of readings; it beat a 'no change' guess out-of-sample only at ${skilled.join(", ") || "no horizon"}.`);
  }

  const out: Forecast = {
    station, unit, currentLevel: L0, asOfTs: anchor,
    method: "model", status: degraded ? "degraded" : "ok", direction, experimental: experimentalNow,
    basis,
    horizons: hsV.map((x) => ({ h: x.h, ts: anchor + x.h * HOUR_MS, level: x.level, low: x.low, high: x.high })),
    horizonLimitH: limitH,
    ...(gsteps?.wetCore ? { wetCore: gsteps.wetCore } : {}),
    ...(hsV !== hs ? { rawHorizons: hs.map((x) => ({ h: x.h, ts: anchor + x.h * HOUR_MS, level: x.level, low: x.low, high: x.high })) } : {}),
    crossings, rawCrossings, outlook, headline, headlineParts, notes,
    signals: signalsOf(trend, w?.past6hMm ?? null),
    rain: w ? { cells: w.cells.det, past6hMm: w.past6hMm, past24hMm: w.past24hMm, next24hMm: w.next24hMm } : null,
    rainRisk: w ? rainRiskOf({ det: w.next24hMm.det, p90: w.next24hMm.p90 }) : null,
    stormHorizons: [...stormH].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b),
    stormHorizonsMeasured: [...stormM].filter((h) => limitH == null || h <= limitH).sort((a, b) => a - b),
    ...(stormG.size ? { stormHorizonsGround: shownH(stormG), rainGauges: groundUsed } : {}),
  };
  RULES.set(out, { horizonLimitH: limitH, experimentalOn: experimentalNow, steps: ruleSteps });
  if (trialH.size) {
    LIVE_V3.set(out, liveHs);
    TRIAL_APPLIED.add(out);
  }
  return out;
}

// Linear interpolation consistent with lib/model/core.mjs interp (2h hold, 6h max gap).
function interpSeries(a: { ts: number; wl: number }[], t: number): number | null {
  let idx = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i].ts <= t) idx = i;
    else break;
  }
  if (idx < 0) return null;
  const p = a[idx];
  if (p.ts === t) return p.wl;
  const q = a[idx + 1];
  if (!q) return t - p.ts <= 2 * HOUR_MS ? p.wl : null;
  if (q.ts - p.ts > 6 * HOUR_MS) return null;
  return p.wl + ((q.wl - p.wl) * (t - p.ts)) / (q.ts - p.ts);
}


/** One horizon of the gauge-only model: the predicted CHANGE and the signed 10% / 90% residuals (native units). */
type GaugeStep = {
  h: number;
  delta: number;
  q10: number;
  q90: number;
  skilled: boolean;
  missing: string[];
  /** True when the pooled storm rain correction is in `delta` and the range is the storm range (q10 / q90 already final, no widening). */
  storm: boolean;
  /** The storm correction came from the measured-rain model (v4). */
  measured?: boolean;
  /** The rain it read came from live rain gauges in the catchment (lib/model/gaugeRain.mjs), not (only) the satellite. */
  ground?: boolean;
};
type GaugeSteps = GaugeStep[] & { groundUsed?: { name: string; institute: string }[]; wetCore?: NonNullable<Forecast["wetCore"]> };

/** Hourly catchment rain: the deterministic series (past analysis + forecast) and the heavier ensemble scenario (p90), keyed by hour-end ms. */
type StormRain = { det: RainSeries; p90: RainSeries | null };

/**
 * Forecast steps for 1/3/6 h (lib/model/gauge-model.json) and 12/24 h (lib/model/storm-model.json bases) from the gauge's own
 * recent changes, the other gauges on the river and (tidal gauges) a tide term. Horizons without a clear out-of-sample win over
 * "level stays put" come back with delta 0 and the empirical range of the change. On storm hours (rain over the last 24 h or
 * forecast for the next 24 h >= STORM.gate mm) the pooled rain correction is added for the gauge/horizons that earned it in
 * the leave-one-storm-out backtest; the upper end of the range is then at least the answer under the heavier (p90) rain.
 * Returns null when the gauge has no entry in the model files. When the gauge's own history is too short for the features
 * the range comes from the middle volatility bin and `missing` names it.
 */
function gaugeSteps(snapshot: BasinStation[], station: string, anchor: number, now: number, rain: StormRain | null = null, measuredHeavy = false, v4in: V4In | null = null): GaugeSteps | null {
  const gm = GAUGE_MODEL.stations[station];
  const sm = STORM.stations[station];
  if (!gm) return null;
  const upAll = [...new Set([...gm.up, ...(sm?.up ?? [])])];
  const series = new Map<string, { ts: number; wl: number }[]>();
  for (const g of [station, ...upAll]) {
    const s = snapshot.find((x) => x.station === g);
    if (!s || !s.latest || isStale(s.latest, now)) continue;
    series.set(g, s.trend24h.filter((r) => r.water_level != null).map((r) => ({ ts: r.ts, wl: r.water_level as number })));
  }
  const ctx = { level: (g: string, t: number) => { const a = series.get(g); return a ? interpSeries(a, t) : null; } };
  // rain as r(k): mm in the hour ending k hours after the hour the forecast starts from (k <= 0 fell already)
  const origin = Math.floor(anchor / HOUR_MS) * HOUR_MS;
  const rAt = (R: RainSeries) => (k: number) => R[origin + k * HOUR_MS];
  const tot = rain ? rainTotals(rAt(rain.det)) : null;
  const heaviest = tot ? Math.max(tot.past24 ?? 0, tot.next24 ?? 0) : 0;
  // Storm hours: forecast or catchment-analysis rain reaches the gate, OR the gauges themselves measured heavy rain
  // (lib/measuredRain.ts). The correction still reads the catchment rain series, so it needs that series (rain != null).
  // v4: measured rain for the past. GAUGE FIRST (owner decision 2 Nov 2026, lib/model/gaugeRain.mjs): where a live HMIS rain gauge inside the
  // catchment zone has the hour, the gauge mean is the rain; the satellite (hour ending at the forecast time, file fresh) only fills what no gauge has.
  const m4 = STORM4.stations[station];
  let gr: GroundRainSeries | null = null;
  if (v4in && m4 && v4in.gauges.length) {
    const sat = v4in.sat;
    const shape = (arr: (number | null)[] | null | undefined) =>
      arr && sat
        ? (k: number): number | null => {
            const i = 95 - Math.round(((sat.hourlyEnd ?? NaN) - (origin + k * HOUR_MS)) / HOUR_MS);
            const v = i >= 0 && i < arr.length ? arr[i] : null;
            return typeof v === "number" && Number.isFinite(v) ? v : null;
          }
        : undefined;
    gr = groundRainSeries({
      gauges: v4in.gauges, origin, zones: zonesFrom(catchmentsJson, subcatchmentsJson, station),
      sat: sat ? { full: shape(sat.hourly), near: shape(sat.hourlyNear), up: shape(sat.hourlyUp) } : null,
    });
  }
  // v3 gate also fires when the gauges' own past-24 h catchment total reaches the gate (it still needs `rain` for its features)
  // the gauges may only switch a storm model ON (the satellite / weather path would not) with >= 2 gauges at >= 20 mm (lib/model/gaugeRain.mjs switchOnAllowed)
  const guardOk = !!gr && switchOnAllowed(gr.used);
  const groundGate = guardOk && !!rain && gr!.past24Full != null && gr!.past24Full >= STORM.gate;
  const stormOn = !!sm && (heaviest >= STORM.gate || (measuredHeavy && !!rain) || groundGate);
  const r4 = v4in && m4
    ? v4Rain(v4in.sat, m4.bias.k, STORM4.clipMmPerHour, origin, { full: v4in.w.rain, near: v4in.w.nearRain, up: v4in.w.upRain, fullHeavy: v4in.w.scenarios?.p90 ?? null }, gr)
    : null;
  let stormOn4 = !!r4 && isStormHour4(r4.rFull, STORM4.gate, STORM4.burstMm3h);
  if (stormOn4 && gr && !guardOk) {
    // gauge-first says storm; without the guard it only stands if the satellite-only rain says so too
    const r4s = v4in && m4 ? v4Rain(v4in.sat, m4.bias.k, STORM4.clipMmPerHour, origin, { full: v4in.w.rain, near: v4in.w.nearRain, up: v4in.w.upRain, fullHeavy: v4in.w.scenarios?.p90 ?? null }) : null;
    stormOn4 = !!r4s && isStormHour4(r4s.rFull, STORM4.gate, STORM4.burstMm3h);
  }
  const out: GaugeStep[] = [];
  const keys = new Set([...Object.keys(gm.horizons), ...Object.keys(sm?.horizons ?? {}).filter((k) => sm?.horizons[k].base)]);
  for (const key of keys) {
    const h = +key;
    const own = gm.horizons[key];
    const hm = own ?? sm.horizons[key].base!;
    const up = own ? gm.up : sm.up;
    const f = gaugeFeatures(station, up, hm.tide, ctx, anchor, h);
    const skilled = hm.skilled && !!f;
    const band = bandFor(hm, f ? f.vol : hm.edges[0] ?? 0);
    const base = skilled && f ? predictGauge(hm, f.x) : 0;
    const step: GaugeStep = { h, delta: base, q10: band.q10, q90: band.q90, skilled, missing: f ? f.missing : [station], storm: false };
    const sh = sm?.horizons[key];
    const pooled = STORM.pooled[key];
    const sh4 = m4?.horizons[key];
    const pooled4 = STORM4.pooled[key];
    if (stormOn4 && r4 && sh4?.use && pooled4 && f) {
      const x = stormFeatures4(r4.rFull, r4.rNear, r4.rUp, h, m4.lags);
      if (x) {
        const cap = STORM_MAX_CORR * m4.scale;
        const corrOf = (xs: number[]) => Math.max(-cap, Math.min(cap, m4.scale * (pooled4.b0 + pooled4.w.reduce((a, w, j) => a + w * xs[j], 0))));
        const corr = corrOf(x);
        const xH = r4.rFullHeavy ? stormFeatures4(r4.rFullHeavy, r4.rNear, r4.rUp, h, m4.lags) : null;
        const corrH = xH ? Math.max(corr, corrOf(xH)) : corr;
        const bin = tier4Bin(r4.rFull);
        const bf = STORM4.bandFactor[key] ?? 1;
        const q10 = sh4.band ? sh4.band.q10[bin] : m4.scale * pooled4.q10[bin] * bf;
        const q90 = sh4.band ? sh4.band.q90[bin] : m4.scale * pooled4.q90[bin] * bf;
        step.delta = base + corr;
        step.q10 = Math.min(q10, 0);
        step.q90 = Math.max(q90, 0, corrH - corr);
        step.storm = true;
        step.measured = true;
        if (gr) step.ground = true;
        out.push(step);
        continue;
      }
    }
    if (stormOn && sh?.use && pooled && rain && f) {
      const x = stormFeatures(rAt(rain.det), h, sm.win);
      if (x) {
        const cap = STORM_MAX_CORR * sm.scale;
        const corrOf = (xs: number[]) => Math.max(-cap, Math.min(cap, sm.scale * (pooled.b0 + pooled.w.reduce((a, w, j) => a + w * xs[j], 0))));
        const corr = corrOf(x);
        const xH = rain.p90 ? stormFeatures(rAt(rain.p90), h, sm.win) : null;
        const corrH = xH ? Math.max(corr, corrOf(xH)) : corr;
        const bin = heaviest >= 100 ? 1 : 0;
        // the gauge's own held-out storm residuals (native units); the pooled scale-free ones only if the gauge had too few
        const bf = STORM.bandFactor[key] ?? 1;
        const q10 = sh.band ? sh.band.q10[bin] : sm.scale * pooled.q10[bin] * bf;
        const q90 = sh.band ? sh.band.q90[bin] : sm.scale * pooled.q90[bin] * bf;
        step.delta = base + corr;
        step.q10 = Math.min(q10, 0);
        step.q90 = Math.max(q90, 0, corrH - corr); // never below the answer under the heavier rain scenario
        step.storm = true;
        if (groundGate && heaviest < STORM.gate) step.ground = true; // the gauges switched it on; the weather model alone would not have
      }
    }
    out.push(step);
  }
  const sorted = out.sort((a, b) => a.h - b.h) as GaugeSteps;
  if (gr && sorted.some((x) => x.ground)) sorted.groundUsed = gr.used.map((u) => ({ name: u.name, institute: u.institute }));
  // hidden shadow `wet-core` (lib/model/wetCore.mjs): the wettest part of the catchment is raining now and the gauge's storm model is skilled -> the rise it implies
  if (gr && m4) {
    const core = wetCore(gr.used);
    const rise = wetCoreRise(core, wetCoreScale(m4));
    const own = series.get(station)?.filter((r) => r.ts <= anchor && r.ts >= anchor - 24 * HOUR_MS).map((r) => r.wl) ?? [];
    if (rise > 0 && own.length >= 6 && core.core24 != null && core.mean24 != null) {
      sorted.wetCore = { rise, base0: Math.min(...own), core24: core.core24, mean24: core.mean24, recent3: core.recent3, k: core.k, n: core.n };
    }
  }
  return sorted;
}

// ===========================================================================
// Trend-only method (the original one-hour forecast). Used for stations without a
// fitted model and for the raw trend/rain signals shown beside every forecast.
// ===========================================================================

export type TrendResult = {
  currentLevel: number | null;
  predictedLevel: number | null;
  predictedDelta: number | null;
  direction: "rising" | "falling" | "steady" | "unknown";
  confidence: "high" | "medium" | "low" | "none";
  localRatePerH: number | null;
  upstreamRatePerH: number | null;
  upstreamLeader: { station: string; ratePerH: number } | null;
  upstreamCount: number;
  rainAtStation6h: number | null;
  rainUpstream6h: number | null;
  rainContributors: string[];
  notes: string[];
};

// Great-circle distance in km between two lat/lon points.
function haversineKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Smoothly decaying proximity weight by distance.
// 0 km → 1.0, 10 km → 0.5, 30 km → 0.25, 100 km → ~0.09.
function proximityWeight(distKm: number): number {
  return 10 / (10 + Math.max(0, distKm));
}

// Rates here are blended and converted to METRES per hour so that upstream
// gauges reporting in a different unit (Norwood is metres on a feet river) are
// comparable, and so the heuristics below mean the same on every gauge.
// Thresholds were calibrated by eye on feet gauges; the metre values keep that
// intent (0.02 ft/h ~ 0.006 m/h, 0.05 ft/h ~ 0.015 m/h, 0.1 ft/h ~ 0.03 m/h,
// 0.5 ft ~ 0.15 m).
const CONFIDENT_M_PER_H = 0.015;
const LEADER_NOTE_M_PER_H = 0.03;
const MIN_CLAMP_M = 0.15;

// Blend of the 3h least-squares slope (smooth) and the ~2h reading-to-reading
// momentum (catches post-peak descents and sudden rises a regression smooths
// away). Both windows are anchored to the gauge's own latest reading, and a
// gauge that hasn't reported for >3h yields null instead of a stale trend.
function blendedRateM(s: BasinStation): number | null {
  if (!s.latest || isStale(s.latest)) return null;
  const anchor = s.latest.ts;
  const slope = rate(s.trend24h, { hours: 3.25, anchor, method: "slope" });
  const momentum = rate(s.trend24h, { hours: 2.5, anchor });
  const blended =
    slope != null && momentum != null ? momentum * 0.6 + slope * 0.4 : (momentum ?? slope);
  return blended == null ? null : blended * s.metresPerUnit;
}

// 1-hour ahead prediction: local persistence + weighted upstream momentum,
// modulated by recent rainfall.
//
// Trend math:
//   localRate gets 70% weight when upstream exists, 100% otherwise.
//   upstream gets 30% weight, averaged across upstream stations,
//   nearer-upstream weighted higher via 1/(1+rank).
//
// Rain modulation:
//   - rainAtStation6h: rain in the gauge's own catchment in the last 6h.
//     Reinforces a near-term rise (small magnitude boost).
//   - rainUpstream6h: rain at upstream stations, weighted by the same
//     proximity weights. Already showing up in upstream water-level
//     trends, but reinforces confidence that the current trend has
//     fuel behind it.
//   - When the predicted direction is rising AND rain agrees, magnitude
//     gets up to +30%. When rising but no rain anywhere, magnitude
//     gets ×0.8 (rise will plateau soon).
function trendForecast(
  basin: string,
  snapshot: BasinStation[],
  selectedStation: string,
  /** Area-average catchment rain over the last 6 h (mm), used when no upstream gauge reports rain. */
  catchRain6h: number | null = null,
): TrendResult {
  // Gauges from HMIS or RiverNet (source "hmis" / "rivernet") have no fitted travel time: they are never an upstream signal for another gauge.
  const ordered = orderStations(basin, snapshot.filter((s) => s.station === selectedStation || (!isRn(snapshot, selectedStation) && s.source !== "hmis" && s.source !== "rivernet")));
  const myIdx = ordered.findIndex((s) => s.station === selectedStation);
  if (myIdx < 0) {
    return emptyForecast(["Selected station not in basin snapshot."]);
  }
  const me = ordered[myIdx];
  const upstream = ordered.slice(0, myIdx);
  const mpu = me.metresPerUnit;

  if (!me.latest) return emptyForecast(["This gauge is not reporting."]);
  if (isStale(me.latest)) {
    const h = Math.round((ageMinutes(me.latest) ?? 0) / 60);
    return emptyForecast([`Latest reading is ${h}h old, too stale to forecast.`]);
  }
  const anchor = me.latest.ts;

  // all rates below are metres/hour until the final conversion back to me's unit
  const localRateM = blendedRateM(me);
  const currentLevel = me.latest.water_level;

  // rain at THIS station over the 6h to its latest reading (often null at downstream/urban gauges)
  const rainAtStation6h = rainTotal(me.trend24h, 6, anchor);

  // upstream rate + upstream rain, weighted by straight-line distance to
  // the selected station (closer upstream gauges count for more).
  type UpSignal = {
    station: string;
    rateM: number | null;
    rain: number | null;
    weight: number;
    distKm: number;
  };
  const upSignals: UpSignal[] = upstream.map((s) => {
    const distKm = haversineKm(me, s);
    return {
      station: s.station,
      rateM: blendedRateM(s),
      rain: s.latest && !isStale(s.latest) ? rainTotal(s.trend24h, 6, s.latest.ts) : null,
      weight: proximityWeight(distKm),
      distKm,
    };
  });

  const upRateSignals = upSignals.filter(
    (s): s is UpSignal & { rateM: number } => s.rateM != null,
  );
  const upRateWeightSum = upRateSignals.reduce((a, b) => a + b.weight, 0);
  const upstreamRateM =
    upRateWeightSum > 0
      ? upRateSignals.reduce((a, b) => a + b.rateM * b.weight, 0) / upRateWeightSum
      : null;
  const leaderRaw =
    upRateSignals.length > 0
      ? upRateSignals.reduce((a, b) => (Math.abs(a.rateM) > Math.abs(b.rateM) ? a : b))
      : null;
  const upstreamLeader: { station: string; ratePerH: number } | null = leaderRaw
    ? { station: leaderRaw.station, ratePerH: leaderRaw.rateM / mpu }
    : null;

  const upRainSignals = upSignals.filter(
    (s): s is UpSignal & { rain: number } => s.rain != null,
  );
  const upRainWeightSum = upRainSignals.reduce((a, b) => a + b.weight, 0);
  const rainUpstream6h =
    upRainWeightSum > 0
      ? upRainSignals.reduce((a, b) => a + b.rain * b.weight, 0) / upRainWeightSum
      : catchRain6h;
  const rainContributors = upRainSignals
    .filter((s) => s.rain > 1)
    .map((s) => `${s.station} ${s.rain.toFixed(1)}mm`);

  if (localRateM == null && upstreamRateM == null) {
    return emptyForecast(["Not enough recent readings to predict."]);
  }

  const localWeight = upstreamRateM != null ? 0.7 : 1;
  const upWeight = upstreamRateM != null ? 0.3 : 0;
  const baseDeltaM =
    (localRateM ?? upstreamRateM ?? 0) * localWeight +
    (upstreamRateM ?? 0) * upWeight;

  const notes: string[] = [];
  // Rain modulation. Unknown rain (null everywhere) contributes nothing and is
  // never treated as "dry": isDry needs at least one real zero-ish reading.
  const rainTotalMm = (rainAtStation6h ?? 0) + (rainUpstream6h ?? 0);
  // 0 mm => 1.0, 30 mm => 1.15, 80 mm => 1.3 (cap)
  const rainBoost = Math.min(0.3, rainTotalMm / 200);
  const rainKnown = rainAtStation6h != null || rainUpstream6h != null;
  // dry-and-rising means the rise will plateau soon → dampen
  const isRising = baseDeltaM > STEADY_M_PER_H;
  const isDry = rainKnown && (rainAtStation6h ?? 0) < 1 && (rainUpstream6h ?? 0) < 1;

  let magnitudeFactor = 1;
  if (isRising) {
    if (rainTotalMm > 1) magnitudeFactor = 1 + rainBoost;
    else if (isDry) magnitudeFactor = 0.8;
  }
  // Safety clamp: regression noise + tiny time windows can yield absurd
  // rates. Cap |delta| to the greater of 0.15 m or 30% of the current level
  // (so dam levels in the 100s aren't forced into a tiny window, but a 0.05
  // reading can't be predicted to jump by 50).
  const rawDeltaM = baseDeltaM * magnitudeFactor;
  const capM = currentLevel != null
    ? Math.max(MIN_CLAMP_M, Math.abs(currentLevel * mpu) * 0.3)
    : 0.3;
  const clampedM = Math.max(-capM, Math.min(capM, rawDeltaM));
  const predictedDelta = clampedM / mpu;
  if (clampedM !== rawDeltaM) {
    notes.push(
      `Trend slope (${(rawDeltaM / mpu).toFixed(2)}/h) was clamped to ±${(capM / mpu).toFixed(2)} as a sanity bound.`,
    );
  }
  const predictedLevel =
    currentLevel != null ? currentLevel + predictedDelta : null;

  const direction: TrendResult["direction"] =
    clampedM > STEADY_M_PER_H
      ? "rising"
      : clampedM < -STEADY_M_PER_H
        ? "falling"
        : "steady";

  // confidence
  let confidence: TrendResult["confidence"];
  if (localRateM == null) {
    confidence = "low";
    notes.push("No recent local readings — relying on upstream only.");
  } else if (upstreamRateM == null) {
    confidence = upstream.length === 0 ? "medium" : "low";
    if (upstream.length === 0)
      notes.push("Topmost gauge on its river: no gauge upstream, so only its own trend (plus catchment rain) is available.");
    else notes.push("Upstream readings missing; using local trend only.");
  } else {
    const sameDir = Math.sign(localRateM) === Math.sign(upstreamRateM);
    const magnitude = Math.max(Math.abs(localRateM), Math.abs(upstreamRateM));
    if (sameDir && magnitude >= CONFIDENT_M_PER_H) confidence = "high";
    else if (sameDir) confidence = "medium";
    else {
      confidence = "low";
      notes.push("Upstream and local trends disagree — direction is uncertain.");
    }
  }

  // rain-based confidence/note overlays
  if (direction === "rising") {
    if (rainTotalMm > 30) {
      if (confidence === "medium") confidence = "high";
      notes.push(
        `Recent rain (${rainTotalMm.toFixed(0)}mm/6h) reinforces the rising trend.`,
      );
    } else if (isDry) {
      if (confidence === "high") confidence = "medium";
      notes.push("No recent rain at the gauge or upstream, so the rise may level off soon.");
    }
  } else if (direction === "falling" && rainTotalMm > 30) {
    if (confidence === "high") confidence = "medium";
    notes.push(
      `Recent rain (${rainTotalMm.toFixed(0)}mm/6h) may slow the decline.`,
    );
  }
  if (!rainKnown) notes.push("No rain data reported nearby; rain effects not factored in.");

  if (leaderRaw && Math.abs(leaderRaw.rateM) >= LEADER_NOTE_M_PER_H) {
    // unit and window named, no doubled sign ("falling at -0.11/h" was a bare number)
    const lr = leaderRaw.rateM / mpu;
    notes.push(
      `${leaderRaw.station} ${lr > 0 ? "rising" : "falling"} about ${formatDelta(Math.abs(lr), me.unit)} an hour.`,
    );
  }

  return {
    currentLevel,
    predictedLevel,
    predictedDelta,
    direction,
    confidence,
    localRatePerH: localRateM == null ? null : localRateM / mpu,
    upstreamRatePerH: upstreamRateM == null ? null : upstreamRateM / mpu,
    upstreamLeader,
    upstreamCount: upstream.length,
    rainAtStation6h,
    rainUpstream6h,
    rainContributors,
    notes,
  };
}

function emptyForecast(notes: string[]): TrendResult {
  return {
    currentLevel: null,
    predictedLevel: null,
    predictedDelta: null,
    direction: "unknown",
    confidence: "none",
    localRatePerH: null,
    upstreamRatePerH: null,
    upstreamLeader: null,
    upstreamCount: 0,
    rainAtStation6h: null,
    rainUpstream6h: null,
    rainContributors: [],
    notes,
  };
}
