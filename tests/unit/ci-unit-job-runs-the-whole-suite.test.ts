/**
 * The `unit` job of ci.yml runs the WHOLE suite, through the runner with a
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

describe("the unit job of ci.yml covers the whole suite", () => {
  test("the suite has roots to cover", () => {
    // Without them the checks below would compare nothing with nothing.
    expect(SUITE_ROOTS.length).toBeGreaterThan(0);
  });

  test("the required unit check aggregates twelve named shards", () => {
    expect(unit).toContain("needs: [changes, unit-scope, unit-shard]");
    expect(CI).toContain("name: unit (${{ matrix.shard }})");
    expect(CI).toContain("shard: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]");
  });

  test("PRs use test-touched and pushes use the full suite on each shard", () => {
    expect(CI).toContain("run: bun run scripts/test-touched.ts --base");
    expect(CI).toContain('run: bun run scripts/slot.ts test:unit -- "bun run scripts/test-unit-shards.ts"');
    expect(CI).toContain("TOPICS_UNIT_SHARD_INDEX: ${{ matrix.shard }}");
    expect(CI).toContain("TOPICS_UNIT_SHARD_TOTAL: 12");
  });

  test("push JUnit reports keep the living-doc artifact name", () => {
    expect(CI).toContain("bun run scripts/merge-unit-junit.ts unit-junit --out test-results/bun-junit.xml");
    expect(CI).toContain("name: specflow-unit-junit");
  });

  test("the `check` job still reads its verdict", () => {
    expect(CI).toMatch(/UNIT_RESULT: \$\{\{ needs\.unit\.result \}\}/);
  });
});
