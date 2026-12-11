// Every gauge's current forecast + its recent readings, as JSON.
// Read hourly by .github/workflows/store-forecasts.yml, which stores it in the
// Cloudflare D1 prediction log so forecasts can be checked against what happened.
// Public data only; cached so repeated hits don't re-run 42 forecasts.

import { connection } from "next/server";
import { fetchBasinSnapshot, getNational } from "@/lib/arcgis";
import { liveV3Of, loadForecast, ruleFieldsOf as rulesOf, trialWeatherOf } from "@/lib/forecast";
import { rawWeatherOf } from "@/lib/weather";
import { nextHourOf } from "@/lib/nextHour";
import { FT_IN_M } from "@/lib/units";
import { attachTrialFields, nextHourRate } from "@/lib/levelTrial/routeInputs.mjs";
import coefficients from "@/lib/model/coefficients.json";
import { getGsmap } from "@/lib/gsmap";
import { getForecastRainAll, measuredAtGauge } from "@/lib/stationRain";
import { isTidalStation, liftVerdict, riverRising } from "@/lib/verdictLift";
import { getReleases, releaseAffectingFrom, type ReleasesResult } from "@/lib/releases";
import { officialReleaseAlert } from "@/lib/releaseAlert";
import { shadowVariants } from "@/lib/shadowForecast";
import { catchmentContains, warningCandidates, type WCRun } from "@/lib/warningCandidates.mjs";
import { gaugeTotals } from "@/lib/groundRain";
import { getGroundGauges } from "@/lib/groundRainLive";

// Computed per request (no ISR): as an ISR route a failed background regeneration kept serving
// one old copy for ~26 h (24-26 Oct), so the hourly store job saw no new forecasts. The upstream
// data calls are cached in lib/arcgis.ts; the CDN still absorbs repeat hits for 60 s.
export const maxDuration = 60;
// node:zlib is used by the hidden level-model trial's input record (lib/levelTrial/record.mjs): this route must stay on the Node runtime.
export const runtime = "nodejs";

export async function GET(request: Request) {
  await connection();
  const startMs = Date.now(); // wall clock for the hidden-trial guard below
  // Candidate forecasts (lib/shadowForecast.ts) are logged only: returned when asked for (?shadow=1, the hourly store job), never shown anywhere.
  const withShadow = new URL(request.url).searchParams.get("shadow") === "1";
  const national = await getNational();
  const basins = [...new Set(national.map((s) => s.basin))];
  // Rain logged with each run (d1/0009_forecast_rain.sql): the 6 h figures and p90 from the cached weather fetch, the satellite file, the gauge itself.
  const [fcRain, sat] = await Promise.all([getForecastRainAll().catch(() => ({})), getGsmap().catch(() => null)]);
  const releases: ReleasesResult | null = await getReleases().catch(() => null); // fails soft: no answer = no release claimed
  // HMIS ground rain gauges for the `ground-rain` warning candidate: the data branch's 4.5 h state + the site's own HMIS cache (no new upstream fetch); [] when unavailable
  const groundGauges = withShadow ? await getGroundGauges().catch(() => []) : [];
  const runs: unknown[] = [];
  const errors: { basin: string; station?: string; error: string }[] = [];

  for (const basin of basins) {
    let snapshot;
    try {
      snapshot = await fetchBasinSnapshot(basin);
    } catch (e) {
      errors.push({ basin, error: String(e) });
      continue;
    }
    // warning candidates (lib/warningCandidates.mjs) need the whole basin (upstream gauges), so they are computed after the basin's runs: logged only
    const pending: { run: Record<string, unknown>; wc: Omit<WCRun, "snapshot"> }[] = [];
    for (const s of snapshot) {
      if (!s.latest) continue;
      try {
        const f = await loadForecast(basin, snapshot, s.station);
        // Same rule as the station card (lib/verdictLift.ts): likely (>= 60%), or close and rising de-tided; a small chance stays calm.
        const key = `${basin.trim()}/${s.station}`;
        const fr = (fcRain as Record<string, import("@/lib/stationRain").ForecastRain>)[key];
        const g = sat?.stations[key] ?? null;
        const mAt = measuredAtGauge(s.station, s.trend24h);
        const lift =
          s.tier === "stale"
            ? null
            : liftVerdict({
                tier: s.tier,
                crossings: f.crossings,
                horizons: f.horizons,
                currentLevel: f.currentLevel,
                rising: riverRising(s.station, s.trend24h, s.metresPerUnit, s.rate3hM),
                now: f.asOfTs ?? s.latest.ts,
              });
        const forecastVerdict = lift?.verdict === "alert" ? "alert" : lift?.verdict === "watch" && s.tier === "normal" ? "watch" : s.tier;
        // a confirmed 5,000+ cusec release from the Irrigation Department directly above the gauge is at least Alert (lib/releaseAlert.ts)
        const relAlert = releases && (forecastVerdict === "normal" || forecastVerdict === "watch") ? officialReleaseAlert(releaseAffectingFrom(releases, s.station), s) : null;
        const verdict = relAlert ? "alert" : forecastVerdict;
        const run: Record<string, unknown> = {
          station: s.station,
          basin,
          issuedAt: f.asOfTs ?? s.latest.ts,
          method: f.method,
          status: f.status,
          // which model made the levels (lib/levelSwitch.ts): "lvl-lin-d4" / "lvl-lin-d4-deg" on the big-river gauges, "live" elsewhere; why a switch gauge fell back
          engine: f.engine ?? "live",
          engineFallback: f.engineFallback ?? null,
          unit: f.unit,
          currentLevel: f.currentLevel,
          tier: s.tier,
          verdict,
          releaseAlert: relAlert,
          headline: f.headline,
          rainPast6hMm: f.rain?.past6hMm ?? null,
          rainNext24hMm: f.rain?.next24hMm.det ?? null,
          rainNext6hMm: fr?.next6h ?? null,
          rainNext6hP90Mm: fr?.next6hP90 ?? null,
          rainNext24hP90Mm: f.rain?.next24hMm.p90 ?? null,
          rainRiskKind: f.rainRisk ? (f.rainRisk.kind ?? "forecast") : null,
          rainRiskLevel: f.rainRisk && f.rainRisk.kind !== "measured" ? f.rainRisk.level : null,
          stormHorizons: f.stormHorizons,
          storm: f.stormHorizons.length > 0 || f.rainRisk != null,
          measured: mAt ? { mm1h: mAt.mm1h, mm3h: mAt.mm3h, mm24h: mAt.mm24h } : null,
          satellite: g ? { mm6h: g.mm6h, mm24h: g.mm24h } : null,
          outlook: f.outlook,
          // the log keeps every fitted horizon, also the 12 / 24 h steps a fast tributary no longer shows (lib/forecastRules.mjs)
          horizons: f.rawHorizons ?? f.horizons,
          ...(withShadow ? { shadows: [
            ...shadowVariants(
              { ...f, station: s.station, horizons: f.rawHorizons ?? f.horizons },
              s.trend24h.map((r) => ({ ts: r.ts, level: r.water_level })),
              // rain gate of recession-v2 (lib/recessionV2.mjs): the same inputs the run logs; unknown (no weather answer) = no correction
              fr || f.rain ? { storm: f.stormHorizons.length > 0 || f.rainRisk != null, next6hMm: fr?.next6h ?? null, next24hP90Mm: f.rain?.next24hMm.p90 ?? null } : null,
            ),
            // today's model's own levels on a run the level model took over (lib/levelSwitch.ts): the comparison and rollback basis, logged only
            ...(liveV3Of(f) ? [{ variant: "live-v3", horizons: liveV3Of(f)!.map((p) => ({ ...p })) }] : []),
          ] } : {}),
          // the LOG keeps what the model said: uncapped chances and wording (the site shows the capped ones, lib/forecastRules.mjs)
          crossings: f.rawCrossings ?? f.crossings,
          observations: s.trend24h.map((r) => ({ ts: r.ts, level: r.water_level, rain: r.rain_fall })),
        };
        runs.push(run);
        if (withShadow) {
          // HIDDEN level-model trial (lib/levelTrial/): the rain inputs exactly as they stood and the warning rule's extra fields, attached AFTER the run
          // is in the list, in their own try/catch and only while the route is within 35 s of its 60 s. Adds run.inputs / run.ruleFields; nothing else changes.
          try {
            const tw = trialWeatherOf(f);
            attachTrialFields(run, {
              tw,
              raw: tw && tw.ok ? rawWeatherOf(tw.data) : null,
              getRules: () => rulesOf(f),
              getNh: () => (f.unit ? { rateM: nextHourRate({ f, me: s, mpu: f.unit === "m" ? 1 : FT_IN_M, tidal: isTidalStation(f.station) }), word: nextHourOf(f, s)?.direction ?? null } : null),
              nowMs: Date.now(),
              startMs,
            });
          } catch {}
        }
        if (withShadow) {
          const issuedAt = f.asOfTs ?? s.latest.ts;
          // the forecast rain "as it stood" at the run hour (and 1-3 h earlier, from the same model run's series, for the 3 h hold of rain-onset)
          const rainBy = fr
            ? [
                { ts: issuedAt, next: { 6: fr.next6h, 12: fr.next12h ?? null } },
                ...[1, 2, 3].map((j) => ({ ts: issuedAt - j * 3_600_000, next: { 6: fr.back?.[j]?.next6h ?? null, 12: fr.back?.[j]?.next12h ?? null } })),
              ]
            : null;
          // ground gauges inside this gauge's catchment, with their 1 h / 3 h totals as they stood at the run hour and 1-3 h earlier (the 3 h hold)
          const ground = groundGauges
            .filter((g) => catchmentContains(s.station, g.lat, g.lon))
            .map((g) => ({
              name: g.n, lat: g.lat, lon: g.lon,
              hist: [0, 1, 2, 3].map((j) => {
                const t = issuedAt - j * 3_600_000;
                const pts = g.pts.filter((p) => p[0] * 60_000 <= t);
                const x = pts.length ? gaugeTotals(pts, t) : null;
                return x ? { ageMin: x.ageMin, mm1h: x.mm1h, mm3h: x.mm3h } : null;
              }),
            }));
          pending.push({
            run,
            wc: {
              station: s.station,
              method: f.method,
              currentLevel: f.currentLevel,
              asOfTs: f.asOfTs,
              crossings: (f.rawCrossings ?? f.crossings).map((c) => ({ threshold: c.threshold, level: c.level, probability: c.probability })),
              rate3hM: s.rate3hM,
              rain: fr || f.rain ? { past6hMm: f.rain?.past6hMm ?? null, next24hMm: f.rain?.next24hMm.det ?? null, next24hP90Mm: f.rain?.next24hMm.p90 ?? null, storm: f.stormHorizons.length > 0 || f.rainRisk != null, rainRisk: f.rainRisk != null } : null,
              rainBy,
              ground,
            },
          });
        }
      } catch (e) {
        errors.push({ basin, station: s.station, error: String(e) });
      }
    }
    if (pending.length) {
      const wcSnap = Object.fromEntries(snapshot.map((b) => [b.station, { unit: b.unit, readings: b.trend24h.map((r) => ({ ts: r.ts, level: r.water_level })) }]));
      for (const p of pending) {
        try {
          const wc = warningCandidates({ ...p.wc, snapshot: wcSnap });
          if (Object.keys(wc).length) p.run.warningShadows = wc; // only the variants and steps that differ from the live chance
        } catch (e) {
          errors.push({ basin, station: p.wc.station, error: `warning candidates: ${String(e)}` });
        }
      }
    }
  }

  return Response.json({
    generatedAt: Date.now(),
    modelVersion: (coefficients as { fittedAt?: string }).fittedAt ?? null,
    runs,
    errors,
  });
}
