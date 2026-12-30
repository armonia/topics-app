/**
 * RELEASE-SMOKE-01: the sidecar smoke exits with its verdict, not with its cleanup.
 *
 * @covers RELEASE-SMOKE-01
 *
 * Runs the real script with a stand-in binary (`SMOKE_BIN`), a fake `curl` for the
 * answers and a fake `rm` that refuses the temp dir the way Windows refuses a
 * still-locked .exe.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "build-server-sidecar.sh");

let dir: string;

function fake(name: string, body: string): string {
  const path = join(dir, "bin", name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "smoke-cleanup-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "tmp"));
  fake("curl", `
out=""; fmt=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -w) fmt="$2"; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
code=200
case "$url" in */api/terminal/sessions) code="\${SESSIONS_CODE:-503}" ;; esac
case "$url" in */recorder.js) echo "recorder" > "$out" ;; esac
[ -z "$fmt" ] || printf '%s' "$code"`);
  // On macOS `mktemp -d` ignores TMPDIR: the folder would be made elsewhere and the fake `rm` never asked.
  fake("mktemp", `exec /usr/bin/mktemp -d "$TMPDIR/smoke.XXXXXX"`);
  // Refuses the smoke's temp dir for the first BUSY_TIMES calls.
  fake("rm", `
case "$*" in
  "-rf $TMPDIR/"*)
    echo x >> "$RM_CALLS"
    if [ "$(wc -l < "$RM_CALLS")" -le "$BUSY_TIMES" ]; then
      echo "rm: cannot remove '$2': Device or resource busy" >&2
      exit 1
    fi ;;
esac
PATH="$REAL_PATH" exec rm "$@"`);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function smoke(opts: { busyTimes: number; binary?: string; sessionsCode?: string }) {
  const binary = fake("sidecar", opts.binary ?? `
[ "\${1:-}" = "--census-worker-selftest" ] && exit 0
echo "All migrations applied"
exec sleep 30`);
  const run = Bun.spawnSync(["bash", SCRIPT, "smoke"], {
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      REAL_PATH: process.env.PATH ?? "",
      TMPDIR: join(dir, "tmp"),
      SMOKE_BIN: binary,
      TOPICS_SERVER_PROGRAM: "bun",
      SESSIONS_CODE: opts.sessionsCode ?? "503",
      BUSY_TIMES: String(opts.busyTimes),
      RM_CALLS: join(dir, "rm-calls"),
    },
  });
  const work = Bun.spawnSync(["ls", "-A", join(dir, "tmp")]).stdout.toString().trim();
  const calls = existsSync(join(dir, "rm-calls")) ? readFileSync(join(dir, "rm-calls"), "utf8").trim().split("\n").length : 0;
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString(), work, calls };
}

describe("RELEASE-SMOKE-01: the smoke exits with its verdict, not with its cleanup", () => {
  test("a temp dir busy for a moment is removed on a later try", () => {
    const run = smoke({ busyTimes: 2 });
    expect(run.out).toContain("[smoke] OK");
    expect(run.code).toBe(0);
    expect(run.calls).toBe(3);
    expect(run.work).toBe("");
  });

  test("a temp dir that stays busy is left behind and the passed smoke stays passed", () => {
    const run = smoke({ busyTimes: 1000 });
    expect(run.out).toContain("[smoke] OK");
    expect(run.code).toBe(0);
    expect(run.err).toContain("left behind");
    expect(run.work).not.toBe("");
  }, 20_000);

  test("a binary already gone at cleanup does not fail a passed smoke", () => {
    const run = smoke({ busyTimes: 0, binary: `echo "All migrations applied"` });
    expect(run.out).toContain("[smoke] OK");
    expect(run.code).toBe(0);
  });

  test("a failed smoke stays failed when its temp dir is busy", () => {
    const run = smoke({ busyTimes: 2, sessionsCode: "200" });
    expect(run.out).toContain("[smoke] FAIL");
    expect(run.code).toBe(1);
  });
});
