/**
 * Where `check:ink` measures and where it abstains: a self-hosted runner never spends the bench, every other
 * place measures and keeps the one repetition on a red.
 *
 * @covers GATE-04
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "./check-ink-latency";

/** Runs judge() with a fake bench that answers `codes` in order, next to a result file left by an older run. */
function run(runnerEnvironment: string | undefined, codes: number[], args: string[] = [], overloaded = false) {
  const dir = mkdtempSync(join(tmpdir(), "check-ink-"));
  const resultPath = join(dir, "ink-latency.json");
  writeFileSync(resultPath, "{}");
  let measured = 0;
  try {
    const code = judge({ runnerEnvironment, args, resultPath, overloaded: () => overloaded, measure: () => codes[measured++] ?? 0 });
    return { code, measured, resultLeft: existsSync(resultPath) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("check:ink on a self-hosted runner", () => {
  it("does not measure, exits 2 and leaves no result file for check-perf", () => {
    expect(run("self-hosted", [1, 1])).toEqual({ code: 2, measured: 0, resultLeft: false });
  });

  it("still judges what it was explicitly given: --no-run and --stall", () => {
    expect(run("self-hosted", [1], ["--no-run"])).toEqual({ code: 1, measured: 1, resultLeft: true });
    expect(run("self-hosted", [1], ["--stall", "300"])).toEqual({ code: 1, measured: 1, resultLeft: true });
  });
});

describe("check:ink everywhere else", () => {
  for (const env of ["github-hosted", undefined]) {
    it(`${env ?? "no RUNNER_ENVIRONMENT"}: measures, and a red is measured once more`, () => {
      expect(run(env, [0])).toEqual({ code: 0, measured: 1, resultLeft: true });
      expect(run(env, [1, 0])).toEqual({ code: 0, measured: 2, resultLeft: true });
      expect(run(env, [1, 1])).toEqual({ code: 1, measured: 2, resultLeft: true });
      expect(run(env, [2])).toEqual({ code: 2, measured: 1, resultLeft: true });
    });
  }

  it("red twice on an oversubscribed machine is still an abstention", () => {
    expect(run("github-hosted", [1, 1], [], true)).toEqual({ code: 2, measured: 2, resultLeft: false });
  });
});
