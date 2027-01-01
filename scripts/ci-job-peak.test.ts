/**
 * The organisation runs 20 hosted jobs at once: the ceiling of each event, read from the
 * workflows (scripts/ci-job-peak.ts). A new job or a wider matrix that goes past one is red
 * here, before it makes the merge queue wait.
 *
 * @covers GATE-49
 */
import { afterAll, describe, expect, it } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measure } from "./ci-job-peak.ts";

const WORKFLOWS = join(import.meta.dir, "..", ".github", "workflows");

/** Per scenario: every workflow of the event together, and ci.yml alone. */
const BUDGET: Record<string, { all: number; ci: number }> = {
  "PR normal": { all: 6, ci: 3 },
  "PR UI": { all: 7, ci: 4 },
  "PR wide": { all: 16, ci: 10 },
  merge_group: { all: 18, ci: 16 },
  "push main (judged by the queue)": { all: 15, ci: 3 },
  "push main (not judged)": { all: 22, ci: 10 },
  "nightly e2e": { all: 2, ci: 0 },
};

function over(dir: string): string[] {
  return measure(dir).flatMap((row) => {
    const limit = BUDGET[row.scenario]!;
    const ci = row.workflows.ci?.peak ?? 0;
    return [
      ...(row.peak > limit.all ? [`${row.scenario}: ${row.peak} jobs at once, at most ${limit.all}`] : []),
      ...(ci > limit.ci ? [`${row.scenario}: ci.yml holds ${ci}, at most ${limit.ci}`] : []),
    ];
  });
}

const scratch: string[] = [];
afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The workflows with one edit in one file: the edit must change it. */
function mutated(file: string, from: string | RegExp, to: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ci-job-peak-"));
  scratch.push(dir);
  cpSync(WORKFLOWS, dir, { recursive: true });
  const text = readFileSync(join(dir, file), "utf8");
  const next = text.replace(from, to);
  expect(next).not.toBe(text);
  writeFileSync(join(dir, file), next);
  return dir;
}

describe("the jobs of an event fit the machines of the organisation", () => {
  it("every scenario is within its ceiling, and every ceiling has its scenario", () => {
    expect(measure(WORKFLOWS).map((r) => r.scenario).sort()).toEqual(Object.keys(BUDGET).sort());
    expect(over(WORKFLOWS)).toEqual([]);
  });

  it("mutation: the unit suite cut in shards again, red", () => {
    const dir = mutated("ci.yml", "  check:\n", "  check:\n    strategy:\n      matrix:\n        shard: [0, 1, 2, 3, 4, 5, 6, 7]\n");
    expect(over(dir)).toContain("PR normal: ci.yml holds 10, at most 3");
  });

  it("mutation: the night without its cap, red", () => {
    const dir = mutated("e2e-nightly.yml", "      max-parallel: 2\n", "");
    expect(over(dir)).toEqual(["nightly e2e: 4 jobs at once, at most 2"]);
  });

  it("mutation: the empty macOS and Linux legs of the sidecar smoke back, red", () => {
    const dir = mutated("sidecar-smoke.yml", "os: [windows-latest]", "os: [ubuntu-latest, macos-latest, windows-latest]");
    expect(over(dir)).toContain("PR wide: 18 jobs at once, at most 16");
  });
});
