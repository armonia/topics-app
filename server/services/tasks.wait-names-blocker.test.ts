/**
 * @covers KANBAN-WAIT-BLOCK-01
 *
 * A WAIT THAT NAMES A CARD IS A BLOCK ON THAT CARD (card 0882596d).
 *
 * The agent wrote "aspetta la card X" as free text; X closed hours before and
 * the wait sat out its window. The named card now becomes `blocked_by_task_id`,
 * and when it reaches done the wait clears and the card is queued again.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";

describe("attesa che nomina una card", () => {
  let db: Database; let s: TaskService;
  beforeEach(() => { db = freshDb(); let n = 0;
    s = createTaskService(db, { now: () => "2026-12-20T03:00:00.000Z", uuid: () => `${(0xabc00000 + ++n).toString(16)}-0000-4000-8000-000000000000` }); });

  function wait(waiterText: string, reason: (id: string) => string) {
    const blocker = s.create({ projectId: PID, text: waiterText + " blocker", status: "todo" });
    const waiter = s.create({ projectId: PID, text: waiterText, status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: waiter.id, reason: reason(blocker.id), minutes: 240, by: "claude" });
    return { blocker, waiter };
  }

  test("«aspetta la card <id>» imposta il blocco", () => {
    const { blocker, waiter } = wait("A", (id) => `aspetta la card ${id.slice(0, 8)}`);
    expect(s.get(waiter.id)!.task.blockedByTaskId).toBe(blocker.id);
    expect(s.get(waiter.id)!.task.waitReason).toContain("aspetta la card");
  });

  test("quando la card bloccante va in done, l'attesa si azzera e la card torna in coda", () => {
    const { blocker, waiter } = wait("B", (id) => `aspetta la card ${id}`);
    expect(s.get(waiter.id)!.task.dispatchState).toBe("waiting");
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    const after = s.get(waiter.id)!.task;
    expect(after.status).toBe("todo");
    expect(after.dispatchState).toBe("queued");
    expect(after.waitReason).toBeNull();
    expect(after.waitStreak).toBe(0);
    const row = db.query("SELECT dispatch_deferred_until AS d FROM tasks WHERE id = ?").get(waiter.id) as { d: string | null };
    expect(row.d).toBeNull();
  });
});
