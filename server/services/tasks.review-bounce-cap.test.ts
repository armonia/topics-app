/**
 * A CARD CANNOT BOUNCE review → in_progress FOREVER.
 *
 * Card 468346c5 came back to review 23 times in two days, each return waking
 * the coordinator. After MAX_REVIEW_BOUNCES sends back, the next one is refused:
 * the card stays in review and waits for the owner.
 *
 * @covers KANBAN-REVIEW-BOUNCE-01
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { freshDb } from "./tasks-test-db";
import { writeWorkflowRules } from "./board-workflow";

/** Mirrors the cap in tasks/review-bounce.ts, which stays private so no export is used only by tests. */
const MAX_REVIEW_BOUNCES = 3;

const PID = "topics-app-abc123";

function svc(db: Database): TaskService {
  let n = 0;
  let clock = 0;
  return createTaskService(db, {
    now: () => new Date(Date.UTC(2026, 11, 17, 9, clock++)).toISOString(),
    uuid: () => `id-${++n}`,
  });
}

describe("tetto ai rimbalzi review → lavoro", () => {
  let db: Database; let s: TaskService;
  beforeEach(() => { db = freshDb(); s = svc(db); });
  const mv = (id: string, status: string) => s.update({ taskId: id, actor: "human", by: "user", patch: { status: status as never } });
  const bot = (id: string, status: string) => s.update({ taskId: id, actor: "agent", by: "dispatcher", patch: { status: status as never } });
  const lines = (id: string) => (s.get(id)!.task.description ?? "").split("\n").filter((l) => l.startsWith("aspetta:"));

  function bounced(n: number) {
    const t = s.create({ projectId: PID, text: "Una card che rimbalza" });
    mv(t.id, "todo");
    mv(t.id, "in_progress");
    for (let i = 1; i <= n; i++) {
      mv(t.id, "review");
      expect(bot(t.id, "in_progress").status).toBe("in_progress");
    }
    return t;
  }

  test("al quarto rimbalzo dell'agente la card resta in review con la riga aspetta", () => {
    const t = bounced(MAX_REVIEW_BOUNCES);
    mv(t.id, "review");
    expect(bot(t.id, "in_progress").status).toBe("review");
    expect(lines(t.id)).toHaveLength(1);
    expect(lines(t.id)[0]).toMatch(/^aspetta: attilio/);
  });

  test("i rimandi in lavoro di una persona non consumano il tetto", () => {
    const t = s.create({ projectId: PID, text: "Rimandata da una persona" });
    mv(t.id, "todo"); mv(t.id, "in_progress");
    for (let i = 0; i < MAX_REVIEW_BOUNCES; i++) { mv(t.id, "review"); mv(t.id, "in_progress"); }
    mv(t.id, "review");
    expect(bot(t.id, "in_progress").status).toBe("in_progress");
  });

  test("sotto il tetto il rimbalzo passa", () => {
    bounced(1);
  });

  test("i tentativi ripetuti aggiornano la riga invece di aggiungerne", () => {
    const t = bounced(MAX_REVIEW_BOUNCES);
    mv(t.id, "review");
    bot(t.id, "in_progress");
    bot(t.id, "in_progress");
    expect(lines(t.id)).toHaveLength(1);
  });

  test("la mossa di una persona passa sempre e toglie la riga", () => {
    const t = bounced(MAX_REVIEW_BOUNCES);
    mv(t.id, "review");
    bot(t.id, "in_progress");
    expect(mv(t.id, "in_progress").status).toBe("in_progress");
    expect(lines(t.id)).toHaveLength(0);
  });

  test("dopo lo sblocco di una persona il contatore riparte", () => {
    const t = bounced(MAX_REVIEW_BOUNCES);
    mv(t.id, "review");
    bot(t.id, "in_progress");
    mv(t.id, "in_progress");
    for (let i = 1; i <= MAX_REVIEW_BOUNCES; i++) {
      mv(t.id, "review");
      expect(bot(t.id, "in_progress").status).toBe("in_progress");
    }
    mv(t.id, "review");
    expect(bot(t.id, "in_progress").status).toBe("review");
  });

  describe("porta reviewDecision(reject), quella della Regia", () => {
    const director = (id: string) => s.reviewDecision({ taskId: id, by: "agent:unknown", decision: "reject", comment: "rifai" });
    const persona = (id: string) => s.reviewDecision({ taskId: id, by: "user", decision: "reject", comment: "rifai tu" });

    test("sotto il tetto la Regia rimanda in lavoro", () => {
      const t = s.create({ projectId: PID, text: "Rimbalzo Regia" });
      mv(t.id, "todo"); mv(t.id, "in_progress");
      for (let i = 0; i < MAX_REVIEW_BOUNCES; i++) {
        mv(t.id, "review");
        expect(director(t.id).status).toBe("in_progress");
      }
    });

    test("al quarto la card resta in review con una sola riga aspetta, e persone e Regia si comportano come in update()", () => {
      const t = s.create({ projectId: PID, text: "Rimbalzo Regia" });
      mv(t.id, "todo"); mv(t.id, "in_progress");
      for (let i = 0; i < MAX_REVIEW_BOUNCES; i++) { mv(t.id, "review"); director(t.id); }
      mv(t.id, "review");
      expect(director(t.id).status).toBe("review");
      expect(director(t.id).status).toBe("review");
      expect(lines(t.id)).toHaveLength(1);
      expect(persona(t.id).status).toBe("in_progress");
      expect(lines(t.id)).toHaveLength(0);
    });
  });

  describe("board il cui reviewer copre classi", () => {
    beforeEach(() => {
      db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)");
      writeWorkflowRules(db, "*", { reviewerCovers: ["decision"] }, new Date().toISOString());
    });
    const system = (id: string) => s.reviewDecision({ taskId: id, by: "system", decision: "reject", comment: "rosso" });
    const director = (id: string) => s.reviewDecision({ taskId: id, by: "agent:unknown", decision: "reject", comment: "rifai" });

    test("il rimando per rosso della CI (firma system) non si ferma e non consuma il tetto", () => {
      const t = s.create({ projectId: PID, text: "Rosso ripetuto" });
      mv(t.id, "todo"); mv(t.id, "in_progress");
      for (let i = 0; i < MAX_REVIEW_BOUNCES + 2; i++) { mv(t.id, "review"); expect(system(t.id).status).toBe("in_progress"); }
      expect(lines(t.id)).toHaveLength(0);
      mv(t.id, "review");
      expect(director(t.id).status).toBe("in_progress");
    });

    test("la Regia e gli agenti restano sotto il tetto", () => {
      const t = s.create({ projectId: PID, text: "Rimbalzo Regia" });
      mv(t.id, "todo"); mv(t.id, "in_progress");
      for (let i = 0; i < MAX_REVIEW_BOUNCES; i++) { mv(t.id, "review"); director(t.id); }
      mv(t.id, "review");
      expect(director(t.id).status).toBe("review");
      expect(lines(t.id)).toHaveLength(1);
    });
  });
});
