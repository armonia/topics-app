/**
 * @covers LAND-05
 * A UI card approved through the API (what a conductor does) stays in review until a person wrote
 * their ok on the card after the delivery; a click in the interface is that ok by itself.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { needsSightOk, hasSightOk } from "../services/visual-ok-gate";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const setup = async (files: string[], text = "card") => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    deliveryFiles: async () => files,
    taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc123456789', review_at = '2026-12-06T03:00:00.000Z' WHERE id = ?").run(t.id);
  return { db, svc, router, t };
};
describe("pure gate", () => {
  test("needs the ok for client/src or the brief words", () => {
    expect(needsSightOk("x", ["client/src/a.tsx"])).toBe(true);
    expect(needsSightOk("serve l'ok a vista", [])).toBe(true);
    expect(needsSightOk("x", ["server/a.ts"])).toBe(false);
  });
  test("only a person after review counts", () => {
    const thread = [{ author: "master", content: "ok", createdAt: "2026-12-06T04:00:00.000Z" }];
    expect(hasSightOk("2026-12-06T03:00:00.000Z", thread as never)).toBe(false);
    expect(hasSightOk("2026-12-06T03:00:00.000Z", [{ author: "user", createdAt: "2026-12-06T02:00:00.000Z" }])).toBe(false);
    expect(hasSightOk("2026-12-06T03:00:00.000Z", [{ author: "user", createdAt: "2026-12-06T04:00:00.000Z" }])).toBe(true);
  });
});

describe("approve of a UI card through the API", () => {
  test("held with no person's ok, stays in review", async () => {
    const { svc, router, t } = await setup(["client/src/x.tsx"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("visual_ok_missing");
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("the land button is held too: 409, the card stays in review", async () => {
    const { svc, router, t } = await setup(["client/src/x.tsx"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("visual_ok_missing");
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("held when the brief says ok a vista, even with server-only files", async () => {
    const { router, t } = await setup(["server/a.ts"], "non unire senza l'ok a vista");
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
  });
  test("goes ahead once a person wrote after the delivery", async () => {
    const { svc, router, t } = await setup(["client/src/x.tsx"]);
    svc.addComment({ taskId: t.id, author: "user", content: "ok, va bene" });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).not.toBe(409);
  });
  test("a card with no UI is not held", async () => {
    const { router, t } = await setup(["server/a.ts"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).not.toBe(409);
  });
  test("the interface header is not a person's ok, with no credential or with the gateway token", async () => {
    const { router, svc, t } = await setup(["client/src/x.tsx"]);
    const interfaceMark = { "X-Topics-Action-Origin": "interface" };
    const bare = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" }, interfaceMark);
    expect(bare?.status).toBe(409);
    const gw = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" }, { ...interfaceMark, Authorization: "Bearer gateway-token" });
    expect(gw?.status).toBe(409);
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("files that cannot be read count as UI", async () => {
    const { db, svc, t } = await setup(["server/a.ts"]);
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      integrationCollectMs: 0,
      deliveryFiles: async () => { throw new Error("boom"); },
      taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
    } as Parameters<typeof createTasksRouter>[2]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("an explicit approvers list excludes other persons", () => {
    const thread = [{ author: "user", createdAt: "2026-12-06T04:00:00.000Z" }];
    expect(hasSightOk("2026-12-06T03:00:00.000Z", thread, ["someone"])).toBe(false);
    expect(hasSightOk("2026-12-06T03:00:00.000Z", thread, ["user"])).toBe(true);
  });
});
