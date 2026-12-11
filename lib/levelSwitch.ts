// The level model lvl-lin-d4 as the LIVE forecast on the big-river gauges (owner decision 11 Dec 2026, DOCS.md "Level-model hidden trial",
// "Switched 11 Dec 2026"). Server only: it reads the 818 kB model and D1, and is imported lazily by lib/forecast.ts loadForecast.
//
// What it does, per gauge run: the SAME inputs the nightly hidden-trial runner (scripts/level-trial-run.mjs) used, built the same way:
//   - the rain record: lib/levelTrial/record.mjs inputsOf on the weather answer this forecast already fetched (lib/levelTrial/routeInputs.mjs inputsField),
//     passed as its encoded blob, exactly what the hourly route logs and the nightly job decodes;
//   - the readings: D1 `observations` (the hourly store job's copy of each snapshot's trend24h) for the gauge and its partners over 120 h, merged with
//     this snapshot's own trend24h (raw, before lib/readingQc.mjs: the rebuild applies the glitch filter itself, as at night);
//   - lib/levelTrial/rebuild.mjs rebuild() UNCHANGED -> predict(); verdict ok or degraded = the model's levels, anything else = today's forecast.
// lib/forecast.ts then replaces each horizon with one two-piece normal from the model's 10-90% range (the scored rule, sys-trial-fastlive) and works
// out the chances, wording and headline from it as for any other horizon.
//
// Any failure (switch off, no weather, no D1, slow D1, rebuild skipped, model refused, missing horizon) = today's forecast, unchanged, with the reason in
// `engineFallback`. Nothing here throws to the caller.
import { unstable_cache } from "next/cache";
import { d1Configured, d1Query } from "./d1";
import { isShortForecastGauge } from "./forecastRules.mjs";
import { inputsField } from "./levelTrial/routeInputs.mjs";
import { rebuild } from "./levelTrial/rebuild.mjs";
import { prepare } from "./levelTrial/predict.mjs";
import modelJson from "./model/lvl-lin-d4.json";
import { UNIT_BY_STATION } from "./units";
import { rawWeatherOf, type BasinWeather, type Fetched } from "./weather";
import type { BasinStation } from "./arcgis";


/** KILL SWITCH: false = every gauge on today's forecast, exactly as before 11 Dec 2026 (the hidden trial keeps running at night either way). */
export const LEVEL_SWITCH_ON = true;
/** Gauges of the model that keep today's forecast: Peradeniya (daily rise and fall the model cannot see: -8 / -12.5 points at 3 / 6 h) and Thalgahagoda (both worse than "no change"). */
export const KEEP_LIVE = ["Peradeniya", "Thalgahagoda"];

export type Engine = "lvl-lin-d4" | "lvl-lin-d4-deg" | "live";
export type TrialHz = [number, number, number, number][];
/** What loadForecast hands makeForecast: the model's horizons ([h, level, low, high], gauge's own unit), or why not. */
export type TrialOutcome = { engine: "lvl-lin-d4" | "lvl-lin-d4-deg"; hz: TrialHz } | { engine: "live"; fallback: string };

const MODEL = modelJson as unknown as { g: Record<string, { unit: "m" | "ft"; ups: { u: string; unit: "m" | "ft" }[] }> };
// freeze + lookup tables once per server instance; a model this runtime cannot read switches the whole thing off (fallback "model")
let MODEL_OK = true;
try {
  prepare(MODEL);
} catch {
  MODEL_OK = false;
}

/** The model's gauges that take the switch: all of lib/model/lvl-lin-d4.json except the fast tributaries (lib/forecastRules.mjs) and KEEP_LIVE. */
export const SWITCH_GAUGES: string[] = Object.keys(MODEL.g).filter((g) => !isShortForecastGauge(g) && !KEEP_LIVE.includes(g)).sort();
const SWITCH = new Set(SWITCH_GAUGES);
export const isSwitchGauge = (station: string) => LEVEL_SWITCH_ON && SWITCH.has(station);

const HOUR = 3_600_000;
/** Readings history per run: the same window as the nightly runner (OBS_BACK_H in scripts/level-trial-run.mjs). */
export const OBS_BACK_H = 120;
/** The D1 read is never allowed to hold up a page: past this, today's forecast is shown (the read keeps filling the cache). */
export const D1_BUDGET_MS = 1500;

type Row = { ts: number; level: number };

/** One D1 read per river and hour: the stored readings of the river's switch gauges and their partners. Cached 5 min. */
const basinObs = unstable_cache(
  async (stationsCsv: string, lo: number, hi: number): Promise<Record<string, Row[]>> => {
    const stations = stationsCsv.split("|");
    const rows = await d1Query(
      `SELECT station, ts, level FROM observations WHERE station IN (${stations.map(() => "?").join(", ")}) AND ts BETWEEN ? AND ? ORDER BY ts`,
      [...stations, lo, hi],
    );
    const out: Record<string, Row[]> = {};
    for (const r of rows) {
      const st = String(r.station);
      const ts = Number(r.ts);
      const level = r.level == null ? null : Number(r.level);
      if (!Number.isFinite(ts) || level == null || !Number.isFinite(level)) continue;
      (out[st] ??= []).push({ ts, level });
    }
    return out;
  },
  ["level-switch-obs-v1"],
  { revalidate: 300 },
);

const TIMEOUT = Symbol("timeout");
async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<typeof TIMEOUT>((r) => (timer = setTimeout(() => r(TIMEOUT), ms)));
  try {
    return await Promise.race([p, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stored readings merged with the snapshot's own (raw) readings: the snapshot wins on a shared timestamp (they are the same ArcGIS reading). Pure. */
export function mergeRows(stored: Row[] | undefined, snap: { ts: number; water_level: number | null }[] | undefined): Row[] {
  const by = new Map<number, number>();
  for (const r of stored ?? []) by.set(r.ts, r.level);
  for (const r of snap ?? []) if (r.water_level != null && Number.isFinite(r.water_level)) by.set(r.ts, r.water_level);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([ts, level]) => ({ ts, level }));
}

/** The horizons the model gave, when they cover every horizon `want` (the live forecast's); else null. Pure. */
export function coveringHz(hz: unknown, want: number[]): TrialHz | null {
  if (!Array.isArray(hz)) return null;
  const ok = hz.filter((p): p is [number, number, number, number] => Array.isArray(p) && p.length >= 4 && p.every((v) => typeof v === "number" && Number.isFinite(v)));
  return want.every((h) => ok.some((p) => p[0] === h)) ? ok.map((p) => [p[0], p[1], p[2], p[3]]) : null;
}

/**
 * The model's forecast for one gauge run, or the reason it is not used. `weather` = what loadForecast fetched for the gauge (the same answer the
 * hourly route logs as the trial's inputs). `t` = the gauge's newest reading (the forecast's anchor). Never throws.
 */
export async function levelSwitchFor(a: {
  snapshot: BasinStation[];
  station: string;
  weather: Fetched<BasinWeather> | null | undefined;
  nowMs?: number;
}): Promise<TrialOutcome | null> {
  const { snapshot, station, weather } = a;
  if (!isSwitchGauge(station)) return null;
  const fb = (fallback: string): TrialOutcome => ({ engine: "live", fallback });
  try {
    if (!MODEL_OK) return fb("model");
    const me = snapshot.find((s) => s.station === station);
    const t = me?.latest?.ts;
    if (!me || t == null || me.latest?.water_level == null) return fb("no_reading");
    const nowMs = a.nowMs ?? Date.now();
    const inp = inputsField({ tw: weather, raw: weather && weather.ok ? rawWeatherOf(weather.data) : null, nowMs, startMs: nowMs });
    if (!inp || "skip" in inp) return fb(`inputs:${inp?.skip ?? "error"}`);
    if (!d1Configured()) return fb("no_d1");

    // one read per river: every switch gauge of this snapshot and their partners, 120 h back from the river's newest reading (hour-rounded key)
    const gm = MODEL.g[station];
    const need = new Set<string>();
    for (const s of snapshot) if (SWITCH.has(s.station)) { need.add(s.station); for (const p of MODEL.g[s.station].ups) need.add(p.u); }
    const newest = Math.max(...snapshot.map((s) => s.latest?.ts ?? 0));
    const hi = Math.ceil(newest / HOUR) * HOUR;
    const lo = hi - (OBS_BACK_H + 1) * HOUR;
    let stored: Record<string, Row[]>;
    try {
      const got = await within(basinObs([...need].sort().join("|"), lo, hi), D1_BUDGET_MS);
      if (got === TIMEOUT) return fb("d1_timeout");
      stored = got;
    } catch {
      return fb("d1_error");
    }
    const rows: Record<string, Row[]> = {};
    for (const name of [station, ...gm.ups.map((p) => p.u)]) {
      const snap = snapshot.find((s) => s.station === name)?.trend24h;
      rows[name] = mergeRows(stored[name], snap).filter((r) => r.ts >= t - OBS_BACK_H * HOUR);
    }
    const r = rebuild(MODEL, { gauge: station, t, record: inp.blob, rows, unitTable: UNIT_BY_STATION });
    if (r.verdict === "skipped" || r.verdict === "refused") return fb(`${r.verdict}:${r.reason ?? "unknown"}`);
    const hz = coveringHz(r.result?.hz, [1, 3, 6, 12, 24]);
    if (!hz) return fb("horizons_incomplete");
    return { engine: r.verdict === "ok" ? "lvl-lin-d4" : "lvl-lin-d4-deg", hz };
  } catch {
    return fb("error");
  }
}
