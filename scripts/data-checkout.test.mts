// The release snapshot's "Check out data branch" step must tell "the data branch does not exist" (git ls-remote exit 2) from
// "GitHub could not be reached" (any other failure). On 19 Dec 2026 ls-remote timed out after 5 minutes, the step read that as
// "no branch", started an empty orphan `data` branch and committed a snapshot into it; only the rejected push stopped it.
// The step's real script is run here with stub git / timeout / sleep on PATH: no network, no repository touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The `run: |` script of the named step, dedented. */
export function stepScript(yamlText: string, stepName: string): string {
  const lines = yamlText.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.ok(at >= 0, `step "${stepName}" found`);
  const runAt = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
  assert.ok(runAt > at && runAt - at < 6, "the step has a run block");
  const indent = lines[runAt].length - lines[runAt].trimStart().length;
  const body: string[] = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.length - l.trimStart().length <= indent) break;
    body.push(l.slice(indent + 2));
  }
  return body.join("\n");
}

const script = stepScript(readFileSync(new URL("../.github/workflows/releases-snapshot.yml", import.meta.url), "utf8"), "Check out data branch");
assert.match(script, /ls-remote/, "the step asks the remote for the data branch");

/** Runs the step; `codes` are the exit codes of successive `git ls-remote` calls (the last one repeats). */
function run(codes: number[]): { status: number | null; calls: string[]; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "data-checkout-"));
  try {
    const log = join(dir, "calls.log");
    writeFileSync(join(dir, "codes"), codes.join("\n") + "\n");
    writeFileSync(join(dir, "git"), `#!/bin/bash
echo "$*" >> "${log}"
if [ "$1" = "ls-remote" ]; then
  n=$(grep -c '^ls-remote' "${log}")
  code=$(sed -n "\${n}p" "${dir}/codes"); [ -z "$code" ] && code=$(tail -1 "${dir}/codes")
  exit "$code"
fi
exit 0
`);
    writeFileSync(join(dir, "timeout"), '#!/bin/bash\nshift\nexec "$@"\n');
    writeFileSync(join(dir, "sleep"), "#!/bin/bash\nexit 0\n");
    for (const f of ["git", "timeout", "sleep"]) chmodSync(join(dir, f), 0o755);
    const r = spawnSync("bash", ["-e", "-c", script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
    return { status: r.status, calls: readFileSync(log, "utf8").trim().split("\n"), out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const has = (calls: string[], re: RegExp) => calls.some((c) => re.test(c));

// GitHub unreachable (128) or the call timed out (124): never a new branch, the run fails and says why
for (const code of [128, 124]) {
  const r = run([code]);
  assert.notEqual(r.status, 0, `exit ${code}: the step fails`);
  assert.ok(!has(r.calls, /--orphan/), `exit ${code}: no orphan data branch is started`);
  assert.ok(!has(r.calls, /^fetch/), `exit ${code}: nothing is fetched`);
  assert.equal(r.calls.filter((c) => c.startsWith("ls-remote")).length, 3, `exit ${code}: three tries`);
  assert.match(r.out, /::error::.*data branch/, `exit ${code}: a clear error line`);
}

// one bad answer, then the branch is there: the normal checkout
{
  const r = run([128, 0]);
  assert.equal(r.status, 0, "a retry that succeeds is a normal run");
  assert.ok(has(r.calls, /^fetch --depth=1 origin data$/) && has(r.calls, /^worktree add archive FETCH_HEAD$/), "the branch is fetched and checked out");
  assert.ok(!has(r.calls, /--orphan/));
}

// the branch exists
{
  const r = run([0]);
  assert.equal(r.status, 0);
  assert.equal(r.calls.filter((c) => c.startsWith("ls-remote")).length, 1, "no retry when the first answer is good");
  assert.ok(has(r.calls, /^fetch --depth=1 origin data$/) && !has(r.calls, /--orphan/));
}

// the branch really is missing (exit 2): the only case that starts one
{
  const r = run([2]);
  assert.equal(r.status, 0);
  assert.ok(has(r.calls, /^worktree add --orphan -b data archive$/), "a missing branch is created");
  assert.ok(!has(r.calls, /^fetch/));
}

console.log("ok data-checkout (release snapshot: network error is not a missing branch)");
