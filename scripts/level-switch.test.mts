// @ts-nocheck (node strip-types test)
// Tests of the level switch (lib/levelSwitch.ts + lib/forecast.ts, owner decision 11 Dec 2026): the level model lvl-lin-d4 as the live forecast on the big-river gauges.
//   node --experimental-strip-types --no-warnings scripts/level-switch.test.mts
// No network, no D1, no secrets: Open-Meteo and D1 are faked. The BEFORE proofs load lib/forecast.ts as it was at the commit before the switch
// (SWITCH_PROOF_BASE, default c2492d59) with `git show`; a checkout without that commit (a shallow clone) skips them and says so.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = realpathSync(mkdtempSync(path.join(tmpdir(), "slwl-switch-")));
process.on("exit", () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });

let n = 0, skipped = 0;
const failures: string[] = [];
const ok = async (name: string, fn: () => unknown) => {
  try { await fn(); n++; } catch (e) {
    failures.push(name);
    console.error("FAIL " + name + "\n  " + String((e as Error).message).split("\n").slice(0, 10).join("\n  "));
    process.exitCode = 1;
  }
};
const BASE = process.env.SWITCH_PROOF_BASE ?? "c2492d59";
let PROOF = true;
try { execFileSync("git", ["cat-file", "-e", `${BASE}^{commit}`], { cwd: ROOT, stdio: "ignore" }); } catch { PROOF = false; }
const proof = async (name: string, fn: () => unknown) => { if (PROOF) return ok(name, fn); skipped++; };

// ---------------------------------------------------------------- loader: .ts / extensionless / @/ / json; fakes for Next, D1 and the BEFORE copy of lib/forecast.ts
const OLD_FC_PATH = path.join(TMP, "old-forecast.ts");
writeFileSync(OLD_FC_PATH, PROOF ? execFileSync("git", ["show", `${BASE}:lib/forecast.ts`], { cwd: ROOT, maxBuffer: 64 << 20 }) : readFileSync(path.join(ROOT, "lib/forecast.ts")));
// kill-switch copy: the same module with LEVEL_SWITCH_ON = false
const OFF_PATH = path.join(TMP, "levelSwitch-off.ts");
const swSrc = readFileSync(path.join(ROOT, "lib/levelSwitch.ts"), "utf8");
assert.equal((swSrc.match(/export const LEVEL_SWITCH_ON = true;/g) ?? []).length, 1, "one kill switch, on");
writeFileSync(OFF_PATH, swSrc.replace("export const LEVEL_SWITCH_ON = true;", "export const LEVEL_SWITCH_ON = false;"));
const ORIG: Record<string, string> = { [OLD_FC_PATH]: path.join(ROOT, "lib/forecast.ts"), [OFF_PATH]: path.join(ROOT, "lib/levelSwitch.ts") };

const FAKE: Record<string, string> = {
  "lib/d1.ts": `export const d1Configured = () => !!globalThis.__D1?.on;
    export async function d1Query(sql, params) { const d = globalThis.__D1; d.calls.push({ sql, params }); return d.query(sql, params); }
    export class D1NotConfigured extends Error {} export class D1Transient extends Error {} export const isD1ReadBlip = () => false;`,
  "lib/gsmap.ts": `export const getGsmap = async () => null;`,
  "lib/groundRainLive.ts": `export const getGroundGauges = async () => [];`,
};
const BARE: Record<string, string> = {
  react: `export const cache = (f) => f;`,
  "next/server": `export const connection = async () => {}; export const after = () => {};`,
  "next/cache": `export const unstable_cache = (f) => f;`,
};
const dataUrl = (src: string) => "data:text/javascript," + encodeURIComponent(src);
const EXTS = [".ts", ".mjs", ".tsx", ".js"];
registerHooks({
  resolve(spec, ctx, next) {
    if (BARE[spec]) return { url: dataUrl(BARE[spec]), shortCircuit: true };
    const parentPath = ctx.parentURL?.startsWith("file:") ? fileURLToPath(ctx.parentURL) : null;
    let target: string | null = null;
    if (spec.startsWith("@/")) target = path.join(ROOT, spec.slice(2));
    else if ((spec.startsWith("./") || spec.startsWith("../")) && parentPath) target = path.resolve(path.dirname(ORIG[parentPath] ?? parentPath), spec);
    if (!target) return next(spec, ctx);
    if (!path.extname(target) || !existsSync(target)) for (const e of EXTS) if (existsSync(target + e)) { target += e; break; }
    const rel = path.relative(ROOT, target);
    if (FAKE[rel]) return { url: dataUrl(FAKE[rel]), shortCircuit: true };
    return next(pathToFileURL(target).href, ctx);
  },
  load(url, ctx, next) {
    if (url.endsWith(".json") && url.startsWith("file:")) return { format: "module", shortCircuit: true, source: "export default " + readFileSync(fileURLToPath(url), "utf8") };
    return next(url, ctx);
  },
});
const imp = (p: string) => import(pathToFileURL(p).href);
const FC = await imp(path.join(ROOT, "lib/forecast.ts"));
const OLD_FC = await imp(OLD_FC_PATH);
const SW = await imp(path.join(ROOT, "lib/levelSwitch.ts"));
const SW_OFF = await imp(OFF_PATH);
const WEATHER = await imp(path.join(ROOT, "lib/weather.ts"));
const { mixCdf } = await imp(path.join(ROOT, "lib/model/core.mjs"));
const R = await imp(path.join(ROOT, "lib/forecastRules.mjs"));
import coefficients from "../lib/model/coefficients.json" with { type: "json" };
import model from "../lib/model/lvl-lin-d4.json" with { type: "json" };
import { UNIT_BY_STATION } from "../lib/units.ts";

// ---------------------------------------------------------------- frozen weather (Open-Meteo shaped) and readings
const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 11, 10, 25);
const NOW_HOUR = Math.floor(NOW / H) * H;
const LATEST = NOW - 10 * 60_000;
const T0 = NOW_HOUR - 96 * H, NT = 96 + 72 + 1;
const label = (ts: number) => new Date(ts).toISOString().slice(0, 16);
const rain = (c: number, i: number) => Math.round(((c * 7 + i * 13) % 31) * 0.05 * 1000) / 1000;
globalThis.fetch = (async (url: string) => {
  const u = String(url);
  if (u.includes("api.open-meteo.com/v1/forecast")) {
    const lat = new URL(u).searchParams.get("latitude")!.split(",");
    const body = lat.map((_, pos) => ({ latitude: 7, longitude: 80, hourly: { time: Array.from({ length: NT }, (_, i) => label(T0 + i * H)), precipitation: Array.from({ length: NT }, (_, i) => rain(pos, i)) } }));
    return new Response(JSON.stringify(lat.length === 1 ? body[0] : body), { status: 200, headers: { date: new Date(NOW - 5 * 60_000).toUTCString(), "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ reason: "not in the test" }), { status: 404 });
}) as typeof fetch;
(Date as any).now = () => NOW;

const KSTATIONS = ["Hanwella", "Glencourse", "Deraniyagala", "Kithulgala", "Holombuwa", "Norwood", "Nagalagam Street"];
type Scn = "rising" | "falling" | "already" | "flat";
/** hourly readings over `hours`, ending at LATEST, inside the gauge's fitted range */
const series = (name: string, scn: Scn, hours: number) => {
  const c = (coefficients as any).stations[name];
  const lo = c?.levelMin ?? 1, hi = c?.levelMax ?? 3, span = hi - lo, base = lo + 0.45 * span;
  const rate = scn === "rising" ? 0.006 * span : scn === "falling" ? -0.006 * span : scn === "already" ? 0.002 * span : 0;
  return Array.from({ length: hours + 1 }, (_, i) => ({ ts: LATEST - (hours - i) * H, water_level: Math.round((base + rate * (i - hours) + (i % 3) * 0.002 * span) * 1000) / 1000, rain_fall: i % 5 === 0 ? 0.4 : 0 }));
};
const mkStation = (name: string, scn: Scn) => {
  const unit = UNIT_BY_STATION[name] ?? "m";
  const trend24h = series(name, scn, 24);
  const L = trend24h[24].water_level;
  const c = (coefficients as any).stations[name];
  const span = (c?.levelMax ?? 3) - (c?.levelMin ?? 1);
  const mpu = unit === "m" ? 1 : 0.3048;
  const thresholds = scn === "already" ? { alert: L - 0.05 * span, minor: L + 0.12 * span, major: L + 0.4 * span } : { alert: L + 0.1 * span, minor: L + 0.3 * span, major: L + 0.6 * span };
  const r1 = trend24h[24].water_level - trend24h[23].water_level;
  return {
    station: name, basin: "Kelani Ganga  ", latitude: 7, longitude: 80, href: "", basinHref: "", unit, metresPerUnit: mpu, thresholds,
    latest: trend24h[24], ageMin: 10, tier: "normal", levelTier: "normal",
    rate1h: r1, rate3h: r1 * 3, rate1hM: r1 * mpu, rate3hM: r1 * mpu, rain6h: 0.4, trend24h, prior: trend24h[21],
  };
};
const snapshotOf = (scn: Scn) => KSTATIONS.map((s) => mkStation(s, scn));
/** D1 holds 120 h of readings of every station, up to one hour before the newest (the hourly store job's lag) */
const d1Rows = (scn: Scn, lagH = 1) => KSTATIONS.flatMap((s) => series(s, scn, 120).filter((r) => r.ts <= LATEST - lagH * H).map((r) => ({ station: s, ts: r.ts, level: r.water_level })));
const D1 = (rows: any[] | (() => any), on = true) => {
  globalThis.__D1 = { on, calls: [], query: async (sql: string, params: any[]) => (typeof rows === "function" ? rows() : rows.filter((r) => params.includes(r.station) && r.ts >= params[params.length - 2] && r.ts <= params[params.length - 1])) };
};
const weatherFor = (st: string) => WEATHER.getBasinWeather("Kelani Ganga", st, NOW);

// ---------------------------------------------------------------- 1. the gauge set
const PINNED = ["Badalgama", "Baddegama", "Dunamale", "Ellagawa", "Glencourse", "Hanwella", "Horowpothana", "Kuda Oya", "Magura", "Manampitiya", "Moragaswewa", "Moraketiya", "Nagalagam Street", "Padiyathalawa", "Rathnapura", "Thaldena", "Thanamalwila", "Wellawaya"];
await ok("the switch gauges: the model's 29 minus the 10 fast tributaries and Peradeniya / Thalgahagoda = these 18", () => {
  assert.deepEqual(SW.SWITCH_GAUGES, PINNED);
  assert.equal(Object.keys((model as any).g).length, 29);
  for (const g of SW.SWITCH_GAUGES) { assert.equal(R.isShortForecastGauge(g), false, g); assert.ok(!SW.KEEP_LIVE.includes(g)); assert.equal(SW.isSwitchGauge(g), true); }
  for (const g of ["Peradeniya", "Thalgahagoda", "Holombuwa", "Panadugama", "Thawalama", "Norwood", "Ampara", "Kalawellawa (Millakanda)"]) assert.equal(SW.isSwitchGauge(g), false, g);
});

// ---------------------------------------------------------------- 2. the replacement: horizons and chances exactly as scored
const Z80 = 1.2816, r5 = (p: number) => Math.round(p * 20) / 20;
/** the scorer's chance (sys-trial-fastlive, ~/slwl-lab/trialreview/warn/score_warn.mjs): one two-piece normal per trial point, max over horizons, r5, display cap, r5 */
const scorerShown = (hz: number[][], threshold: string, T: number, mpu: number) => {
  const tiny = 0.003 / mpu;
  const P = hz.map(([, level, low, high]) => 1 - mixCdf(T, [{ w: 1, mu: level, sd: Math.max(level - low, tiny) / Z80, su: Math.max(high - level, tiny) / Z80 }]));
  return r5(R.shownChance(threshold, r5(Math.max(...P))));
};
const fakeHz = (L: number, span: number, k: number) => [1, 3, 6, 12, 24].map((h) => [h, L + k * span * h / 24, L + k * span * h / 24 - 0.02 * span * Math.sqrt(h), L + k * span * h / 24 + 0.03 * span * Math.sqrt(h)]);

await ok("replacement: the forecast's horizons are the model's, every chance is the scorer's, today's horizons go to the live-v3 side channel", async () => {
  let compared = 0, nonzero = 0;
  for (const scn of ["rising", "falling", "already", "flat"] as Scn[]) {
    for (const st of ["Hanwella", "Glencourse", "Nagalagam Street"]) {
      for (const k of [-0.3, 0, 0.2, 0.6]) {
        const snapshot = snapshotOf(scn);
        const me = snapshot.find((s) => s.station === st);
        const c = (coefficients as any).stations[st];
        const span = c.levelMax - c.levelMin;
        const hz = fakeHz(me.latest.water_level, span, k);
        const weather = await weatherFor(st);
        const base = { basin: "Kelani Ganga", snapshot, station: st, weather, glofas: null, gsmap: null, ground: null, now: NOW };
        const live = FC.makeForecast(structuredClone(base));
        const f = FC.makeForecast({ ...structuredClone(base), trial: { engine: "lvl-lin-d4", hz } });
        assert.equal(f.method, "model", st);
        assert.deepEqual(f.horizons.map((p) => [p.h, p.level, p.low, p.high]), hz, `${st} ${scn} ${k}: horizons`);
        assert.deepEqual(f.horizons.map((p) => p.ts), hz.map(([h]) => LATEST + h * H));
        assert.deepEqual(FC.liveV3Of(f), live.horizons, "today's horizons kept for the log");
        assert.equal(FC.liveV3Of(live), null);
        for (const cr of f.crossings) {
          if (cr.wording === "already") { assert.ok(me.latest.water_level >= cr.level); continue; }
          assert.equal(cr.probability, scorerShown(hz, cr.threshold, cr.level, me.metresPerUnit), `${st} ${scn} ${k} ${cr.threshold}`);
          compared++;
          if (cr.probability > 0) nonzero++;
        }
        assert.ok(f.basis.some((b) => /newer level model/.test(b)), "basis names the model");
        assert.ok(!f.basis.some((b) => /hour steps use this gauge's own recent changes/.test(b)), "no basis line for steps the old model no longer makes");
        assert.equal(f.experimental, false);
        // the forecast's rule fields carry the new chances too (the hourly log)
        const rf = FC.ruleFieldsOf(f);
        rf.steps.forEach((s, i) => assert.equal(s.pShown, f.crossings[i].probability));
      }
    }
  }
  assert.ok(compared >= 80 && nonzero >= 15, `chances compared ${compared}, non-zero ${nonzero}`);
});

await ok("replacement: a model answer missing a horizon, a fallback object or no trial leaves today's forecast exactly as it is", async () => {
  for (const st of ["Hanwella", "Nagalagam Street"]) {
    const snapshot = snapshotOf("rising");
    const weather = await weatherFor(st);
    const base = { basin: "Kelani Ganga", snapshot, station: st, weather, glofas: null, gsmap: null, ground: null, now: NOW };
    const live = FC.makeForecast(structuredClone(base));
    const L = snapshot.find((s) => s.station === st).latest.water_level;
    const short = fakeHz(L, 1, 0.2).filter(([h]) => h !== 12);
    for (const trial of [null, undefined, { engine: "live", fallback: "d1_timeout" }, { engine: "lvl-lin-d4", hz: short }]) {
      const f = FC.makeForecast({ ...structuredClone(base), trial });
      assert.deepEqual(f, live, `${st} ${JSON.stringify(trial)?.slice(0, 60)}`);
      assert.equal(FC.liveV3Of(f), null);
    }
  }
});

// ---------------------------------------------------------------- 3. nothing else changed (BEFORE copy of lib/forecast.ts)
await proof(`today's forecast is unchanged (lib/forecast.ts at ${BASE} vs now, deep equality) for 7 Kelani gauges x 4 river states x weather ok / failed, no trial input`, async () => {
  let compared = 0, models = 0;
  for (const scn of ["rising", "falling", "already", "flat"] as Scn[]) {
    for (const weatherOk of [true, false]) {
      for (const st of KSTATIONS) {
        const snapshot = snapshotOf(scn);
        const weather = weatherOk ? await weatherFor(st) : { ok: false, reason: "down" };
        const input = { basin: "Kelani Ganga", snapshot, station: st, weather, glofas: null, gsmap: null, ground: null, now: NOW };
        const a = OLD_FC.makeForecast(structuredClone(input));
        const b = FC.makeForecast(structuredClone(input));
        assert.deepEqual(b, a, `${st} ${scn} ${weatherOk}`);
        assert.deepEqual(Object.keys(b), Object.keys(a));
        compared++;
        if (b.method === "model") models++;
      }
    }
  }
  assert.equal(compared, 56);
  assert.ok(models >= 30, `model forecasts ${models}`);
});

// ---------------------------------------------------------------- 4. the live path: inputs, fallbacks, kill switch
await ok("levelSwitchFor: a gauge outside the switch is never touched (null), and the kill switch makes every gauge so", async () => {
  D1(d1Rows("rising"));
  const snapshot = snapshotOf("rising");
  for (const st of ["Holombuwa", "Norwood", "Deraniyagala", "Kithulgala"]) assert.equal(await SW.levelSwitchFor({ snapshot, station: st, weather: await weatherFor(st), nowMs: NOW }), null, st);
  assert.deepEqual(SW_OFF.SWITCH_GAUGES, SW.SWITCH_GAUGES);
  for (const st of SW.SWITCH_GAUGES) assert.equal(SW_OFF.isSwitchGauge(st), false, st);
  for (const st of ["Hanwella", "Glencourse", "Nagalagam Street"]) assert.equal(await SW_OFF.levelSwitchFor({ snapshot, station: st, weather: await weatherFor(st), nowMs: NOW }), null, st);
  assert.equal(globalThis.__D1.calls.length, 0, "no D1 read for a gauge that is not switched");
});

let okRun = null;
await ok("levelSwitchFor: with 120 h of stored readings (1 h behind) + the snapshot, the rebuild runs and the model answers for Hanwella, Glencourse and Nagalagam Street", async () => {
  for (const scn of ["rising", "falling", "flat"] as Scn[]) {
    D1(d1Rows(scn));
    const snapshot = snapshotOf(scn);
    for (const st of ["Hanwella", "Glencourse", "Nagalagam Street"]) {
      const out = await SW.levelSwitchFor({ snapshot, station: st, weather: await weatherFor(st), nowMs: NOW });
      assert.ok(out && out.engine !== "live", `${st} ${scn}: ${JSON.stringify(out)}`);
      assert.deepEqual(out.hz.map((p) => p[0]), [1, 3, 6, 12, 24]);
      for (const [, level, low, high] of out.hz) assert.ok(low <= level && level <= high, `${st}: low <= level <= high`);
      if (st === "Hanwella" && scn === "rising") okRun = out;
    }
    assert.equal(globalThis.__D1.calls.length, 3, "one D1 read per run (the module's 5 min cache is faked away here)");
    const call = globalThis.__D1.calls[0];
    assert.match(call.sql, /FROM observations WHERE station IN \(/);
    assert.deepEqual(call.params.slice(0, -2), ["Deraniyagala", "Glencourse", "Hanwella", "Holombuwa", "Nagalagam Street"], "the river's switch gauges and their partners (Glencourse: Deraniyagala, Holombuwa; Hanwella: Glencourse, Holombuwa), once");
  }
});

await ok("levelSwitchFor: the same rows through the nightly runner's rebuild give the same numbers (no second input builder)", async () => {
  const { rebuild } = await imp(path.join(ROOT, "lib/levelTrial/rebuild.mjs"));
  const { inputsField } = await imp(path.join(ROOT, "lib/levelTrial/routeInputs.mjs"));
  D1(d1Rows("rising"));
  const snapshot = snapshotOf("rising");
  const w = await weatherFor("Hanwella");
  const inp = inputsField({ tw: w, raw: WEATHER.rawWeatherOf(w.data), nowMs: NOW, startMs: NOW });
  const rows = {};
  for (const s of ["Hanwella", "Glencourse", "Holombuwa"]) rows[s] = SW.mergeRows(d1Rows("rising").filter((r) => r.station === s), snapshot.find((x) => x.station === s).trend24h);
  const r = rebuild(model, { gauge: "Hanwella", t: LATEST, record: inp.blob, rows, unitTable: UNIT_BY_STATION });
  assert.deepEqual(r.result.hz, okRun.hz);
});

await ok("levelSwitchFor: every failure is today's forecast with its reason", async () => {
  const snapshot = snapshotOf("rising");
  const w = await weatherFor("Hanwella");
  const run = (o: any = {}) => SW.levelSwitchFor({ snapshot, station: "Hanwella", weather: w, nowMs: NOW, ...o });
  D1(d1Rows("rising"));
  assert.deepEqual(await run({ weather: null }), { engine: "live", fallback: "inputs:no_grid" });
  assert.deepEqual(await run({ weather: { ok: false, reason: "down" } }), { engine: "live", fallback: "inputs:weather" });
  D1(d1Rows("rising"), false);
  assert.deepEqual(await run(), { engine: "live", fallback: "no_d1" });
  D1(() => { throw new Error("D1 down"); });
  assert.deepEqual(await run(), { engine: "live", fallback: "d1_error" });
  D1(() => new Promise((r) => setTimeout(() => r([]), SW.D1_BUDGET_MS + 400)));
  const t0 = performance.now();
  assert.deepEqual(await run(), { engine: "live", fallback: "d1_timeout" });
  assert.ok(performance.now() - t0 < SW.D1_BUDGET_MS + 300, "the page does not wait for a slow D1");
  // the rebuild's own refusals come through with their reason: a reading 6 h older than the weather answer's hour (grid misaligned)
  D1(d1Rows("rising", 7));
  const old6 = structuredClone(snapshot);
  for (const s of old6) { s.trend24h = s.trend24h.slice(0, 19); s.latest = s.trend24h[18]; }
  const late = await SW.levelSwitchFor({ snapshot: old6, station: "Hanwella", weather: w, nowMs: NOW });
  assert.equal(late.engine, "live");
  assert.match(late.fallback, /^(skipped|refused):/, late.fallback);
  // a gauge with no reading
  const dead = structuredClone(snapshot);
  dead[0].latest = null;
  D1(d1Rows("rising"));
  assert.deepEqual(await SW.levelSwitchFor({ snapshot: dead, station: "Hanwella", weather: w, nowMs: NOW }), { engine: "live", fallback: "no_reading" });
});

await ok("loadForecast: engine and engineFallback say which model made the levels; the levels are the model's on the level model, today's otherwise", async () => {
  D1(d1Rows("rising"));
  const snapshot = snapshotOf("rising");
  const f = await FC.loadForecast("Kelani Ganga", snapshot, "Hanwella");
  assert.equal(f.engine, okRun.engine);
  assert.equal(f.engineFallback, null);
  assert.deepEqual(f.horizons.map((p) => [p.h, p.level, p.low, p.high]), okRun.hz);
  assert.ok(FC.liveV3Of(f), "today's horizons kept beside it");
  assert.ok(FC.ruleFieldsOf(f) && FC.trialWeatherOf(f)?.ok, "the side channels survive the engine copy");
  const g = await FC.loadForecast("Kelani Ganga", snapshot, "Holombuwa");
  assert.equal(g.engine, "live");
  assert.equal(g.engineFallback, null, "not a switch gauge: no fallback reason");
  D1([], false);
  const h = await FC.loadForecast("Kelani Ganga", snapshot, "Hanwella");
  assert.equal(h.engine, "live");
  assert.equal(h.engineFallback, "no_d1");
  const { engine, engineFallback, ...rest } = h;
  const exp = FC.makeForecast({ basin: "Kelani Ganga", snapshot, station: "Hanwella", weather: await weatherFor("Hanwella"), glofas: await WEATHER.getGlofas("Kelani Ganga"), gsmap: null, ground: [] });
  assert.deepEqual(rest, exp, "on fallback the forecast is today's");
});

// ---------------------------------------------------------------- 5. the model stays on the server
await ok("source: lib/levelSwitch.ts is imported only by lib/forecast.ts (dynamically), and no client component imports lib/forecast or lib/levelSwitch", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = path.join(d, f); return statSync(p).isDirectory() ? (f === "node_modules" || f.startsWith(".") ? [] : walk(p)) : [p]; });
  const files = ["app", "lib", "components"].flatMap((d) => (existsSync(path.join(ROOT, d)) ? walk(path.join(ROOT, d)) : [])).filter((f) => /\.(ts|tsx|mjs|js)$/.test(f));
  const importers = files.filter((f) => /["'](\.\/|@\/lib\/|\.\.\/lib\/|\.\/lib\/)levelSwitch["']/.test(readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f));
  assert.deepEqual(importers, ["lib/forecast.ts"]);
  const fc = readFileSync(path.join(ROOT, "lib/forecast.ts"), "utf8");
  assert.match(fc, /await import\("\.\/levelSwitch"\)/);
  assert.ok(!/^import [^t][^\n]*from "\.\/levelSwitch"/m.test(fc), "only a type import at the top");
  const clients = files.filter((f) => /^\s*["']use client["']/m.test(readFileSync(f, "utf8")));
  for (const f of clients) assert.ok(!/from ["'](@\/lib\/forecast|\.\.?\/(lib\/)?forecast|@\/lib\/levelSwitch)["']/.test(readFileSync(f, "utf8").replace(/import type [^\n]*\n/g, "")), path.relative(ROOT, f));
});

console.log(`level-switch: ${n} checks passed${skipped ? `, ${skipped} skipped (no ${BASE} in this checkout)` : ""}${process.exitCode ? " (WITH FAILURES: " + failures.join("; ") + ")" : ""}`);
