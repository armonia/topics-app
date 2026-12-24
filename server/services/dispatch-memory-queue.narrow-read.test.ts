/**
 * The memory queue is rebuilt after every dispatch tick and every run that
 * ends. It hydrated every todo root of every board (16/12/2026), then still the
 * full card of each running and waiting one (`[LAG]` 22/12/2026, 13 profiles
 * of 41, notifyMemoryQueue -> svc.get -> rowsToTasks). It reads the queue's own
 * fields now, and a full card only when its place in the queue changes.
 *
 * @covers DBSLOW-04
 */
import { describe, expect, test } from "bun:test";
import { createDispatchMemoryQueuePublisher, createDispatchMemoryQueueSnapshot } from "./dispatch-memory-queue";
import { createTaskService, type Task, type TaskService } from "./tasks";
import { freshDb } from "./tasks-test-db";

const BOARD = "board-1";

function harness() {
  const svc = createTaskService(freshDb());
  const seed = (text: string, waiting: boolean) => {
    const task = svc.create({ projectId: BOARD, text, status: "todo" });
    if (waiting) svc.setDispatchState({ taskId: task.id, state: "queued", error: "waiting-memory" });
    return task.id;
  };
  const running = seed("running card", false);
  const first = seed("first waiter", true);
  const second = seed("second waiter", true);
  seed("plain todo", false);

  const reads: Array<[method: string, ids: number]> = [];
  const counted = new Proxy(svc, {
    get(target, prop: keyof TaskService) {
      const value = target[prop] as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        reads.push([prop, Array.isArray(args[0]) ? args[0].length : 0]);
        return value.apply(target, args);
      };
    },
  });
  const sent: Task[] = [];
  let active = [running];
  const publisher = createDispatchMemoryQueuePublisher({
    snapshot: createDispatchMemoryQueueSnapshot({
      svc: counted,
      activeTaskIds: () => active,
      waiterIds: () => counted.memoryWaiterIds(),
      canWait: (task) => task.dispatchError === "waiting-memory",
      boardOrder: (ids) => ids,
      costGB: () => 4,
      startGB: () => 10,
    }),
    getTasks: (ids) => counted.cardsByIds(ids),
    broadcast: (task) => sent.push(task),
  });
  return { svc, publisher, reads, sent, first, second, setActive: (ids: string[]) => { active = ids; } };
}

describe("dispatch memory queue reads", () => {
  test("announces the waiters from one batch of full cards", () => {
    const h = harness();
    h.publisher.notify();
    expect(h.reads).toEqual([["queueCards", 1], ["memoryWaiterIds", 0], ["queueCards", 2], ["cardsByIds", 2]]);
    expect(h.sent.map((t) => t.id).sort()).toEqual([h.first, h.second].sort());
    expect(h.sent[0]!.text).toContain("waiter");
  });

  test("nothing changed: the narrow reads only, and no notice", () => {
    const h = harness();
    h.publisher.notify();
    h.reads.length = 0;
    h.sent.length = 0;
    h.publisher.notify();
    expect(h.reads.map(([method]) => method)).toEqual(["queueCards", "memoryWaiterIds", "queueCards"]);
    expect(h.sent).toEqual([]);
  });

  test("a card that leaves the queue is read and announced, with the one that moved up", () => {
    const h = harness();
    h.publisher.notify();
    h.sent.length = 0;
    h.svc.setDispatchState({ taskId: h.first, state: null, error: null });
    h.publisher.notify();
    expect(h.sent.map((t) => t.id).sort()).toEqual([h.first, h.second].sort());
    expect(h.publisher.cardFor(h.first)).toBeNull();
    expect(h.publisher.cardFor(h.second)).toMatchObject({ position: 2, total: 2 });
  });

  test("the narrow read carries the values the full card does, and cuts like the todo feed", () => {
    const h = harness();
    const [narrow] = h.svc.queueCards([h.first]);
    const full = h.svc.get(h.first)!.task;
    const { queueable, ...fields } = narrow!;
    expect(queueable).toBe(true);
    for (const [key, value] of Object.entries(fields)) expect([key, value]).toEqual([key, full[key as keyof Task] as never]);
    h.svc.archive({ taskId: h.first });
    expect(h.svc.queueCards([h.first])[0]!.queueable).toBe(false);
    expect(h.svc.queueCards([])).toEqual([]);
  });
});
