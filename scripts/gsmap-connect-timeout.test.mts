// The GSMaP snapshot must give up quickly on a JAXA server that does not answer, and still fail loudly.
// Runs the real script with a stub `curl` first on PATH (no network). Run: node --experimental-strip-types --no-warnings scripts/gsmap-connect-timeout.test.mts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "gsmap-test-"));
try {
  const log = path.join(dir, "args.txt");
  // Records its arguments, then fails the way curl does when the server never answers (exit 28).
  writeFileSync(path.join(dir, "curl"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' "$@" >> "$CURL_LOG"\necho "curl: (28) Failed to connect" >&2\nexit 28\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(here, "gsmap-snapshot.mjs"), path.join(dir, "out")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, CURL_LOG: log, JAXA_FTP_USER: "test-user", JAXA_FTP_PASSWORD: "test-pass" },
  });
  const args = readFileSync(log, "utf8").trim().split("\n");
  const value = (flag: string) => (args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : NaN);

  assert.ok(args.includes("--list-only"), "the listing is the first request");
  assert.ok(value("--connect-timeout") >= 15 && value("--connect-timeout") <= 45, `a dead server is given up within 45 s, a slow one gets at least 15 s (got ${value("--connect-timeout")})`);
  assert.equal(value("--retry"), 2, "still three tries, no more requests to JAXA");
  assert.equal(value("--max-time"), 180, "a slow download keeps its 180 s");
  assert.notEqual(r.status, 0, "an unreachable server still fails the run");
  assert.match(r.stderr, /Failed to connect/, "and the log says why");
  assert.ok(!args.join(" ").includes("test-pass"), "the password never appears on the command line");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("gsmap-connect-timeout: ok");
