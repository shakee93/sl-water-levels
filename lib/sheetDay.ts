// Reading dates as the reservoir sources write them, turned into YYYY-MM-DD. Pure, no imports, so a node test can run it
// (test: node --experimental-strip-types --no-warnings scripts/sheet-day.test.mts).
//
// The Irrigation sheet and the Mahaweli PDF date each row "31-Dec", without a year. Using the current year broke on 1 Jan 2027: rows read on
// 31 Dec 2026 became 31 Dec 2027, and a day in the future always passes the "since yesterday" test, so readings several days old stayed on
// the site as current releases and outranked newer bulletins. Rule: a reading is in the past, so a date without a year is its latest occurrence up to
// today. A few days ahead still counts as this year: the sheet is often typed a day early, and a bigger typo must stay visible to the health check
// (lib/sheetFreshness.mjs) instead of turning into a year-old row.

const AHEAD_DAYS = 7;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "23-Oct", "22-Oct-26", "10/22/2026", "23-October-2026" -> YYYY-MM-DD. With no year given: the latest one not more than AHEAD_DAYS after `today` (YYYY-MM-DD, Colombo). */
export function parseSheetDay(raw: string, today: string): string | null {
  const s = raw.trim();
  let m = /^(\d{1,2})[-\s/]([A-Za-z]{3,9})[-\s/,]*(\d{2,4})?$/.exec(s);
  if (m) {
    const mon = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    if (mon < 0) return null;
    const rest = `${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    if (m[3]) return `${Number(m[3]) < 100 ? Number(m[3]) + 2000 : Number(m[3])}-${rest}`;
    const limit = new Date(Date.parse(today) + AHEAD_DAYS * 86_400_000).toISOString().slice(0, 10);
    const year = Number(limit.slice(0, 4));
    return `${year}-${rest}` <= limit ? `${year}-${rest}` : `${year - 1}-${rest}`;
  }
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); // US order, as the IDAT tab writes it
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}
