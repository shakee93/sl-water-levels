// @ts-nocheck (node strip-types test: explicit .ts extensions)
// node --experimental-strip-types --no-warnings scripts/sheet-day.test.mts   (pure rule in lib/sheetDay.ts)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSheetDay } from "../lib/sheetDay.ts";

// 1 Jan 2027: the sheet still held rows from the last days of December (real dates in the sheet that morning)
for (const [raw, day] of [["28-Dec", "2026-12-28"], ["29-Dec", "2026-12-29"], ["30-Dec", "2026-12-30"], ["31-Dec", "2026-12-31"], ["1-Jan", "2027-01-01"], ["2-Jan", "2027-01-02"]])
  assert.equal(parseSheetDay(raw, "2027-01-01"), day);
// typed a day ahead on New Year's Eve
assert.equal(parseSheetDay("1-Jan", "2026-12-31"), "2027-01-01");
// mid-year, and a row nobody has updated for months
assert.equal(parseSheetDay("23-Oct", "2026-10-23"), "2026-10-23");
assert.equal(parseSheetDay("15-Aug", "2026-12-20"), "2026-08-15");
assert.equal(parseSheetDay("15-May", "2026-12-20"), "2026-05-15"); // not next May: a dead row must never become a future one
// a typo a few days ahead stays ahead, so the health check can see it
assert.equal(parseSheetDay("25-Oct", "2026-10-20"), "2026-10-25");
assert.equal(parseSheetDay("20-Nov", "2027-02-01"), "2026-11-20");
// a written year always wins
assert.equal(parseSheetDay("22-Oct-26", "2027-01-01"), "2026-10-22");
assert.equal(parseSheetDay("23-October-2026", "2026-10-23"), "2026-10-23");
assert.equal(parseSheetDay("10/22/2026", "2027-01-01"), "2026-10-22");
// not a date
for (const raw of ["", "-", "12-Foo"]) assert.equal(parseSheetDay(raw, "2027-01-01"), null);

// both readers of the sheet use the shared rule, not the bare current year (they import next/cache, so node cannot load them here)
for (const f of ["releases", "reservoirData"]) {
  const src = readFileSync(new URL(`../lib/${f}.ts`, import.meta.url), "utf8");
  assert.ok(/from "\.\/sheetDay"/.test(src) && !/getFullYear\(\)/.test(src), `lib/${f}.ts dates rows through lib/sheetDay.ts`);
}
console.log("sheet-day: ok");
