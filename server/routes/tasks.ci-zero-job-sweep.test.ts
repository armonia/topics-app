/**
 * @covers LAND-22
 * THE SWEEP ASKS GITHUB TO RUN A ZERO-JOB CI AGAIN, ON THE REAL PROJECTION.
 *
 * `sweepAutoLand` reads its cards through `svc.list`, whose projection drops
 * `checks_json` (server/services/tasks.ts) so that the hottest board feed does
 * not carry it. `ciVerdictMissing` reads exactly that field, so asking it
 * about a row off `svc.list` always answered `false` and the rerun never fired
 * in production (`svc.get` is the one call that still carries `checks`). This
 * file exercises the sweep end to end, through the router, with a fake
 * `ZeroJobRerunPort` standing in for `gh`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import { ZERO_JOB_RERUN_MAX, ZERO_JOB_RERUN_PAUSE_MS, type ZeroJobRerunPort } from "../services/ci-zero-job-rerun";

const CI_PATH = ".github/workflows/ci.yml";

/** The one `github-ci:*` row a dead run leaves: measured nothing, not skipped. */
const NO_VERDICT_ROWS = [
  { name: "gates", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false, tail: "" },
  { name: "github-ci:unit", cmd: "github-ci:unit", ok: false, code: 97, ms: 1, timedOut: false, notMeasured: true, tail: "the CI run finished without any job" },
];

function fakePort(withJobs: boolean): { port: ZeroJobRerunPort; reruns: number[] } {
  const reruns: number[] = [];
  const port: ZeroJobRerunPort = {
    runs: async () => ({ ok: true, value: [{ id: 1, status: "completed", conclusion: "failure", path: CI_PATH }] }),
    jobs: async () => ({ ok: true, value: withJobs ? [{ id: 9 }] : [] }),
    rerun: async (_repo, runId) => { reruns.push(runId); return { ok: true, value: undefined }; },
  };
  return { port, reruns };
}

describe("the sweep asks a zero-job CI to run again (svc.get, not svc.list)", () => {
  let db: Database; let svc: TaskService;
  let sweep: (() => Promise<number>) | null = null;

  beforeEach(() => { db = freshDb(); svc = createTaskService(db); sweep = null; setCiPhaseMode(db, "after"); });
  afterEach(() => { sweep = null; });

  function router(port: ZeroJobRerunPort) {
    return createTasksRouter(makeCtx(db, []), undefined, {
      integrationRepo: async () => "/repo",
      zeroJobRerunRepoName: async () => "armonia/topics-app",
      zeroJobRerunPort: port,
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as Parameters<typeof createTasksRouter>[2]);
  }

  async function cardWithNoVerdict(r: ReturnType<typeof createTasksRouter>): Promise<string> {
    const made = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
    db.prepare(
      "UPDATE tasks SET status='review', delivery_branch='topics/y', delivery_commit='bdfcf0cb', " +
      "checks_state='unknown', checks_json=? WHERE id = ?",
    ).run(JSON.stringify(NO_VERDICT_ROWS), made.id);
    return made.id as string;
  }

  test("a dead run is asked to run again", async () => {
    const { port, reruns } = fakePort(false);
    const r = router(port);
    const id = await cardWithNoVerdict(r);
    await sweep!();
    expect(reruns).toEqual([1]);
    const row = db.prepare("SELECT ci_rerun_tries AS tries FROM tasks WHERE id = ?").get(id) as { tries: number };
    expect(row.tries).toBe(1);
  });

  test("a run that already reported jobs is never re-run", async () => {
    const { port, reruns } = fakePort(true);
    const r = router(port);
    await cardWithNoVerdict(r);
    await sweep!();
    expect(reruns).toEqual([]);
  });

  test("the ceiling holds: six tries in ten minutes, then the sweep stops asking GitHub and asks a person", async () => {
    const { port, reruns } = fakePort(false);
    const r = router(port);
    const id = await cardWithNoVerdict(r);
    // Stand the counter at the ceiling, as if the pause had already elapsed six times.
    db.prepare("UPDATE tasks SET ci_rerun_commit='bdfcf0cb', ci_rerun_tries=?, ci_rerun_at=? WHERE id = ?")
      .run(ZERO_JOB_RERUN_MAX, Date.now() - ZERO_JOB_RERUN_PAUSE_MS - 1, id);
    await sweep!();
    expect(reruns).toEqual([]); // capped: no new GitHub call
    const after = svc.get(id)!.task;
    expect(after.humanAsk).toBeTruthy();
    expect(after.humanAsk).toContain(String(ZERO_JOB_RERUN_MAX));
  });

  test("within the ten-minute pause the sweep does not ask GitHub again", async () => {
    const { port, reruns } = fakePort(false);
    const r = router(port);
    const id = await cardWithNoVerdict(r);
    await sweep!(); // first ask, stamps the clock
    expect(reruns).toEqual([1]);
    await sweep!(); // same card, same minute: too soon
    expect(reruns).toEqual([1]);
    void id;
  });
});
