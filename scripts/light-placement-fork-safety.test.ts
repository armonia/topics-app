/**
 * The repository is PUBLIC: a pull request from a fork must never reach a runner
 * of ours. `hcloud` already carries that guard in its `if:`; this is the same
 * check for `light-placement` (the decider for changes, unit, gates, gates-2,
 * growth, check, client-bundle, living-doc and the ubuntu leg of process-groups
 * and tauri), read statically off ci.yml rather than trusted by eye.
 *
 * Two ways this is wrong and only shows up in production, never in a green run:
 *   1. the `if:` guard is missing or weakened (every fork PR gets the label),
 *   2. a job uses the label in `runs-on` without declaring `needs: light-placement`
 *      (the output is empty by construction, so it silently falls back to GitHub
 *      today, but a rename or a reordering could resurrect the hole unnoticed).
 *
 * A third way is a silent skip, not a fork hole: a job that needs light-placement
 * and carries no status function in its `if:` (bare `success()`) skips itself on a
 * fork PR and whenever the pool is switched off, instead of falling back to GitHub.
 *
 * @covers GATE-25
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CI_YAML = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
const FORK_GUARD = "github.event.pull_request.head.repo.full_name == github.repository";

// Top-level jobs are at exactly two spaces of indent, named `<name>:` at the start of
// the line. Slices the text from one job's header to the next (or EOF).
function jobBody(name: string): string {
  const start = CI_YAML.search(new RegExp(`^  ${name}:\\s*$`, "m"));
  expect(start, `job "${name}" not found in ci.yml`).toBeGreaterThanOrEqual(0);
  const rest = CI_YAML.slice(start + 1);
  const next = rest.search(/^  [a-zA-Z0-9_-]+:\s*$/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

// Every top-level job name, in file order.
function allJobNames(): string[] {
  const jobsStart = CI_YAML.indexOf("\njobs:\n");
  const body = CI_YAML.slice(jobsStart);
  return [...body.matchAll(/^  ([a-zA-Z0-9_-]+):\s*$/gm)].map((m) => m[1]);
}

/** Every job of ci.yml placed by light-placement. */
const LIGHT_JOBS = ["changes", "check", "gates", "gates-2", "living-doc", "process-groups", "tauri"];

describe("light-placement never reaches a fork PR", () => {
  it("hcloud and light-placement both gate self-hosted on a push or a same-repo pull request", () => {
    for (const job of ["hcloud", "light-placement"]) {
      const body = jobBody(job);
      const ifLine = body.match(/^\s*if:\s*\$\{\{(.*)\}\}\s*$/m);
      expect(ifLine, `job "${job}" has no if: condition`).not.toBeNull();
      // hcloud books the node for pushes to main only, which is stricter than the fork guard.
      const pushOnly = job === "hcloud" && ifLine![1].includes("github.event_name == 'push'") && !ifLine![1].includes("pull_request");
      if (!pushOnly) expect(ifLine![1]).toContain(FORK_GUARD);
    }
  });

  it("every job whose runs-on reads light-placement's label depends on it", () => {
    const jobs = allJobNames();
    const checked: string[] = [];
    for (const job of jobs) {
      if (job === "light-placement") continue;
      const body = jobBody(job);
      if (!body.includes("needs.light-placement.outputs.label")) continue;
      checked.push(job);
      const needsLine = body.match(/^\s*needs:\s*(.*)$/m);
      expect(needsLine, `job "${job}" uses light-placement's label with no needs:`).not.toBeNull();
      expect(needsLine![1]).toContain("light-placement");
    }
    // The light jobs, by name: a regression that strips a reference would pass
    // this test for the wrong reason.
    expect(checked.sort()).toEqual(LIGHT_JOBS);
  });

  it("every job that needs light-placement carries a status function in its if:, never a bare success()", () => {
    const jobs = allJobNames();
    const checked: string[] = [];
    for (const job of jobs) {
      if (job === "light-placement") continue;
      const body = jobBody(job);
      const needsLine = body.match(/^\s*needs:\s*(.*)$/m);
      if (!needsLine || !needsLine[1].includes("light-placement")) continue;
      checked.push(job);
      const ifLine = body.match(/^\s*if:\s*\$\{\{(.*)\}\}\s*$/m);
      expect(ifLine, `job "${job}" needs light-placement but has no if:`).not.toBeNull();
      expect(ifLine![1]).toMatch(/\b(cancelled|success|failure|always)\(\)/);
    }
    expect(checked.sort()).toEqual(LIGHT_JOBS);
  });
});
