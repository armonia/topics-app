/** @covers MACHINE-60 */
import { describe, expect, test } from "bun:test";
import { checkQueueSnapshot } from "./heavy-check-queue";

describe("heavy check queue", () => {
  const runs = [
    { id: "a", pid: 1, name: "unit", taskId: "t1", startedAt: 0, queued: true },
    { id: "b", pid: 2, name: "lint", taskId: "t2", startedAt: 0 },
    { id: "c", pid: 3, name: "e2e", startedAt: 0, queued: true },
  ];

  test("queue weight counts waiting checks and their card peaks (GB = 1024 MB)", () => {
    expect(checkQueueSnapshot((id) => (id === "t1" ? 1.5 : null), runs, [])).toEqual({ waiting: 2, running: 1, waitingMemMB: 1536 });
  });

  test("a check held by the memory gate before its spawn is in the queue", () => {
    const snap = checkQueueSnapshot((id) => (id === "t3" ? 3 : null), [], [{ taskId: "t3" }, {}]);
    expect(snap).toEqual({ waiting: 2, running: 0, waitingMemMB: 3072 });
  });
});
