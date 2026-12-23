/**
 * The ejection evidence reads the merge group of a removed pull request across run pages.
 * @covers LAND-23, LAND-31
 */
import { describe, expect, test } from "bun:test";
import { classifyEjection, failedTestFiles, ghEjectionEvidence } from "./merge-queue-ejection";
import type { GithubJob } from "./ci-evidence";

const SHA = "a".repeat(40);
const mk = (id: number, pr: number, created: string) => ({ id, html_url: `u${id}`, head_branch: `gh-readonly-queue/main/pr-${pr}-${SHA}`, created_at: created });

describe("ghEjectionEvidence", () => {
  test("finds the group run of the PR when a busy queue pushed it to page 2", async () => {
    const seen: number[] = [];
    const run = async (argv: string[]) => {
      const url = argv[2];
      // `per_page=100` contains "page=100": match the page parameter alone.
      const page = Number(/[&?]page=(\d+)/.exec(url)?.[1] ?? 1);
      if (url.includes("/jobs")) return { code: 0, out: JSON.stringify({ jobs: [] }), err: "" };
      seen.push(page);
      const runs = page === 1
        ? Array.from({ length: 100 }, (_, i) => mk(1000 + i, 7, "2026-12-10T09:00:00Z"))
        : [mk(555, 42, "2026-12-10T08:00:00Z")];
      return { code: 0, out: JSON.stringify({ workflow_runs: runs }), err: "" };
    };
    const evidence = await ghEjectionEvidence(run)("/tmp", "o/r", 42, "2026-12-10T10:00:00Z");
    expect(evidence.ok).toBe(true);
    if (evidence.ok) expect(evidence.value.run?.id).toBe(555);
    expect(seen).toEqual([1, 2]);
  });
});

// Lines of job 157537621810 (run 51025892179), as `gh run view --log-failed` prints them.
const SHARD_LOG = `unit (4)\tUnit + integration tests\t2026-12-22T10:05:57.7778532Z riproduci: bun test --timeout 30000 tests/integration/subagent-tool-standard.test.ts
unit (4)\tUnit + integration tests\t2026-12-22T10:05:57.7782356Z   ✗ tests/integration/subagent-tool-standard.test.ts › one result per turn > a Reload mid-turn reports the open turn as stopped`;

describe("classifyEjection on a suspected flaky test", () => {
  const job = (id: number, name: string, step: string): GithubJob => ({ id, name, status: "completed", conclusion: "failure",
    steps: [{ name: "Set up job", status: "completed", conclusion: "success" }, { name: step, status: "completed", conclusion: "failure" }] });
  const jobs = [job(1, "unit (4)", "Unit + integration tests"), job(2, "unit", "Every shard green"), job(3, "verdict", "Red when a blocking job failed")];
  const failedTests = failedTestFiles(SHARD_LOG);
  const facts = { failedTests, touched: ["scripts/ci-budget.sh"], greenOnPr: true, earlierRed: false };

  test("reads the failed test file from the shard summary", () => {
    expect(failedTests).toEqual(["tests/integration/subagent-tool-standard.test.ts"]);
  });
  test("first red on a test the PR does not touch, green on the PR: retry once", () => {
    expect(classifyEjection(jobs, facts)).toMatchObject({ kind: "retry", step: "Unit + integration tests", tests: failedTests });
  });
  test("second red: the card's, as before", () => {
    expect(classifyEjection(jobs, { ...facts, earlierRed: true }).kind).toBe("own");
  });
  test("a touched test, a red PR, or a red naming no test: the card's", () => {
    expect(classifyEjection(jobs, { ...facts, touched: failedTests }).kind).toBe("own");
    expect(classifyEjection(jobs, { ...facts, greenOnPr: false }).kind).toBe("own");
    expect(classifyEjection(jobs, { ...facts, failedTests: [] }).kind).toBe("own");
  });
});
