/**
 * A CI THAT GAVE NO VERDICT HOLDS THE LAND.  @covers LAND-22
 *
 * On 29/11/2026 GitHub Actions answered every run of this repository with zero
 * jobs. The card's three `github-ci:*` rows came back not measured, its verdict
 * was `unknown`, and on a board in `after` mode (the default, where an approve
 * IS the merge) one branch reached main 73 seconds after the approve with
 * nothing having measured it: the only state any gate looked at was `fail`.
 *
 * The question in this file: WHICH gesture lands with the CI silent. None of
 * them, unless it says so (`force`, the "anyway" button, "Landa e pubblica").
 * And what must NOT change: a `superseded` approval closes without merging, the
 * card repairing a red main lands (it exists because that CI is broken), the
 * `before` mode enters its phase, `running` keeps waiting and `pass` lands.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import { createTaskService } from "../services/tasks";

/** The three rows the board declares: one local command plus two CI evidence rows. */
const CHECKS = [{ name: "gates", cmd: "true" }, { name: "unit-ci", cmd: "github-ci:unit" }, { name: "gates-ci", cmd: "github-ci:gates" }];
const localGreen = { name: "gates", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false, tail: "" };
/** What a run that closed with zero jobs leaves on the card: a row that measured nothing. */
const ciSilent = (cmd: string) => ({
  name: cmd, cmd, ok: false, code: 97, ms: 1, timedOut: false, notMeasured: true, transient: true,
  tail: "the CI run finished without any job",
});
const NO_VERDICT = [localGreen, ciSilent("github-ci:unit"), ciSilent("github-ci:gates")];

describe("the land with the CI without a verdict", () => {
  let db: Database; let broadcasts: unknown[]; let merges: string[];
  let router: ReturnType<typeof createTasksRouter>; let sweep: () => Promise<number>;

  const settle = () => new Promise((r) => setTimeout(r, 60));

  beforeEach(() => {
    db = freshDb(); broadcasts = []; merges = [];
    setCiPhaseMode(db, "after");
    db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('pX', ?, 1)",
      [JSON.stringify(CHECKS)]);
    db.run("INSERT INTO topics (id) VALUES ('top-1')");
    router = newRouter();
  });

  function newRouter(collectMs?: number) {
    const autoMerge = {
      tryMerge: async (taskId: string) => { merges.push(taskId); return { status: "nothing" }; },
      buildClient: async () => ({ code: 0, stderr: "" }),
    };
    return createTasksRouter(makeCtx(db, broadcasts), undefined, {
      autoMerge,
      // Any of the two makes the board's CI mode readable (`boardCiMode`): without one it is `off`.
      integrationMeasure: async (_p: string, ids: string[]) => ({ measured: ids, conflicts: [], verdict: "pass", commit: "bdfcf0cb" }),
      ...(collectMs === undefined ? {} : {
        // What the queue needs to measure the integration commit and land on its green.
        integrationCollectMs: collectMs,
        taskCheckoutRef: async () => ({ cwd: tmpdir(), commit: "bdfcf0cb" }),
        realignForChecks: async () => ({ ok: true, note: null }),
        taskDeliveryRef: async () => ({ branch: "topics/y", commit: "bdfcf0cb", repoPath: "/repo" }),
        integrationFilesBetween: async () => [],
        confirmLandedOnMain: async () => true,
      }),
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as unknown as Parameters<typeof createTasksRouter>[2]);
  }

  async function card(opts: { state: string | null; rows: unknown[] | null; key?: string }): Promise<string> {
    const made = await (await call(router, "POST", "/api/boards/pX/tasks", { text: `card ${merges.length}-${Math.random()}` }))!.json();
    db.prepare(
      "UPDATE tasks SET assigned_topic_id='top-1', status='review', delivery_branch='topics/y', delivery_commit='bdfcf0cb', " +
      "checks_state=?, checks_json=?, claude_task_id=? WHERE id = ?",
    ).run(opts.state, opts.rows ? JSON.stringify(opts.rows) : null, opts.key ?? null, made.id);
    return made.id as string;
  }

  const thread = (id: string) =>
    (db.prepare("SELECT content FROM task_comments WHERE task_id = ?").all(id) as Array<{ content: string }>)
      .map((c) => c.content).join("\n");
  const statusOf = (id: string) =>
    (db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string }).status;

  test("POST .../land holds it: nothing merged, the note says the CI has to answer", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await settle();
    expect(merges).toEqual([]);
    expect(thread(id)).toContain("CI senza verdetto");
    expect(statusOf(id)).toBe("review");
  });

  test("an approve holds it too: in `after` mode an approve IS the merge, and the decision is kept", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" });
    await settle();
    expect(merges).toEqual([]);
    expect(thread(id)).toContain("CI senza verdetto");
    // The decision to land is kept, so the card lands by itself once a verdict comes.
    const kept = db.prepare("SELECT land_intent AS who FROM tasks WHERE id = ?").get(id) as { who: string | null };
    expect(kept.who).toBe("human");
  });

  test("dragging it into Done does not merge, and does not close it either: it stays in review and lands on a green", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "done" });
    await settle();
    expect(merges).toEqual([]);
    expect(thread(id)).toContain("CI senza verdetto");
    expect(statusOf(id)).toBe("review");
    // The CI answers green: the kept decision lands the card, it is not left closed with the code off main.
    db.prepare("UPDATE tasks SET checks_state='pass', checks_commit='bdfcf0cb', checks_json=? WHERE id = ?").run(JSON.stringify(CHECKS.map((c) => ({ ...localGreen, name: c.name, cmd: c.cmd }))), id);
    await sweep();
    await settle();
    expect(merges).toEqual([id]);
  });

  test("`force` lands it: the explicit gesture is the way through", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, { force: true });
    await settle();
    expect(merges).toEqual([id]);
  });

  test("the hold points at «Landa comunque», the gesture that merges, never at «Approva comunque»", async () => {
    // The note on a held card names «Landa comunque»: the gesture whose whole meaning is the merge.
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "done" });
    await settle();
    expect(thread(id)).toContain("«Landa comunque»");
    expect(thread(id)).not.toMatch(/fondere comunque, usa «Approva comunque»/);
    const held = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${held}/land`, {});
    await settle();
    expect(thread(held)).toContain("«Landa comunque»");
    // The approve with `force` starts the land (it never closes the card with the code off main).
    const approved = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${approved}/review`, { decision: "approve", force: true });
    await settle();
    expect(merges).toContain(approved);
    expect(createTaskService(db).get(approved)!.task.status).toBe("review");
    expect(thread(approved)).not.toMatch(/fondere comunque, usa «Approva comunque»/);
    // The gesture the note names does merge.
    await call(router, "POST", `/api/boards/pX/tasks/${held}/land`, { force: true });
    await settle();
    expect(merges).toContain(held);
  });

  test("`before` mode: dragging into Done is not held by the silent-CI hold, the CI phase takes it", async () => {
    setCiPhaseMode(db, "before");
    router = newRouter();
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "done" });
    await settle();
    expect(thread(id)).not.toContain("CI senza verdetto");
    // The branch is not on main, so the PATCH no longer closes the card: it stays in review
    // and the land is queued for the CI phase (`done_branch_not_on_main` otherwise).
    expect(statusOf(id)).toBe("review");
    expect(db.prepare("SELECT land_intent AS who FROM tasks WHERE id = ?").get(id)).toEqual({ who: "human" });
  });

  test("a `superseded` approval closes the card without merging, as before", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve", superseded: true });
    await settle();
    expect(merges).toEqual([]);
    expect(statusOf(id)).toBe("done");
    expect(thread(id)).not.toContain("CI senza verdetto");
  });

  test("the card repairing a red main lands: waiting for that CI would wait on itself", async () => {
    const id = await card({ state: "unknown", rows: NO_VERDICT, key: "main-ci-red:pX:abc1234" });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await settle();
    expect(merges).toEqual([id]);
  });

  test("`before` mode is untouched: the card enters the CI phase instead of merging", async () => {
    setCiPhaseMode(db, "before");
    router = newRouter();
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await settle();
    expect(merges).toEqual([]);
    expect(thread(id)).toContain("Fase CI");
    expect(thread(id)).not.toContain("CI senza verdetto");
  });

  test("`before` mode lands on the integration commit's green, with the pre-review rows still silent", async () => {
    setCiPhaseMode(db, "before");
    router = newRouter(0);
    const id = await card({ state: "unknown", rows: NO_VERDICT });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" });
    await new Promise((r) => setTimeout(r, 300));
    expect(merges).toEqual([id]);
  });

  test("a bar still running keeps its own sentence, and a green one lands", async () => {
    const running = await card({ state: "running", rows: [localGreen] });
    await call(router, "POST", `/api/boards/pX/tasks/${running}/land`, {});
    await settle();
    expect(merges).toEqual([]);
    expect(thread(running)).toContain("Misura in corso");

    const green = await card({ state: "pass", rows: [localGreen] });
    await call(router, "POST", `/api/boards/pX/tasks/${green}/land`, {});
    await settle();
    expect(merges).toEqual([green]);
  });

  test("`unknown` with no CI row of its own is the old hole and stays open: the rows are all there", async () => {
    // A local command that timed out leaves `unknown` with every declared local row present. That is
    // the case this change does NOT touch: no CI row claims a missing verdict, so the land goes on.
    const id = await card({ state: "unknown", rows: [{ ...localGreen, ok: false, code: null, timedOut: true }] });
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await settle();
    expect(merges).toEqual([id]);
  });
});
