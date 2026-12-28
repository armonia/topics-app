/**
 * The `github-ci:*` rows read the «Rust server» run of the commit too: a row is
 * not green while that run is not.
 *
 * @covers KANBAN-76
 */
import { describe, expect, test } from "bun:test";
import { E2E_CI_CHECK, GATES_CI_CHECK, UNIT_CI_CHECK } from "../../shared/board";
import { awaitCiEvidence, GATES_STEPS, readCiEvidence, UNIT_STEP, type GithubJob, type GithubRun } from "./ci-evidence";
import { SHA, checkJob, fakeClock, fakePort, green, input, job, run, step } from "./ci-evidence.testkit";

const rustRun = (conclusion: string | null, over: Partial<GithubRun> = {}) =>
  run({ id: 77, path: ".github/workflows/server-rs.yml", status: conclusion ? "completed" : "in_progress", conclusion, html_url: "https://github.com/o/r/actions/runs/77", ...over });
const gates = job("gates", "success", { steps: Object.values(GATES_STEPS).map((name) => step(name, "success")) });
const ciJobs = [...green, checkJob("success", { status: "completed", conclusion: "success" }), gates, job("build", "success")];
const rows = [E2E_CI_CHECK, UNIT_CI_CHECK, GATES_CI_CHECK, { name: "build-ci", cmd: "github-ci:build" }];
const redContract: GithubJob[] = [job("build (ubuntu-latest)", "success"), job("contract (with-bun)", "failure")];

describe.each(rows)("the $cmd row and the Rust server run", (check) => {
  const read = (rust: GithubRun | null, rustJobs: GithubJob[] = []) =>
    readCiEvidence(check, SHA, rust ? [run(), rust] : [run()], ciJobs, new Map(rust ? [[rust.id, rustJobs]] : []));

  test("cancelled: not measured", () => {
    expect(read(rustRun("cancelled")).kind).toBe("notMeasured");
  });
  test("red: fail, with the Rust jobs", () => {
    const got = read(rustRun("failure"), redContract);
    expect(got.kind === "fail" && got.failed.map((j) => j.name)).toEqual(["contract (with-bun)"]);
  });
  test("in progress: pending", () => {
    expect(read(rustRun(null)).kind).toBe("pending");
  });
  test("passed, or no Rust run: pass", () => {
    expect(read(rustRun("success")).kind).toBe("pass");
    expect(read(null).kind).toBe("pass");
  });
});

describe("the wait of the rows", () => {
  const jobs = async (_repo: string, runId: number) => ({ ok: true as const, value: runId === 77 ? redContract : ciJobs });
  const wait = async (rust: () => GithubRun) => {
    const { port, calls } = fakePort({ runs: async () => ({ ok: true, value: [run(), rust()] }), jobs });
    const [row] = await awaitCiEvidence({ ...input, checks: [UNIT_CI_CHECK] }, { port, ...fakeClock(), stopping: () => false });
    return { row: row!, calls };
  };

  test("a cancelled Rust run is the one run again, and the round waits for its new attempt", async () => {
    let reads = 0;
    const { row, calls } = await wait(() => (++reads < 4 ? rustRun("cancelled") : rustRun("success", { run_attempt: 2 })));
    expect(calls.rerun).toEqual([77]);
    expect(row.ok).toBe(true);
  });

  test("a red Rust run is a red row that names its job and its run", async () => {
    const { row, calls } = await wait(() => rustRun("failure"));
    expect(row.ok).toBe(false);
    expect(row.tail).toContain("Rust server red on the pull request CI: contract (with-bun)");
    expect(row.tail).toContain("actions/runs/77");
    expect(row.tail).not.toContain(UNIT_STEP);
    expect(calls.rerun).toEqual([]);
  });

  test("a Rust run that never ends is not a green", async () => {
    const { row } = await wait(() => rustRun(null));
    expect(row.ok).toBe(false);
    expect(row.notMeasured).toBe(true);
  });
});
