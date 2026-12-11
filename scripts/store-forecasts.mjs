// Turn /api/forecasts JSON into SQL for the Cloudflare D1 prediction log.
//
// Usage: node scripts/store-forecasts.mjs <forecasts.json> <out.sql>
// Then:  node lib/d1Sql.mjs <out.sql>   (HTTP /query in batches; not `wrangler d1 execute --file`, which locks the database)
//
// Idempotent: a run is keyed by (station, issued_at), where issued_at is the
// gauge reading the forecast started from, so hourly re-runs on an unchanged
// reading insert nothing. Observations are keyed by (station, ts).

import { readFile, writeFile } from "node:fs/promises";
import { splitSql } from "../lib/d1Sql.mjs";
import { trialStatements, TRIAL_RETENTION_MS } from "../lib/levelTrial/storeRows.mjs";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: node scripts/store-forecasts.mjs <forecasts.json> <out.sql>");
  process.exit(1);
}

const data = JSON.parse(await readFile(input, "utf8"));
const q = (v) =>
  v == null || (typeof v === "number" && !Number.isFinite(v))
    ? "NULL"
    : typeof v === "number"
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

const now = data.generatedAt ?? Date.now();

// Fail loudly (Slack via the workflow) when the feed is stale: newest forecast older than 3 h means
// the site is serving an old copy and nothing new would be logged.
const newestIssued = Math.max(0, ...(data.runs ?? []).map((r) => r.issuedAt ?? 0));
if (newestIssued && Date.now() - newestIssued > 3 * 3600_000) {
  console.error(`stale forecasts: newest issuedAt ${new Date(newestIssued).toISOString()}`);
  process.exit(1);
}
// Shadow forecasts (lib/shadowForecast.ts, d1/0016) go to their own file (<output>.shadow.sql), written by a separate, failure-tolerant
// workflow step: a problem with a candidate must never cost the live forecast log. The table is created on first use there.
const sql = [];
const shadowSql = splitSql(await readFile(new URL("../d1/0016_forecast_shadow.sql", import.meta.url), "utf8")).map((x) => x + ";");
// Warning-rule candidates (lib/warningCandidates.mjs, d1/0019): only rows that differ from the live chance, same file, same failure isolation.
shadowSql.push(...splitSql(await readFile(new URL("../d1/0019_warning_shadow.sql", import.meta.url), "utf8")).map((x) => x + ";"));
let points = 0;
let shadowPoints = 0;
let warningRows = 0;
let obs = 0;

// A run whose levels came from the level model (lib/levelSwitch.ts, 11 Dec 2026) is stored as "<coefficients date>+lvl-lin-d4" (or "+lvl-lin-d4-deg"), so the
// KPIs split the two engines (lib/model/versions.json `modelVersion` matcher). A run without the field (the site before the switch, or today's model) is unchanged.
function modelVersionOf(r, base) {
  return r.engine === "lvl-lin-d4" || r.engine === "lvl-lin-d4-deg" ? `${base ?? "unknown"}+${r.engine}` : base;
}

for (const r of data.runs ?? []) {
  if (r.issuedAt == null) continue;
  sql.push(
    `INSERT OR IGNORE INTO forecast_runs (station, basin, issued_at, stored_at, method, status, model_version, unit, current_level, tier, verdict, headline, rain_past6h_mm, rain_next24h_mm, outlook, rain_next6h_mm, rain_next6h_p90_mm, rain_next24h_p90_mm, rain_risk_kind, rain_risk_level, storm_horizons, storm, measured_mm1h, measured_mm3h, measured_mm24h, sat_mm6h, sat_mm24h) VALUES (${[
      r.station, r.basin, r.issuedAt, now, r.method, r.status, modelVersionOf(r, data.modelVersion), r.unit, r.currentLevel,
      r.tier, r.verdict, r.headline, r.rainPast6hMm, r.rainNext24hMm, r.outlook,
      r.rainNext6hMm, r.rainNext6hP90Mm, r.rainNext24hP90Mm, r.rainRiskKind, r.rainRiskLevel,
      Array.isArray(r.stormHorizons) ? r.stormHorizons.join(",") : null, r.storm == null ? null : r.storm ? 1 : 0,
      r.measured?.mm1h, r.measured?.mm3h, r.measured?.mm24h, r.satellite?.mm6h, r.satellite?.mm24h,
    ].map(q).join(", ")});`,
  );
  // Children only attach to a run inserted in this batch (stored_at = now), so an
  // already-stored run never gets duplicate points.
  const runId = `(SELECT id FROM forecast_runs WHERE station = ${q(r.station)} AND issued_at = ${q(r.issuedAt)} AND stored_at = ${q(now)})`;
  for (const h of r.horizons ?? []) {
    sql.push(
      `INSERT OR IGNORE INTO forecast_points (run_id, horizon_h, target_ts, level, low, high) SELECT ${runId}, ${q(h.h)}, ${q(h.ts)}, ${q(h.level)}, ${q(h.low)}, ${q(h.high)} WHERE ${runId} IS NOT NULL;`,
    );
    points++;
  }
  for (const v of r.shadows ?? []) {
    for (const h of v.horizons ?? []) {
      if (!Number.isFinite(h.level)) continue; // level is NOT NULL in the table
      shadowSql.push(
        `INSERT OR IGNORE INTO forecast_shadow_points (station, issued_at, variant, horizon_h, target_ts, level, low, high) VALUES (${[r.station, r.issuedAt, v.variant, h.h, h.ts, h.level, h.low, h.high].map(q).join(", ")});`,
      );
      shadowPoints++;
    }
  }
  for (const [variant, rows] of Object.entries(r.warningShadows ?? {})) {
    for (const w of rows ?? []) {
      if (!Number.isFinite(w.shown) || !w.threshold) continue;
      shadowSql.push(
        `INSERT OR IGNORE INTO forecast_warning_shadow (station, issued_at, variant, threshold, shown, eta_h) VALUES (${[r.station, r.issuedAt, variant, w.threshold, w.shown, w.etaHours].map(q).join(", ")});`,
      );
      warningRows++;
    }
  }
  for (const c of r.crossings ?? []) {
    sql.push(
      `INSERT OR IGNORE INTO forecast_crossings (run_id, threshold, level, probability, eta_ts, wording) SELECT ${runId}, ${q(c.threshold)}, ${q(c.level)}, ${q(c.probability)}, ${q(c.etaTs)}, ${q(c.wording)} WHERE ${runId} IS NOT NULL;`,
    );
  }
  for (const o of r.observations ?? []) {
    sql.push(
      `INSERT OR IGNORE INTO observations (station, ts, level, rain) VALUES (${[r.station, o.ts, o.level, o.rain].map(q).join(", ")});`,
    );
    obs++;
  }
}

// Hidden level-model trial (lib/levelTrial/): the rain-input record and the warning rule's extra fields of every run, in NEW tables (d1/0023, d1/0024),
// appended at the END of the failure-tolerant shadow file (so a problem here can never starve the shadow points above it) and built inside try/catch:
// a malformed run.inputs / run.ruleFields, an unreadable schema file or anything else costs only its own rows, never the live SQL file.
let trialRows = 0;
let trialErrors = 0;
try {
  const ddl = [];
  for (const f of ["0023_forecast_inputs.sql", "0024_forecast_rule_fields.sql"]) ddl.push(...splitSql(await readFile(new URL(`../d1/${f}`, import.meta.url), "utf8")).map((x) => x + ";"));
  const rows = [];
  for (const r of data.runs ?? []) {
    try {
      const st = trialStatements(r, now);
      rows.push(...st);
    } catch {
      trialErrors++;
    }
  }
  if (rows.length) {
    shadowSql.push(...ddl, ...rows, `DELETE FROM forecast_inputs WHERE issued_at < ${Math.round(now - TRIAL_RETENTION_MS)};`);
    trialRows = rows.length;
  }
} catch (e) {
  trialErrors++;
  console.error(`hidden-trial rows skipped: ${e instanceof Error ? e.message : e}`);
}

await writeFile(output, sql.join("\n") + "\n");
await writeFile(`${output}.shadow.sql`, shadowSql.join("\n") + "\n");
console.log(`${data.runs?.length ?? 0} runs, ${points} points, ${obs} observations, ${shadowPoints} shadow points, ${warningRows} warning-candidate rows -> ${output}; errors: ${data.errors?.length ?? 0}; trial rows: ${trialRows}${trialErrors ? `, trial errors: ${trialErrors}` : ""}`);
