// Text of a refused Open-Meteo request for the data-health checks (lib/health.ts checkWeather).
//
// Open-Meteo answers a refusal with JSON such as {"error":true,"reason":"Minutely API request limit exceeded. ..."}. The check used to keep only
// "HTTP 429", so the ensemble outages of December 2026 could not be told apart: a minute, an hour or a day limit each need a different fix.
// The reason goes to Slack, the public issue and /status, so it is one short line without links. Any other body gives the bare status.
// Dependency-free (test: node --experimental-strip-types --no-warnings scripts/open-meteo-error.test.mts).

export const MAX_REASON = 120;

/** "HTTP 429: <reason>", or "HTTP 429" when the body has no usable reason. Never throws. */
export async function openMeteoProblem(res) {
  let reason = "";
  try {
    const j = await res.json();
    if (typeof j?.reason === "string") reason = j.reason.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  } catch {}
  if (reason.length > MAX_REASON) reason = `${reason.slice(0, MAX_REASON - 1).trimEnd()}…`;
  return `HTTP ${res.status}${reason ? `: ${reason}` : ""}`;
}
