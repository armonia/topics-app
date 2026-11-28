/**
 * «Rimanda a»: a card parked in `backlog` with a `wakeAt` one minute away goes
 * back to `todo` BY ITSELF after the tick passes that instant — no agent, no
 * external script.
 *
 * @covers KANBAN-128
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { releaseWakingTasks, wakeBeat } from "./tasks-wake";

describe("rimanda a una data", () => {
  let db: Database;
  let tasks: TaskService;
  let current: Date;

  beforeEach(() => {
    db = freshDb();
    current = new Date("2026-11-25T10:00:00.000Z");
    tasks = createTaskService(db, { now: () => current.toISOString() });
  });

  test("una card rimandata a +1 minuto torna in todo dopo il tick", () => {
    const task = tasks.create({ projectId: PID, text: "Riprendere dopo" });
    const wakeAt = new Date(current.getTime() + 60_000).toISOString();
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt } });
    expect(tasks.get(task.id)?.task.status).toBe("backlog");

    // Before the instant: still parked.
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
    expect(tasks.get(task.id)?.task.status).toBe("backlog");

    // The tick after the instant releases it.
    current = new Date(current.getTime() + 61_000);
    const released = releaseWakingTasks(db, tasks, () => current);
    expect(released.map((t) => t.id)).toEqual([task.id]);
    const after = tasks.get(task.id)?.task;
    expect(after?.status).toBe("todo");
    expect(after?.wakeAt).toBeUndefined();
  });

  test("una card spostata a mano fuori dal backlog perde il rimando", () => {
    const task = tasks.create({ projectId: PID, text: "Da rimandare" });
    const wakeAt = new Date(current.getTime() + 60_000).toISOString();
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt } });

    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "todo" } });

    current = new Date(current.getTime() + 61_000);
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
  });

  test("una data nel passato è rifiutata", () => {
    const task = tasks.create({ projectId: PID, text: "Rimando impossibile" });
    const past = new Date(current.getTime() - 1000).toISOString();
    expect(() => tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt: past } }))
      .toThrow();
  });

  const snooze = (text: string, offsetMs = 60_000) => {
    const task = tasks.create({ projectId: PID, text });
    const wakeAt = new Date(current.getTime() + offsetMs).toISOString();
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt } });
    return task;
  };
  const later = (ms: number) => { current = new Date(current.getTime() + ms); };
  const wakeOf = (id: string) => (db.query("SELECT wake_at FROM tasks WHERE id = ?").get(id) as { wake_at: string | null }).wake_at;

  test("snoozed, moved to todo, parked again without a wake: nothing moves and wake_at stays NULL", () => {
    const task = snooze("Parked twice");
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "todo" } });
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog" } });
    later(61_000);
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
    expect(tasks.get(task.id)?.task.status).toBe("backlog");
    expect(wakeOf(task.id)).toBeNull();
  });

  test("a second sweep right after the release returns nothing", () => {
    snooze("Once only");
    later(61_000);
    expect(releaseWakingTasks(db, tasks, () => current)).toHaveLength(1);
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
  });

  test("an archived card with an expired wake stays put", () => {
    const task = snooze("Archived");
    db.query("UPDATE tasks SET archived = 1 WHERE id = ?").run(task.id);
    later(61_000);
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
  });

  test("in_progress and done cards with an expired wake stay put", () => {
    const a = snooze("Running");
    const b = snooze("Closed");
    db.query("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(a.id);
    db.query("UPDATE tasks SET status = 'done' WHERE id = ?").run(b.id);
    later(61_000);
    expect(releaseWakingTasks(db, tasks, () => current)).toEqual([]);
    expect(tasks.get(a.id)?.task.status).toBe("in_progress");
    expect(tasks.get(b.id)?.task.status).toBe("done");
  });

  test("a wake that expired while the server was off is released by the first sweep", () => {
    const task = snooze("Slept through");
    later(3 * 24 * 3600_000);
    expect(releaseWakingTasks(db, tasks, () => current).map((t) => t.id)).toEqual([task.id]);
  });

  test("an offset wake is stored in UTC and released at the right instant", () => {
    const t2 = tasks.create({ projectId: PID, text: "Far east 2" });
    tasks.update({ taskId: t2.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt: "2026-11-26T08:00:00+14:00" } });
    expect(wakeOf(t2.id)).toBe("2026-11-25T18:00:00.000Z");
    current = new Date("2026-11-25T18:00:01.000Z");
    expect(releaseWakingTasks(db, tasks, () => current).map((t) => t.id)).toContain(t2.id);
  });

  test("a year-only wake is refused: it must be a full date and time", () => {
    const task = tasks.create({ projectId: PID, text: "Odd date" });
    expect(() => tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "backlog", wakeAt: "2030" } })).toThrow();
  });

  test("a wake on a card that is not in backlog is refused", () => {
    const task = tasks.create({ projectId: PID, text: "Still todo" });
    tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { status: "todo" } });
    const wakeAt = new Date(current.getTime() + 60_000).toISOString();
    expect(() => tasks.update({ taskId: task.id, actor: "human", by: "human", patch: { wakeAt } })).toThrow();
  });

  test("a card parked at the retry cap, snoozed and released, can be claimed again", () => {
    const task = snooze("Try tomorrow");
    db.query("UPDATE tasks SET dispatch_state = 'failed', dispatch_attempts = 3, dispatch_error = 'x', wait_streak = 2 WHERE id = ?").run(task.id);
    later(61_000);
    releaseWakingTasks(db, tasks, () => current);
    const row = db.query("SELECT dispatch_state, dispatch_attempts, wait_streak FROM tasks WHERE id = ?").get(task.id) as Record<string, unknown>;
    expect(row.dispatch_attempts).toBe(0);
    expect(row.dispatch_state).toBeNull();
    expect(row.wait_streak).toBe(0);
    expect(tasks.claim({ taskId: task.id, cap: 5, maxAttempts: 3 })).not.toBeNull();
  });

  test("the beat runs the wake sweep, and a throwing sweep does not skip the announce", () => {
    const calls: string[] = [];
    wakeBeat(() => { calls.push("release"); }, () => calls.push("announce"))(1);
    expect(calls).toEqual(["release", "announce"]);
    const quiet = console.warn;
    console.warn = () => {};
    try {
      const after: string[] = [];
      wakeBeat(() => { throw new Error("boom"); }, () => after.push("announce"))(1);
      expect(after).toEqual(["announce"]);
    } finally { console.warn = quiet; }
  });
});
