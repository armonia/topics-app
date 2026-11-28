/**
 * @covers LAND-05
 * A card back in review with only a `prior_branch` must not be approved `done` with the code off
 * main (card 92d91e67): the approve restores the branch and enters the CI phase, or answers 409.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const setup = async (ref: unknown) => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    taskDeliveryRef: async () => ref,
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "cura" }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  return { db, svc, router, t };
};

describe("approve with no delivery but a prior branch", () => {
  test("restores the branch from prior_branch and enters the CI phase", async () => {
    const { db, svc, router, t } = await setup({ branch: "topics/smooth-specter", commit: "abc123456789" });
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = NULL, delivery_commit = NULL, prior_branch = 'topics/smooth-specter' WHERE id = ?").run(t.id);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(202);
    expect(svc.get(t.id)!.task.deliveryBranch).toBe("topics/smooth-specter");
    expect(svc.get(t.id)!.task.status).not.toBe("done");
  });

  test("answers 409 when the prior branch cannot be read", async () => {
    const { db, svc, router, t } = await setup(null);
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = NULL, delivery_commit = NULL, prior_branch = 'topics/smooth-specter' WHERE id = ?").run(t.id);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    expect(svc.get(t.id)!.task.status).toBe("review");
  });

  test("PATCH todo to review restores the delivery branch from prior_branch", async () => {
    const { db, svc, t } = await setup(null);
    db.prepare("UPDATE tasks SET status = 'todo', delivery_branch = NULL, prior_branch = 'topics/smooth-specter' WHERE id = ?").run(t.id);
    svc.update({ taskId: t.id, actor: "human", by: "human", patch: { status: "review" } });
    expect(svc.get(t.id)!.task.deliveryBranch).toBe("topics/smooth-specter");
  });
});
