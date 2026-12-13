/**
 * THE SERVER NEVER INHERITS A STALE BUN_OPTIONS.
 *
 * On 2026-12-04 the live server grew to 28 GB in 2.5 h (swap full, the Mac
 * unusable). Its environment carried `BUN_OPTIONS=--cpu-prof`: a profiling
 * session had put it in `~/.topics-server-env` and taken it out again, but
 * `source` only adds, so the supervisor shell kept it and every relaunch ran
 * under the CPU profiler, which keeps every sampled stack (and the scopes of
 * the sampled closures) until the process exits.
 *
 * Runs the launch block of the supervisor loop, from the `source` to the
 * spawn, with a fake bun that prints the BUN_OPTIONS it received. It does not
 * run `start-prod.sh` itself, for the reasons in start-prod-env-reload.test.ts.
 * @covers BOOT-ENV-01
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRIPT = readFileSync(join(REPO_ROOT, "scripts", "start-prod.sh"), "utf8").split("\n");
const loop = SCRIPT.findIndex((l) => l.includes('while [ "$SHUTTING_DOWN" != 1 ]'));
const start = SCRIPT.findIndex((l, n) => n > loop && l.includes('if [ -f "$HOME/.topics-server-env" ]'));
const end = SCRIPT.findIndex((l, n) => n > start && l.includes("SERVER_PID=$!"));
// Back to the first line of the comment block above the source: a reset placed there belongs to the launch too.
let from = start;
while (from > loop + 1 && /^\s*(#|unset )/.test(SCRIPT[from - 1]!)) from--;
const LAUNCH = SCRIPT.slice(from, end + 1).join("\n");

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function launch(envFile: string, inherited: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), "start-prod-bunopts-")); dirs.push(home);
  writeFileSync(join(home, ".topics-server-env"), envFile);
  const fakeBun = join(home, "bun");
  writeFileSync(fakeBun, '#!/bin/sh\nprintf "%s" "${BUN_OPTIONS-<unset>}" > "$HOME/seen"\n');
  chmodSync(fakeBun, 0o755);
  const script = `pinned_bun() { echo "${fakeBun}"; }\nAPP_DIR="${home}"\nSERVER_PIDFILE="${home}/pid"\n${LAUNCH}\nwait "$SERVER_PID"`;
  const r = Bun.spawnSync(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...inherited } });
  expect(r.exitCode).toBe(0);
  return readFileSync(join(home, "seen"), "utf8");
}

describe("start-prod.sh: BUN_OPTIONS reach the server only while the env file asks", () => {
  it("a BUN_OPTIONS left in the supervisor shell does not reach the server", () => {
    expect(launch("export TOPICS_X=1\n", { BUN_OPTIONS: "--cpu-prof" })).toBe("<unset>");
  });

  it("TOPICS_SERVER_BUN_OPTIONS in the file reaches the server as BUN_OPTIONS", () => {
    expect(launch('export TOPICS_SERVER_BUN_OPTIONS="--cpu-prof"\n', {})).toBe("--cpu-prof");
  });

  it("removed from the file, TOPICS_SERVER_BUN_OPTIONS stops at the next launch", () => {
    expect(launch("export TOPICS_X=1\n", { TOPICS_SERVER_BUN_OPTIONS: "--cpu-prof" })).toBe("<unset>");
  });
});
