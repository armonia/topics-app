/**
 * A CARD CANNOT BOUNCE review → in_progress FOREVER.
 *
 * Card 468346c5 came back to review 23 times in two days, each return waking
 * the coordinator. After MAX_REVIEW_BOUNCES sends back, the next one is refused:
 * the card stays in review and waits for the owner.
 *
 * @covers KANBAN-50
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { MAX_REVIEW_BOUNCES } from "./tasks/review-bounce";
import { freshDb } from "./tasks-test-db";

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

  test("al quarto rimbalzo la card resta in review con la riga aspetta", () => {
    const t = s.create({ projectId: PID, text: "Una card che rimbalza" });
    mv(t.id, "todo");
    mv(t.id, "in_progress");
    for (let i = 1; i <= MAX_REVIEW_BOUNCES; i++) {
      mv(t.id, "review");
      expect(mv(t.id, "in_progress").status).toBe("in_progress");
    }
    mv(t.id, "review");
    const fourth = mv(t.id, "in_progress");
    expect(fourth.status).toBe("review");
    expect(s.get(t.id)!.task.description).toMatch(/aspetta: attilio/i);
  });

  test("sotto il tetto il rimbalzo passa", () => {
    const t = s.create({ projectId: PID, text: "Una card che rimbalza poco" });
    mv(t.id, "todo");
    mv(t.id, "in_progress");
    mv(t.id, "review");
    expect(mv(t.id, "in_progress").status).toBe("in_progress");
  });
});
