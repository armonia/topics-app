/**
 * @covers KANBAN-WAIT-BLOCK-01
 *
 * A WAIT FOR A CARD IS DECLARED, NOT GUESSED FROM WORDS (card 0882596d).
 *
 * The agent wrote "wait for card X" as free text; X closed hours before and the wait sat out its
 * window. Guessing from the text was wrong both ways (compound waits released, mere citations turned
 * into blocks), so the wait now carries an explicit `untilTaskId` (tool field `until_task_id`): that
 * card becomes `blocked_by_task_id`, and when it reaches done the wait clears and the card is queued
 * again. Free text never makes a block.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";

describe("wait with until_task_id", () => {
  let db: Database; let s: TaskService;
  beforeEach(() => { db = freshDb(); let n = 0;
    s = createTaskService(db, { now: () => "2026-12-20T03:00:00.000Z", uuid: () => `${(0xabc00000 + ++n).toString(16)}-0000-4000-8000-000000000000` }); });

  /** A claimed waiter that declares a wait; `until` maps the blocker id to the field (omitted = free text only). */
  function wait(name: string, reason: (id: string) => string, until?: (id: string) => string) {
    const blocker = s.create({ projectId: PID, text: name + " blocker", status: "todo" });
    const waiter = s.create({ projectId: PID, text: name, status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: waiter.id, reason: reason(blocker.id), minutes: 240, by: "claude", ...(until ? { untilTaskId: until(blocker.id) } : {}) });
    return { blocker, waiter };
  }

  const released = (id: string) => {
    const t = s.get(id)!.task;
    const row = db.query("SELECT dispatch_deferred_until AS d FROM tasks WHERE id = ?").get(id) as { d: string | null };
    return t.waitReason === null && t.waitStreak === 0 && t.dispatchState === "queued" && row.d === null;
  };

  test("until_task_id sets the block and keeps the text as the note", () => {
    const { blocker, waiter } = wait("A", () => "waiting for the delivery of the other card", (id) => id.slice(0, 8));
    const t = s.get(waiter.id)!.task;
    expect(t.blockedByTaskId).toBe(blocker.id);
    expect(t.waitReason).toContain("delivery");
    expect(t.dispatchState).toBe("waiting");
  });

  test("when the blocking card goes to done, the wait clears and the card is queued again", () => {
    const { blocker, waiter } = wait("B", () => "waiting", (id) => id);
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    const after = s.get(waiter.id)!.task;
    expect(after.status).toBe("todo");
    expect(after.dispatchState).toBe("queued");
    expect(after.waitReason).toBeNull();
    expect(after.waitStreak).toBe(0);
    expect(released(waiter.id)).toBe(true);
  });

  test("the approve gate releases the wait", () => {
    const { blocker, waiter } = wait("C", () => "waiting", (id) => id.slice(0, 8));
    db.prepare("UPDATE tasks SET status = 'review', dispatch_state = NULL WHERE id = ?").run(blocker.id);
    s.reviewDecision({ taskId: blocker.id, by: "umano", decision: "approve" });
    expect(s.get(blocker.id)!.task.status).toBe("done");
    expect(released(waiter.id)).toBe(true);
  });

  test("the land gate (settleLanded) releases the wait", () => {
    const { blocker, waiter } = wait("D", () => "waiting", (id) => id.slice(0, 8));
    db.prepare("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?").run(blocker.id);
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "the code is on main" });
    expect(s.get(blocker.id)!.task.status).toBe("done");
    expect(released(waiter.id)).toBe(true);
  });

  test.each([
    ["after the release with the redesign cycle %s"],
    ["fix of card %s and the pc access"],
    ["waiting for the children %s, 12345678"],
    ["delivery ready (card %s open)"],
    ["waiting for card %s"],
  ])("without the field, the free text «%s» makes no block and keeps its window", (tpl) => {
    const { blocker, waiter } = wait("E", (id) => tpl.replace("%s", id.slice(0, 8)));
    expect(s.get(waiter.id)!.task.blockedByTaskId).toBeNull();
    s.settleLanded({ taskId: blocker.id, by: "system", reason: "the code is on main" });
    const t = s.get(waiter.id)!.task;
    expect(t.dispatchState).toBe("waiting");
    expect(t.waitReason).not.toBeNull();
  });

  test("a block set by someone else is not a wait that ends with it", () => {
    const blocker = s.create({ projectId: PID, text: "F blocker", status: "todo" });
    const waiter = s.create({ projectId: PID, text: "F", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: waiter.id, reason: "waiting for a service", minutes: 240, by: "claude" });
    db.prepare("UPDATE tasks SET blocked_by_task_id = ? WHERE id = ?").run(blocker.id, waiter.id);
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    expect(s.get(waiter.id)!.task.dispatchState).toBe("waiting");
  });

  test.each([
    ["an unknown id", () => "deadbeef"],
    ["too short a prefix", (id: string) => id.slice(0, 3)],
  ])("%s is refused and the wait is not declared", (_n, ref) => {
    const waiter = s.create({ projectId: PID, text: "G", status: "todo" });
    const other = s.create({ projectId: PID, text: "G other", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    expect(() => s.deferForWait({ taskId: waiter.id, reason: "waiting", by: "claude", untilTaskId: ref(other.id) })).toThrow();
    expect(s.get(waiter.id)!.task.waitReason).toBeNull();
  });

  test("an already closed card is refused: nothing to wait for", () => {
    const blocker = s.create({ projectId: PID, text: "H blocker", status: "todo" });
    s.update({ taskId: blocker.id, actor: "human", by: "test", patch: { status: "done" } });
    const waiter = s.create({ projectId: PID, text: "H", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    expect(() => s.deferForWait({ taskId: waiter.id, reason: "waiting", by: "claude", untilTaskId: blocker.id })).toThrow(/already closed/);
  });

  test("a card parked in backlog is refused: it would never start", () => {
    const parked = s.create({ projectId: PID, text: "J parked", status: "backlog" });
    const waiter = s.create({ projectId: PID, text: "J", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    expect(() => s.deferForWait({ taskId: waiter.id, reason: "waiting", by: "claude", untilTaskId: parked.id })).toThrow(/backlog/);
  });

  test("a card of another project is refused", () => {
    const foreign = s.create({ projectId: PID, text: "I foreign", status: "todo" });
    db.prepare("UPDATE tasks SET project_id = 'other-project' WHERE id = ?").run(foreign.id);
    const waiter = s.create({ projectId: PID, text: "I", status: "todo" });
    s.claim({ taskId: waiter.id, cap: 5, maxAttempts: 2 });
    expect(() => s.deferForWait({ taskId: waiter.id, reason: "waiting", by: "claude", untilTaskId: foreign.id })).toThrow(/another project/);
  });
});
