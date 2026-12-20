/**
 * @covers KANBAN-WAIT-BLOCK-01
 *
 * A WAIT THAT NAMES A CARD IS A BLOCK ON THAT CARD (card 0882596d).
 *
 * The agent wrote "wait for card X" as free text; X closed hours before and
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

  const released = (id: string) => {
    const t = s.get(id)!.task;
    const row = db.query("SELECT dispatch_deferred_until AS d FROM tasks WHERE id = ?").get(id) as { d: string | null };
    return t.waitReason === null && t.waitStreak === 0 && t.dispatchState === "queued" && row.d === null;
  };

  test("la porta dell'approvazione in review scioglie l'attesa", () => {
    const { blocker, waiter } = wait("C", (id) => `aspetta la card ${id.slice(0, 8)}`);
    db.prepare("UPDATE tasks SET status = 'review', dispatch_state = NULL WHERE id = ?").run(blocker.id);
    s.reviewDecision({ taskId: blocker.id, by: "umano", decision: "approve" });
    expect(s.get(blocker.id)!.task.status).toBe("done");
    expect(released(waiter.id)).toBe(true);
  });

  test("la porta del land (settleLanded) scioglie l'attesa", () => {
    const { blocker, waiter } = wait("D", (id) => `aspetta la card ${id.slice(0, 8)}`);
    db.prepare("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?").run(blocker.id);
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "il codice è su main" });
    expect(s.get(blocker.id)!.task.status).toBe("done");
    expect(released(waiter.id)).toBe(true);
  });

  test("un'attesa composta («e la misura a 48 ore») tiene la sua finestra alla chiusura del blocco", () => {
    const { blocker, waiter } = wait("E", (id) => `aspetta la card ${id.slice(0, 8)} e la misura a 48 ore`);
    expect(s.get(waiter.id)!.task.blockedByTaskId).toBe(blocker.id);
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    const after = s.get(waiter.id)!.task;
    expect(after.waitReason).toContain("48 ore");
    expect(after.dispatchState).toBe("waiting");
  });

  test.each([
    ["Aspetto che la card %s (#4512) sia su main"],
    ["Attendo che la card %s (artefatto e2e-screens in CI) sia su main"],
  ])("un'attesa solo-card («%s») si scioglie alla chiusura del blocco", (tpl) => {
    const { blocker, waiter } = wait("F", (id) => tpl.replace("%s", id.slice(0, 8)));
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "il codice è su main" });
    expect(released(waiter.id)).toBe(true);
  });

  test.each(["48 ore", "48h", "2 giorni", "after 3 days"])("la durata «%s» rende composta l'attesa", (d) => {
    const { blocker, waiter } = wait("G", (id) => `aspetta la card ${id.slice(0, 8)} e poi ${d}`);
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    expect(s.get(waiter.id)!.task.dispatchState).toBe("waiting");
  });

  test.each([
    ["Aspetto la card %s e l'accesso al pc"],
    ["Attendo la card %s e la release col ciclo di ridisegno"],
    ["Aspetto la card %s (e dopo la release)"],
  ])("un'attesa con una seconda condizione senza durata («%s») tiene la finestra", (tpl) => {
    const { blocker, waiter } = wait("H", (id) => tpl.replace("%s", id.slice(0, 8)));
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "il codice è su main" });
    expect(released(waiter.id)).toBe(false);
    expect(s.get(waiter.id)!.task.dispatchState).toBe("waiting");
  });

  test("un'attesa su due card («aspetta le figlie X, Y») non sceglie un blocco e tiene la finestra", () => {
    const blocker = s.create({ projectId: PID, text: "I blocker", status: "todo" });
    const other = s.create({ projectId: PID, text: "I other", status: "todo" });
    const waiter = s.create({ projectId: PID, text: "I", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: waiter.id, reason: `aspetta le figlie ${blocker.id.slice(0, 8)}, ${other.id.slice(0, 8)}`, minutes: 240, by: "claude" });
    expect(s.get(waiter.id)!.task.blockedByTaskId).toBeNull();
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "il codice è su main" });
    expect(s.get(waiter.id)!.task.dispatchState).toBe("waiting");
  });

  test("una card solo citata («consegna pronta (card X aperta)») non diventa un blocco", () => {
    const { waiter } = wait("J", (id) => `consegna pronta (card ${id.slice(0, 8)} aperta)`);
    expect(s.get(waiter.id)!.task.blockedByTaskId).toBeNull();
  });
});
