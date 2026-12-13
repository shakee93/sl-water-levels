// The Peradeniya daily-cycle variant of the level model, lvl-lin-d4-tod-rx7 (forecast lab, 11 Dec 2026; notes/60-peradeniya-tod.md in the private research repo).
// HIDDEN TRIAL ONLY: written to forecast_shadow_points by scripts/level-trial-run.mjs, scored nightly; never shown, never a verdict, alert or push input.
// Peradeniya stays on today's forecast (lib/levelSwitch.ts KEEP_LIVE) until this variant has run >= 7 days including rain and the owner has signed off.
//
// The rule (the lab's candidate.predict): on a STORM row (24 h catchment rain observed or forecast >= 50 mm, the d4 storm flag) the forecast is lvl-lin-d4's,
// unchanged; on a calm row it is the calm model (lib/model/lvl-lin-d4-tod.json via the generated lib/levelTrial/predictTod.mjs), a refit of Peradeniya with its
// own daily cycle of the last 6 days. Site-only guard (port plan step 3): fewer than TOD_MIN_SLOTS hour slots with >= 3 changes = the cycle is not known, d4 is used.
// Pure: no I/O, no clock, never throws (both predictors never throw).
import { predict as predictD4 } from "./predict.mjs";
import { predict as predictCalm, RECENT_DAYS } from "./predictTod.mjs";

export const TOD_GAUGES = ["Peradeniya"];
export const TOD_VARIANT = "lvl-lin-d4-tod";
export const TOD_DEG_VARIANT = "lvl-lin-d4-tod-deg";
/** own readings handed over for the variant: every reading newer than t - 6 days (the rebuild adds the 6 older ones, which include the one before the window) */
export const TOD_HIST_H = RECENT_DAYS * 24;
export const TOD_MIN_SLOTS = 12;

/**
 * @param d4Model   parsed lib/model/lvl-lin-d4.json
 * @param calmModel parsed lib/model/lvl-lin-d4-tod.json
 * @param inp       the predictor input (lib/levelTrial/rebuild.mjs inputs) with at least TOD_HIST_H hours of the gauge's own readings
 * @param opts.minSlots  override TOD_MIN_SLOTS (the lab parity runs with 0: the lab has no such guard)
 * @returns the chosen predictor's result plus `row`: "calm" (calm model) | "storm" | "thin" | "calm_refused" (d4's numbers) | "refused" (d4 refused: no numbers)
 */
export function predictTod(d4Model, calmModel, inp, opts = {}) {
  const minSlots = opts.minSlots ?? TOD_MIN_SLOTS;
  const r4 = predictD4(d4Model, inp);
  if (r4.verdict === "refused") return { ...r4, row: "refused" };
  if (r4.cell % 2 === 1) return { ...r4, row: "storm" };
  const rc = predictCalm(calmModel, inp);
  if (rc.verdict === "refused") return { ...r4, row: "calm_refused", calmReason: rc.reason };
  if (!rc.tod || rc.tod.slots < minSlots) return { ...r4, row: "thin", slots: rc.tod ? rc.tod.slots : null };
  return { ...rc, row: "calm" };
}
