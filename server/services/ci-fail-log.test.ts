/** The (fail) rows of a red unit row come from the job that ran the tests, not from the summary job.  @covers KANBAN-15 */
import { describe, expect, test } from "bun:test";
import { redLogRows } from "./ci-fail-log";
import type { GithubJob, GithubPort } from "./ci-evidence";

const TAB = String.fromCharCode(9);
const job = (id: number, name: string, conclusion: string): GithubJob => ({ id, name, status: "completed", conclusion });
const run = { id: 77, status: "completed", conclusion: "failure" } as never;

// The real shape: `check` only summarises, the `(fail)` rows live in the `gates` job.
const port = (jobs: GithubJob[]) => ({
  jobs: async () => ({ ok: true, value: jobs }),
  failedLog: async (_r: string, id: number) => ({ ok: true, value: id === 2 ? ["gates", "Unit tests", "2026-12-18T10:00:02Z (fail) spawn-deadline-scan > flags it [3.00ms]"].join(TAB) : ["check", "Unit + integration tests", "2026-12-18T10:00:00Z unit job of this run: failure"].join(TAB) }),
}) as unknown as GithubPort;

describe("redLogRows", () => {
  const outcome = { kind: "fail", run, jobs: [job(1, "check", "failure")], failed: [job(1, "check", "failure")] } as never;

  test("reads the (fail) rows from the job that ran the tests, never from the `check` summary", async () => {
    const rows = await redLogRows(port([job(1, "check", "failure"), job(2, "gates", "failure")]), "o/r", outcome);
    expect(rows).toEqual(["(fail) spawn-deadline-scan > flags it [3.00ms]"]);
  });

  test("a run whose only red job is the summary yields no rows", async () => {
    expect(await redLogRows(port([job(1, "check", "failure")]), "o/r", outcome)).toEqual([]);
  });
});
