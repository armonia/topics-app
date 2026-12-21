/**
 * Whose red threw a pull request out of the merge queue: the runners', or the card's.
 * @covers LAND-23
 */
import { describe, expect, test } from "bun:test";
import type { GithubJob } from "./ci-evidence";
import { classifyMergeGroup, groupRedReport, logTail } from "./merge-group-verdict";
import { parseGroupRuns } from "./merge-queue-graphql";

const job = (name: string, conclusion: string, steps?: Array<[string, string]>): GithubJob =>
  ({ id: name.length, name, status: "completed", conclusion, html_url: `https://gh/job/${name}`, steps: steps?.map(([n, c]) => ({ name: n, status: "completed", conclusion: c })) });
const VERDICT = job("verdict", "failure", [["Red when a blocking job failed or was cancelled", "failure"]]);

describe("classifyMergeGroup", () => {
  test("cancelled and timed out jobs are the runners'", () => {
    expect(classifyMergeGroup([job("gates", "success"), job("e2e (2)", "cancelled"), job("e2e (6)", "timed_out"), VERDICT]))
      .toEqual({ kind: "infra", why: "e2e (2) (cancelled), e2e (6) (timed_out)" });
  });
  test("a Setup Node step that broke is the runners'", () => {
    expect(classifyMergeGroup([job("check", "failure", [["Setup Bun", "success"], ["Setup Node (node-pty native bridge used by server tests)", "failure"]]), VERDICT]).kind).toBe("infra");
  });
  test("a runner lost mid-job (no step of its own failed) is the runners'", () => {
    expect(classifyMergeGroup([job("e2e (6)", "failure", [["Set up job", "success"], ["Run e2e", "cancelled"]]), VERDICT]))
      .toEqual({ kind: "infra", why: "e2e (6) (runner perso)" });
  });
  test("one job red on a gate or a test is the card's, whatever the runners did", () => {
    const got = classifyMergeGroup([job("gates", "failure", [["Setup Node (plan of the PR)", "success"], ["check:demo", "failure"]]), job("e2e (3)", "cancelled"), VERDICT]);
    expect(got).toEqual({ kind: "own", failed: [{ job: expect.objectContaining({ name: "gates" }), step: "check:demo" }] });
  });
  test("the verdict job alone is judged on its own step", () => {
    expect(classifyMergeGroup([job("gates", "success"), VERDICT]).kind).toBe("own");
  });
  test("red with no failed job: nobody can say whose", () => {
    expect(classifyMergeGroup([job("gates", "success"), job("e2e (1)", "skipped")]).kind).toBe("unknown");
  });
});

describe("parseGroupRuns", () => {
  const run = (id: number, pr: number, sha: string, conclusion: string, status = "completed") =>
    ({ id, head_branch: `gh-readonly-queue/main/pr-${pr}-${"b".repeat(40)}`, head_sha: sha.repeat(40), status, conclusion, html_url: `https://gh/runs/${id}` });
  test("the latest completed group of the pull request, only its red workflows", () => {
    const out = JSON.stringify({ workflow_runs: [run(9, 8, "x", "failure"), run(5, 7, "c", "success"), run(4, 7, "c", "failure"), run(3, 7, "a", "failure"), run(10, 7, "d", "", "in_progress")] });
    expect(parseGroupRuns(out, 7)).toEqual({ url: "https://gh/runs/4", sha: "c".repeat(40), ids: [4] });
  });
  test("no group for the pull request: null", () => {
    expect(parseGroupRuns(JSON.stringify({ workflow_runs: [run(9, 17, "x", "failure")] }), 7)).toBeNull();
  });
  test("an answer without runs is unreadable", () => {
    expect(() => parseGroupRuns("{}", 7)).toThrow();
  });
});

describe("report and log", () => {
  test("logTail drops timestamps and blank lines, keeps the end", () => {
    const log = Array.from({ length: 50 }, (_, i) => `2026-12-18T14:50:${String(i).padStart(2, "0")}.1234567Z line ${i}`).join("\n") + "\n\n";
    const tail = logTail(log, 3);
    expect(tail).toBe("line 47\nline 48\nline 49");
  });
  test("the report names job, step, link and log", () => {
    const failed = [{ job: job("gates", "failure"), step: "check:demo" }];
    const text = groupRedReport(7, { url: "https://gh/runs/4", sha: "c".repeat(40), jobs: [] }, failed, "boom");
    expect(text).toContain("PR #7");
    expect(text).toContain('job `gates` allo step "check:demo": https://gh/job/gates');
    expect(text).toContain("boom");
  });
});

describe("the card's own group red goes back to its agent", () => {
  test("landFallout: in_progress with the instruction, never a person's question", async () => {
    const { landFallout } = await import("./task-automerge");
    const fall = landFallout("merge-group-red");
    expect(fall.status).toBe("in_progress");
    expect(fall.resume).toContain("merge queue");
  });
});

describe("mergeQueuePort.mergeGroupRun", () => {
  test("il gruppo fuori dai primi 100 run si trova nelle pagine successive", async () => {
    const { mergeQueuePort } = await import("./merge-queue-graphql");
    const run = (id: number, pr: number, sha: string, conclusion: string) =>
      ({ id, head_branch: `gh-readonly-queue/main/pr-${pr}-${"b".repeat(40)}`, head_sha: sha.repeat(40), status: "completed", conclusion, html_url: `https://gh/runs/${id}` });
    const filler = Array.from({ length: 100 }, (_, i) => run(1000 + i, 99, "x", "success"));
    const pages: Record<string, unknown[]> = { "1": filler, "2": [run(4, 7, "c", "success")] };
    const asked: string[] = [];
    const port = mergeQueuePort((async (argv: string[], _cwd: string, parse: (o: string) => unknown) => {
      asked.push(argv[2]!);
      const page = /&page=(\d+)/.exec(argv[2]!)![1]!;
      return { ok: true, value: parse(JSON.stringify({ workflow_runs: pages[page] ?? [] })) };
    }) as never);
    const got = await port.mergeGroupRun("/tmp", "o/r", 7);
    expect(got.ok && got.value?.sha).toBe("c".repeat(40));
    expect(asked.length).toBe(2);
  });
});
