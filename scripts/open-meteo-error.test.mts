// node --experimental-strip-types --no-warnings scripts/open-meteo-error.test.mts   (lib/openMeteoError.mjs, used by lib/health.ts checkWeather)
import { readFileSync } from "node:fs";
import { MAX_REASON, openMeteoProblem } from "../lib/openMeteoError.mjs";

let bad = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const pass = got === want;
  if (!pass) bad++;
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : `\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`}`);
};
const refuse = (body: string, status = 429) => openMeteoProblem(new Response(body, { status }));

eq("minute limit is named", await refuse('{"error":true,"reason":"Minutely API request limit exceeded. Please try again in one minute."}'),
  "HTTP 429: Minutely API request limit exceeded. Please try again in one minute.");
eq("day limit is named", await refuse('{"reason":"Daily API request limit exceeded. Please try again tomorrow.","error":true}'),
  "HTTP 429: Daily API request limit exceeded. Please try again tomorrow.");
eq("an HTML error page gives the bare status", await refuse("<html>Bad gateway</html>", 502), "HTTP 502");
eq("an empty body gives the bare status", await refuse("", 503), "HTTP 503");
eq("a null body gives the bare status", await refuse("null"), "HTTP 429");
eq("a reason that is not text is ignored", await refuse('{"reason":{"a":1}}'), "HTTP 429");
eq("links and line breaks are removed", await refuse('{"reason":"Limit exceeded.\\nSee https://example.com/x?key=1 for plans"}'), "HTTP 429: Limit exceeded. See for plans");
eq("a long reason is cut", (await refuse(JSON.stringify({ reason: "x".repeat(500) }))).length, "HTTP 429: ".length + MAX_REASON);

// lib/health.ts cannot be imported here (next/cache), so check that the weather check really uses it.
const src = readFileSync(new URL("../lib/health.ts", import.meta.url), "utf8");
const body = src.slice(src.indexOf("async function checkWeather"), src.indexOf("one(\"rain\""));
eq("checkWeather reports the reason", body.includes("if (!res.ok) return { ok: false, detail: await openMeteoProblem(res) };"), true);

console.log(bad ? `${bad} FAILED` : "all passed");
process.exit(bad ? 1 : 0);
