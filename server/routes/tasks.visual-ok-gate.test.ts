/**
 * @covers LAND-05
 * A UI card approved through the API (what a conductor does) stays in review until a person wrote
 * their ok on the card after the delivery; a click in the interface is that ok by itself.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { needsSightOk, hasSightOk, isSightOkYes, briefAsksSightOk } from "../services/visual-ok-gate";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const setup = async (files: string[], text = "card", dispatcher?: unknown) => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), dispatcher as Parameters<typeof createTasksRouter>[1], {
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
  test("a brief that asks for the ok holds the card", () => {
    for (const ask of ["serve l'ok a vista", "serve ok a vista", "non unire senza l'ok a vista", "Servono il tuo ok a vista e la foto", "chiedi un ok a vista ad Attilio", "Ok a vista: la pagina a 375", "- ok a vista sul video"]) {
      expect(briefAsksSightOk(ask)).toBe(true);
    }
  });
  test("a sight-ok mentioned only inside quotes does not hold a server-only card (2e686774, f7778c9f)", () => {
    const told = [
      "In fila, sette guasti: (2) falso «ok a vista» per checkout del board indietro di 203 commit (de4d4fe0);",
      'il gate "serve ok a vista" scattava a vuoto',
    ];
    for (const brief of told) {
      expect(briefAsksSightOk(brief)).toBe(false);
      expect(needsSightOk(brief, ["server/a.ts"])).toBe(false);
    }
  });
  test("any bare mention still holds the card: fail closed (3d2ede1d)", () => {
    for (const brief of ["Segue il thread Discord (Jarvis): l'ok a vista di Attilio arriva da lì, non dal Punto.", "in attesa dell'ok a vista", "falso «ok» e poi l'ok a vista sul logo", "un « aperto per errore\n- ok a vista sul video\npoi «citazione»"]) {
      expect(briefAsksSightOk(brief)).toBe(true);
    }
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

describe("the sight-ok given on the card's thread, through the real comments route (card afc2db15)", () => {
  // A live agent bound to the card: on the old path a person's comment rejected the card and resumed it.
  const liveCard = async (files: string[]) => {
    const resumed: string[] = [];
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async (id: string) => { resumed.push(id); } };
    const s = await setup(files, "card", dispatcher);
    s.db.run("INSERT INTO topics (id) VALUES ('topic-1')");
    s.db.prepare("UPDATE tasks SET assigned_topic_id = 'topic-1' WHERE id = ?").run(s.t.id);
    return { ...s, resumed };
  };
  test("a person's ok on a UI card in review keeps it in review, queues the land, and the land gate lets it through", async () => {
    const { svc, router, t, resumed } = await liveCard(["client/src/x.tsx"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/comments`, { content: "ok" }, { "X-Topics-Action-Origin": "interface" });
    expect(r?.status).toBe(201);
    expect((await r!.json()).landing).toBeTruthy();
    expect(svc.get(t.id)!.task.status).toBe("review");
    expect(resumed).toEqual([]);
    const land = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    expect(land?.status).not.toBe(409);
  });
  test("an agent writing ok with the gateway token is not a person's ok: the land stays held", async () => {
    const { db, router, t } = await liveCard(["client/src/x.tsx"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/comments`, { content: "ok" }, { "X-Topics-Action-Origin": "interface", Authorization: "Bearer gateway-token" });
    // Refused outright since card 0f97cbaa: not saved, not read as feedback, so the card stays in review.
    expect(r?.status).toBe(403);
    expect((await r!.json()).code).toBe("agent_ok_refused");
    expect((db.prepare("SELECT status FROM tasks WHERE id = ?").get(t.id) as { status: string }).status).toBe("review");
    // With the delivery's time on the card, the land gate still finds no person's ok.
    db.prepare("UPDATE tasks SET delivery_branch = 'topics/x', delivery_commit = 'abc123456789', land_intent = NULL, review_at = '2026-12-06T03:00:00.000Z' WHERE id = ?").run(t.id);
    const land = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    expect(land?.status).toBe(409);
    expect((await land!.json()).code).toBe("visual_ok_missing");
  });
  test("feedback that is more than a yes still goes back to the agent", async () => {
    const { svc, router, t, resumed } = await liveCard(["client/src/x.tsx"]);
    await call(router, "POST", `/api/boards/pX/tasks/${t.id}/comments`, { content: "ok ma sposta il bottone a destra" });
    expect(svc.get(t.id)!.task.status).not.toBe("review");
    expect(resumed).toEqual([t.id]);
  });
  test("a yes on a card with no UI lands it too: never a reject and resume (2e686774, f7778c9f)", async () => {
    const { svc, router, t, resumed } = await liveCard(["server/a.ts"]);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/comments`, { content: "ok" }, { "X-Topics-Action-Origin": "interface" });
    expect(r?.status).toBe(201);
    expect((await r!.json()).landing).toBeTruthy();
    expect(svc.get(t.id)!.task.status).toBe("review");
    expect(resumed).toEqual([]);
  });
  test("a plain yes on a card whose land a person already decided never rejects or resumes it", async () => {
    const { db, svc, router, t, resumed } = await liveCard(["server/a.ts"]);
    db.prepare("UPDATE tasks SET land_intent = 'human', description = 'serve ok a vista' WHERE id = ?").run(t.id);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/comments`, { content: "ok" }, { "X-Topics-Action-Origin": "interface" });
    expect(r?.status).toBe(201);
    expect(svc.get(t.id)!.task.status).toBe("review");
    expect(svc.get(t.id)!.task.landIntent).toBe("human");
    expect(resumed).toEqual([]);
  });
  test("what counts as a plain yes", () => {
    for (const yes of ["ok", "K", "va bene", "Approva", "ok, va bene!", "ok a vista"]) expect(isSightOkYes(yes)).toBe(true);
    for (const no of ["", "no", "ok ma sposta il bottone", "grazie"]) expect(isSightOkYes(no)).toBe(false);
  });
});

