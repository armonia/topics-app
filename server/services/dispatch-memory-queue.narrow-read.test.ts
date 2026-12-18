/**
 * The memory queue snapshot is rebuilt after every dispatch tick and every run
 * that ends. It used to hydrate EVERY todo root of EVERY board to keep the few
 * cards waiting for memory: the `[LAG]` profile of 16/12/2026
 * (notifyMemoryQueue -> list -> all), over a second each under CPU contention.
 * With `waiterIds` it asks the board feed for those cards only.
 *
 * @covers DBSLOW-04
 */
import { describe, expect, test } from "bun:test";
import { createDispatchMemoryQueueSnapshot } from "./dispatch-memory-queue";
import type { Task } from "./tasks";
import type { ListTasksInput } from "./task-shapes";

function card(id: string, projectId: string): Task {
  return {
    id, projectId, text: `card ${id}`, priority: 0, createdAt: `2026-12-16T10:00:0${id.length}Z`,
    status: "todo", dispatchState: "queued", dispatchError: "waiting-memory",
  } as unknown as Task;
}

function harness(waiterIds?: () => string[]) {
  const all = [card("a", "board-1"), card("bb", "board-2"), card("ccc", "board-1")];
  const lists: ListTasksInput[] = [];
  const snapshot = createDispatchMemoryQueueSnapshot({
    svc: {
      get: () => null,
      list: (input: ListTasksInput) => {
        lists.push(input);
        return input.ids ? all.filter((t) => input.ids!.includes(t.id)) : all;
      },
    } as never,
    activeTaskIds: () => [],
    ...(waiterIds ? { waiterIds } : {}),
    canWait: () => true,
    boardOrder: (ids) => ids,
    costGB: () => 4,
    startGB: () => 10,
  });
  return { snapshot, lists };
}

describe("dispatch memory queue snapshot", () => {
  test("reads only the waiter ids, never the whole todo feed", () => {
    const { snapshot, lists } = harness(() => ["bb"]);
    const s = snapshot();
    expect(lists).toHaveLength(1);
    expect(lists[0]!.ids).toEqual(["bb"]);
    expect(s.queue).toHaveLength(1);
    expect(s.queue[0]!.total).toBe(1);
  });

  test("no waiters = an empty id set, which the feed answers without a query", () => {
    const { snapshot, lists } = harness(() => []);
    expect(snapshot().queue).toEqual([]);
    expect(lists[0]!.ids).toEqual([]);
  });

  test("a failing narrow read is an empty queue, as an unavailable feed always was", () => {
    const { snapshot } = harness(() => { throw new Error("no such index"); });
    expect(snapshot().queue).toEqual([]);
  });
});
