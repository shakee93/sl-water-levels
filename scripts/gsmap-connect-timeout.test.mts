// The GSMaP snapshot must give up quickly on a JAXA server that does not answer, and say so (exit 75, which the workflow turns into a warning).
// Checked for both places it can read from: JAXA's HTTPS mirror (the default since 28 Dec 2026, no login) and the FTP (GSMAP_BASE=ftp://..., with login).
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
  // Records its arguments and its stdin (the config that carries the login), then fails the way curl does when the server never answers (exit 28).
  writeFileSync(path.join(dir, "curl"), `#!/bin/sh\ncat >> "$CURL_STDIN"\nprintf '%s\\n' "$@" >> "$CURL_LOG"\necho "curl: (28) Failed to connect" >&2\nexit 28\n`, { mode: 0o755 });

  for (const { name, base, url, ftp } of [
    { name: "https", base: "", url: "https://ghrsst.jaxa.jp/nrt/gsmap/rainmap/now/latest/", ftp: false },
    { name: "ftp", base: "ftp://hokusai.eorc.jaxa.jp", url: "ftp://hokusai.eorc.jaxa.jp/now/latest/", ftp: true },
  ]) {
    const log = path.join(dir, `${name}-args.txt`), stdin = path.join(dir, `${name}-stdin.txt`);
    const r = spawnSync(process.execPath, [path.join(here, "gsmap-snapshot.mjs"), path.join(dir, `${name}-out`)], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, CURL_LOG: log, CURL_STDIN: stdin, GSMAP_BASE: base, JAXA_FTP_USER: "test-user", JAXA_FTP_PASSWORD: "test-pass" },
    });
    const args = readFileSync(log, "utf8").trim().split("\n");
    const value = (flag: string) => (args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : NaN);

    assert.equal(args.at(-1), url, `${name}: the listing is the first request, and the only one once it fails`);
    assert.equal(args.filter((a) => a.includes("://")).length, 1, `${name}: nothing else is requested from a dead server`);
    assert.equal(args.includes("--list-only"), ftp, `${name}: --list-only is for the FTP; the HTTPS mirror returns an HTML index`);
    assert.ok(value("--connect-timeout") >= 15 && value("--connect-timeout") <= 45, `${name}: a dead server is given up within 45 s, a slow one gets at least 15 s (got ${value("--connect-timeout")})`);
    assert.equal(value("--retry"), 2, `${name}: still three tries, no more requests to JAXA`);
    assert.equal(value("--max-time"), 180, `${name}: a slow download keeps its 180 s`);
    assert.equal(r.status, 75, `${name}: an unreachable server exits 75, so the workflow warns instead of failing`);
    assert.match(r.stderr, /Failed to connect/, `${name}: and the log says why`);
    assert.ok(!args.join(" ").includes("test-pass"), `${name}: the password never appears on the command line`);
    assert.equal(readFileSync(stdin, "utf8").includes("test-pass"), ftp, `${name}: the login goes to the FTP and never to the HTTPS mirror`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("gsmap-connect-timeout: ok");
