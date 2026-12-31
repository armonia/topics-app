/**
 * The cases of Bun's own tests for area `processes`, one Bun test file at a
 * time: `record_processes.ts` takes what each one hands to the modules and what
 * their dependencies answered, and Rust must answer the same.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml --bin parity_processes
 *   bun test ./native/server-system-around/parity_processes_bun_cases.test.ts
 *
 * @covers RUSTSRV-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "../..");

// Each with the least number of cases it hands over: a recorder that stops
// seeing a module must not pass as parity.
const CASES = "native/server-system-around/cases_processes.test.ts";
const FILES: Record<string, number> = {
  [CASES]: 14,
  "tests/integration/background-shell-service.test.ts": 1,
  "tests/unit/ghost-script.test.ts": 1,
  "tests/unit/pinned-bun-path.test.ts": 1,
  "server/lib/agent-tool-children.test.ts": 100,
  "server/lib/bounded-capture.test.ts": 1,
  "server/lib/bridge-watchdog.test.ts": 1,
  "server/lib/child-weight.test.ts": 1,
  "server/lib/command-background.test.ts": 1,
  "server/lib/command-redirect.test.ts": 40,
  "server/lib/command-services.test.ts": 10,
  "server/lib/lifecycle-losses.test.ts": 10,
  "server/lib/live-terminals.test.ts": 40,
  "server/lib/live-work.test.ts": 5,
  "server/lib/load-top.test.ts": 1,
  "scripts/lib/offload-guard.test.ts": 10,
  "server/lib/run-leftovers.test.ts": 1,
  "server/lib/subagent-remote-decision.test.ts": 5,
  "server/lib/subagent-remote-run.test.ts": 1,
  "server/lib/subagent-remote-spawn.test.ts": 5,
  "server/lib/xpc-attribution.test.ts": 5,
  "server/routes/command-runs.test.ts": 50,
  "server/routes/live-terminals.test.ts": 3,
  "server/routes/terminal.standalone.test.ts": 1,
  "server/services/review-checks-brakes.test.ts": 1,
  "server/services/swap-freeze.log-line.test.ts": 1,
  "server/services/swap-freeze.newest.test.ts": 10,
  "server/services/swap-freeze.rules.test.ts": 3,
  "server/services/swap-freeze.signals.test.ts": 10,
  "server/services/swap-freeze.stale-record.test.ts": 3,
  "server/services/swap-freeze.test.ts": 100,
};

describe("Bun's cases", () => {
  for (const [file, least] of Object.entries(FILES)) {
    test(file, async () => {
      const dir = mkdtempSync(join(tmpdir(), "bun-cases-"));
      const report = join(dir, "report.json");
      try {
        const run = Bun.spawn([process.execPath, "test", "--timeout", "120000", "--preload", "./native/server-system-around/record_processes.ts", `./${file}`], {
          cwd: repo, stdout: "pipe", stderr: "pipe", env: { ...process.env, PARITY_REPORT: report, TZ: "Europe/Rome", ...(file === CASES ? { HOME: join(dir, "home"), PARITY_HOME: join(dir, "home") } : {}) },
        });
        const [log, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
        expect({ code, log: code === 0 ? "" : log.slice(-3000) }).toEqual({ code: 0, log: "" });
        const { recorded, mismatches, total } = JSON.parse(readFileSync(report, "utf8"));
        expect({ total, mismatches: mismatches.slice(0, 3) }).toEqual({ total: 0, mismatches: [] });
        expect(Object.values(recorded as Record<string, number>).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(least);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
