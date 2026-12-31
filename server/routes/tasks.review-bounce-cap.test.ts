/**
 * THE BOUNCE CAP THROUGH THE ROUTES AND THE SWEEP.
 *
 * A refused reject must stop there: no requeue for a card with nobody to resume
 * (no session, or delivered by a node), and no land decided before the refusal.
 *
 * @covers KANBAN-REVIEW-BOUNCE-01
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import type { AppContext, RouteHandler } from "../types";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createMachineStore } from "../services/machine-store";
import { createTaskService, type TaskService } from "../services/tasks";
import { autoLandVerdict } from "../services/auto-land";
import { createTasksRouter } from "./tasks";
import { call, makeCtx } from "./tasks-test-support";

const BOARD = "bounce-cap-board123";

describe("al quarto rifiuto la card resta in review", () => {
  let db: Database; let svc: TaskService; let router: RouteHandler; let nodeId: string;
  let entered: string[]; let resumed: string[];
  let sweep: () => Promise<number>;
  let merges: string[];

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
    svc = createTaskService(db); entered = []; resumed = []; merges = [];
    const machines = createMachineStore(db, process.cwd());
    nodeId = machines.upsertNode({ hostname: "pc:3333", name: "PC", baseUrl: "http://127.0.0.1:9443" }).id;
    machines.upsertLocal();
    const dispatcher = {
      onEnterTodo: (_pid: string, tid: string) => entered.push(tid),
      onLeaveTodo() {},
      resume: async (id: string) => { resumed.push(id); },
    } as never;
    const ctx = Object.assign(makeCtx(db, []), { machineStore: machines }) as unknown as AppContext;
    router = createTasksRouter(ctx, dispatcher, {
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
      autoMerge: { tryMerge: async (id: string) => { merges.push(id); return { status: "skipped", code: "x", reason: "x" }; } } as never,
    });
  });

  const task = (id: string) => svc.get(id)!.task;
  const toReview = (id: string) => svc.update({ taskId: id, actor: "human", by: "user", patch: { status: "review" } });
  const director = (id: string) => svc.reviewDecision({ taskId: id, by: "agent:unknown", decision: "reject", comment: "rifai" });

  /** A card in review that already bounced three times. */
  function atTheCap(machineId?: string): string {
    const t = svc.create({ projectId: BOARD, text: "Una card che rimbalza" });
    svc.update({ taskId: t.id, actor: "human", by: "user", patch: { status: "todo" } });
    svc.update({ taskId: t.id, actor: "human", by: "user", patch: { status: "in_progress" } });
    if (machineId) db.prepare("UPDATE tasks SET machine_id = ? WHERE id = ?").run(machineId, t.id);
    for (let i = 0; i < 3; i++) { toReview(t.id); director(t.id); }
    toReview(t.id);
    return t.id;
  }

  const rejectOverHttp = async (id: string) =>
    (await call(router, "POST", `/api/boards/${BOARD}/tasks/${id}/review`, { decision: "reject", comment: "rifai" }, { "X-Topics-Session": "regia" }))!;

  for (const [name, machine] of [["senza sessione", false], ["consegnata da un nodo", true]] as const) {
    test(`il rifiuto della Regia su una card ${name} non la rimette in coda`, async () => {
      const id = atTheCap(machine ? nodeId : undefined);
      // The route signs with whoever calls it: an agent here, not the person.
      db.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('top-r', 'r', 'r', 'regia', 'now', 'now')").run();
      const res = await rejectOverHttp(id);
      expect(res.status).toBe(200);
      expect(task(id).status).toBe("review");
      expect(entered).toEqual([]);
      expect(resumed).toEqual([]);
    });
  }

  test("il rifiuto fermato azzera land_intent e lo sweep non unisce la card", async () => {
    const id = atTheCap();
    db.prepare("UPDATE tasks SET delivery_branch = 'topics/x', delivery_commit = 'abc1234' WHERE id = ?").run(id);
    svc.setLandIntent({ taskId: id, who: "human" });
    director(id);
    expect(task(id).landIntent).toBeUndefined();
    await sweep();
    await Bun.sleep(20);
    expect(merges).toEqual([]);
    expect(task(id).status).toBe("review");
  });

  test("l'auto-land rifiuta una card ferma al tetto anche con la barra verde", () => {
    const id = atTheCap();
    director(id);
    const green = {
      ...task(id), archived: false, labels: [{ label: "invisibile" }], checksState: "pass" as const,
      checksCommit: "abc1234", deliveryCommit: "abc1234", deliveryBranch: "topics/x",
      checks: [{ ok: true, cmd: "test" }],
    };
    const verdict = autoLandVerdict(green as never, { autoMerge: true, declaredChecks: 1 }, []);
    expect(verdict).toEqual({ ok: false, reason: "the bounce cap left the card waiting for a person" });
  });

  test("i tentativi ripetuti non riempiono il thread di note", () => {
    const id = atTheCap();
    director(id); director(id); director(id);
    expect(svc.get(id)!.comments.filter((c) => c.content.startsWith("Rimbalzo review → lavoro bloccato"))).toHaveLength(1);
  });

  test("una persona che rimette la card in coda toglie la domanda", () => {
    const id = atTheCap();
    director(id);
    svc.update({ taskId: id, actor: "human", by: "user", patch: { status: "todo" } });
    expect(task(id).description ?? "").not.toContain("aspetta:");
  });
});
