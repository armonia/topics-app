/**
 * The `check` job of ci.yml runs the WHOLE suite, through the runner with a
 * process per file, and nothing narrows it.
 *
 * WHY THIS TEST EXISTS. The job used to be cut by suite root into slices, and
 * the roots written in the workflow had to add up to `SUITE_ROOTS`
 * (scripts/test-unit-shards.ts): a root added there and not to the matrix was a
 * folder no pull request ever tested, with every job green. The cut is gone, and
 * the same hole has a new shape: a path or a root pasted after the command would
 * quietly narrow what the job runs (explicit paths REPLACE the default roots),
 * and a `strategy.matrix` brought back would run the suite once per entry.
 * So the job is pinned to one command with no arguments and no matrix.
 * (Eight shards and an aggregator until 01/01/2027: each compiled the test server
 * for 13-18 minutes to run under a minute of tests.)
 *
 * A text scan and not a YAML parse, like the other tests that read ci.yml: the
 * repo has no YAML dependency, and the shape asserted is the one a person edits.
 *
 * @covers GATE-12
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUITE_ROOTS } from "../../scripts/test-unit-shards";

const CI = readFileSync(join(import.meta.dir, "../..", ".github/workflows/ci.yml"), "utf8");

/** The body of one job, from its `  name:` line to the next job. */
function jobBody(name: string): string {
  const from = CI.search(new RegExp(`^ {2}${name}:$`, "m"));
  if (from < 0) throw new Error(`job ${name} not found in ci.yml`);
  const rest = CI.slice(from + 1);
  const next = rest.search(/^ {2}[\w-]+:$/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

const unit = jobBody("unit");

describe("the unit suite of ci.yml runs whole, in one job", () => {
  test("the suite has roots to cover", () => {
    // Without them the checks below would compare nothing with nothing.
    expect(SUITE_ROOTS.length).toBeGreaterThan(0);
  });

  test("one job, no matrix, no shard variables: one machine runs every file", () => {
    expect(unit).not.toContain("strategy:");
    expect(unit).not.toContain("matrix.");
    expect(CI).not.toContain("TOPICS_UNIT_SHARD_INDEX");
    expect(CI).not.toContain("TOPICS_UNIT_SHARD_TOTAL");
  });

  test("PRs use test-touched and every other run the full suite, with nothing after the command", () => {
    expect(unit).toContain('bun run scripts/test-touched.ts --base "origin/${{ github.base_ref }}" --budget=600\n');
    expect(unit).toContain('bun run scripts/slot.ts test:unit -- "bun run scripts/test-unit-shards.ts"\n');
    // A PR too wide to narrow runs whole here too: nothing else would run it.
    expect(unit).not.toContain("--no-full");
  });

  test("push JUnit reports keep the living-doc artifact name", () => {
    expect(unit).toContain("'test-results/bun-junit.xml'");
    expect(unit).toContain("name: specflow-unit-junit");
  });

  test("a failed preparation is a red of the test step, never a skipped one", () => {
    expect(unit).toContain("- name: Unit + integration tests\n        if: ${{ !cancelled() }}");
    expect(unit).toContain('if [ "$PREPARED" != "success" ]; then');
  });

  test("its name on a pull request is never a name of main, and the board reads the verdict from `check`", () => {
    expect(unit).toContain("    name: ${{ github.event_name == 'pull_request' && 'pr-unit' || 'unit' }}\n");
    expect(jobBody("check")).toContain("      - name: Unit + integration tests\n");
    expect(jobBody("check")).toContain("UNIT_RESULT: ${{ needs.unit.result }}");
  });

  test("the job says it prepared its own run, which tells it apart from a summary", () => {
    // The board and the CI scripts read this step name to know that a red `check` is a red of the tests.
    expect(unit).toContain("      - name: Preparation done\n        id: setup\n");
  });
});
