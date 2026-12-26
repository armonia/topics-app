/**
 * @covers GATE-40
 */
// On 25/12 `Install Linux webview deps` hung in the merge queue until the tauri job hit its 45 minute
// ceiling (run 51725539654). The step must have its own ceiling, cut off every apt-get and retry once.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { name?: string; run?: string; "timeout-minutes"?: number };
type Doc = { jobs: Record<string, { "timeout-minutes": number; steps: Step[] }> };

const TEXT = readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8");
const job = (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(TEXT).jobs.tauri;
const step = job.steps.find((s) => s.name === "Install Linux webview deps")!;

/** Runs the step's script on stubs; the first `hangs` installs exit 124, as `timeout` does on expiry. */
function run(hangs: number) {
  const dir = mkdtempSync(join(tmpdir(), "webview-deps-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts/ci-apt-drop-microsoft.sh"), "");
  const stubs = {
    // What the step removes as root are real system paths: on a runner whose user has no sudo, running
    // that `rm` for real failed and `bash -e` stopped the step before its first apt-get.
    sudo: '[ "$1" = rm ] && exit 0\nexec "$@"',
    timeout: 'shift 3\nUNDER_TIMEOUT=1 exec "$@"',
    chown: "",
    // The script removes a root-owned file under /var/lib: it exists on our own runners, whose users
    // cannot delete it, so the real `rm` stopped the script before the first apt-get.
    rm: 'case "$*" in *" /var/"*) ;; *) exec /bin/rm "$@" ;; esac',
    dpkg: 'echo "dpkg $*" >> "$LOG"',
    "apt-get": [
      'echo "apt-get $1 ${UNDER_TIMEOUT:-unbounded}" >> "$LOG"',
      `if [ "$1" = install ] && [ "$(grep -c '^apt-get install' "$LOG")" -le ${hangs} ]; then exit 124; fi`,
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(dir, "log");
  // Same shell flags as a `run:` step without `shell:`.
  const r = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, USER: "ci", LOG: log },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  rmSync(dir, { recursive: true, force: true });
  return { code: r.exitCode, calls };
}

const attempt = ["apt-get update 1", "apt-get install 1"];

describe("Install Linux webview deps is bounded and retried once", () => {
  test("the step times out before the job does", () => {
    expect(step["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]);
  });
  test("first attempt succeeds: no retry", () => {
    expect(run(0)).toEqual({ code: 0, calls: attempt });
  });
  test("a hung install: dpkg repaired, second attempt passes", () => {
    expect(run(1)).toEqual({ code: 0, calls: [...attempt, "dpkg --configure -a", ...attempt] });
  });
  test("two hung installs: the step is red", () => {
    const r = run(2);
    expect(r.code).not.toBe(0);
    expect(r.calls).toEqual([...attempt, "dpkg --configure -a", ...attempt]);
  });
});
