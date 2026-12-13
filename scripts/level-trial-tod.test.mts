// @ts-nocheck (node strip-types test)
// Tests of the Peradeniya daily-cycle variant of the level-model hidden trial (lvl-lin-d4-tod-rx7 of the forecast lab):
// lib/levelTrial/predictTod.mjs (GENERATED from predict.mjs), lib/levelTrial/todVariant.mjs, lib/model/lvl-lin-d4-tod.json.
//   node --experimental-strip-types --no-warnings scripts/level-trial-tod.test.mts
// The fixture scripts/fixtures/lvl-lin-d4-tod-cases.json.gz comes from the lab (research repo port/lvl-lin-d4-tod/fixture.mjs): Peradeniya issue times with the
// predictor input cut as the lab's harness cuts it (6 days of own readings) and the output of rx7's Python predict() with the production models.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { predict as predictD4 } from "../lib/levelTrial/predict.mjs";
import { predict as predictCalm, recentProfile, TOD_COL, RECENT_DAYS, MODEL_SCHEMA } from "../lib/levelTrial/predictTod.mjs";
import { predictTod, TOD_MIN_SLOTS, TOD_HIST_H, TOD_GAUGES } from "../lib/levelTrial/todVariant.mjs";

let n = 0;
const ok = (name: string, fn: () => void) => {
  try {
    fn();
    n++;
  } catch (e) {
    console.error("FAIL " + name + "\n  " + String((e as Error).message).split("\n").slice(0, 8).join("\n  "));
    process.exitCode = 1;
  }
};
const root = new URL("..", import.meta.url).pathname;
const file = (p: string) => readFileSync(path.join(root, p));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const d4 = JSON.parse(file("lib/model/lvl-lin-d4.json").toString("utf8"));
const calm = JSON.parse(file("lib/model/lvl-lin-d4-tod.json").toString("utf8"));
const fx = JSON.parse(gunzipSync(file("scripts/fixtures/lvl-lin-d4-tod-cases.json.gz")).toString("utf8"));
const G = "Peradeniya";
const HOUR = 3_600_000;

// ------------------------------------------------------------------------------------------------ fixture -> predictor input
const ser = (a: any[] | null, t: number) => (a ? { ts: a.map((r) => t + r[0]), v: a.map((r) => r[1]), bad: a.map((r) => (r[2] === null ? null : t + r[2])) } : null);
const nums = (a: any[] | null) => (a ? a.map((x) => (x === null ? NaN : x)) : null);
function inputOf(c: any) {
  const partners: Record<string, any> = {};
  for (const [u, a] of Object.entries(c.partners)) partners[u] = ser(a as any[], c.t);
  const R = c.rain;
  const rain = R ? { origin: c.t + R.origin, obs: { mean: nums(R.obs.mean), up: nums(R.obs.up), cells: R.obs.cells.map(nums) }, fc: { mean: nums(R.fc.mean), cells: R.fc.cells.map(nums) } } : null;
  return { gauge: G, t: c.t, own: ser(c.own, c.t), partners, rain, unitRefFt: c.refFt };
}

// ------------------------------------------------------------------------------------------------ files
ok("files: the calm model is the lab's production export (sha256 in the fixture), schema and the one gauge; the d4 model is the shipped one", () => {
  assert.equal(sha(file("lib/model/lvl-lin-d4-tod.json")), fx.meta.calm_sha256);
  assert.equal(sha(file("lib/model/lvl-lin-d4.json")), fx.meta.d4_sha256);
  assert.equal(calm.schema, MODEL_SCHEMA);
  assert.deepEqual(Object.keys(calm.g), [G]);
  assert.ok(calm.g[G].cols.includes(TOD_COL));
  assert.equal(calm.tod.days, RECENT_DAYS);
  assert.equal(TOD_HIST_H, RECENT_DAYS * 24);
  assert.deepEqual(TOD_GAUGES, [G]);
});

ok("files: predictTod.mjs is generated from the predict.mjs in this checkout (regenerate after any change to predict.mjs)", () => {
  const head = file("lib/levelTrial/predictTod.mjs").toString("utf8").split("\n").slice(0, 8).join("\n");
  const m = head.match(/source sha256: ([0-9a-f]{64})/);
  assert.ok(m, "no source sha in the header");
  assert.equal(m[1], sha(file("lib/levelTrial/predict.mjs")), "predict.mjs changed since predictTod.mjs was generated");
  // where the private research repo is checked out, the generator must reproduce the file byte for byte
  const gen = path.join(root, "research/forecast-lab/port/lvl-lin-d4-tod/gen.mjs");
  if (existsSync(gen)) {
    const out = path.join(mkdtempSync(path.join(os.tmpdir(), "ptod-gen-")), "predictTod.mjs");
    execFileSync("node", [gen, root, out], { encoding: "utf8" });
    assert.equal(sha(readFileSync(out)), sha(file("lib/levelTrial/predictTod.mjs")), "gen.mjs output differs from lib/levelTrial/predictTod.mjs");
  }
});

ok("files: Peradeniya stays on today's forecast (lib/levelSwitch.ts KEEP_LIVE)", () => {
  // read as text: lib/levelSwitch.ts imports JSON without attributes (bundler style), so the test does not import it
  const m = file("lib/levelSwitch.ts").toString("utf8").match(/export const KEEP_LIVE = (\[[^\]]*\]);/);
  assert.ok(m && JSON.parse(m[1]).includes(G), "KEEP_LIVE " + (m && m[1]));
});

// ------------------------------------------------------------------------------------------------ parity with the lab
ok(`parity: every fixture case (${fx.cases.length}) equals rx7's Python predict() within 1e-6 ft, with the same storm flag`, () => {
  const k = d4.g[G].k;
  let max = 0, storm = 0, calmN = 0;
  for (const c of fx.cases) {
    const o = predictTod(d4, calm, inputOf(c), { minSlots: 0 });
    assert.notEqual(o.verdict, "refused", c.id + " " + o.reason);
    assert.equal(o.row === "storm", c.expect.storm === 1, c.id + " row " + o.row);
    if (o.row === "storm") storm++;
    else (assert.equal(o.row, "calm", c.id), calmN++);
    assert.equal(o.hz.length, c.expect.hz.length);
    for (let j = 0; j < o.hz.length; j++) {
      assert.equal(o.hz[j][0], c.expect.hz[j][0]);
      for (let f = 1; f <= 3; f++) {
        const d = Math.abs(o.hz[j][f] - c.expect.hz[j][f]) * k;
        max = Math.max(max, d);
        assert.ok(d <= 1e-6, `${c.id} h${o.hz[j][0]} f${f}: ${o.hz[j][f]} vs ${c.expect.hz[j][f]}`);
      }
    }
  }
  assert.ok(storm >= 4 && calmN >= 24, `storm ${storm}, calm ${calmN}`);
});

ok("storm rows are lvl-lin-d4's forecast exactly; calm rows are the calm model and differ from lvl-lin-d4", () => {
  let differ = 0;
  for (const c of fx.cases) {
    const inp = inputOf(c);
    const o = predictTod(d4, calm, inp, { minSlots: 0 });
    const r4 = predictD4(d4, inp);
    if (o.row === "storm") assert.deepEqual(o.hz, r4.hz, c.id);
    else {
      assert.deepEqual(o.hz, predictCalm(calm, inp).hz, c.id);
      if (JSON.stringify(o.hz) !== JSON.stringify(r4.hz)) differ++;
    }
  }
  assert.ok(differ > 0);
});

ok("thin guard: a calm row with fewer than TOD_MIN_SLOTS known hour slots falls back to lvl-lin-d4 (row 'thin')", () => {
  const c = fx.cases.find((x) => !x.expect.storm);
  const inp = inputOf(c);
  const r4 = predictD4(d4, inp);
  const o = predictTod(d4, calm, inp, { minSlots: 25 });
  assert.equal(o.row, "thin");
  assert.deepEqual(o.hz, r4.hz);
  assert.equal(TOD_MIN_SLOTS, 12);
  // only 2 days of readings: 2 changes per slot, no slot is known -> thin at the default guard
  const own = inp.own;
  const keep = own.ts.map((ts) => ts > c.t - 50 * HOUR);
  const short = { ...inp, own: { ts: own.ts.filter((_, i) => keep[i]), v: own.v.filter((_, i) => keep[i]), bad: own.bad.filter((_, i) => keep[i]) } };
  const o2 = predictTod(d4, calm, short);
  if (o2.verdict !== "refused") assert.equal(o2.row, "thin");
});

// ------------------------------------------------------------------------------------------------ recentProfile (hand-built series)
const T = Date.parse("2026-12-10T18:30:00Z"); // 00:00 SLT on 11 Dec
const series = (n: number, step: number, f: (i: number, ts: number) => number, end = T) => {
  const ts: number[] = [], v: number[] = [], bad: (number | null)[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const x = end - i * step;
    ts.push(x);
    v.push(f(n - 1 - i, x));
    bad.push(null);
  }
  return { ts, v, bad };
};
const sltHour = (ts: number) => Math.floor((ts + 19_800_000) / HOUR) % 24;

ok("recentProfile: slot means of the changes, centred; a slot needs 3 changes", () => {
  // 7 days hourly; change into SLT hour x is 0.01 x ft; window (t - 6 d, t] holds 144 changes = 6 per slot
  let lvl = 5;
  const s = series(7 * 24 + 1, HOUR, (i, ts) => (i === 0 ? lvl : (lvl += 0.01 * sltHour(ts))));
  const r = recentProfile(s, T, 1);
  assert.equal(r.slots, 24);
  assert.deepEqual(r.counts, new Array(24).fill(6));
  const mean = (0.01 * 23) / 2;
  for (let x = 0; x < 24; x++) assert.ok(Math.abs(r.prof[x] - (0.01 * x - mean)) < 1e-12, "slot " + x);
  assert.ok(Math.abs(r.prof.reduce((a, b) => a + b, 0)) < 1e-12);
  // 2 days only: 2 changes per slot -> nothing known, all zero
  const r2 = recentProfile(series(49, HOUR, (i) => i * 0.1), T, 1);
  assert.equal(r2.slots, 0);
  assert.ok(r2.prof.every((x) => x === 0));
});

ok("recentProfile: a change counts only between readings 40-80 min apart, clipped to +-1 ft, in feet (k), and not when a reading was flagged by then", () => {
  const s = series(7 * 24 + 1, HOUR, (i) => i * 0.02);
  const base = recentProfile(s, T, 1);
  assert.equal(base.slots, 24);
  assert.ok(base.prof.every((x) => Math.abs(x) < 1e-12), "a constant rise centres to 0");
  // 90-minute steps: no change counts
  assert.equal(recentProfile(series(100, 90 * 60_000, (i) => i), T, 1).slots, 0);
  // 30-minute steps: no change counts either
  assert.equal(recentProfile(series(300, 30 * 60_000, (i) => i), T, 1).slots, 0);
  // a 5 ft jump is clipped to 1 ft; k scales metres to feet before the clip
  const j = { ...s, v: s.v.slice() };
  const at = j.ts.length - 3;
  for (let i = at; i < j.v.length; i++) j.v[i] += 5;
  const rj = recentProfile(j, T, 1);
  const slot = sltHour(j.ts[at]);
  assert.ok(Math.abs(rj.prof[slot] - rj.prof[(slot + 1) % 24] - (1 - 0.02) / 6) < 1e-12);
  const rk = recentProfile(s, T, 1 / 0.3048);
  assert.equal(rk.slots, 24);
  // a reading flagged at or before the later reading's time drops both changes it touches; a flag set later does not
  const f = { ...s, bad: s.bad.slice() };
  f.bad[at] = f.ts[at];
  const rf = recentProfile(f, T, 1);
  assert.equal(rf.counts[sltHour(f.ts[at])], 5);
  assert.equal(rf.counts[sltHour(f.ts[at + 1])], 5);
  const late = { ...s, bad: s.bad.slice() };
  late.bad[at] = T + HOUR;
  assert.deepEqual(recentProfile(late, T, 1).counts, base.counts);
});

ok("recentProfile: the window is (t - 6 days, t]: readings after t and changes into t - 6 d itself are not used", () => {
  const s = series(9 * 24 + 1, HOUR, (i) => i * 0.03, T + 2 * 24 * HOUR);
  const r = recentProfile(s, T, 1);
  assert.deepEqual(r.counts, new Array(24).fill(6));
});

console.log(`level-trial-tod: ${n} checks passed`);
