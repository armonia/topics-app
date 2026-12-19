/**
 * @covers LAND-16
 * AN ORPHAN `running` ATTEMPT DOES NOT HOLD AN APPROVED CARD OUT OF THE CI PHASE.
 *
 * Cards 4cc0e199 and 0e3bf737 (18/12): each carried a `task_attempts` row still
 * `running` hours after its turn had ended. `cardTurnIsLive` read the row as a live
 * turn, `stillWanted` answered no and the queue dropped the card every sweep
 * (logged as "removed from the CI phase: no longer wanted by the queue"). An attempt counts as a
 * live turn only when its session has a turn in progress: red if `cardTurnIsLive`
 * goes back to trusting the row's state.
 *
 * Also: a delivery entering review closes the card's orphan attempts, with an outcome
 * and an end time, and leaves one whose session is still live to its own turn end.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { createTaskAttemptStore } from "../services/task-attempts";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const MERGED = {
  status: "merged", commit: "a5f83e0e", branch: "topics/ci", repoPath: "/repo",
  touchedClient: false, touchedServer: true, touchedNative: false,
  landedNotLive: false, checkoutBranch: "main", deliveryDrift: null, realigned: null,
};

describe("orphan running attempts and the CI phase", () => {
  let db: Database; let svc: TaskService;
  let measured: string[][];
  /** Session keys with a turn in progress right now. */
  let liveSessions: Set<string>;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-ci-orphan-"));
  const commit = "abc1234";

  beforeEach(() => {
    db = setCiPhaseMode(freshDb(), "before"); svc = createTaskService(db);
    measured = []; liveSessions = new Set();
  });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function setup(beforeDelivery?: (id: string) => void) {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      hasLiveTurn: (sk: string) => liveSessions.has(sk),
      taskCheckoutRef: async () => ({ cwd, commit }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/ci", commit, repoPath: "/repo" }),
      ownCommitFiles: async () => [{ path: "server/x.ts", added: false }],
      deliveryFiles: async () => ["server/x.ts"],
      deliveryReferenced: async () => [],
      integrationCollectMs: 0,
      integrationFilesBetween: async () => [],
      integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => {
        measured.push(ids);
        return { measured: ids, conflicts: [], verdict: "pass", commit: "1ae9ca7e" };
      },
      autoMerge: {
        tryMerge: async () => MERGED,
        buildClient: async () => ({ code: 0, stderr: "" }),
      } as never,
      confirmLandedOnMain: async () => true,
      stampLanding: async (taskId: string, verdict: string) => {
        if (verdict !== "ask") svc.recordLandingState({ taskId, state: verdict as never, checkedAt: new Date().toISOString(), witnessed: true });
      },
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "pagina strumenti" }))!.json();
    const id = task.id as string;
    const projectId = task.projectId as string;
    const withCi = [{ name: "ok", cmd: "true" }, { name: "unit-ci", cmd: "github-ci:unit" }];
    svc.updateBoardSettings(projectId, { dispatchAutoMerge: true, reviewChecks: withCi });
    db.prepare("UPDATE tasks SET status = 'in_progress', preview_image = ? WHERE id = ?").run(join(cwd, "shot.png"), id);
    beforeDelivery?.(id);
    await call(router, "POST", `/api/sessions/s1/tasks/${id}/comments`, { content: `fatto su ${commit}` });
    svc.updateBoardSettings(projectId, { reviewChecks: [{ name: "ok", cmd: "true" }] });
    await call(router, "PATCH", `/api/sessions/s1/tasks/${id}`, { status: "review", summary: "fatto", legMs: 10_000 });
    svc.updateBoardSettings(projectId, { reviewChecks: withCi });
    const settle = async () => { for (let i = 0; i < 40; i++) await Bun.sleep(10); };
    await settle();
    return { router, id, projectId, settle, read: () => svc.get(id)!.task, thread: () => svc.get(id)!.comments };
  }

  /** A `running` row on its own topic, as the dispatcher leaves it when the turn end never writes. */
  function openAttempt(taskId: string, topicId: string) {
    const store = createTaskAttemptStore(db);
    const a = store.create({ taskId, idx: store.list(taskId).length + 1 });
    store.bind(a.id, { topicId });
    return a.id;
  }

  test("approved card with a running attempt whose session has no live turn: the CI phase takes and keeps it", async () => {
    const s = await setup();
    expect(s.read().status).toBe("review");
    // The orphan appears after the delivery (the 18/12 rows predate this fix): only the live check can let it through.
    const orphan = openAttempt(s.id, "orphan-topic-0001");
    expect(createTaskAttemptStore(db).get(orphan)!.state).toBe("running");

    const r = (await call(s.router, "POST", `/api/boards/${s.projectId}/tasks/${s.id}/land`, {}))!;
    expect(r.status).toBe(202);
    await s.settle();

    // stillWanted said yes and takeBatch kept it: measured, landed, never dropped.
    expect(measured).toEqual([[s.id]]);
    expect(s.thread().some((c) => c.content.includes("Tolta dalla fase CI"))).toBe(false);
    expect(s.read().status).toBe("done");
  }, 30_000);

  // The card's own attempt sits on the delivering session's topic (`s1` is `top-s1`): a row on another
  // topic is a fan-out sibling, gated elsewhere.
  const OWN_TOPIC = "top-s1";
  function ownAttempt(taskId: string): string {
    db.prepare("INSERT OR IGNORE INTO topics (id) VALUES (?)").run(OWN_TOPIC);
    db.prepare("UPDATE tasks SET assigned_topic_id = ? WHERE id = ?").run(OWN_TOPIC, taskId);
    return openAttempt(taskId, OWN_TOPIC);
  }

  test("a delivery entering review closes an orphan attempt, with an outcome and an end time", async () => {
    let orphan = "";
    await setup((id) => { orphan = ownAttempt(id); });
    const closed = createTaskAttemptStore(db).get(orphan)!;
    expect(closed.state).toBe("delivered");
    expect(closed.commit).toBe(commit);
    expect(closed.endedAt).toBeTruthy();
  }, 30_000);

  test("an attempt whose session still has a turn in progress is left to its own turn end", async () => {
    let live = "";
    liveSessions.add("topic:top-s1");
    await setup((id) => { live = ownAttempt(id); });
    expect(createTaskAttemptStore(db).get(live)!.state).toBe("running");
  }, 30_000);
});
