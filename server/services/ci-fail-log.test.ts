/** The (fail) rows of a red unit row come from the job that ran the tests, not from the summary job.  @covers KANBAN-15 */
import { describe, expect, test } from "bun:test";
import { citedFiles } from "./same-red-redelivery";
import { failLogExcerpt, redLogRows } from "./ci-fail-log";
import type { GithubJob, GithubPort } from "./ci-evidence";

const job = (id: number, name: string, conclusion: string): GithubJob => ({ id, name, status: "completed", conclusion });
const run = { id: 77, status: "completed", conclusion: "failure" } as never;

// The real shape: `check` only summarises, the `(fail)` rows live in the `gates` job.
const port = (jobs: GithubJob[]) => ({
  jobs: async () => ({ ok: true, value: jobs }),
  failedLog: async (_r: string, id: number) => ({ ok: true, value: id === 2 ? "2026-12-18T10:00:01.1234567Z ##[group]Run bun test\n2026-12-18T10:00:02.1234567Z (fail) spawn-deadline-scan > flags it [3.00ms]" : "2026-12-18T10:00:00.1234567Z unit job of this run: failure" }),
}) as unknown as GithubPort;

describe("redLogRows", () => {
  const outcome = { kind: "fail", run, jobs: [job(1, "check", "failure")], failed: [job(1, "check", "failure")] } as never;

  test("reads the (fail) rows from the job that ran the tests, never from the `check` summary", async () => {
    const rows = await redLogRows(port([job(1, "check", "failure"), job(2, "gates", "failure")]), "o/r", outcome);
    expect(rows).toEqual(["##[group]Run bun test", "(fail) spawn-deadline-scan > flags it [3.00ms]"]);
  });

  test("a run whose only red job is the summary yields no rows", async () => {
    expect(await redLogRows(port([job(1, "check", "failure")]), "o/r", outcome)).toEqual([]);
  });
});

describe("failLogExcerpt", () => {
  test("reads the rows of `gh api .../logs` (timestamp only) and of the tab-prefixed form", () => {
    const tab = String.fromCharCode(9);
    expect(failLogExcerpt("2026-12-18T10:00:02.5Z (fail) a > b [1ms]")).toEqual(["(fail) a > b [1ms]"]);
    expect(failLogExcerpt(["gates", "Unit", "2026-12-18T10:00:02Z (fail) a > b"].join(tab))).toEqual(["(fail) a > b"]);
  });
});

describe("a scan test whose culprits sit above the stack frame", () => {
  const ts = (n: number, row: string) => `2026-12-18T10:00:${String(n).padStart(2, "0")}.1Z ${row}`;
  const body = [
    "(pass) previous > test [1ms]",
    "tests/unit/git-env-nei-test.test.ts:",
    "241 |     expect(offenders).toEqual([]);",
    "error: expect(received).toEqual(expected)",
    "",
    "- Expected  - 0",
    "+ Received  + 6",
    "",
    "- []",
    "+ [",
    '+   "server/routes/tasks-git.own-commits.test.ts (1)",',
    '+   "server/routes/a.test.ts (2)",',
    '+   "server/routes/b.test.ts (1)",',
    '+   "server/routes/c.test.ts (1)",',
    "+ ]",
    "",
    "      at <anonymous> (/repo/tests/unit/git-env-nei-test.test.ts:241:21)",
    "(fail) git env > no test file spawns git without an env [900ms]",
  ].map((r, i) => ts(i, r)).join("\n");

  test("the culprit file reaches the cited files, and the previous test's rows do not", () => {
    const rows = failLogExcerpt(body);
    expect(rows).not.toContain("(pass) previous > test [1ms]");
    expect(citedFiles(rows)).toContain("server/routes/tasks-git.own-commits.test.ts");
  });
});
