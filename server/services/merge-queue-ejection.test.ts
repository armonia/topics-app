/**
 * The ejection evidence reads the merge group of a removed pull request across run pages.
 * @covers LAND-23, LAND-31, LAND-33
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyEjection, decideEjection, failedTestFiles, ghEjectionEvidence } from "../../scripts/lib/ci/merge-queue-ejection";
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

const realJobs = (run: number): GithubJob[] =>
  JSON.parse(readFileSync(join(import.meta.dir, `__fixtures__/merge-group-run-${run}-jobs.json`), "utf8")).jobs;

describe("classifyEjection on a red the summary jobs only add up", () => {
  const jobs = realJobs(50617962556);

  test("run 50617962556: lost runners and a time limit under unit, check and verdict is the infrastructure", () => {
    expect(jobs.filter((j) => j.conclusion === "failure").map((j) => j.name)).toEqual(expect.arrayContaining(["unit", "check", "verdict"]));
    expect(classifyEjection(jobs)).toMatchObject({ kind: "environmental", proven: true });
  });
  test("a failed test in a job under them stays the card's", () => {
    const withTest = jobs.map((j) => j.name !== "unit (1)" ? j
      : { ...j, steps: [{ name: "Unit + integration tests", status: "completed", conclusion: "failure" }] });
    expect(classifyEjection(withTest)).toMatchObject({ kind: "own", job: { name: "unit (1)" } });
  });
  test("a step of the code left unfinished under a failed job is a lost runner", () => {
    const lost: GithubJob = { id: 1, name: "gates", status: "completed", conclusion: "failure",
      steps: [{ name: "Set up job", status: "completed", conclusion: "success" }, { name: "Lint", status: "in_progress", conclusion: "" }] };
    expect(classifyEjection([lost])).toMatchObject({ kind: "environmental", proven: true });
  });
  test("run 50984141443: gates over its time limit under check and verdict", () => {
    expect(classifyEjection(realJobs(50984141443)).kind).toBe("environmental");
  });
  test("a summary red with nothing under it to explain it is still read", () => {
    expect(classifyEjection(jobs.filter((j) => j.name === "unit")).kind).toBe("own");
  });
  test("the summary names are the ones ci.yml uses", () => {
    const ci = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8");
    for (const step of ["Every shard green", "Unit + integration tests", "Gates (typecheck, lint, guard rails, budgets)", "Red when a blocking job failed or was cancelled"]) {
      expect(ci).toContain(`- name: ${step}`);
    }
  });

  const decide = (earlierRed: boolean, asked: number[]) => decideEjection(
    { ok: true, value: { run: { id: 50617962556, html_url: "u" }, jobs, log: async () => null } },
    4837, SHA, "o/r", { earlierRed, enqueue: async (pr) => { asked.push(pr); return { ok: true, value: "" }; } },
  );
  test("an infrastructure fall goes back in the queue once per head", async () => {
    const asked: number[] = [];
    expect(await decide(false, asked)).toMatchObject({ code: "pull-request-waiting-ci", note: expect.stringContaining("rimessa in coda") });
    expect(await decide(true, asked)).not.toHaveProperty("note");
    expect(asked).toEqual([4837]);
  });
});
